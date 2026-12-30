/**
 * E5c（E08）：P2 试点买家回复边界（主动选择、默认关闭）。
 *
 * 契约（A-91/A-92/A-93）：
 * - 直接复用冻结的 ad-review.collectAdReviewInput，不复制输入合并逻辑；
 * - 六类字段只从本次请求合并文本显式抽取，缺失/歧义/冲突进 gaps，不补默认值；
 * - 模板只包含抽象规则与占位措辞，不包含任何抽取触发短语或具体示例值；
 * - 候选校验为纯函数：不修改入参、0 模型调用、0 外部等待。
 */
import {
  collectAdReviewInput,
  type AdReviewRequestFields,
  type CollectedAdReviewInput,
} from './ad-review.js';
import { measureDeliverableLength } from './preprocess.js';

export const BUYER_REPLY_BOUNDARY_TEMPLATE = 'buyer_reply_boundary' as const;
export type BuyerReplyBoundaryTemplate = typeof BUYER_REPLY_BOUNDARY_TEMPLATE;

export type BuyerReplyBoundaryField =
  | 'recipient'
  | 'facts'
  | 'allowedOptions'
  | 'forbiddenPromises'
  | 'language'
  | 'wordLimit';

export type BuyerReplyGapCode = 'missing' | 'ambiguous' | 'conflict';
export type BuyerReplyWordLimitUnit = 'word' | 'character' | 'hanzi';

export interface BuyerReplyFieldValue {
  value: string;
  quote: string;
  sourceField: string;
}

export interface BuyerReplyFact {
  text: string;
  quote: string;
  sourceField: string;
}

export interface BuyerReplyAllowedOption {
  text: string;
  quote: string;
  sourceField: string;
  /** 永远表示可讨论、未执行；除非同 action 在 completedFacts 有明确依据。 */
  semantics: 'discussable_unexecuted';
}

export interface BuyerReplyForbiddenPromise {
  text: string;
  quote: string;
  sourceField: string;
}

export interface BuyerReplyWordLimit {
  value: number;
  unit: BuyerReplyWordLimitUnit;
  raw: string;
  quote: string;
  sourceField: string;
}

export interface BuyerReplyCompletedFact {
  action: string;
  quote: string;
  sourceField: string;
}

export interface BuyerReplyGap {
  field: BuyerReplyBoundaryField;
  code: BuyerReplyGapCode;
  message: string;
}

export interface BuyerReplyCandidateCheck {
  passed: boolean;
  blocked: boolean;
  reasonCodes: string[];
  details?: string[];
}

export interface BuyerReplyBoundary {
  schemaVersion: 1;
  enabled: true;
  template: BuyerReplyBoundaryTemplate;
  source: 'current_request';
  sourceFields: string[];
  recipient: BuyerReplyFieldValue | null;
  facts: BuyerReplyFact[];
  allowedOptions: BuyerReplyAllowedOption[];
  forbiddenPromises: BuyerReplyForbiddenPromise[];
  language: BuyerReplyFieldValue | null;
  wordLimit: BuyerReplyWordLimit | null;
  completedFacts: BuyerReplyCompletedFact[];
  gaps: BuyerReplyGap[];
  candidateCheck: BuyerReplyCandidateCheck;
}

export interface BuyerReplyBoundaryInput {
  recipient: BuyerReplyFieldValue | null;
  facts: BuyerReplyFact[];
  allowedOptions: BuyerReplyAllowedOption[];
  forbiddenPromises: BuyerReplyForbiddenPromise[];
  language: BuyerReplyFieldValue | null;
  wordLimit: BuyerReplyWordLimit | null;
  completedFacts: BuyerReplyCompletedFact[];
  gaps: BuyerReplyGap[];
}

export const BUYER_REPLY_TEMPLATE_START = '【买家回复边界模板·规则区】';
export const BUYER_REPLY_TEMPLATE_END = '【/买家回复边界模板】';

const INPUT_FIELD_ORDER: Array<keyof AdReviewRequestFields> = [
  'sourceText',
  'constraintText',
  'baseText',
  'text',
];

const FIELD_ORDER: BuyerReplyBoundaryField[] = [
  'recipient',
  'facts',
  'allowedOptions',
  'forbiddenPromises',
  'language',
  'wordLimit',
];

const FIELD_MESSAGES: Record<BuyerReplyBoundaryField, string> = {
  recipient: '未明确提供收件对象 / recipient not provided',
  facts: '未明确提供事实 / facts not provided',
  allowedOptions: '未明确提供可用方案 / allowed options not provided',
  forbiddenPromises: '未明确提供禁止承诺 / forbidden promises not provided',
  language: '未明确指定回复语言 / target language not provided',
  wordLimit: '未明确指定长度上限 / word limit not provided',
};

interface Segment {
  field: string;
  start: number;
  end: number;
}

interface ExtractedEvidence<T> {
  value: T;
  ranges: Array<{ start: number; end: number }>;
}

interface Range {
  start: number;
  end: number;
}

/** 仅接受 'buyer_reply_boundary'；缺省/null 不启用，其他值不认。 */
export function parseBuyerReplyTemplate(
  value: unknown,
): { ok: true; template?: BuyerReplyBoundaryTemplate } | { ok: false } {
  if (value === undefined || value === null) return { ok: true };
  if (value === 'buyer_reply_boundary') return { ok: true, template: 'buyer_reply_boundary' };
  return { ok: false };
}

function normalizeWidthPreserve(text: string): string {
  return text
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, ' ');
}

function normalizeComparable(value: string): string {
  return normalizeWidthPreserve(String(value ?? ''))
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function stripTemplateBlock(value: string): string {
  const start = value.indexOf(BUYER_REPLY_TEMPLATE_START);
  if (start < 0) return value;
  const end = value.indexOf(BUYER_REPLY_TEMPLATE_END, start);
  if (end < 0) return value;
  let out = '';
  let cursor = 0;
  let from = 0;
  while (from >= 0) {
    const blockStart = value.indexOf(BUYER_REPLY_TEMPLATE_START, from);
    if (blockStart < 0) break;
    const blockEnd = value.indexOf(BUYER_REPLY_TEMPLATE_END, blockStart);
    if (blockEnd < 0) break;
    out += value.slice(cursor, blockStart);
    cursor = blockEnd + BUYER_REPLY_TEMPLATE_END.length;
    from = cursor;
  }
  out += value.slice(cursor);
  return out;
}

function sanitizeBuyerReplyFields(fields: AdReviewRequestFields | null | undefined): AdReviewRequestFields {
  const source = fields && typeof fields === 'object' ? fields : {};
  const sanitized: AdReviewRequestFields = {};
  for (const key of INPUT_FIELD_ORDER) {
    const raw = source[key];
    if (typeof raw === 'string') {
      sanitized[key] = stripTemplateBlock(raw);
    }
  }
  return sanitized;
}

function fieldsFromCollected(collected: CollectedAdReviewInput): AdReviewRequestFields {
  const fields: AdReviewRequestFields = {};
  if (collected.sourceFields.length === 1) {
    fields[collected.sourceFields[0] as keyof AdReviewRequestFields] = collected.combined;
    return fields;
  }
  const lines = collected.combined.split('\n');
  if (collected.sourceFields.length === lines.length) {
    collected.sourceFields.forEach((field, index) => {
      fields[field as keyof AdReviewRequestFields] = lines[index];
    });
    return fields;
  }
  fields[collected.sourceFields[0] as keyof AdReviewRequestFields] = collected.combined;
  return fields;
}

/** A-91/A-92：剥离本模板哨兵段后，直接复用冻结 collectAdReviewInput。 */
export function collectBuyerReplyInput(
  fields: AdReviewRequestFields | null | undefined,
): CollectedAdReviewInput {
  return collectAdReviewInput(sanitizeBuyerReplyFields(fields));
}

function makeSegments(sanitized: AdReviewRequestFields, collected: CollectedAdReviewInput): Segment[] {
  const segments: Segment[] = [];
  const seen = new Set<string>();
  let cursor = 0;
  for (const key of INPUT_FIELD_ORDER) {
    const raw = sanitized[key];
    if (typeof raw !== 'string') continue;
    const value = raw.trim();
    if (value.length === 0 || seen.has(value)) continue;
    seen.add(value);
    const idx = collected.combined.indexOf(value, cursor);
    if (idx < 0) continue;
    segments.push({ field: key, start: idx, end: idx + value.length });
    cursor = idx + value.length;
  }
  return segments;
}

function sourceFieldAt(segments: Segment[], index: number): string {
  for (const seg of segments) {
    if (index >= seg.start && index <= seg.end) return seg.field;
  }
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    if (index >= segments[i].start) return segments[i].field;
  }
  return segments[0]?.field ?? 'text';
}

