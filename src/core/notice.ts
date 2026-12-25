/**
 * 同步产出「注入用约束块」。
 *
 * 为什么必须同步：inject 只有在用户消息进入 inbox 的那一刻、抢在驱动 claim() 之前
 * 推进 next-step，才能被本轮第 1 步认领；任何 await 都会让出时机。
 * 因此这条路径不复用异步管线，只跑纯函数（预处理 → 选档 → 渲染），不含云端。
 */
import { selectTier } from './classify.js';
import { preprocess } from './preprocess.js';
import { renderConstraintOnly, renderMinimalConstraint } from './render.js';
import { detectScene, type TaskScene } from './rewrite.js';
import type { IntentKind, Language, ResolvedConfig, Tier } from '../types.js';

export interface NoticePlan {
  text: string;
  tier: Tier;
  intent: IntentKind;
  /** 便于日志与面板区分“为什么是这一档” */
  reason: string;
}

/** 未产出的分桶原因：只记枚举，不记原文 */
export type NoticeSkipReason =
  | 'empty'
  | 'too_short'
  | 'too_long'
  | 'sensitive_blocked'
  | 'chat'
  | 'light_tier'
  | 'empty_render'
  /** 一句话需求且没有任何可执行细节：补约束没有价值，应先补齐需求 */
  | 'need_detail';

/** 建议用户补充的槽位；只在 need_detail 时给出 */
export interface NoticeSuggestion {
  slot: string;
  label: string;
  hint: string;
  /** 点一下会插入到输入框末尾的占位文本，用户自己替换 */
  template: string;
}

export interface NoticeDecision {
  plan: NoticePlan | null;
  /** plan 为 null 时说明原因；为 plan 时恒为 'ok' */
  reason: NoticeSkipReason | 'ok';
  suggestions?: NoticeSuggestion[];
}

/** 拉丁文的门槛：12 个字符才勉强成句 */
export const MIN_NOTICE_CHARS = 12;
/** 中日韩字符信息密度约为拉丁文的两倍："幂等键应该怎么设计？"只有 11 字，却是完整需求 */
export const MIN_NOTICE_CHARS_CJK = 8;

const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;

/** 按语言取最小长度：用同一把尺子量中英文，会把正常的中文短问句判成噪声 */
export function minNoticeChars(text: string): number {
  return CJK.test(text) ? MIN_NOTICE_CHARS_CJK : MIN_NOTICE_CHARS;
}

/** 出现这些词说明用户已经给了可执行细节，不必再劝他补需求 */
const SPECIFIC_SIGNAL =
  /(react|vue|angular|svelte|node|python|java|golang|\bgo\b|rust|typescript|javascript|canvas|webgl|sql|mysql|postgres|redis|http|api|json|yaml|docker|k8s|小程序|安卓|ios|flutter)/i;
const CONCRETE_SIGNAL = /(要求[:：]|必须|需要|不要|禁止|格式|验收|时长|性能|兼容|字数|篇幅|\d)/;
/**
 * L1 显式信号：原文自己已经交代清楚的槽位。
 *
 * 这是实测补上的——旧规则只看「技术栈 / 数字 / 要求」，于是
 * 「帮我把这段英文翻译成中文，保持术语一致」被判成需求不足，
 * 但目标语言和术语要求原文都写了。判「缺信息」之前，必须先看原文给了什么。
 */
const EXPLICIT_SIGNALS: Array<{ slot: string; test: RegExp }> = [
  { slot: 'audience', test: /(给|面向|写给)[^，。；]{1,8}(看|读|用)/ },
  { slot: 'length', test: /(\d+\s*(字|页|行|分钟|秒)|[一二三四五六七八九十]\s*(页|章|段)|一页|半页|控制在一)/ },
  { slot: 'glossary', test: /(术语|保持一致|统一译法|风格一致|语气)/
  },
  { slot: 'language', test: /(翻译|译成|英文|中文|日文|中译英|英译中)/ },
  { slot: 'format', test: /(格式|表格|列表|分点|markdown|json|yaml)/ },
  { slot: 'acceptance', test: /(验收|通过标准|算完成|能跑起来|可以运行|可运行)/ },
  { slot: 'stack', test: SPECIFIC_SIGNAL },
  { slot: 'number', test: /\d/ },
];

/** 原文已交代的槽位列表；非空即说明“不是需求不足，只是没写长” */
export function explicitSignals(text: string): string[] {
  return EXPLICIT_SIGNALS.filter((item) => item.test.test(text)).map((item) => item.slot);
}

