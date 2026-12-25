import {
  buildSearchView,
  detectLanguage,
  estimateTokens,
  fencesBalanced,
  graphemeLength,
  normalizeNewlines,
  trimOuter,
  type TextSearchView,
} from './text.js';
import type { Language } from '../types.js';

export interface SensitiveHit {
  kind: 'api_key' | 'private_key' | 'credential' | 'private_network' | 'internal_host';
  /** 只记录类型与位置，不记录命中内容本身 */
  index: number;
}

export type RequirementDirection = 'must' | 'must_not';
export type RequirementSource = 'original' | 'constraint' | 'template';

/** B06：结构化硬性要求。原句与例外作用域逐字保留，供 B07 与后续 B10 共用。 */
export interface HardRequirement {
  id: string;
  /** 原句（保留原标点/否定/例外） */
  originalSentence: string;
  /** 兼容别名，等同 originalSentence */
  sentence: string;
  /** 触发要求的原小句 */
  clause: string;
  object: string;
  action: string;
  scope: string;
  direction: RequirementDirection;
  values: string[];
  value: string | null;
  unit: string;
  source: RequirementSource;
  exception: string | null;
  negated: boolean;
}

export type LengthUnit = 'english_word' | 'character' | 'hanzi' | 'page';
export type LengthScope = 'deliverable' | 'prompt' | 'summary';
export type LengthTarget = 'email_body' | 'deliverable' | 'prompt' | 'summary';
export type LengthSource = 'user' | 'template' | 'config' | 'ui';

/** B07：单条篇幅上限（带单位与作用域，不把英文单词/字符/中文字混算）。 */
export interface LengthLimit {
  value: number;
  unit: LengthUnit;
  unitLabel: string;
  /** 用户输入中的原始片段（全角也保留） */
  raw: string;
  /** 折半角后的规范片段，便于审计 */
  normalized: string;
  scope: LengthScope;
  target: LengthTarget;
  source: LengthSource;
}

export interface LengthLimits {
  /** 交付物上限（用户明确给出时优先，否则 null） */
  deliverable: LengthLimit | null;
  /** 提示词本体的输出上限（默认 12000 字符，可被用户显式上限覆盖） */
  prompt: LengthLimit;
  /** 界面摘要上限（默认 60 字符，独立于正文） */
  summary: LengthLimit;
  /** deliverable 的别名：有用户明确上限时与 deliverable 同对象 */
  explicit: LengthLimit | null;
  /** 用户是否给出了任何明确篇幅上限；true 时模板/默认规则不得再注入冲突默认 */
  hasUserLength: boolean;
}

export interface RequirementContext {
  requirements: HardRequirement[];
  lengthLimits: LengthLimits;
}

export const DEFAULT_PROMPT_MAX_CHARS = 12000;
export const DEFAULT_SUMMARY_MAX_CHARS = 60;

const UNIT_LABELS: Record<LengthUnit, string> = {
  english_word: '英文单词',
  character: '字符',
  hanzi: '中文字',
  page: '页',
};

export interface PreprocessResult {
  /** 兼容旧接口：规范换行并去掉外层空白后的工作文本（不改 rawText） */
  text: string;
  /** 完整原文，逐字保留（含 CRLF、编号、全角、emoji/组合字符） */
  rawText: string;
  /** 与原文分离的规范搜索视图及原偏移映射 */
  searchView: TextSearchView;
  /** 结构化硬性要求（B06 统一输入） */
  requirements: HardRequirement[];
  /** 分开记录的交付物/提示词/界面摘要上限（B07） */
  lengthLimits: LengthLimits;
  isEmpty: boolean;
  tooLong: boolean;
  longMode: boolean;
  sensitiveHits: SensitiveHit[];
  alreadyStructured: boolean;
  hasCodeFence: boolean;
  fencesBalanced: boolean;
  lineCount: number;
  charCount: number;
  tokens: number;
  language: Language;
  /** 原文是否含明确约束词，守卫时用于比对 */
  explicitConstraints: string[];
}

