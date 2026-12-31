/**
 * 显式深度改写：把一句话需求扩写成可执行规格。
 *
 * 与 inject 的关系：这条路径**永远由用户显式点击触发**，不参与自动注入。
 * 原因见 notice.ts：inject 必须同步，任何 await 都会让出时机；而改写要调模型。
 *
 * 两个 provider：
 * - `host-llm`：宿主提供的 llm 服务（dsh-llm），能真正生成内容；
 * - `local-template`：拿不到宿主模型时的兜底，按场景套标准清单 + 【待补充】占位。
 *   它不是“假装生成”——所有未知项都留占位符，不编造业务规则。
 */
import type {
  IntentKind,
  Language,
  RefineDelta,
  RefineDeltaItem,
  RefineDeltaKind,
  RefineDeltaStatus,
} from '../types.js';
import { decideTask, type TaskDecision, type TaskKnownFields, type TaskScene } from './classify.js';
import { detectSpecForm, schemaForScene, specFormLabel, specFormRule } from './spec-schema.js';
import { explicitSectionList, specHeadingTitles } from './outline.js';
import { sliceGraphemes } from './text.js';
import { extractRequirementContext, formatLengthLimit, type LengthLimit } from './preprocess.js';
import {
  buildAdReview,
  collectAdReviewInput,
  renderAdReviewTemplate,
  type AdReview,
  type AdReviewTemplate,
} from './ad-review.js';
import {
  buildListingFactCheck,
  renderListingFactCheckTemplate,
  type ListingFactCheck,
  type ListingFactCheckTemplate,
} from './listing-fact-check.js';
import {
  buildBuyerReplyBoundary,
  collectBuyerReplyInput,
  renderBuyerReplyBoundaryTemplate,
  type BuyerReplyBoundary,
  type BuyerReplyBoundaryTemplate,
} from './buyer-reply-boundary.js';

export interface AdReviewPromptOptions {
  template?: AdReviewTemplate | ListingFactCheckTemplate | BuyerReplyBoundaryTemplate | null;
  adReview?: AdReview | null;
  listingFactCheck?: ListingFactCheck | null;
  buyerReplyBoundary?: BuyerReplyBoundary | null;
}

export { formatLengthLimit, parseLengthLimits } from './preprocess.js';
export type { LengthLimit, LengthLimits, LengthUnit } from './preprocess.js';

export type RewriteProvider = 'profile' | 'host-llm' | 'deepseek-api' | 'local-template' | 'none';

export interface RewriteOutcome {
  text: string;
  provider: RewriteProvider;
  /** provider 为 profile 时，当前配置的展示名 */
  profileName?: string;
  /** 实际请求的模型名，用于界面标注来源 */
  model?: string;
  /** 主模型不可用后，本次实际改用的同配置候选模型 */
  modelFallback?: {
    from: string;
    to: string;
    /** 1-based：主模型是第 1 个候选 */
    index: number;
    poolSize: number;
    reason: 'quota' | 'rate' | 'error';
    /** 0.45：跨 provider 兜底时标注来源；同 provider 模型池不填，保持旧结构 */
    scope?: 'provider';
    fromProviderId?: string;
    fromProviderName?: string;
    toProviderId?: string;
    toProviderName?: string;
  };
  /** provider 为 local-template 时说明为什么没走模型 */
  fallbackReason?: string;
  /** 流式已出字后中断：保留已出文本，明确告知不完整，不落盘 */
  partial?: boolean;
  /** 中断原因（机器码，如 HTTP_429） */
  partialCode?: string;
}

const TODO = '【待补充：';

/** 场景模板：给的是该场景的通用清单，具体业务值一律留占位 */
interface SceneContext {
  lengthLimit: LengthLimit | null;
  decision?: TaskDecision;
  known?: TaskKnownFields;
}

interface Scene {
  name: TaskScene;
  build: (topic: string, language: Language, context?: SceneContext) => string;
}

function zhBlock(title: string, lines: string[]): string {
  return `${title}\n${lines.map((line) => `- ${line}`).join('\n')}`;
}

export type { TaskScene, TaskDecision } from './classify.js';

const CN_COUNTS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];

/** B09：表格 / CSV 任务的真实表格模板（不是分析报告，也不是软件工程方案） */
function buildSpreadsheetTemplate(topic: string, language: Language, context?: SceneContext): string {
  const sp = context?.decision?.spreadsheet;
  const columns = sp?.columns ?? [];
  const structureColumns = sp?.structureColumns ?? [];
  const effectiveColumns = columns.length > 0 ? columns : structureColumns;
  const colText = effectiveColumns.join('、');
  const countLabel = CN_COUNTS[effectiveColumns.length] ?? String(effectiveColumns.length);
  const pending = sp?.pendingColumns ?? [];
  const pendingNames = new Set(pending.map((item) => item.column));
  const derived = (sp?.derivedColumns ?? []).filter((column) => !pendingNames.has(column));
  const constraints = sp?.constraints ?? [];
  const stack = sp?.stack;
  const isCsv = sp?.format === 'csv' || sp?.operation === 'clean';
  const existing = sp?.existingStructure ?? 'none';
  const hasExisting = existing !== 'none';
  const explanation = sp?.explanationRequested ?? false;
  const existingLabel =
    existing === 'markdown_table' ? 'Markdown 表格' : existing === 'csv' ? 'CSV 数据' : existing === 'outline' ? '显式提纲' : '';

  if (language === 'en') {
    const lines: string[] = [`Handle this spreadsheet/CSV task:\n${topic}`, ''];
    lines.push('Table structure');
    if (effectiveColumns.length > 0) {
      lines.push(`- Keep these ${effectiveColumns.length} columns in order: ${colText}.`);
    } else {
      lines.push('- Keep the input columns in their original order; do not add or rename columns.');
    }
    if (sp?.preserveOrder) lines.push('- Preserve the given column order exactly.');
    if (hasExisting) {
      lines.push(`- Existing ${existingLabel} detected (${effectiveColumns.join(', ')}): keep its header, column order and existing rows; only fill gaps, do not stack generic sections.`);
    }
    lines.push('');
    lines.push('Columns and constraints');
    for (const column of derived) lines.push(`- ${column}: compute and keep this derived column.`);
    for (const item of pending) lines.push(`- ${item.column}: definition is pending; mark it "pending" (待定) and do not guess the formula or drop the column.`);
    if (constraints.some((item) => item.id === 'keep-header')) lines.push('- Keep the header row.');
    if (constraints.some((item) => item.id === 'protect-original')) lines.push('- Never overwrite the original file.');
    if (constraints.some((item) => item.id === 'leading-zero')) lines.push('- Preserve leading zeros.');
    if (constraints.some((item) => item.id === 'new-file')) lines.push('- Write the result to a new file.');
    if (stack) lines.push(`- Use ${stack} for the CSV processing.`);
    lines.push('');
    lines.push('Delivery & checks');
    lines.push(
      isCsv
        ? '- Output a script that reads the input CSV and writes the cleaned result to a new file; keep the header, leading zeros and original file untouched.'
        : `- Output a Markdown table whose header row is exactly: ${colText || 'the given columns in order'}.${explanation ? ' Add a brief note (1-2 sentences) after the table.' : ''}`,
    );
    lines.push('- Output only the table/CSV result and its brief note; do not add unrelated sections or software plans.');
    lines.push('- Check before delivery: column names, count and order match; pending items stay marked; all constraints above still hold.');
    return lines.join('\n');
  }

  const lines: string[] = [`请处理以下表格任务：\n${topic}`, ''];
  lines.push('表格结构');
  if (effectiveColumns.length > 0) {
    lines.push(`- 列名与顺序：${colText}（共${countLabel}列，顺序不变，按原顺序保留，不额外增列或改列名）`);
  } else {
    lines.push('- 列名与顺序：沿用输入已有表头和列顺序，不改列名，不额外增列');
  }
  if (hasExisting) {
    lines.push(`- 已有${existingLabel}：列名 ${effectiveColumns.join('、')}；保留已有表头、列顺序与已有内容，只补充缺漏`);
    lines.push('- 不叠加通用章节或软件工程方案，不改写已有行，不机械重排');
  }
  lines.push('');
  lines.push('列约束与派生项');
  for (const column of derived) lines.push(`- ${column}：按给定口径计算并保留该列`);
  for (const item of pending) {
    lines.push(`- ${item.column}：计算口径未明确，先标“待定”，不得自行补口径或删除该列`);
  }
  if (effectiveColumns.length > 0) lines.push('- 列数、列名与顺序均按给定，不额外增列，不改变列顺序');
  if (constraints.some((item) => item.id === 'keep-header')) lines.push('- 必须保留表头');
  if (constraints.some((item) => item.id === 'protect-original')) lines.push('- 禁止覆盖原文件，也不得改写原文件');
  if (constraints.some((item) => item.id === 'leading-zero')) lines.push('- 保留前导零（订单号等字段按文本保留）');
  if (constraints.some((item) => item.id === 'new-file')) lines.push('- 生成新文件保存处理结果');
  if (stack) lines.push(`- 使用 ${stack} 处理该 CSV 文件`);
  if (constraints.some((item) => item.id === 'preserve-existing-structure')) {
    lines.push('- 保留已有表头、列顺序与已有内容，只补充缺漏');
  }
  lines.push('');
  lines.push('交付与校验');
  if (isCsv) {
    lines.push('- 使用 Python 清洗订单 CSV 文件，输出可直接运行的 Python 脚本与清洗后的 CSV 新文件；保留原表头与前导零');
    lines.push('- 原文件保持原样，不在原文件上改写；处理结果写入新文件');
  } else {
    lines.push(`- 直接输出 Markdown 表格；第一行表头依次为：${effectiveColumns.length > 0 ? effectiveColumns.join(' | ') : '按给定列名与顺序'}`);
    if (explanation) lines.push('- 表格后补 1–2 句简要说明，说明列与待确认项，不增加额外列');
    lines.push('- 仅输出表格本身，不追加无关章节或软件工程方案');
  }
  lines.push('- 交付前逐项核对：列名、列数与列顺序一致；待定标识保留；上述约束全部满足');
  return lines.join('\n');
}