/** 纯噪声：连“缺什么”都说不出来的输入 */
const NOISE = /^(在吗|在不在|你好|您好|hi|hello|收到|好的|ok|帮我看(看|一下)?|看一下|瞧瞧|瞅瞅)$/i;
/** 完整提问不是「信息不足」：有疑问词就按正常问题处理，别反过来教用户提问 */
const QUESTION_SIGNAL = /(怎么|如何|为什么|是什么|区别|吗[？?]?|呢[？?]?|what|how|why|which)/i;

/**
 * 判断「一句话需求，且没有任何可执行细节」。
 *
 * 这类输入补「先给结论」之类的约束几乎没有价值——真正缺的是需求本身。
 * 阈值取 48 个非空白字符：再长通常已经带着场景或约束，不该由我们判定为不足。
 */
export function needsDetail(text: string, compact: string): boolean {
  if (compact.length > 48) return false;
  if (QUESTION_SIGNAL.test(text)) return false;
  // 原文已经交代了读者、篇幅、术语、格式或技术栈，就不是“缺信息”
  if (explicitSignals(text).length > 0) return false;
  if (CONCRETE_SIGNAL.test(text)) return false;
  return true;
}

/** 建议槽位按场景给，而不是按 intent：intent 会把「写个爬虫」判成写作 */
type SuggestionPair = { zh: NoticeSuggestion[]; en: NoticeSuggestion[] };

