import type { ContentIssue, GuardFailure, GuardReport, Language, RetainedProof, Tier } from '../types.js';
import { countFences, factTokens, fencesBalanced, graphemeLength, intentAnchors, uniq } from './text.js';
import { extractRequirementContext, type HardRequirement, type LengthLimits } from './preprocess.js';
import { decideTask, type TaskDecision } from './classify.js';

/**
 * 云改写会自然产生列表编号（1. / 2.（3））和“2-3 种”这类结构性数字。
 * 这些不是事实，先剥离再做数字事实校验，避免把正常排版误判为编造。
 */
function stripStructuralNumbers(text: string): string {
  return text
    .split('\n')
    .map((line) => line.replace(/^\s*[（(]?\d{1,2}[)）\]】、.．]\s*/, ''))
    .join('\n')
    .replace(/[（(]\d{1,2}[)）]/g, '')
    .replace(/\b\d{1,2}\s*[-–—~～]\s*\d{1,2}\s*(?:种|条|个|步|点|项)/g, '')
    .replace(/\b\d{1,2}\s*(?:个)?\s*(?:步骤|维度|方面|方向|部分|阶段|类|种思路)/g, '')
    .replace(/第\s*\d{1,2}\s*(?:步|点|条|部分)/g, '')
    .replace(/步骤\s*\d{1,2}/g, '');
}

/** 跟着这些单位的数字是在描述结构，不是事实 */
const STRUCTURAL_UNIT = /^(?:[.)）、】\]]|步|点|条|个|类|种|项|部分|阶段|维度|方面|章|节|层)/;
/** 跟着这些单位的数字是可度量事实，必须保留 */
const MEASURABLE_UNIT = /^(?:[%％]|倍|成|ms|s|秒|分钟|小时|天|周|月|年|万|千|亿|元|人|台|次)/;

/**
 * 裸小整数（1–12，无小数、无百分号）绝大多数是列表编号。
 * 把它当事实拦截的代价是：约 10–20% 的正常输出被误杀，用户看到的是“有时增强、有时不增强”。
 * 因此只在它带上可度量单位时才按事实处理——这是一条明确的取舍，不是疏忽。
 */
function isStructuralNumber(token: string, rest: string): boolean {
  if (!/^\d{1,2}$/.test(token)) return false;
  if (Number(token) > 12) return false;
  const next = rest.slice(0, 6);
  if (STRUCTURAL_UNIT.test(next)) return true;
  if (MEASURABLE_UNIT.test(next)) return false;
  return true;
}

