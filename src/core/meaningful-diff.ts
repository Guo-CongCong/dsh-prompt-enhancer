import type { ContentIssue, RefineDelta, RefineDeltaItem } from '../types.js';
import { diffLines, inlineSegments, type DiffSegment } from './diff.js';
import type { DeliveryCheckItem } from './guard.js';
import type { KeyRequirementHard, KeyRequirements } from './key-requirements.js';

export type MeaningfulDiffClass = 'amount' | 'negation' | 'date' | 'object' | 'unit';
export type MeaningfulDiffCompareBase = 'source' | 'refineBase';
export type MeaningfulDiffSentenceOp = 'equal' | 'replace' | 'add' | 'remove';

export const MEANINGFUL_DIFF_PRIORITY: MeaningfulDiffClass[] = [
  'amount',
  'negation',
  'date',
  'object',
  'unit',
];

export interface MeaningfulDiffEvidence {
  beforeQuote: string;
  afterQuote: string;
  requirementId?: string;
}

export interface MeaningfulDiffRiskItem {
  id: string;
  class: MeaningfulDiffClass;
  source: 'semantic';
  title: string;
  before: string;
  after: string;
  evidence: MeaningfulDiffEvidence;
  verified: boolean;
}

export interface MeaningfulDiffGuardedItem {
  id: string;
  source: 'deliveryCheck' | 'contentIssues' | 'delta';
  kind: string;
  title: string;
  evidence: string;
  verified: boolean;
  detail?: string;
}

export interface MeaningfulDiffInline {
  before: DiffSegment[];
  after: DiffSegment[];
}

export interface MeaningfulDiffSentenceChange {
  id: string;
  op: MeaningfulDiffSentenceOp;
  before: string | null;
  after: string | null;
  beforeQuote: string | null;
  afterQuote: string | null;
  beforeStart: number | null;
  beforeEnd: number | null;
  afterStart: number | null;
  afterEnd: number | null;
  segments: MeaningfulDiffInline | null;
  riskIds: string[];
  riskClasses: MeaningfulDiffClass[];
  verified: boolean;
}

export interface MeaningfulDiff {
  schemaVersion: 1;
  originalText: string;
  compareBase: MeaningfulDiffCompareBase;
  priority: MeaningfulDiffClass[];
  riskItems: MeaningfulDiffRiskItem[];
  guardedItems: MeaningfulDiffGuardedItem[];
  sentenceChanges: MeaningfulDiffSentenceChange[];
  unverified: boolean;
}

type HardRequirementLike = Pick<KeyRequirementHard, 'id' | 'label' | 'text' | 'source'> & {
  object?: unknown;
  scope?: unknown;
};

export interface BuildMeaningfulDiffInput {
  sourceText?: string;
  changeOriginal?: string;
  finalText?: string;
  compareBase?: MeaningfulDiffCompareBase;
  keyRequirements?: Pick<KeyRequirements, 'hardRequirements'> | null;
  deliveryCheck?: { items?: DeliveryCheckItem[] } | null;
  contentIssues?: ContentIssue[] | null;
  delta?: Pick<RefineDelta, 'items'> | null;
}

interface SentenceUnit {
  text: string;
  start: number;
  end: number;
}

interface TokenMatch {
  raw: string;
  norm: string;
  start: number;
  end: number;
}

interface ProtectedObject {
  id: string;
  value: string;
}

interface SentencePair {
  op: MeaningfulDiffSentenceOp;
  beforeUnit: SentenceUnit | null;
  afterUnit: SentenceUnit | null;
}

interface RiskCandidate {
  class: MeaningfulDiffClass;
  pairIndex: number;
  source: 'semantic';
  title: string;
  before: string;
  after: string;
  beforeQuote: string;
  afterQuote: string;
  requirementId?: string;
}

const CLASS_TITLES: Record<MeaningfulDiffClass, string> = {
  amount: '金额/数值变化',
  negation: '否定方向变化',
  date: '日期/时间变化',
  object: '受保护对象缺失或替换',
  unit: '单位/计量变化',
};

function toHalfwidth(value: string): string {
  return value.replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
}