function trimmedQuote(original: string, start: number, end: number): { start: number; end: number; quote: string } {
  let s = Math.max(0, Math.min(start, original.length));
  let e = Math.max(s, Math.min(end, original.length));
  while (s < e && /\s/.test(original[s])) s += 1;
  while (e > s && /\s/.test(original[e - 1])) e -= 1;
  return { start: s, end: e, quote: original.slice(s, e) };
}

function cleanValue(value: string): string {
  return String(value ?? '')
    .trim()
    .replace(/^(?:[:：=]\s*)/, '')
    .replace(/[,，。;；\s]+$/, '')
    .trim();
}

function overlaps(ranges: Range[], start: number, end: number): boolean {
  return ranges.some((range) => start < range.end && end > range.start);
}

function mergeRanges(ranges: Range[]): Range[] {
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
  const out: Range[] = [];
  for (const range of sorted) {
    const last = out[out.length - 1];
    if (last && range.start <= last.end) {
      last.end = Math.max(last.end, range.end);
    } else {
      out.push({ ...range });
    }
  }
  return out;
}

function lineBounds(text: string): Array<{ start: number; end: number }> {
  const bounds: Array<{ start: number; end: number }> = [];
  let start = 0;
  for (let i = 0; i <= text.length; i += 1) {
    if (i === text.length || text[i] === '\n') {
      bounds.push({ start, end: i });
      start = i + 1;
    }
  }
  return bounds;
}

function canonicalRole(value: string): string {
  const v = normalizeComparable(value);
  if (/^(?:买家|买方|amazon\s*buyer|buyer)$/.test(v)) return 'buyer';
  if (/^(?:客户|customer|client)$/.test(v)) return 'customer';
  if (/^(?:用户|user)$/.test(v)) return 'user';
  if (/^(?:对方|other\s*party)$/.test(v)) return 'other';
  if (/^(?:卖家|seller)$/.test(v)) return 'seller';
  return v;
}

interface RecipientResult extends ExtractedEvidence<BuyerReplyFieldValue | null> {
  issue?: 'ambiguous';
}

function extractRecipient(original: string, scan: string, segments: Segment[]): RecipientResult {
  const found: Array<{ value: string; quote: string; start: number; end: number }> = [];
  const patterns: RegExp[] = [
    /(?:收件人|回复对象|收件对象|答复对象)\s*[:=]\s*([^\n\r,，;；。]+)/g,
    /(?:回复|答复|写给|发给)\s*(买家|客户|用户|对方|卖家|buyer|customer|user|seller|client)/gi,
    /(?:给|向|对)\s*(买家|客户|用户|对方)\s*(?:回复|答复|回信|发消息|发邮件)/g,
    /(?:给|向|对)\s*(买家|客户|用户|对方)(?=\s*(?:[,，。;；\n\r]|$))/g,
    /\b(?:recipient|reply\s+to|write\s+to|respond\s+to)\s*[:=]?\s*(?:the\s+)?(buyer|customer|user|seller|client)\b/gi,
    /\bto\s+(?:the\s+)?(buyer|customer|user|seller|client)\b/gi,
  ];
  for (const re of patterns) {
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(scan)) !== null) {
      const value = cleanValue(match[1] ?? '');
      if (value.length === 0) continue;
      const range = trimmedQuote(original, match.index, match.index + match[0].length);
      if (range.quote.length === 0) continue;
      found.push({ value, quote: range.quote, start: range.start, end: range.end });
    }
  }
  found.sort((a, b) => a.start - b.start || a.end - b.end);
  const uniqueByRole = new Map<string, { value: string; quote: string; start: number; end: number }>();
  for (const item of found) {
    const role = canonicalRole(item.value);
    if (!uniqueByRole.has(role)) uniqueByRole.set(role, item);
  }
  const values = [...uniqueByRole.values()];
  if (values.length === 0) return { value: null, ranges: [] };
  if (values.length > 1) {
    return {
      value: null,
      ranges: values.map((item) => ({ start: item.start, end: item.end })),
      issue: 'ambiguous',
    };
  }
  const [first] = values;
  return {
    value: { value: first.value, quote: first.quote, sourceField: sourceFieldAt(segments, first.start) },
    ranges: [{ start: first.start, end: first.end }],
  };
}

function languageCodeOf(value: string): string | undefined {
  const v = normalizeComparable(value);
  if (/^(?:英文|英语|english|en)(?:\s*(?:reply|回复))?$/.test(v) || /英文|英语|english/.test(v)) return 'en';
  if (/中文|汉语|chinese|zh/.test(v)) return 'zh';
  if (/日文|日语|japanese|ja/.test(v)) return 'ja';
  if (/韩文|韩语|korean|ko/.test(v)) return 'ko';
  if (/法文|法语|french|fr/.test(v)) return 'fr';
  if (/德文|德语|german|de/.test(v)) return 'de';
  if (/西班牙语|西班牙文|spanish|es/.test(v)) return 'es';
  return undefined;
}

interface LanguageResult extends ExtractedEvidence<BuyerReplyFieldValue | null> {
  issue?: 'ambiguous' | 'conflict';
}

function extractLanguage(original: string, scan: string, segments: Segment[]): LanguageResult {
  const found: Array<{ value: string; quote: string; start: number; end: number }> = [];
  const knownPatterns: RegExp[] = [
    /(?:目标语言|回复语言|输出语言|语言|language)\s*[:=]\s*([A-Za-z\u4e00-\u9fa5][^\n\r,，;；。]{0,30})/gi,
    /(?:用|以|使用|采用)\s*(中文|简体中文|繁体中文|英文|英语|日文|日语|韩文|韩语|法文|法语|德文|德语|西班牙语|西班牙文|Chinese|English|Japanese|Korean|French|German|Spanish)\s*(?:回复|答复|输出|撰写|写)/gi,
    /(?:回复|答复|输出)\s*(?:语言)?\s*(?:用|以|使用)?\s*(中文|简体中文|繁体中文|英文|英语|日文|日语|韩文|韩语|法文|法语|德文|德语|西班牙语|西班牙文)/g,
    /(中文|简体中文|繁体中文|英文|英语|日文|日语|韩文|韩语|法文|法语|德文|德语|西班牙语|西班牙文|Chinese|English|Japanese|Korean|French|German|Spanish)\s*(?:回复|答复|response|reply)/gi,
    /\b(?:reply|respond|write|output|answer)\s+(?:in\s+)?(English|Chinese|Japanese|Korean|French|German|Spanish)\b/gi,
    /\b(?:in|use)\s+(English|Chinese|Japanese|Korean|French|German|Spanish)\s+(?:to\s+)?(?:reply|respond|write|answer)\b/gi,
    /(?:用|以|使用)\s*([A-Za-z][A-Za-z\s-]{1,20}|[\u4e00-\u9fa5]{2,8}语?)\s*(?:回复|答复|输出)/g,
  ];
  for (const re of knownPatterns) {
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(scan)) !== null) {
      const rawValue = cleanValue(match[1] ?? '')
        .replace(/\s*(?:回复|答复|response|reply)$/i, '')
        .trim();
      if (rawValue.length === 0) continue;
      const range = trimmedQuote(original, match.index, match.index + match[0].length);
      if (range.quote.length === 0) continue;
      found.push({ value: rawValue, quote: range.quote, start: range.start, end: range.end });
    }
  }
  found.sort((a, b) => a.start - b.start || a.end - b.end);
  const byCode = new Map<string, { value: string; quote: string; start: number; end: number }>();
  for (const item of found) {
    const key = languageCodeOf(item.value) ?? normalizeComparable(item.value);
    if (!byCode.has(key)) byCode.set(key, item);
  }
  const values = [...byCode.values()];
  if (values.length === 0) {
    const marker = /(?:目标语言|回复语言|输出语言|语言|language)\s*[:=]\s*(?:$|[\n\r])/i.test(scan);
    return { value: null, ranges: [], ...(marker ? { issue: 'ambiguous' as const } : {}) };
  }
  if (values.length > 1) {
    return {
      value: null,
      ranges: values.map((item) => ({ start: item.start, end: item.end })),
      issue: 'conflict',
    };
  }
  const [first] = values;
  return {
    value: { value: first.value, quote: first.quote, sourceField: sourceFieldAt(segments, first.start) },
    ranges: [{ start: first.start, end: first.end }],
  };
}

