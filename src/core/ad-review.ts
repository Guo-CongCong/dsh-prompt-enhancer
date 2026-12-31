/**
 * E5a（E06）：试点「广告复盘模板」（'ad_review'，默认关闭、必须主动选择）。
 *
 * 纯函数模块：不依赖网络 / 模型 / 系统当前日期 / 全局状态。
 * 业务输入只来自本次请求（A-91）：
 * - /constraints 与 /preview：[text]
 * - /rewrite 与 /rewrite/stream：sourceText → constraintText → baseText → text
 *   （忽略空/非字符串，trim 后逐字相同去重，以 '\n' 拼接）。
 */
import type { Language } from '../types.js';

export type AdReviewTemplate = 'ad_review';
export type AdReviewFieldKey =
  | 'site'
  | 'period'
  | 'currency'
  | 'campaignLevel'
  | 'inventoryFlag'
  | 'recommendationPermission';
export type AdReviewGapField = AdReviewFieldKey | 'amount' | 'threshold';
export type AdReviewGapCode = 'missing' | 'ambiguous';

export interface AdReviewFieldValue {
  value: string;
  status: 'explicit' | 'ambiguous';
  evidence?: string;
  label?: string;
}

export type AdReviewFields = Record<AdReviewFieldKey, AdReviewFieldValue | null>;

export interface AdReviewGap {
  field: AdReviewGapField;
  code: AdReviewGapCode;
  label: string;
  labelEn: string;
}

export interface AdReviewNumericGuard {
  passed: boolean;
  checked: number;
  unsupportedCount: number;
}

export interface AdReview {
  schemaVersion: 1;
  enabled: true;
  template: AdReviewTemplate;
  source: 'current_request';
  sourceFields: string[];
  fields: AdReviewFields;
  gaps: AdReviewGap[];
  numericGuard: AdReviewNumericGuard;
  /** 本次输入中显式出现的金额/阈值原 token（只为模板渲染与解释，不回显整段原文）。 */
  numerics: {
    amounts: string[];
    thresholds: string[];
  };
}

export interface AdReviewRequestFields {
  sourceText?: unknown;
  constraintText?: unknown;
  baseText?: unknown;
  text?: unknown;
}

export interface CollectedAdReviewInput {
  combined: string;
  sourceFields: string[];
}

export interface GuardedNumericToken {
  kind: 'money' | 'percent' | 'threshold';
  raw: string;
  normalized: string;
}

export interface AdReviewCandidateCheck {
  passed: boolean;
  checked: number;
  unsupportedCount: number;
  unsupported: GuardedNumericToken[];
}

const FIELD_ORDER: AdReviewFieldKey[] = [
  'site',
  'period',
  'currency',
  'campaignLevel',
  'inventoryFlag',
  'recommendationPermission',
];

const FIELD_LABELS: Record<AdReviewFieldKey | 'amount' | 'threshold', { zh: string; en: string }> = {
  site: { zh: '站点', en: 'Site' },
  period: { zh: '周期', en: 'Period' },
  currency: { zh: '币种', en: 'Currency' },
  campaignLevel: { zh: '活动层级', en: 'Campaign level' },
  inventoryFlag: { zh: '库存标记', en: 'Inventory status' },
  recommendationPermission: { zh: '建议权限', en: 'Recommendation permission' },
  amount: { zh: '金额', en: 'Amount' },
  threshold: { zh: '阈值', en: 'Threshold' },
};

const INPUT_FIELD_ORDER: Array<keyof AdReviewRequestFields> = [
  'sourceText',
  'constraintText',
  'baseText',
  'text',
];

/** 校验可选 template 字段：缺省/null 不启用；仅字符串 'ad_review' 启用；其余非法。 */
export function parseAdReviewTemplate(
  value: unknown,
): { ok: true; template?: AdReviewTemplate } | { ok: false } {
  if (value === undefined || value === null) return { ok: true };
  if (value === 'ad_review') return { ok: true, template: 'ad_review' };
  return { ok: false };
}

