/**
 * refine 评测判定：先解析基线规格，再按指令类型分别判定。
 *
 * 三条判定纪律（对应 0.36.0 计划的风险登记）：
 * 1. 精简 / 删段 / 增项各用各的门槛——给增项类也套「字数必须下降」会逼模型删内容凑指标；
 * 2. `mustKeep` 从基线规格解析（小节标题 + 「必须包含」条目），不手写常量；
 * 3. 判定只看文本，不调模型：同一份输入重放能得到同一结论。
 *
 * refine 的两种真实失败都是静默的，这里各有一条对应：
 * - 补充要求没生效 → 精简类字数没降、删段类小节还在、增项类新条目没出现；
 * - 原约束被改丢 → `mustKeepHit` 不到 100%，或其余小节标题消失。
 */

import { countHanzi } from '../core/rewrite.js';
import { headingOf } from '../core/outline.js';

export { headingOf };

export type RefineKind = 'shorten' | 'drop' | 'add';

export interface RefineExpectation {
  kind: RefineKind;
  instruction: string;
  /** 精简类：字数至少下降的百分比，默认 20 */
  minCharDropPct?: number;
  /** 精简类：补充要求写明的字数上限（如「300 字内」），用于核对是否真的照做 */
  capChars?: number;
  /** 精简类：上限容差百分比，默认 10。超一点不算失败，超太多说明要求没生效 */
  capTolerancePct?: number;
  /** 上限的计量单位：中文「300 字」按汉字，英文「300 characters」按字符 */
  lengthUnit?: 'hanzi' | 'chars';
  /** 增项类：允许字数上升的百分比，默认 10 */
  allowGrowthPct?: number;
  /** 删段类：允许（并要求）消失的小节标题 */
  dropSections?: string[];
  /** 增项类：必须出现的新条目原文 */
  addMustInclude?: string;
  /** 增项类：允许的等价改写；只做包含匹配，命中后仍报告实际别名 */
  addAliases?: string[];
  /** 0.49 T3：把「上限守住」纳入 pass（短规格 QA 门禁用，默认 false 保持旧语义） */
  enforceCapRespected?: boolean;
  /** 0.49 T3：pass 要求的最低全量锚点覆盖率（0–1）；未给则不判 */
  minAnchorCoverage?: number;
  /** 0.49 T3：pass 要求的最低数字/标识符锚点覆盖率（0–1）；未给则不判 */
  minCriticalAnchorCoverage?: number;
}

export interface SpecOutline {
  /** 小节标题，按出现顺序去重 */
  titles: string[];
  /** 「必须包含」段下的条目，带所属小节 */
  mustInclude: MustIncludeItem[];
  /** 标题来源：正常解析，或解析不足时回退到场景 schema */
  titlesFrom: 'parsed' | 'schema';
}

export interface MustIncludeItem {
  section: string;
  text: string;
}

export interface MustKeep {
  titles: string[];
  mustInclude: MustIncludeItem[];
}

export type ConstraintAnchorKind = 'number' | 'identifier' | 'quoted';

/** 可逐字核对的语义锚点；只从基线抽取，不手写用例常量 */
export interface ConstraintAnchor {
  kind: ConstraintAnchorKind;
  /** 原文里的写法，报告直接展示 */
  value: string;
}

export interface AnchorCoverage {
  total: number;
  hit: number;
  /** 0–1，保留两位小数；没有锚点时按 1 处理 */
  coverage: number;
  missing: string[];
  anchors: ConstraintAnchor[];
}

export interface RefineVerdict {
  kind: RefineKind;
  pass: boolean;
  reasons: string[];
  baselineChars: number;
  resultChars: number;
  baselineLength: number;
  resultLength: number;
  lengthUnit: 'hanzi' | 'chars';
  charsDelta: number;
  /** 判定用降幅：与 cap 同单位（lengthUnit=hanzi 时是汉字降幅） */
  charsDropPct: number;
  /** 原始字符降幅，仅诊断；判定用 charsDropPct */
  rawCharsDropPct: number;
  baselineTodoCount: number;
  todoCount: number;
  expectedSections: string[];
  missingSections: string[];
  sectionsHit: number;
  mustKeepTotal: number;
  mustKeepHitCount: number;
  mustKeepHit: number;
  mustKeepMissing: string[];
  anchorTotal: number;
  anchorHit: number;
  anchorCoverage: number;
  anchorMissing: string[];
  /** 0.49 T3：数字/标识符锚点覆盖率，短规格的硬门禁用 */
  criticalAnchorTotal: number;
  criticalAnchorHit: number;
  criticalAnchorCoverage: number;
  criticalAnchorMissing: string[];
  droppedSectionsGone: boolean;
  droppedStillPresent: string[];
  addedPresent: 'literal' | 'alias' | false | null;
  /** 命中 addAliases 时的实际别名；literal/false/null 为 null */
  addedMatchedAlias: string | null;
  capChars: number | null;
  capLimit: number | null;
  capRespected: boolean | null;
  /** 增项类允许的字数上限；只记录，不参与判定 */
  growthLimit: number;
  withinGrowth: boolean;
}