const SUGGESTIONS: Record<TaskScene, SuggestionPair> = {
  game: {
    zh: [
      { slot: 'stack', label: '技术栈', hint: '用什么实现', template: '【待补充：技术栈（如原生 Canvas / React / Vue）】' },
      { slot: 'interaction', label: '操作方式', hint: '怎么操作', template: '【待补充：操作方式（键盘 / 鼠标 / 触屏）】' },
      { slot: 'acceptance', label: '验收标准', hint: '怎样算完成', template: '【待补充：验收标准（如连续完成 5 轮不中断）】' },
    ],
    en: [
      { slot: 'stack', label: 'Stack', hint: 'what to build with', template: '[TODO: stack, e.g. vanilla Canvas / React]' },
      { slot: 'interaction', label: 'Interaction', hint: 'how it is operated', template: '[TODO: interaction, e.g. keyboard / mouse / touch]' },
      { slot: 'acceptance', label: 'Acceptance', hint: 'what counts as done', template: '[TODO: acceptance, e.g. survive 5 rounds]' },
    ],
  },
  crud: {
    zh: [
      { slot: 'stack', label: '技术栈', hint: '用什么实现', template: '【待补充：技术栈（如 React + Node / 低代码平台）】' },
      { slot: 'fields', label: '数据字段', hint: '管什么', template: '【待补充：实体与字段（如订单号、金额、状态）】' },
      { slot: 'permission', label: '权限', hint: '谁能做什么', template: '【待补充：角色与操作范围】' },
    ],
    en: [
      { slot: 'stack', label: 'Stack', hint: 'what to build with', template: '[TODO: stack, e.g. React + Node]' },
      { slot: 'fields', label: 'Fields', hint: 'what is managed', template: '[TODO: entity and fields]' },
      { slot: 'permission', label: 'Permission', hint: 'who can do what', template: '[TODO: roles and scopes]' },
    ],
  },
  crawler: {
    zh: [
      { slot: 'target', label: '目标站点', hint: '抓哪里', template: '【待补充：目标站点与页面范围】' },
      { slot: 'fields', label: '抽取字段', hint: '要什么数据', template: '【待补充：要抽取的字段】' },
      { slot: 'storage', label: '存储', hint: '落到哪里', template: '【待补充：存储方式（文件 / 数据库 / 表结构）】' },
    ],
    en: [
      { slot: 'target', label: 'Target', hint: 'where to crawl', template: '[TODO: site and page scope]' },
      { slot: 'fields', label: 'Fields', hint: 'what to extract', template: '[TODO: fields to extract]' },
      { slot: 'storage', label: 'Storage', hint: 'where it lands', template: '[TODO: file / database / schema]' },
    ],
  },
  analysis: {
    zh: [
      { slot: 'scope', label: '数据范围', hint: '看哪些数据', template: '【待补充：数据范围（如近 12 个月的订单）】' },
      { slot: 'dimension', label: '分析维度', hint: '按什么拆', template: '【待补充：分析维度（如渠道 / 品类 / 月度）】' },
      { slot: 'output', label: '输出形式', hint: '要结论还是明细', template: '【待补充：输出形式（结论 / 表格 / 图表）】' },
    ],
    en: [
      { slot: 'scope', label: 'Data scope', hint: 'which data', template: '[TODO: scope, e.g. last 12 months of orders]' },
      { slot: 'dimension', label: 'Dimensions', hint: 'split by what', template: '[TODO: dimensions, e.g. channel / category / month]' },
      { slot: 'output', label: 'Output', hint: 'conclusion or detail', template: '[TODO: output, e.g. conclusion / table / chart]' },
    ],
  },
  writing: {
    zh: [
      { slot: 'audience', label: '读者', hint: '写给谁看', template: '【待补充：目标读者（如直属上级 / 客户 / 新人）】' },
      { slot: 'length', label: '篇幅', hint: '大概多长', template: '【待补充：篇幅（如一页 / 800 字）】' },
      { slot: 'must', label: '必须包含', hint: '不能少的点', template: '【待补充：必须包含的要点】' },
    ],
    en: [
      { slot: 'audience', label: 'Audience', hint: 'who reads it', template: '[TODO: audience, e.g. manager / customer]' },
      { slot: 'length', label: 'Length', hint: 'how long', template: '[TODO: length, e.g. one page]' },
      { slot: 'must', label: 'Must include', hint: 'cannot be omitted', template: '[TODO: must-include points]' },
    ],
  },
  translation: {
    zh: [
      { slot: 'lang', label: '目标语言', hint: '译成什么', template: '【待补充：目标语言】' },
      { slot: 'glossary', label: '术语表', hint: '哪些词要固定', template: '【待补充：术语表（原词 → 译法）】' },
    ],
    en: [
      { slot: 'lang', label: 'Target language', hint: 'translate into', template: '[TODO: target language]' },
      { slot: 'glossary', label: 'Glossary', hint: 'fixed terms', template: '[TODO: glossary, source → target]' },
    ],
  },
  research: {
    zh: [
      { slot: 'scope', label: '范围', hint: '看多大', template: '【待补充：调研范围（如近一年、国内市场）】' },
      { slot: 'decision', label: '用途', hint: '拿来做什么决定', template: '【待补充：用途（如技术选型 / 采购）】' },
      { slot: 'must', label: '候选', hint: '必须覆盖谁', template: '【待补充：必须覆盖的候选或维度】' },
    ],
    en: [
      { slot: 'scope', label: 'Scope', hint: 'how wide', template: '[TODO: scope, e.g. last year, domestic]' },
      { slot: 'decision', label: 'Purpose', hint: 'what it decides', template: '[TODO: purpose, e.g. technology selection]' },
      { slot: 'must', label: 'Options', hint: 'must cover', template: '[TODO: options or dimensions]' },
    ],
  },
  life: {
    zh: [
      { slot: 'order', label: '单号/对象', hint: '具体是哪一单', template: '【待补充：订单号或对象（如订单 20261117001）】' },
      { slot: 'deadline', label: '时间要求', hint: '什么时候要结果', template: '【待补充：期望时间（如今天 18:00 前）】' },
      { slot: 'channel', label: '沟通渠道', hint: '找谁、怎么找', template: '【待补充：渠道（在线客服 / 电话 / 邮件）】' },
    ],
    en: [
      { slot: 'order', label: 'Reference', hint: 'which order or item', template: '[TODO: order id or item]' },
      { slot: 'deadline', label: 'Deadline', hint: 'when it is needed', template: '[TODO: deadline, e.g. today 18:00]' },
      { slot: 'channel', label: 'Channel', hint: 'who to contact', template: '[TODO: channel, e.g. support chat / phone]' },
    ],
  },
  spreadsheet: {
    zh: [
      { slot: 'columns', label: '列名与顺序', hint: '保留哪些列', template: '【待补充：列名与列顺序】' },
      { slot: 'derived', label: '派生口径', hint: '哪些列需要计算', template: '【待补充：派生列及计算口径（未定则标待定）】' },
      { slot: 'delivery', label: '交付格式', hint: '表格还是 CSV', template: '【待补充：交付格式（Markdown 表格 / CSV）】' },
    ],
    en: [
      { slot: 'columns', label: 'Columns', hint: 'which columns to keep', template: '[TODO: columns and order]' },
      { slot: 'derived', label: 'Derived columns', hint: 'what is calculated', template: '[TODO: derived columns and formulas (mark pending if undefined)]' },
      { slot: 'delivery', label: 'Format', hint: 'table or CSV', template: '[TODO: delivery format (Markdown table / CSV)]' },
    ],
  },
  generic: {
    zh: [
      { slot: 'stack', label: '技术栈', hint: '用什么实现', template: '【待补充：技术栈】' },
      { slot: 'interaction', label: '使用方式', hint: '谁来怎么用', template: '【待补充：使用方式与场景】' },
      { slot: 'acceptance', label: '验收标准', hint: '怎样算完成', template: '【待补充：验收标准】' },
    ],
    en: [
      { slot: 'stack', label: 'Stack', hint: 'what to build with', template: '[TODO: stack]' },
      { slot: 'interaction', label: 'Usage', hint: 'who uses it how', template: '[TODO: usage and context]' },
      { slot: 'acceptance', label: 'Acceptance', hint: 'what counts as done', template: '[TODO: acceptance]' },
    ],
  },
};