const SENSITIVE_PATTERNS: Array<{ kind: SensitiveHit['kind']; re: RegExp }> = [
  { kind: 'private_key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { kind: 'api_key', re: /\b(?:AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/ },
  { kind: 'credential', re: /\b(?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*\S{6,}/i },
  { kind: 'private_network', re: /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/ },
  { kind: 'internal_host', re: /\b[a-z0-9-]+\.(?:internal|corp|intra|local)\b/i },
];

const CONSTRAINT_WORDS = ['必须', '不要', '不能', '不得', '至少', '最多', '不超过', '只能', '务必', '禁止'];

/** C03 单一敏感检测实现：preprocess 与 input-guard 共用，避免两套规则漂移。 */
export function findSensitiveHits(raw: string): SensitiveHit[] {
  const text = trimOuter(normalizeNewlines(String(raw ?? '')));
  const hits: SensitiveHit[] = [];
  for (const { kind, re } of SENSITIVE_PATTERNS) {
    const global = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
    for (const m of text.matchAll(global)) {
      hits.push({ kind, index: m.index ?? 0 });
    }
  }
  return hits;
}

function toHalfwidth(text: string): string {
  return text
    .replace(/[\uff01-\uff5e]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, ' ');
}

function normalizeDigits(text: string): string {
  return text.replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
}

function scopeOfText(source: string, index: number, length: number): LengthScope {
  const before = source.slice(Math.max(0, index - 18), index);
  const around = source.slice(Math.max(0, index - 18), Math.min(source.length, index + length + 18));
  if (/(摘要|summary)/i.test(before)) return 'summary';
  if (/(提示词|prompt)/i.test(before) && !/(正文|邮件|全文|交付)/.test(around)) return 'prompt';
  return 'deliverable';
}

interface ParsedLengthCandidate {
  value: number;
  unit: LengthUnit;
  raw: string;
  normalized: string;
  index: number;
  scope: LengthScope;
  priority: number;
}

function detectTarget(source: string, index: number, length: number, scope: LengthScope): LengthTarget {
  if (scope === 'prompt') return 'prompt';
  if (scope === 'summary') return 'summary';
  const context = source.slice(Math.max(0, index - 24), Math.min(source.length, index + length + 24));
  if (/邮件正文|邮件内容/.test(context)) return 'email_body';
  if (/(全文|正文)/.test(context) && /(邮件|email|买家)/i.test(source.slice(Math.max(0, index - 36), Math.min(source.length, index + length + 36)))) {
    return 'email_body';
  }
  return 'deliverable';
}

function collectLengthCandidates(source: string): ParsedLengthCandidate[] {
  const normalized = normalizeDigits(source);
  const out: ParsedLengthCandidate[] = [];
  const add = (match: RegExpMatchArray, unit: LengthUnit, priority: number) => {
    const index = match.index ?? 0;
    const value = Number(match[1]);
    if (!Number.isFinite(value) || value <= 0) return;
    const scope = scopeOfText(normalized, index, match[0].length);
    out.push({
      value,
      unit,
      raw: source.slice(index, index + match[0].length),
      normalized: match[0],
      index,
      scope,
      priority,
    });
  };

  const wordRe = /(?:不超过|不得超过|最多|至多|上限(?:为|是)?|控制在|限制(?:为|在)?)?\s*(\d{1,5})\s*(?:个)?\s*(?:英文单词|英文词|English\s+words?|words?)/gi;
  for (const m of normalized.matchAll(wordRe)) add(m, 'english_word', 4);
  const charRe = /(\d{2,5})\s*(?:个)?\s*(?:字符|characters?|chars?)(?![A-Za-z])/gi;
  for (const m of normalized.matchAll(charRe)) add(m, 'character', 3);
  const hanziRe = /(\d{2,5})\s*(?:个)?\s*(?:中文)?字(?!符|词)/g;
  for (const m of normalized.matchAll(hanziRe)) add(m, 'hanzi', 2);
  const hanziAltRe = /字数(?:不超过|最多|不得超过|控制在|上限(?:为|是)?)\s*(\d{2,5})/g;
  for (const m of normalized.matchAll(hanziAltRe)) {
    const start = m.index ?? 0;
    const value = Number(m[1]);
    if (!Number.isFinite(value) || value <= 0) continue;
    const scope = scopeOfText(normalized, start, m[0].length);
    out.push({
      value,
      unit: 'hanzi',
      raw: source.slice(start, start + m[0].length),
      normalized: m[0],
      index: start,
      scope,
      priority: 2,
    });
  }
  const pageRe = /(\d+(?:\.\d+)?|一|二|两|半)\s*页(?:以内|内)?/g;
  const pageMap: Record<string, number> = { 一: 1, 二: 2, 两: 2, 半: 0.5 };
  for (const m of normalized.matchAll(pageRe)) {
    const token = m[1] ?? '';
    const value = pageMap[token] ?? Number(token);
    if (!Number.isFinite(value) || value <= 0) continue;
    const start = m.index ?? 0;
    const scope = scopeOfText(normalized, start, m[0].length);
    out.push({
      value,
      unit: 'page',
      raw: source.slice(start, start + m[0].length),
      normalized: m[0],
      index: start,
      scope,
      priority: 1,
    });
  }
  return out.sort((a, b) => b.priority - a.priority || a.index - b.index);
}

function makeDefaultLimit(value: number, scope: 'prompt' | 'summary', unit: LengthUnit, source: LengthSource): LengthLimit {
  return {
    value,
    unit,
    unitLabel: UNIT_LABELS[unit],
    raw: '',
    normalized: '',
    scope,
    target: scope,
    source,
  };
}

/** B07：解析交付物/提示词/界面摘要三种上限；全角数字与常用单位统一归一。 */
export function parseLengthLimits(rawText: string, options?: { promptMaxChars?: number; summaryMaxChars?: number }): LengthLimits {
  const source = String(rawText ?? '');
  const candidates = collectLengthCandidates(source);
  let deliverable: LengthLimit | null = null;
  let promptOverride: LengthLimit | null = null;
  let summaryOverride: LengthLimit | null = null;
  for (const candidate of candidates) {
    const limit: LengthLimit = {
      value: candidate.value,
      unit: candidate.unit,
      unitLabel: UNIT_LABELS[candidate.unit],
      raw: candidate.raw,
      normalized: candidate.normalized,
      scope: candidate.scope,
      target: candidate.scope === 'deliverable'
        ? detectTarget(source, candidate.index, candidate.raw.length, candidate.scope)
        : candidate.scope,
      source: 'user',
    };
    if (candidate.scope === 'prompt') {
      if (!promptOverride) promptOverride = limit;
    } else if (candidate.scope === 'summary') {
      if (!summaryOverride) summaryOverride = limit;
    } else if (!deliverable) {
      deliverable = limit;
    }
  }
  const promptDefault = makeDefaultLimit(options?.promptMaxChars ?? DEFAULT_PROMPT_MAX_CHARS, 'prompt', 'character', 'config');
  const summaryDefault = makeDefaultLimit(options?.summaryMaxChars ?? DEFAULT_SUMMARY_MAX_CHARS, 'summary', 'character', 'ui');
  const prompt = promptOverride ?? promptDefault;
  const summary = summaryOverride ?? summaryDefault;
  return {
    deliverable,
    prompt,
    summary,
    explicit: deliverable,
    hasUserLength: Boolean(deliverable || promptOverride || summaryOverride),
  };
}

export function formatLengthLimit(limit: LengthLimit, language: Language = 'zh'): string {
  if (language === 'en') {
    if (limit.unit === 'english_word') {
      return `${limit.target === 'email_body' ? 'the email body must not exceed' : 'no more than'} ${limit.value} English ${limit.value === 1 ? 'word' : 'words'}`;
    }
    if (limit.unit === 'character') return `no more than ${limit.value} characters`;
    if (limit.unit === 'hanzi') return `no more than ${limit.value} Chinese characters`;
    return `no more than ${limit.value} ${limit.value === 1 ? 'page' : 'pages'}`;
  }
  if (limit.unit === 'english_word') {
    const prefix = limit.target === 'email_body' ? '邮件正文' : '';
    return `${prefix}不超过${limit.value}个英文单词`;
  }
  if (limit.unit === 'character') return `不超过${limit.value}个字符`;
  if (limit.unit === 'hanzi') return `不超过${limit.value}字`;
  return `不超过${limit.value}页`;
}

export function countEnglishWords(text: string): number {
  return (String(text ?? '').match(/[A-Za-z]+(?:['’-][A-Za-z]+)*/g) ?? []).length;
}

export function measureDeliverableLength(text: string, limitOrUnit: LengthLimit | LengthUnit): number {
  const value = String(text ?? '');
  const unit = typeof limitOrUnit === 'string' ? limitOrUnit : limitOrUnit.unit;
  if (unit === 'english_word') return countEnglishWords(value);
  if (unit === 'character') return graphemeLength(value);
  if (unit === 'hanzi') return (value.match(/\p{Script=Han}/gu) ?? []).length;
  return (value.match(/\p{Script=Han}/gu) ?? []).length;
}

const REQUIREMENT_TRIGGER_RE = /(不得|不能|不要|禁止|不可|不应|不准|严禁|切勿|避免|不支持|不承诺|不默认|不超过|不得超过|最多|至多|不高于|至少|不低于|不得低于|必须|务必|应当|应该|需要|只能|只|仅|保留|维持|保持|按|先做|先给|先列|先|未|无|不会|无法)/;
const NEGATIVE_RE = /(不得|不能|不要|禁止|不可|不应|不准|严禁|切勿|避免|不支持|不承诺|不默认|不超过|不得超过|最多|至多|不高于|不再|无需|不是|没有|不会|无法|未|无|不)/;
const CAP_ACTION_RE = /(不得超过|不超过|最多|至多|不高于|至少|不低于|不得低于)/;
const MODAL_RE = /(不得|不能|不要|禁止|不可|不应|不准|严禁|切勿|避免|不支持|不承诺|不默认|不再|无需|不是|没有|不会|无法|未|无|不)/;
const KNOWN_VERBS = [
  '安排', '承诺', '附', '暂停', '停止', '建议', '修改', '调整', '更改', '改变', '改价', '调价',
  '退款', '补发', '覆盖', '替换', '更换', '换成', '写入', '增加', '添加', '删除', '移除',
  '改写', '翻译', '分列', '列出', '相加', '保留', '按', '检查', '清仓', '编号', '改成',
];

function findException(sentence: string): string | null {
  const hit = sentence.match(/(?:除了?[^，,。；;\n]{0,30}(?:之外|以外|外)|除非[^，,。；;\n]{0,30}|[^，,。；;\n]{0,20}除外)/);
  return hit ? hit[0] : null;
}

function extractUnit(clause: string, normalizedClause: string): string {
  const numeric = normalizedClause.match(/\d+(?:\.\d+)?/);
  if (!numeric || numeric.index === undefined) return '';
  const after = normalizedClause.slice(numeric.index + numeric[0].length).replace(/^[\s,，]*/, '');
  const units: Array<[RegExp, string]> = [
    [/^(?:个)?\s*(?:英文单词|英文词)/, '英文单词'],
    [/^(?:个)?\s*(?:字符|characters?|chars?)/i, '字符'],
    [/^(?:个)?\s*中文字/, '中文字'],
    [/^(?:个)?\s*字/, '字'],
    [/^\s*(?:美元|USD|元)/i, '美元'],
    [/^\s*(?:加元|CAD)/i, '加元'],
    [/^\s*(?:天|days?)/i, '天'],
    [/^\s*(?:小时|hours?|h)/i, '小时'],
    [/^\s*(?:分钟|minutes?|min)/i, '分钟'],
    [/^\s*(?:件|个)/, '件'],
    [/^\s*(?:列)/, '列'],
    [/^\s*(?:厘米|cm)/i, '厘米'],
    [/^\s*%/, '%'],
    [/^\s*页/, '页'],
  ];
  for (const [re, label] of units) {
    if (re.test(after)) return label;
  }
  // 数字在单位之后（如“80个英文单词”已覆盖；再兜底查整句单位）
  if (/英文单词|英文词/.test(clause)) return '英文单词';
  if (/美元/.test(clause)) return '美元';
  if (/字符/.test(clause)) return '字符';
  if (/天/.test(clause)) return '天';
  if (/页/.test(clause)) return '页';
  return '';
}

function parseActionObject(clause: string, normalizedClause: string): { action: string; object: string; scope: string } {
  const cap = normalizedClause.match(CAP_ACTION_RE);
  if (cap && cap.index !== undefined) {
    const before = normalizedClause.slice(0, cap.index).trim();
    const after = normalizedClause.slice(cap.index + cap[0].length).trim();
    const obj = before || after.replace(/^\d+(?:\.\d+)?\s*(?:个)?\s*/, '').trim();
    return { action: cap[0], object: obj || clause.trim(), scope: before || obj || '整句' };
  }
  const modal = normalizedClause.match(MODAL_RE);
  let action = '';
  let object = '';
  let scope = '';
  if (modal && modal.index !== undefined) {
    const before = normalizedClause.slice(0, modal.index).trim();
    const after = normalizedClause.slice(modal.index + modal[0].length).trim();
    const cleanAfter = after.replace(/^(?:直接|默认|擅自|随意|再|并|将|把|对|在|于|的|地|得)\s*/, '');
    for (const verb of KNOWN_VERBS) {
      const verbAt = cleanAfter.indexOf(verb);
      if (verbAt >= 0) {
        const prefix = cleanAfter.slice(0, verbAt).trim();
        const suffix = cleanAfter.slice(verbAt + verb.length).replace(/^[的了把对将\s]+/, '').trim();
        action = verb;
        object = prefix || suffix;
        break;
      }
    }
    if (!action) {
      const verbMatch = cleanAfter.match(/^[\u4e00-\u9fffA-Za-z]{1,6}/);
      action = verbMatch ? verbMatch[0] : cleanAfter.slice(0, 6);
      object = cleanAfter.slice(action.length).replace(/^[的了把对将\s]+/, '').trim();
    }
    if (!object) object = before || action;
    scope = before || object || '整句';
    return { action, object, scope };
  }
  const pos = normalizedClause.match(/(必须|务必|应当|应该|需要|只能|只|仅|保留|维持|保持|按|先)/);
  if (pos && pos.index !== undefined) {
    const before = normalizedClause.slice(0, pos.index).trim();
    const after = normalizedClause.slice(pos.index + pos[0].length).trim();
    action = pos[0];
    object = (after || before || normalizedClause).trim();
    scope = before || object;
    return { action, object, scope };
  }
  return { action: '', object: clause.trim(), scope: clause.trim() };
}

/** B06：把原文拆成结构化硬性要求；每条保留原句、否定方向和例外作用域。 */
export function extractHardRequirements(rawText: string, source: RequirementSource = 'original'): HardRequirement[] {
  const text = String(rawText ?? '');
  const out: HardRequirement[] = [];
  const sentenceRe = /[^。；;！？!?\n]+(?:[。；;！？!?]|\n|$)/g;
  let sequence = 0;
  for (const sentenceMatch of text.matchAll(sentenceRe)) {
    const rawSentence = sentenceMatch[0].replace(/\n$/, '');
    if (rawSentence.trim().length === 0) continue;
    const sentence = rawSentence;
    const exception = findException(sentence);
    const sentenceNormalized = normalizeDigits(toHalfwidth(sentence));
    const clauseRe = /[^，,]+/g;
    for (const clauseMatch of sentenceNormalized.matchAll(clauseRe)) {
      const clauseNorm = clauseMatch[0].trim();
      if (clauseNorm.length === 0) continue;
      if (!REQUIREMENT_TRIGGER_RE.test(clauseNorm)) continue;
      const originalClause = sentence.slice(clauseMatch.index ?? 0, (clauseMatch.index ?? 0) + clauseMatch[0].length).trim();
      const parsed = parseActionObject(originalClause, clauseNorm);
      const numbers = clauseNorm.match(/\d+(?:\.\d+)?%?/g) ?? [];
      const unit = extractUnit(originalClause, clauseNorm);
      const negated = NEGATIVE_RE.test(clauseNorm);
      const scopeBase = parsed.scope || parsed.object || '整句';
      sequence += 1;
      out.push({
        id: `req-${sequence}`,
        originalSentence: sentence,
        sentence,
        clause: originalClause,
        object: parsed.object || originalClause,
        action: parsed.action || originalClause,
        scope: exception ? `${scopeBase}；例外：${exception}` : scopeBase,
        direction: negated ? 'must_not' : 'must',
        values: numbers,
        value: numbers.length > 0 ? numbers[0] ?? null : null,
        unit,
        source,
        exception,
        negated,
      });
    }
  }
  return out;
}

/** B06/B07 统一上下文：同一份原文同时产出结构化要求与分域篇幅上限。 */
export function extractRequirementContext(rawText: string, options?: { promptMaxChars?: number; summaryMaxChars?: number }): RequirementContext {
  return {
    requirements: extractHardRequirements(rawText),
    lengthLimits: parseLengthLimits(rawText, options),
  };
}

export function preprocess(raw: string, maxInputChars: number): PreprocessResult {
  const rawText = String(raw ?? '');
  const searchView = buildSearchView(rawText);
  const text = trimOuter(normalizeNewlines(rawText));
  const hits: SensitiveHit[] = findSensitiveHits(rawText);

  const compactLength = text.replace(/\s+/g, '').length;
  const lineCount = text.length === 0 ? 0 : text.split('\n').length;

  return {
    text,
    rawText,
    searchView,
    ...extractRequirementContext(rawText),
    isEmpty: compactLength === 0,
    tooLong: text.length > maxInputChars,
    longMode: text.length > Math.min(maxInputChars, 4000),
    sensitiveHits: hits,
    alreadyStructured: isAlreadyStructured(text),
    hasCodeFence: /```/.test(text),
    fencesBalanced: fencesBalanced(text),
    lineCount,
    charCount: text.length,
    tokens: estimateTokens(text),
    language: detectLanguage(text),
    explicitConstraints: CONSTRAINT_WORDS.filter((word) => text.includes(word)),
  };
}

/**
 * 已结构化的判定要保守：宁可判为“已结构化”而降档，也不要在用户已经写好的
 * 结构上再叠一层（边界用例 8）。
 */
export function isAlreadyStructured(text: string): boolean {
  if (text.length < 60) return false;
  const lines = text.split('\n');
  const numbered = lines.filter((line) => /^\s*(?:\d+[.、)]|[-*]\s+)\s*\S/.test(line)).length;
  const headings = lines.filter((line) => /^\s*#{2,}\s+\S/.test(line)).length;
  const sections = (text.match(/^\s*【[^】]{2,12}】/gm) ?? []).length;
  const explicitBlock = /(?:输出格式|格式要求|约束条件|验收标准|要求[:：])/.test(text);
  const hasStructure = numbered >= 3 || headings >= 2 || sections >= 2 || explicitBlock;
  return hasStructure && lines.length >= 5;
}