const CN_DIGITS: Record<string, number> = {
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

function cnToNumber(text: string): number {
  if (text === '十') return 10;
  if (text.startsWith('十')) return 10 + (CN_DIGITS[text.slice(1)] ?? 0);
  return CN_DIGITS[text] ?? 0;
}

/**
 * “三个月”和“3 个月”是同一个事实。只把数词 + 量词的组合规范化，
 * 不动“一切”“一致”这类非数量用法（它们后面不跟量词）。
 */
export function normalizeNumeralUnits(text: string): string {
  return text.replace(
    /(十[一二]?|[一二两三四五六七八九])\s*(个|条|次|天|周|月|年|倍|步|种|项|页|行|秒|分钟|小时|成)/g,
    (_match, cn: string, unit: string) => `${cnToNumber(cn)}${unit}`,
  );
}

export interface NumericToken {
  token: string;
  after: string;
}

export function numericTokens(text: string): NumericToken[] {
  const cleaned = stripStructuralNumbers(text);
  const out: NumericToken[] = [];
  // 允许数字后紧跟单位（320ms / 3.2s）：原来的 \w 前瞻会把这类事实整体漏掉。
  // 单位本身不并进 token，只用于判断它是否可度量。
  for (const match of cleaned.matchAll(/(?<![\w.])\d+(?:\.\d+){0,3}%?(?![_A-Za-z.])/g)) {
    const index = match.index ?? 0;
    const after = cleaned.slice(index + match[0].length).replace(/^\s+/, '');
    out.push({ token: match[0], after });
  }
  return out;
}

/**
 * 只在“云增强”路径启用：这些词一旦出现在原文里没有的位置，往往意味着模型补了一个
 * 原文没说的场景（线上、灰度、消息队列……）。它们是提示，不是拦截理由。
 */
const DOMAIN_TERMS = [
  '线上',
  '生产环境',
  '预发',
  '灰度',
  '回滚',
  '微服务',
  '消息队列',
  '分库分表',
  '熔断',
  '限流',
  '埋点',
  'A/B 测试',
  'Kubernetes',
  'K8s',
];

const SOFT_LIMIT = 4;

export interface GuardInput {
  original: string;
  enhanced: string;
  skeleton: string;
  tier: Tier;
  language: Language;
  maxOutputChars: number;
  /**
   * strict：模板骨架可白名单（本地规则路径）
   * numeric：只拦截数字/版本/日期类新增事实（云增强路径，措辞不可预知）
   */
  factMode?: 'strict' | 'numeric';
  /** 云增强会改写措辞，允许更低的锚点覆盖率；本地规则保持 0.95 */
  minIntentCoverage?: number;
  /** 数字、标识符、引号字面量必须全部保留 */
  requireKeyAnchors?: boolean;
  /** 云改写允许新增完整代码块；本地路径仍要求围栏数量不变 */
  allowFences?: boolean;
  /** B06：结构化硬性要求（与 B07/后续 B10 共用同一份输入） */
  requirements?: HardRequirement[];
  /** B07：交付物/提示词/界面摘要三种上限 */
  lengthLimits?: LengthLimits;
}

/** 长度增量预算：模板本身占篇幅，用绝对增量而不是纯比例，短输入才不会被误杀 */
const LENGTH_BUDGET: Record<Tier, number> = {
  light: 260,
  standard: 800,
  deep: 1100,
};

const COVERAGE_THRESHOLD = 0.95;

/**
 * 守卫是安全阀（§3.5 第 5 步）。任何一项不通过，调用方必须回滚原文。
 * 这里不抛异常，也不做修复：只给判定与证据。
 */
function softFindingsOf(original: string, enhanced: string, skeleton: string): string[] {
  return DOMAIN_TERMS.filter(
    (term) => enhanced.includes(term) && !original.includes(term) && !skeleton.includes(term),
  ).slice(0, SOFT_LIMIT);
}

export function guardPrompt(input: GuardInput): GuardReport {
  const { original, enhanced, skeleton } = input;
  const failures: GuardFailure[] = [];

  // 1. 意图槽位：原文锚点必须仍然出现在增强结果里
  const anchors = intentAnchors(original);
  const missing = anchors.filter((anchor) => !enhanced.includes(anchor));
  const intentCoverage = anchors.length === 0 ? 1 : (anchors.length - missing.length) / anchors.length;
  const threshold = input.minIntentCoverage ?? COVERAGE_THRESHOLD;
  if (intentCoverage < threshold) failures.push('intent_slot_lost');

  // 关键锚点（数字/标识符/引号字面量）必须零丢失，云增强也不例外
  const keyAnchors = input.requireKeyAnchors === false ? [] : factTokens(original);
  const missingKeys = keyAnchors.filter((anchor) => !enhanced.includes(anchor));
  if (missingKeys.length > 0) {
    if (!failures.includes('intent_slot_lost')) failures.push('intent_slot_lost');
    missing.push(...missingKeys);
  }

  // 2. 事实零新增：原文与模板骨架之外的新 token 一律视为新增事实
  const mode = input.factMode ?? 'strict';
  const allowed = new Set([...factTokens(original), ...factTokens(skeleton)]);
  // 中文数词等价：原文写“三个月”，增强写“3 个月”不算新增事实
  const allowedNumeric =
    mode === 'numeric'
      ? new Set(numericTokens(normalizeNumeralUnits(original)).map((item) => item.token))
      : new Set<string>();
  const candidates =
    mode === 'numeric' ? numericTokens(enhanced) : factTokens(enhanced).map((token) => ({ token, after: '' }));
  const newFacts = uniq(
    candidates
      .filter((item) => !allowed.has(item.token) && !original.includes(item.token) && !skeleton.includes(item.token))
      .filter((item) => !allowedNumeric.has(item.token))
      .filter((item) => (mode === 'numeric' ? !isStructuralNumber(item.token, item.after) : true))
      .map((item) => item.token),
  ).slice(0, 8);
  if (newFacts.length > 0) failures.push('fact_added');

  // 3. 长度：绝对增量 + 宿主上限
  const ratio = enhanced.length / Math.max(1, original.length);
  const allowedLength = Math.min(input.maxOutputChars, original.length + LENGTH_BUDGET[input.tier]);
  if (enhanced.length > allowedLength) failures.push('length_exceeded');

  // 4. 可粘贴：控制字符、围栏数量、空结果
  const controlChars = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(enhanced);
  const fenceChanged = countFences(enhanced) !== countFences(original);
  const fencesOk = input.allowFences ? fencesBalanced(enhanced) : !fenceChanged && fencesBalanced(enhanced);
  const pasteSafe = !controlChars && fencesOk && enhanced.trim().length > 0;
  if (!pasteSafe) failures.push('paste_unsafe');

  // 5. 软信号：只对云增强记录，本地模板不会引入这类词
  const softFindings = mode === 'numeric' ? softFindingsOf(original, enhanced, skeleton) : [];

  return {
    intentCoverage,
    missingSlots: uniq(missing).slice(0, 8),
    newFacts,
    lengthRatio: Math.round(ratio * 100) / 100,
    pasteSafe,
    passed: failures.length === 0,
    failures,
    softFindings,
  };
}

export function failedGuardReport(reason: GuardFailure): GuardReport {
  return {
    intentCoverage: 0,
    missingSlots: [],
    newFacts: [],
    lengthRatio: 0,
    pasteSafe: false,
    passed: false,
    failures: [reason],
    softFindings: [],
  };
}

/* -------------------------------------------------------------------------- */
/* B10：交付前逐项约束比对（结构化 verdict + 阻断/人工复核）                    */
/* -------------------------------------------------------------------------- */

export type DeliveryVerdict = 'satisfied' | 'missing' | 'conflict' | 'ambiguous';

export interface DeliveryCheckItem {
  id: string;
  requirementId: string;
  /** 约束对象（数值/列/受众/主题等） */
  object: string;
  expected: string;
  actual: string;
  verdict: DeliveryVerdict;
  /** 判定依据（命中的原文片段或缺失/冲突原因） */
  evidence: string;
  direction?: HardRequirement['direction'];
  source?: HardRequirement['source'];
}

export interface DeliveryCheckResult {
  status: 'pass' | 'blocked' | 'manual';
  items: DeliveryCheckItem[];
  blocked: boolean;
  manualReview: boolean;
  /** D02：可选报告字段（不改变 status/blocked/manualReview 旧协议） */
  contentIssues?: ContentIssue[];
  /** D02：可选保留项复验报告 */
  retained?: RetainedProof;
}

export interface DeliveryCheckOptions {
  requirements?: HardRequirement[];
  lengthLimits?: LengthLimits;
  decision?: TaskDecision;
}

export interface DeliveryCheckInput extends DeliveryCheckOptions {
  sourceText?: string;
  source?: string;
  original?: string;
  rawText?: string;
  finalText?: string;
  final?: string;
  text?: string;
  body?: string;
}

// B3-fix-2：去掉裸单字“未/别”的全局子串匹配，只识别明确否定短语；对“未+动词”做词边界排除，对“别+动词”加前缀排除，避免把“未来/特别/分别/类别/级别/识别/差别/告别/个别/离别/辨别/鉴别/派别”等词内字当否定。
const NEG_MARKERS = /(?:不得|不能|不要|不需要|不必|不用|不可|不应|不准|严禁|切勿|请勿|无需|无须|避免|禁止|尚未|不允许|不支持|不承诺|不默认|不再|不写|不附|不添加|不自行|不改写|不覆盖|不增删|不额外|不机械|不编造|不追加|不猜|不改变|不新增|不含|不包括|未(?!来|必|知|婚|成年|央|名|卜|遂|尝|免|酣)|(?<![特分区别类级性识差告个离辨鉴派])别(?:再|用|忘|把|让|给|急|想|去|碰|动|改|删|加|写|提|说|做|拿|带|发|附|覆盖|修改|更改|删除|添加|增加|调整|暂停|停止|保留|打开|关闭|发送|发布|上传|下载|调用|创建|新建|取消|变动|提高|降低|减少|省略|遗漏|破坏|打乱)|勿(?:[忘把将让改删动碰覆忽添加增加删除修改覆盖暂停停止保留打开关闭发送发布上传下载调用创建新建取消调整变动提高降低减少])|no\s+|never\s+|do not\s+|don't\s+|without\s+)/i;
const HEDGE_RE = /(?:大概|大约|约莫|约\s*\d|左右|视情况|酌情|看情况|如有需要|有必要时|可能|也许|尽量|尽可能|通常|一般)/;
const STRONG_NEG = /(?:不得|不能|不要|禁止|不可|不应|不准|严禁|切勿|禁止|避免|只|仅|必须|务必|只能)/;

// B3-fix：语言标签别名组，避免“中文”与模板输出 Chinese 逐字比较造成误阻断。
const LANGUAGE_ALIAS_GROUPS: string[][] = [
  ['zh', 'cn', '中文', '汉语', '漢語', '简体', '繁体', '繁體', '簡體', '简体中文', '繁体中文', '繁體中文', '簡體中文', 'chinese', 'mandarin'],
  ['en', '英文', '英语', '英語', 'english'],
  ['ja', 'jp', '日文', '日语', '日語', '日本語', 'japanese'],
  ['fr', '法文', '法语', '法語', 'français', 'francais', 'french'],
  ['de', '德文', '德语', '德語', 'deutsch', 'german'],
  ['es', '西班牙文', '西班牙语', '西班牙語', 'español', 'espanol', 'spanish'],
  ['ko', '韩文', '韩语', '韓語', '한국어', 'korean'],
];

function languageKnownSatisfied(value: string, finalNorm: string, finalCompact: string): boolean {
  const probe = normDeliveryText(value).trim();
  const group = LANGUAGE_ALIAS_GROUPS.find((aliases) =>
    aliases.some((alias) => alias === probe || probe.includes(alias) || alias.includes(probe)),
  );
  if (!group) {
    const compactValue = compactDeliveryText(value);
    return compactValue.length > 0 && finalCompact.includes(compactValue);
  }
  return group.some((alias) => {
    if (/[\u4e00-\u9fff]/.test(alias)) return finalCompact.includes(compactDeliveryText(alias));
    const lowered = alias.toLowerCase();
    if (lowered.length <= 2) {
      return new RegExp(`(?:^|[^a-z])${escapeRe(lowered)}(?:[^a-z]|$)`, 'i').test(finalNorm);
    }
    return new RegExp(`(?:^|[^a-z])${escapeRe(lowered)}(?:[^a-z]|$)`, 'i').test(finalNorm);
  });
}

function isNegatedNear(before: string, after: string): boolean {
  const prefix = before.trim();
  const suffix = after.trim();
  return (
    NEG_MARKERS.test(prefix) ||
    NEG_MARKERS.test(suffix) ||
    /不$/.test(prefix) ||
    /^不/.test(suffix) ||
    /(?:被禁止|不允许|不被允许|不予)/.test(suffix)
  );
}

function normDeliveryText(text: string): string {
  return String(text ?? '')
    .normalize('NFKC')
    .replace(/\r\n/g, '\n')
    .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .toLowerCase();
}

const CLAUSE_BOUNDARY_RE = /[，,。.；;、\n：:！？!?]/;
const COMPACT_PUNCT_RE = /[，。；：:、,!?！？"'“”‘’`（）()\[\]【】「」『』《》<>·…—–-]/;

// F3：仅在明确并列枚举位置归一连接词；保留“参与/及时/和平/共和国/以及时”等词内字。
function isEnumerationConnector(text: string, start: number, end: number, connector: string): boolean {
  let leftIndex = start - 1;
  while (leftIndex >= 0 && /\s/.test(text[leftIndex])) leftIndex--;
  let rightIndex = end;
  while (rightIndex < text.length && /\s/.test(text[rightIndex])) rightIndex++;
  if (leftIndex < 0 || rightIndex >= text.length) return false;
  const left = text[leftIndex];
  const right = text[rightIndex];
  if (CLAUSE_BOUNDARY_RE.test(left) || CLAUSE_BOUNDARY_RE.test(right) || /[()（）\[\]【】「」『』《》]/.test(left + right)) return false;
  if (connector === '以及') return right !== '时';
  if (connector === '和') {
    if ('共总温柔附暖'.includes(left)) return false;
    if ('平谐蔼解缓暖风尚面声气好'.includes(right)) return false;
  }
  if (connector === '与') {
    if ('参赠给'.includes(left)) return false;
    if ('会其日俱'.includes(right)) return false;
  }
  if (connector === '及') {
    if ('波普涉顾危企来以埃触'.includes(left)) return false;
    if (right === '时') return false;
  }
  return true;
}

interface CompactDeliveryMap {
  compact: string;
  map: number[];
  endMap: number[];
}

function buildCompactWithMapFromNorm(norm: string): CompactDeliveryMap {
  const skip = new Uint8Array(norm.length);
  for (const match of norm.matchAll(/(以及|和|与|及)/g)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (isEnumerationConnector(norm, start, end, match[0])) {
      for (let i = start; i < end; i++) skip[i] = 1;
    }
  }
  const compact: string[] = [];
  const map: number[] = [];
  const endMap: number[] = [];
  for (let i = 0; i < norm.length; i++) {
    if (skip[i]) continue;
    const ch = norm[i];
    if (ch === '附' && !skip[i + 1] && norm[i + 1] === '带') {
      skip[i + 1] = 1;
      compact.push('附');
      map.push(i);
      endMap.push(i + 2);
      continue;
    }
    if (/\s/.test(ch)) continue;
    if (COMPACT_PUNCT_RE.test(ch)) continue;
    compact.push(ch);
    map.push(i);
    endMap.push(i + 1);
  }
  return { compact: compact.join(''), map, endMap };
}

function compactDeliveryWithMap(text: string): CompactDeliveryMap {
  return buildCompactWithMapFromNorm(normDeliveryText(text));
}

function compactDeliveryText(text: string): string {
  return compactDeliveryWithMap(text).compact;
}

interface ClauseNegationContext {
  before: string;
  after: string;
  near: string;
  clauseStart: number;
  clauseEnd: number;
  origStart: number;
  origEnd: number;
}

// F2：在保留标点的 finalNorm 上按命中位置定位所在分句；仅同分句内紧邻前后缀参与否定判断。
function negationContextAt(
  finalNorm: string,
  info: CompactDeliveryMap,
  compactHit: number,
  compactLength: number,
  radius = 8,
): ClauseNegationContext {
  const origStart = info.map[compactHit] ?? 0;
  const lastIndex = compactHit + Math.max(1, compactLength) - 1;
  const origEnd = info.endMap[lastIndex] ?? Math.min(finalNorm.length, origStart + 1);
  let clauseStart = Math.min(origStart, finalNorm.length);
  while (clauseStart > 0 && !CLAUSE_BOUNDARY_RE.test(finalNorm[clauseStart - 1])) clauseStart--;
  let clauseEnd = Math.min(origEnd, finalNorm.length);
  while (clauseEnd < finalNorm.length && !CLAUSE_BOUNDARY_RE.test(finalNorm[clauseEnd])) clauseEnd++;
  const before = finalNorm.slice(Math.max(clauseStart, origStart - radius), origStart);
  const after = finalNorm.slice(origEnd, Math.min(clauseEnd, origEnd + radius));
  const near = finalNorm.slice(Math.max(clauseStart, origStart - 18), Math.min(clauseEnd, origEnd + 10));
  return { before, after, near, clauseStart, clauseEnd, origStart, origEnd };
}

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 按句、并列连词、分号等拆成可逐段核对的片段 */
function splitDeliverySegments(text: string): string[] {
  return text
    .split(/(?:并且|并|且|同时|以及(?!时)|，|,|；|;|。|(?<=[.!?])(?=[\u4e00-\u9fff]))/u)
    .map((item) => item.trim())
    .filter((item) => item.replace(/[\s"'“”‘’]/g, '').length > 0);
}

function splitEnumerationItems(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  for (const match of text.matchAll(/(以及|和|与|及|、)/g)) {
    const index = match.index ?? 0;
    const token = match[0];
    const boundary = token === '、' || isEnumerationConnector(text, index, index + token.length, token);
    if (boundary) {
      parts.push(text.slice(start, index));
      start = index + token.length;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function enumItemsOf(piece: string): string[] {
  const normalized = piece
    .replace(/^(?:请|把|将)?(?:按顺序保留|原顺序保留|只保留|保留|包含|列出)[：:\s]*/u, '')
    .replace(/(?:这|共)?\s*[一二两三四五六七八九十\d]+\s*列$/u, '');
  return splitEnumerationItems(normalized)
    .map((item) => item.replace(/^[“”"'‘’]+|[“”"'‘’]+$/g, '').trim())
    .filter((item) => item.length > 0 && !/^(?:这|共)?[一二两三四五六七八九十\d]+列$/.test(item));
}

function inOrder(haystack: string, needles: string[]): boolean {
  let cursor = 0;
  for (const needle of needles) {
    const hit = haystack.indexOf(needle, cursor);
    if (hit < 0) return false;
    cursor = hit + needle.length;
  }
  return true;
}

/** 单句/单段是否在最终正文中被覆盖（支持并列、冒号指令、枚举列与英文句读） */
function pieceCovered(piece: string, finalNorm: string, finalCompact: string): boolean {
  const compactPiece = compactDeliveryText(piece);
  if (compactPiece.length === 0) return true;
  if (finalCompact.includes(compactPiece)) return true;

  // 冒号前是“请把下面这句英文翻译成中文：”这类指令时，核对冒号后的实际内容
  const colonIndex = Math.max(piece.lastIndexOf('：'), piece.lastIndexOf(':'));
  if (colonIndex > 0 && colonIndex < piece.length - 1) {
    const tail = piece.slice(colonIndex + 1).trim();
    if (tail.length > 0 && tail !== piece && pieceCovered(tail, finalNorm, finalCompact)) return true;
  }

  // 枚举列：如“只保留日期、采购价、利润率三列”
  if (piece.includes('、')) {
    const countMatch = piece.match(/(?:这|共)?\s*([一二两三四五六七八九十\d]+)\s*列/);
    const items = enumItemsOf(piece);
    if (items.length >= 2) {
      const compactItems = items.map((item) => compactDeliveryText(item));
      if (inOrder(finalCompact, compactItems)) {
        if (!countMatch) return true;
        const countRaw = countMatch[1];
        const digits: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
        const count = /^\d+$/.test(countRaw) ? Number(countRaw) : digits[countRaw] ?? 0;
        const cnCounts = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
        const countTokens = [String(count), cnCounts[count] ?? String(count)];
        if (countTokens.some((token) => finalCompact.includes(`${token}列`) || finalCompact.includes(`共${token}列`))) return true;
      }
    }
  }

  const segments = splitDeliverySegments(piece);
  if (segments.length > 1) {
    return segments.every((segment) => pieceCovered(segment, finalNorm, finalCompact));
  }
  return false;
}

function clauseCovered(clause: string, finalNorm: string, finalCompact: string): boolean {
  const sentences = clause
    .split(/[。；;\n]/)
    .map((item) => item.trim())
    .filter((item) => compactDeliveryText(item).length > 0);
  if (sentences.length === 0) return true;
  return sentences.every((sentence) => pieceCovered(sentence, finalNorm, finalCompact));
}

function numericOccurrences(text: string, value: string): number[] {
  const escaped = escapeRe(value);
  const re = new RegExp(`(?<![\\d.])${escaped}(?![\\d.])`, 'g');
  const out: number[] = [];
  for (const match of text.matchAll(re)) {
    if (match.index !== undefined) out.push(match.index);
  }
  return out;
}

function contextAround(text: string, index: number, radius = 28): string {
  return text.slice(Math.max(0, index - radius), Math.min(text.length, index + radius));
}

function unitCandidates(finalNorm: string, unit: string, object: string): Array<{ value: string; snippet: string }> {
  const unitClean = String(unit ?? '').replace(/^个/, '').trim();
  const unitPatterns = uniq(
    [unitClean, unitClean.replace(/英文单词|单词|word/gi, '英文单词|单词|word'), unitClean.replace(/美元|美金|元/, '美元|美金|元')]
      .flatMap((item) => item.split('|'))
      .map((item) => item.trim())
      .filter((item) => item.length > 0),
  );
  const patterns = unitPatterns.length > 0 ? unitPatterns : ['美元', '英文单词', '单词', '字', '页', '天', '元', '%'];
  const re = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(?:个)?\\s*(${patterns.map(escapeRe).join('|')})`, 'g');
  const out: Array<{ value: string; snippet: string }> = [];
  for (const match of finalNorm.matchAll(re)) {
    const near = contextAround(finalNorm, match.index ?? 0, 36);
    if (object && object.length >= 2 && !near.includes(object) && !patterns.includes(match[2])) continue;
    out.push({ value: match[1], snippet: match[0] });
  }
  return out;
}

function negativeAnchorOf(clause: string): string {
  return clause
    .replace(/^(?:请|务必)?(?:不得|不能|不要|不需要|不必|不用|禁止|不可|不应|不准|严禁|切勿|请勿|避免|不支持|不承诺|不默认|不再|不写|不附|不添加|不能自行|不要自行|不得自行|不要默认|不自行|不要将|不能将|不得将|尚未|无需|无须)/u, '')
    .replace(/[，。；;：:].*$/u, '')
    .replace(/["'“”‘’]/g, '')
    .trim();
}

function genericNoAddPresent(finalCompact: string): boolean {
  return /(?:不添加|不自行|不编造|不承诺|不补充|不增加|不增删|不包含|不附带|不额外|只交付译文|只做翻译|忠实翻译|不改变原有|不改变原文|do not add|don't add|no extra|nothing extra)/.test(
    finalCompact,
  );
}

function impliedLinkedTail(req: HardRequirement): string {
  const sentence = String(req.originalSentence || req.sentence || '').trim();
  const clause = String(req.clause || '').trim();
  if (!sentence || !clause || !sentence.startsWith(clause)) return '';
  const rest = sentence
    .slice(clause.length)
    .replace(/^[，,]\s*/u, '')
    .replace(/[。；;！!？?]+$/u, '')
    .trim();
  const match = rest.match(/^(?:并且|而且|并|且|同时)\s*(.+)$/u);
  const tail = match?.[1]?.trim() ?? '';
  return compactDeliveryText(tail).length >= 2 ? tail : '';
}

function stripLinkedTailAction(value: string): string {
  return value.replace(
    /^(?:暂停|停止|附|添加|增加|删除|修改|更改|覆盖|包含|承诺|提供|输出|写入|保留|使用|打开|关闭|发送|发布|上传|下载|调用|创建|新建|取消|调整|变动|提高|降低|减少)/u,
    '',
  );
}

// B3-fix-3（A-58 F1）：只接受与尾句同长度、共享内容足够且非“更短有序子序列”的同义改述窗口；
// 窗口必须起自分句边界、连接词或否定词之后，避免把“并参活动”“留表头……”这类跨边界窗口当成改述。
function isLinkedTailParaphraseAt(
  tailCompact: string,
  finalCompact: string,
  finalNorm: string,
  compactInfo: CompactDeliveryMap,
  start: number,
): boolean {
  const length = tailCompact.length;
  if (length < 2 || start < 0 || start + length > finalCompact.length) return false;
  if (finalCompact[start] === '并' || finalCompact[start] === '且') return false;
  if (start > 0) {
    const origStart = compactInfo.map[start] ?? 0;
    const prevNorm = finalNorm[origStart - 1] ?? '';
    const prevCompact = finalCompact[start - 1] ?? '';
    const prefixCompact = finalCompact.slice(Math.max(0, start - 8), start);
    const atBoundary = !prevNorm || CLAUSE_BOUNDARY_RE.test(prevNorm) || /\s/.test(prevNorm);
    const afterConnector =
      prevCompact === '并' || prevCompact === '且' || prefixCompact.endsWith('同时') || prefixCompact.endsWith('以及');
    const afterNegation = NEG_MARKERS.test(prefixCompact) || /不$/.test(prefixCompact);
    if (!atBoundary && !afterConnector && !afterNegation) return false;
  }
  const origStart = compactInfo.map[start] ?? 0;
  const origEnd = compactInfo.endMap[start + length - 1] ?? origStart;
  if (CLAUSE_BOUNDARY_RE.test(finalNorm.slice(origStart, origEnd))) return false;
  let same = 0;
  for (let i = 0; i < length; i++) {
    if (finalCompact[start + i] === tailCompact[i]) same++;
  }
  const diff = length - same;
  if (diff <= 0 || diff > 2) return false;
  return same >= Math.max(2, Math.ceil(length / 2));
}

interface LinkedTailCheck {
  verdict: 'ok' | 'ambiguous' | 'conflict' | 'missing';
  actual: string;
  evidence: string;
}

// B3-fix-3（A-58 F1/F2）：尾句逐字命中查极性；同义改述（同长度、非同序子序列）转 ambiguous；
// 缺字/漏字或尾句实质丢失保持 missing/conflict；正向尾句被否定与否定尾句丢失否定均 conflict。
function checkLinkedTail(
  tail: string,
  finalNorm: string,
  finalCompact: string,
  compactInfo: CompactDeliveryMap,
): LinkedTailCheck {
  const tailCompact = compactDeliveryText(tail);
  if (tailCompact.length < 2) return { verdict: 'ok', actual: '', evidence: '' };
  if (NEG_MARKERS.test(tailCompact)) {
    const anchor = negativeAnchorOf(tail);
    const candidates = uniq(
      [compactDeliveryText(anchor), compactDeliveryText(stripLinkedTailAction(anchor))].filter((item) => item.length >= 2),
    );
    for (const candidate of candidates) {
      const hit = finalCompact.indexOf(candidate);
      if (hit < 0) continue;
      const context = negationContextAt(finalNorm, compactInfo, hit, candidate.length);
      if (isNegatedNear(context.before, context.after)) {
        return { verdict: 'ok', actual: context.near, evidence: `并列尾句否定方向保留：${tail}` };
      }
      return { verdict: 'conflict', actual: context.near, evidence: `并列尾句否定方向丢失：${tail}` };
    }
    return { verdict: 'missing', actual: '未找到并列尾句', evidence: `附加并列要求丢失：${tail}` };
  }
  const literalHit = finalCompact.indexOf(tailCompact);
  if (literalHit >= 0) {
    const context = negationContextAt(finalNorm, compactInfo, literalHit, tailCompact.length);
    if (isNegatedNear(context.before, context.after)) {
      return { verdict: 'conflict', actual: context.near, evidence: `并列尾句被否定反转：${tail}` };
    }
    return { verdict: 'ok', actual: context.near, evidence: `并列尾句保留：${tail}` };
  }
  let negatedContext: ClauseNegationContext | null = null;
  for (let start = 0; start + tailCompact.length <= finalCompact.length; start++) {
    if (!isLinkedTailParaphraseAt(tailCompact, finalCompact, finalNorm, compactInfo, start)) continue;
    const context = negationContextAt(finalNorm, compactInfo, start, tailCompact.length);
    if (!isNegatedNear(context.before, context.after)) {
      return { verdict: 'ambiguous', actual: context.near, evidence: `并列尾句同义改述，转人工复核：${tail}` };
    }
    if (!negatedContext) negatedContext = context;
  }
  if (negatedContext) {
    return { verdict: 'conflict', actual: negatedContext.near, evidence: `并列尾句被否定反转：${tail}` };
  }
  return { verdict: 'missing', actual: '未找到并列尾句', evidence: `附加并列要求丢失：${tail}` };
}

function evaluateHardRequirement(req: HardRequirement, finalNorm: string, finalCompact: string): DeliveryCheckItem {
  const clause = String(req.clause || req.sentence || req.originalSentence || '').trim();
  const object = String(req.object || '').trim() || clause.slice(0, 24);
  const expected = clause;
  const base = {
    requirementId: req.id,
    object,
    expected,
    direction: req.direction,
    source: req.source,
  };
  const compactInfo = buildCompactWithMapFromNorm(finalNorm);

  // 1) 源句含模糊/对冲词：除非原文本身是强约束且正文已强化为硬约束，否则转人工
  if (HEDGE_RE.test(clause) && !STRONG_NEG.test(clause)) {
    return {
      ...base,
      id: `req-${req.id}`,
      actual: finalForEvidence(clause, finalNorm),
      verdict: 'ambiguous',
      evidence: `源要求含模糊表达：${clause}`,
    };
  }

  // 2) 译文场景只做忠实传达：通用“不添加原文没有的内容”等价于禁止新增项
  if (
    /(?:预计到货日|到货日|预计送达|退款|补发)/.test(clause) &&
    /(?:不能|不得|不要|禁止|不)[^。；;\n]{0,8}(?:添加|承诺|自行|编造|默认)/.test(clause)
  ) {
    const anchorMatch = clause.match(/(预计到货日|到货日|预计送达|退款|补发)/);
    const anchor = anchorMatch?.[1] ?? '';
    if (anchor && finalCompact.includes(anchor)) {
      const idx = finalCompact.indexOf(anchor);
      const near = finalCompact.slice(Math.max(0, idx - 12), idx + anchor.length + 6);
      if (NEG_MARKERS.test(near)) {
        return { ...base, id: `req-${req.id}`, actual: near, verdict: 'satisfied', evidence: '否定语境中保留了该对象' };
      }
      return { ...base, id: `req-${req.id}`, actual: near, verdict: 'conflict', evidence: `否定方向反转：${anchor} 未受否定限定` };
    }
    if (genericNoAddPresent(finalCompact)) {
      return {
        ...base,
        id: `req-${req.id}`,
        actual: '正文以通用“不添加原文没有的内容”覆盖',
        verdict: 'satisfied',
        evidence: '语义等价：不新增原文没有的内容',
      };
    }
    return {
      ...base,
      id: `req-${req.id}`,
      actual: '未找到对应的不新增约束',
      verdict: 'missing',
      evidence: '缺少禁止新增项',
    };
  }

  // 3) 翻译指令类（如“只交付译文 / 只做翻译”）语义等价
  if (/只做翻译|只交付译文|只输出译文|只做翻译/.test(clause)) {
    if (/(?:翻译|译文|translate|translation)/.test(finalCompact) && !/(?:分析报告|软件方案)/.test(finalCompact)) {
      return {
        ...base,
        id: `req-${req.id}`,
        actual: '输出限定为译文/翻译结果',
        verdict: 'satisfied',
        evidence: '语义等价：只交付译文',
      };
    }
    return { ...base, id: `req-${req.id}`, actual: '未限定为译文', verdict: 'missing', evidence: '缺少只交付译文约束' };
  }

  // 4) 例外作用域
  const exceptionRaw = req.exception ?? (clause.match(/(?:除了|除|除非)[^，。；;]*/)?.[0] ?? null);
  let mainClause = clause;
  let exceptionText = '';
  if (exceptionRaw) {
    exceptionText = exceptionRaw
      .replace(/^(?:除了|除|除非)/u, '')
      .replace(/(?:之外|以外|除外).*$/u, '')
      .replace(/^(?:但是?|但|不过)?/u, '')
      .replace(/[，。；;]/g, '')
      .trim();
    mainClause = clause.replace(exceptionRaw, '').replace(/[，,；;]\s*$/u, '').trim() || clause;
  }

  const isNeg = req.direction === 'must_not' || req.negated || NEG_MARKERS.test(clause);
  const values = req.values.length > 0 ? req.values : req.value ? [req.value] : [];

  // F3：并列尾句（如“必须保留表头，并参与活动”中的“参与活动”）同样必须保留；B3-fix-3 增加同义改述与尾句极性核对。
  const linkedTail = impliedLinkedTail(req);
  if (linkedTail) {
    const tailCheck = checkLinkedTail(linkedTail, finalNorm, finalCompact, compactInfo);
    if (tailCheck.verdict !== 'ok') {
      return {
        ...base,
        id: `req-${req.id}`,
        actual: tailCheck.actual,
        verdict: tailCheck.verdict,
        evidence: tailCheck.evidence,
      };
    }
  }

  // 5) 原文/语义覆盖：先做严格与原句核对
  if (pieceCovered(clause, finalNorm, finalCompact)) {
    if (exceptionText && !finalCompact.includes(compactDeliveryText(exceptionText))) {
      return {
        ...base,
        id: `req-${req.id}`,
        actual: `主约束保留，但未出现例外：${exceptionText}`,
        verdict: 'conflict',
        evidence: `例外作用域丢失：${exceptionRaw}`,
      };
    }
    if (finalHedgeNearClause(clause, finalNorm, finalCompact)) {
      return {
        ...base,
        id: `req-${req.id}`,
        actual: finalForEvidence(clause, finalNorm),
        verdict: 'ambiguous',
        evidence: '正文对硬约束使用了模糊/对冲表达',
      };
    }
    return {
      ...base,
      id: `req-${req.id}`,
      actual: clause,
      verdict: 'satisfied',
      evidence: '原句/等价句逐项保留',
    };
  }

  // 6) 表格列或派生项：按列名与列序/待定语义核对
  if (object && req.values.length === 0 && /(?:待定|口径|列)/.test(clause)) {
    const colMatch = clause.match(/^(?:[\u4e00-\u9fffA-Za-z]+)[：:]/);
    const colName = colMatch ? colMatch[0].replace(/[：:]/g, '').trim() : object;
    if (colName && finalCompact.includes(colName)) {
      const idx = finalCompact.indexOf(colName);
      const near = finalCompact.slice(idx, idx + 60);
      if (/待定|待补充|暂不/.test(near)) {
        return {
          ...base,
          id: `req-${req.id}`,
          actual: near.slice(0, 48),
          verdict: 'satisfied',
          evidence: '列名与待定标识保留',
        };
      }
      if (/待定|口径/.test(clause)) {
        return {
          ...base,
          id: `req-${req.id}`,
          actual: near.slice(0, 48),
          verdict: 'missing',
          evidence: '缺少待定标识',
        };
      }
    }
  }

  // 7) 数值/单位核对与数值变更/方向反转
  if (values.length > 0) {
    let missingValue = false;
    for (const value of values) {
      const expectedValue = value.trim();
      if (expectedValue.length === 0) continue;
      const occurrences = numericOccurrences(finalNorm, expectedValue);
      if (occurrences.length > 0) {
        const idx = occurrences[0];
        const context = contextAround(finalNorm, idx, 30);
        if (HEDGE_RE.test(context)) {
          return {
            ...base,
            id: `req-${req.id}`,
            actual: context.trim(),
            verdict: 'ambiguous',
            evidence: `数值 ${expectedValue} 附近出现模糊限定`,
          };
        }
        const upper = /(?:不超过|最多|至多|不高于|不得超过|上限|以内|以下|≤|<=)/.test(clause);
        const lower = /(?:至少|不少于|不低于|下限|以上|≥|>=)/.test(clause);
        const contextWithoutExpected = context.replace(new RegExp(escapeRe(expectedValue), 'g'), ' ');
        if (upper && /(?:至少|不少于|不低于|下限|≥|>=)/.test(contextWithoutExpected)) {
          return {
            ...base,
            id: `req-${req.id}`,
            actual: context.trim(),
            verdict: 'conflict',
            evidence: `比较方向反转：原要求为上限，正文写成下限（${expectedValue}）`,
          };
        }
        if (lower && /(?:不超过|最多|至多|不高于|不得超过|上限|≤|<=)/.test(contextWithoutExpected)) {
          return {
            ...base,
            id: `req-${req.id}`,
            actual: context.trim(),
            verdict: 'conflict',
            evidence: `比较方向反转：原要求为下限，正文写成上限（${expectedValue}）`,
          };
        }
        continue;
      }
      // 未找到期望值：检查同单位/数值候选
      const candidates = unitCandidates(finalNorm, req.unit || '', object);
      const other = candidates.find((item) => item.value !== expectedValue);
      if (other) {
        return {
          ...base,
          id: `req-${req.id}`,
          actual: other.snippet,
          verdict: 'conflict',
          evidence: `数值变更：期望 ${expectedValue}${req.unit || ''}，实际 ${other.value}${req.unit || ''}`,
        };
      }
      missingValue = true;
    }
    if (missingValue) {
      return {
        ...base,
        id: `req-${req.id}`,
        actual: '未找到期望数值',
        verdict: 'missing',
        evidence: `缺少数值约束：${values.join('、')}${req.unit || ''}`,
      };
    }
    return {
      ...base,
      id: `req-${req.id}`,
      actual: values.join('、'),
      verdict: 'satisfied',
      evidence: '数值与单位保留',
    };
  }

  // 8) 表格列约束：按枚举列顺序核对
  if (req.source === 'original' && clause.includes('、') && /列/.test(clause)) {
    const items = enumItemsOf(clause);
    if (items.length >= 2) {
      const compactItems = items.map((item) => compactDeliveryText(item));
      if (inOrder(finalCompact, compactItems)) {
        return {
          ...base,
          id: `req-${req.id}`,
          actual: items.join('、'),
          verdict: 'satisfied',
          evidence: '列名与列顺序保留',
        };
      }
      return {
        ...base,
        id: `req-${req.id}`,
        actual: items.filter((item) => finalCompact.includes(compactDeliveryText(item))).join('、') || '（无）',
        verdict: 'conflict',
        evidence: '列名缺失或列顺序改变',
      };
    }
  }

  // 9) 否定方向核对：必须保留否定且作用到正确对象（支持改述、倒装与单字“不”）
  if (isNeg) {
    const rawAnchors = splitDeliverySegments(clause)
      .map((segment) => segment.replace(/^(?:也|并且|且|但)?(?:不得|不能|不要|禁止|不可|不应|不准|严禁|切勿|避免|无需|无须|请勿)/u, '').trim())
      .filter((segment) => compactDeliveryText(segment).length >= 2);
    const anchor = negativeAnchorOf(clause) || (rawAnchors[0] ?? '');
    const compactAnchor = compactDeliveryText(anchor);
    if (compactAnchor.length === 0) {
      return { ...base, id: `req-${req.id}`, actual: '（空）', verdict: 'missing', evidence: '否定约束对象为空' };
    }
    const anchors = uniq([compactAnchor, ...rawAnchors.map((item) => compactDeliveryText(item)).filter((item) => item.length >= 2 && !/^(?:请|务必)/.test(item))]);
    const stripAction = (value: string): string =>
      value.replace(
        /^(?:暂停|停止|附|添加|增加|删除|修改|更改|覆盖|包含|承诺|提供|输出|写入|保留|使用|打开|关闭|发送|发布|上传|下载|调用|创建|新建|取消|调整|变动|提高|降低|减少)/u,
        '',
      );
    const objectCandidates = uniq(
      [
        compactDeliveryText(object),
        compactDeliveryText(stripAction(anchor)),
        ...rawAnchors.map((item) => compactDeliveryText(stripAction(item))),
      ].filter((item) => item.length >= 2),
    );
    let foundAnchor = '';
    let foundIndex = -1;
    for (const candidate of anchors) {
      const hit = finalCompact.indexOf(candidate);
      if (hit >= 0) {
        foundAnchor = candidate;
        foundIndex = hit;
        break;
      }
    }
    if (foundIndex >= 0) {
      const context = negationContextAt(finalNorm, compactInfo, foundIndex, foundAnchor.length);
      const near = context.near || `${context.before}${foundAnchor}${context.after}`;
      const negated = isNegatedNear(context.before, context.after);
      if (negated) {
        if (HEDGE_RE.test(near)) {
          return { ...base, id: `req-${req.id}`, actual: near, verdict: 'ambiguous', evidence: '否定约束附近出现模糊限定' };
        }
        return { ...base, id: `req-${req.id}`, actual: near, verdict: 'satisfied', evidence: `否定方向保留：${anchor}` };
      }
      return {
        ...base,
        id: `req-${req.id}`,
        actual: near,
        verdict: 'conflict',
        evidence: `否定方向反转：${anchor} 未被否定限定`,
      };
    }
    // 倒装/改述（如“示例不要附”“清仓款不得暂停”）：对象仍在且同分句附近有否定词
    for (const objectCandidate of objectCandidates) {
      const hit = finalCompact.indexOf(objectCandidate);
      if (hit < 0) continue;
      const context = negationContextAt(finalNorm, compactInfo, hit, objectCandidate.length);
      const near = context.near || `${context.before}${objectCandidate}${context.after}`;
      if (isNegatedNear(context.before, context.after)) {
        if (HEDGE_RE.test(near)) {
          return { ...base, id: `req-${req.id}`, actual: near, verdict: 'ambiguous', evidence: '否定约束附近出现模糊限定' };
        }
        return { ...base, id: `req-${req.id}`, actual: near, verdict: 'satisfied', evidence: `否定方向保留（改述或倒装）：${objectCandidate}` };
      }
      return {
        ...base,
        id: `req-${req.id}`,
        actual: near,
        verdict: 'conflict',
        evidence: `否定方向反转：${objectCandidate} 未被否定限定`,
      };
    }
    // 锚点未出现：通用“不添加原文没有的内容”可覆盖“不得自行添加/承诺某类内容”
    if (/(?:添加|编造|补充|承诺|自行|默认)/.test(clause) && genericNoAddPresent(finalCompact)) {
      return { ...base, id: `req-${req.id}`, actual: '通用不新增约束', verdict: 'satisfied', evidence: '语义等价：不新增原文没有的内容' };
    }
    return {
      ...base,
      id: `req-${req.id}`,
      actual: '未找到否定约束对象',
      verdict: 'missing',
      evidence: `缺少否定约束：${clause}`,
    };
  }

  // 10) 主约束句未逐字命中：对象仍在时区分“改述保留”与“真正缺失约束”
  const objectCompact = compactDeliveryText(object);
  const objectIndex = objectCompact.length >= 2 ? finalCompact.indexOf(objectCompact) : -1;
  if (objectIndex >= 0) {
    const objectContext = negationContextAt(finalNorm, compactInfo, objectIndex, objectCompact.length);
    const beforeObject = objectContext.before;
    if (isNegatedNear(beforeObject, '')) {
      return {
        ...base,
        id: `req-${req.id}`,
        actual: `${beforeObject}${objectCompact}`,
        verdict: 'conflict',
        evidence: `正向要求被否定反转：${object}`,
      };
    }
    const compactClause = compactDeliveryText(clause);
    const modalOnly = ['必须', '务必', '请', '需要', '需', '要', '应', '应该'].some(
      (modal) => compactClause === `${modal}${objectCompact}`,
    );
    if (modalOnly) {
      return {
        ...base,
        id: `req-${req.id}`,
        actual: `${objectCompact}`,
        verdict: 'satisfied',
        evidence: `改述等价：要求动作与对象保留（省略强制性词 ${clause.replace(object, '').trim() || '必须'}）`,
      };
    }
    return {
      ...base,
      id: `req-${req.id}`,
      actual: `对象「${object}」保留，要求句已改述`,
      verdict: 'ambiguous',
      evidence: `对象保留但要求句未逐字命中，转人工复核：${clause}`,
    };
  }
  if (mainClause !== clause) {
    const mainCompact = compactDeliveryText(mainClause);
    if (mainCompact.length >= 2 && finalCompact.includes(mainCompact) && exceptionText && !finalCompact.includes(compactDeliveryText(exceptionText))) {
      return {
        ...base,
        id: `req-${req.id}`,
        actual: `主约束保留，但例外「${exceptionText}」丢失`,
        verdict: 'conflict',
        evidence: `例外作用域丢失：${exceptionRaw}`,
      };
    }
  }
  return {
    ...base,
    id: `req-${req.id}`,
    actual: '未找到对应要求',
    verdict: 'missing',
    evidence: `缺少约束：${clause}`,
  };
}

function finalForEvidence(clause: string, finalNorm: string): string {
  const compactClause = compactDeliveryText(clause);
  const compactFinal = compactDeliveryText(finalNorm);
  if (compactClause.length > 0 && compactFinal.includes(compactClause)) return clause;
  return '（正文未逐字包含原句）';
}

function finalHedgeNearClause(clause: string, finalNorm: string, finalCompact: string): boolean {
  const compactClause = compactDeliveryText(clause);
  if (compactClause.length === 0) return false;
  const idx = finalCompact.indexOf(compactClause);
  if (idx < 0) return false;
  const compactNorm = compactDeliveryText(finalNorm);
  const near = compactNorm.slice(Math.max(0, idx - 10), idx + compactClause.length + 10);
  return HEDGE_RE.test(near) && !STRONG_NEG.test(compactClause);
}

function evaluateLengthLimit(
  id: string,
  label: string,
  raw: string,
  value: number,
  unitLabel: string,
  finalNorm: string,
  finalCompact: string,
): DeliveryCheckItem {
  const base = {
    requirementId: id,
    object: label,
    expected: raw || `${value} ${unitLabel}`,
    direction: 'must' as const,
    source: 'original' as const,
  };
  const rawCompact = compactDeliveryText(raw);
  if (rawCompact.length > 0 && finalCompact.includes(rawCompact)) {
    return { ...base, id, actual: raw, verdict: 'satisfied', evidence: '用户篇幅上限片段保留' };
  }
  const valueStr = String(value);
  const occurrences = numericOccurrences(finalNorm, valueStr);
  const unitCore = unitLabel.replace(/^个/, '');
  const nearUnit = occurrences.some((idx) => {
    const context = contextAround(finalNorm, idx, 14);
    return context.includes(unitCore) || unitCore.split(/[|/]/).some((part) => part && context.includes(part.trim()));
  });
  if (nearUnit) {
    return { ...base, id, actual: `${value} ${unitLabel}`, verdict: 'satisfied', evidence: `数值与单位保留：${value}${unitLabel}` };
  }
  const candidates = unitCandidates(finalNorm, unitLabel, label);
  if (candidates.length > 0) {
    return {
      ...base,
      id,
      actual: candidates[0].snippet,
      verdict: 'conflict',
      evidence: `篇幅上限被改动：期望 ${value}${unitLabel}，实际 ${candidates[0].value}${unitLabel}`,
    };
  }
  return {
    ...base,
    id,
    actual: '未找到用户上限',
    verdict: 'missing',
    evidence: `缺少用户篇幅上限：${raw || `${value}${unitLabel}`}`,
  };
}

function evaluateSpreadsheetCheck(decision: TaskDecision, finalNorm: string, finalCompact: string): DeliveryCheckItem[] {
  const sp = decision.spreadsheet;
  if (!sp) return [];
  const items: DeliveryCheckItem[] = [];
  const columns = sp.columns.length > 0 ? sp.columns : sp.structureColumns;
  if (columns.length > 0) {
    const compactCols = columns.map((column) => compactDeliveryText(column));
    const ordered = inOrder(finalCompact, compactCols);
    const allPresent = compactCols.every((column) => finalCompact.includes(column));
    items.push({
      id: 'sheet-columns',
      requirementId: 'spreadsheet.columns',
      object: '列名与列顺序',
      expected: `${columns.join('、')}（共${columns.length}列${sp.preserveOrder ? '，顺序不变' : ''}）`,
      actual: columns.filter((column, idx) => finalCompact.includes(compactCols[idx])).join('、') || '（未找到列名）',
      verdict: ordered ? 'satisfied' : allPresent ? 'conflict' : 'missing',
      evidence: ordered ? '列名齐全且顺序一致' : allPresent ? '列顺序发生改变' : '缺少指定列名',
      direction: 'must',
      source: 'original',
    });
  }
  for (const pending of sp.pendingColumns) {
    const colCompact = compactDeliveryText(pending.column);
    const idx = finalCompact.indexOf(colCompact);
    const near = idx >= 0 ? finalCompact.slice(idx, idx + 70) : '';
    const ok = idx >= 0 && /待定|待补充|暂不/.test(near);
    items.push({
      id: `sheet-pending-${pending.column}`,
      requirementId: 'spreadsheet.pending',
      object: pending.column,
      expected: `${pending.column} 标“待定”`,
      actual: idx < 0 ? '未找到该列' : near.slice(0, 40),
      verdict: ok ? 'satisfied' : 'missing',
      evidence: ok ? '待定标识与列名同时保留' : '缺少待定标识或列名',
      direction: 'must',
      source: 'original',
    });
  }
  const constraintChecks: Array<{ id: string; re: RegExp; label: string; neg?: RegExp; forbidden?: RegExp }> = [
    { id: 'sheet-no-extra-columns', re: /(?:不额外增列|不新增编号|不增加编号|不添加编号|不额外|列数、列名与顺序均按给定)/, label: '不额外增列', forbidden: /(?:编号列|序号列|新增编号|添加编号|增加编号)/ },
    { id: 'sheet-keep-header', re: /表头/, label: '保留表头' },
    { id: 'sheet-protect-original', re: /禁止覆盖原文件|不得覆盖原文件|不能覆盖原文件|不要覆盖原文件|避免覆盖原文件/, label: '禁止覆盖原文件', neg: /直接覆盖原文件|默认原地|原地写入/ },
    { id: 'sheet-leading-zero', re: /前导零|前导\s*0/, label: '保留前导零' },
    { id: 'sheet-new-file', re: /新文件/, label: '生成新文件' },
    { id: 'sheet-stack', re: /python/, label: sp.stack ?? 'Python' },
  ];
  const constraintIds = new Set(sp.constraints.map((item) => item.id));
  for (const check of constraintChecks) {
    const needed =
      check.id === 'sheet-no-extra-columns'
        ? sp.constraints.some((item) => item.id === 'no-extra-columns')
        : check.id === 'sheet-keep-header'
          ? constraintIds.has('keep-header')
          : check.id === 'sheet-protect-original'
            ? constraintIds.has('protect-original')
            : check.id === 'sheet-leading-zero'
              ? constraintIds.has('leading-zero')
              : check.id === 'sheet-new-file'
                ? constraintIds.has('new-file')
                : constraintIds.has('stack');
    if (!needed) continue;
    const hit = check.re.test(finalCompact) || check.re.test(finalNorm);
    if (check.id === 'sheet-no-extra-columns') {
      const forbiddenHit = (check.forbidden ?? /(?:编号列|序号列|新增编号|添加编号|增加编号)/).test(finalNorm);
      items.push({
        id: check.id,
        requirementId: 'spreadsheet.constraints',
        object: check.label,
        expected: '按给定列输出，不额外增列',
        actual: forbiddenHit ? '正文出现新增编号列' : hit ? '保留列约束' : '未写明',
        verdict: forbiddenHit ? 'conflict' : hit ? 'satisfied' : 'missing',
        evidence: forbiddenHit ? '违反不额外增列约束' : hit ? '列约束保留' : '缺少列约束说明',
        direction: 'must_not',
        source: 'original',
      });
      continue;
    }
    if (check.neg && check.neg.test(finalNorm)) {
      items.push({
        id: check.id,
        requirementId: 'spreadsheet.constraints',
        object: check.label,
        expected: check.label,
        actual: finalNorm.match(check.neg)?.[0] ?? '出现反向表达',
        verdict: 'conflict',
        evidence: '否定方向反转',
        direction: 'must_not',
        source: 'original',
      });
      continue;
    }
    items.push({
      id: check.id,
      requirementId: 'spreadsheet.constraints',
      object: check.label,
      expected: check.label,
      actual: hit ? check.label : '未找到',
      verdict: hit ? 'satisfied' : 'missing',
      evidence: hit ? '约束保留' : `缺少约束：${check.label}`,
      direction: check.id === 'sheet-protect-original' ? 'must_not' : 'must',
      source: 'original',
    });
  }
  return items;
}

function evaluateExceptionScopes(sourceText: string, finalNorm: string, finalCompact: string): DeliveryCheckItem[] {
  const items: DeliveryCheckItem[] = [];
  const sentences = sourceText.split(/[。！？!?\n]+/u).map((part) => part.trim()).filter(Boolean);
  const seen = new Set<string>();
  for (const sentence of sentences) {
    const found: string[] = [];
    for (const match of sentence.matchAll(/(?:除了|除)([^，。；;、\n]{1,40}?)(?:之外|以外|外|$|，|。|；|;)/gu)) {
      if (match[1]) found.push(match[1].trim());
    }
    for (const match of sentence.matchAll(/([^，。；;、\n]{1,40}?)(?:除外|不包含在内|不在范围内)/gu)) {
      if (match[1]) found.push(match[1].trim());
    }
    for (const match of sentence.matchAll(/除非([^，。；;\n]{1,40})/gu)) {
      if (match[1]) found.push(match[1].trim());
    }
    for (const exception of found) {
      const key = compactDeliveryText(exception);
      if (key.length < 2 || seen.has(key)) continue;
      seen.add(key);
      const tokens = exception
        .split(/[、,，或\s]+/u)
        .flatMap((part) => splitEnumerationItems(part))
        .map((token) => compactDeliveryText(token))
        .filter((token) => token.length >= 2);
      const probeTokens = tokens.length > 0 ? tokens : [key];
      const present = probeTokens.every((token) => finalCompact.includes(token));
      const hasMarker = /除了|除.{1,30}(?:之外|以外|外)|除外|除非|不包含|不含|不在范围内|不适用|另计|不包邮/u.test(finalNorm);
      if (!present) {
        items.push({
          id: `exception-${items.length + 1}`,
          requirementId: `exception.${items.length + 1}`,
          object: `例外：${exception}`,
          expected: `保留例外作用域：${exception}`,
          actual: '未在最终正文中出现',
          verdict: 'missing',
          evidence: '原要求中的例外作用域被丢失',
          direction: 'must_not',
          source: 'original',
        });
      } else if (!hasMarker) {
        items.push({
          id: `exception-${items.length + 1}`,
          requirementId: `exception.${items.length + 1}`,
          object: `例外：${exception}`,
          expected: `保留例外作用域：${exception}`,
          actual: '例外对象出现但未见例外限定',
          verdict: 'conflict',
          evidence: '例外对象出现但方向/作用域被反转',
          direction: 'must_not',
          source: 'original',
        });
      } else {
        items.push({
          id: `exception-${items.length + 1}`,
          requirementId: `exception.${items.length + 1}`,
          object: `例外：${exception}`,
          expected: `保留例外作用域：${exception}`,
          actual: exception,
          verdict: 'satisfied',
          evidence: '例外作用域与方向保留',
          direction: 'must_not',
          source: 'original',
        });
      }
    }
  }
  return items;
}

/**
 * B10：交付前逐条核对最终正文是否保留 B06 HardRequirement、B07 用户篇幅上限与 B08 已知字段。
 * 支持 (sourceText, finalText, options) 或 ({ sourceText, finalText, ... }) 两种调用方式。
 */
export function checkDeliveryConstraints(
  inputOrSource: string | DeliveryCheckInput,
  finalTextArg?: string,
  optionsArg: DeliveryCheckOptions = {},
): DeliveryCheckResult {
  let sourceText = '';
  let finalText = '';
  let options: DeliveryCheckOptions = optionsArg;
  if (typeof inputOrSource === 'string') {
    sourceText = inputOrSource;
    finalText = String(finalTextArg ?? '');
  } else {
    const input = inputOrSource ?? {};
    sourceText = String(input.sourceText ?? input.source ?? input.original ?? input.rawText ?? '');
    finalText = String(input.finalText ?? input.final ?? input.text ?? input.body ?? (typeof finalTextArg === 'string' ? finalTextArg : ''));
    options = { requirements: input.requirements, lengthLimits: input.lengthLimits, decision: input.decision };
  }

  const finalNorm = normDeliveryText(finalText);
  const finalCompact = compactDeliveryText(finalText);
  const decision =
    options.decision ?? (sourceText.trim().length > 0 ? decideTask(sourceText) : undefined);

  let requirements = options.requirements;
  let lengthLimits = options.lengthLimits;
  if ((!requirements || !lengthLimits) && sourceText.trim().length > 0) {
    const extracted = extractRequirementContext(sourceText);
    if (!requirements) requirements = extracted.requirements;
    if (!lengthLimits) lengthLimits = extracted.lengthLimits;
  }

  const items: DeliveryCheckItem[] = [];
  for (const req of requirements ?? []) {
    items.push(evaluateHardRequirement(req, finalNorm, finalCompact));
  }

  const deliverableLimit = lengthLimits?.deliverable;
  if (deliverableLimit) {
    items.push(
      evaluateLengthLimit(
        'length-deliverable',
        deliverableLimit.target === 'email_body' ? '邮件正文篇幅上限' : '交付物篇幅上限',
        deliverableLimit.raw,
        deliverableLimit.value,
        deliverableLimit.unitLabel,
        finalNorm,
        finalCompact,
      ),
    );
  }
  const promptLimit = lengthLimits?.prompt;
  if (promptLimit && graphemeLength(finalText) > promptLimit.value) {
    items.push({
      id: 'length-prompt',
      requirementId: 'length.prompt',
      object: '提示词篇幅上限',
      expected: `不超过 ${promptLimit.value} ${promptLimit.unitLabel}`,
      actual: `${graphemeLength(finalText)} ${promptLimit.unitLabel}`,
      verdict: 'conflict',
      evidence: '最终正文超过提示词篇幅上限',
      direction: 'must',
      source: 'original',
    });
  }

  if (decision) {
    items.push(...evaluateSpreadsheetCheck(decision, finalNorm, finalCompact));
    const known = decision.known ?? {};
    const knownEntries: Array<[string, string | undefined]> = [
      ['site', known.site],
      ['period', known.period],
      ['recipient', known.recipient],
      ['language', known.language],
      ['stack', known.stack],
      ['groupBy', known.groupBy],
      ['channel', known.channel],
    ];
    for (const [key, value] of knownEntries) {
      if (!value || value.trim().length === 0) continue;
      const compactValue = compactDeliveryText(value);
      const found =
        key === 'language'
          ? languageKnownSatisfied(value, finalNorm, finalCompact)
          : compactValue.length > 0 && finalCompact.includes(compactValue);
      items.push({
        id: `known-${key}`,
        requirementId: `known.${key}`,
        object: `已知字段 ${key}`,
        expected: value,
        actual: found ? value : '未在最终正文中出现',
        verdict: found ? 'satisfied' : 'missing',
        evidence: found ? '已知字段保留' : `已给字段 ${key}=${value} 被丢失`,
        direction: 'must',
        source: 'original',
      });
    }
  }

  // B10：例外条款可能没有被 B06 拆成独立 HardRequirement（如“所有订单包邮，除了大件商品”），
  // 这里单独扫描例外作用域，丢失或反转例外方向都必须阻断交付。
  if (sourceText.trim().length > 0) {
    items.push(...evaluateExceptionScopes(sourceText, finalNorm, finalCompact));
  }

  const blocked = items.some((item) => item.verdict === 'missing' || item.verdict === 'conflict');
  const manualReview = !blocked && items.some((item) => item.verdict === 'ambiguous');
  return {
    status: blocked ? 'blocked' : manualReview ? 'manual' : 'pass',
    items,
    blocked,
    manualReview,
  };
}