const DEFAULT_MIN_CHAR_DROP_PCT = 20;
const DEFAULT_CAP_TOLERANCE_PCT = 10;
const DEFAULT_ALLOW_GROWTH_PCT = 10;
const DEFAULT_MIN_SECTIONS_HIT = 0.8;
const DEFAULT_MAX_TODO = 5;

/** 中英文标点与空白一律去掉再比对：模型换个冒号不该判成两个小节 */
export function normalizeForCompare(text: string): string {
  return String(text ?? '')
    .replace(/[０-９]/g, (digit) => String.fromCharCode(digit.charCodeAt(0) - 0xfee0))
    .replace(/％/g, '%')
    .toLowerCase()
    .replace(/[\s，。！？、；：,.!?;:'"“”‘’（）()【】[\]*`#>\-—_/\\]/g, '');
}

/**
 * 结果里是否还有这一节。
 *
 * 两种写法都算：独占一行的标题（`目标`），以及被 300 字上限压出来的行内式
 * （`目标：竞品价格抓取脚本`）。只认前者会冤枉模型——0.36 真机返回把七个
 * 小节全写成行内式，`sectionsHit` 被判成 0，看起来像「约束全被删」。
 *
 * 用基线标题去匹配，而不是反过来解析结果：这样「目标语言」不会被 `目标` 命中。
 */
export function hasSectionLine(text: string, title: string): boolean {
  const wanted = String(title ?? '').trim();
  if (wanted.length === 0) return false;
  return String(text ?? '')
    .split(/\r?\n/)
    .some((line) => {
      const cleaned = String(line ?? '')
        .trim()
        .replace(/^#{1,6}\s*/, '')
        .replace(/^[-*•·+]\s+/u, '')
        .replace(/\*\*/g, '')
        .replace(/`/g, '')
        .trim();
      if (cleaned === wanted) return true;
      return (
        cleaned.startsWith(`${wanted}：`) ||
        cleaned.startsWith(`${wanted}:`) ||
        cleaned.startsWith(`${wanted}（`) ||
        cleaned.startsWith(`${wanted}(`) ||
        // 0.49 T3：低上限下模型常把「目标：正文」压成「目标 正文」，
        // 小节事实仍在，不能按丢节判失败。
        cleaned.startsWith(`${wanted} `)
      );
    });
}

/** 解析不足 3 节时，用产品自己的场景骨架做候选，但只保留基线里真实出现的节 */
export interface ParseSpecOptions {
  fallbackTitles?: string[];
}

/** 逐行扫标题，保留出现顺序并去重（模型偶尔重复输出同一小节） */
export function parseSpecOutline(text: string, options: ParseSpecOptions = {}): SpecOutline {
  const lines = String(text ?? '').split(/\r?\n/);
  let titles: string[] = [];
  const mustInclude: MustIncludeItem[] = [];
  let current: string | null = null;
  let block: string[] = [];

  const flush = (): void => {
    if (current === null) return;
    if (!/必须包含|must\s*include/i.test(current)) {
      block = [];
      return;
    }
    const bullets = block
      .filter((line) => /^\s*(?:[-*•·+]|\d+[.)、）])\s+/.test(line))
      .map((line) => line.replace(/^\s*(?:[-*•·+]|\d+[.)、）])\s+/, '').trim())
      .filter((line) => line.length > 0);
    const source =
      bullets.length > 0
        ? bullets
        : block
            .join(' ')
            .split(/[；;。]/)
            .map((part) => part.trim())
            .filter((part) => part.length > 0);
    for (const item of source) mustInclude.push({ section: current as string, text: item });
    block = [];
  };

  for (const line of lines) {
    const title = headingOf(line);
    if (title) {
      flush();
      current = title;
      if (!titles.includes(title)) titles.push(title);
      continue;
    }
    if (current !== null) block.push(line);
  }
  flush();

  // 模型把七个小节压成「目标：…」行内式时，上面的 headingOf 一个有意的返回 null。
  // 这里不猜标题：只用调用方传入的场景 schema，再用 hasSectionLine 逐节确认基线里
  // 确实存在，避免「目标语言」被「目标」误命中，也不凭空造出基线没有的节。
  let titlesFrom: SpecOutline['titlesFrom'] = 'parsed';
  const fallback = (options.fallbackTitles ?? []).filter((title) => hasSectionLine(text, title));
  if (titles.length < 3 && fallback.length > titles.length) {
    titles = [...new Set(fallback)];
    titlesFrom = 'schema';
  }
  return { titles, mustInclude, titlesFrom };
}

/**
 * 「必须保留」= 基线的小节标题 + 「必须包含」条目。
 *
 * 只解析基线，不引用用例里的 expectSections：否则用例写错会和判定一起错，
 * 看不出模型到底改丢了什么。
 */
export function extractMustKeep(baselineText: string, fallbackTitles?: string[]): MustKeep {
  const outline = parseSpecOutline(baselineText, { fallbackTitles });
  return { titles: outline.titles, mustInclude: outline.mustInclude };
}

const CHINESE_DIGITS: Record<string, number> = {
  零: 0,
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

const CHINESE_MULTIPLIERS: Record<string, number> = { 十: 10, 百: 100, 千: 1000 };

/**
 * 0.53.25：解析「三十」「六十」「一百二十」这类中文数词。
 * 只接受正则已经限定的字表；返回 null 表示不转换（宁可不归一，也不猜）。
 */
function parseChineseNumber(raw: string): number | null {
  let total = 0;
  let digit = 0;
  let seen = false;
  for (const char of raw) {
    if (Object.prototype.hasOwnProperty.call(CHINESE_DIGITS, char)) {
      digit = CHINESE_DIGITS[char];
      seen = true;
      continue;
    }
    const multiplier = CHINESE_MULTIPLIERS[char];
    if (multiplier === undefined) return null;
    // 「十五」的十前面没有数词，按 1 个十算；「百」单独用不猜。
    if (digit === 0 && char === '十') digit = 1;
    total += digit * multiplier;
    digit = 0;
    seen = true;
  }
  if (!seen) return null;
  const value = total + digit;
  return value > 0 ? value : null;
}

/**
 * 「中文数词 + 计量单位」才归一，单位表与 extractConstraintAnchors 的数字单位保持同源语义。
 * 前面紧挨「第 / 几 / 数 / 万 / 亿」等不转换：
 * - 第二天是序数，不是 2 天；第30天本来也不抽成锚点；
 * - 几十天、数十天是模糊量，不能压成 10 天；
 * - 万一天气是「万一」，不是 1 天。
 */
const CHINESE_NUMBER_WITH_UNIT =
  /(?<![第零一二两三四五六七八九十百千万亿几数\d])([零一二两三四五六七八九十百千]+)(?=(?:个字|个月|分钟|小时|字|秒|次|天|周|月|年|条|项|页|行|列|人|份|张|台|套|元|块))/g;

/**
 * 锚点比较只看「可逐字核对」的事实，不做同义词推断。
 * `300 个字` 与 `300 字` 视为同一锚点；大小写由 normalizeForCompare 抹平。
 * 0.53.25 起补「中文数词 + 单位」：`六十秒` 与 `60秒`、`三十天` 与 `30天` 视为同一锚点。
 * 数值语义必须保持（`三十天` 不能变成 `3天`），因此按数词整体解析，不做单字映射。
 */
export function normalizeAnchorText(text: string): string {
  const normalized = normalizeForCompare(text);
  const withArabic = normalized.replace(CHINESE_NUMBER_WITH_UNIT, (whole, numeral: string) => {
    const value = parseChineseNumber(numeral);
    return value === null ? whole : String(value);
  });
  return withArabic.replace(/(\d)个(?=[字月人份张台套条项页行天周年])/g, '$1');
}

const TECH_TERMS = new Set([
  'api', 'cli', 'csv', 'css', 'docker', 'git', 'html', 'http', 'https', 'iso', 'javascript',
  'jest', 'json', 'jwt', 'markdown', 'node', 'npm', 'oauth', 'pytest', 'python', 'react',
  'readme', 'requests', 'robots', 'sdk', 'sql', 'typescript', 'unittest', 'url', 'utf', 'vite',
  'vue', 'yaml',
]);

const NUMBER_UNITS =
  /(\d+(?:\.\d+)?)\s*(个字|字|秒|次|分钟|小时|天|周|个月|月|年|条|项|页|行|列|人|份|张|台|套|元|块|美元|加元|欧元|%|％|MB|GB|KB|TB|ms|s|min|mins|minutes?|hours?|days?|weeks?|months?|years?|times?|items?|pages?|rows?|columns?|characters?|chars?|words?|files?|fields?)/gi;

/**
 * 从基线规格抽语义锚点，规则只认三类命中：
 * - 数字 + 单位（`300 字`、`2 秒`、`3 次`）；
 * - 英文标识符（全大写缩写、带 `_ . /` 或数字的 token、常见技术词、反引号内命令）；
 * - 引号内短语（`“...”` / `「...」`）。
 *
 * 不抽「必须」句里的任意短语：同义改写会被判成误报，风险登记里已明确只取
 * 数字、标识符和引号内容；`mustKeep` 继续对这些句子里的「必须包含」条目做 100% 判定。
 */
export function extractConstraintAnchors(text: string): ConstraintAnchor[] {
  const source = String(text ?? '');
  const anchors: ConstraintAnchor[] = [];
  const seen = new Set<string>();

  const add = (kind: ConstraintAnchorKind, raw: string): void => {
    const value = String(raw ?? '').replace(/\s+/g, ' ').trim();
    if (value.length < 2 || value.length > 60) return;
    const key = normalizeAnchorText(value);
    if (key.length < 2 || seen.has(key)) return;
    seen.add(key);
    anchors.push({ kind, value });
  };

  for (const match of source.matchAll(NUMBER_UNITS)) {
    const at = match.index ?? 0;
    // 「第 3 条」是列表序号，不是约束
    if (/第\s*$/.test(source.slice(Math.max(0, at - 2), at))) continue;
    add('number', `${match[1]}${match[2]}`);
  }

  for (const match of source.matchAll(/`([^`\n]{1,120})`/g)) {
    for (const token of String(match[1] ?? '').match(/[A-Za-z][A-Za-z0-9_./-]{1,40}/g) ?? []) {
      add('identifier', token);
    }
  }

  for (const match of source.matchAll(/[“「]([^”」\n]{2,60})[”」]/g)) {
    add('quoted', match[1]);
  }

  for (const match of source.matchAll(/[A-Za-z][A-Za-z0-9_./-]{1,40}/g)) {
    const token = String(match[0] ?? '');
    const lower = token.toLowerCase();
    const allUpper = token === token.toUpperCase() && /[A-Z]/.test(token);
    const internalUpper = /[A-Z]/.test(token.slice(1));
    const technicalShape = /[_./\d-]/.test(token) || token.startsWith('--');
    if (!(allUpper || internalUpper || technicalShape || TECH_TERMS.has(lower))) continue;
    add('identifier', token);
  }

  return anchors;
}

/**
 * 0.49 T3：低上限（cap≤150）下的锚点优先级。
 *
 * 120 字装不下全部 22 个锚点，逼模型「全都要」只会让它删掉数字去凑长度。
 * 这里按可执行价值排序：数字/文件路径/命令/字段名 → 全大写缩写 → 技术词 →
 * 其余英文词；取前 ceil(n×minCoverage) 个作为 mustKeep，其余标 optional。
 * 顺序保持基线出现顺序，方便模型逐段对照。
 */
export function prioritizeCriticalAnchors(
  anchors: ConstraintAnchor[],
  minCoverage = 0.8,
): { mustKeep: string[]; optional: string[] } {
  const critical = anchors.filter((anchor) => anchor.kind === 'number' || anchor.kind === 'identifier');
  const priority = (anchor: ConstraintAnchor): number => {
    const value = String(anchor.value ?? '').trim();
    if (anchor.kind === 'number') return /项$/.test(value) ? 2 : 4;
    if (/[./_\-]/.test(value)) return 4;
    if (value === value.toUpperCase() && /[A-Z]/.test(value)) {
      return /^(CSS|HTML)$/i.test(value) ? 1 : 3;
    }
    if (TECH_TERMS.has(value.toLowerCase())) return 2;
    return 2;
  };
  const ranked = critical
    .map((anchor, index) => ({ anchor, index, score: priority(anchor) }))
    .sort((left, right) => right.score - left.score || left.index - right.index);
  const mustCount = Math.max(0, Math.min(critical.length, Math.ceil(critical.length * minCoverage)));
  const mustSet = new Set(ranked.slice(0, mustCount).map((item) => item.anchor.value));
  return {
    mustKeep: critical.filter((anchor) => mustSet.has(anchor.value)).map((anchor) => anchor.value),
    optional: critical.filter((anchor) => !mustSet.has(anchor.value)).map((anchor) => anchor.value),
  };
}

/** 0.50 T1：把锚点映射回基线小节，cap-first 提示词按小节点名，避免模型把锚点搬丢。 */
export interface AnchorSectionHint {
  section: string;
  anchors: string[];
}

export function anchorSectionHints(
  baselineText: string,
  anchors: string[],
  fallbackTitles: string[] = [],
): AnchorSectionHint[] {
  const text = String(baselineText ?? '');
  const titles = parseSpecOutline(text, { fallbackTitles }).titles;
  const wanted = [...new Set((anchors ?? []).map((item) => String(item ?? '').trim()).filter((item) => item.length > 0))];
  if (titles.length === 0 || wanted.length === 0) return [];
  const starts: Array<{ title: string; offset: number }> = [];
  let offset = 0;
  for (const line of text.split(/\r?\n/)) {
    const cleaned = line.trim().replace(/^#{1,6}\s*/, '').replace(/^[-*•·+]\s+/, '').replace(/\*\*/g, '').trim();
    const title = titles.find(
      (item) =>
        cleaned === item ||
        cleaned.startsWith(`${item}：`) ||
        cleaned.startsWith(`${item}:`) ||
        cleaned.startsWith(`${item} `) ||
        cleaned.startsWith(`${item}（`) ||
        cleaned.startsWith(`${item}(`),
    );
    if (title && !starts.some((start) => start.offset === offset)) starts.push({ title, offset });
    offset += line.length + 1;
  }
  if (starts.length === 0) return [];
  const grouped = new Map<string, string[]>();
  for (const anchor of wanted) {
    const at = text.indexOf(anchor);
    if (at < 0) continue;
    let section = starts[0].title;
    for (const start of starts) {
      if (start.offset <= at) section = start.title;
      else break;
    }
    const list = grouped.get(section) ?? [];
    if (!list.includes(anchor)) list.push(anchor);
    grouped.set(section, list);
  }
  return [...grouped.entries()].map(([section, items]) => ({ section, anchors: items }));
}

/** 去掉指定小节后再抽锚点：删段类用例不应因为「被要求删除的内容」扣覆盖率 */
function removeSections(text: string, titles: string[], allSections: string[] = []): string {
  const drop = new Set(titles);
  if (drop.size === 0) return text;
  // 块级标题靠「空行后的独占一行」；纯行内式基线则是「标题：正文」同一行。
  // 两种都要能识别，否则 drop 掉的小节里的数字会留在锚点池里。
  const boundaries = [...new Set([...titles, ...allSections])];
  const inlineTitleOf = (line: string): string | undefined => {
    const cleaned = line
      .trim()
      .replace(/^[-*•·+]\s+/, '')
      .replace(/\*\*/g, '')
      .replace(/`/g, '')
      .trim();
    const colon = cleaned.search(/[：:]/);
    if (colon <= 0) return undefined;
    const label = cleaned.slice(0, colon).trim();
    return boundaries.find((title) => normalizeForCompare(title) === normalizeForCompare(label));
  };
  const kept: string[] = [];
  let skipping = false;
  let previousBlank = true;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    const inlineTitle = inlineTitleOf(line);
    if (inlineTitle) {
      skipping = drop.has(inlineTitle);
      if (!skipping) kept.push(line);
      previousBlank = trimmed.length === 0;
      continue;
    }
    const title = headingOf(line);
    // 只把「空行后的独占一行」当小节起点：正文里「使用 UI 按钮」这类短语
    // 也可能被 headingOf 认成标题，不能因此提前结束被删小节。
    if (title && previousBlank) skipping = drop.has(title);
    if (!skipping) kept.push(line);
    previousBlank = trimmed.length === 0;
  }
  return kept.join('\n');
}

/**
 * 基线锚点在结果中的逐字覆盖率。
 * allSections 用于纯行内式基线：没有空行时，靠全部标题识别下一节，
 * 否则 drop 掉第一节后会把整段后文都当成被删内容。
 */
export function anchorCoverage(
  baselineText: string,
  resultText: string,
  excludeSections: string[] = [],
  allSections: string[] = [],
): AnchorCoverage {
  const baseline = removeSections(baselineText, excludeSections, allSections);
  return coverageOfAnchors(extractConstraintAnchors(baseline), resultText);
}

/**
 * 按锚点类型过滤后的覆盖率：低上限压缩只用数字/标识符做硬门禁，
 * 引号短语仍保留在报告里，但不强迫模型在 120 字内全部塞回。
 */
export function anchorCoverageFor(
  baselineText: string,
  resultText: string,
  kinds?: ConstraintAnchorKind[],
): AnchorCoverage {
  const all = extractConstraintAnchors(baselineText);
  const anchors = kinds ? all.filter((anchor) => kinds.includes(anchor.kind)) : all;
  return coverageOfAnchors(anchors, resultText);
}

function coverageOfAnchors(anchors: ConstraintAnchor[], resultText: string): AnchorCoverage {
  const result = normalizeAnchorText(resultText);
  const missing: string[] = [];
  let hit = 0;
  for (const anchor of anchors) {
    if (result.includes(normalizeAnchorText(anchor.value))) hit += 1;
    else missing.push(anchor.value);
  }
  return {
    total: anchors.length,
    hit,
    coverage: anchors.length === 0 ? 1 : round(hit / anchors.length),
    missing,
    anchors,
  };
}

/** 与 spec-quality 的 todoCount 同义：优先数「待确认」段条目，否则数去重后的占位 */
export function countTodos(text: string): number {
  const lines = String(text ?? '').split('\n');
  const heading = lines.findIndex((line) => /^\s*(待确认(?:项)?|待补充项|To confirm|TODO list)/i.test(line.trim()));
  if (heading >= 0) {
    const items = lines
      .slice(heading + 1)
      .filter((line) => /^\s*(?:[-*•·]|\d+[.)、])\s*/.test(line))
      .filter((line) => line.trim().length > 0);
    if (items.length > 0) return items.length;
  }
  const labels = [...String(text ?? '').matchAll(/【待补充：([^】]*?)】/g)]
    .map((match) => match[1].trim().replace(/[。；;，,]/g, ''))
    .filter((label) => label.length > 0 && label !== '缺什么');
  return new Set(labels).size;
}

function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function pct(part: number, whole: number): number {
  if (whole <= 0) return 0;
  return round((part / whole) * 100, 1);
}

export interface JudgeRefineArgs {
  baselineText: string;
  resultText: string;
  expectation: RefineExpectation;
  /** 基线解析不足时由调用方传入场景 schema 标题；判定仍逐节验证存在 */
  fallbackTitles?: string[];
}

/**
 * 按指令类型判定一次 refine。
 *
 * 共同门槛：结果非空、`sectionsHit ≥ 0.8`、`todoCount ≤ 5`、原 `mustKeep` 不丢。
 * 分类门槛：
 * - shorten：字数下降 ≥ 20%，且若给了 capChars，字数不超过上限 +10%；
 * - drop：指定小节真的消失，其余小节全部保留；
 * - add：新条目出现，原始 mustKeep 100% 保留，字数不超过基线 +10%。
 */
export function judgeRefine(args: JudgeRefineArgs): RefineVerdict {
  const { baselineText, resultText, expectation } = args;
  const baseline = extractMustKeep(baselineText, args.fallbackTitles);
  const resultNorm = normalizeForCompare(resultText);
  const reasons: string[] = [];

  const dropSections = (expectation.dropSections ?? []).filter((title) => title.trim().length > 0);
  const dropSet = new Set(dropSections);
  const expectedSections = baseline.titles.filter((title) => !dropSet.has(title));
  const missingSections = expectedSections.filter((title) => !hasSectionLine(resultText, title));
  const sectionsHit = expectedSections.length === 0 ? 1 : round((expectedSections.length - missingSections.length) / expectedSections.length);
  const droppedStillPresent = dropSections.filter((title) => hasSectionLine(resultText, title));

  const keptMustInclude = baseline.mustInclude.filter((item) => !dropSet.has(item.section));
  const mustKeepLabels = [...expectedSections, ...keptMustInclude.map((item) => item.text)];
  const mustKeepMissing: string[] = [];
  for (const title of expectedSections) {
    if (!hasSectionLine(resultText, title)) mustKeepMissing.push(`小节：${title}`);
  }
  for (const item of keptMustInclude) {
    if (!resultNorm.includes(normalizeForCompare(item.text))) mustKeepMissing.push(`必须包含：${item.text}`);
  }
  const mustKeepTotal = mustKeepLabels.length;
  const mustKeepHitCount = mustKeepTotal - mustKeepMissing.length;
  const mustKeepHit = mustKeepTotal === 0 ? 1 : round(mustKeepHitCount / mustKeepTotal);
  const anchors = anchorCoverage(baselineText, resultText, dropSections, baseline.titles);
  // 0.49 T3：短规格把数字/标识符单独算一遍。引号短语在低上限下允许省略，
  // 但数字与字段名是「照做」的硬事实，不能被压缩悄悄删掉。
  const criticalAnchors = anchorCoverageFor(
    dropSections.length > 0 ? removeSections(baselineText, dropSections, baseline.titles) : baselineText,
    resultText,
    ['number', 'identifier'],
  );

  const baselineChars = baselineText.length;
  const resultChars = resultText.length;
  const lengthUnit = expectation.lengthUnit ?? 'chars';
  const baselineLength = lengthUnit === 'hanzi' ? countHanzi(baselineText) : baselineChars;
  const resultLength = lengthUnit === 'hanzi' ? countHanzi(resultText) : resultChars;
  const charsDelta = resultChars - baselineChars;
  const rawCharsDropPct = baselineChars === 0 ? 0 : pct(baselineChars - resultChars, baselineChars);
  // 0.53.17：降幅必须与 cap 用同一把尺子。中文短规格按汉字，英文/无单位仍按原始字符；
  // 原始字符降幅只保留为诊断字段，避免标题、换行、JSON 示例把降幅稀释后误判。
  const charsDropPct = baselineLength === 0 ? 0 : pct(baselineLength - resultLength, baselineLength);
  const todoCount = countTodos(resultText);
  const baselineTodoCount = countTodos(baselineText);

  const added = expectation.addMustInclude?.trim() ?? '';
  let addedPresent: RefineVerdict['addedPresent'] = null;
  let addedMatchedAlias: string | null = null;
  if (added.length > 0) {
    if (resultNorm.includes(normalizeForCompare(added))) {
      addedPresent = 'literal';
    } else {
      const alias = (expectation.addAliases ?? [])
        .map((item) => String(item ?? '').trim())
        .find((item) => item.length > 0 && resultNorm.includes(normalizeForCompare(item)));
      if (alias) {
        addedPresent = 'alias';
        addedMatchedAlias = alias;
      } else {
        addedPresent = false;
      }
    }
  }

  const capChars = Number.isFinite(expectation.capChars) && (expectation.capChars ?? 0) > 0 ? Number(expectation.capChars) : null;
  const capTolerance = Number.isFinite(expectation.capTolerancePct)
    ? Number(expectation.capTolerancePct)
    : DEFAULT_CAP_TOLERANCE_PCT;
  const capLimit = capChars === null ? null : Math.round(capChars * (1 + capTolerance / 100));
  const capRespected = capLimit === null ? null : resultLength <= capLimit;

  if (resultText.trim().length === 0) reasons.push('结果为空');
  if (baseline.titles.length === 0) reasons.push('基线解析不出小节标题');
  if (missingSections.length > 0) reasons.push(`丢失小节：${missingSections.join('、')}`);
  if (sectionsHit < DEFAULT_MIN_SECTIONS_HIT) reasons.push(`sectionsHit ${sectionsHit} < ${DEFAULT_MIN_SECTIONS_HIT}`);
  if (todoCount > DEFAULT_MAX_TODO) reasons.push(`todoCount ${todoCount} > ${DEFAULT_MAX_TODO}`);

  if (expectation.kind === 'shorten') {
    const minDrop = Number.isFinite(expectation.minCharDropPct)
      ? Number(expectation.minCharDropPct)
      : DEFAULT_MIN_CHAR_DROP_PCT;
    if (charsDropPct < minDrop) {
      const unitLabel = lengthUnit === 'hanzi' ? '汉字' : '字符';
      reasons.push(
        `字数只降 ${charsDropPct}%（${unitLabel}口径；原始字符 ${rawCharsDropPct}%），` +
          `要求 ≥ ${minDrop}%：补充要求没生效`,
      );
    }
    // 上限只记录不判失败：T3 对精简类的要求是「字数下降 ≥20%」。0.36 两次实跑
    // 分别落到 320 / 461 字（上限 300），命中与否取决于模型自控，当门禁会让
    // 基线随一次采样漂移；确定性收敛留给 0.37 的二次压缩。
    // 0.49 T3：短规格（cap≤150）显式开启后，上限与锚点才进 pass；主路径不变。
    if (expectation.enforceCapRespected === true && capRespected === false) {
      reasons.push(`超出上限：${resultLength} > ${capLimit}（cap ${capChars}）`);
    }
  }

  const minAnchorCoverage = Number.isFinite(expectation.minAnchorCoverage)
    ? Number(expectation.minAnchorCoverage)
    : null;
  if (minAnchorCoverage !== null && anchors.coverage < minAnchorCoverage) {
    reasons.push(`锚点覆盖 ${anchors.coverage} < ${minAnchorCoverage}：压缩删掉了原文事实`);
  }
  const minCriticalAnchorCoverage = Number.isFinite(expectation.minCriticalAnchorCoverage)
    ? Number(expectation.minCriticalAnchorCoverage)
    : null;
  if (minCriticalAnchorCoverage !== null && criticalAnchors.coverage < minCriticalAnchorCoverage) {
    reasons.push(
      `数字/标识符锚点 ${criticalAnchors.coverage} < ${minCriticalAnchorCoverage}：缺 ${criticalAnchors.missing.join('、')}`,
    );
  }

  if (expectation.kind === 'drop') {
    if (droppedStillPresent.length > 0) reasons.push(`应删除的小节仍在：${droppedStillPresent.join('、')}`);
    if (mustKeepMissing.length > 0) reasons.push(`其余小节/约束被删：${mustKeepMissing.join('；')}`);
  }

  if (expectation.kind === 'add') {
    if (addedPresent === false) reasons.push(`新条目未出现：${added}`);
    if (mustKeepMissing.length > 0) reasons.push(`原约束被删：${mustKeepMissing.join('；')}`);
    // 涨幅只记录不判失败：T3 对增项类的要求是「新条目出现 + 原 mustKeep 100%」，
    // 用涨幅当门槛会反过来逼模型为凑字数删内容。
  }

  const allowGrowth = Number.isFinite(expectation.allowGrowthPct) ? Number(expectation.allowGrowthPct) : DEFAULT_ALLOW_GROWTH_PCT;
  const growthLimit = Math.round(baselineChars * (1 + allowGrowth / 100));

  return {
    kind: expectation.kind,
    pass: reasons.length === 0,
    reasons,
    baselineChars,
    resultChars,
    baselineLength,
    resultLength,
    lengthUnit,
    charsDelta,
    charsDropPct,
    rawCharsDropPct,
    baselineTodoCount,
    todoCount,
    expectedSections,
    missingSections,
    sectionsHit,
    mustKeepTotal,
    mustKeepHitCount,
    mustKeepHit,
    mustKeepMissing,
    anchorTotal: anchors.total,
    anchorHit: anchors.hit,
    anchorCoverage: anchors.coverage,
    anchorMissing: anchors.missing,
    criticalAnchorTotal: criticalAnchors.total,
    criticalAnchorHit: criticalAnchors.hit,
    criticalAnchorCoverage: criticalAnchors.coverage,
    criticalAnchorMissing: criticalAnchors.missing,
    droppedSectionsGone: droppedStillPresent.length === 0,
    droppedStillPresent,
    addedPresent,
    addedMatchedAlias,
    capChars,
    capLimit,
    capRespected,
    growthLimit,
    withinGrowth: resultChars <= growthLimit,
  };
}