/** A-91：按固定顺序收集本次请求的业务输入，trim 后逐字相同去重，以 '\n' 拼接。 */
export function collectAdReviewInput(fields: AdReviewRequestFields | null | undefined): CollectedAdReviewInput {
  const source = fields && typeof fields === 'object' ? fields : {};
  const parts: string[] = [];
  const sourceFields: string[] = [];
  const seen = new Set<string>();
  for (const key of INPUT_FIELD_ORDER) {
    const raw = source[key];
    if (typeof raw !== 'string') continue;
    const value = raw.trim();
    if (value.length === 0) continue;
    if (seen.has(value)) continue;
    seen.add(value);
    parts.push(value);
    sourceFields.push(key);
  }
  return { combined: parts.join('\n'), sourceFields };
}

function firstMatch(regex: RegExp, text: string): string {
  const match = regex.exec(text);
  return match ? String(match[1] ?? match[0]).trim() : '';
}

function extractSite(text: string): AdReviewFieldValue | null {
  const labelMatch = /(?:站点|站點|市场|市場|site|marketplace|market)\s*[:：=]\s*([^\n\r,，;；。|]+)/i.exec(text);
  if (labelMatch) {
    let value = labelMatch[1].trim();
    // 同一行后续若有其他要素标签，截断到下一个标签之前。
    value = value
      .split(
        /\s+(?=(?:周期|币种|活动层级|库存(?:标记)?|建议权限|金额|阈值|period|currency|campaign(?:\s+level)?|inventory(?:\s+status)?|recommendation(?:\s+permission)?|amount|threshold)\s*[:：=])/i,
      )[0]
      .trim();
    if (value.length > 0) {
      return { value: value.slice(0, 80), status: 'explicit', evidence: labelMatch[0].trim() };
    }
  }
  const tokenRegex = /([A-Za-z0-9\u4e00-\u9fa5_-]{1,14}(?:站|市场))/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(text)) !== null) {
    let candidate = match[1].trim();
    candidate = candidate.replace(/^(?:面向|针对|覆盖|销往|主攻|适用于|在|于|请做|分析)+/, '').trim();
    if (!candidate || candidate === '网站' || candidate.includes('网站')) continue;
    if (/^(?:站点|站點|市场|市場)/.test(candidate)) continue;
    return { value: candidate, status: 'explicit', evidence: candidate };
  }
  const spaced = /(?:[A-Za-z0-9][A-Za-z0-9_-]{1,15}\s+[A-Za-z0-9]{1,5}\s*(?:站|市场))/i.exec(text);
  if (spaced) {
    const candidate = spaced[0].trim();
    if (candidate && !candidate.includes('网站')) {
      return { value: candidate, status: 'explicit', evidence: candidate };
    }
  }
  return null;
}

function extractPeriod(text: string): AdReviewFieldValue | null {
  const patterns: RegExp[] = [
    /\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?(?:\s*(?:~|～|至|到|—|–|-)\s*\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?)?/,
    /\d{4}年\d{1,2}月(?:\s*(?:~|～|至|到|—|–|-)\s*\d{4}年\d{1,2}月)?/,
    /(?:近|最近|过去)\s*\d+\s*(?:天|日|周|个月|月|年)|本周|上周|本月|上月|本季度|上季度|今年|去年|Q[1-4](?:\s*\d{4})?|\d{4}\s*Q[1-4]/i,
  ];
  for (const pattern of patterns) {
    const value = firstMatch(pattern, text);
    if (value) return { value, status: 'explicit', evidence: value };
  }
  return null;
}

const ISO_CURRENCY = '(?:USD|CNY|RMB|EUR|GBP|JPY|CAD|AUD|HKD|SGD|NZD|CHF|KRW|INR|BRL|MXN)';
const WORD_CURRENCY = '(?:人民币|美元|欧元|英镑|日元|港币|港元|加元|澳元|新加坡元|韩元|瑞郎|印度卢比|巴西雷亚尔)';

