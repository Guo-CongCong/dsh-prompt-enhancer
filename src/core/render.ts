import type {
  ChangeItem,
  ContextDigest,
  IntentKind,
  Language,
  Placeholder,
  RenderStyle,
  Tier,
} from '../types.js';
import { firstLine, truncate, truncateGrapheme } from './text.js';
import { extractRequirementContext, parseLengthLimits, type HardRequirement, type LengthLimits } from './preprocess.js';
import { decideTask, type TaskDecision } from './classify.js';

export interface RenderInput {
  rawText: string;
  intent: IntentKind;
  tier: Tier;
  language: Language;
  longMode: boolean;
  structured: boolean;
  style: RenderStyle;
  /** B03：单一任务决定；存在时角色、规则、假设与篇幅都复用它 */
  task?: TaskDecision;
  context?: ContextDigest;
  /** 上下文标签是否已获用户确认；未确认时一律不写入 */
  contextApproved: boolean;
}

export interface RenderOutput {
  text: string;
  changes: ChangeItem[];
  placeholders: Placeholder[];
  /** 模板骨架（把原文替换为空串后的同构文本），守卫用它区分“模板自带”与“凭空新增” */
  skeleton: string;
  /** B01 三态：完整原文（逐字保留，不用于摘要裁剪） */
  originalText?: string;
  /** B01 三态：界面显示摘要（按字素簇安全截断，不参与正文生成） */
  displaySummary?: string;
  /** B01 三态：待交付正文（由完整原文与已确认要求生成，可能含模板说明） */
  deliverableText?: string;
  /** B06：结构化硬性要求 */
  requirements?: HardRequirement[];
  /** B07：交付物/提示词/界面摘要三种上限 */
  lengthLimits?: LengthLimits;
  /** B03：本次渲染实际使用的任务决定 */
  decision?: TaskDecision;
}

function taskOf(input: RenderInput): TaskDecision {
  if (!input.task) {
    input.task = decideTask(input.rawText, { intent: input.intent, language: input.language });
  }
  return input.task;
}

function intentOf(input: RenderInput): IntentKind {
  return taskOf(input).intent;
}

function knownOf(input: RenderInput) {
  return taskOf(input).known;
}

export interface ThreeStateView {
  originalText: string;
  displaySummary: string;
  deliverableText: string;
}

export function buildThreeStateView(rawText: string, renderedText: string, summaryMax = 60): ThreeStateView {
  const originalText = String(rawText ?? '');
  const summarySource = originalText.replace(/\s+/g, ' ').trim();
  return {
    originalText,
    displaySummary: truncateGrapheme(summarySource, summaryMax),
    deliverableText: String(renderedText ?? ''),
  };
}

interface Slot {
  key: string;
  label: string;
  filled: boolean;
}

const HAS_AUDIENCE = /读者|受众|给谁|面向|老板|领导|客户|团队|同事|用户|投资人/;
const HAS_FORMAT = /格式|表格|列表|字数|字左右|大纲|markdown|json|分点|分段|段落|ppt|邮件/;
const HAS_LENGTH = /字左右|字以内|不超过\s*\d+\s*字|简短|详细|长一点|篇幅|一页|两页/;