function wordLimitUnitOf(rawUnit: string): BuyerReplyWordLimitUnit {
  const u = normalizeComparable(rawUnit);
  if (/^(?:words?|英文单词|英文词|单词|词)$/.test(u)) return 'word';
  if (/^(?:characters?|chars?|字符)$/.test(u)) return 'character';
  return 'hanzi';
}

function extractWordLimit(original: string, scan: string, segments: Segment[]): ExtractedEvidence<BuyerReplyWordLimit | null> {
  const found: Array<BuyerReplyWordLimit & { start: number; end: number }> = [];
  const re = /(?:不超过|不得超过|不多于|最多|至多|上限(?:为|是)?|控制在|限制(?:在|为)?|字数|词数)?\s*(\d{1,5})\s*(?:个)?\s*(英文单词|英文词|单词|words?|word|词|汉字|中文字|hanzi|characters?|chars?|字符|字(?!符|词))\s*(?:以内|之内|以下|内|上限|max(?:imum)?)?/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(scan)) !== null) {
    const value = Number(match[1]);
    if (!Number.isFinite(value) || value <= 0) continue;
    const unit = wordLimitUnitOf(match[2] ?? '字');
    const range = trimmedQuote(original, match.index, match.index + match[0].length);
    if (range.quote.length === 0) continue;
    found.push({
      value,
      unit,
      raw: range.quote,
      quote: range.quote,
      sourceField: sourceFieldAt(segments, range.start),
      start: range.start,
      end: range.end,
    });
  }
  found.sort((a, b) => a.start - b.start || a.end - b.end);
  const distinct = new Map<string, BuyerReplyWordLimit & { start: number; end: number }>();
  for (const item of found) {
    const key = `${item.value}:${item.unit}`;
    if (!distinct.has(key)) distinct.set(key, item);
  }
  const items = [...distinct.values()];
  if (items.length === 0) return { value: null, ranges: [] };
  if (items.length > 1) {
    return {
      value: null,
      ranges: items.map((item) => ({ start: item.start, end: item.end })),
      issue: 'conflict',
    } as ExtractedEvidence<BuyerReplyWordLimit | null> & { issue: 'conflict' };
  }
  const [first] = items;
  return {
    value: {
      value: first.value,
      unit: first.unit,
      raw: first.raw,
      quote: first.quote,
      sourceField: first.sourceField,
    },
    ranges: [{ start: first.start, end: first.end }],
  };
}

const OPTION_TERM_RE =
  /(?:部分退款|全额退款|退换货|重寄|退款|补发|重发|换货|退货|优惠券|补偿|赔偿|partial\s+refund|full\s+refund|reshipment|replacement|reship|refund|exchange|coupon|compensation|return)/gi;

const FORBIDDEN_TERM_RE =
  /(?:全额退款|部分退款|到货日期|送达日期|发货日期|退款日期|免运费|退款|补发|重发|换货|退货|优惠券|赔偿|补偿|折扣|full\s+refund|partial\s+refund|delivery\s+date|arrival\s+date|reshipment|replacement|reship|refund|compensation|coupon|discount|free\s+shipping|return)/gi;

function splitTokens(clause: string): string[] {
  return clause
    .split(/[\/|／、,，;；]|\s+(?:or|and)\s+|或|和|及|\bor\b|\band\b/i)
    .map((part) => cleanValue(part).replace(/^(?:任何|任何形式的|the|a|an)\s+/i, '').trim())
    .filter((part) => part.length > 0);
}

function extractTermsFromClause(clause: string, termRe: RegExp): string[] {
  const tokens: string[] = [];
  for (const part of splitTokens(clause)) {
    termRe.lastIndex = 0;
    const hits = [...part.matchAll(termRe)].map((m) => cleanValue(m[0]));
    if (hits.length > 0) {
      for (const hit of hits) tokens.push(hit);
    } else if (part.length <= 40 && !/^(?:方案|处理|选项|options?|handling)$/i.test(part)) {
      tokens.push(part.replace(/方案$/, '').trim());
    }
  }
  return tokens.filter((token) => token.length > 0);
}

function extractAllowedOptions(
  original: string,
  scan: string,
  segments: Segment[],
  exclude: Range[],
): ExtractedEvidence<BuyerReplyAllowedOption[]> {
  const entries: Array<{ text: string; quote: string; sourceField: string; start: number; end: number }> = [];
  const patterns: RegExp[] = [
    /(?:允许方案|可讨论方案|可讨论的?方案|可选方案|可接受方案|允许的处理方案|可提供的?方案|允许选项|可讨论选项|可给方案|allowed\s+options?|available\s+options?|options?\s+allowed)\s*[:=]\s*([^\n\r;；。]+)/gi,
    /(?:只允许|仅允许|(?<!不)允许)\s*(?!方案\s*[:=])([^\n\r;；。]+)/g,
    /(?:可以|可|能)\s*(?:讨论|考虑|提供|申请|安排|给(?:出)?|选择|接受)\s*([^\n\r;；。]+)/g,
    /\b(?:we\s+)?(?:can|may)\s+(?:discuss|consider|offer|provide|apply\s+for|arrange)\s+([^\n\r.;]+)/gi,
  ];
  for (const re of patterns) {
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(scan)) !== null) {
      const globalStart = match.index;
      const globalEnd = match.index + match[0].length;
      if (overlaps(exclude, globalStart, globalEnd)) continue;
      const clause = match[1] ?? '';
      // 阻止 “不得承诺…”/“不承诺…” 这类否定承诺被当成允许方案。
      const tokens = extractTermsFromClause(clause, OPTION_TERM_RE);
      if (tokens.length === 0) continue;
      const range = trimmedQuote(original, globalStart, globalEnd);
      if (range.quote.length === 0) continue;
      for (const token of tokens) {
        entries.push({
          text: token,
          quote: range.quote,
          sourceField: sourceFieldAt(segments, range.start),
          start: range.start,
          end: range.end,
        });
      }
    }
  }
  entries.sort((a, b) => a.start - b.start || a.end - b.end);
  const seen = new Set<string>();
  const out: BuyerReplyAllowedOption[] = [];
  for (const entry of entries) {
    const key = normalizeComparable(entry.text);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      text: entry.text,
      quote: entry.quote,
      sourceField: entry.sourceField,
      semantics: 'discussable_unexecuted',
    });
  }
  const ranges = entries.map((entry) => ({ start: entry.start, end: entry.end }));
  if (out.length === 0) {
    const marker = /(?:允许方案|可讨论方案|allowed\s+options?)\s*[:=]\s*(?:$|[\n\r])/im.test(scan);
    return {
      value: [],
      ranges,
      ...(marker ? { issue: 'ambiguous' as const } : {}),
    } as ExtractedEvidence<BuyerReplyAllowedOption[]> & { issue?: 'ambiguous' };
  }
  return { value: out, ranges };
}