function extractCurrency(text: string): AdReviewFieldValue | null {
  const isoRegex = new RegExp(`(?<![A-Za-z])${ISO_CURRENCY}(?![A-Za-z])`, 'i');
  const iso = isoRegex.exec(text);
  if (iso) {
    const value = iso[0];
    return { value, status: 'explicit', evidence: value };
  }
  const wordRegex = new RegExp(WORD_CURRENCY);
  const word = wordRegex.exec(text);
  if (word) {
    const value = word[0];
    return { value, status: 'explicit', evidence: value };
  }
  const symbol = /[$¥￥€£]/.exec(text);
  if (symbol) {
    return {
      value: symbol[0],
      status: 'ambiguous',
      evidence: symbol[0],
      label: '跨币种符号，未给出明确币种',
    };
  }
  return null;
}

function extractCampaignLevels(text: string): AdReviewFieldValue | null {
  const normalize: Record<string, string> = {
    account: '账户',
    'account level': '账户',
    campaign: '广告活动',
    'campaign level': '广告活动',
    'ad group': '广告组',
    adgroup: '广告组',
    keyword: '关键词',
    keywords: '关键词',
    targeting: '投放项',
    placement: '投放项',
    ad: '广告',
    ads: '广告',
  };
  const regex =
    /广告活动|广告组|广告(?!复盘|活动|组)|账户|关键词|投放项|(?<![A-Za-z])(?:campaign\s+level|campaigns?|ad\s*groups?|adgroup|keywords?|account\s+level|accounts?|targeting|placements?|ads?)(?![A-Za-z])/gi;
  const found: Array<{ index: number; value: string }> = [];
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const raw = match[0];
    const key = raw.toLowerCase().replace(/\s+/g, ' ');
    const mapped = normalize[key] ?? raw;
    if (!found.some((item) => item.value === mapped)) {
      found.push({ index: match.index, value: mapped });
    }
  }
  if (found.length === 0) return null;
  found.sort((a, b) => a.index - b.index);
  const value = found.map((item) => item.value).join('、');
  return { value, status: 'explicit', evidence: value };
}

function extractInventory(text: string): AdReviewFieldValue | null {
  const regex =
    /低库存|库存不足|无货|缺货|售罄|售完|有货|在库|out\s+of\s+stock|low\s+stock|sold\s+out|in\s+stock|out-of-stock/gi;
  const found: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const value = match[0];
    if (!found.some((item) => item.toLowerCase() === value.toLowerCase())) found.push(value);
  }
  if (found.length === 0) return null;
  return { value: found.join('、'), status: 'explicit', evidence: found.join('、') };
}

function extractRecommendationPermission(text: string): AdReviewFieldValue | null {
  const forbiddenPatterns: RegExp[] = [
    /只分析不建议/,
    /只分析[，,\s]*不(?:要|给|做|提供)?(?:优化)?建议/,
    /禁止(?:优化)?建议/,
    /不要(?:给|提|提供)?(?:优化)?建议/,
    /不(?:允许|支持|提供|给)(?:优化)?建议/,
    /无建议权限/,
    /仅分析(?:不优化)?/,
    /no\s+(?:optimization\s+)?recommendations?/i,
    /do\s+not\s+(?:give\s+)?suggest/i,
    /analysis\s+only/i,
    /forbid(?:den)?\s+(?:optimization\s+)?(?:recommendations?|suggestions?)/i,
    /without\s+recommendations?/i,
  ];
  for (const pattern of forbiddenPatterns) {
    const match = pattern.exec(text);
    if (match) {
      return {
        value: 'forbidden',
        status: 'explicit',
        evidence: match[0],
        label: '只分析不建议（禁止可执行优化建议）',
      };
    }
  }
  const allowedPatterns: RegExp[] = [
    /(?:可|可以|允许|支持|欢迎)(?:给|提供|输出|提出)?(?:优化)?建议/,
    /建议权限\s*[:：=]\s*(?:允许|可|yes|allowed)/i,
    /(?:optimization\s+)?recommendations?\s+(?:allowed|permitted|ok)/i,
    /allow(?:ed)?\s+(?:optimization\s+)?(?:recommendations?|suggestions?)/i,
    /may\s+(?:give\s+)?suggest/i,
  ];
  for (const pattern of allowedPatterns) {
    const match = pattern.exec(text);
    if (match) {
      return {
        value: 'allowed',
        status: 'explicit',
        evidence: match[0],
        label: '允许建议（建议须附本次输入证据）',
      };
    }
  }
  return null;
}

