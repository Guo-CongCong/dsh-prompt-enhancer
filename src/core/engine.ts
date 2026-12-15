import type { LlmService, Logger } from '../host/contract.js';
import type { ResolvedConfig } from '../types.js';
import type { EngineInput, EnhanceEngine, EngineStats, LocalDraft } from './pipeline.js';
import { renderFromSlots, renderPrompt, type CloudSlots } from './render.js';
import { stripTrailingSpaces, trimOuter } from './text.js';
import { modelForRoute } from './route.js';

export interface EngineOptions {
  config: ResolvedConfig;
  llm?: LlmService;
  logger?: Logger;
}

const REWRITE_SYSTEM = [
  '你是一名面向开发者的提示词改写器。把用户的一句话改写为可直接发送给 AI 编程助手的提示词。',
  '允许补充：角色（资深工程师、技术负责人、数据工程师等）、读者、输出结构、验收方式等框架性要求。',
  '禁止新增事实：数字、版本、日期、错误码、指标、人名、结论，原文没有的一律不许补。',
  '可以合理默认的（读者、篇幅、验收方式），写成“按……处理”，不要留空；无法默认的技术信息写成【待补充：……】。',
  '保留原文语言、代码块、术语与格式；不要解释，只输出改写后的提示词。',
  '如果原文是翻译请求，只改写“请翻译……”这条指令，不要提前执行翻译。',
  '改写后长度不超过原文的两倍。',
].join('\n');

const REWRITE_SYSTEM_SECTIONS = [
  '你是一名面向开发者的提示词改写器。',
  '只输出改写后的提示词，使用【任务】【需要你补充】【交付要求】【约束】四段结构。',
  '允许补角色、读者、结构与验收方式；禁止新增数字、版本、日期、错误码、指标或结论。',
  '保留原文语言、代码块与术语。',
].join('\n');

const SLOTS_SYSTEM = [
  '你是提示词增强器的“语义槽位填充器”，只输出 JSON，不要 markdown、不要解释。',
  'JSON 结构：',
  '{"role":"资深后端工程师","requirements":["约束一","约束二"],"assumptions":["默认假设一"],"missing":["缺失信息一"]}',
  '规则：',
  '1. role 只能是工程角色（以工程师/架构师/技术负责人/研发负责人/译者/分析师结尾），不得写公司名或职级。',
  '2. requirements 为 2-4 条可执行约束：优先写输出结构、验证方式、边界条件；禁止复述任务本身。',
  '3. 禁止把“控制在两倍长度”“保留语言/格式”“不要编造”这类元指令写进 requirements。',
  '4. assumptions 只放可以合理默认的读者、篇幅、验收方式、调研范围；不要重复 requirements。',
  '5. missing 只放无法默认的技术信息（报错全文、运行环境、数据材料）；最多 3 条。',
  '6. 不得出现原文没有的数字、版本、日期、错误码、指标；保留原文语言。',
].join('\n');

const RETRY_SUFFIX = [
  '上一次输出未通过校验。请更严格：',
  '- 完整保留原文中的数字、版本、错误码、标识符与专有名词；',
  '- 不要新增原文没有的事实或场景；',
  '只输出符合要求的最终结果。',
].join('\n');

function buildCloudUser(input: EngineInput): string {
  const parts = [input.preprocessed.text];
  if (input.request.contextApproved && input.request.context) {
    const tags: string[] = [];
    if (input.request.context.stackTags?.length) tags.push(`技术栈：${input.request.context.stackTags.join('、')}`);
    if (input.request.context.toolNames?.length) tags.push(`可用工具：${input.request.context.toolNames.join('、')}`);
    if (tags.length > 0) parts.push(`\n（已确认的背景标签，可用于补全措辞，但不得当作新事实：${tags.join('；')}）`);
  }
  // 长度、格式、保留原文等要求只放在 system prompt，避免模型把它们复述成“约束”
  return parts.join('');
}

/**
 * 模式解析：优先用管线给出的路由（按意图分流），否则回落到配置。
 * sections 风格依赖四段标签，槽位装配会破坏结构，强制全文改写。
 */
function resolveMode(input: EngineInput, config: ResolvedConfig): 'rewrite' | 'slots' {
  if (config.values.style === 'sections') return 'rewrite';
  const routed = input.route?.mode;
  if (routed === 'slots' || routed === 'rewrite') return routed;
  return config.values.cloudMode === 'slots' ? 'slots' : 'rewrite';
}

