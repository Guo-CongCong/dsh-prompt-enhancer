import { createHash } from 'node:crypto';

/** 稳定哈希，用于幂等键与会话标识脱敏 */
export function sha256(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

export function shortHash(input: string, len = 16): string {
  return sha256(input).slice(0, len);
}

export function estimateTokens(text: string): number {
  const cjk = (text.match(/[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? []).length;
  const rest = text.replace(/[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g, ' ');
  const words = rest.split(/\s+/).filter(Boolean).length;
  return Math.ceil(cjk + words * 1.35);
}

export function detectLanguage(text: string): 'zh' | 'en' | 'mixed' {
  const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latin = (text.match(/[A-Za-z]/g) ?? []).length;
  if (cjk === 0 && latin > 0) return 'en';
  if (cjk > 0 && latin > cjk * 1.5) return 'mixed';
  return 'zh';
}

export function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

export function stripTrailingSpaces(text: string): string {
  return text
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n');
}

/** 去掉首尾空白但不动内部缩进与围栏，避免破坏代码块 */
export function trimOuter(text: string): string {
  return text.replace(/^\s*\n/, '').replace(/\s+$/, '');
}

export function countFences(text: string): number {
  return (text.match(/^\s*```/gm) ?? []).length;
}

export function fencesBalanced(text: string): boolean {
  return countFences(text) % 2 === 0;
}

type GraphemeSegmenter = { segment(input: string): Iterable<{ segment: string; index: number }> };
const SegmenterCtor = (Intl as unknown as { Segmenter?: new (locale?: string, options?: { granularity: string }) => GraphemeSegmenter }).Segmenter;
const GRAPHEME_SEGMENTER: GraphemeSegmenter | null = SegmenterCtor
  ? new SegmenterCtor(undefined, { granularity: 'grapheme' })
  : null;

export interface GraphemePiece {
  segment: string;
  index: number;
}

/** 按 Unicode 字素簇切分；旧运行时退回按码点切分，绝不按 UTF-16 code unit 切断代理对。 */
export function graphemeSegments(text: string): GraphemePiece[] {
  const value = String(text ?? '');
  if (value.length === 0) return [];
  if (GRAPHEME_SEGMENTER) {
    return Array.from(GRAPHEME_SEGMENTER.segment(value), (item) => ({ segment: item.segment, index: item.index }));
  }
  const out: GraphemePiece[] = [];
  let index = 0;
  for (const segment of Array.from(value)) {
    out.push({ segment, index });
    index += segment.length;
  }
  return out;
}

export function graphemeLength(text: string): number {
  return graphemeSegments(text).length;
}

export function sliceGraphemes(text: string, max: number): string {
  const value = String(text ?? '');
  if (max <= 0) return '';
  const pieces = graphemeSegments(value);
  if (pieces.length <= max) return value;
  return pieces.slice(0, max).map((piece) => piece.segment).join('');
}

export function truncateGrapheme(text: string, max: number, ellipsis = '…'): string {
  const value = String(text ?? '');
  if (max <= 0) return '';
  if (graphemeLength(value) <= max) return value;
  return `${sliceGraphemes(value, max)}${ellipsis}`;
}

export function firstLine(text: string, max = 80): string {
  const line = text.split(/\r\n?|\n/).find((item) => item.trim().length > 0) ?? '';
  return graphemeLength(line) > max ? `${sliceGraphemes(line, max)}…` : line;
}

export function truncate(text: string, max: number): string {
  return truncateGrapheme(text, max);
}

export interface TextSearchView {
  /** 原始文本，逐字不动（含 CRLF、编号、全角、emoji/组合字符） */
  raw: string;
  /** 独立搜索视图：统一换行、全角 ASCII/空格折半角，不改 raw */
  search: string;
  /** search 的 UTF-16 边界索引 -> raw 的 UTF-16 偏移；长度 = search.length + 1 */
  boundaryToRaw: number[];
}

/** 建立与原文分离的规范搜索视图，并保留逐边界回原偏移映射。 */
export function buildSearchView(rawText: string): TextSearchView {
  const raw = String(rawText ?? '');
  const parts: string[] = [];
  const boundaryToRaw: number[] = [];
  let i = 0;
  while (i < raw.length) {
    const code = raw.charCodeAt(i);
    if (code === 0x0d) {
      const step = raw.charCodeAt(i + 1) === 0x0a ? 2 : 1;
      boundaryToRaw.push(i);
      parts.push('\n');
      i += step;
      continue;
    }
    const cp = raw.codePointAt(i) ?? code;
    const ch = String.fromCodePoint(cp);
    let out = ch;
    if (cp === 0x3000) out = ' ';
    else if (cp >= 0xff01 && cp <= 0xff5e) out = String.fromCodePoint(cp - 0xfee0);
    for (let unit = 0; unit < out.length; unit += 1) {
      boundaryToRaw.push(i);
      parts.push(out[unit]);
    }
    i += ch.length;
  }
  boundaryToRaw.push(raw.length);
  return { raw, search: parts.join(''), boundaryToRaw };
}

export function mapSearchRangeToRaw(view: TextSearchView, start: number, end: number): { start: number; end: number } {
  const clamp = (value: number) => Math.max(0, Math.min(view.boundaryToRaw.length - 1, value));
  return {
    start: view.boundaryToRaw[clamp(start)] ?? 0,
    end: view.boundaryToRaw[clamp(end)] ?? view.raw.length,
  };
}

export interface RawSearchRange {
  start: number;
  end: number;
  viewStart: number;
  viewEnd: number;
}

/** 在规范视图里查找，再映射回原文区间，供高亮原文使用。 */
export function findRawRanges(rawText: string, query: string): RawSearchRange[] {
  const view = buildSearchView(rawText);
  const needle = buildSearchView(query).search;
  if (needle.length === 0) return [];
  const out: RawSearchRange[] = [];
  let from = 0;
  while (from <= view.search.length - needle.length) {
    const at = view.search.indexOf(needle, from);
    if (at < 0) break;
    const mapped = mapSearchRangeToRaw(view, at, at + needle.length);
    out.push({ ...mapped, viewStart: at, viewEnd: at + needle.length });
    from = at + Math.max(1, needle.length);
  }
  return out;
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'were', 'have', 'has',
  'you', 'your', 'can', 'will', 'would', 'should', 'could', 'not', 'but', 'all', 'any',
  '一个', '这个', '那个', '我们', '你们', '他们', '可以', '需要', '如何', '什么', '怎么',
  '帮我', '我的', '一下', '现在', '就是', '还是', '如果', '因为', '所以', '然后',
]);

/** 事实型 token：数字、版本号、标识符、引号内字面量、日期。守卫的事实零新增判定基于此集合。 */
export function factTokens(text: string): string[] {
  const out = new Set<string>();
  const patterns: RegExp[] = [
    /(?<![\w.])\d+(?:\.\d+){0,3}%?(?![\w.])/g,
    /\b[A-Za-z][A-Za-z0-9_]*[-_/][A-Za-z0-9_./-]{1,}\b/g,
    /\b[A-Z][A-Za-z0-9]{2,}\b/g,
    /\b[a-z]+[A-Z][A-Za-z0-9]*\b/g,
    /\bv\d+(?:\.\d+){1,3}\b/g,
    /\b\d{4}[-/年]\d{1,2}(?:[-/月]\d{1,2})?\b/g,
  ];
  for (const re of patterns) {
    for (const m of text.matchAll(re)) {
      const token = m[0].trim();
      if (token.length >= 2 && !STOPWORDS.has(token.toLowerCase())) out.add(token);
    }
  }
  for (const m of text.matchAll(/["“”'‘’「」]([^"“”'‘’「」\n]{2,40})["“”'‘’「」]/g)) {
    const inner = (m[1] ?? '').trim();
    if (inner.length >= 2) out.add(inner);
  }
  return [...out];
}

/** 意图锚点：比事实 token 更宽，包含中文二字词，用于检测“任务意图是否被保留” */
export function intentAnchors(text: string): string[] {
  const out = new Set<string>(factTokens(text));
  for (const m of text.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const run = m[0];
    for (let i = 0; i + 2 <= run.length; i += 1) {
      const bigram = run.slice(i, i + 2);
      if (!STOPWORDS.has(bigram)) out.add(bigram);
    }
  }
  for (const m of text.matchAll(/\b[A-Za-z][A-Za-z0-9_.-]{2,}\b/g)) {
    const word = m[0];
    if (!STOPWORDS.has(word.toLowerCase())) out.add(word);
  }
  return [...out];
}

export function containsAll(haystack: string, needles: readonly string[]): string[] {
  return needles.filter((needle) => !haystack.includes(needle));
}

export function uniq<T>(items: readonly T[]): T[] {
  return [...new Set(items)];
}

/** 简易 glob：支持 * 与 **，用于 disablePaths */
export function matchGlob(path: string, pattern: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\u0000')
    .replace(/\*/g, '[^/]*')
    .replace(/\u0000/g, '.*');
  return new RegExp(`^${escaped}$`, 'i').test(path.replace(/\\/g, '/'));
}

export function normalizePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+$/, '');
}

export function isAbsolutePath(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path);
}