const SCENES: Scene[] = [
  {
    name: 'game',
    build: (topic, language) =>
      language === 'en'
        ? [
            `Build a runnable ${topic}.`,
            zhBlock('Goal', ['Open it and it runs immediately, no extra setup beyond the stated stack']),
            zhBlock('Features', [
              'Start / pause / restart',
              `Operating method: ${TODO}keyboard / mouse / touch]`,
              'Scoring and progress feedback',
              `End condition: ${TODO}collision / timeout / lives exhausted]`,
              'Show the final result when the game ends',
            ]),
            zhBlock('UI', ['Clean layout, visible operating hints', 'Score and state always visible']),
            zhBlock('Delivery', ['Readable structure, split by concern', 'Explain how to run it and the key design choices']),
            zhBlock('Acceptance', [`${TODO}what counts as done, e.g. 5 successful rounds without restarting]`]),
          ].join('\n\n')
        : [
            `请实现一个可运行的「${topic}」。`,
            zhBlock('目标', ['打开即可运行，除声明的技术栈外不依赖额外环境']),
            zhBlock('功能', [
              '开始 / 暂停 / 重新开始',
              `操作方式：${TODO}键盘方向键 / 鼠标 / 触屏]`,
              '得分与进度反馈',
              `结束条件：${TODO}碰撞 / 超时 / 生命耗尽]`,
              '结束时展示最终结果',
            ]),
            zhBlock('界面与体验', ['界面简洁，操作提示明确', '分数与当前状态始终可见']),
            zhBlock('交付', ['结构清晰，按职责拆分', '说明运行方式与关键实现思路']),
            zhBlock('验收', [`${TODO}怎样算完成，例如连续完成 5 轮不中断]`]),
          ].join('\n\n'),
  },
  {
    name: 'crud',
    build: (topic, language) =>
      language === 'en'
        ? [
            `Build a ${topic}.`,
            zhBlock('Goal', ['Support the full create / read / update / delete loop for the target entity']),
            zhBlock('Features', [
              `Entity and fields: ${TODO}entity name and its fields]`,
              'List view with pagination or filtering',
              'Create / edit with validation and clear error messages',
              'Delete with confirmation',
              `Permission model: ${TODO}who can do what]`,
            ]),
            zhBlock('UI', ['Table or list first, forms in a drawer or separate page', 'Empty state and loading state handled']),
            zhBlock('Delivery', ['Separate routing, validation and data access', 'Provide seed data or a way to reproduce locally']),
            zhBlock('Acceptance', [`${TODO}what counts as done, e.g. full loop works and invalid input is rejected]`]),
          ].join('\n\n')
        : [
            `请实现一个「${topic}」。`,
            zhBlock('目标', ['覆盖目标实体的新增 / 查询 / 修改 / 删除完整闭环']),
            zhBlock('功能', [
              `实体与字段：${TODO}实体名及其字段]`,
              '列表查询，支持分页或筛选',
              '新增与编辑，带校验和明确的错误提示',
              '删除需二次确认',
              `权限模型：${TODO}谁能做什么]`,
            ]),
            zhBlock('界面与体验', ['列表优先，表单用抽屉或独立页', '空状态与加载状态都要处理']),
            zhBlock('交付', ['路由、校验、数据访问分层', '提供种子数据或本地复现方式']),
            zhBlock('验收', [`${TODO}怎样算完成，例如完整闭环可用、非法输入被拦截]`]),
          ].join('\n\n'),
  },
  {
    name: 'crawler',
    build: (topic, language) =>
      language === 'en'
        ? [
            `Build a ${topic}.`,
            zhBlock('Goal', ['Reliably collect the target fields and persist them']),
            zhBlock('Features', [
              `Target and fields: ${TODO}site and fields to extract]`,
              'Request rate control and retry with backoff',
              'Deduplicate by stable key',
              `Storage: ${TODO}file / database / table schema]`,
              'Resume from a checkpoint after interruption',
            ]),
            zhBlock('Compliance', ['Respect robots.txt and site terms', 'Do not bypass access controls']),
            zhBlock('Delivery', ['Separate fetching, parsing and persistence', 'Log per-run counts: fetched / parsed / stored / failed']),
            zhBlock('Acceptance', [`${TODO}what counts as done, e.g. 100 records stored with 0 duplicates]`]),
          ].join('\n\n')
        : [
            `请实现一个「${topic}」。`,
            zhBlock('目标', ['稳定采集目标字段并落库，可重复运行']),
            zhBlock('功能', [
              `目标与字段：${TODO}站点及要提取的字段]`,
              '请求频率控制与失败重试（指数退避）',
              '按稳定键去重',
              `存储方式：${TODO}文件 / 数据库 / 表结构]`,
              '中断后可从中断点续跑',
            ]),
            zhBlock('合规', ['遵守 robots.txt 与站点条款', '不绕过访问控制']),
            zhBlock('交付', ['抓取、解析、落库三层分离', '每次运行输出计数：抓取 / 解析 / 入库 / 失败']),
            zhBlock('验收', [`${TODO}怎样算完成，例如 100 条入库且无重复]`]),
          ].join('\n\n'),
  },
  {
    name: 'spreadsheet',
    build: (topic, language, context) => buildSpreadsheetTemplate(topic, language, context),
  },
  {
    name: 'analysis',
    build: (topic, language, context) => {
      const known = context?.known;
      if (language === 'en') {
        const scopeLines: string[] = [];
        if (known?.site) scopeLines.push(`Site: ${known.site}`);
        if (known?.period) scopeLines.push(`Period: ${known.period}`);
        if (scopeLines.length === 0) scopeLines.push(`${TODO}time range, metric definitions, sample size]`);
        const dimLine = known?.groupBy ? `Split by: ${known.groupBy}` : `${TODO}split by channel / category / month]`;
        return [
          `Analyse the following: ${topic}.`,
          zhBlock('Goal', ['Answer one explicit question with data, not a list of metrics']),
          zhBlock('Data scope', scopeLines),
          zhBlock('Dimensions', [dimLine]),
          zhBlock('Output', ['Conclusion first, then supporting numbers', 'State the definition behind every key figure', `${TODO}delivery form: table / chart / one-line answer]`]),
          zhBlock('Acceptance', [`${TODO}what counts as a complete analysis]`]),
        ].join('\n\n');
      }
      const scopeLines: string[] = [];
      if (known?.site) scopeLines.push(`站点：${known.site}`);
      if (known?.period) scopeLines.push(`时间范围：${known.period}`);
      if (scopeLines.length === 0) scopeLines.push(`${TODO}时间区间、口径定义、样本量]`);
      const dimLine = known?.groupBy ? `按${known.groupBy}分组` : `${TODO}按什么拆（渠道 / 品类 / 客户 / 月度）]`;
      return [
        `请完成「${topic}」的分析。`,
        zhBlock('目标', ['用一个明确结论回答一个问题，而不是罗列指标']),
        zhBlock('数据范围', scopeLines),
        zhBlock('分析维度', [dimLine]),
        zhBlock('输出', ['结论先行，再给支撑数据', '关键数字标注口径', `${TODO}交付形式：表格 / 图表 / 一句话结论]`]),
        zhBlock('验收', [`${TODO}怎样算分析到位]`]),
      ].join('\n\n');
    },
  },
  {
    name: 'writing',
    // 裸“写/方案”会把“写回复客户投诉”“设计工具房方案”带进写作场景；
    // 这里只认“写 + 写作产物”和“写/汇报/总结 + 方案”，行业方案留给 research。
    build: (topic, language, context) => {
      const known = context?.known;
      const recipient = known?.recipient;
      if (language === 'en') {
        return [
          `Write ${topic}.`,
          zhBlock('Reader', [recipient ? `Recipient: ${recipient}` : `${TODO}who reads it and what they care about]`]),
          zhBlock('Structure', ['Conclusion first, then supporting points', 'One point per paragraph']),
          zhBlock('Must include', [`${TODO}facts, numbers or sections that cannot be omitted]`]),
          zhBlock('Length', [context?.lengthLimit ? `Limit: ${formatLengthLimit(context.lengthLimit, 'en')}` : `${TODO}target length]`]),
          zhBlock('Tone', ['Concrete, no filler adjectives']),
        ].join('\n\n');
      }
      return [
        `请撰写「${topic}」。`,
        zhBlock('读者', [recipient ? `收件人：${recipient}` : `${TODO}写给谁看、他最关心什么]`]),
        zhBlock('结构', ['结论先行，再展开支撑点', '每段只讲一件事']),
        zhBlock('必须包含', [`${TODO}不能省略的事实、数字或章节]`]),
        zhBlock('篇幅', [context?.lengthLimit ? `上限：${formatLengthLimit(context.lengthLimit)}` : `${TODO}目标篇幅]`]),
        zhBlock('语气', ['具体、克制，不用空洞形容词']),
      ].join('\n\n');
    },
  },
  {
    name: 'translation',
    build: (_topic, language, context) => {
      const translation = context?.decision?.translation;
      const material = translation?.sourceMaterial ?? _topic;
      const targetZh = translation?.targetLabel ?? '中文';
      if (language === 'en') {
        const targetEn = targetZh === '英文' ? 'English' : targetZh === '中文' ? 'Chinese' : targetZh;
        return [
          'Translation task. Deliver only the translation.',
          zhBlock('Source material', [material]),
          zhBlock('Target language', [targetEn]),
          zhBlock('Requirements', [
            'Convey the original meaning and every fact faithfully',
            'Do not add information, notes, extra paragraphs, or new claims that are not in the source',
            'Do not omit or soften any negation or limitation in the source',
          ]),
        ].join('\n\n');
      }
      return [
        '翻译任务：只交付译文。',
        zhBlock('原始材料', [material]),
        zhBlock('目标语言', [targetZh]),
        zhBlock('要求', [
          '忠实传达原意与全部事实，不改变原有否定和限定',
          '不添加原始材料没有的信息、附注或额外段落',
          '不增删细节，不把否定改成肯定',
        ]),
      ].join('\n\n');
    },
  },
  {
    name: 'life',
    build: (topic, language, context) => {
      const known = context?.known;
      const channel = known?.channel;
      if (language === 'en') {
        return [
          `Handle the following: ${topic}.`,
          zhBlock('Goal', ['State exactly what the other side should do, and the next step']),
          zhBlock('Provide', [`${TODO}order id or item reference]`, `${TODO}deadline]`]),
          zhBlock('Message', ['Facts first: order time and current status', 'Then the request: ship / refund / resend', `${TODO}channel: chat / phone / email]`]),
          zhBlock('Acceptance', ['The other side gives a clear outcome and a time']),
        ].join('\n\n');
      }
      return [
        `请处理「${topic}」。`,
        zhBlock('目标', ['说清楚要对方做什么，以及下一步是什么']),
        zhBlock('需要提供', [`${TODO}订单号或对象]`, `${TODO}期望时间]`]),
        zhBlock('沟通要点', ['先陈述事实：下单时间、当前状态', '再说明诉求：发货 / 退款 / 补发', channel ? `渠道：${channel}` : `${TODO}渠道：在线客服 / 电话 / 邮件]`]),
        zhBlock('验收', ['对方给出明确处理结论与时间点']),
      ].join('\n\n');
    },
  },
];

/** 没命中任何场景时的通用骨架 */
function genericBuild(topic: string, language: Language, known?: TaskKnownFields): string {
  const stack = known?.stack;
  if (language === 'en') {
    return [
      `Do the following: ${topic}.`,
      zhBlock('Goal', ['State the outcome in one sentence after finishing']),
      zhBlock('Requirements', [`${TODO}core requirements, one per line]`, `Edge cases: ${TODO}what happens on invalid input or failure]`]),
      zhBlock('Delivery', ['Explain how to run or verify it', stack ? `Implementation: ${stack}` : `Stack: ${TODO}if not specified]`]),
      zhBlock('Acceptance', [`${TODO}what counts as done]`]),
    ].join('\n\n');
  }
  return [
    `请完成：${topic}。`,
    zhBlock('目标', ['完成后用一句话说明达到的效果']),
    zhBlock('要求', [`${TODO}核心要求，逐条列出]`, `边界与异常：${TODO}非法输入或失败时如何处理]`]),
    zhBlock('交付', ['说明如何运行或验证', stack ? `实现方式：${stack}` : `技术栈：${TODO}未指定时补充]`]),
    zhBlock('验收', [`${TODO}怎样算完成]`]),
  ].join('\n\n');
}

/**
 * 场景识别：只委托 B03 单一任务决定，不再维护第二套匹配规则。
 * 保留 intent 参数兼容旧调用者。
 */
export function detectScene(rawText: string, intent?: IntentKind): TaskScene {
  return decideTask(rawText, intent ? { intent } : {}).scene;
}

/**
 * B01/B02：完整保留原文（只去掉“帮我/麻烦”这类客套前缀），不压空白、不截断；
 * 换行、编号、全角字符与 emoji/组合字符原样进入模板，避免丢失句尾限制。
 */
function topicOf(rawText: string): string {
  return String(rawText ?? '')
    .trim()
    .replace(/^(?:请)?(?:帮我|麻烦|帮忙|给我)\s*/u, '')
    .trim();
}

export function localRewrite(
  rawText: string,
  intent: IntentKind,
  language: Language,
  decision?: TaskDecision,
): RewriteOutcome {
  const topic = topicOf(rawText);
  const task = decision ?? decideTask(rawText, { intent, language });
  const scene = SCENES.find((item) => item.name === task.scene);
  const lengthLimit = extractRequirementContext(rawText).lengthLimits.deliverable;
  const context: SceneContext = { lengthLimit, decision: task, known: task.known };
  const text = scene ? scene.build(topic, language, context) : genericBuild(topic, language, task.known);
  // 模板历史里用的是 ASCII `]` 收尾；统一成中文 `】`，否则前端无法识别占位符
  return { text: text.replace(/【待补充：([^\]\n]*)\]/g, '【待补充：$1】'), provider: 'local-template' };
}

/** 补充要求里的字数上限：中文「300 字」/ 英文「300 characters」；无有效值返回 0 */
export function parseCharCap(text: string): number {
  const normalized = String(text ?? '').replace(/[０-９]/g, (digit) => String.fromCharCode(digit.charCodeAt(0) - 0xfee0));
  const match = normalized.match(/(\d{2,4})\s*(?:个?字|characters?|chars?)/i);
  const value = match ? Number(match[1]) : 0;
  return Number.isFinite(value) && value >= 20 && value <= 5000 ? value : 0;
}

/** 中文「300 字」按汉字计，英文 characters 才按 JS 字符计 */
export function countHanzi(text: string): number {
  return (String(text ?? '').match(/[\u3400-\u9fff]/g) ?? []).length;
}

export function measureSpecLength(text: string, language: Language): number {
  const raw = String(text ?? '');
  return language === 'en' ? raw.length : countHanzi(raw);
}

export interface TemplateFirstTrimResult {
  text: string;
  originalPreserved: boolean;
  removedTemplateChars: number;
  overCapByOriginal: boolean;
}

function splitKeepingNewlines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

/**
 * B01：超限时先去掉原文之外的模板说明与占位，不裁剪原文原意。
 * 原文本身超过上限时也完整保留原文，并标记 overCapByOriginal。
 */
export function trimTemplateBeforeOriginal(
  renderedText: string,
  originalText: string,
  maxChars: number,
  language: Language = 'zh',
): TemplateFirstTrimResult {
  const rendered = String(renderedText ?? '');
  const original = String(originalText ?? '');
  if (original.length === 0 || maxChars <= 0 || !rendered.includes(original)) {
    return { text: rendered, originalPreserved: false, removedTemplateChars: 0, overCapByOriginal: false };
  }
  const beforeMeasure = measureSpecLength(rendered, language);
  if (beforeMeasure <= maxChars) {
    return { text: rendered, originalPreserved: true, removedTemplateChars: 0, overCapByOriginal: false };
  }
  const start = rendered.indexOf(original);
  const before = rendered.slice(0, start);
  const after = rendered.slice(start + original.length);

  // 先整体去掉原文之后的模板说明
  let candidate = `${before}${original}`;
  if (measureSpecLength(candidate, language) > maxChars) {
    const beforeParts = splitKeepingNewlines(before);
    for (let index = beforeParts.length - 1; index >= 0; index -= 1) {
      const nextParts = beforeParts.slice(0, index).concat(beforeParts.slice(index + 1));
      const next = `${nextParts.join('')}${original}`;
      candidate = next;
      if (measureSpecLength(next, language) <= maxChars) break;
    }
  }
  if (measureSpecLength(candidate, language) > maxChars) candidate = original;
  const afterMeasure = measureSpecLength(candidate, language);
  return {
    text: candidate,
    originalPreserved: true,
    removedTemplateChars: Math.max(0, beforeMeasure - afterMeasure),
    overCapByOriginal: afterMeasure > maxChars,
  };
}

/** expand 交付形态：窗口只由形态决定，不在产品里按 baseline id 写死。 */
export type DeliverableKind = 'email' | 'weekly' | 'life' | 'oral' | 'jd' | 'notice' | 'generic';

export function detectDeliverableKind(text: string): DeliverableKind {
  const raw = String(text ?? '');
  // 口播优先于生活话术：直播话术既像「话术」又像「口播」，应按口播窗口。
  if (/口播|短视频|直播话术/u.test(raw)) return 'oral';
  // 0.53.24：单独的「5 秒超时」是接口/命令约束，不是口播；数字秒必须同时出现口播语境。
  if (/\d{2,3}\s*秒.{0,8}(?:口播|视频|话术)/u.test(raw)) return 'oral';
  if (/邮件|e-?mail/i.test(raw)) return 'email';
  if (/周报|日报|月报|汇报/u.test(raw)) return 'weekly';
  if (/(?:招聘|职位描述|\bJD\b)/iu.test(raw)) return 'jd';
  if (/通知|公告|家长/u.test(raw)) return 'notice';
  if (/朋友圈|文案|话术|道歉|祝福/u.test(raw)) return 'life';
  return 'generic';
}

export function deliverableWindow(kind: DeliverableKind): [number, number] {
  switch (kind) {
    case 'email':
      return [200, 300];
    case 'weekly':
      return [200, 600];
    case 'life':
      return [150, 200];
    case 'oral':
      return [180, 220];
    case 'jd':
      return [200, 600];
    case 'notice':
      return [200, 600];
    default:
      return [200, 600];
  }
}

/** expand 的用户上限：与 parseCharCap 同源，单独导出便于判分与产品共用。 */
export function parseExpandCharCap(text: string): number {
  return parseCharCap(text);
}

/**
 * expand 硬上限：用户更小的上限优先；否则按形态窗口，且不超过产品总预算 600。
 * 用户要 800 字时仍按形态窗口交付，这是产品预算，不是用户上限。
 */
export function expandHardCap(sourceText: string, constraintText: string, _language: Language = 'zh'): number {
  const requested = parseExpandCharCap(`${sourceText}\n${constraintText}`);
  const [, formMax] = deliverableWindow(detectDeliverableKind(sourceText));
  const productMax = Math.min(formMax, 600);
  return requested > 0 ? Math.min(requested, productMax) : productMax;
}

/**
 * 压缩模型偶尔会在每个小节重抄“交付形态”。这不是新约束，只是重复：
 * 只保留第一次出现的完全相同的那一行，其余逐字删掉，正文其他内容不动。
 */