function stripWrapper(text: string): string {
  const trimmed = trimOuter(text);
  const fence = /^```[a-zA-Z0-9_-]*\n([\s\S]*?)\n```$/.exec(trimmed);
  return fence && fence[1] ? fence[1].trim() : trimmed;
}

function extractJson(text: string): string {
  const cleaned = stripWrapper(text);
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('no json object');
  return cleaned.slice(start, end + 1);
}

/** 云端全文改写的本地归一化：只修格式，不改语义 */
function normalizeRewrite(text: string): string {
  return stripTrailingSpaces(
    stripWrapper(text)
      .replace(/\n{3,}/g, '\n\n')
      .replace(/[ \t]+\n/g, '\n'),
  ).trim();
}

/**
 * 本地规则引擎 + 云增强通道（全文改写 / 槽位填充两种模式）。
 * 槽位模式由本地装配，格式与回退路径确定；全文改写由守卫做数字事实校验。
 * 两者共用同一个 LLM 通道、同一套预算与同一个本地基线。
 */
export function createEnhancerEngine(options: EngineOptions): EnhanceEngine {
  const stats: EngineStats = { calls: 0, parseErrors: 0 };

  const localDraft = (input: EngineInput): LocalDraft => {
    const context =
      options.config.values.contextEnabled && input.request.contextApproved ? input.request.context : undefined;
    const rendered = renderPrompt({
      rawText: input.preprocessed.text,
      intent: input.classification.intent,
      tier: input.classification.tier,
      language: input.classification.language,
      longMode: input.preprocessed.longMode,
      structured: input.preprocessed.alreadyStructured,
      style: options.config.values.style,
      context,
      contextApproved: Boolean(context),
    });
    return { ...rendered, source: 'local' };
  };

  const engine: EnhanceEngine = {
    local: localDraft,
    stats: () => ({ ...stats }),
  };

  if (!options.llm) return engine;

  const llm = options.llm;

  engine.cloud = async (input, local, signal, attempt = 0) => {
    const mode = resolveMode(input, options.config);
    const model = modelForRoute(mode, options.config);
    const system = mode === 'slots'
      ? `${SLOTS_SYSTEM}${attempt > 0 ? `\n${RETRY_SUFFIX}` : ''}`
      : `${options.config.values.style === 'sections' ? REWRITE_SYSTEM_SECTIONS : REWRITE_SYSTEM}${
          attempt > 0 ? `\n${RETRY_SUFFIX}` : ''
        }`;

    stats.calls += 1;
    const response = await llm.complete({
      system,
      user: buildCloudUser(input),
      model,
      signal,
    });
    const raw = response.text ?? '';

    if (mode === 'slots') {
      let slots: CloudSlots;
      try {
        slots = JSON.parse(extractJson(raw)) as CloudSlots;
      } catch {
        stats.parseErrors += 1;
        throw new Error('invalid slots json');
      }
      if (!Array.isArray(slots.requirements) && !Array.isArray(slots.assumptions)) {
        stats.parseErrors += 1;
        throw new Error('empty slots');
      }
      const context =
        options.config.values.contextEnabled && input.request.contextApproved ? input.request.context : undefined;
      const rendered = renderFromSlots(
        {
          rawText: input.preprocessed.text,
          intent: input.classification.intent,
          tier: input.classification.tier,
          language: input.classification.language,
          longMode: input.preprocessed.longMode,
          structured: input.preprocessed.alreadyStructured,
          style: options.config.values.style,
          context,
          contextApproved: Boolean(context),
        },
        slots,
      );
      return { ...rendered, source: 'cloud' };
    }

    const text = normalizeRewrite(raw);
    if (!text) throw new Error('empty cloud response');
    return {
      text,
      skeleton: local.skeleton,
      placeholders: text.includes('【待补充：')
        ? [...text.matchAll(/【待补充：([^】]{1,30})】/g)].map((match, index) => ({
            slot: `cloud_${index}`,
            prompt: match[1] ?? '待补充',
            reason: '云端识别到的信息缺口',
          }))
        : [],
      changes: [
        {
          kind: 'role',
          hint: '云增强：补开发者角色与交付约束（数字事实仍受守卫）',
          before: input.preprocessed.text.slice(0, 60),
          after: text.slice(0, 120),
        },
      ],
      source: 'cloud',
    };
  };

  return engine;
}