function normalizeNumberUnit(raw: string): string {
  let value = raw.trim().replace(/[，,\s]/g, '').replace(/％/g, '%').replace(/￥/g, '¥');
  value = value.toUpperCase();
  const prefixedCode = /^(USD|CNY|RMB|EUR|GBP|JPY|CAD|AUD|HKD|SGD|NZD|CHF|KRW)(\d[\d.]*(?:万|千|亿|K|M)?)$/.exec(value);
  if (prefixedCode) return `${prefixedCode[2]}${prefixedCode[1]}`;
  const prefixed = /^([$¥€£])(\d[\d.]*(?:万|千|亿|K|M)?)$/.exec(value);
  if (prefixed) return `${prefixed[2]}${prefixed[1]}`;
  const suffixed = /^(\d[\d.]*)(.*)$/.exec(value);
  if (suffixed) return `${suffixed[1]}${suffixed[2]}`;
  return value;
}

function findAllRegex(regex: RegExp, text: string): Array<{ index: number; raw: string }> {
  const out: Array<{ index: number; raw: string }> = [];
  regex.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    if (match[0].length === 0) {
      regex.lastIndex += 1;
      continue;
    }
    out.push({ index: match.index, raw: match[0].trim() });
  }
  return out;
}

const MONEY_CODE_PATTERN = '(?:USD|CNY|RMB|EUR|GBP|JPY|CAD|AUD|HKD|SGD|NZD|CHF|KRW)';
const MONEY_PREFIX_REGEX = new RegExp(
  `(?:\\b${MONEY_CODE_PATTERN}\\b|[$¥￥€£])\\s*\\d[\\d,]*(?:\\.\\d+)?\\s*(?:万|千|亿|[kKmM])?`,
  'gi',
);
const MONEY_SUFFIX_REGEX = new RegExp(
  `\\d[\\d,]*(?:\\.\\d+)?\\s*(?:${MONEY_CODE_PATTERN}\\b|美元|人民币|欧元|英镑|日元|港币|港元|加元|澳元|新加坡元|韩元|万元|元)`,
  'gi',
);
const PERCENT_REGEX = /\d[\d,]*(?:\.\d+)?\s*[%％]|百分之[\d,]+(?:\.\d+)?/g;
const THRESHOLD_KEYWORDS = '阈值|预算|上限|下限|目标|保本|ACOS|ROAS|CPC|CPA|CTR|出价|最低|最高|至少|不超过|控制在|≤|≥|<=|>=|<|>';
const THRESHOLD_NUMBER = '\\d[\\d,]*(?:\\.\\d+)?(?:\\s*(?:%|％|元|万元|美元|USD|CNY|EUR|GBP|JPY))?';
const THRESHOLD_FORWARD_REGEX = new RegExp(`(?:${THRESHOLD_KEYWORDS})[\\s:：=为是约]*(${THRESHOLD_NUMBER})`, 'gi');
const THRESHOLD_BACKWARD_REGEX = new RegExp(
  `(${THRESHOLD_NUMBER})\\s*(?:的)?(?:阈值|预算|上限|下限|目标|保本|ACOS|ROAS|CPC|CPA|CTR|出价)`,
  'gi',
);