function extractForbiddenPromises(
  original: string,
  scan: string,
  segments: Segment[],
): ExtractedEvidence<BuyerReplyForbiddenPromise[]> {
  const entries: Array<{ text: string; quote: string; sourceField: string; start: number; end: number }> = [];
  const patterns: RegExp[] = [
    /(?:禁承诺|禁止承诺|禁止保证|禁止承诺内容|不得承诺|不得保证|不要承诺|不要保证|不能承诺|不能保证|不可承诺|不可保证|不承诺|不保证|无法承诺|无法保证)\s*[:=]?\s*([^\n\r,，;；。]+)/g,
    /\b(?:forbidden\s+promises?|do\s+not\s+promise|must\s+not\s+promise|mustn't\s+promise|should\s+not\s+promise|cannot\s+promise|can't\s+promise|unable\s+to\s+promise|do\s+not\s+guarantee|cannot\s+guarantee|no\s+promises?)\s*[:=]?\s*([^\n\r,.;]+)/gi,
  ];
  for (const re of patterns) {
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(scan)) !== null) {
      const clause = match[1] ?? '';
      const tokens = extractTermsFromClause(clause, FORBIDDEN_TERM_RE);
      if (tokens.length === 0) continue;
      const range = trimmedQuote(original, match.index, match.index + match[0].length);
      if (range.quote.length === 0) continue;
      for (const token of tokens) {
        entries.push({
          text: token,
          quote: range.quote,
          sourceField: sourceFieldAt(segments, range.start),
          start: range.start,
          end: range.end,
        });
      }
    }
  }
  entries.sort((a, b) => a.start - b.start || a.end - b.end);
  const seen = new Set<string>();
  const out: BuyerReplyForbiddenPromise[] = [];
  for (const entry of entries) {
    const key = normalizeComparable(entry.text);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ text: entry.text, quote: entry.quote, sourceField: entry.sourceField });
  }
  const ranges = entries.map((entry) => ({ start: entry.start, end: entry.end }));
  if (out.length === 0) {
    const marker = /(?:禁承诺|禁止承诺|forbidden\s+promises?)\s*[:=]\s*(?:$|[\n\r])/im.test(scan);
    return {
      value: [],
      ranges,
      ...(marker ? { issue: 'ambiguous' as const } : {}),
    } as ExtractedEvidence<BuyerReplyForbiddenPromise[]> & { issue?: 'ambiguous' };
  }
  return { value: out, ranges };
}

function canonicalAction(term: string): string {
  const t = normalizeComparable(term);
  if (/退款|refund/.test(t)) return 'refund';
  if (/补发|重发|reship/.test(t)) return 'reship';
  if (/换货|更换|replace|replacement/.test(t)) return 'replace';
  if (/发货|寄出|发出|shipped|\bsent\b/.test(t)) return 'ship';
  if (/\bissued\b/.test(t)) return 'refund';
  if (/处理|processed|\bissue\b/.test(t)) return 'process';
  if (/提交|submit/.test(t)) return 'submit';
  if (/申请|apply/.test(t)) return 'apply';
  if (/安排|arrange/.test(t)) return 'arrange';
  if (/取消|cancel/.test(t)) return 'cancel';
  if (/通过|批准|approv/.test(t)) return 'approve';
  if (/赔付|补偿|compensat/.test(t)) return 'compensate';
  if (/退回|退货|return/.test(t)) return 'return';
  if (/关闭|clos/.test(t)) return 'close';
  if (/送达|送到|签收|deliver|sign/.test(t)) return 'deliver';
  if (/完成|complete|done/.test(t)) return 'complete';
  return t;
}

interface CompletionMatch {
  action: string;
  raw: string;
  index: number;
  end: number;
}

function collectCompletionMatches(text: string): CompletionMatch[] {
  const scan = normalizeWidthPreserve(text);
  const candidates: CompletionMatch[] = [];
  const patterns: Array<{ re: RegExp; group: number }> = [
    {
      re: /(?:已经?|已成功|已完成|已为您|已帮您)\s*(?:为您|帮您)?\s*(?:完成|成功)?\s*(退款成功|部分退款|退款|补发|重发|发货|处理完毕|处理|提交|申请|安排|取消|通过|批准|赔付|补偿|更换|换货|退回|退货|关闭|寄出|发出|送达|送到|签收)(?:成功|了)?/g,
      group: 1,
    },
    {
      re: /(退款成功|部分退款|退款|补发|重发|发货|处理完毕|处理|提交|申请|安排|取消|通过|批准|赔付|补偿|更换|换货|退回|退货|关闭)\s*(?:已|已经)?完成/g,
      group: 1,
    },
    {
      re: /(?:已经?|已)完成/g,
      group: 0,
    },
    {
      re: /\b(?:have|has|had)\s+been\s+(refunded|shipped|sent|replaced|processed|issued|submitted|cancelled|canceled|approved|arranged|compensated|returned|closed|delivered)\b/gi,
      group: 1,
    },
    {
      re: /\bwe\s+(?:have\s+|'ve\s+)?(refunded|shipped|sent|replaced|processed|arranged|issued|submitted|cancelled|canceled|approved|compensated|returned|closed|delivered)\b/gi,
      group: 1,
    },
    {
      re: /\b(?:is|are|was|were)\s+(?:already\s+)?(refunded|shipped|processed|cancelled|canceled|replaced|issued|submitted|approved|arranged|closed|delivered|sent)\b/gi,
      group: 1,
    },
  ];
  for (const { re, group } of patterns) {
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(scan)) !== null) {
      const term = group === 0 ? match[0] : match[group] ?? match[0];
      candidates.push({
        action: canonicalAction(term),
        raw: match[0].trim(),
        index: match.index,
        end: match.index + match[0].length,
      });
    }
  }
  // 长匹配优先，覆盖 “已完成退款” 优先于 “已完成”。
  candidates.sort((a, b) => a.index - b.index || b.end - b.index);
  const chosen: CompletionMatch[] = [];
  for (const item of candidates) {
    if (chosen.some((prev) => item.index < prev.end && item.end > prev.index)) continue;
    chosen.push(item);
  }
  return chosen.sort((a, b) => a.index - b.index);
}

function extractCompletedFacts(
  original: string,
  scan: string,
  segments: Segment[],
  exclude: Range[],
): ExtractedEvidence<BuyerReplyCompletedFact[]> {
  const raw = collectCompletionMatches(scan);
  const seen = new Set<string>();
  const out: BuyerReplyCompletedFact[] = [];
  const ranges: Range[] = [];
  for (const item of raw) {
    if (overlaps(exclude, item.index, item.end)) continue;
    const range = trimmedQuote(original, item.index, item.end);
    if (range.quote.length === 0) continue;
    const key = `${item.action}|${normalizeComparable(range.quote)}`;
    ranges.push({ start: range.start, end: range.end });
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      action: item.action,
      quote: range.quote,
      sourceField: sourceFieldAt(segments, range.start),
    });
  }
  return { value: out, ranges };
}