function normalizeAmountToken(raw: string): string {
  let text = toHalfwidth(raw).toLowerCase().replace(/\s+/g, '').replace(/,/g, '');
  let threshold = '';
  const thresholdPatterns: Array<[RegExp, string]> = [
    [/^(?:不低于|不少于|不小于|大于等于|至少|atleast|minimum|min)/, 'min'],
    [/^(?:不超过|不大于|小于等于|最多|atmost|nomorethan|maximum|max)/, 'max'],
    [/^(?:大于|超过|高于|>|>=)/, 'gt'],
    [/^(?:小于|低于|少于|<|<=)/, 'lt'],
    [/^(?:上限)/, 'max'],
    [/^(?:下限)/, 'min'],
  ];
  for (const [pattern, label] of thresholdPatterns) {
    if (pattern.test(text)) {
      threshold = label;
      text = text.replace(pattern, '');
      break;
    }
  }
  text = text
    .replace(/人民币|rmb|cny|元|块/g, 'cny')
    .replace(/\$|usd/g, 'usd')
    .replace(/€|eur|欧元/g, 'eur')
    .replace(/£|gbp|英镑/g, 'gbp')
    .replace(/¥|￥/g, 'cny')
    .replace(/日元|jpy/g, 'jpy')
    .replace(/港元|hkd/g, 'hkd')
    .replace(/百分之/g, '%')
    .replace(/[％%]|percent/g, '%');
  return `${threshold}|${text}`;
}

function normalizeDateToken(raw: string): string {
  let text = toHalfwidth(raw).toLowerCase().replace(/\s+/g, '');
  text = text.replace(/[年月]/g, '-').replace(/[日号]/g, '').replace(/[./]/g, '-').replace(/-+/g, '-');
  text = text.replace(/^-+|-+$/g, '');
  const ymd = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text);
  if (ymd) return `${ymd[1]}-${Number(ymd[2])}-${Number(ymd[3])}`;
  const md = /^(\d{1,2})-(\d{1,2})$/.exec(text);
  if (md) return `${Number(md[1])}-${Number(md[2])}`;
  return text;
}

function normalizeUnitToken(raw: string): string {
  const text = toHalfwidth(raw).toLowerCase().replace(/\s+/g, '').replace(/,/g, '');
  return text
    .replace(/千克|公斤|kg/g, 'kg')
    .replace(/厘米|cm/g, 'cm')
    .replace(/毫米|mm/g, 'mm')
    .replace(/千米|公里|km/g, 'km')
    .replace(/小时|hours?|hrs?/g, 'h')
    .replace(/分钟|minutes?|mins?/g, 'min')
    .replace(/秒钟|seconds?|secs?/g, 's')
    .replace(/汉字|个字符|字符/g, '字')
    .replace(/英文单词|单词/g, '词')
    .replace(/pages?/g, '页')
    .replace(/lbs?|磅/g, 'lb')
    .replace(/inches?|inch/g, 'inch')
    .replace(/feet|ft/g, 'ft')
    .replace(/liters?|litres?|升/g, 'l')
    .replace(/毫升|ml/g, 'ml');
}

const AMOUNT_PATTERNS: Array<{ re: RegExp; norm: (raw: string) => string }> = [
  {
    re: /(?:[$¥￥€£₹]|\b(?:USD|CNY|RMB|EUR|GBP|JPY|HKD)\b)\s*\d[\d,]*(?:\.\d+)?(?:\s*(?:万|亿|k|m|billion|million|thousand))?/gi,
    norm: normalizeAmountToken,
  },
  {
    re: /\d[\d,]*(?:\.\d+)?\s*(?:%|％|元|块|万元|亿元|美元|欧元|英镑|日元|港元|人民币|RMB|CNY|USD|EUR|GBP|JPY|HKD)/gi,
    norm: normalizeAmountToken,
  },
  {
    re: /百分之[零一二两三四五六七八九十百千万亿点\d]+/g,
    norm: normalizeAmountToken,
  },
  {
    re: /(?:至少|最多|不低于|不超过|不少于|不大于|不小于|大于等于|小于等于|大于|小于|超过|低于|高于|上限|下限|最少|≥|≤|>=|<=|>|<|\bat\s+least\b|\bat\s+most\b|\bno\s+more\s+than\b|\bno\s+less\s+than\b|\bminimum\b|\bmaximum\b|\bmin\b|\bmax\b)\s*[$¥￥€£]?\s*\d[\d,]*(?:\.\d+)?(?:\s*(?:%|％|元|美元|欧元|英镑|日元|港元|k|m))?/gi,
    norm: normalizeAmountToken,
  },
];