export function dedupeDeliveryFormLines(text: string): string {
  const lines = String(text ?? '').split(/\r?\n/);
  const formLine = /^\s*(交付形态|Delivery form)\s*[：:]\s*(.*?)\s*$/i;
  const out: string[] = [];
  let firstKey: string | undefined;
  for (const line of lines) {
    const match = formLine.exec(line);
    if (match) {
      const key = `${match[1].toLowerCase()}|${match[2].trim().toLowerCase()}`;
      if (firstKey === undefined) {
        firstKey = key;
        out.push(line);
        continue;
      }
      if (key === firstKey) continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

function trimKey(value: string): string {
  return String(value ?? '').toLowerCase().replace(/\s+/g, '');
}

interface TrimClause {
  text: string;
  start: number;
  end: number;
}

/** 保序切出逗号/顿号/分号级从句；分隔符留在前一个从句里，删除时不丢句子结构。 */
function splitClausesForTrim(line: string): TrimClause[] {
  const clauses: TrimClause[] = [];
  const pattern = /([^，,、；;。！？!?]+)([，,、；;。！？!?]?)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(line)) !== null) {
    const text = String(match[0] ?? '');
    if (text.trim().length === 0) continue;
    clauses.push({ text, start: match.index, end: match.index + text.length });
  }
  return clauses;
}

/** 删掉一个区间后清理悬空逗号/重复标点，并保留原来的句末标点。 */
function cleanupTrimmedLine(line: string, finalPunctuation: string): string {
  let out = line
    .replace(/[ \t]+/g, ' ')
    .replace(/([，,、；;])\s*(?=[，,、；;])/g, '')
    .replace(/[，,、；;]\s*([。！？!?])/g, '$1')
    .replace(/^\s*[，,、；;]+/g, '')
    .trim();
  if (finalPunctuation.length > 0) {
    out = out.replace(/[，,、；;]+$/g, '');
    if (!/[。！？!?]$/.test(out)) out += finalPunctuation;
  } else {
    out = out.replace(/[，,、；;]+$/g, '');
  }
  // 0.49 T3：整句被删空后只剩标点时不留下「。」这种空行，避免 trim 产出
  // 「目标\n。」的垃圾小节；返回空串由调用方保留为段落分隔。
  if (!/[^\s，,、；;。！？!?]/.test(out)) return '';
  return out;
}

function removeTrimSpan(line: string, start: number, end: number, finalPunctuation: string): string {
  return cleanupTrimmedLine(`${line.slice(0, start)}${line.slice(end)}`, finalPunctuation);
}

function anchorKeyList(values: string[]): string[] {
  return [...new Set(values.map((value) => String(value ?? '').trim()).filter((value) => value.length > 0))].map(trimKey);
}

/** 小节标题整词锚点：压缩后不接受「界面与体验 → 界面」这类简写。 */
export function sectionTitleAnchors(titles: string[]): string[] {
  return [
    ...new Set(
      titles
        .map((title) => String(title ?? '').replace(/^#{1,6}\s+/, '').replace(/[：:]\s*$/, '').replace(/\*\*/g, '').trim())
        .filter((title) => title.length >= 2),
    ),
  ];
}

function expandTitleLabel(label: string, titles: string[]): string | null {
  const normalized = label.replace(/\s+/g, '').trim();
  if (normalized.length < 2) return null;
  // 已经是完整标题就不再扩展：否则「交付」会被「交付形态」前缀匹配改名，
  // 把 schema 里的独立小节 交付 误并成交付形态。
  if (titles.some((title) => title.replace(/\s+/g, '') === normalized)) return null;
  const candidates = titles.filter((title) => title !== normalized && title.startsWith(normalized));
  return candidates.length === 1 ? candidates[0] : null;
}

/**
 * 0.46 T2：把压缩/精修后的小节标题简写还原成基线整词。
 * 只改标题标签（`界面：` → `界面与体验：`），不动正文，不新增小节。
 */
export function restoreWholeWordTitles(spec: string, titles: string[]): string {
  const anchors = sectionTitleAnchors(titles);
  const source = String(spec ?? '');
  if (anchors.length === 0 || source.trim().length === 0) return source;

  return source
    .split(/\r?\n/)
    .map((line) => {
      if (line.trim().length === 0) return line;

      // `## 界面` / `**界面**`：整行都是标题（句子行不算，避免误改正文）
      const heading = /^(\s*(?:#{1,6}\s+)?(?:\*\*)?)([^：:\n*]{1,24}?)((?:\*\*)?\s*)$/.exec(line);
      if (heading && heading[2].trim().length > 0 && !/[。！？!?，,；;]/.test(heading[2])) {
        const full = expandTitleLabel(heading[2], anchors);
        if (full) return `${heading[1]}${full}${heading[3]}`;
      }

      // `界面：正文` / `- **界面**：正文`
      const inline = /^(\s*(?:[-*•·+]\s+)?(?:\*\*)?)([^：:\n*]{1,24}?)((?:\*\*)?\s*[：:]\s*)([\s\S]*)$/.exec(line);
      if (inline) {
        const full = expandTitleLabel(inline[2], anchors);
        if (full) return `${inline[1]}${full}${inline[3]}${inline[4]}`;
      }
      return line;
    })
    .join('\n');
}

/** 整词锚点缺失：标题被简写或整节丢失时返回缺失的整词。 */
export function missingSectionTitleAnchors(spec: string, titles: string[]): string[] {
  const anchors = sectionTitleAnchors(titles);
  if (anchors.length === 0) return [];
  const normalized = String(spec ?? '').replace(/[ \t]+/g, '');
  return anchors.filter((anchor) => !normalized.includes(anchor.replace(/\s+/g, '')));
}

function anchorHits(text: string, anchors: string[]): number {
  const key = trimKey(text);
  return anchors.reduce((count, anchor) => count + (key.includes(anchor) ? 1 : 0), 0);
}

function anchorOccurrences(text: string, anchor: string): number {
  const key = trimKey(text);
  if (anchor.length === 0) return 0;
  let count = 0;
  let from = 0;
  while (from <= key.length - anchor.length) {
    const at = key.indexOf(anchor, from);
    if (at < 0) break;
    count += 1;
    from = at + anchor.length;
  }
  return count;
}

/**
 * 低上限压缩的确定性兜底：先删不含锚点的整句，再删不含锚点的从句；
 * 仍然超限时，才允许牺牲最多 20% 的锚点（保持覆盖率 ≥0.8），
 * 标题与「交付形态」行永远保留；删到只剩标题仍超限时返回 null，交由
 * 调用方显式标 cap_failed，绝不静默截断。
 */
export function trimSpecToCap(
  spec: string,
  capChars: number,
  language: Language,
  criticalAnchors: string[] = [],
  headings: string[] = [],
  minChars = 0,
  anchorFloor = 0.8,
): { text: string; removedSentences: number } | null {
  const cap = Math.max(1, Math.floor(capChars));
  let text = String(spec ?? '');
  if (measureSpecLength(text, language) <= cap) return { text, removedSentences: 0 };

  const headingSet = new Set(
    headings
      .map((heading) => heading.replace(/^#{1,6}\s+/, '').replace(/[：:]\s*$/, '').trim())
      .filter((heading) => heading.length > 0),
  );
  const headingOfLine = (line: string): string | null => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return null;
    if (/^#{1,6}\s+/.test(trimmed)) {
      return trimmed.replace(/^#{1,6}\s+/, '').replace(/[：:]\s*$/, '').trim();
    }
    const normalized = trimmed.replace(/[：:]\s*$/, '').trim();
    const base = normalized.replace(/[（(].*$/, '').trim();
    if (headingSet.has(normalized)) return normalized;
    if (base.length > 0 && headingSet.has(base)) return base;
    return null;
  };
  /**
   * 行内式标题（`目标：竞品爬虫…`）的标签前缀长度。
   * 0.49 T3：这类行不能整行删（会丢小节），但标签后的正文可以删；
   * 删除区间不允许越过这个前缀。
   */
  const inlineHeadingPrefix = (line: string): number => {
    const match = /^(\s*)([^：:\n]{1,24}[：:])\s*/.exec(line);
    if (!match) return 0;
    const label = match[2].replace(/[：:]\s*$/, '').trim();
    const base = label.replace(/[（(].*$/, '').trim();
    if (headingSet.has(label) || (base.length > 0 && headingSet.has(base))) return match[0].length;
    return 0;
  };
  const isProtected = (line: string): boolean => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return true;
    if (/^#{1,6}\s+/.test(trimmed)) return true;
    if (/^(交付形态|Delivery form)\s*[：:]/i.test(trimmed)) return true;
    return headingOfLine(line) !== null;
  };
  const anchors = anchorKeyList(criticalAnchors);
  // 0.53.22：expand 硬化要求锚点 100%（anchorFloor=1.0）；refine 旧调用仍为 80%。
  // 起始文本锚点已经低于下限时，不允许把下限抬到起始命中数以上，否则任何删除都会被拒。
  const initialHits = anchorHits(text, anchors);
  const floor = Math.max(0, Math.min(1, anchorFloor));
  const minAnchorHits = Math.min(Math.ceil(anchors.length * floor), initialHits);
  const minLength = Math.max(0, Math.floor(minChars));
  const containsAnchor = (unit: string): boolean => anchorHits(unit, anchors) > 0;

  const lines = text.split(/\r?\n/);
  let removedSentences = 0;

  // 0.49 T3：按小节权重删句。先删正文多的小节，避免「目标/功能被删空、数据与接口
  // 还留着长句」的畸形结果；多小节时某节删完至少保留 10 个汉字，单小节不设下限
  // （否则「整句 vs 从句」的选择会被权重带偏，反而留下更长的句子）。
  const sectionStarts = new Set<number>();
  for (let index = 0; index < lines.length; index += 1) {
    if (headingOfLine(lines[index] ?? '') !== null) sectionStarts.add(index);
  }
  const MIN_SECTION_KEEP = sectionStarts.size >= 2 ? 10 : 1;
  const sectionStart: number[] = [];
  let currentSection = -1;
  for (let index = 0; index < lines.length; index += 1) {
    if (headingOfLine(lines[index] ?? '') !== null) currentSection = index;
    sectionStart[index] = currentSection;
  }
  const sectionBodyLength = (start: number): number => {
    if (start < 0) return Number.MAX_SAFE_INTEGER;
    let total = 0;
    for (let index = start + 1; index < lines.length; index += 1) {
      if (sectionStart[index] !== start) continue;
      total += measureSpecLength(lines[index] ?? '', language);
    }
    return total;
  };

  const tryRemove = (lineIndex: number, start: number, end: number, finalPunctuation: string): boolean => {
    const line = lines[lineIndex] ?? '';
    const next = removeTrimSpan(line, start, end, finalPunctuation);
    if (next === line) return false;
    const candidate = [...lines];
    candidate[lineIndex] = next;
    const candidateText = candidate.join('\n');
    // expand 硬化传 minChars：裁剪不能把正文压到形态下限以下；压不下去就由调用方标 trimFailed/underMin。
    if (minLength > 0 && measureSpecLength(candidateText, language) < minLength) return false;
    if (anchorHits(candidateText, anchors) < minAnchorHits) return false;
    lines[lineIndex] = next;
    text = candidateText;
    removedSentences += 1;
    return true;
  };

  const sentenceSpans = (line: string): Array<{ start: number; end: number; text: string }> => {
    const clauses = splitClausesForTrim(line);
    const spans: Array<{ start: number; end: number; text: string }> = [];
    let start = -1;
    let end = -1;
    let body = '';
    for (const clause of clauses) {
      if (start < 0) start = clause.start;
      end = clause.end;
      body += clause.text;
      if (/[。！？!?；;]$/.test(clause.text.trim())) {
        spans.push({ start, end, text: body });
        start = -1;
        end = -1;
        body = '';
      }
    }
    if (start >= 0 && body.trim().length > 0) spans.push({ start, end, text: body });
    return spans;
  };

  type SpanCandidate = {
    line: number;
    start: number;
    end: number;
    length: number;
    remaining: number;
    final: string;
  };
  const prefersCandidate = (current: SpanCandidate | null, candidate: SpanCandidate): boolean => {
    if (!current) return true;
    const currentKeeps = current.remaining >= MIN_SECTION_KEEP;
    const candidateKeeps = candidate.remaining >= MIN_SECTION_KEEP;
    if (currentKeeps !== candidateKeeps) return candidateKeeps;
    return candidate.length > current.length;
  };

  while (measureSpecLength(text, language) > cap) {
    let changed = false;

    // 第一遍：整句不含锚点
    let bestSentence: SpanCandidate | null = null;
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? '';
      if (line.trim().length === 0 || isProtected(line)) continue;
      const final = (line.match(/[。！？!?]\s*$/)?.[0] ?? '').trim();
      const prefix = inlineHeadingPrefix(line);
      for (const span of sentenceSpans(line)) {
        if (span.start < prefix) continue;
        if (containsAnchor(span.text)) continue;
        const length = measureSpecLength(span.text, language);
        const remaining = sectionBodyLength(sectionStart[index] ?? -1) - length;
        const candidate: SpanCandidate = { line: index, start: span.start, end: span.end, length, remaining, final };
        if (prefix > 0 && remaining < 1) continue;
        if (prefersCandidate(bestSentence, candidate)) bestSentence = candidate;
      }
    }
    if (bestSentence) changed = tryRemove(bestSentence.line, bestSentence.start, bestSentence.end, bestSentence.final);

    // 第二遍：从句不含锚点
    if (!changed) {
      let bestClause: SpanCandidate | null = null;
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] ?? '';
        if (line.trim().length === 0 || isProtected(line)) continue;
        const final = (line.match(/[。！？!?]\s*$/)?.[0] ?? '').trim();
        const prefix = inlineHeadingPrefix(line);
        for (const clause of splitClausesForTrim(line)) {
          if (clause.start < prefix) continue;
          if (containsAnchor(clause.text)) continue;
          const length = measureSpecLength(clause.text, language);
          if (length <= 0) continue;
          const remaining = sectionBodyLength(sectionStart[index] ?? -1) - length;
          const candidate: SpanCandidate = { line: index, start: clause.start, end: clause.end, length, remaining, final };
          if (prefix > 0 && remaining < 1) continue;
          if (prefersCandidate(bestClause, candidate)) bestClause = candidate;
        }
      }
      if (bestClause) changed = tryRemove(bestClause.line, bestClause.start, bestClause.end, bestClause.final);
    }

    // 第三遍：牺牲锚点，但始终保留 ≥80%；优先重复锚点、短从句、括号/引号补充
    if (!changed) {
      type Sacrifice = SpanCandidate & { lost: number };
      let best: Sacrifice | null = null;
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] ?? '';
        if (line.trim().length === 0 || isProtected(line)) continue;
        const final = (line.match(/[。！？!?]\s*$/)?.[0] ?? '').trim();
        const prefix = inlineHeadingPrefix(line);
        for (const clause of splitClausesForTrim(line)) {
          if (clause.start < prefix) continue;
          if (!containsAnchor(clause.text)) continue;
          const without = removeTrimSpan(line, clause.start, clause.end, final);
          if (without === line) continue;
          const candidateText = [...lines.slice(0, index), without, ...lines.slice(index + 1)].join('\n');
          if (anchorHits(candidateText, anchors) < minAnchorHits) continue;
          const lost = anchors.filter(
            (anchor) => anchorOccurrences(line, anchor) > 0 && anchorOccurrences(without, anchor) === 0,
          ).length;
          const length = measureSpecLength(clause.text, language);
          const remaining = sectionBodyLength(sectionStart[index] ?? -1) - length;
          const candidate: Sacrifice = { line: index, start: clause.start, end: clause.end, length, remaining, lost, final };
          if (
            !best ||
            candidate.lost < best.lost ||
            (candidate.lost === best.lost && candidate.remaining >= MIN_SECTION_KEEP && best.remaining < MIN_SECTION_KEEP) ||
            (candidate.lost === best.lost &&
              (candidate.remaining >= MIN_SECTION_KEEP) === (best.remaining >= MIN_SECTION_KEEP) &&
              candidate.length > best.length)
          ) {
            best = candidate;
          }
        }
      }
      if (best) changed = tryRemove(best.line, best.start, best.end, best.final);
    }

    if (!changed) break;
  }
  if (measureSpecLength(text, language) > cap) return null;
  // 删空的行会留下连续空行；只压缩空行，不影响汉字数。
  return { text: text.replace(/\n{3,}/g, '\n\n').replace(/[ \t]+$/gm, ''), removedSentences };
}

/**
 * 二次压缩专用提示词：只减措辞，不动结构、数字、字段名与约束。
 * 独立于 refine 主提示词，避免「保留全部约束」与「压到上限」在同一段里互相拉扯。
 */
export function buildCompressMessages(
  currentSpec: string,
  capChars: number,
  language: Language,
  sectionCount = 0,
  anchors: string[] = [],
  capFirst = false,
  hardCapChars = 0,
  options: {
    mustKeepAnchors?: string[];
    optionalAnchors?: string[];
    anchorHints?: Array<{ section: string; anchors: string[] }>;
  } = {},
): { system: string; user: string } {
  // 0.46 T2：capChars 是软目标（300 字档取 292），hardCapChars 才是绝对上限；
  // 不传 hardCap 时保持 0.45 语义（cap 即硬上限，目标 = 96% cap）。
  const cap = Math.max(20, Math.floor(capChars));
  const hardCap =
    Number.isFinite(hardCapChars) && hardCapChars > cap ? Math.floor(hardCapChars) : cap;
  const target = hardCap > cap ? cap : Math.max(20, Math.floor(cap * 0.96));
  const sections = Math.max(1, Math.floor(sectionCount));
  const bodyBudget = Math.max(8, Math.floor((target - 24) / sections));
  const anchorList = [...new Set(anchors.map((item) => String(item ?? '').trim()).filter((item) => item.length > 0))];
  // 0.49 T3：低上限把锚点拆成 mustKeep / optional，明确「只允许从 optional 里省」，
  // 避免模型为了凑 120 字先删数字和字段名。
  const mustAnchors = [...new Set((options.mustKeepAnchors ?? []).map((item) => String(item ?? '').trim()).filter((item) => item.length > 0))];
  const optionalAnchors = [...new Set((options.optionalAnchors ?? []).map((item) => String(item ?? '').trim()).filter((item) => item.length > 0))];
  // 0.50 T1：锚点→小节映射；模型不用猜「这个字段该放哪一节」。
  const anchorHints = (options.anchorHints ?? [])
    .map((hint) => ({
      section: String(hint?.section ?? '').trim(),
      anchors: [...new Set((hint?.anchors ?? []).map((item) => String(item ?? '').trim()).filter((item) => item.length > 0))],
    }))
    .filter((hint) => hint.section.length > 0 && hint.anchors.length > 0);
  const hintRule = (zh: boolean): string[] =>
    anchorHints.length === 0
      ? []
      : [
          zh
            ? `0h2. 按小节补回锚点（放在基线所属小节里，可原样粘贴）：${anchorHints
                .map((hint) => `${hint.section}：${hint.anchors.join('、')}`)
                .join('；')}。`
            : `0h2. Put each anchor back into its baseline section (paste verbatim if needed): ${anchorHints
                .map((hint) => `${hint.section}: ${hint.anchors.join(', ')}`)
                .join('; ')}.`,
        ];
  const anchorRule = (zh: boolean): string[] => {
    if (anchorList.length === 0) return [];
    const must = mustAnchors.length > 0 ? mustAnchors : anchorList;
    const lines = [
      zh
        ? `0h. 以下锚点来自基线，必须逐字出现（英文标识符、数字、单位、引号短语不计汉字）：${must.join('、')}。`
        : `0h. These baseline anchors must appear verbatim (identifiers, numbers, units, quoted phrases cost no characters): ${must.join(', ')}.`,
    ];
    lines.push(...hintRule(zh));
    if (mustAnchors.length > 0 && optionalAnchors.length > 0) {
      lines.push(
        zh
          ? `0i. 压不下时可省略的低优先词（只允许从这里省）：${optionalAnchors.join('、')}。`
          : `0i. Low-priority anchors that may be omitted only when necessary (never drop anything outside this list): ${optionalAnchors.join(', ')}.`,
      );
      lines.push(
        zh
          ? '0j. 只删解释句、重复描述与举例；数字、单位、字段名、命令、【待补充】项一律不删，也不改默认值。'
          : '0j. Delete only explanatory clauses, repetition, and examples; never delete numbers, units, field names, commands, or "[to be provided]" items, and never change defaults.',
      );
    }
    return lines;
  };
  if (language === 'en') {
    return {
      system: [
        'You are a lossless compressor for an existing executable spec.',
        'Rules:',
        '0. This is a compression pass, not a rewrite. Output the complete spec, not a patch or commentary.',
        '0a. Never add, remove, merge, split, or reorder sections. The "Delivery form" line appears once at the top; never repeat it in every section. Headings stay verbatim.',
        '0b. Never change numbers, units, field names, identifiers, URLs, conditions, defaults, or acceptance criteria. Do not move content between sections.',
        '0c. Delete sentences, not words inside identifiers. Prefer keeping one factual clause per section; drop repetition, pleasantries, explanations, examples, parentheticals, and optional implementation choices.',
        `0d. For ${sections} sections, each body must be one line of at most ${bodyBudget} characters; headings stay on their own lines. Check each section separately; never omit a section to meet the total.`,
        `0e. Target at most ${target} characters (hard cap ${hardCap}). This is a hard gate, not advice: count lines before output; if over target, keep deleting clauses until <= target. Never return an over-limit version unchanged.`,
        capFirst
          ? `0f. This is a low-cap second pass: satisfy the hard cap ${hardCap} first, then keep the anchors from 0h (numbers and identifiers). Delete explanation clauses before touching headings, numbers, or field names.`
          : '0f. If the hard cap cannot be met without breaking 0a-0b, stop at the shortest compliant version.',
        ...anchorRule(false),
        '0g. No preamble, no explanation, no markdown fences.',
      ].join('\n'),
      user: `Current spec:\n${String(currentSpec ?? '').trim()}\n\nLength hard cap: ${hardCap} characters (target <= ${target}; per-section body <= ${bodyBudget}).${anchorList.length ? `\nAnchors to keep verbatim: ${anchorList.join(', ')}` : ''}`,
    };
  }
  return {
    system: [
      '你是现有可执行规格的「无损压缩器」，只做压缩，不做重写。',
      '规则：',
      '0. 输出完整规格，不是增量补丁，也不要解释改了什么。',
      '0a. 不得新增、删除、合并、拆分或调整小节；「交付形态」只在文档首行保留一次，禁止每个小节重复；标题与顺序不变。',
      '0b. 不得改动数字、单位、字段名、英文标识符、URL、条件、默认值与验收标准；不得把内容从一个小节搬到另一个小节。',
      '0c. 删整句，不要删标识符里的字。每节优先只留一个事实从句；重复、客套、解释、举例、括号补充和可选技术选型全部删。',
      `0d. 全文 ${sections} 节时，每节正文只能一行、最多 ${bodyBudget} 个汉字（英文标识符、数字、标点不计）；标题单独一行。逐节检查，某节超了就删该节整句，绝不允许靠删小节来达标。`,
      `0e. 目标不超过 ${target} 个汉字（绝对上限 ${hardCap} 个汉字，英文标识符、数字、标点不计）。这是硬门禁，不是建议：输出前逐行数一遍，超过就继续删从句，直到 ≤ ${target} 个汉字再输出；绝不原样返回超限版本。`,
      capFirst
        ? `0f. 这是低上限二次压缩：先保证全文 ≤ ${hardCap} 个汉字，再保留 0h 的数字与字段名；宁可删解释句，也不删标题、数字和字段名。`
        : '0f. 若在不违反 0a–0b 的前提下压不到硬上限，就输出最短的合规版本。',
      ...anchorRule(true),
      '0g. 不要开场白、不要解释、不要代码围栏。',
    ].join('\n'),
    user: `当前规格：\n${String(currentSpec ?? '').trim()}\n\n汉字硬上限：${hardCap} 个汉字（目标 ≤ ${target} 个汉字；每节正文 ≤ ${bodyBudget} 个汉字；英文标识符、数字、标点不计）。${anchorList.length ? `\n必须逐字保留的锚点：${anchorList.join('、')}` : ''}`,
  };
}

/** 删除类补充要求：只有目标命中真实小节标题时才追加定向规则，避免误伤「不要用数据库」 */
const DELETE_WORD_RE = /(去掉|删除|移除|删掉|不要|remove|delete|drop)/i;

function sectionTitlesFromSpec(spec: string, language: Language): string[] {
  const titles: string[] = [];
  for (const line of spec.split(/\r?\n/)) {
    const trimmed = line.trim();
    const heading = /^#{1,6}\s+(.+?)\s*$/.exec(trimmed);
    if (heading) {
      const title = heading[1].replace(/^\*\*|\*\*$/g, '').trim();
      if (title.length > 0) titles.push(title);
      continue;
    }
    const bold = /^\*\*([^*]{1,30})\*\*\s*$/.exec(trimmed);
    if (bold) titles.push(bold[1].trim());
  }
  const known = language === 'en'
    ? ['Goal', 'Scope', 'Features', 'UI & UX', 'Data & Interfaces', 'Edge Cases', 'Delivery', 'Acceptance', 'Requirements', 'Reader & Purpose', 'Structure', 'Length & Tone', 'Must Include', 'What You Need to Provide']
    : ['目标', '范围', '功能', '界面与体验', '数据与接口', '异常与边界', '交付', '验收', '需求', '读者与用途', '结构大纲', '篇幅与语气', '必须包含', '需要你提供'];
  for (const title of known) if (spec.includes(title)) titles.push(title);
  return [...new Set(titles.map((title) => title.replace(/[：:]\s*$/, '').trim()).filter((title) => title.length >= 2))];
}

function normalizeSectionText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[「」“”"'`《》\s]/g, '')
    .replace(/(这一节|小节|部分|section|part)$/i, '')
    .trim();
}

function deletionTarget(rawText: string, constraintText: string, language: Language): string | undefined {
  if (!DELETE_WORD_RE.test(rawText)) return undefined;
  const titles = sectionTitlesFromSpec(constraintText, language);
  if (titles.length === 0) return undefined;
  const rawNorm = normalizeSectionText(rawText);
  const byLength = [...titles].sort((a, b) => b.length - a.length);
  for (const title of byLength) {
    if (rawNorm.includes(normalizeSectionText(title))) return title;
  }

  const chunks: string[] = [];
  const after = /(?:去掉|删除|移除|删掉|不要|remove|delete|drop)([^，。；,.;!?！？\n]{1,30})/gi;
  for (const match of rawText.matchAll(after)) chunks.push(match[1]);
  const before = /([^，。；,.;!?！？\n]{1,30})(?:这一节|小节|部分)?\s*(?:去掉|删除|移除|删掉|不要|remove|delete|drop)/gi;
  for (const match of rawText.matchAll(before)) chunks.push(match[1]);

  for (const chunk of chunks) {
    const candidate = normalizeSectionText(chunk)
      .replace(/^(?:把|将|请|帮我|帮忙)/, '')
      .replace(/(?:这一节|小节|部分|section|part).*$/i, '');
    if (candidate.length < 2) continue;
    const hit = titles.find((title) => normalizeSectionText(title).includes(candidate) || candidate.includes(normalizeSectionText(title)));
    if (hit) return hit;
  }
  return undefined;
}

function deletionRule(rawText: string, constraintText: string, language: Language): string {
  if (constraintText.trim().length === 0) return '';
  const title = deletionTarget(rawText, constraintText, language);
  if (!title) return '';
  return language === 'en'
    ? `This additional requirement is a deletion: delete only the "${title}" section (heading and all content); keep every other section verbatim, do not expand, restructure, or add. The total length after deletion must be shorter than the current spec.`
    : `本次补充要求是删除操作：只删除「${title}」小节（含标题和全部内容），其他小节逐字保留，不扩写、不重组、不新增。删除后总字数必须低于当前规格。`;
}

function appendRules(system: string, ...rules: string[]): string {
  return rules.filter((rule) => rule.length > 0).reduce((out, rule) => `${out}\n${rule}`, system);
}

/** 增项只允许出现一次；否则模型会在目标/交付/验收各写一遍，轻松越过 10% 涨幅 */
function additionRule(rawText: string, language: Language): string {
  if (DELETE_WORD_RE.test(rawText)) return '';
  if (!/(新增|加入|补充|加一条|必须包含|add|include)/i.test(rawText)) return '';
  const tail = rawText.split(/[：:]/).pop() ?? rawText;
  const item = sliceGraphemes(
    tail
      .replace(/^(必须包含|新增|加入|补充|加一条|add|include)\s*/i, '')
      .replace(/[。；;].*$/, '')
      .trim(),
    80,
  );
  if (item.length === 0) return '';
  return language === 'en'
    ? `This additional requirement is an addition: add "${item}" exactly once in the most relevant section; keep every other section verbatim, do not expand, restructure, or repeat it. Apart from that item, total growth must stay within 10% of the current spec. Do not repeat it in Goal, Delivery, or Acceptance.`
    : `本次补充要求是增项：只把「${item}」加入一次，放在最相关的一个小节；其他小节逐字保留，不扩写、不重组、不重复。除该条目外，总字数涨幅不得超过当前规格的 10%。不要在目标、交付、验收重复。`;
}

/**
 * 0.53.28：expand 的数字/频次锚点逐字保留规则。
 * b30 把「每周 1 次」等价改写成「4 次」导致 anchorCoverage=0.5；这条只约束改写方式，
 * 不新增交付物、不改骨架、不改判分门槛。
 */
const EXPAND_ANCHOR_RULE_ZH =
  '0f. 输入中的数字+单位、频次、日期、字段名必须逐字保留；不得用等价改写替代（例如“每周 1 次”不得写成“4 次”）。';
const EXPAND_ANCHOR_RULE_EN =
  '0f. Keep every number+unit, frequency, date, and field name from the input verbatim; never replace it with an equivalent rewrite (for example, "once a week" must not become "4 times").';

/** 给宿主模型的消息：只补常识，不编业务，未知留占位 */
export function buildRewriteMessages(
  rawText: string,
  language: Language,
  stage: 'raw' | 'expand' | 'refine' = 'raw',
  sourceText = rawText,
  constraintText = '',
  scene?: TaskScene,
  decision?: TaskDecision,
  adReviewOptions?:
    | AdReviewTemplate
    | ListingFactCheckTemplate
    | BuyerReplyBoundaryTemplate
    | AdReview
    | ListingFactCheck
    | BuyerReplyBoundary
    | AdReviewPromptOptions
    | null,
): { system: string; user: string } {
  let adReviewForPrompt: AdReview | null = null;
  let listingFactForPrompt: ListingFactCheck | null = null;
  let buyerReplyForPrompt: BuyerReplyBoundary | null = null;
  if (adReviewOptions === 'ad_review') {
    adReviewForPrompt = buildAdReview(
      collectAdReviewInput({ sourceText, constraintText, baseText: rawText, text: rawText }),
    );
  } else if (adReviewOptions === 'listing_fact_check') {
    listingFactForPrompt = buildListingFactCheck(
      collectAdReviewInput({ sourceText, constraintText, baseText: rawText, text: rawText }),
    );
  } else if (adReviewOptions === 'buyer_reply_boundary') {
    buyerReplyForPrompt = buildBuyerReplyBoundary(
      collectBuyerReplyInput({ sourceText, constraintText, baseText: rawText, text: rawText }),
    );
  } else if (adReviewOptions && typeof adReviewOptions === 'object') {
    if ('schemaVersion' in adReviewOptions && 'fields' in adReviewOptions) {
      adReviewForPrompt = adReviewOptions as AdReview;
    } else if (
      'schemaVersion' in adReviewOptions &&
      'confirmed' in adReviewOptions &&
      'forbiddenExpressions' in adReviewOptions
    ) {
      listingFactForPrompt = adReviewOptions as ListingFactCheck;
    } else if (
      'schemaVersion' in adReviewOptions &&
      'allowedOptions' in adReviewOptions &&
      'forbiddenPromises' in adReviewOptions
    ) {
      buyerReplyForPrompt = adReviewOptions as BuyerReplyBoundary;
    } else {
      const promptOptions = adReviewOptions as AdReviewPromptOptions;
      adReviewForPrompt =
        promptOptions.adReview ??
        (promptOptions.template === 'ad_review'
          ? buildAdReview(collectAdReviewInput({ sourceText, constraintText, baseText: rawText, text: rawText }))
          : null);
      listingFactForPrompt =
        promptOptions.listingFactCheck ??
        (promptOptions.template === 'listing_fact_check'
          ? buildListingFactCheck(
              collectAdReviewInput({ sourceText, constraintText, baseText: rawText, text: rawText }),
            )
          : null);
      buyerReplyForPrompt =
        promptOptions.buyerReplyBoundary ??
        (promptOptions.template === 'buyer_reply_boundary'
          ? buildBuyerReplyBoundary(
              collectBuyerReplyInput({ sourceText, constraintText, baseText: rawText, text: rawText }),
            )
          : null);
    }
  }
  const adReviewBlock =
    adReviewForPrompt && adReviewForPrompt.template === 'ad_review'
      ? `\n\n${renderAdReviewTemplate(adReviewForPrompt, language)}`
      : '';
  const listingFactBlock =
    listingFactForPrompt && listingFactForPrompt.template === 'listing_fact_check'
      ? `\n\n${renderListingFactCheckTemplate(listingFactForPrompt, language)}`
      : '';
  const buyerReplyBlock =
    buyerReplyForPrompt && buyerReplyForPrompt.template === 'buyer_reply_boundary'
      ? `\n\n${renderBuyerReplyBoundaryTemplate(buyerReplyForPrompt, language)}`
      : '';
  const templateBlock = adReviewBlock || listingFactBlock || buyerReplyBlock;
  const resolvedScene = decision ? decision.scene : scene;
  const refine = stage === 'refine';
  const expand = stage === 'expand';
  // refine 的小节必须来自当前规格本身：场景骨架只服务 expand/raw。
  // 规则 6 一旦列出 generic 七小节，模型就会按清单重写，规则 0d 的「逐字保留」被覆盖。
  const refineTitles = refine ? specHeadingTitles(constraintText) : [];
  const refineSectionRuleZh =
    refineTitles.length > 0
      ? `6. 输出纯文本，小节标题与顺序逐字沿用当前规格：${refineTitles.join(' / ')}；不得改用其他骨架，不得新增或省略小节。`
      : '6. 输出纯文本，小节标题与顺序逐字沿用当前规格；不得改用其他骨架，不得新增或省略小节。';
  const refineSectionRuleEn =
    refineTitles.length > 0
      ? `6. Output plain text with the section headings and order of the current spec verbatim: ${refineTitles.join(' / ')}; do not switch to another skeleton, add, or omit a section.`
      : '6. Output plain text with the section headings and order of the current spec verbatim; do not switch to another skeleton, add, or omit a section.';
  // 补充要求里的字数上限是硬约束（中文「300 字」/ 英文「300 characters」）
  const refineCap = refine ? parseCharCap(rawText) : 0;
  const deleteRule = refine ? deletionRule(rawText, constraintText, language) : '';
  const addRule = refine && deleteRule.length === 0 ? additionRule(rawText, language) : '';
  // 只有总上限不够：模型会把每节写成一长句，总量照样超。按「上限 ÷ 小节数」
  // 给每节一个字数预算，0.36 基线里 300 字上限被写成 543 字就是缺这一层。
  const refineSectionChars = refineCap === 0 ? 0 : Math.max(20, Math.min(60, Math.floor(refineCap / 9)));
  const requirementLabel = language === 'en' ? 'Additional requirement' : '补充要求';
  const user = refine
    ? [
        `${language === 'en' ? 'Original request' : '原文'}：${sourceText.trim()}`,
        `${language === 'en' ? 'Current spec' : '当前规格'}：${constraintText.trim()}`,
        `${requirementLabel}：${rawText.trim()}`,
      ].join('\n\n')
    : expand && constraintText.trim().length > 0 && !rawText.includes(constraintText.trim())
      ? `${sourceText.trim()}\n\n${constraintText.trim()}`
      : rawText;

  // 重要：调用方不传 scene 时保持 0.27.0 的逐字输出，避免旧调用者和旧测试被
  // 新骨架意外改写。/rewrite 的实际入口始终传入 detectScene 的结果，包括 generic。
  const refinePreserveRule = refine && refineCap >= 120
    ? language === 'en'
      ? 'Preserve every section heading of the current spec verbatim and in order, including "What you need to provide"; never omit, merge, or rename a heading. Before output, scan every English identifier, field name, URL, number+unit, and quoted phrase in the current spec: if any is missing, put it back and delete explanatory text in the same section instead. Do not replace identifiers with Chinese paraphrases.'
      : '必须逐字保留当前规格的全部小节标题与顺序，包括「需要你提供」；不得省略、合并或改名。输出前逐项扫描当前规格中的英文标识符、字段名、URL、数字+单位和引号短语：缺一项就补回，并删同节的解释性文字腾字数；不得用中文同义描述替代英文标识符。'
    : '';
  if (resolvedScene === undefined) {
    if (language === 'en') {
      const legacyEnglishResult = {
        system: [
          refine
            ? 'You rewrite an existing spec according to an additional requirement.'
            : expand
              ? 'You expand an already-constrained request into an executable spec.'
              : 'You turn a one-line request into an executable spec.',
          'Rules:',
          ...(refine
            ? [
                '0. Preserve every constraint and section of the current spec. Do not delete, weaken, or replace a constraint unless the additional requirement explicitly asks to remove it. Keep numbers+units, field names, English identifiers, code commands, and quoted phrases verbatim; never translate them into prose.',
                '0a. Output a complete replacement spec, not an incremental patch. Never write "changed/added" notes, and never return only the modified part.',
                '0b. The additional requirement wins on length, detail, and wording. If it asks to shorten, cut repetition instead of dropping constraints.',
                '0h. When the additional requirement adds an item, add only that item and leave every other section untouched—do not reword, expand, or restructure it. Keep total growth within 10% of the current spec unless the requirement explicitly sets another size.',
              ]
            : expand
              ? [
                  '0. The input already contains the original task plus its boundaries, constraints, and output spec. Preserve every constraint: do not delete, weaken, or replace them. If the expanded content conflicts with a constraint, the constraint wins.',
                  '0a. Expand only the content requirements of the original task. Do not add features, scope, or deliverables that were not requested.',
                  EXPAND_ANCHOR_RULE_EN,
                ]
              : []),
          '1. Only add what is common knowledge for that kind of task (e.g. a game needs start/pause/end conditions). Never invent business rules, data, or stack choices the user did not mention.',
          '2. For anything you cannot infer, write [TODO: what is missing] instead of guessing.',
          '3. Keep at most 5 TODO items. Only ask what blocks execution or acceptance; use a stated default for anything safely defaultable.',
          '4. One TODO per decision, never repeat or split the same question. Give 1-3 short candidate values, never put another question inside a candidate, and do not use "other" as a value.',
          '5. Do not ask about features already specified in the spec.',
          refine
            ? refineSectionRuleEn
            : expand
              ? '6. Output plain text with sections: Goal / Scope / Features / UI & UX / Data & Interfaces / Edge Cases / Delivery / Acceptance.'
              : '6. Output plain text with sections: Goal / Requirements / UI & UX / Delivery / Acceptance.',
          '7. No preamble, no explanation, no markdown fences.',
          ...(refinePreserveRule ? [refinePreserveRule] : []),
        ].join('\n'),
        user,
      };
      if (templateBlock) legacyEnglishResult.system = `${legacyEnglishResult.system}${templateBlock}`;
      return legacyEnglishResult;
    }
    const legacyChineseResult = {
      system: [
        refine
          ? '你在现有规格的基础上，按补充要求重写一版完整规格。'
          : expand
            ? '你把一条已经带有边界与约束的需求，扩写成可直接执行的完整规格。'
            : '你把用户的一句话需求扩写成可直接执行的规格说明。',
        '规则：',
        ...(refine
          ? [
              '0. 保留当前规格的全部约束与小节；除补充要求明确要求删除外，不得删减、放宽或替换任何约束。数字+单位、字段名、英文标识符、代码命令与引号短语必须逐字保留，不得改成同义中文。',
              '0a. 输出完整替换版，不是增量补丁；不要写“已修改 / 新增”说明，也不要只返回改动部分。',
              '0b. 补充要求优先决定篇幅、详略与措辞；要求更简洁时，删重复与解释，不删约束。',
              '0h. 补充要求是增项（新增 / 加入 / 补充）时，只加指定条目，其余小节原文不动——不要改写、扩写或重组；除补充要求明确指定外，总字数涨幅控制在当前规格的 10% 以内。',
            ]
          : expand
            ? [
                '0. 输入已经包含「原任务 + 执行边界 / 约束 / 输出规范」。必须保留全部约束：不得删减、放宽或替换；扩写内容与约束冲突时，以约束为准。',
                '0a. 只扩写原任务的内容需求，不扩展未要求的功能、范围或交付物。',
                EXPAND_ANCHOR_RULE_ZH,
              ]
            : []),
        '1. 只补充该类任务的常识性要求（例如游戏需要开始/暂停/结束条件），不要编造业务规则、数据或用户没提的技术选型。',
        '2. 无法推断的信息写成【待补充：缺什么】，不要猜。',
        '3. 待确认项最多 5 个，只保留不补就无法执行或无法验收的项；可合理默认的写进正文，不要问。',
        '4. 一项只问一个决策，禁止重复、禁止把同一个问题拆成多条；候选值给 1–3 个短值，候选里不能再是另一个问题，不要用「其他」当候选。',
        '5. 不要在待确认里重复正文已经写明的功能。',
        refine
          ? refineSectionRuleZh
          : expand
            ? '6. 输出纯文本，按「目标 / 范围 / 功能 / 界面与体验 / 数据与接口 / 异常与边界 / 交付 / 验收」分段。'
            : '6. 输出纯文本，按「目标 / 功能 / 界面与体验 / 交付 / 验收」分段。',
        '7. 不要开场白、不要解释、不要代码围栏。',
        ...(refinePreserveRule ? [refinePreserveRule] : []),
      ].join('\n'),
      user,
    };
    if (templateBlock) legacyChineseResult.system = `${legacyChineseResult.system}${templateBlock}`;
    return legacyChineseResult;
  }

  const schema = schemaForScene(resolvedScene, language);
  const form = detectSpecForm(sourceText, resolvedScene);
  const templateRule = resolvedScene === 'writing' && form === 'template'
    ? language === 'en'
      ? 'When executing a template, use at most 5 [TODO] placeholders in total (including the "What you need to provide" list); if over, merge progress / risk / next-week / support into one summary instead of per-item placeholders.'
      : '模板执行时全文【待补充】占位总数最多 5 个（含「需要你提供」清单）；若超出，把「本周进展 / 风险 / 下周计划 / 需要支持」合并为一条概述，不得逐项留空。'
    : '';
  const formLabel = specFormLabel(form, language);
  const formRule = specFormRule(form, language);
  const formPrefix = language === 'en' ? 'Delivery form' : '交付形态';
  const explicitSource = expand ? explicitSectionList(sourceText) : [];
  const explicitConstraint = expand && explicitSource.length === 0 ? explicitSectionList(constraintText) : [];
  const expandSections = explicitSource.length > 0 ? explicitSource : explicitConstraint;
  const hasExplicitSections = expandSections.length > 0;
  const sectionsForForm = expand && hasExplicitSections ? expandSections : schema.sections;
  const formSections = sectionsForForm.join(' / ');
  const deliverableKind = expand ? detectDeliverableKind(sourceText) : 'generic';
  const formWindow = expand ? deliverableWindow(deliverableKind) : ([0, 0] as [number, number]);
  const expandCap = expand ? expandHardCap(sourceText, constraintText, language) : 0;
  const expandMinChars = expand ? Math.min(formWindow[0], expandCap) : 0;
  const expandMaxChars = expandCap;
  // 邮件默认窗口是 200–300；输入给出更小上限时，邮件区间必须让本次上限优先。
  const emailMinChars = deliverableKind === 'email' ? expandMinChars : 200;
  const emailMaxChars = deliverableKind === 'email' ? expandMaxChars : 300;
  // 2c 拆成「结构段 + 占位段」：有显式小节时结构段不生效，避免周报 5 段覆盖用户指定的小节。
  const templateStructure = expand && hasExplicitSections
    ? ''
    : language === 'en'
      ? `2c. Template form: state the executed output as 3-6 fixed fields in the Delivery section, one placeholder per field; never split every progress item or risk into its own placeholder. Body cap: weekly report 400-600 chars, email ${emailMinChars}-${emailMaxChars}, life message 150-200, 60-second oral 180-220; write a fixed number, not a [TODO], for the length.`
      : `2c. 模板形态：规格必须有「交付」段，只描述一份产出——周报是 5 段式正文（400–600 字）；邮件只给邮件正文（${emailMinChars}–${emailMaxChars} 字）；生活沟通只给一段话术（150–200 字）；60 秒口播只给一段口播稿（180–220 字）。缺项一律写【待补充：缺什么】，不得写成 {字段}、[字段]、【订单号】这类占位；不得编造订单号、金额、日期或人名。规格自身【待补充】总数≤5 且只放在「交付」段，验收段不再重复占位。`;
  const formCapRule = expand
    ? language === 'en'
      ? `2g. Hard length: email ≤${emailMaxChars}, weekly ≤600, life ≤200, oral ≤220, default ≤600; never below 200 (life 150, oral 180).`
      : `2g. 篇幅硬约束：邮件≤${emailMaxChars}，周报≤600，生活话术≤200，口播≤220，默认≤600；不得低于 200（生活 150，口播 180）。`
    : '';
  if (language === 'en') {
    const englishResult = {
      system: appendRules([
        refine
          ? 'You rewrite an existing spec according to an additional requirement.'
          : expand
            ? 'You expand an already-constrained request into an executable spec.'
            : 'You turn a one-line request into an executable spec.',
        `Deliverable: ${schema.deliverable}.`,
        refine
          ? `Sections: ${refineTitles.length > 0 ? refineTitles.join(' / ') : "the current spec's sections (keep them verbatim)"}.`
          : `Sections: ${formSections}.`,
        `Delivery form: ${formLabel}. ${formRule}`,
        `First line must be exactly "${formPrefix}: ${formLabel}", then write the body. The form is decided by the input materials and must not be changed.`,
        'Rules:',
        ...(refine
          ? [
              '0. Preserve every constraint and section of the current spec. Do not delete, weaken, or replace a constraint unless the additional requirement explicitly asks to remove it. Keep numbers+units, field names, English identifiers, code commands, and quoted phrases verbatim; never translate them into prose.',
              '0a. Output a complete replacement spec, not an incremental patch. Never write "changed/added" notes, and never return only the modified part.',
              '0b. The additional requirement wins on length, detail, and wording. If it asks to shorten, cut repetition, pleasantries, and explanation; merge synonymous constraints into one sentence, but never lose a constraint.',
              ...(refineCap
                ? [
                    `0c. The additional requirement sets a cap of ${refineCap} characters and it outranks everything else—going over counts as failure. When it conflicts with "preserve every constraint", keep 1-2 key facts per section; field names, English identifiers, commands, URLs, and numbers+units must stay verbatim and must not be replaced by prose.`,
                    `0e. Any length figure in the current spec (e.g. 400-600 characters) that conflicts with ${refineCap} must be replaced by ${refineCap}; never keep two length limits.`,
                    `0f. One line per section, at most ${refineSectionChars} characters. Add the line lengths: if the total exceeds ${refineCap}, delete one clause per section (start with whatever follows "including" / "e.g.") and count again until it is ≤ ${refineCap}. Do not trim only the last section, and never reach the cap by deleting sections.`,
                    `0g. Keep the first "Delivery form" line of the current spec verbatim; never switch it.`,
                    `0i. Shorter is not better: aim for ${Math.round(refineCap * 0.85)}-${refineCap} characters, never below ${Math.round(refineCap * 0.7)}. Before output, check every number, field name, English identifier, and URL from the current spec is still present; if one is missing, put it back and delete explanation in the same section.`,
                  ]
                : []),
              '0d. Keep every section heading of the current spec verbatim and in the same order; compress only the content under each heading, never merge or omit a section.',
              '0h. When the additional requirement adds an item, add only that item and leave every other section untouched—do not reword, expand, or restructure it. Keep total growth within 10% of the current spec unless the requirement explicitly sets another size.',
            ]
          : expand
            ? [
                '0. The input already contains the original task plus its boundaries, constraints, and output spec. Preserve every constraint: do not delete, weaken, or replace them. If the expanded content conflicts with a constraint, the constraint wins.',
                '0a. Expand only the content requirements of the original task. Do not add features, scope, or deliverables that were not requested.',
                '0c. Put every section heading on its own line: plain text, never "Heading: content", never bold, numbered, or at the start of a sentence; write the body on the next line.',
                `0d. Keep the body within ${expandMinChars}-${expandMaxChars} Chinese characters (headings included); if the input states a smaller cap, obey the smaller cap; do not mechanically expand to 2-3x the input.`,
                ...(hasExplicitSections
                  ? [
                      `0e. The input explicitly specifies sections "${expandSections.join(' / ')}"; use these headings and order verbatim. Do not switch to the scene skeleton; the skeleton is only for inputs without explicit sections.`,
                    ]
                  : []),
                EXPAND_ANCHOR_RULE_EN,
              ]
            : []),
        '1. Only add what is common knowledge for that kind of task (e.g. a report needs its reader, length and structure; software needs run and acceptance conditions). Never invent business rules, data, or stack choices the user did not mention.',
        `1a. The user wants ${schema.deliverable}; unless the task is itself software development, do not output UI, buttons, databases, deployment, or software specs.`,
        refine
          ? '1b. Follow the additional requirement for length and detail. If it gives a shorter length, obey it; do not pad back to a multiple of the input.'
          : expand
            ? `1b. First make every section complete, then add execution and acceptance details; keep at least ${expandMinChars} and at most ${expandMaxChars} Chinese characters. For short requests, structure completeness comes first.`
            : '1b. Keep the total length to 2-3x the input text (including constraints); below 2x means the deliverable is incomplete, so add executable verification details. Never exceed 4x: trim repeated lists first and keep necessary constraints. Write only execution and acceptance essentials: no background, examples, or repeated explanations; 1-3 short items per section.',
        '1c. Start with the conclusion or the deliverable decision. Do not open by repeating the user request, and do not restate the input after a heading.',
        '1d. Mention each missing fact once. Do not repeat a placeholder in the final question list, and do not repeat a [TODO] template in the delivery or acceptance section; at most 5 items in "What you need to provide".',
        '2. For anything you cannot infer, write [TODO: what is missing] instead of guessing.',
        '2a. At most 6 [TODO] placeholders in the whole body. Do not leave a placeholder in every field; move missing fields to "What you need to provide".',
        '2b. Never output a list where every item carries a placeholder. If a section is entirely unknown, state once what is missing instead of repeating the template.',
        templateStructure,
        '2d. Needs-source form: keep the spec sections target language / glossary / style / format / acceptance and at least 200 characters; the executed output must be ≤150 words, listing only source text / use / glossary, and must not ask again for target language or style.',
        '3. Keep at most 5 TODO items. Only ask what blocks execution or acceptance; use a stated default for anything safely defaultable.',
        '4. One TODO per decision, never repeat or split the same question. Give 1-3 short candidate values, never put another question inside a candidate, and do not use "other" as a value.',
        '5. Do not ask about features already specified in the spec.',
        refine ? refineSectionRuleEn : `6. Output plain text with sections: ${formSections}.`,
        '7. No preamble, no explanation, no markdown fences.',
      ].join('\n'), addRule, deleteRule, templateRule, templateStructure, formCapRule, refinePreserveRule),
      user,
    };
    if (templateBlock) englishResult.system = `${englishResult.system}${templateBlock}`;
    return englishResult;
  }
  const chineseResult = {
    system: appendRules([
      refine
        ? '你在现有规格的基础上，按补充要求重写一版完整规格。'
        : expand
          ? '你把一条已经带有边界与约束的需求，扩写成可直接执行的完整规格。'
          : '你把用户的一句话需求扩写成可直接执行的规格说明。',
      `交付物：${schema.deliverable}。`,
      refine
        ? `分段：${refineTitles.length > 0 ? refineTitles.join(' / ') : '沿用当前规格的小节（逐字保留）'}。`
        : `分段：${formSections}。`,
      `交付形态：${formLabel}。${formRule}`,
      `首行固定输出「${formPrefix}：${formLabel}」，再写正文；形态由输入素材量决定，不得自行改选。`,
      '规则：',
      ...(refine
        ? [
            '0. 保留当前规格的全部约束与小节；除补充要求明确要求删除外，不得删减、放宽或替换任何约束。数字+单位、字段名、英文标识符、代码命令与引号短语必须逐字保留，不得改成同义中文。',
            '0a. 输出完整替换版，不是增量补丁；不要写“已修改 / 新增”说明，也不要只返回改动部分。',
            '0b. 补充要求优先决定篇幅、详略与措辞；要求更简洁时，删重复、客套与解释，允许把同义约束合并成一句，但不得丢失约束含义。',
              ...(refineCap
                ? [
                    `0c. 补充要求给出字数上限 ${refineCap} 个汉字（英文标识符、数字、标点不计），这是本次最高优先级，超过即失败：与「保留全部约束」冲突时，每节保留 1–2 个最关键事实；字段名、英文标识符、命令、URL、数字+单位必须逐字保留，不能被中文同义描述替代。`,
                    `0e. 当前规格里所有篇幅数字（如 400–600 字）与 ${refineCap} 字冲突时，一律改成 ${refineCap} 字以内；不得同时保留两个篇幅口径。`,
                    `0f. 每节只写一行、不超过 ${refineSectionChars} 字；写完把各行字数相加，超过 ${refineCap} 字就每节再删一个从句（先删「包括 / 例如 / 如」后面的内容），直到 ≤ ${refineCap} 字再输出。不要只删最后一节，也不要靠删小节达标。`,
                    `0g. 首行「交付形态」逐字沿用当前规格，不得改选。`,
                    `0i. 目标不是越短越好：正文尽量落在 ${Math.round(refineCap * 0.85)}–${refineCap} 个汉字，不得低于 ${Math.round(refineCap * 0.7)} 个汉字。这里的字数按汉字计，英文标识符、数字和标点不计入；不要按总字符数把正文压到 200 个汉字以下。输出前逐项核对当前规格的数字、字段名、英文标识符、URL 是否还在，缺一项就补回并删同节的解释。`,
                  ]
                : []),
            '0d. 原规格的每个小节标题必须逐字保留、顺序不变；只压缩标题下的内容，不得合并或省略小节。',
            '0h. 补充要求是增项（新增 / 加入 / 补充）时，只加指定条目，其余小节原文不动——不要改写、扩写或重组；除补充要求明确指定外，总字数涨幅控制在当前规格的 10% 以内。',
          ]
        : expand
          ? [
              '0. 输入已经包含「原任务 + 执行边界 / 约束 / 输出规范」。必须保留全部约束：不得删减、放宽或替换；扩写内容与约束冲突时，以约束为准。',
              '0a. 只扩写原任务的内容需求，不扩展未要求的功能、范围或交付物。',
              '0c. 每个小节标题必须独占一行：纯文本标题，不得写成「标题：内容」，不得加粗、编号或放在句首；标题后换行再写正文。',
              `0d. 正文控制在 ${expandMinChars}–${expandMaxChars} 个汉字（标题计入）；输入明确给出更小上限时以更小上限为准；不要按输入 2–3 倍机械放大。`,
              ...(hasExplicitSections
                ? [
                    `0e. 输入已用「${expandSections.join(' / ')}」明确指定小节时，必须逐字使用这些标题和顺序，不得改用场景骨架；场景骨架只用于输入没有指定小节的情况。`,
                  ]
                : []),
              EXPAND_ANCHOR_RULE_ZH,
            ]
          : []),
      '1. 只补充该类任务的常识性要求（例如周报需要读者、篇幅和结构，软件需要运行与验收条件），不要编造业务规则、数据或用户没提的技术选型。',
      `1a. 用户要的是${schema.deliverable}；除非任务本身就是开发软件，否则不要输出界面、按钮、数据库、部署这类软件规格。`,
      refine
        ? '1b. 篇幅与详略按补充要求执行；补充要求给了更短字数就照做，不要按输入倍数补回。'
        : expand
          ? `1b. 先保证小节齐全，再补执行与验收细节；不少于 ${expandMinChars} 个汉字，不超过 ${expandMaxChars} 个汉字；短需求也以结构完整为优先。`
          : '1b. 总长度优先控制在输入文本（含约束）的 2–3 倍；少于 2 倍说明交付物不完整，必须补足可执行的验收 / 验证细节；最多不超过 4 倍，超出时只压缩重复清单，不删必要约束。只写执行与验收必需的信息，不写背景、示例或重复解释；每节 1–3 条，每条一句话。',
      '1c. 首句直接给结论或交付物判断；不要以用户原句开头，也不要在标题后复述输入。',
      '1d. 同一缺失信息只出现一次；正文已用【待补充】的地方不要再次罗列。「需要你提供」最多 5 项；交付 / 验收段不要重复【待补充】模板。',
      '2. 无法推断的信息写成【待补充：缺什么】，不要猜。',
      '2a. 正文【待补充】总数最多 6 个；不要把每个字段都留空，缺失字段集中到「需要你提供」段。',
      '2b. 不得出现「每条都带占位」的列表；某一节全部未知时，用一句话说明缺什么，不要复制模板。',
      templateStructure,
      '2d. 待素材形态：规格保留目标语言 / 术语 / 风格 / 格式 / 验收五段且不少于 200 字；「交付」段第一句写明当前只输出≤150字待素材说明，只列原文 / 用途 / 术语三项，不解释无法翻译、不反问目标语言或风格、不编造译文；第二句才写收到原文后怎么做。',
      '2e. 所有形态的「交付」段只写产出结构与长度（如“5 段、每段 2–3 句、400–600 字、5 个占位”），不要预写整段成品、邮件全文或话术全文，避免执行者照抄短样例。',
      '2f. 模板执行时按声明篇幅写足可沿用的段落内容，靠补充填写说明与判断标准达到字数，不用空洞套话凑字；写超上限时删客套与解释，不删除必填信息。占位只保留在真正缺的事实处。',
      '3. 待确认项最多 5 个，只保留不补就无法执行或无法验收的项；可合理默认的写进正文，不要问。',
      '4. 一项只问一个决策，禁止重复、禁止把同一个问题拆成多条；候选值给 1–3 个短值，候选里不能再是另一个问题，不要用「其他」当候选。',
      '5. 不要在待确认里重复正文已经写明的功能。',
      refine ? refineSectionRuleZh : `6. 输出纯文本，按「${formSections}」分段。`,
      '7. 不要开场白、不要解释、不要代码围栏。',
    ].join('\n'), addRule, deleteRule, templateRule, templateStructure, formCapRule, refinePreserveRule),
    user,
  };
  if (templateBlock) chineseResult.system = `${chineseResult.system}${templateBlock}`;
  return chineseResult;
}

/* -------------------------------------------------------------------------- */
/* D03：再次修改的确定性本地格式变换、增量条目与 delta 证据                    */
/* -------------------------------------------------------------------------- */

/** 服务端/客户端一致的确定性内容 hash：UTF-8 字节上的 FNV-1a 64-bit（16 位小写 hex）。 */
export function contentHash(text: string): string {
  const bytes = Buffer.from(String(text ?? ''), 'utf8');
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const byte of bytes) {
    hash ^= BigInt(byte);
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
}

const DELTA_BYTE_LIMIT = 2048;

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

export function clipUtf8(text: string, limit: number): string {
  const raw = String(text ?? '');
  if (limit <= 0) return '';
  if (utf8Bytes(raw) <= limit) return raw;
  let out = '';
  for (const ch of raw) {
    if (utf8Bytes(out + ch) > limit) break;
    out += ch;
  }
  return out;
}

function safeDeltaCode(value: unknown, fallback: string): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (/^[a-z][a-z0-9_]{1,47}$/.test(text)) return text;
  return fallback;
}

function firstQuotedText(text: string): string {
  for (const pattern of [/“([^”]{1,120})”/u, /「([^」]{1,120})」/u, /『([^』]{1,120})』/u, /"([^"]{1,120})"/u, /'([^']{1,120})'/u]) {
    const match = pattern.exec(text);
    if (match && match[1].trim().length > 0) return match[1].trim();
  }
  return '';
}

function codeFenceMask(lines: string[]): boolean[] {
  const mask: boolean[] = [];
  let inFence = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^(```|~~~)/.test(trimmed)) {
      mask.push(true);
      inFence = !inFence;
      continue;
    }
    mask.push(inFence);
  }
  return mask;
}

function firstOutsideFence(text: string, needle: string): { ok: boolean; count: number; crossCode: boolean } {
  if (!needle) return { ok: false, count: 0, crossCode: false };
  const lines = String(text ?? '').split(/\r?\n/);
  const mask = codeFenceMask(lines);
  let count = 0;
  let outside = 0;
  let crossCode = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    let from = 0;
    while (true) {
      const at = line.indexOf(needle, from);
      if (at < 0) break;
      count += 1;
      if (mask[i]) crossCode = true;
      else outside += 1;
      from = at + needle.length;
    }
  }
  return { ok: outside > 0, count, crossCode };
}

function replaceFirstOutsideFence(text: string, needle: string, replacement: string): string {
  const lines = String(text ?? '').split(/\r?\n/);
  const mask = codeFenceMask(lines);
  for (let i = 0; i < lines.length; i += 1) {
    if (mask[i]) continue;
    const at = lines[i].indexOf(needle);
    if (at >= 0) {
      lines[i] = lines[i].slice(0, at) + replacement + lines[i].slice(at + needle.length);
      return lines.join('\n');
    }
  }
  return text;
}

/** 只在代码块/URL/版本号/数字之外应用标点与空格变换。 */
function transformOutsideProtected(text: string, fn: (chunk: string) => string): string {
  const lines = String(text ?? '').split(/\r?\n/);
  const mask = codeFenceMask(lines);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (mask[i]) {
      out.push(lines[i]);
      continue;
    }
    const line = lines[i];
    if (/^\s*(```|~~~)/.test(line)) {
      out.push(line);
      continue;
    }
    const tokens: Array<{ kind: 'text' | 'protected'; value: string }> = [];
    let i2 = 0;
    let buf = '';
    while (i2 < line.length) {
      const rest = line.slice(i2);
      const protectedMatch =
        /^(https?:\/\/\S+|www\.\S+|`[^`]+`|\b\d+(?:\.\d+){1,}\b|\b\d+(?:[.,:]\d+)?%?\b)/.exec(rest);
      if (protectedMatch) {
        if (buf) tokens.push({ kind: 'text', value: buf });
        buf = '';
        tokens.push({ kind: 'protected', value: protectedMatch[0] });
        i2 += protectedMatch[0].length;
      } else {
        buf += line[i2];
        i2 += 1;
      }
    }
    if (buf) tokens.push({ kind: 'text', value: buf });
    out.push(tokens.map((token) => (token.kind === 'protected' ? token.value : fn(token.value))).join(''));
  }
  return out.join('\n');
}

interface RefineWorkItem extends RefineDeltaItem {
  internal?: {
    formatKind?:
      | 'heading_level'
      | 'list_renumber'
      | 'list_unordered'
      | 'bold_add'
      | 'bold_remove'
      | 'punct_cn_en'
      | 'punct_en_cn'
      | 'remove_cn_space'
      | 'merge_blank_lines';
    title?: string;
    level?: number;
    target?: string;
    op?: 'add' | 'remove' | 'replace';
    newTerm?: string;
    listItems?: string[];
  };
}

export interface RefinePlan {
  items: RefineDeltaItem[];
  workingDraft: string;
  allLocalApplied: boolean;
  formatOnly: boolean;
  localAppliedCount: number;
  supplement?: string;
  sourceText: string;
  baseDraftText: string;
  incrementText: string;
  /** 内部逐条校验描述（不进入 JSON 输出） */
  _workItems?: RefineWorkItem[];
}

function splitIncrementItems(incrementText: string): string[] {
  const raw = String(incrementText ?? '').replace(/\r\n?/g, '\n').trim();
  if (!raw) return [];
  let parts = raw
    .split(/\n+/)
    .map((line) => line.replace(/^\s*(?:\d+[.)、]|[一二三四五六七八九十]+[、.)]|[-*•·+])\s*/u, '').trim())
    .filter(Boolean);
  if (parts.length <= 1) {
    parts = raw
      .split(/[。；;！？!?]+/)
      .map((part) => part.trim())
      .filter(Boolean);
  }
  if (parts.length <= 1) {
    parts = raw
      .split(/[，,、]+/)
      .map((part) => part.trim())
      .filter(Boolean);
  }
  if (parts.length === 0) parts = [raw];
  if (parts.length > 12) {
    const head = parts.slice(0, 11);
    head.push(parts.slice(11).join('；'));
    parts = head;
  }
  return parts.slice(0, 12);
}

function parseHeadingLevel(snippet: string): number | null {
  const cn = /([一二三四五六])级标题/.exec(snippet);
  if (cn) return Math.max(1, Math.min(6, '一二三四五六'.indexOf(cn[1]) + 1));
  const hash = /(?:改为|加|用|标为|设为|改为)\s*(#{1,6})(?:\s|$|标题)/.exec(snippet) ?? /(#{1,6})\s*标题/.exec(snippet);
  if (hash) return Math.max(1, Math.min(6, hash[1].length));
  const h = /\bH([1-6])\b/i.exec(snippet);
  if (h) return Number(h[1]);
  const num = /([1-6])级标题/.exec(snippet);
  return num ? Number(num[1]) : null;
}

function classifyIncrement(snippet: string): RefineWorkItem {
  const id = 'pending';
  if (/标题|#{1,6}|[一二三四五六]级标题|H[1-6]/i.test(snippet) && /(改为|改成|设为|加|去掉|去除|转|标为|层级|级标题)/.test(snippet)) {
    const level = parseHeadingLevel(snippet);
    if (level !== null) {
      let title = firstQuotedText(snippet);
      if (!title) {
        const m = /标题\s*[“「『"']?([^”」』"'，,。；;]{1,20})/.exec(snippet);
        if (m && m[1].trim() !== '改为' && m[1].trim() !== '改成') title = m[1].trim();
      }
      return {
        id,
        kind: 'format',
        snippet,
        status: 'not_applied',
        internal: { formatKind: 'heading_level', title: title || undefined, level },
      };
    }
  }
  if (/(重新编号|连续编号|改为无序列表|改成无序列表|转成无序列表|转为无序列表)/.test(snippet)) {
    return {
      id,
      kind: 'format',
      snippet,
      status: 'not_applied',
      internal: {
        formatKind: /无序列表/.test(snippet) ? 'list_unordered' : 'list_renumber',
      },
    };
  }
  if (/(加粗|加\s*\*\*|去掉加粗|去除加粗|取消加粗)/.test(snippet)) {
    let target = firstQuotedText(snippet);
    if (!target) {
      const add = /(?:把|将)(.{1,40}?)加粗/.exec(snippet);
      if (add) target = add[1].trim();
      const rem = /(?:去掉|去除|取消)(.{1,40}?)的?加粗/.exec(snippet);
      if (rem) target = rem[1].trim();
    }
    const remove = /(去掉|去除|取消)/.test(snippet);
    return {
      id,
      kind: 'format',
      snippet,
      status: 'not_applied',
      internal: {
        formatKind: remove ? 'bold_remove' : 'bold_add',
        target: target || undefined,
      },
    };
  }
  if (/(中英文?标点|中文标点.*英文标点|英文标点.*中文标点|标点.*互转)/.test(snippet)) {
    const toEnglish = /(?:中文|中文标点).*?(?:英文|改成英文|转为英文)/.test(snippet);
    const toChinese = /(?:英文|英文标点).*?(?:中文|改成中文|转为中文)/.test(snippet);
    const formatKind = toEnglish ? 'punct_cn_en' : toChinese ? 'punct_en_cn' : 'punct_cn_en';
    return { id, kind: 'format', snippet, status: 'not_applied', internal: { formatKind } };
  }
  if (/(去(?:掉|除)?中文(?:之间|间|字间|文字间)?的?空格|删除中文(?:之间|间|字间|文字间)?的?空格)/.test(snippet)) {
    return { id, kind: 'format', snippet, status: 'not_applied', internal: { formatKind: 'remove_cn_space' } };
  }
  if (/(合并(?:多余|连续)?空行|压缩空行|去掉多余空行)/.test(snippet)) {
    return { id, kind: 'format', snippet, status: 'not_applied', internal: { formatKind: 'merge_blank_lines' } };
  }

  // 非格式：带明确引号/数字/标识符的可核验内容要求；否则标 unverifiable。
  const quoted = firstQuotedText(snippet);
  if (quoted) {
    const op: 'add' | 'remove' | 'replace' = /(删除|删掉|去掉|移除|移除)/.test(snippet)
      ? 'remove'
      : /(替换为|改成|改为)/.test(snippet)
        ? 'replace'
        : 'add';
    let newTerm: string | undefined;
    if (op === 'replace') {
      const all = [...snippet.matchAll(/[“「『"']([^”」』"']{1,120})[”」』"']/gu)].map((m) => m[1].trim());
      if (all.length >= 2) newTerm = all[all.length - 1];
    }
    return {
      id,
      kind: 'content',
      snippet,
      status: 'not_applied',
      internal: { target: quoted, op, newTerm },
    };
  }
  const concrete = /(增加|补充|加入|添加|删除|去掉|替换|改为)/.test(snippet);
  if (!concrete) {
    return { id, kind: 'unverifiable', snippet, status: 'unverifiable', reasonCode: 'unverifiable_requirement' };
  }
  return { id, kind: 'content', snippet, status: 'not_applied', internal: { op: 'add', target: '' } };
}

function transformHeading(draft: string, item: RefineWorkItem): { text: string; ok: boolean; reasonCode?: string } {
  const level = item.internal?.level ?? 2;
  const lines = draft.split(/\r?\n/);
  const mask = codeFenceMask(lines);
  let title = item.internal?.title ?? '';
  if (!title) {
    const headings = specHeadingTitles(draft);
    if (headings.length === 1) title = headings[0];
    else return { text: draft, ok: false, reasonCode: 'ambiguous_target' };
  }
  const targetNorm = normalizeHeadingValue(title);
  let hit = -1;
  let hits = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if (mask[i]) continue;
    const trimmed = lines[i].trim().replace(/^#{1,6}\s*/, '').replace(/^[-*•]\s+/, '').replace(/[：:]\s*$/, '');
    if (normalizeHeadingValue(trimmed) === targetNorm) {
      hits += 1;
      hit = i;
    }
  }
  if (hits === 0) return { text: draft, ok: false, reasonCode: 'target_not_found' };
  if (hits > 1) return { text: draft, ok: false, reasonCode: 'ambiguous_target' };
  const raw = lines[hit];
  const indent = /^\s*/.exec(raw)?.[0] ?? '';
  const body = raw.trim().replace(/^#{1,6}\s*/, '');
  lines[hit] = `${indent}${'#'.repeat(level)} ${body}`;
  return { text: lines.join('\n'), ok: true };
}

function normalizeHeadingValue(value: string): string {
  return value.replace(/^#{1,6}\s*/, '').replace(/\*\*/g, '').replace(/[：:]\s*$/, '').trim();
}

function transformList(draft: string, item: RefineWorkItem): { text: string; ok: boolean; reasonCode?: string; listItems?: string[] } {
  const kind = item.internal?.formatKind;
  const lines = draft.split(/\r?\n/);
  const mask = codeFenceMask(lines);
  const ordered = /^(\s*)(\d+)([.)、])\s+(.*)$/;
  const unordered = /^(\s*)[-*•+]\s+(.*)$/;
  if (kind === 'list_renumber') {
    let index = 0;
    const listItems: string[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      if (mask[i]) continue;
      const m = ordered.exec(lines[i]);
      if (!m) continue;
      index += 1;
      lines[i] = `${m[1]}${index}${m[3]} ${m[4]}`;
      listItems.push(m[4]);
    }
    if (index === 0) return { text: draft, ok: false, reasonCode: 'target_not_found' };
    return { text: lines.join('\n'), ok: true, listItems };
  }
  let converted = 0;
  const listItems: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (mask[i]) continue;
    const m = ordered.exec(lines[i]);
    if (!m) continue;
    lines[i] = `${m[1]}- ${m[4]}`;
    converted += 1;
    listItems.push(m[4]);
  }
  if (converted === 0) {
    // 已经是无序列表也视为落实（无需要改）。
    const existing = lines.some((line, i) => !mask[i] && unordered.test(line));
    if (existing) return { text: draft, ok: true };
    return { text: draft, ok: false, reasonCode: 'target_not_found' };
  }
  return { text: lines.join('\n'), ok: true, listItems };
}

function transformBold(draft: string, item: RefineWorkItem): { text: string; ok: boolean; reasonCode?: string } {
  const target = item.internal?.target;
  if (!target) return { text: draft, ok: false, reasonCode: 'target_missing' };
  const probe = firstOutsideFence(draft, target);
  if (probe.count === 0) return { text: draft, ok: false, reasonCode: 'target_not_found' };
  if (probe.count > 1) return { text: draft, ok: false, reasonCode: 'ambiguous_target' };
  if (probe.crossCode) return { text: draft, ok: false, reasonCode: 'cross_code_block' };
  if (item.internal?.formatKind === 'bold_add') {
    const wrapped = firstOutsideFence(draft, `**${target}**`);
    if (wrapped.count >= 1) return { text: draft, ok: true };
    return { text: replaceFirstOutsideFence(draft, target, `**${target}**`), ok: true };
  }
  const wrapped = firstOutsideFence(draft, `**${target}**`);
  if (wrapped.count === 0) return { text: draft, ok: false, reasonCode: 'target_not_bolded' };
  return { text: replaceFirstOutsideFence(draft, `**${target}**`, target), ok: true };
}

function transformPunctuation(draft: string, item: RefineWorkItem): { text: string; ok: boolean; reasonCode?: string } {
  const kind = item.internal?.formatKind;
  if (kind === 'punct_cn_en') {
    const text = transformOutsideProtected(draft, (chunk) =>
      chunk
        .replace(/，/g, ',')
        .replace(/。/g, '.')
        .replace(/！/g, '!')
        .replace(/？/g, '?')
        .replace(/；/g, ';')
        .replace(/：/g, ':')
        .replace(/（/g, '(')
        .replace(/）/g, ')')
        .replace(/、/g, ','),
    );
    return { text, ok: true };
  }
  if (kind === 'punct_en_cn') {
    const text = transformOutsideProtected(draft, (chunk) =>
      chunk
        .replace(/,/g, '，')
        .replace(/\./g, '。')
        .replace(/!/g, '！')
        .replace(/\?/g, '？')
        .replace(/;/g, '；')
        .replace(/:/g, '：')
        .replace(/\(/g, '（')
        .replace(/\)/g, '）'),
    );
    return { text, ok: true };
  }
  if (kind === 'remove_cn_space') {
    const text = transformOutsideProtected(draft, (chunk) =>
      chunk.replace(/([\u3400-\u9fff])[ \t]+(?=[\u3400-\u9fff])/gu, '$1'),
    );
    return { text, ok: true };
  }
  if (kind === 'merge_blank_lines') {
    const lines = draft.split(/\r?\n/);
    const mask = codeFenceMask(lines);
    const out: string[] = [];
    let blank = 0;
    for (let i = 0; i < lines.length; i += 1) {
      if (!mask[i] && lines[i].trim() === '') {
        blank += 1;
        if (blank <= 1) out.push('');
      } else {
        blank = 0;
        out.push(lines[i]);
      }
    }
    return { text: out.join('\n'), ok: true };
  }
  return { text: draft, ok: false, reasonCode: 'unsupported_format' };
}

function applyWorkItem(draft: string, item: RefineWorkItem): { text: string; ok: boolean; reasonCode?: string; internal?: RefineWorkItem['internal'] } {
  const kind = item.internal?.formatKind;
  if (!kind) return { text: draft, ok: false, reasonCode: 'unsupported_format' };
  if (kind === 'heading_level') return transformHeading(draft, item);
  if (kind === 'list_renumber' || kind === 'list_unordered') {
    const res = transformList(draft, item);
    return { ...res, internal: res.listItems ? { ...item.internal, listItems: res.listItems } : item.internal };
  }
  if (kind === 'bold_add' || kind === 'bold_remove') return transformBold(draft, item);
  return transformPunctuation(draft, item);
}

function verifyFormatWorkItem(finalText: string, item: RefineWorkItem): boolean {
  const kind = item.internal?.formatKind;
  if (!kind) return false;
  if (kind === 'heading_level') {
    const level = item.internal?.level ?? 2;
    const lines = finalText.split(/\r?\n/);
    const mask = codeFenceMask(lines);
    const title = item.internal?.title;
    if (!title) {
      return lines.some((line, i) => !mask[i] && new RegExp(`^#{${level}}\\s+\\S`).test(line.trim()));
    }
    const norm = normalizeHeadingValue(title);
    return lines.some((line, i) => {
      if (mask[i]) return false;
      const m = /^(#{1,6})\s+(.*)$/.exec(line.trim());
      return Boolean(m && m[1].length === level && normalizeHeadingValue(m[2]) === norm);
    });
  }
  if (kind === 'list_renumber') {
    const lines = finalText.split(/\r?\n/);
    const mask = codeFenceMask(lines);
    const nums = lines
      .filter((_, i) => !mask[i])
      .map((line) => /^\s*(\d+)[.)、]\s+/.exec(line))
      .filter((m): m is RegExpExecArray => Boolean(m))
      .map((m) => Number(m[1]));
    if (nums.length === 0) return false;
    return nums.every((n, idx) => n === idx + 1);
  }
  if (kind === 'list_unordered') {
    const lines = finalText.split(/\r?\n/);
    const mask = codeFenceMask(lines);
    const stored = item.internal?.listItems ?? [];
    if (stored.length > 0) {
      return stored.every((entry) =>
        lines.some((line, i) => !mask[i] && new RegExp(`^\\s*[-*•+]\\s+${escapeRegExp(entry)}\\s*$`).test(line)),
      );
    }
    return lines.some((line, i) => !mask[i] && /^\s*[-*•+]\s+\S/.test(line));
  }
  if (kind === 'bold_add') {
    const target = item.internal?.target ?? '';
    return target.length > 0 && firstOutsideFence(finalText, `**${target}**`).ok;
  }
  if (kind === 'bold_remove') {
    const target = item.internal?.target ?? '';
    return target.length > 0 && firstOutsideFence(finalText, target).ok && !firstOutsideFence(finalText, `**${target}**`).ok;
  }
  if (kind === 'punct_cn_en') {
    return !/[，。！？；：]/.test(transformOutsideProtected(finalText, (s) => s));
  }
  if (kind === 'punct_en_cn') {
    return /[，。！？；：]/.test(transformOutsideProtected(finalText, (s) => s));
  }
  if (kind === 'remove_cn_space') {
    return !/[\u3400-\u9fff][ \t]+[\u3400-\u9fff]/u.test(transformOutsideProtected(finalText, (s) => s));
  }
  if (kind === 'merge_blank_lines') {
    const lines = finalText.split(/\r?\n/);
    const mask = codeFenceMask(lines);
    let blanks = 0;
    for (let i = 0; i < lines.length; i += 1) {
      if (!mask[i] && lines[i].trim() === '') {
        blanks += 1;
        if (blanks > 1) return false;
      } else blanks = 0;
    }
    return true;
  }
  return false;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function verifyContentWorkItem(finalText: string, baseDraft: string, item: RefineWorkItem): RefineDeltaStatus {
  const target = item.internal?.target ?? '';
  if (!target) return 'unverifiable';
  const inFinal = finalText.includes(target);
  if (item.internal?.op === 'remove') {
    return !inFinal && baseDraft.includes(target) ? 'applied' : 'not_applied';
  }
  if (item.internal?.op === 'replace') {
    const next = item.internal?.newTerm ?? '';
    return next.length > 0 && finalText.includes(next) ? 'applied' : 'not_applied';
  }
  return inFinal ? 'applied' : 'not_applied';
}

function baselineFacts(text: string): string[] {
  const facts = new Set<string>();
  for (const m of text.matchAll(/\b\d+(?:\.\d+)?%?/g)) {
    if (m[0].length >= 2 || m[0].includes('%')) facts.add(m[0]);
  }
  for (const m of text.matchAll(/\b[A-Za-z][A-Za-z0-9_.-]{2,}\b/g)) {
    facts.add(m[0]);
  }
  for (const pattern of [/“([^”]{1,40})”/gu, /「([^」]{1,40})」/gu]) {
    for (const m of text.matchAll(pattern)) if (m[1].trim()) facts.add(m[1].trim());
  }
  return [...facts];
}

/** 拆分增量要求并规划本地可确定的格式变换（不修改原稿，只生成工作稿）。 */
export function buildRefinePlan(sourceText: string, baseDraftText: string, incrementText: string): RefinePlan {
  const snippets = splitIncrementItems(incrementText);
  const items: RefineWorkItem[] = snippets.map((snippet, index) => {
    const item = classifyIncrement(snippet);
    return { ...item, id: `delta-${index + 1}`, snippet: clipUtf8(snippet, 256) };
  });
  let working = String(baseDraftText ?? '');
  let localAppliedCount = 0;
  const formatOnly = items.length > 0 && items.every((item) => item.kind === 'format');
  for (const item of items) {
    if (item.kind !== 'format') continue;
    const applied = applyWorkItem(working, item);
    if (applied.ok) {
      working = applied.text;
      item.status = 'applied';
      item.internal = { ...item.internal, ...(applied.internal ?? {}) };
      localAppliedCount += 1;
    } else {
      item.status = 'not_applied';
      item.reasonCode = safeDeltaCode(applied.reasonCode, 'local_format_failed');
    }
  }
  const allLocalApplied = formatOnly && items.length > 0 && items.every((item) => item.status === 'applied');
  const unapplied = items.filter((item) => item.status !== 'applied');
  if (unapplied.length > 0) {
    for (const item of unapplied) {
      if (!item.reasonCode) item.reasonCode = item.kind === 'unverifiable' ? 'unverifiable_requirement' : 'pending_model';
    }
  }
  return {
    items: items.map(({ internal: _internal, ...rest }) => rest),
    workingDraft: working,
    allLocalApplied,
    formatOnly,
    localAppliedCount,
    supplement: unapplied.map((item) => item.snippet).join('；'),
    sourceText,
    baseDraftText,
    incrementText,
    _workItems: items,
  };
}

/** 模型返回/本地完成后，对全部增量条目逐条复验，并生成 delta（含确定性 hash）。 */
export function finalizeRefinePlan(
  plan: RefinePlan,
  finalText: string,
  options: { modelPath?: boolean } = {},
): { delta: RefineDelta; items: RefineDeltaItem[]; supplement?: string } {
  const workItems = (plan._workItems ?? []).map((item) => ({ ...item }));
  const baseFacts = baselineFacts(plan.baseDraftText);
  const lostFacts = baseFacts.filter((fact) => !finalText.includes(fact));
  let unapplied = false;
  for (const item of workItems) {
    if (item.kind === 'format') {
      const ok = item.status === 'applied' ? verifyFormatWorkItem(finalText, item) : false;
      if (ok && !(options.modelPath && lostFacts.length > 0)) {
        item.status = 'applied';
        delete item.reasonCode;
      } else if (ok && options.modelPath && lostFacts.length > 0) {
        item.status = 'unverifiable';
        item.reasonCode = 'unproven_preservation';
      } else if (item.status === 'applied') {
        item.status = 'not_applied';
        item.reasonCode = 'not_in_final';
      } else if (!item.reasonCode) {
        item.status = item.status === 'unverifiable' ? 'unverifiable' : 'not_applied';
        item.reasonCode = item.status === 'unverifiable' ? 'unverifiable_requirement' : 'unsupported_format';
      }
    } else if (item.kind === 'content') {
      let status = verifyContentWorkItem(finalText, plan.baseDraftText, item);
      if (status === 'applied' && options.modelPath && lostFacts.length > 0) {
        status = 'unverifiable';
        item.reasonCode = 'unproven_preservation';
      } else if (status === 'not_applied') {
        item.reasonCode = item.reasonCode ?? 'not_in_final';
      } else if (status === 'unverifiable') {
        item.reasonCode = 'unverifiable_requirement';
      }
      item.status = status;
    } else {
      item.status = 'unverifiable';
      item.reasonCode = 'unverifiable_requirement';
    }
    if (item.status !== 'applied') unapplied = true;
  }
  let supplement = unapplied
    ? workItems.filter((item) => item.status !== 'applied').map((item) => item.snippet).join('；')
    : undefined;
  const items: RefineDeltaItem[] = workItems.map(({ internal: _internal, ...rest }) => ({
    id: rest.id,
    kind: rest.kind as RefineDeltaKind,
    snippet: clipUtf8(rest.snippet, 256),
    status: rest.status as RefineDeltaStatus,
    ...(rest.reasonCode ? { reasonCode: safeDeltaCode(rest.reasonCode, 'unverified') } : {}),
  }));
  // snippet + supplement 合计 ≤ 2KiB（UTF-8）
  let used = items.reduce((sum, item) => sum + utf8Bytes(item.snippet), 0);
  if (supplement) {
    const remain = Math.max(0, DELTA_BYTE_LIMIT - used);
    supplement = clipUtf8(supplement, remain);
    if (!supplement) supplement = undefined;
  }
  const delta: RefineDelta = {
    schemaVersion: 1,
    sourceHash: contentHash(plan.sourceText),
    baseDraftHash: contentHash(plan.baseDraftText),
    incrementHash: contentHash(plan.incrementText),
    finalHash: contentHash(finalText),
    items,
    ...(supplement ? { supplement } : {}),
  };
  return { delta, items, ...(supplement ? { supplement } : {}) };
}

/** 读取/恢复时校验 delta：finalHash 不匹配或已编辑则标 stale（只标记，不声称 applied）。 */
export function applyDeltaStaleness(
  delta: RefineDelta | undefined,
  context: { finalText?: string; currentDraftText?: string; edited?: boolean } = {},
): RefineDelta | undefined {
  if (!delta) return undefined;
  let stale = delta.stale === true || context.edited === true;
  if (typeof context.finalText === 'string' && contentHash(context.finalText) !== delta.finalHash) stale = true;
  if (typeof context.currentDraftText === 'string' && contentHash(context.currentDraftText) !== delta.baseDraftHash) stale = true;
  if (stale) return delta.stale === true ? delta : { ...delta, stale: true };
  if (delta.stale === undefined) return delta;
  const { stale: _stale, ...rest } = delta;
  return rest;
}

/** 校验/规范化 delta（用于结果记录读取与客户端同口径拒绝非法值）。 */
export function normalizeRefineDelta(value: unknown, finalText?: string): RefineDelta | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (raw.schemaVersion !== 1) return undefined;
  const hashField = (key: string): string | null => {
    const val = raw[key];
    return typeof val === 'string' && /^[0-9a-f]{16}$/.test(val) ? val : null;
  };
  const sourceHash = hashField('sourceHash');
  const baseDraftHash = hashField('baseDraftHash');
  const incrementHash = hashField('incrementHash');
  const finalHash = hashField('finalHash');
  if (!sourceHash || !baseDraftHash || !incrementHash || !finalHash) return undefined;
  if (!Array.isArray(raw.items) || raw.items.length > 12) return undefined;
  const items: RefineDeltaItem[] = [];
  let used = 0;
  for (const entry of raw.items) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
    const item = entry as Record<string, unknown>;
    if (typeof item.id !== 'string' || item.id.length === 0 || item.id.length > 32) return undefined;
    if (item.kind !== 'format' && item.kind !== 'content' && item.kind !== 'unverifiable') return undefined;
    if (item.status !== 'applied' && item.status !== 'not_applied' && item.status !== 'unverifiable') return undefined;
    if (typeof item.snippet !== 'string') return undefined;
    const snippet = clipUtf8(item.snippet, Math.max(0, DELTA_BYTE_LIMIT - used));
    used += utf8Bytes(snippet);
    const out: RefineDeltaItem = {
      id: item.id,
      kind: item.kind as RefineDeltaKind,
      snippet,
      status: item.status as RefineDeltaStatus,
    };
    if (item.reasonCode !== undefined) out.reasonCode = safeDeltaCode(item.reasonCode, 'unverified');
    items.push(out);
  }
  let supplement: string | undefined;
  if (raw.supplement !== undefined) {
    if (typeof raw.supplement !== 'string') return undefined;
    const remain = Math.max(0, DELTA_BYTE_LIMIT - used);
    supplement = clipUtf8(raw.supplement, remain) || undefined;
  }
  const delta: RefineDelta = {
    schemaVersion: 1,
    sourceHash,
    baseDraftHash,
    incrementHash,
    finalHash,
    items,
    ...(raw.stale === true ? { stale: true } : {}),
    ...(supplement ? { supplement } : {}),
  };
  return applyDeltaStaleness(delta, { finalText });
}