function hasExplicitLength(text: string): boolean {
  return HAS_LENGTH.test(text) || parseLengthLimits(text).hasUserLength;
}
const HAS_MATERIAL = /```|报错|日志|堆栈|数据|指标|代码|截图|如下|下面|excerpt/i;
const HAS_ENV = /版本|环境|系统|windows|macos|linux|node|python|浏览器|docker|k8s/i;
const HAS_TARGET_LANG = /英文|英语|中文|日文|日语|韩文|法语|德语|translate to|into english|into chinese/i;
const HAS_ACCEPTANCE = /验收|标准|通过|测试|断言/;
const HAS_SCOPE = /范围|时间|周期|近\s*\d|20\d\d/;
const HAS_DECISION = /决策|选型|要不要|是否|取舍/;

function slot(key: string, label: string, filled: boolean): Slot {
  return { key, label, filled };
}

/** 标签模板保留下来，供偏好显式结构的团队切换；默认不再使用 */
function slotsForSections(intent: IntentKind, text: string): Slot[] {
  switch (intent) {
    case 'writing':
      return [slot('audience', '目标读者', HAS_AUDIENCE.test(text)), slot('length', '篇幅要求', hasExplicitLength(text))];
    case 'analysis':
      return [slot('material', '数据或材料', HAS_MATERIAL.test(text)), slot('purpose', '这份分析的用途', HAS_AUDIENCE.test(text))];
    case 'research':
      return [slot('scope', '调研范围与时间', HAS_SCOPE.test(text)), slot('decision', '要支撑的决策', HAS_DECISION.test(text))];
    case 'code_debug':
      return [slot('material', '完整报错或复现步骤', HAS_MATERIAL.test(text)), slot('env', '运行环境与版本', HAS_ENV.test(text))];
    case 'code_change':
      return [slot('acceptance', '验收方式', HAS_ACCEPTANCE.test(text)), slot('constraint', '必须保留的现有行为', /兼容|保留|不能改|不要动|向后兼容/.test(text))];
    case 'translation':
      return [slot('target', '目标语言', HAS_TARGET_LANG.test(text))];
    default:
      return [];
  }
}

/**
 * 自然语言风格只为“确实无法猜”的技术信息留空；
 * 读者、篇幅、验收方式这类可以合理默认的，改为默认假设并显式说明。
 */
function slotsForNatural(intent: IntentKind, text: string): Slot[] {
  switch (intent) {
    case 'code_debug':
      return [slot('material', '完整报错或复现步骤', HAS_MATERIAL.test(text)), slot('env', '运行环境与版本', HAS_ENV.test(text))];
    case 'analysis':
      return [slot('material', '数据或材料', HAS_MATERIAL.test(text))];
    default:
      return [];
  }
}

const SECTIONS_CONSTRAINT_ZH: Record<IntentKind, string> = {
  writing: '不要使用空洞的形容词；每段只讲一件事，能删的字都删掉。',
  analysis: '区分事实、推断与建议；每条结论给出可验证的下一步。',
  research: '标注来源与时间；把共识、争议和未知分开写。',
  code_debug: '先给最小复现路径，再给修复方案；不确定根因时先列出需要补充的信息。',
  code_change: '改动前说明影响范围；沿用现有代码风格与目录结构，不引入无关变更。',
  translation: '保持术语一致；不增删原文信息；保留原有段落与格式。',
  general_qa: '先给一句话答案，再展开解释。',
  chat: '',
};

const SECTIONS_CONSTRAINT_EN: Record<IntentKind, string> = {
  writing: 'Avoid filler adjectives; one idea per paragraph.',
  analysis: 'Separate facts, inferences and recommendations; give a verifiable next step.',
  research: 'Cite sources and dates; separate consensus, disagreement and unknowns.',
  code_debug: 'Give a minimal reproduction first, then the fix; list missing information when the root cause is unclear.',
  code_change: 'State the blast radius before changing code; follow existing style and layout.',
  translation: 'Keep terminology consistent; add or remove nothing; preserve formatting.',
  general_qa: 'Answer in one sentence first, then explain.',
  chat: '',
};

const SECTIONS_STRUCTURE_ZH: Record<IntentKind, string> = {
  writing: '开头一句结论，随后分段展开',
  analysis: '结论 / 依据 / 下一步',
  research: '结论 / 依据 / 争议与未知',
  code_debug: '结论 / 原因 / 复现与修复步骤',
  code_change: '结论 / 影响范围 / 改动与验证',
  translation: '译文；必要时附术语表',
  general_qa: '一句话答案，再展开',
  chat: '',
};

/** 开发者角色：按任务类型给最接近的工程身份，不编造公司或职级 */
function naturalRole(input: RenderInput): string {
  if (taskOf(input).scene === 'spreadsheet') return '表格整理专员';
  const stack = input.contextApproved ? input.context?.stackTags?.[0] : undefined;
  const engineer = stack ? `资深 ${stack} 工程师` : '资深软件工程师';
  switch (intentOf(input)) {
    case 'code_debug':
    case 'code_change':
    case 'general_qa':
      return engineer;
    case 'writing':
      return '研发团队的技术负责人';
    case 'analysis':
      return '资深数据工程师';
    case 'research':
      return '负责技术选型的资深工程师';
    case 'translation':
      return '专业译者';
    default:
      return '资深工程师';
  }
}

const NATURAL_RULES_ZH: Record<IntentKind, string[]> = {
  code_debug: [
    '请先给结论，再说明根因与修复方案，并给出最小复现路径和验证方式；涉及改动时标注影响范围。',
    '不要补造日志里没有的错误码、版本号或结论。',
  ],
  code_change: [
    '请先说明方案与影响范围，再给改动；沿用现有代码风格与目录结构，不引入无关变更。',
    '给出可执行的验证方式，不要只描述“应该能工作”。',
  ],
  writing: [
    '请结论先行，量化产出与影响，避免流水账；把已完成、风险与下一步分开。',
    '不要使用空洞的形容词，每段只讲一件事。',
    // w2 反例：只给“结论/已完成/风险/下一步”会让模型在缺事实时把四段全填成“待填”，
    // 反而不如自由框架可用。要求先用已知事实搭结构，只标真正缺失的字段。
    '信息不足时，先用已知事实把结构搭起来，只把真正缺失的字段标为【待补充：缺什么】；不要把整段写成待填。',
  ],
  analysis: [
    '请区分事实、推断与建议，每条结论给出可验证的下一步。',
    '不要用假设的数字代替缺失的数据。',
  ],
  research: ['请标注来源与时间，把共识、争议与未知分开；最后给出可执行的选型建议。'],
  translation: [
    '请保持术语一致，忠实翻译原文，只传达原文已有的事实与含义，不增删信息，不改变原有的否定、限定或承诺。',
    '不要添加原文没有的内容、承诺或额外段落；保留原有标记与格式。',
  ],
  general_qa: ['请先给一句话结论，再展开依据；不确定的地方明确说明。'],
  chat: [],
};

function spreadsheetRules(input: RenderInput): { zh: string[]; en: string[] } {
  const sp = taskOf(input).spreadsheet;
  if (!sp) return { zh: [], en: [] };
  const columns = sp.columns.length > 0 ? sp.columns : sp.structureColumns;
  const cn = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
  const countLabel = cn[columns.length] ?? String(columns.length);
  const pending = new Set(sp.pendingColumns.map((item) => item.column));
  const zh: string[] = [];
  const en: string[] = [];
  if (columns.length > 0) {
    zh.push(`请按原顺序保留${countLabel}列：${columns.join('、')}；列数、列名与顺序均按给定，不额外增列。`);
    en.push(`Keep these ${columns.length} columns in the given order: ${columns.join(', ')}; do not add or reorder columns.`);
  } else {
    zh.push('沿用输入已有表头与列顺序，不额外增列或改列名。');
    en.push('Keep the input header and column order; do not add or rename columns.');
  }
  for (const item of sp.pendingColumns) {
    zh.push(`${item.column}：计算口径未明确，先标“待定”，不得自行补口径或删列。`);
    en.push(`${item.column}: formula is pending; mark it "pending" (待定), do not guess or drop the column.`);
  }
  for (const column of sp.derivedColumns.filter((name) => !pending.has(name))) {
    zh.push(`${column}：按给定口径计算并保留该列。`);
    en.push(`${column}: compute and keep this column.`);
  }
  const ids = new Set(sp.constraints.map((item) => item.id));
  if (ids.has('keep-header')) { zh.push('必须保留表头。'); en.push('Keep the header row.'); }
  if (ids.has('protect-original')) { zh.push('禁止覆盖原文件，也不得改写原文件。'); en.push('Never overwrite the original file; write the result to a new file.'); }
  if (ids.has('leading-zero')) { zh.push('保留前导零。'); en.push('Preserve leading zeros.'); }
  if (ids.has('new-file')) { zh.push('生成新文件保存处理结果。'); en.push('Write the result to a new file.'); }
  if (sp.stack) { zh.push(`使用 ${sp.stack} 处理该 CSV 文件。`); en.push(`Use ${sp.stack} for the CSV processing.`); }
  if (sp.existingStructure !== 'none') {
    zh.push('保留已有表头、列顺序与已有内容，只补缺漏，不叠加通用章节。');
    en.push('Keep the existing header, column order and rows; only fill gaps, do not stack generic sections.');
  }
  zh.push('交付前逐项核对列名、列数、列顺序与上述约束；只输出表格结果与必要说明，不追加额外章节或软件工程方案。');
  en.push('Check columns, count, order and all constraints before delivery; output only the table/CSV result and a brief note when requested.');
  return { zh, en };
}

const NATURAL_RULES_EN: Record<IntentKind, string[]> = {
  code_debug: [
    'Lead with the conclusion, then explain root cause and fix; include a minimal reproduction and a verification step, and state the blast radius of any change.',
    'Do not invent error codes, versions or conclusions that are not in the log.',
  ],
  code_change: [
    'State the approach and blast radius before changing code; follow existing style and layout and avoid unrelated changes.',
    'Give a runnable verification step instead of saying it should work.',
  ],
  writing: [
    'Lead with the conclusion, quantify impact, avoid a laundry list; separate done, risks and next steps.',
    'When facts are missing, build the structure from what is known and mark only the genuinely missing fields as [TODO: what]; do not fill whole sections with placeholders.',
  ],
  analysis: ['Separate facts, inferences and recommendations; give a verifiable next step.'],
  research: ['Cite sources and dates; separate consensus, disagreement and unknowns, then give an actionable recommendation.'],
  translation: [
    'Translate faithfully and convey only the facts and meaning in the source; add or remove nothing and keep every negation, limitation, and promise unchanged.',
    'Do not add content, promises, or extra paragraphs that are not in the source; preserve existing markup and formatting.',
  ],
  general_qa: ['Answer in one sentence first, then explain; mark anything uncertain.'],
  chat: [],
};

/**
 * 可合理默认的槽位：不打断用户，写成“默认假设”随提示词一起下发。
 *
 * 不再要求“在开头注明这是默认假设”：那句自标识会把回答变成“默认假设：读者为…”的模板腔，
 * 而且让注入组在盲评里可被一眼认出（约束原词出现在回答开头），破坏双盲。
 * 需要用户知情的是“假设了什么”，这件事由预览面板的 review 列表承担，不必再让模型复述一遍。
 */
function naturalAssumptions(input: RenderInput): string {  const text = input.rawText;
  const zh: string[] = [];
  const en: string[] = [];
  const known = knownOf(input);
  switch (intentOf(input)) {
    case 'writing':
      if (!HAS_AUDIENCE.test(text) && !known?.recipient) {
        zh.push('目标读者按“直属上级与技术团队”处理');
        en.push('the audience is the direct manager and the engineering team');
      }
      if (!hasExplicitLength(text)) {
        zh.push('篇幅按“一页以内”处理');
        en.push('the length is one page');
      }
      break;
    case 'research':
      if (!HAS_SCOPE.test(text)) {
        zh.push('调研范围按“近一年、国内市场”处理');
        en.push('the scope is the last year in the domestic market');
      }
      if (!HAS_DECISION.test(text)) {
        zh.push('用途按“技术选型”处理');
        en.push('the purpose is technology selection');
      }
      break;
    case 'code_change':
      if (!HAS_ACCEPTANCE.test(text)) {
        zh.push('验收方式按“已有测试通过，并补充关键路径用例”处理');
        en.push('acceptance is existing tests passing plus new critical-path tests');
      }
      break;
    case 'translation':
      if (!HAS_TARGET_LANG.test(text) && !known?.language && !taskOf(input).translation?.targetLabel) {
        zh.push('目标语言按中英互译处理');
        en.push('the target language is the other one of Chinese and English');
      }
      break;
    default:
      break;
  }
  if (zh.length === 0) return '';
  if (input.language === 'en') {
    return `If not specified, assume ${en.join('; ')}.`;
  }
  return `如果没有明确说明，${zh.join('，')}。`;
}

function naturalRoleEn(input: RenderInput): string {
  if (taskOf(input).scene === 'spreadsheet') return 'spreadsheet specialist';
  const stack = input.contextApproved ? input.context?.stackTags?.[0] : undefined;
  const engineer = stack ? `senior ${stack} engineer` : 'senior software engineer';
  switch (intentOf(input)) {
    case 'writing':
      return 'engineering lead';
    case 'analysis':
      return 'senior data engineer';
    case 'research':
      return 'senior engineer focused on technology selection';
    case 'translation':
      return 'professional translator';
    default:
      return engineer;
  }
}

function naturalContext(input: RenderInput): string {
  if (!input.contextApproved || !input.context) return '';
  const stack = input.context.stackTags?.join(', ');
  const tools = input.context.toolNames?.join(', ');
  if (input.language === 'en') {
    const bits: string[] = [];
    if (stack) bits.push(`This project uses ${stack}`);
    if (tools) bits.push(`available tools include ${tools}`);
    return bits.length > 0 ? `${bits.join('; ')}.` : '';
  }
  const bits: string[] = [];
  if (stack) bits.push(`这个项目使用 ${stack.replace(/, /g, '、')}`);
  if (tools) bits.push(`可用工具包括 ${tools.replace(/, /g, '、')}`);
  if (bits.length === 0) return '';
  return `${bits.join('；')}。`;
}

function renderNaturalZh(input: RenderInput, raw: string, placeholders: Placeholder[]): string {
  if (input.longMode) {
    return [
      '请阅读下面的材料，并完成我在材料末尾提出的要求。先给结论，再给依据，不要改写材料原文。',
      raw,
      '只使用材料中的信息；缺失部分标注「待补充」，不要补造数字、版本或结论。',
    ].join('\n\n');
  }
  const role = naturalRole(input);
  const intent = intentOf(input);
  const isSheet = taskOf(input).scene === 'spreadsheet';
  const blocks = [`你是一名${role}。请完成下面这项任务：`, raw];
  const sheetRules = isSheet ? spreadsheetRules(input).zh : [];
  const rules = sheetRules.length > 0 ? [...sheetRules] : [...NATURAL_RULES_ZH[intent]];
  if (input.tier === 'deep' && intent !== 'translation' && !isSheet) {
    rules.unshift('请先用一句话复述你的理解，如有歧义先提出一个澄清问题；分步给出方案，标注每步的输入、产出与风险，最后给出自检清单。');
  }
  if (rules.length > 0) blocks.push(input.language === 'en' ? rules.join(' ') : rules.join('\n'));
  const assumptions = naturalAssumptions(input);
  if (assumptions) blocks.push(assumptions);
  if (placeholders.length > 0) {
    blocks.push(`如果缺少${placeholders.map((item) => item.prompt).join('、')}，请先列出需要补充的信息，不要自行假设。`);
  }
  const context = naturalContext(input);
  if (context) blocks.push(context);
  return blocks.join('\n\n');
}

function renderNaturalEn(input: RenderInput, raw: string, placeholders: Placeholder[]): string {
  if (input.longMode) {
    return [
      'Read the material below and fulfil the request at the end. Lead with the conclusion; do not rewrite the material.',
      raw,
      'Use only the material; mark gaps as [TBD] instead of inventing facts.',
    ].join('\n\n');
  }
  const role = naturalRoleEn(input);
  const intent = intentOf(input);
  const isSheet = taskOf(input).scene === 'spreadsheet';
  const article = /^[aeiou]/i.test(role) ? 'an' : 'a';
  const blocks = [`You are ${article} ${role}. Complete the task below:`, raw];
  const sheetRules = isSheet ? spreadsheetRules(input).en : [];
  const rules = sheetRules.length > 0 ? [...sheetRules] : [...NATURAL_RULES_EN[intent]];
  if (input.tier === 'deep' && intent !== 'translation' && !isSheet) {
    rules.unshift('Restate your understanding in one sentence, ask one clarifying question if ambiguous, then give the plan step by step with inputs, outputs and risks, and finish with a self-check.');
  }
  if (rules.length > 0) blocks.push(input.language === 'en' ? rules.join(' ') : rules.join('\n'));
  const assumptions = naturalAssumptions(input);
  if (assumptions) blocks.push(assumptions);
  if (placeholders.length > 0) {
    blocks.push(`If ${placeholders.map((item) => item.prompt).join(', ')} is missing, list what you need instead of guessing.`);
  }
  const context = naturalContext(input);
  if (context) blocks.push(context);
  return blocks.join('\n\n');
}

function contextBlock(context: ContextDigest | undefined, approved: boolean): string {
  if (!approved || !context) return '';
  const lines: string[] = [];
  if (context.stackTags?.length) lines.push(`- 技术栈标签：${context.stackTags.join('、')}`);
  if (context.toolNames?.length) lines.push(`- 可用工具：${context.toolNames.join('、')}`);
  if (context.workdirKind && context.workdirKind !== 'none') {
    lines.push(`- 工作目录类型：${context.workdirKind === 'repo' ? '代码仓库' : '普通目录'}`);
  }
  if (context.recentIntentTags?.length) lines.push(`- 最近几轮意图：${context.recentIntentTags.join('、')}`);
  if (lines.length === 0) return '';
  return ['【已知背景】', ...lines].join('\n');
}

const SLOT_LABEL_EN: Record<string, string> = {
  audience: 'target audience',
  length: 'length requirement',
  material: 'data or material',
  purpose: 'how this analysis will be used',
  scope: 'scope and time range',
  decision: 'decision this supports',
  env: 'runtime and versions',
  acceptance: 'acceptance criteria',
  constraint: 'existing behavior to preserve',
  target: 'target language',
};

function placeholdersFrom(slots: Slot[], cap: number, language: Language): Placeholder[] {
  return slots
    .filter((item) => !item.filled)
    .slice(0, cap)
    .map((item) => ({
      slot: item.key,
      prompt: language === 'en' ? SLOT_LABEL_EN[item.key] ?? item.label : item.label,
      reason: language === 'en' ? 'not provided; leaving it blank beats inventing it' : '原文未提供，留空比编造更安全',
    }));
}

function slotValue(slots: Slot[], key: string, fallback: string): string {
  const target = slots.find((item) => item.key === key);
  if (!target) return fallback;
  return target.filled ? fallback : `【待补充：${target.label}】`;
}

/** 标签模板：保留旧行为，供 style=sections 使用 */
function renderSectionsZh(input: RenderInput, raw: string, slots: Slot[], placeholders: Placeholder[]): string {
  if (input.longMode) {
    return [
      '【任务】请阅读下面的材料，并完成我在材料末尾提出的要求。先给结论，再给依据；不要改写材料原文。',
      `【材料】\n${raw}`,
      '【要求】\n- 只使用材料中的信息；缺失部分标注「待补充」，不要补造数字、版本或结论。\n- 结论在前，依据在后；引用材料时指明位置。',
    ].join('\n\n');
  }

  if (input.tier === 'light') {
    const intent = intentOf(input);
    const light =
      intent === 'translation'
        ? '要求：保持术语一致，忠实翻译原文，不增删信息，不改变原有否定与限定，保留原有格式。'
        : intent === 'code_debug' || intent === 'code_change'
          ? '要求：先给结论；涉及改动时说明影响范围与验证方式。'
          : '要求：先给结论；不确定的内容直接标注，不要补造事实。';
    return [raw, light].join('\n\n');
  }

  const blocks: string[] = [`【任务】\n${raw}`];
  const ctx = contextBlock(input.context, input.contextApproved);
  if (ctx) blocks.push(ctx);
  if (input.tier === 'deep') {
    blocks.push(
      '【执行要求】\n1. 先用一句话复述你对任务的理解；如有歧义，先提一个澄清问题再继续。\n2. 分步给出方案，标明每步的输入、产出与风险。\n3. 结尾给出自检清单，逐条对照下面的交付要求与约束。',
    );
  }
  if (placeholders.length > 0) {
    blocks.push(['【需要你补充】', ...placeholders.map((item) => `- 【待补充：${item.prompt}】`)].join('\n'));
  }

  const format = HAS_FORMAT.test(input.rawText) ? '沿用我指定的格式' : '结构化分段，必要时用列表';
  const length = hasExplicitLength(input.rawText) ? '沿用我指定的篇幅' : '以说清为准，不铺陈';
  const intent = intentOf(input);
  blocks.push(
    [
      '【交付要求】',
      `- 输出形式：${format}`,
      `- 篇幅：${length}`,
      `- 结构：${SECTIONS_STRUCTURE_ZH[intent]}`,
    ].join('\n'),
  );
  blocks.push(
    [
      '【约束】',
      '- 只使用我提供的信息；缺失部分标注「待补充」，不要自行假设具体数字、版本或事实。',
      '- 先给结论，再给依据；不确定的地方明确说明不确定。',
      `- ${SECTIONS_CONSTRAINT_ZH[intent]}`,
    ].join('\n'),
  );
  return blocks.join('\n\n');
}

function renderSectionsEn(input: RenderInput, raw: string, slots: Slot[], placeholders: Placeholder[]): string {
  if (input.longMode) {
    return [
      '[Task] Read the material below and fulfil the request at the end. Do not rewrite the material.',
      `[Material]\n${raw}`,
      '[Rules]\n- Use only the material; mark gaps as [TBD] instead of inventing facts.\n- Conclusion first, evidence second.',
    ].join('\n\n');
  }
  if (input.tier === 'light') {
    return [
      raw,
      intentOf(input) === 'translation'
        ? 'Requirement: translate faithfully; add or remove nothing; keep every negation and limitation; preserve the original formatting.'
        : 'Requirement: lead with the conclusion; mark anything uncertain instead of inventing it.',
    ].join('\n\n');
  }
  const blocks = [`[Task]\n${raw}`];
  if (input.tier === 'deep') {
    blocks.push('[Execution]\n1. Restate your understanding in one sentence; ask one clarifying question if ambiguous.\n2. Give the plan step by step with inputs, outputs and risks.\n3. End with a self-check against the requirements below.');
  }
  if (placeholders.length > 0) {
    blocks.push(['[Please provide]', ...placeholders.map((item) => `- [TBD: ${item.prompt}]`)].join('\n'));
  }
  blocks.push(
    [
      '[Deliverable]',
      `- Format: ${HAS_FORMAT.test(input.rawText) ? 'as I specified' : 'structured sections, lists where useful'}`,
      `- Audience: ${slotValue(slots, 'audience', 'a general professional reader')}`,
      '- Length: as short as clarity allows',
      `- Structure: ${intentOf(input) === 'analysis' ? 'conclusion / evidence / next step' : intentOf(input) === 'translation' ? 'the translated text only' : 'conclusion first, then detail'}`,
    ].join('\n'),
  );
  blocks.push(
    [
      '[Constraints]',
      '- Use only the information I provided; mark gaps as [TBD], never invent numbers, versions or facts.',
      '- Conclusion first, then evidence; separate facts from inferences.',
      `- ${SECTIONS_CONSTRAINT_EN[intentOf(input)]}`,
    ].join('\n'),
  );
  return blocks.join('\n\n');
}

function lightLine(input: RenderInput): string {
  if (taskOf(input).scene === 'spreadsheet') {
    const sheet = spreadsheetRules(input);
    const lines = input.language === 'en' ? sheet.en : sheet.zh;
    return input.language === 'en'
      ? `Requirements: ${lines.join(' ')}`
      : `要求：${lines.join('')}`;
  }
  if (input.language === 'en') {
    return intentOf(input) === 'translation'
      ? 'Requirement: translate faithfully; add or remove nothing; keep every negation and limitation; preserve the original formatting.'
      : 'Requirement: lead with the conclusion; mark anything uncertain instead of inventing it.';
  }
  const intent = intentOf(input);
  if (intent === 'translation') return '要求：保持术语一致，忠实翻译原文，不增删信息，不改变原有否定与限定，保留原有格式。';
  if (intent === 'code_debug' || intent === 'code_change') {
    return '要求：先给结论；涉及改动时说明影响范围与验证方式。';
  }
  return '要求：先给结论；不确定的内容直接标注，不要补造事实。';
}

/**
 * 轻改档只追加一条约束，但用户可能已经把这句话写进原文。
 *
 * 实测反例：用户输入末尾就有「要求：先给结论；不确定的内容直接标注，不要补造事实。」，
 * light 档仍原样追加同一句，diff 于是显示「新增 2 行」，其中一行是完全重复。
 * 这里做字符级去重（忽略空白、忽略“要求：”前缀）：命中就不追加，让增强结果与原文字节相同，
 * 由上层据此显示「原文已足够」，而不是渲染一段看似有改动的 diff。
 */
function appendLightLine(raw: string, line: string): string {
  const normalize = (value: string): string => value.replace(/\s+/g, '');
  const core = normalize(line).replace(/^要求[:：]?/, '');
  if (core.length > 0 && normalize(raw).includes(core)) return raw;
  return [raw, line].join('\n\n');
}

function buildSectionsChanges(input: RenderInput, text: string, placeholders: Placeholder[]): ChangeItem[] {
  const changes: ChangeItem[] = [];
  if (input.tier === 'light') {
    const appended = text.slice(input.rawText.length).trim();
    // 原文已含等效约束时不会追加，此时不能报告「追加了一条约束」
    if (appended.length > 0) {
      changes.push({
        kind: 'constraint',
        hint: '追加一条显式约束',
        before: truncate(firstLine(input.rawText), 60),
        after: truncate(appended, 120),
      });
    }
  } else {
    changes.push({
      kind: 'task_frame',
      hint: input.longMode ? '材料前置任务说明，正文不动' : '保留原文，补任务框与交付要求',
      before: truncate(firstLine(input.rawText), 60),
      after: truncate(text.split('\n').slice(0, 2).join(' / '), 120),
    });
    changes.push({
      kind: 'format',
      hint: '显式化输出形式、篇幅与结构',
      before: '（原文未声明）',
      after: '【交付要求】输出形式 / 篇幅 / 结构',
    });
    changes.push({
      kind: 'constraint',
      hint: '补事实边界与结论先行',
      before: '（原文未声明）',
      after: '缺失标注「待补充」，不假设数字与版本',
    });
    if (input.tier === 'deep') {
      changes.push({
        kind: 'structure',
        hint: '深度档增加复述、分步与自检',
        before: '（原文未声明）',
        after: '【执行要求】复述 / 分步 / 自检',
      });
    }
    if (input.contextApproved && input.context) {
      changes.push({
        kind: 'context_slot',
        hint: '写入已确认的结构化背景标签',
        before: '（无）',
        after: truncate(contextBlock(input.context, true).replace(/\n/g, ' '), 120),
      });
    }
  }
  for (const item of placeholders) {
    changes.push({
      kind: 'placeholder',
      hint: `留出待补充项：${item.prompt}`,
      before: '（原文缺失）',
      after: `【待补充：${item.prompt}】`,
    });
  }
  return changes;
}

function buildNaturalChanges(input: RenderInput, placeholders: Placeholder[]): ChangeItem[] {
  const changes: ChangeItem[] = [];
  if (input.tier === 'light') {
    const line = lightLine(input);
    if (appendLightLine(input.rawText, line) !== input.rawText) {
      changes.push({
        kind: 'constraint',
        hint: '追加一条显式约束',
        before: truncate(firstLine(input.rawText), 60),
        after: line,
      });
    }
    return changes;
  }
  changes.push({
    kind: 'role',
    hint: '按开发者任务补角色',
    before: '（原文未声明）',
    after: input.language === 'en' ? 'You are a senior engineer…' : `你是一名${naturalRole(input)}。`,
  });
  if (!input.longMode) {
    changes.push({
      kind: 'constraint',
      hint: '补开发交付约束',
      before: '（原文未声明）',
      after: truncate(NATURAL_RULES_ZH[intentOf(input)].join(' '), 140),
    });
  }
  const assumptions = naturalAssumptions(input);
  if (assumptions) {
    changes.push({
      kind: 'assumption',
      hint: '把可合理默认的槽位写成默认假设',
      before: '（原文未声明）',
      after: truncate(assumptions, 140),
    });
  }
  if (input.tier === 'deep') {
    changes.push({
      kind: 'structure',
      hint: '深度档增加复述、分步与自检',
      before: '（原文未声明）',
      after: '复述理解 / 分步方案 / 自检清单',
    });
  }
  for (const item of placeholders) {
    changes.push({
      kind: 'placeholder',
      hint: `留出待补充项：${item.prompt}`,
      before: '（原文缺失）',
      after: `【待补充：${item.prompt}】`,
    });
  }
  return changes;
}

export interface CloudSlots {
  role?: string;
  requirements?: string[];
  assumptions?: string[];
  missing?: string[];
}

function cleanList(items: unknown, max: number, maxLength = 160): string[] {
  if (!Array.isArray(items)) return [];
  return items
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim().replace(/^[-*、)\s]+/, ''))
    .filter((item) => item.length > 0 && item.length <= maxLength)
    .slice(0, max);
}

/** 角色只接受工程身份，防止模型塞公司名或职级 */
function sanitizeRole(raw: string | undefined, input: RenderInput): string {
  const fallback = naturalRole(input);
  if (!raw) return fallback;
  const role = raw.trim().replace(/[。.!！]+$/, '');
  if (role.length === 0 || role.length > 24) return fallback;
  if (/\d/.test(role)) return fallback;
  if (!/(工程师|架构师|技术负责人|研发负责人|译者|分析师)$/.test(role)) return fallback;
  // 翻译请求给一个后端工程师角色，会把“翻译”变成“解释”，必须按意图约束
  if (intentOf(input) === 'translation' && !/(译者|翻译)$/.test(role)) return fallback;
  return role;
}

/**
 * 云端槽位模式：模型只提供语义内容，角色、结构、占位符与拼装由本地完成。
 * 这样既有模型的语言能力，又能保持格式与回退路径的确定性。
 */
export function renderFromSlots(input: RenderInput, slots: CloudSlots): RenderOutput {
  const intent = intentOf(input);
  const role = sanitizeRole(slots.role, input);
  const requirements = intent === 'translation'
    ? (input.language === 'en'
      ? ['Translate faithfully and convey only the facts and meaning in the source; add or remove nothing and keep every negation and limitation unchanged.']
      : ['忠实翻译原文，只传达原文已有的事实与含义，不增删信息，不改变原有的否定、限定或承诺。'])
    : cleanList(slots.requirements, 5);
  const assumptions = intent === 'translation' ? [] : cleanList(slots.assumptions, 3);
  const missing = intent === 'translation' && (knownOf(input)?.language || taskOf(input).translation?.targetLabel)
    ? []
    : cleanList(slots.missing, 3);
  const placeholders: Placeholder[] = missing.map((item, index) => ({
    slot: `cloud_${index}`,
    prompt: item,
    reason: '云端识别的信息缺口',
  }));

  const blocks = [`你是一名${role}。请完成下面这项任务：`, input.rawText];
  if (requirements.length > 0) {
    blocks.push(`请按以下要求完成：\n${requirements.map((item) => `- ${item}`).join('\n')}`);
  }
  if (assumptions.length > 0) blocks.push(`以下未说明的部分按默认假设处理：${assumptions.join('；')}。`);
  if (missing.length > 0) blocks.push(`如果缺少${missing.join('、')}，请先列出需要补充的信息，不要自行假设。`);

  const changes: ChangeItem[] = [
    {
      kind: 'role',
      hint: '云端槽位 + 本地装配：补开发者角色',
      before: '（原文未声明）',
      after: `你是一名${role}。`,
    },
  ];
  if (requirements.length > 0) {
    changes.push({
      kind: 'constraint',
      hint: '云端填充交付约束，本地拼装',
      before: '（原文未声明）',
      after: truncate(requirements.join(' '), 140),
    });
  }
  if (assumptions.length > 0) {
    changes.push({
      kind: 'assumption',
      hint: '云端给出默认假设',
      before: '（原文未声明）',
      after: truncate(assumptions.join('，'), 140),
    });
  }
  for (const item of placeholders) {
    changes.push({
      kind: 'placeholder',
      hint: `留出待补充项：${item.prompt}`,
      before: '（原文缺失）',
      after: `【待补充：${item.prompt}】`,
    });
  }

  return {
    text: blocks.join('\n\n'),
    // 骨架只保留本地固定句与角色，不包含模型生成的约束，便于事实校验
    skeleton: `你是一名${role}。请完成下面这项任务：\n\n`,
    placeholders,
    changes,
  };
}

export function renderPrompt(input: RenderInput): RenderOutput {
  const natural = input.style === 'natural';
  const intent = intentOf(input);
  const isSheet = taskOf(input).scene === 'spreadsheet';
  const slots = isSheet
    ? []
    : natural
      ? slotsForNatural(intent, input.rawText)
      : slotsForSections(intent, input.rawText);
  const cap = isSheet ? 0 : natural ? (input.tier === 'light' ? 0 : 3) : input.tier === 'light' ? 0 : input.tier === 'deep' ? 3 : 2;
  const placeholders = placeholdersFrom(slots, cap, input.language);

  const build = (raw: string): string => {
    if (input.tier === 'light') return appendLightLine(raw, lightLine(input));
    if (natural) {
      return input.language === 'en'
        ? renderNaturalEn(input, raw, placeholders)
        : renderNaturalZh(input, raw, placeholders);
    }
    return input.language === 'en'
      ? renderSectionsEn(input, raw, slots, placeholders)
      : renderSectionsZh(input, raw, slots, placeholders);
  };

  const text = build(input.rawText);
  const skeleton = build('');
  const { requirements, lengthLimits } = extractRequirementContext(input.rawText);
  const views = buildThreeStateView(input.rawText, text, lengthLimits.summary.value);
  return {
    text,
    skeleton,
    placeholders,
    changes: natural ? buildNaturalChanges(input, placeholders) : buildSectionsChanges(input, text, placeholders),
    originalText: views.originalText,
    displaySummary: views.displaySummary,
    deliverableText: views.deliverableText,
    requirements,
    lengthLimits,
    decision: taskOf(input),
  };
}

/**
 * notice 模式必须自带“边界声明”。
 *
 * notice 是一条独立的 user 消息，紧挨在用户原话之前。若只说“请按以下要求处理”，
 * 模型会把它当作用户说的第二句话来回应——表现为回答开头出现“好的，我会先给结论…”
 * 这类元话语，甚至把它当作待办任务复述一遍。把“无需回复 / 不要复述”写进同一段，
 * 是把指令和它的处置方式一起交代清楚，比事后从输出里过滤更可靠。
 */
const NOTICE_HEADER_ZH =
  '【执行约束 · 无需回复】以下要求作用于紧随其后的那条用户请求：直接按它执行，不要在回答中提及、引用或复述本段。';
const NOTICE_HEADER_EN =
  '[Execution constraints · no reply needed] The following applies to the user request right after this block: follow it directly, and do not mention, quote, or restate this block in your answer.';

const INLINE_HEADER_ZH = '接下来的一条用户请求，请按以下要求处理（原文在它之后，不要把本段当成新任务）：';
const INLINE_HEADER_EN =
  'Apply the following requirements to the next user request (the original request follows, do not treat this block as a new task):';

export interface ConstraintRenderOptions {
  /** 作为独立消息注入时置 true：换成带边界声明的头部 */
  notice?: boolean;
}

/**
 * 只产出「增量约束」，不含用户原文。
 * 用于 inject 模式：原文留在用户消息里，这段作为渠道注入的上下文（notice），
 * 避免同一段需求在模型上下文里出现两次。
 */
export function renderConstraintOnly(
  input: RenderInput,
  options: ConstraintRenderOptions = {},
): { text: string; placeholders: Placeholder[] } {
  if (input.tier === 'light' || intentOf(input) === 'chat') return { text: '', placeholders: [] };
  const intent = intentOf(input);
  const slots = slotsForNatural(intent, input.rawText);
  const placeholders = placeholdersFrom(slots, 3, input.language);
  const role = input.language === 'en' ? naturalRoleEn(input) : naturalRole(input);
  const rules = (input.language === 'en' ? NATURAL_RULES_EN : NATURAL_RULES_ZH)[intent] ?? [];
  const assumptions = naturalAssumptions(input);

  const lines: string[] = [];
  if (input.language === 'en') {
    lines.push(options.notice ? NOTICE_HEADER_EN : INLINE_HEADER_EN);
    lines.push(`- Role: ${role}`);
    for (const rule of rules) lines.push(`- ${rule}`);
    if (assumptions) lines.push(`- ${assumptions}`);
    if (placeholders.length > 0) {
      lines.push(`- If ${placeholders.map((item) => item.prompt).join(', ')} is missing, list what you need before answering; do not invent it.`);
    }
  } else {
    lines.push(options.notice ? NOTICE_HEADER_ZH : INLINE_HEADER_ZH);
    lines.push(`- 角色：${role}`);
    for (const rule of rules) lines.push(`- ${rule}`);
    if (assumptions) lines.push(`- ${assumptions}`);
    if (placeholders.length > 0) {
      lines.push(`- 如果缺少${placeholders.map((item) => item.prompt).join('、')}，请先列出需要补充的信息，不要自行假设。`);
    }
  }
  return { text: lines.join('\n'), placeholders };
}

/**
 * 轻改档的最小约束：只有一句，不套角色、不加槽位。
 *
 * 为什么需要它：`light` 档原本整条跳过注入，用户的体感是“同一类问题有时被增强、
 * 有时没有”。轻改档本身没有可执行的增量信息，硬塞骨架只会放大噪声；但“先结论、
 * 标注不确定”这条对任何问答都成立且成本极低，用它把覆盖口径补成连续的两档。
 */
export function renderMinimalConstraint(language: Language): string {
  return language === 'en'
    ? 'Answer directly and lead with the conclusion; mark anything uncertain and do not invent facts or numbers.'
    : '请直接回答，先给结论；不确定的地方明确标注，不要编造事实或数字。';
}