const DATE_PATTERNS: Array<{ re: RegExp; norm: (raw: string) => string }> = [
  { re: /\b\d{4}[-/.]\d{1,2}(?:[-/.]\d{1,2})?\b/g, norm: normalizeDateToken },
  { re: /\d{4}\s*年(?:\s*\d{1,2}\s*月(?:\s*\d{1,2}\s*[日号])?)?/g, norm: normalizeDateToken },
  { re: /\d{1,2}\s*月\s*\d{1,2}\s*[日号]?/g, norm: normalizeDateToken },
  { re: /\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/g, norm: normalizeDateToken },
  { re: /\b\d{1,2}:\d{2}\s*(?:[-–—~至到]\s*\d{1,2}:\d{2})?\b/g, norm: normalizeDateToken },
  {
    re: /\d{1,2}\s*[点时]\s*(?:半|\d{1,2}\s*分?)?(?:\s*[-–—~至到]\s*\d{1,2}\s*[点时]\s*(?:半|\d{1,2}\s*分?)?)?/g,
    norm: normalizeDateToken,
  },
  {
    re: /(?:今天|明天|昨天|后天|前天|本周|上周|下周|本月|上月|下月|本季度|上季度|下季度|今年|去年|明年|年初|年底|月末|月初|周末|工作日|节假日|春节|元旦|国庆|中秋)(?:[一二三四五六日天])?(?:内|前|后|之前|之后|左右)?/g,
    norm: normalizeDateToken,
  },
  { re: /\d+\s*(?:天|日|周|星期|个月|月|年)\s*(?:内|以内|之内|后|之前|前)/g, norm: normalizeDateToken },
  { re: /(?:周|星期)[一二三四五六日天]/g, norm: normalizeDateToken },
  { re: /\bQ[1-4]\b/gi, norm: normalizeDateToken },
  { re: /[一二三四1-4]\s*季度/g, norm: normalizeDateToken },
  {
    re: /\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{1,2}(?:,?\s*\d{4})?\b/gi,
    norm: normalizeDateToken,
  },
  {
    re: /\b(?:today|tomorrow|yesterday|tonight|this\s+week|next\s+week|last\s+week|this\s+month|next\s+month|last\s+month|this\s+quarter|next\s+quarter|this\s+year|next\s+year|weekend|weekday)\b/gi,
    norm: normalizeDateToken,
  },
  {
    re: /\b(?:Mon|Tues?|Wed(?:nes)?|Thu(?:rs)?|Fri|Sat(?:ur)?|Sun)(?:day)?\b/gi,
    norm: normalizeDateToken,
  },
  { re: /\b(?:within|in|after)\s+\d+\s*(?:day|week|month|year)s?\b/gi, norm: normalizeDateToken },
];

const UNIT_PATTERNS: Array<{ re: RegExp; norm: (raw: string) => string }> = [
  {
    re: /(?:\d[\d,]*(?:\.\d+)?|[一二两三四五六七八九十百千万半]+)\s*(?:个?字符|汉字|字|英文单词|单词|词|页|行|段|篇|条|项|次|份|张|套|台|件|人|名|位|小时|分钟|秒钟|秒|天|日|周|星期|个月|月|年|千克|公斤|kg|克|g|斤|吨|磅|lbs?|厘米|cm|毫米|mm|米|m|千米|公里|km|英寸|inches?|inch|英尺|ft|feet|平方(?:米|英尺)|立方米|升|liters?|litres?|毫升|ml|加仑|gallons?|GB|MB|KB|TB|瓦|W|kW|mAh|V|A)(?![A-Za-z])/gi,
    norm: normalizeUnitToken,
  },
];

