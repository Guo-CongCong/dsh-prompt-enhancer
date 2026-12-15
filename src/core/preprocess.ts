import { detectLanguage, estimateTokens, fencesBalanced, normalizeNewlines, trimOuter } from './text.js';
import type { Language } from '../types.js';

export interface SensitiveHit {
  kind: 'api_key' | 'private_key' | 'credential' | 'private_network' | 'internal_host';
  /** 只记录类型与位置，不记录命中内容本身 */
  index: number;
}

export interface PreprocessResult {
  text: string;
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

export function preprocess(raw: string, maxInputChars: number): PreprocessResult {
  const text = trimOuter(normalizeNewlines(raw));
  const hits: SensitiveHit[] = [];
  for (const { kind, re } of SENSITIVE_PATTERNS) {
    const global = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
    for (const m of text.matchAll(global)) {
      hits.push({ kind, index: m.index ?? 0 });
    }
  }

  const compactLength = text.replace(/\s+/g, '').length;
  const lineCount = text.length === 0 ? 0 : text.split('\n').length;

  return {
    text,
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
