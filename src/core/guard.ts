import type { GuardFailure, GuardReport, Language, Tier } from '../types.js';
import { countFences, factTokens, fencesBalanced, intentAnchors, uniq } from './text.js';
import type { HardRequirement, LengthLimits } from './preprocess.js';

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