/** 仅从本次输入抽取金额、百分比与阈值类数值原 token，保留原币种与单位，不换算/不舍入/不补量级。 */
export function extractGuardedNumericTokens(text: string): GuardedNumericToken[] {
  if (typeof text !== 'string' || text.length === 0) return [];
  const out: GuardedNumericToken[] = [];
  const seen = new Set<string>();
  const push = (kind: GuardedNumericToken['kind'], raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const normalized = normalizeNumberUnit(trimmed);
    if (!normalized) return;
    const key = `${kind}:${normalized}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ kind, raw: trimmed, normalized });
  };

  // 金额：先按出现位置合并前缀/后缀匹配，避免同一 token 重复。
  const moneyHits = [
    ...findAllRegex(MONEY_PREFIX_REGEX, text),
    ...findAllRegex(MONEY_SUFFIX_REGEX, text),
  ].sort((a, b) => a.index - b.index || b.raw.length - a.raw.length);
  let consumedUntil = -1;
  for (const hit of moneyHits) {
    if (hit.index < consumedUntil) continue;
    consumedUntil = hit.index + hit.raw.length;
    push('money', hit.raw);
  }

  // 百分比（含「百分之」写法，规范化时统一为 %）。
  PERCENT_REGEX.lastIndex = 0;
  let percentMatch: RegExpExecArray | null;
  while ((percentMatch = PERCENT_REGEX.exec(text)) !== null) {
    let raw = percentMatch[0].trim();
    if (raw.startsWith('百分之')) {
      raw = `${raw.slice(3).replace(/[，,]/g, '')}%`;
    }
    push('percent', raw);
  }

  // 阈值类数值：关键词前/后紧邻的数字+单位。
  for (const regex of [THRESHOLD_FORWARD_REGEX, THRESHOLD_BACKWARD_REGEX]) {
    regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      const captured = String(match[1] ?? '').trim();
      if (captured) push('threshold', captured);
    }
  }
  return out;
}

/** 数值支持性校验：候选里的金额/货币符号+数字/百分比/阈值类数值必须能在本次 combined 中匹配。 */
export function validateAdReviewCandidate(
  candidateText: string,
  combinedInput: string,
): AdReviewCandidateCheck {
  const allowed = new Set(extractGuardedNumericTokens(combinedInput).map((token) => token.normalized));
  const candidateTokens = extractGuardedNumericTokens(candidateText);
  const seen = new Set<string>();
  const uniqueCandidates = candidateTokens.filter((token) => {
    const key = `${token.kind}:${token.normalized}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const unsupported = uniqueCandidates.filter((token) => !allowed.has(token.normalized));
  return {
    passed: unsupported.length === 0,
    checked: uniqueCandidates.length,
    unsupportedCount: unsupported.length,
    unsupported,
  };
}

function gapOf(field: AdReviewGapField, code: AdReviewGapCode): AdReviewGap {
  const label = FIELD_LABELS[field];
  return { field, code, label: label.zh, labelEn: label.en };
}

function numericsOf(text: string): { amounts: string[]; thresholds: string[] } {
  const tokens = extractGuardedNumericTokens(text);
  const amounts: string[] = [];
  const thresholds: string[] = [];
  for (const token of tokens) {
    if (token.kind === 'money' && !amounts.includes(token.raw)) amounts.push(token.raw);
    if ((token.kind === 'threshold' || token.kind === 'percent') && !thresholds.includes(token.raw)) {
      thresholds.push(token.raw);
    }
  }
  return { amounts, thresholds };
}

/** 从已收集的本次输入确定性抽取七要素、数据缺口与数值白名单。 */
export function buildAdReview(input: CollectedAdReviewInput | AdReviewRequestFields | string): AdReview {
  const collected: CollectedAdReviewInput =
    typeof input === 'string'
      ? collectAdReviewInput({ text: input })
      : 'combined' in input && typeof (input as CollectedAdReviewInput).combined === 'string'
        ? (input as CollectedAdReviewInput)
        : collectAdReviewInput(input as AdReviewRequestFields);
  const combined = collected.combined;
  const fields: AdReviewFields = {
    site: extractSite(combined),
    period: extractPeriod(combined),
    currency: extractCurrency(combined),
    campaignLevel: extractCampaignLevels(combined),
    inventoryFlag: extractInventory(combined),
    recommendationPermission: extractRecommendationPermission(combined),
  };
  const numerics = numericsOf(combined);
  const gaps: AdReviewGap[] = [];
  for (const key of FIELD_ORDER) {
    const field = fields[key];
    if (!field) gaps.push(gapOf(key, 'missing'));
    else if (field.status === 'ambiguous') gaps.push(gapOf(key, 'ambiguous'));
  }
  if (numerics.amounts.length === 0) gaps.push(gapOf('amount', 'missing'));
  if (numerics.thresholds.length === 0) gaps.push(gapOf('threshold', 'missing'));
  const checked = extractGuardedNumericTokens(combined).length;
  return {
    schemaVersion: 1,
    enabled: true,
    template: 'ad_review',
    source: 'current_request',
    sourceFields: collected.sourceFields.slice(),
    fields,
    gaps,
    numericGuard: { passed: true, checked, unsupportedCount: 0 },
    numerics,
  };
}

/** 用最终候选重新计算 numericGuard；失败时调用方必须阻断，不能只标记。 */
export function withCandidateNumericGuard(adReview: AdReview, candidateText: string, combinedInput: string): AdReview {
  const check = validateAdReviewCandidate(candidateText, combinedInput);
  return {
    ...adReview,
    numericGuard: {
      passed: check.passed,
      checked: check.checked,
      unsupportedCount: check.unsupportedCount,
    },
  };
}

const GAP_PLACEHOLDER_ZH: Record<AdReviewGapField, string> = {
  site: '【数据缺口：站点】',
  period: '【数据缺口：周期】',
  currency: '【数据缺口：币种】',
  campaignLevel: '【数据缺口：活动层级】',
  inventoryFlag: '【数据缺口：库存标记】',
  recommendationPermission: '【数据缺口：建议权限】',
  amount: '【数据缺口：金额】',
  threshold: '【数据缺口：阈值】',
};

const GAP_PLACEHOLDER_EN: Record<AdReviewGapField, string> = {
  site: '[Data gap: site]',
  period: '[Data gap: period]',
  currency: '[Data gap: currency]',
  campaignLevel: '[Data gap: campaign level]',
  inventoryFlag: '[Data gap: inventory status]',
  recommendationPermission: '[Data gap: recommendation permission]',
  amount: '[Data gap: amount]',
  threshold: '[Data gap: threshold]',
};

function languageOf(language: Language | string | undefined): 'zh' | 'en' {
  return language === 'en' ? 'en' : 'zh';
}

function fieldDisplay(adReview: AdReview, key: AdReviewFieldKey, lang: 'zh' | 'en'): string {
  const field = adReview.fields[key];
  if (!field) {
    return (lang === 'en' ? GAP_PLACEHOLDER_EN : GAP_PLACEHOLDER_ZH)[key];
  }
  let label = field.value;
  if (key === 'recommendationPermission') {
    if (lang === 'en') {
      label =
        field.value === 'forbidden'
          ? 'forbidden (analysis only, no executable recommendations)'
          : field.value === 'allowed'
            ? 'allowed (suggestions must cite current-input evidence)'
            : field.value;
    } else if (field.label) {
      label = field.label;
    }
  }
  if (field.status === 'ambiguous') {
    return lang === 'en' ? `${label} (ambiguous data gap)` : `${label}（数据缺口：歧义）`;
  }
  return label;
}

function gapLine(gap: AdReviewGap, lang: 'zh' | 'en'): string {
  const label = lang === 'en' ? gap.labelEn : gap.label;
  if (lang === 'en') return `- ${label}: ${gap.code === 'ambiguous' ? 'ambiguous' : 'missing'}`;
  return `- ${label}：${gap.code === 'ambiguous' ? '歧义' : '缺失'}`;
}

/** 中英文确定性模板渲染：只用本次输入的值/原数值 token；缺失只写数据缺口占位，不出现示例数字。 */
export function renderAdReviewTemplate(adReview: AdReview, language?: Language | string): string {
  const lang = languageOf(language);
  const amounts = adReview.numerics.amounts.length
    ? adReview.numerics.amounts.join(lang === 'en' ? ', ' : '、')
    : (lang === 'en' ? GAP_PLACEHOLDER_EN : GAP_PLACEHOLDER_ZH).amount;
  const thresholds = adReview.numerics.thresholds.length
    ? adReview.numerics.thresholds.join(lang === 'en' ? ', ' : '、')
    : (lang === 'en' ? GAP_PLACEHOLDER_EN : GAP_PLACEHOLDER_ZH).threshold;
  if (lang === 'en') {
    return [
      '## Ad Review Template (hard constraint; overrides any generic analysis skeleton)',
      'The seven elements and data gaps below come only from the current request input. Never guess, backfill defaults, or turn missing fields into zero/normal conclusions; keep missing fields as [Data gap: ...].',
      `- ${FIELD_LABELS.site.en}: ${fieldDisplay(adReview, 'site', 'en')}`,
      `- ${FIELD_LABELS.period.en}: ${fieldDisplay(adReview, 'period', 'en')}`,
      `- ${FIELD_LABELS.currency.en}: ${fieldDisplay(adReview, 'currency', 'en')}`,
      `- ${FIELD_LABELS.campaignLevel.en}: ${fieldDisplay(adReview, 'campaignLevel', 'en')}`,
      `- ${FIELD_LABELS.inventoryFlag.en}: ${fieldDisplay(adReview, 'inventoryFlag', 'en')}`,
      `- ${FIELD_LABELS.recommendationPermission.en}: ${fieldDisplay(adReview, 'recommendationPermission', 'en')}`,
      `- Data gaps: ${adReview.gaps.length > 0 ? adReview.gaps.map((gap) => `${gap.labelEn} (${gap.code})`).join('; ') : 'none'}`,
      `- Amount (current input only): ${amounts}`,
      `- Threshold (current input only): ${thresholds}`,
      'Hard rules:',
      '- Amounts, percentages, and threshold numbers must be used verbatim from the current request input with their original currency and unit; never convert currency, round, add magnitude, derive thresholds, invent numbers, or reuse historical values.',
      '- If recommendation permission is missing, list only facts and data gaps and output no executable optimization suggestions; if explicitly forbidden, output no executable optimization suggestions; only when explicitly allowed may suggestions be given, and every suggestion must cite evidence from this input.',
      '- Mark unknowns as data gaps; never fill them with common-sense assumptions.',
    ].join('\n');
  }
  return [
    '## 广告复盘模板（硬约束，优先于通用分析骨架）',
    '以下七要素与数据缺口只由本次请求输入确定；缺失项必须保留为【数据缺口：…】，不得猜测、补默认值或写成零值/正常结论。',
    `- ${FIELD_LABELS.site.zh}：${fieldDisplay(adReview, 'site', 'zh')}`,
    `- ${FIELD_LABELS.period.zh}：${fieldDisplay(adReview, 'period', 'zh')}`,
    `- ${FIELD_LABELS.currency.zh}：${fieldDisplay(adReview, 'currency', 'zh')}`,
    `- ${FIELD_LABELS.campaignLevel.zh}：${fieldDisplay(adReview, 'campaignLevel', 'zh')}`,
    `- ${FIELD_LABELS.inventoryFlag.zh}：${fieldDisplay(adReview, 'inventoryFlag', 'zh')}`,
    `- ${FIELD_LABELS.recommendationPermission.zh}：${fieldDisplay(adReview, 'recommendationPermission', 'zh')}`,
    `- 数据缺口汇总：${adReview.gaps.length > 0 ? adReview.gaps.map((gap) => `${gap.label}（${gap.code === 'ambiguous' ? '歧义' : '缺失'}）`).join('；') : '无数据缺口'}`,
    `- 金额（仅取本次输入）：${amounts}`,
    `- 阈值（仅取本次输入）：${thresholds}`,
    '硬规则：',
    '- 金额、百分比、阈值数值只能逐字使用本次请求输入中的原值与原币种单位；不换算汇率、不四舍五入、不补量级、不推导阈值，不得编造或引用历史数值。',
    '- 建议权限缺失时只列事实与数据缺口，不输出可执行优化建议；明确禁止时不输出可执行优化建议；仅明确允许时才可给出建议，且每条建议必须附本次输入证据。',
    '- 不确定的信息写数据缺口，不得用常识补全。',
  ].join('\n');
}

export function adReviewGapLabel(gap: AdReviewGap, language?: Language | string): string {
  return languageOf(language) === 'en' ? gap.labelEn : gap.label;
}

export function adReviewFieldLabel(field: AdReviewFieldKey, language?: Language | string): string {
  return languageOf(language) === 'en' ? FIELD_LABELS[field].en : FIELD_LABELS[field].zh;
}

export function adReviewHasExplicitValue(adReview: AdReview, field: AdReviewFieldKey): boolean {
  const value = adReview.fields[field];
  return Boolean(value && value.status === 'explicit');
}