const NEGATION_PATTERNS: Array<{ re: RegExp; norm: (raw: string) => string }> = [
  {
    re: /(?:不得|不能|不要|不可|不应|不准|严禁|禁止|切勿|请勿|不允许|不支持|不承诺|不默认|不再|不写|不附|不添加|不自行|不改写|不覆盖|不增删|不额外|不机械|不编造|不追加|不猜|不改变|不新增|不含|不包括|勿|未(?!来|必|知|婚|成年|央|名|卜|遂|尝|免|酣)|(?<![特分区别类级性识差告个离辨鉴派])别(?:再|用|忘|把|让|给|急|想|去|碰|动|改|删|加|写|提|说|做|拿|带|发|附|覆盖|修改|更改|删除|添加|增加))/g,
    norm: () => 'prohibit',
  },
  { re: /(?:无需|无须|不必|不用|避免)/g, norm: () => 'avoid' },
  {
    re: /\b(?:no|not|never|without|avoid|do\s+not|don't|must\s+not|shall\s+not|should\s+not|cannot|can't|won't)\b/gi,
    norm: () => 'english-no',
  },
];

function collectTokenMatches(
  text: string,
  patterns: Array<{ re: RegExp; norm: (raw: string) => string }>,
): TokenMatch[] {
  if (typeof text !== 'string' || text.length === 0) return [];
  const rawMatches: TokenMatch[] = [];
  for (const pattern of patterns) {
    const flags = pattern.re.flags.includes('g') ? pattern.re.flags : `${pattern.re.flags}g`;
    const re = new RegExp(pattern.re.source, flags);
    for (const match of text.matchAll(re)) {
      const raw = match[0];
      if (!raw || match.index === undefined) continue;
      const norm = pattern.norm(raw);
      if (!norm) continue;
      rawMatches.push({ raw, norm, start: match.index, end: match.index + raw.length });
    }
  }
  rawMatches.sort((left, right) => left.start - right.start || right.raw.length - left.raw.length);
  const selected: TokenMatch[] = [];
  for (const candidate of rawMatches) {
    if (selected.some((item) => candidate.start < item.end && candidate.end > item.start)) continue;
    selected.push(candidate);
  }
  return selected.sort((left, right) => left.start - right.start);
}

function diffTokenMatches(
  before: TokenMatch[],
  after: TokenMatch[],
): { changed: boolean; removed: TokenMatch[]; added: TokenMatch[] } {
  const beforeByNorm = new Map<string, TokenMatch[]>();
  const afterByNorm = new Map<string, TokenMatch[]>();
  for (const item of before) {
    const list = beforeByNorm.get(item.norm) ?? [];
    list.push(item);
    beforeByNorm.set(item.norm, list);
  }
  for (const item of after) {
    const list = afterByNorm.get(item.norm) ?? [];
    list.push(item);
    afterByNorm.set(item.norm, list);
  }
  const keys = new Set([...beforeByNorm.keys(), ...afterByNorm.keys()]);
  const removed: TokenMatch[] = [];
  const added: TokenMatch[] = [];
  for (const key of keys) {
    const beforeList = beforeByNorm.get(key) ?? [];
    const afterList = afterByNorm.get(key) ?? [];
    if (beforeList.length > afterList.length) removed.push(...beforeList.slice(afterList.length));
    if (afterList.length > beforeList.length) added.push(...afterList.slice(beforeList.length));
  }
  return { changed: removed.length > 0 || added.length > 0, removed, added };
}

function collectProtectedObjects(
  keyRequirements?: Pick<KeyRequirements, 'hardRequirements'> | null,
): ProtectedObject[] {
  const out: ProtectedObject[] = [];
  const seen = new Set<string>();
  const clean = (value: unknown): string => {
    if (typeof value !== 'string') return '';
    let text = value.trim().replace(/[。；;！？!?，,]+$/u, '').trim();
    text = text
      .replace(
        /^(?:必须|务必|需要|应当|应该|请|要|不得|不能|不要|禁止|严禁|保留|保持|包含|包括|列出|提供|输出|使用|采用|遵守|确保|只|仅|不(?!要|得|能))+[\s:：]*/u,
        '',
      )
      .trim()
      .replace(/[。；;！？!?，,]+$/u, '')
      .trim();
    return text;
  };
  const add = (id: string, value: unknown): void => {
    const trimmed = clean(value);
    if (trimmed.length < 2 || trimmed === '整句' || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push({ id, value: trimmed });
  };
  const hard = Array.isArray(keyRequirements?.hardRequirements)
    ? (keyRequirements!.hardRequirements as HardRequirementLike[])
    : [];
  for (const item of hard) {
    const id = typeof item?.id === 'string' && item.id.length > 0 ? item.id : 'hard';
    add(id, item?.object);
    add(id, item?.scope);
    const label = typeof item?.label === 'string' ? item.label : '';
    const labelParts = label
      .split(/\s*(?:·|•|\|)\s*/)
      .map((part) => part.trim())
      .filter((part) => part.length > 0 && !/^[。；;！？!?，,]+$/.test(part));
    if (labelParts.length >= 2) {
      add(id, labelParts.slice(1).join(' · '));
    }
    if (labelParts.length === 1 && label.length > 0 && label !== item?.text) {
      add(id, labelParts[0]);
    }
    const text = typeof item?.text === 'string' ? item.text.trim() : '';
    if (labelParts.length === 0 && text.length > 0) {
      add(id, text);
    }
  }
  return out;
}

function splitSentencesWithOffsets(text: string): SentenceUnit[] {
  const out: SentenceUnit[] = [];
  if (typeof text !== 'string' || text.length === 0) return out;
  let start = -1;
  const flush = (rawEnd: number): void => {
    if (start < 0) return;
    let s = start;
    let e = rawEnd;
    while (s < e && /\s/.test(text[s]!)) s += 1;
    while (e > s && /\s/.test(text[e - 1]!)) e -= 1;
    if (e > s) out.push({ text: text.slice(s, e), start: s, end: e });
    start = -1;
  };
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]!;
    if (start < 0 && !/\s/.test(ch)) start = index;
    if (start < 0) continue;
    if (ch === '\n') {
      flush(index);
      continue;
    }
    if ('。！？；!?;'.includes(ch)) {
      let end = index + 1;
      while (end < text.length && /[。！？；!?;”’"')）】\]]/.test(text[end]!)) end += 1;
      flush(end);
      index = end - 1;
      continue;
    }
    if (ch === '.') {
      const prev = text[index - 1] ?? '';
      const next = text[index + 1];
      const decimal = /\d/.test(prev) && next !== undefined && /\d/.test(next);
      if (!decimal && (next === undefined || /\s/.test(next) || /["'”’）)\]]/.test(next))) {
        let end = index + 1;
        while (end < text.length && /["'”’）)\]]/.test(text[end]!)) end += 1;
        flush(end);
        index = end - 1;
      }
    }
  }
  if (start >= 0) flush(text.length);
  out.forEach((unit, index) => {
    unit.text = text.slice(unit.start, unit.end);
    if (index < 0) unit.start = unit.end;
  });
  return out;
}

function pairSentences(beforeText: string, afterText: string): SentencePair[] {
  const beforeUnits = splitSentencesWithOffsets(beforeText);
  const afterUnits = splitSentencesWithOffsets(afterText);
  if (beforeUnits.length === 0 && afterUnits.length === 0) return [];

  const buildPairs = (lines: Array<{ op: 'equal' | 'add' | 'remove'; text: string }>): SentencePair[] => {
    const raw: Array<{ op: 'equal' | 'add' | 'remove'; beforeUnit: SentenceUnit | null; afterUnit: SentenceUnit | null }> = [];
    let bi = 0;
    let ai = 0;
    for (const line of lines) {
      if (line.op === 'equal') {
        const beforeUnit = beforeUnits[bi] ?? null;
        const afterUnit = afterUnits[ai] ?? null;
        if (beforeUnit && afterUnit && beforeUnit.text === line.text && afterUnit.text === line.text) {
          raw.push({ op: 'equal', beforeUnit, afterUnit });
          bi += 1;
          ai += 1;
        }
      } else if (line.op === 'remove') {
        const beforeUnit = beforeUnits[bi] ?? null;
        if (beforeUnit) {
          raw.push({ op: 'remove', beforeUnit, afterUnit: null });
          bi += 1;
        }
      } else {
        const afterUnit = afterUnits[ai] ?? null;
        if (afterUnit) {
          raw.push({ op: 'add', beforeUnit: null, afterUnit });
          ai += 1;
        }
      }
    }
    const pairs: SentencePair[] = [];
    let index = 0;
    while (index < raw.length) {
      const item = raw[index]!;
      if (item.op === 'equal') {
        pairs.push({ op: 'equal', beforeUnit: item.beforeUnit, afterUnit: item.afterUnit });
        index += 1;
        continue;
      }
      if (item.op === 'remove') {
        const removes: SentenceUnit[] = [];
        while (index < raw.length && raw[index]!.op === 'remove') {
          const unit = raw[index]!.beforeUnit;
          if (unit) removes.push(unit);
          index += 1;
        }
        const adds: SentenceUnit[] = [];
        while (index < raw.length && raw[index]!.op === 'add') {
          const unit = raw[index]!.afterUnit;
          if (unit) adds.push(unit);
          index += 1;
        }
        const count = Math.max(removes.length, adds.length);
        for (let k = 0; k < count; k += 1) {
          const beforeUnit = removes[k] ?? null;
          const afterUnit = adds[k] ?? null;
          if (beforeUnit && afterUnit) pairs.push({ op: 'replace', beforeUnit, afterUnit });
          else if (beforeUnit) pairs.push({ op: 'remove', beforeUnit, afterUnit: null });
          else if (afterUnit) pairs.push({ op: 'add', beforeUnit: null, afterUnit });
        }
        continue;
      }
      const adds: SentenceUnit[] = [];
      while (index < raw.length && raw[index]!.op === 'add') {
        const unit = raw[index]!.afterUnit;
        if (unit) adds.push(unit);
        index += 1;
      }
      for (const unit of adds) pairs.push({ op: 'add', beforeUnit: null, afterUnit: unit });
    }
    return pairs;
  };

  if (beforeUnits.length <= 550 && afterUnits.length <= 550) {
    const lines = diffLines(
      beforeUnits.map((unit) => unit.text).join('\n'),
      afterUnits.map((unit) => unit.text).join('\n'),
    );
    return buildPairs(lines);
  }

  // 极长文本的稳定降级：保证两侧全部句子仍进入结果，不做截断。
  const pairs: SentencePair[] = [];
  const count = Math.max(beforeUnits.length, afterUnits.length);
  for (let index = 0; index < count; index += 1) {
    const beforeUnit = beforeUnits[index] ?? null;
    const afterUnit = afterUnits[index] ?? null;
    if (beforeUnit && afterUnit && beforeUnit.text === afterUnit.text) {
      pairs.push({ op: 'equal', beforeUnit, afterUnit });
    } else if (beforeUnit && afterUnit) {
      pairs.push({ op: 'replace', beforeUnit, afterUnit });
    } else if (beforeUnit) {
      pairs.push({ op: 'remove', beforeUnit, afterUnit: null });
    } else if (afterUnit) {
      pairs.push({ op: 'add', beforeUnit: null, afterUnit });
    }
  }
  return pairs;
}

function exactFragment(text: string, candidate: string | null | undefined): string | null {
  if (typeof text !== 'string' || typeof candidate !== 'string' || candidate.length === 0) return null;
  return text.includes(candidate) ? candidate : null;
}

function firstExact(
  beforeText: string,
  beforeCandidate: string | null | undefined,
  beforeFallback: string,
  afterText: string,
  afterCandidate: string | null | undefined,
  afterFallback: string,
): { before: string; after: string } | null {
  const before =
    exactFragment(beforeText, beforeCandidate) ?? exactFragment(beforeText, beforeFallback);
  const after = exactFragment(afterText, afterCandidate) ?? exactFragment(afterText, afterFallback);
  if (!before || !after) return null;
  return { before, after };
}

function detectRiskCandidates(
  pairs: SentencePair[],
  changeOriginal: string,
  finalText: string,
  protectedObjects: ProtectedObject[],
): RiskCandidate[] {
  const out: RiskCandidate[] = [];
  const seen = new Set<string>();
  const push = (candidate: RiskCandidate): void => {
    const key = `${candidate.class}|${candidate.pairIndex}|${candidate.before}|${candidate.after}|${candidate.requirementId ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(candidate);
  };
  const pushTokenRisks = (
    cls: MeaningfulDiffClass,
    pairIndex: number,
    diff: { removed: TokenMatch[]; added: TokenMatch[] },
    beforeSentence: string,
    afterSentence: string,
    beforeQuote: string,
    afterQuote: string,
  ): void => {
    const count = Math.max(diff.removed.length, diff.added.length);
    for (let index = 0; index < count; index += 1) {
      const picked = firstExact(
        changeOriginal,
        diff.removed[index]?.raw,
        beforeSentence,
        finalText,
        diff.added[index]?.raw,
        afterSentence,
      );
      if (!picked) continue;
      push({
        class: cls,
        pairIndex,
        source: 'semantic',
        title: CLASS_TITLES[cls],
        before: picked.before,
        after: picked.after,
        beforeQuote,
        afterQuote,
      });
    }
  };

  pairs.forEach((pair, pairIndex) => {
    if (pair.op !== 'replace' || !pair.beforeUnit || !pair.afterUnit) return;
    const beforeQuote = exactFragment(changeOriginal, pair.beforeUnit.text);
    const afterQuote = exactFragment(finalText, pair.afterUnit.text);
    if (!beforeQuote || !afterQuote) return;
    const beforeSentence = beforeQuote;
    const afterSentence = afterQuote;

    const amountDiff = diffTokenMatches(
      collectTokenMatches(beforeSentence, AMOUNT_PATTERNS),
      collectTokenMatches(afterSentence, AMOUNT_PATTERNS),
    );
    if (amountDiff.changed) {
      pushTokenRisks('amount', pairIndex, amountDiff, beforeSentence, afterSentence, beforeQuote, afterQuote);
    }

    const negationDiff = diffTokenMatches(
      collectTokenMatches(beforeSentence, NEGATION_PATTERNS),
      collectTokenMatches(afterSentence, NEGATION_PATTERNS),
    );
    if (negationDiff.changed) {
      pushTokenRisks('negation', pairIndex, negationDiff, beforeSentence, afterSentence, beforeQuote, afterQuote);
    }

    const dateBefore = collectTokenMatches(beforeSentence, DATE_PATTERNS);
    const dateAfter = collectTokenMatches(afterSentence, DATE_PATTERNS);
    const dateDiff = diffTokenMatches(dateBefore, dateAfter);
    if (dateDiff.changed) {
      pushTokenRisks('date', pairIndex, dateDiff, beforeSentence, afterSentence, beforeQuote, afterQuote);
    }

    for (const protectedObject of protectedObjects) {
      if (!beforeSentence.includes(protectedObject.value)) continue;
      if (afterSentence.includes(protectedObject.value)) continue;
      const picked = firstExact(
        changeOriginal,
        protectedObject.value,
        beforeSentence,
        finalText,
        afterSentence,
        afterSentence,
      );
      if (picked) {
        push({
          class: 'object',
          pairIndex,
          source: 'semantic',
          title: CLASS_TITLES.object,
          before: picked.before,
          after: picked.after,
          beforeQuote,
          afterQuote,
          requirementId: protectedObject.id,
        });
      }
    }

    const dateRaws = [...dateBefore, ...dateAfter].map((item) => item.raw);
    const unitBefore = collectTokenMatches(beforeSentence, UNIT_PATTERNS).filter(
      (item) => !dateRaws.some((dateRaw) => dateRaw.includes(item.raw)),
    );
    const unitAfter = collectTokenMatches(afterSentence, UNIT_PATTERNS).filter(
      (item) => !dateRaws.some((dateRaw) => dateRaw.includes(item.raw)),
    );
    const unitDiff = diffTokenMatches(unitBefore, unitAfter);
    if (unitDiff.changed) {
      pushTokenRisks('unit', pairIndex, unitDiff, beforeSentence, afterSentence, beforeQuote, afterQuote);
    }
  });

  const priority = new Map<MeaningfulDiffClass, number>(
    MEANINGFUL_DIFF_PRIORITY.map((item, index) => [item, index]),
  );
  return out.sort(
    (left, right) =>
      (priority.get(left.class) ?? 99) - (priority.get(right.class) ?? 99) ||
      left.pairIndex - right.pairIndex ||
      left.before.localeCompare(right.before),
  );
}

function buildGuardedItems(
  deliveryCheck: BuildMeaningfulDiffInput['deliveryCheck'],
  contentIssues: ContentIssue[],
  delta: BuildMeaningfulDiffInput['delta'],
): MeaningfulDiffGuardedItem[] {
  const out: MeaningfulDiffGuardedItem[] = [];
  const deliveryItems = Array.isArray(deliveryCheck?.items) ? deliveryCheck!.items! : [];
  deliveryItems.forEach((item, index) => {
    if (!item || !['conflict', 'missing', 'ambiguous'].includes(item.verdict)) return;
    const evidence =
      typeof item.evidence === 'string' && item.evidence.length > 0
        ? item.evidence
        : typeof item.actual === 'string' && item.actual.length > 0
          ? item.actual
          : item.verdict;
    const detailParts = [item.expected, item.actual].filter(
      (part): part is string => typeof part === 'string' && part.length > 0,
    );
    out.push({
      id: `guard-delivery-${index + 1}`,
      source: 'deliveryCheck',
      kind: item.verdict,
      title: `交付检查：${item.object || item.requirementId || item.id || item.verdict}`,
      evidence,
      verified: true,
      ...(detailParts.length > 0 ? { detail: detailParts.join(' · ') } : {}),
    });
  });

  contentIssues.forEach((issue, index) => {
    if (!issue) return;
    const details = issue.details ? JSON.stringify(issue.details) : '';
    out.push({
      id: `guard-content-${index + 1}`,
      source: 'contentIssues',
      kind: issue.code,
      title: `内容检查：${issue.code}`,
      evidence: `${issue.code} · ${issue.severity}${details ? ` · ${details}` : ''}`,
      verified: true,
    });
  });

  const deltaItems: RefineDeltaItem[] = Array.isArray(delta?.items) ? delta!.items! : [];
  deltaItems.forEach((item, index) => {
    if (!item || (item.status !== 'not_applied' && item.status !== 'unverifiable')) return;
    const evidence =
      typeof item.snippet === 'string' && item.snippet.length > 0
        ? item.snippet
        : typeof item.reasonCode === 'string' && item.reasonCode.length > 0
          ? item.reasonCode
          : item.status;
    out.push({
      id: `guard-delta-${index + 1}`,
      source: 'delta',
      kind: item.status,
      title: `增量落实：${item.kind} · ${item.status}`,
      evidence,
      verified: item.status !== 'unverifiable',
      ...(item.reasonCode ? { detail: item.reasonCode } : {}),
    });
  });

  return out;
}

function exactSpan(
  text: string,
  unit: SentenceUnit | null,
): { quote: string; start: number; end: number } | null {
  if (!unit) return null;
  if (unit.start < 0 || unit.end <= unit.start || unit.end > text.length) return null;
  if (text.slice(unit.start, unit.end) !== unit.text) return null;
  return { quote: unit.text, start: unit.start, end: unit.end };
}

/**
 * E03：本地语义差异投影。纯本地、确定性、无模型调用、不读写存储。
 * originalText 严格等于 prepared.sourceText（只用于原文视图）；
 * riskItems / sentenceChanges 的改前基线始终来自调用方传入的 D03 changeOriginal。
 */
export function buildMeaningfulDiff(input: BuildMeaningfulDiffInput): MeaningfulDiff {
  const sourceText = typeof input?.sourceText === 'string' ? input.sourceText : '';
  const changeOriginal = typeof input?.changeOriginal === 'string' ? input.changeOriginal : '';
  const finalText = typeof input?.finalText === 'string' ? input.finalText : '';
  const compareBase: MeaningfulDiffCompareBase =
    input?.compareBase === 'refineBase' ? 'refineBase' : 'source';
  const pairs = pairSentences(changeOriginal, finalText);
  const protectedObjects = collectProtectedObjects(input?.keyRequirements);
  const candidates = detectRiskCandidates(pairs, changeOriginal, finalText, protectedObjects);
  let unverified = false;

  const riskItems: MeaningfulDiffRiskItem[] = candidates.map((candidate, index) => ({
    id: `risk-${index + 1}`,
    class: candidate.class,
    source: candidate.source,
    title: candidate.title,
    before: candidate.before,
    after: candidate.after,
    evidence: {
      beforeQuote: candidate.beforeQuote,
      afterQuote: candidate.afterQuote,
      ...(candidate.requirementId ? { requirementId: candidate.requirementId } : {}),
    },
    verified: true,
  }));

  const risksByPair = new Map<number, MeaningfulDiffRiskItem[]>();
  candidates.forEach((candidate, index) => {
    const risk = riskItems[index]!;
    const list = risksByPair.get(candidate.pairIndex) ?? [];
    list.push(risk);
    risksByPair.set(candidate.pairIndex, list);
  });

  const sentenceChanges: MeaningfulDiffSentenceChange[] = pairs.map((pair, index) => {
    const beforeSpan = exactSpan(changeOriginal, pair.beforeUnit);
    const afterSpan = exactSpan(finalText, pair.afterUnit);
    const risks = risksByPair.get(index) ?? [];
    const verified =
      (!pair.beforeUnit || Boolean(beforeSpan)) &&
      (!pair.afterUnit || Boolean(afterSpan));
    if (!verified) unverified = true;
    const segments =
      pair.op === 'replace' && pair.beforeUnit && pair.afterUnit
        ? {
            before: inlineSegments(pair.afterUnit.text, pair.beforeUnit.text),
            after: inlineSegments(pair.beforeUnit.text, pair.afterUnit.text),
          }
        : null;
    return {
      id: `sentence-${index + 1}`,
      op: pair.op,
      before: beforeSpan ? beforeSpan.quote : null,
      after: afterSpan ? afterSpan.quote : null,
      beforeQuote: beforeSpan ? beforeSpan.quote : null,
      afterQuote: afterSpan ? afterSpan.quote : null,
      beforeStart: beforeSpan ? beforeSpan.start : null,
      beforeEnd: beforeSpan ? beforeSpan.end : null,
      afterStart: afterSpan ? afterSpan.start : null,
      afterEnd: afterSpan ? afterSpan.end : null,
      segments,
      riskIds: risks.map((item) => item.id),
      riskClasses: risks.map((item) => item.class),
      verified,
    };
  });

  const guardedItems = buildGuardedItems(
    input?.deliveryCheck,
    Array.isArray(input?.contentIssues) ? input!.contentIssues! : [],
    input?.delta,
  );

  for (const item of riskItems) {
    if (
      !exactFragment(changeOriginal, item.before) ||
      !exactFragment(finalText, item.after) ||
      !exactFragment(changeOriginal, item.evidence.beforeQuote) ||
      !exactFragment(finalText, item.evidence.afterQuote)
    ) {
      item.verified = false;
      unverified = true;
    }
  }

  return {
    schemaVersion: 1,
    originalText: sourceText,
    compareBase,
    priority: [...MEANINGFUL_DIFF_PRIORITY],
    riskItems,
    guardedItems,
    sentenceChanges,
    unverified,
  };
}