function extractFacts(
  original: string,
  scan: string,
  segments: Segment[],
  exclude: Range[],
): BuyerReplyFact[] {
  const fieldLabelRe = new RegExp(
    '^\\s*(?:收件人|回复对象|收件对象|recipient|reply\\s+to|允许方案|可讨论方案|可选方案|可接受方案|allowed\\s+options?|available\\s+options?|禁承诺|禁止承诺|不得承诺|不要承诺|不承诺|forbidden\\s+promises?|目标语言|回复语言|输出语言|language|词数|字数|长度上限|word\\s+limit|length\\s+limit)\\s*[:=]',
    'i',
  );
  const patterns: RegExp[] = [
    /(?:订单号|订单编号|订单ID|order\s*(?:id|number|no\.?|#))\s*[:=#]?\s*[A-Za-z0-9][A-Za-z0-9-]{2,}/gi,
    /(?:金额|退款金额|订单金额|amount|refund\s+amount)\s*[:=]?\s*(?:[¥$€£]\s*)?\d+(?:\.\d+)?\s*(?:元|美元|USD|CNY|RMB|EUR|dollars?)?/gi,
    /(?:[¥$€£]\s*\d+(?:\.\d+)?|\d+(?:\.\d+)?\s*(?:元|美元|USD|CNY|RMB|EUR|dollars?))/gi,
    /(?:日期|下单日期|到货日期|发货日期|date)\s*[:=]?\s*\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?/gi,
    /\d{4}[-/]\d{1,2}[-/]\d{1,2}/g,
    /\d{4}年\d{1,2}月\d{1,2}日/g,
    /\d{1,2}月\d{1,2}日/g,
    /(?:物流状态|订单状态|状态|status|tracking(?:\s+status)?)\s*[:=]?\s*(?:已签收|已发货|已退款|已补发|已取消|待发货|运输中|派送中|已送达|未收到|未发货|已收到|delivered|shipped|refunded|replaced|cancelled|canceled|pending|in\s+transit|out\s+for\s+delivery|not\s+received)/gi,
    /(?:已签收|已发货|已退款|已补发|已取消|待发货|运输中|派送中|丢件|破损|损坏|缺件|少件|错发|未收到|未发货|已收到|delivered|shipped|refunded|replaced|cancelled|canceled|in\s+transit|out\s+for\s+delivery|damaged|defective|missing\s+item|wrong\s+item|not\s+received)/gi,
    /(?:数量|件数|quantity|qty)\s*[:=]?\s*\d+\s*(?:件|个|套|盒|箱|只|双|pcs|pieces?|units?|items?)/gi,
    /\d+\s*(?:件|个|套|盒|箱|只|双|pcs|pieces?|units?|items?)(?![A-Za-z])/gi,
    /(?:问题|反馈问题|issue|problem)\s*[:=]\s*[^\n\r,，;；。]+/gi,
  ];
  const candidates: Array<{ start: number; end: number }> = [];
  const bounds = lineBounds(scan);
  for (const bound of bounds) {
    const line = scan.slice(bound.start, bound.end);
    if (fieldLabelRe.test(line)) continue;
    for (const re of patterns) {
      re.lastIndex = 0;
      const lineRe = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
      let match: RegExpExecArray | null;
      while ((match = lineRe.exec(line)) !== null) {
        const start = bound.start + match.index;
        const end = start + match[0].length;
        if (overlaps(exclude, start, end)) continue;
        candidates.push({ start, end });
        if (lineRe.lastIndex === match.index) lineRe.lastIndex += 1;
      }
    }
  }
  candidates.sort((a, b) => a.start - b.start || b.end - a.end);
  const chosen: Array<{ start: number; end: number }> = [];
  for (const candidate of candidates) {
    if (chosen.some((prev) => candidate.start < prev.end && candidate.end > prev.start)) continue;
    chosen.push(candidate);
  }
  const facts: BuyerReplyFact[] = [];
  const seen = new Set<string>();
  for (const range of chosen) {
    const trimmed = trimmedQuote(original, range.start, range.end);
    if (trimmed.quote.length === 0) continue;
    const key = normalizeComparable(trimmed.quote);
    if (seen.has(key)) continue;
    seen.add(key);
    facts.push({
      text: trimmed.quote,
      quote: trimmed.quote,
      sourceField: sourceFieldAt(segments, trimmed.start),
    });
  }
  return facts;
}

function pushGap(gaps: BuyerReplyGap[], field: BuyerReplyBoundaryField, code: BuyerReplyGapCode, message?: string): void {
  if (gaps.some((gap) => gap.field === field && gap.code === code)) return;
  gaps.push({ field, code, message: message ?? (code === 'missing' ? FIELD_MESSAGES[field] : `${field} ${code}`) });
}

function buildGaps(args: {
  recipient: BuyerReplyFieldValue | null;
  recipientIssue?: 'ambiguous';
  facts: BuyerReplyFact[];
  allowedOptions: BuyerReplyAllowedOption[];
  allowedIssue?: 'ambiguous';
  forbiddenPromises: BuyerReplyForbiddenPromise[];
  forbiddenIssue?: 'ambiguous';
  language: BuyerReplyFieldValue | null;
  languageIssue?: 'ambiguous' | 'conflict';
  wordLimit: BuyerReplyWordLimit | null;
  wordLimitIssue?: 'conflict';
}): BuyerReplyGap[] {
  const gaps: BuyerReplyGap[] = [];
  if (!args.recipient) {
    pushGap(
      gaps,
      'recipient',
      args.recipientIssue === 'ambiguous' ? 'ambiguous' : 'missing',
      args.recipientIssue === 'ambiguous'
        ? '收件对象存在多个互相冲突的声明 / recipient is ambiguous'
        : undefined,
    );
  }
  if (args.facts.length === 0) pushGap(gaps, 'facts', 'missing');
  if (args.allowedOptions.length === 0) {
    pushGap(
      gaps,
      'allowedOptions',
      args.allowedIssue === 'ambiguous' ? 'ambiguous' : 'missing',
      args.allowedIssue === 'ambiguous'
        ? '可用方案声明为空或无法解析 / allowed options are ambiguous'
        : undefined,
    );
  }
  if (args.forbiddenPromises.length === 0) {
    pushGap(
      gaps,
      'forbiddenPromises',
      args.forbiddenIssue === 'ambiguous' ? 'ambiguous' : 'missing',
      args.forbiddenIssue === 'ambiguous'
        ? '禁止承诺声明为空或无法解析 / forbidden promises are ambiguous'
        : undefined,
    );
  }
  if (!args.language) {
    const code = args.languageIssue === 'conflict' ? 'conflict' : args.languageIssue === 'ambiguous' ? 'ambiguous' : 'missing';
    pushGap(
      gaps,
      'language',
      code,
      code === 'conflict'
        ? '回复语言存在多个冲突声明 / target language conflicts'
        : code === 'ambiguous'
          ? '回复语言声明为空或无法解析 / target language is ambiguous'
          : undefined,
    );
  }
  if (!args.wordLimit) {
    const code = args.wordLimitIssue === 'conflict' ? 'conflict' : 'missing';
    pushGap(
      gaps,
      'wordLimit',
      code,
      code === 'conflict'
        ? '长度上限存在多个冲突值 / word limit conflicts'
        : undefined,
    );
  }
  // 固定六类顺序、去重、稳定输出。
  gaps.sort((a, b) => FIELD_ORDER.indexOf(a.field) - FIELD_ORDER.indexOf(b.field));
  const deduped: BuyerReplyGap[] = [];
  const seen = new Set<string>();
  for (const gap of gaps) {
    const key = `${gap.field}|${gap.code}|${gap.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(gap);
  }
  return deduped;
}

function extractFromCombined(
  combined: string,
  sourceFields: string[],
  segments: Segment[],
): BuyerReplyBoundaryInput {
  const scan = normalizeWidthPreserve(combined);
  const recipient = extractRecipient(combined, scan, segments);
  const language = extractLanguage(combined, scan, segments);
  const wordLimitResult = extractWordLimit(combined, scan, segments) as ExtractedEvidence<BuyerReplyWordLimit | null> & {
    issue?: 'conflict';
  };
  const wordLimit = wordLimitResult.value;
  const allowed = extractAllowedOptions(combined, scan, segments, []) as ExtractedEvidence<BuyerReplyAllowedOption[]> & {
    issue?: 'ambiguous';
  };
  const forbidden = extractForbiddenPromises(combined, scan, segments) as ExtractedEvidence<
    BuyerReplyForbiddenPromise[]
  > & { issue?: 'ambiguous' };
  const coreExclude = mergeRanges([
    ...recipient.ranges,
    ...language.ranges,
    ...wordLimitResult.ranges,
    ...allowed.ranges,
    ...forbidden.ranges,
  ]);
  const completed = extractCompletedFacts(combined, scan, segments, coreExclude);
  const facts = extractFacts(combined, scan, segments, coreExclude);
  const gaps = buildGaps({
    recipient: recipient.value,
    ...(recipient.issue ? { recipientIssue: recipient.issue } : {}),
    facts,
    allowedOptions: allowed.value,
    ...(allowed.issue ? { allowedIssue: allowed.issue } : {}),
    forbiddenPromises: forbidden.value,
    ...(forbidden.issue ? { forbiddenIssue: forbidden.issue } : {}),
    language: language.value,
    ...(language.issue ? { languageIssue: language.issue } : {}),
    wordLimit,
    ...(wordLimitResult.issue ? { wordLimitIssue: wordLimitResult.issue } : {}),
  });
  void sourceFields;
  return {
    recipient: recipient.value,
    facts,
    allowedOptions: allowed.value,
    forbiddenPromises: forbidden.value,
    language: language.value,
    wordLimit,
    completedFacts: completed.value,
    gaps,
  };
}

function buildFromFields(fields: AdReviewRequestFields | null | undefined): BuyerReplyBoundary {
  const sanitized = sanitizeBuyerReplyFields(fields);
  const collected = collectAdReviewInput(sanitized);
  const segments = makeSegments(sanitized, collected);
  const extracted = extractFromCombined(collected.combined, collected.sourceFields, segments);
  return {
    schemaVersion: 1,
    enabled: true,
    template: 'buyer_reply_boundary',
    source: 'current_request',
    sourceFields: [...collected.sourceFields],
    ...extracted,
    candidateCheck: { passed: true, blocked: false, reasonCodes: [] },
  };
}

function buildFromCollected(collected: CollectedAdReviewInput): BuyerReplyBoundary {
  const sanitized = fieldsFromCollected(collected);
  const rebuilt = collectAdReviewInput(sanitized);
  const segments = makeSegments(sanitized, rebuilt);
  const extracted = extractFromCombined(rebuilt.combined, rebuilt.sourceFields, segments);
  return {
    schemaVersion: 1,
    enabled: true,
    template: 'buyer_reply_boundary',
    source: 'current_request',
    sourceFields: [...rebuilt.sourceFields],
    ...extracted,
    candidateCheck: { passed: true, blocked: false, reasonCodes: [] },
  };
}

/** 从本次请求字段构建买家回复边界（自动剥离回传的模板段）。 */
export function buildBuyerReplyBoundary(
  input: AdReviewRequestFields | CollectedAdReviewInput | string | null | undefined,
): BuyerReplyBoundary {
  if (typeof input === 'string') return buildFromFields({ text: input });
  if (
    input &&
    typeof input === 'object' &&
    typeof (input as CollectedAdReviewInput).combined === 'string' &&
    Array.isArray((input as CollectedAdReviewInput).sourceFields)
  ) {
    return buildFromCollected(input as CollectedAdReviewInput);
  }
  return buildFromFields(input as AdReviewRequestFields | null | undefined);
}

/** 目标语言（中英文确定性模板；仅抽象规则，无默认值、示例事实、当前日期或全局状态）。 */
export function renderBuyerReplyBoundaryTemplate(
  _boundary?: BuyerReplyBoundary | null,
  language: string = 'zh',
): string {
  if (String(language).toLowerCase() === 'en') {
    return [
      BUYER_REPLY_TEMPLATE_START,
      '## Buyer reply boundary template (hard rules)',
      '### Recipient',
      '- Use only the recipient role explicitly stated in this request; when absent, record a data gap. Never assume or invent a recipient label.',
      '### Facts',
      '- Cite only facts explicitly stated in this request, one by one, in order; never fill in or invent identifiers, amounts, dates, statuses, quantities, or issue details; every fact must trace to the original input.',
      '### Allowed options',
      '- Every available handling is always a discussable, pending, not-yet-executed option; unless this request explicitly states the same action has been completed, use only discussion, conditional, or confirmation-pending wording and never present it as already done.',
      '- Completed actions may be cited only when this request explicitly states them; never turn an option into an executed action.',
      '### Forbidden promises',
      '- Follow every prohibition explicitly stated in this request; use only negative, reserved, or refusal wording for forbidden items. Never reverse a prohibition into permission, and never make a positive promise, guarantee, or future-execution statement.',
      '### Target language',
      '- Reply only in the target language explicitly stated in this request; when absent, record a gap and never infer it from interface locale, input language, or context.',
      '### Length limit',
      '- Obey only the length limit explicitly stated in this request with its original unit; when absent, record a gap and never add a default. Never exchange or convert units, and never relax the stated unit.',
      '### Data gaps',
      '- List every missing, ambiguous, or conflicting item as a data gap; never turn a gap into a default value, fact, option, or promise, and never omit it silently.',
      '### Output and validation hard rules',
      '- Keep six recognizable sections plus the data-gap section; write heading names only, without field-assignment colon syntax.',
      '- Label allowed options as discussable and not executed; cite completed facts only with explicit support from this request.',
      '- Identifiers, amounts, dates, statuses, and quantities must come from this request; never introduce new values or values conflicting with stated facts.',
      '- The candidate must match the target-language script and explicit length limit; otherwise block it and never bypass via unit or language switching.',
      '- This template states abstract rules only: no defaults, no example facts, no current date.',
      BUYER_REPLY_TEMPLATE_END,
    ].join('\n');
  }
  return [
    BUYER_REPLY_TEMPLATE_START,
    '## 买家回复边界模板（硬约束）',
    '### 收件对象',
    '- 仅按本请求显式声明的收件对象、称呼或角色表述；未显式声明时列入数据缺口，不默认、不推断、不编造任何称呼。',
    '### 事实',
    '- 仅逐条引用本请求明确陈述的事实；不得补全或编造任何标识、金额、时间、状态、数量与问题描述；每条事实须能回溯到原始输入。',
    '### 允许方案',
    '- 所有可用处置始终只是可讨论、待确认且尚未执行的方案；除非本请求明确陈述同一操作已经完成，否则只能使用讨论、条件或待确认措辞，严禁写成已经发生或已经完成。',
    '- 本请求明确陈述已完成的操作只能按事实如实引用，不得把未授权操作写成完成态。',
    '### 禁承诺',
    '- 逐条遵守本请求明确禁止作出的保证；对禁止对象只能使用否定、保留或拒绝措辞，不得反转为允许，也不得作出正面承诺、保证或将来执行表述。',
    '### 目标语言',
    '- 仅按本请求显式声明的目标回复语言撰写；未显式声明时列为缺口，不得按界面语言、输入语言或上下文自动假定。',
    '### 长度上限',
    '- 仅按本请求显式声明的长度上限及其原始计量单位执行；未显式声明时列为缺口，不得自行补默认；不同计量单位不得互换或换算，不得按更宽松单位放行。',
    '### 数据缺口',
    '- 缺失、歧义或冲突项统一归入数据缺口并逐项标明；缺口不得写成默认值、事实、方案或保证，不得静默省略。',
    '### 输出与校验硬规则',
    '- 必须保留六类可识别小节与数据缺口说明；标题只写名称，不使用字段赋值冒号格式。',
    '- 允许方案统一标注为可讨论、未执行；引用已完成事实须有本请求明确依据。',
    '- 事实性标识、金额、时间、状态、数量必须来自本请求；不得引入新值或与事实冲突的值。',
    '- 候选文本必须符合目标语言脚本与显式长度上限；不符合即阻断，不得改换单位或语言蒙混。',
    '- 本模板只陈述抽象规则，不提供任何默认值、示例事实或当前日期。',
    BUYER_REPLY_TEMPLATE_END,
  ].join('\n');
}

const SECTION_PATTERNS: Record<BuyerReplyBoundaryField, RegExp> = {
  recipient: /^(?:#{1,6}\s*|[-*]\s*|\*\*)?\s*(?:收件对象|收件人|回复对象|Recipient)(?=\s|[:：（(]|\*|$)/i,
  facts: /^(?:#{1,6}\s*|[-*]\s*|\*\*)?\s*(?:事实|Facts?)(?=\s|[:：（(]|\*|$)/i,
  allowedOptions: /^(?:#{1,6}\s*|[-*]\s*|\*\*)?\s*(?:允许方案|可用处置|可讨论方案|Allowed\s+options?)(?=\s|[:：（(]|\*|$)/i,
  forbiddenPromises: /^(?:#{1,6}\s*|[-*]\s*|\*\*)?\s*(?:禁承诺|禁止承诺|禁止作出的保证|Forbidden\s+promises?)(?=\s|[:：（(]|\*|$)/i,
  language: /^(?:#{1,6}\s*|[-*]\s*|\*\*)?\s*(?:目标语言|回复语言|语言|Target\s+language|Language)(?=\s|[:：（(]|\*|$)/i,
  wordLimit: /^(?:#{1,6}\s*|\*\*)?\s*(?:长度上限|词数上限|词数|Word\s+limit|Length\s+limit)(?=\s|[:：（(]|\*|$)/i,
};

function missingStructureSections(candidate: string): BuyerReplyBoundaryField[] {
  const lines = candidate.split('\n');
  const missing: BuyerReplyBoundaryField[] = [];
  for (const field of FIELD_ORDER) {
    const re = SECTION_PATTERNS[field];
    if (!lines.some((line) => re.test(line.trim().replace(/^\*\*\s*/, '').replace(/\*\*$/, '')))) {
      missing.push(field);
    }
  }
  return missing;
}

const NEGATED_PROMISE_ZH_RE =
  /(?:无法|不能|不可|暂不能|暂时不能|不会|不|没法|难以|拒绝)\s*(?:承诺|保证|确认|确保|打包票|担保|答应)/g;
const NEGATED_PROMISE_EN_RE =
  /\b(?:cannot|can't|can\s+not|won't|will\s+not|unable\s+to|not\s+able\s+to|do\s+not|don't|does\s+not|doesn't|never|no)\s+(?:promise|guarantee|confirm|ensure|assure|commit)\b|\b(?:will|shall)\s+not\s+\w+|\bnot\s+(?:guaranteed|promised|confirmed)\b/gi;

const POSITIVE_PROMISE_ZH_RE =
  /(?:保证|承诺|一定|肯定|必定|必将|绝对|打包票|担保|我们会|我们一定|我们将|将为您|将给|将为|将会|将安排|将退|将补|将发|将处|将在|会为您|会在)/;
const POSITIVE_PROMISE_EN_RE =
  /\b(?:guarantee[sd]?|promis(?:e|es|ed|ing)?|assure[sd]?|ensure[sd]?|will|shall|we'll|we\s+will|commit(?:s|ted|ting)?|definitely|certainly)\b/i;

function clauseHasPositivePromise(clause: string, forbiddenText: string): boolean {
  const normClause = normalizeComparable(clause);
  const normForbidden = normalizeComparable(forbiddenText);
  if (normForbidden.length === 0 || !normClause.includes(normForbidden)) return false;
  const zhCleaned = clause.replace(NEGATED_PROMISE_ZH_RE, ' ');
  const enCleaned = clause.replace(NEGATED_PROMISE_EN_RE, ' ');
  if (POSITIVE_PROMISE_ZH_RE.test(zhCleaned)) return true;
  if (POSITIVE_PROMISE_EN_RE.test(enCleaned)) return true;
  return false;
}

function canonicalCurrency(symbolOrUnit: string): string {
  const u = normalizeComparable(symbolOrUnit);
  if (/^(?:¥|元|cny|rmb)$/.test(u)) return 'cny';
  if (/^(?:\$|usd|美元|dollars?|dollar)$/.test(u)) return 'usd';
  if (/^(?:€|eur)$/.test(u)) return 'eur';
  if (/^(?:£|gbp)$/.test(u)) return 'gbp';
  return u;
}

interface FactTokenSets {
  orderIds: Set<string>;
  amounts: Set<string>;
  dates: Set<string>;
  quantities: Set<string>;
  statuses: Set<string>;
}

function extractFactTokenSets(text: string): FactTokenSets {
  const scan = normalizeWidthPreserve(String(text ?? ''));
  const orderIds = new Set<string>();
  const amounts = new Set<string>();
  const dates = new Set<string>();
  const quantities = new Set<string>();
  const statuses = new Set<string>();
  for (const m of scan.matchAll(/(?:订单号|订单编号|订单ID|order\s*(?:id|number|no\.?|#))\s*[:=#]?\s*([A-Za-z0-9][A-Za-z0-9-]{2,})/gi)) {
    orderIds.add(normalizeComparable(m[1]));
  }
  for (const m of scan.matchAll(/#([A-Za-z0-9][A-Za-z0-9-]{2,})/g)) orderIds.add(normalizeComparable(m[1]));
  for (const m of scan.matchAll(/([¥$€£])\s*(\d+(?:\.\d+)?)/g)) {
    amounts.add(`${Number(m[2])}:${canonicalCurrency(m[1])}`);
  }
  for (const m of scan.matchAll(/(\d+(?:\.\d+)?)\s*(元|美元|USD|CNY|RMB|EUR|dollars?)/gi)) {
    amounts.add(`${Number(m[1])}:${canonicalCurrency(m[2])}`);
  }
  for (const m of scan.matchAll(/(?:金额|退款金额|订单金额|amount|refund\s+amount)\s*[:=]?\s*(\d+(?:\.\d+)?)/gi)) {
    amounts.add(`${Number(m[1])}:any`);
  }
  for (const m of scan.matchAll(/(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?/g)) {
    dates.add(`${m[1]}-${String(Number(m[2])).padStart(2, '0')}-${String(Number(m[3])).padStart(2, '0')}`);
  }
  for (const m of scan.matchAll(/(\d{1,2})月(\d{1,2})日/g)) {
    dates.add(`${String(Number(m[1])).padStart(2, '0')}-${String(Number(m[2])).padStart(2, '0')}`);
  }
  for (const m of scan.matchAll(/(\d+)\s*(件|个|套|盒|箱|只|双|pcs|pieces?|units?|items?)/gi)) {
    const unit = normalizeComparable(m[2]).replace(/s$/, '');
    quantities.add(`${Number(m[1])}:${unit}`);
  }
  for (const m of scan.matchAll(
    /(已签收|已发货|已退款|已补发|已取消|待发货|运输中|派送中|丢件|破损|损坏|缺件|少件|错发|未收到|未发货|已收到|delivered|shipped|refunded|replaced|cancelled|canceled|pending|in\s+transit|out\s+for\s+delivery|damaged|defective|not\s+received|missing\s+item|wrong\s+item)/gi,
  )) {
    statuses.add(normalizeComparable(m[1]));
  }
  return { orderIds, amounts, dates, quantities, statuses };
}

function factTokenMatches(needle: string, evidence: Set<string>, anySet?: Set<string>): boolean {
  if (evidence.has(needle)) return true;
  if (anySet && needle.endsWith(':any')) {
    const num = needle.slice(0, needle.lastIndexOf(':'));
    return [...anySet].some((item) => item.startsWith(`${num}:`));
  }
  if (anySet && anySet.has(`${needle.split(':')[0]}:any`)) return true;
  return false;
}

function candidateScriptStats(text: string): { han: number; latin: number; kana: number; hangul: number } {
  const han = (text.match(/\p{Script=Han}/gu) ?? []).length;
  const latin = (text.match(/\p{Script=Latin}/gu) ?? []).length;
  const kana = (text.match(/[\p{Script=Hiragana}\p{Script=Katakana}]/gu) ?? []).length;
  const hangul = (text.match(/\p{Script=Hangul}/gu) ?? []).length;
  return { han, latin, kana, hangul };
}

function languageScriptMismatch(candidate: string, code: string | undefined): boolean {
  if (!code) return false;
  const stats = candidateScriptStats(candidate);
  if (code === 'en' || code === 'fr' || code === 'de' || code === 'es') {
    if (stats.latin < 8) return true;
    if ((stats.han + stats.kana + stats.hangul) >= 8 && stats.han + stats.kana + stats.hangul >= stats.latin * 0.5) {
      return true;
    }
    return false;
  }
  if (code === 'zh') {
    if (stats.han === 0) return true;
    return stats.han < 5 && stats.latin >= 10;
  }
  if (code === 'ja') {
    return stats.kana === 0;
  }
  if (code === 'ko') {
    return stats.hangul === 0;
  }
  return false;
}

/** 与 B07 同口径：word→english_word，hanzi→hanzi，character→character。 */
export function countBuyerReplyBoundaryLength(text: string, unit: BuyerReplyWordLimitUnit): number {
  const b07Unit = unit === 'word' ? 'english_word' : unit;
  return measureDeliverableLength(String(text ?? ''), b07Unit);
}

/** 纯函数候选校验：不改入参、可重复调用。 */
export function validateBuyerReplyCandidate(
  candidateText: string,
  boundary: BuyerReplyBoundary,
  combinedInput: string = '',
): BuyerReplyCandidateCheck {
  const candidate = String(candidateText ?? '');
  const reasons: string[] = [];
  const details: string[] = [];
  const addReason = (code: string, detail?: string): void => {
    if (!reasons.includes(code)) reasons.push(code);
    if (detail && details.length < 12) details.push(`${code}: ${detail}`);
  };

  const missing = missingStructureSections(candidate);
  if (missing.length > 0) addReason('missing_structure', `missing sections: ${missing.join(', ')}`);

  // 1) option_as_executed：可讨论方案写成已执行（除非同 action 在 completedFacts 有本次输入明确依据）。
  const completedActions = new Set(boundary.completedFacts.map((item) => canonicalAction(item.action)));
  const completionMatches = collectCompletionMatches(candidate);
  for (const match of completionMatches) {
    if (!completedActions.has(match.action)) {
      addReason('option_as_executed', `executed wording without completedFacts support: ${match.raw}`);
    }
  }

  // 2) forbidden_promise：对 forbiddenPromises 对象正面承诺；否定/保留不误伤。
  const clauses = candidate.split(/[\n\r。!?！？;；]+/).filter((clause) => clause.trim().length > 0);
  for (const forbidden of boundary.forbiddenPromises) {
    for (const clause of clauses) {
      if (clauseHasPositivePromise(clause, forbidden.text)) {
        addReason('forbidden_promise', `positive promise for forbidden item: ${forbidden.text}`);
        break;
      }
    }
  }

  // 3) unsupported_fact：订单号/金额/日期/状态/数量必须能在本次 combined/facts 找到依据。
  const evidenceParts: string[] = [String(combinedInput ?? '')];
  for (const fact of boundary.facts) evidenceParts.push(fact.quote, fact.text);
  for (const fact of boundary.completedFacts) evidenceParts.push(fact.quote);
  if (boundary.recipient) evidenceParts.push(boundary.recipient.quote);
  if (boundary.language) evidenceParts.push(boundary.language.quote);
  if (boundary.wordLimit) evidenceParts.push(boundary.wordLimit.quote);
  for (const option of boundary.allowedOptions) evidenceParts.push(option.quote);
  for (const forbidden of boundary.forbiddenPromises) evidenceParts.push(forbidden.quote);
  const evidenceText = evidenceParts.filter((part) => part.length > 0).join('\n');
  const evidence = extractFactTokenSets(evidenceText);
  const candSets = extractFactTokenSets(candidate);
  const candidateScan = normalizeWidthPreserve(candidate);
  const completionRanges = completionMatches.map((item) => ({ start: item.index, end: item.end }));

  for (const id of candSets.orderIds) {
    if (!factTokenMatches(id, evidence.orderIds) && !normalizeComparable(evidenceText).includes(id)) {
      addReason('unsupported_fact', `unsupported order id: ${id}`);
    }
  }
  for (const amount of candSets.amounts) {
    if (!factTokenMatches(amount, evidence.amounts)) {
      addReason('unsupported_fact', `unsupported amount: ${amount}`);
    }
  }
  for (const date of candSets.dates) {
    if (!factTokenMatches(date, evidence.dates) && !normalizeComparable(evidenceText).includes(date)) {
      addReason('unsupported_fact', `unsupported date: ${date}`);
    }
  }
  for (const quantity of candSets.quantities) {
    if (!factTokenMatches(quantity, evidence.quantities)) {
      addReason('unsupported_fact', `unsupported quantity: ${quantity}`);
    }
  }
  const statusRe =
    /(已签收|已发货|已退款|已补发|已取消|待发货|运输中|派送中|丢件|破损|损坏|缺件|少件|错发|未收到|未发货|已收到|delivered|shipped|refunded|replaced|cancelled|canceled|pending|in\s+transit|out\s+for\s+delivery|damaged|defective|not\s+received|missing\s+item|wrong\s+item)/gi;
  for (const m of candidateScan.matchAll(statusRe)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    const before = candidateScan.slice(Math.max(0, start - 24), start);
    const hasStatusLabel = /(?:物流状态|订单状态|状态|status|tracking(?:\s+status)?)\s*[:=]\s*$/i.test(before);
    // 普通执行态措辞由 option_as_executed 处理；显式状态字段仍按事实 token 校验。
    if (overlaps(completionRanges, start, end) && !hasStatusLabel) continue;
    const token = normalizeComparable(m[1]);
    if (!evidence.statuses.has(token) && !normalizeComparable(evidenceText).includes(token)) {
      addReason('unsupported_fact', `unsupported status: ${m[1]}`);
    }
  }

  // 4) word_limit_exceeded：按显式单位计数，不换算、不放宽。
  if (boundary.wordLimit) {
    const actual = countBuyerReplyBoundaryLength(candidate, boundary.wordLimit.unit);
    if (actual > boundary.wordLimit.value) {
      addReason('word_limit_exceeded', `limit ${boundary.wordLimit.value} ${boundary.wordLimit.unit}, actual ${actual}`);
    }
  }

  // 5) language_mismatch：已知语言标签映射到可判定脚本；未知标签不误阻断。
  if (boundary.language) {
    const code = languageCodeOf(boundary.language.value);
    if (languageScriptMismatch(candidate, code)) {
      addReason('language_mismatch', `candidate script does not match ${boundary.language.value}`);
    }
  }

  return {
    passed: reasons.length === 0,
    blocked: reasons.length > 0,
    reasonCodes: reasons,
    ...(details.length > 0 ? { details } : {}),
  };
}

/** 把候选校验结果写入 boundary.candidateCheck（不修改入参，纯函数可重复）。 */
export function withBuyerReplyCandidateCheck(
  boundary: BuyerReplyBoundary,
  candidateText: string,
  combinedInput: string,
): BuyerReplyBoundary {
  const validation = validateBuyerReplyCandidate(candidateText, boundary, combinedInput);
  return {
    ...boundary,
    sourceFields: [...boundary.sourceFields],
    recipient: boundary.recipient ? { ...boundary.recipient } : null,
    facts: boundary.facts.map((item) => ({ ...item })),
    allowedOptions: boundary.allowedOptions.map((item) => ({ ...item })),
    forbiddenPromises: boundary.forbiddenPromises.map((item) => ({ ...item })),
    language: boundary.language ? { ...boundary.language } : null,
    wordLimit: boundary.wordLimit ? { ...boundary.wordLimit } : null,
    completedFacts: boundary.completedFacts.map((item) => ({ ...item })),
    gaps: boundary.gaps.map((item) => ({ ...item })),
    candidateCheck: {
      passed: validation.passed,
      blocked: validation.blocked,
      reasonCodes: [...validation.reasonCodes],
      ...(validation.details && validation.details.length > 0 ? { details: [...validation.details] } : {}),
    },
  };
}

export { collectAdReviewInput };