/** 按场景给建议槽位：实现类问技术栈，分析类问数据范围，写作类问读者 */
export function buildSuggestions(scene: TaskScene, language: Language): NoticeSuggestion[] {
  const pair = SUGGESTIONS[scene] ?? SUGGESTIONS.generic;
  return (language === 'en' ? pair.en : pair.zh).map((item) => ({ ...item }));
}

/**
 * 逐层判定的详细版本。
 *
 * 顺序与方法签名和旧版一致，只是把每个 `return null` 拆成可统计的原因：
 * 没有分桶就只能看到“有时注入、有时不注入”，无法判断是阈值问题还是档位问题。
 */
export function planConstraintNoticeDetailed(rawText: string, config: ResolvedConfig): NoticeDecision {
  const compact = rawText.replace(/\s+/g, '');
  if (compact.length === 0) return { plan: null, reason: 'empty' };
  // 噪声先排除：少于 3 字或纯问候/泛指请求。极短但有场景的（写个周报）留到 need_detail
  if (compact.length < 3 || NOISE.test(compact)) return { plan: null, reason: 'too_short' };

  const pre = preprocess(rawText, config.values.maxInputChars);
  if (pre.isEmpty) return { plan: null, reason: 'empty' };
  if (pre.tooLong) return { plan: null, reason: 'too_long' };
  if (pre.sensitiveHits.length > 0) return { plan: null, reason: 'sensitive_blocked' };

  const classification = selectTier({
    text: pre.text,
    requestedTier: config.values.defaultTier,
    defaultTier: config.values.defaultTier,
    alreadyStructured: pre.alreadyStructured,
    longMode: pre.longMode,
    deepAvailable: false,
  });
  if (classification.skip) return { plan: null, reason: 'chat' };

  // 一句话需求且没有可执行细节：这里补「先给结论」没有价值，改为让用户补齐需求。
  // 放在 light_tier 之前，否则会被「轻改档跳过」抢先，建议就丢了。
  // 也放在长度阈值之前：「写个爬虫」只有 4 字，但它缺的是目标站点，不是“字数不够”。
  if (needsDetail(rawText, compact)) {
    return {
      plan: null,
      reason: 'need_detail',
      suggestions: buildSuggestions(detectScene(rawText, classification.intent), classification.language),
    };
  }

  // 短但有显式信号（「翻译成英文」「用 React 写」）仍属需求不足：
  // 信号说明它指向明确，只是没说清楚要做什么，给建议比判「过短」有用。
  if (compact.length < minNoticeChars(rawText)) {
    if (explicitSignals(rawText).length > 0) {
      return {
        plan: null,
        reason: 'need_detail',
        suggestions: buildSuggestions(detectScene(rawText, classification.intent), classification.language),
      };
    }
    return { plan: null, reason: 'too_short' };
  }

  // 轻改档：默认整条跳过（与 0.2.x 一致）；coverage=all 时补一句最小约束，
  // 把“有时增强、有时不增强”收敛成两档连续的口径。
  if (classification.tier === 'light') {
    if (config.values.injectCoverage !== 'all') return { plan: null, reason: 'light_tier' };
    const minimal = renderMinimalConstraint(classification.language);
    if (minimal.trim().length === 0) return { plan: null, reason: 'empty_render' };
    return {
      plan: { text: minimal, tier: 'light', intent: classification.intent, reason: 'minimal' },
      reason: 'ok',
    };
  }

  // notice=true：带上“无需回复、不要复述”的边界声明，避免模型把约束当任务回应
  const { text } = renderConstraintOnly(
    {
      rawText: pre.text,
      intent: classification.intent,
      tier: classification.tier,
      language: classification.language,
      longMode: pre.longMode,
      structured: pre.alreadyStructured,
      style: config.values.style,
      contextApproved: false,
    },
    { notice: true },
  );
  if (text.trim().length === 0) return { plan: null, reason: 'empty_render' };

  return { plan: { text, tier: classification.tier, intent: classification.intent, reason: 'ok' }, reason: 'ok' };
}

/** 兼容入口：既有调用方只关心“有没有可注入的内容” */
export function planConstraintNotice(rawText: string, config: ResolvedConfig): NoticePlan | null {
  return planConstraintNoticeDetailed(rawText, config).plan;
}
