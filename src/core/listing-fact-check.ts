/**
 * E5b（E07）：试点 Listing 事实核对（主动选择、默认关闭）。
 *
 * 纯函数、确定性、无网络/模型/当前日期/全局状态依赖。
 * A-92：输入集合直接复用 ad-review.ts 的 collectAdReviewInput（固定顺序、trim 去重、换行拼接）。
 */
import {
  collectAdReviewInput,
  type AdReviewRequestFields,
  type CollectedAdReviewInput,
} from './ad-review.js';

export const LISTING_FACT_CHECK_TEMPLATE = 'listing_fact_check' as const;
export type ListingFactCheckTemplate = typeof LISTING_FACT_CHECK_TEMPLATE;
export type ListingFactAttribute = 'quantity' | 'dimensions' | 'material' | 'color';
export type ListingFactUnknownReason = 'missing' | 'ambiguous_unit' | 'conflict';

export interface ListingFactConfirmed {
  attribute: ListingFactAttribute;
  value: string;
  unit: string | null;
  quote: string;
  sourceField: string;
  /** 仅用于多值材质/颜色或尺寸组件分组比对；不改变主字段语义。 */
  values?: string[];
  dimension?: string;
  group?: string;
}

export interface ListingFactUnknown {
  attribute: ListingFactAttribute;
  reason: ListingFactUnknownReason;
  detail?: string;
}

export interface ListingFactForbiddenExpression {
  text: string;
  reason: string;
  source: 'input' | 'policy_rule';
  quote?: string;
}

export interface ListingFactCandidateCheck {
  passed: boolean;
  blocked: boolean;
  reasonCodes: string[];
  details?: string[];
}

export interface ListingFactCheck {
  schemaVersion: 1;
  enabled: true;
  template: ListingFactCheckTemplate;
  source: 'current_request';
  sourceFields: string[];
  confirmed: ListingFactConfirmed[];
  unknown: ListingFactUnknown[];
  forbiddenExpressions: ListingFactForbiddenExpression[];
  candidateCheck: ListingFactCandidateCheck;
}

interface Segment {
  field: string;
  start: number;
  end: number;
}

interface Selection<T extends string> {
  attribute: T;
  value: string;
  unit: string | null;
  quote: string;
  sourceField: string;
  values?: string[];
  dimension?: string;
  group?: string;
}

interface AttributeAnalysis<T extends ListingFactAttribute> {
  items: Selection<T>[];
  allItems?: Selection<T>[];
  reason?: ListingFactUnknownReason;
  detail?: string;
}

/** 可选 template 校验：缺省/null 不启用；仅字符串 'listing_fact_check' 启用；其余非法。 */
export function parseListingFactTemplate(
  value: unknown,
): { ok: true; template?: ListingFactCheckTemplate } | { ok: false } {
  if (value === undefined || value === null) return { ok: true };
  if (value === LISTING_FACT_CHECK_TEMPLATE) return { ok: true, template: LISTING_FACT_CHECK_TEMPLATE };
  return { ok: false };
}

const ATTRIBUTE_ORDER: ListingFactAttribute[] = ['quantity', 'dimensions', 'material', 'color'];

const ATTRIBUTE_LABELS: Record<ListingFactAttribute, { zh: string; en: string }> = {
  quantity: { zh: '件数/数量', en: 'Quantity' },
  dimensions: { zh: '尺寸', en: 'Dimensions' },
  material: { zh: '材质', en: 'Material' },
  color: { zh: '颜色', en: 'Color' },
};

const UNKNOWN_REASON_LABELS: Record<ListingFactUnknownReason, { zh: string; en: string }> = {
  missing: { zh: '缺失', en: 'missing' },
  ambiguous_unit: { zh: '单位缺失或量词不明', en: 'missing or ambiguous unit' },
  conflict: { zh: '冲突', en: 'conflicting values' },
};

const POLICY_RULES: Array<{ text: string; reason: string; re: RegExp }> = [
  { text: 'best seller', reason: 'absolute_ranking_claim', re: /\bbest[\s-]?seller\b/i },
  { text: 'best-selling', reason: 'absolute_ranking_claim', re: /\bbest[\s-]?selling\b/i },
  { text: '#1', reason: 'absolute_ranking_claim', re: /#\s*1\b/i },
  { text: 'No.1', reason: 'absolute_ranking_claim', re: /\bno\.?\s*1\b/i },
  { text: 'top 1', reason: 'absolute_ranking_claim', re: /\btop\s*1\b/i },
  {
    text: '100% guarantee',
    reason: 'unsubstantiated_guarantee',
    re: /100\s*%\s*(?:guarantee(?:d)?|satisfaction|money[\s-]?back|effective|safe|risk[\s-]?free)/i,
  },
  { text: 'guaranteed', reason: 'unsubstantiated_guarantee', re: /\bguarantee(?:d|s)?\b/i },
  { text: 'risk-free', reason: 'unsubstantiated_safety_claim', re: /\brisk[\s-]?free\b/i },
  { text: 'perfect', reason: 'absolute_claim', re: /\bperfect\b/i },
  { text: 'never fails', reason: 'absolute_claim', re: /\bnever\s+fails?\b/i },
  { text: '永久', reason: 'absolute_claim', re: /永久/ },
  { text: '绝对', reason: 'absolute_claim', re: /绝对(?!化)/ },
  { text: '零风险', reason: 'unsubstantiated_safety_claim', re: /零风险/ },
  { text: '疗效保证', reason: 'unsubstantiated_efficacy_claim', re: /疗效保证/ },
  { text: 'FDA approved', reason: 'unverified_certification_claim', re: /\bfda\s+approved\b/i },
];

const QTY_UNIT_PATTERN =
  '(?:pieces?|piece|pcs|sets?|set|packs?|pack|pairs?|pair|boxes?|box|件|个|只|套|双|包|箱|盒|张|片|支|条|组|对|枚)';
const QTY_MATCH_RE = new RegExp(
  `(?<![\\d.])(\\d+(?:\\.\\d+)?)\\s*(${QTY_UNIT_PATTERN})(?![A-Za-z])`,
  'gi',
);
const QTY_LABEL_RE = /(?:数量|件数|qty|quantity)\s*[:：=]?\s*(\d+(?:\.\d+)?)\s*([^\s,，。;；]{0,6})?/gi;

const DIM_UNIT_PATTERN = '(?:毫米|厘米|英寸|英尺|inch(?:es)?|mm|cm|in|ft|m)';
const DIM_CHAIN_RE = new RegExp(
  `(?<![\\d.])\\d+(?:\\.\\d+)?\\s*(?:${DIM_UNIT_PATTERN})?(?:\\s*[×xX*]\\s*\\d+(?:\\.\\d+)?\\s*(?:${DIM_UNIT_PATTERN})?)+(?![A-Za-z])`,
  'gi',
);
const DIM_AXIS_RE = new RegExp(
  `(?:长度|宽度|高度|长|宽|高|length|width|height)\\s*[:：=]?\\s*(\\d+(?:\\.\\d+)?)(?!\\d)\\s*(${DIM_UNIT_PATTERN})?(?![A-Za-z])`,
  'gi',
);
const DIM_SIZE_SINGLE_RE = new RegExp(
  `(?:尺寸|规格尺寸|size|dimensions?)\\s*[:：=]?\\s*(\\d+(?:\\.\\d+)?)(?!\\d)\\s*(${DIM_UNIT_PATTERN})?(?!\\s*[×xX*])(?![A-Za-z])`,
  'gi',
);

const MATERIAL_LABEL_RE =
  /(?:材质|材料|面料|materials?)\s*[:：=为是]?\s*(.+?)(?=\s*(?:材质|材料|面料|颜色|色号|尺寸|规格|数量|件数|禁用表达|禁用词|禁用短语|banned|forbidden|materials?|colou?r|size|dimensions?|quantity|qty)\s*[:：=]|[\n\r；;。]|$)/gi;
const MATERIAL_EXPLICIT_RE = /([A-Za-z0-9\u4e00-\u9fa5]{1,12})材质/g;
const MATERIAL_MADE_OF_RE = /\bmade\s+of\s+([A-Za-z0-9 +/&.,-]{1,40})/gi;
const MATERIAL_KNOWN_QUALITY_RE = /(?:不锈钢|ABS|PVC|棉|木|塑料|玻璃|金属|陶瓷|皮革|橡胶|硅胶|铝|铁|铜|纸|竹|布|麻|丝|羊毛)质/gi;

const COLOR_LABEL_RE =
  /(?:颜色|色号|colou?r)\s*[:：=为是]?\s*(.+?)(?=\s*(?:材质|材料|面料|颜色|色号|尺寸|规格|数量|件数|禁用表达|禁用词|禁用短语|banned|forbidden|materials?|colou?r|size|dimensions?|quantity|qty)\s*[:：=]|[\n\r；;。]|$)/gi;
const COLOR_TERM_SRC =
  '(?:红色|黑色|白色|蓝色|绿色|黄色|灰色|紫色|粉色|橙色|棕色|银色|金色|米色|透明色|透明|多色|彩色|red|black|white|blue|green|yellow|gray|grey|purple|pink|orange|brown|silver|gold|beige|clear|transparent|multicolor|multi-color)';
const COLOR_TERM_RE = new RegExp(`(?<![A-Za-z])${COLOR_TERM_SRC}(?![A-Za-z])`, 'gi');

const INPUT_FORBIDDEN_LABEL_RE =
  /(?:禁用表达|禁用词|禁用短语|禁用话术|banned\s+(?:words?|expressions?|phrases?)|forbidden\s+(?:words?|expressions?|phrases?))\s*[:：=]?\s*([^\n\r。；;]+)/gi;
const INPUT_FORBIDDEN_VERB_RE =
  /(?:不要|不得|不能|不可|禁止|严禁|避免)\s*(?:写|使用|出现|包含|提及|用|写出|写进|写)?\s*([“"'「《][^”"'」》]{1,40}[”"'」》])/gi;
const INPUT_FORBIDDEN_BARE_RE =
  /(?:不要|不得|不能|不可|禁止|严禁|避免)\s*(?:写|使用|出现|包含|提及|用|写出|写进|写)\s*([^\n\r，,。；;、/“”"'「」《》]{1,40})/gi;

const FIELD_KEYS: Array<keyof AdReviewRequestFields> = ['sourceText', 'constraintText', 'baseText', 'text'];

function normalizeWidth(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    let ch = text[i];
    if (code >= 0xff10 && code <= 0xff19) ch = String.fromCharCode(code - 0xfee0);
    else if (code >= 0xff21 && code <= 0xff3a) ch = String.fromCharCode(code - 0xfee0);
    else if (code >= 0xff41 && code <= 0xff5a) ch = String.fromCharCode(code - 0xfee0);
    else if (code === 0x3000) ch = ' ';
    else if (ch === '：') ch = ':';
    else if (ch === '，') ch = ',';
    else if (ch === '；') ch = ';';
    else if (ch === '／') ch = '/';
    else if (ch === '－') ch = '-';
    else if (ch === '．') ch = '.';
    out += ch;
  }
  return out;
}

function compactNormalize(text: string): string {
  return normalizeWidth(text).replace(/\s+/g, ' ').trim().toLowerCase();
}

function canonicalNumber(value: string): string {
  return value.trim();
}

function canonicalDimUnit(unit: string | null | undefined): string {
  return (unit || '').trim().toLowerCase();
}

function canonicalMaterialToken(value: string): string {
  return normalizeWidth(value).replace(/\s+/g, '').trim().toLowerCase();
}

function canonicalColorToken(value: string): string {
  let v = normalizeWidth(value).replace(/\s+/g, '').trim().toLowerCase();
  if (v.endsWith('色') && v.length > 1) v = v.slice(0, -1);
  if (v === '灰色' || v === 'grey') v = 'gray';
  if (v === '透明色') v = '透明';
  if (v === 'multicolor' || v === 'multi-color') v = 'multicolor';
  return v;
}

function sliceQuote(original: string, start: number, end: number): string {
  return original.slice(start, end).trim();
}

function makeSegments(collected: CollectedAdReviewInput, rawFields?: AdReviewRequestFields): Segment[] {
  const original = collected.combined;
  if (rawFields) {
    const out: Segment[] = [];
    let cursor = 0;
    for (const field of collected.sourceFields) {
      const key = field as keyof AdReviewRequestFields;
      if (!FIELD_KEYS.includes(key)) continue;
      const raw = rawFields[key];
      if (typeof raw !== 'string') continue;
      const value = raw.trim();
      if (value.length === 0) continue;
      let idx = original.indexOf(value, cursor);
      if (idx < 0) idx = original.indexOf(value);
      if (idx < 0) continue;
      out.push({ field, start: idx, end: idx + value.length });
      cursor = idx + value.length;
    }
    if (out.length > 0) return out;
  }
  if (collected.sourceFields.length <= 1) {
    return [{ field: collected.sourceFields[0] || 'text', start: 0, end: original.length }];
  }
  const lines = original.split('\n');
  const out: Segment[] = [];
  let cursor = 0;
  for (let i = 0; i < lines.length && i < collected.sourceFields.length; i += 1) {
    const line = lines[i];
    out.push({ field: collected.sourceFields[i], start: cursor, end: cursor + line.length });
    cursor += line.length + 1;
  }
  if (out.length > 0) return out;
  return [{ field: collected.sourceFields[0] || 'text', start: 0, end: original.length }];
}

function sourceFieldAt(segments: Segment[], start: number, end: number): string {
  for (const seg of segments) {
    if (start >= seg.start && start < seg.end) return seg.field;
  }
  for (const seg of segments) {
    if (end > seg.start && end <= seg.end) return seg.field;
  }
  return segments.length > 0 ? segments[0].field : 'text';
}

function splitListTokens(raw: string): string[] {
  let cleaned = raw.trim();
  const stop = cleaned.search(
    /(?:材质|材料|面料|颜色|色号|尺寸|规格|数量|件数|material(?:s)?|colou?r|size|dimensions?|quantity|qty)\s*[:：=]/i,
  );
  if (stop > 0) cleaned = cleaned.slice(0, stop);
  cleaned = cleaned.replace(/^[\s:：=为是]+/, '').replace(/[\s。；;]+$/, '');
  const parts = cleaned
    .split(/\s*(?:\/|、|,|\+|&|和|及|\band\b)\s*/i)
    .map((p) => p.replace(/^[\s“"'「《]+|[\s”"'」》]+$/g, '').trim())
    .filter((p) => p.length > 0);
  return parts.filter(
    (p) =>
      !/^(?:未知|未提供|待定|无|没有|暂无|不适用|缺失|歧义|冲突|unknown|missing|ambiguous|conflict|tbd|na|n\/a|none)(?:\s*[（(].*)?$/i.test(
        p,
      ),
  );
}

function extractQuantity(
  original: string,
  scan: string,
  segments: Segment[],
): AttributeAnalysis<'quantity'> {
  const items: Selection<'quantity'>[] = [];
  const seen = new Set<string>();
  QTY_MATCH_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = QTY_MATCH_RE.exec(scan)) !== null) {
    const value = canonicalNumber(match[1]);
    const unit = match[2];
    const quote = sliceQuote(original, match.index, match.index + match[0].length);
    const key = `${value}|${unit.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({
      attribute: 'quantity',
      value,
      unit,
      quote,
      sourceField: sourceFieldAt(segments, match.index, match.index + match[0].length),
    });
  }
  let ambiguous = false;
  QTY_LABEL_RE.lastIndex = 0;
  while ((match = QTY_LABEL_RE.exec(scan)) !== null) {
    const number = match[1];
    const after = (match[2] || '').trim();
    if (after.length === 0) {
      ambiguous = true;
      continue;
    }
    // 若同一处已由标准量词匹配捕获，则不是歧义。
    const localStart = match.index;
    const localEnd = match.index + match[0].length;
    const covered = items.some((item) => {
      const idx = scan.indexOf(item.value, localStart);
      return idx >= localStart && idx < localEnd;
    });
    if (!covered) ambiguous = true;
  }
  if (items.length > 1) {
    return {
      items: [],
      allItems: items,
      reason: 'conflict',
      detail: '同一属性存在多个无法区分的数量值',
    };
  }
  if (ambiguous) {
    return { items: [], reason: 'ambiguous_unit', detail: '数量缺单位或量词不明' };
  }
  if (items.length === 1) return { items };
  return { items: [], reason: 'missing', detail: '未提供件数/数量' };
}

interface DimensionComponent {
  value: string;
  unit: string | null;
}

interface DimensionExpression {
  components: DimensionComponent[];
  quote: string;
  sourceField: string;
  dimension?: string;
  group: string;
}

function parseDimensionUnitPart(part: string): DimensionComponent | null {
  const m = part.match(new RegExp(`^(\\d+(?:\\.\\d+)?)\\s*(${DIM_UNIT_PATTERN})?$`, 'i'));
  if (!m) return null;
  return { value: canonicalNumber(m[1]), unit: m[2] || null };
}

function dimensionGroupSignature(components: Array<{ value: string; unit: string | null }>): string {
  return components.map((c) => `${c.value}:${canonicalDimUnit(c.unit)}`).join('|');
}

function extractDimensions(
  original: string,
  scan: string,
  segments: Segment[],
): AttributeAnalysis<'dimensions'> {
  const expressions: DimensionExpression[] = [];
  let ambiguous = false;

  DIM_CHAIN_RE.lastIndex = 0;
  let chainMatch: RegExpExecArray | null;
  while ((chainMatch = DIM_CHAIN_RE.exec(scan)) !== null) {
    const raw = chainMatch[0];
    const parts = raw.split(/\s*[×xX*]\s*/).map((p) => p.trim()).filter(Boolean);
    if (parts.length < 2) continue;
    const parsed = parts.map(parseDimensionUnitPart);
    if (parsed.some((p) => p === null)) {
      ambiguous = true;
      continue;
    }
    const comps = parsed as DimensionComponent[];
    const lastHasUnit = comps[comps.length - 1].unit !== null;
    const earlierAllMissing = comps.slice(0, -1).every((c) => c.unit === null);
    if (lastHasUnit && earlierAllMissing) {
      const shared = comps[comps.length - 1].unit;
      for (const c of comps) c.unit = shared;
    } else if (comps.some((c) => c.unit === null)) {
      ambiguous = true;
      continue;
    }
    const quote = sliceQuote(original, chainMatch.index, chainMatch.index + raw.length);
    const group = dimensionGroupSignature(comps);
    // 同一链表达式去重
    if (!expressions.some((e) => e.group === group && e.quote === quote)) {
      expressions.push({
        components: comps,
        quote,
        sourceField: sourceFieldAt(segments, chainMatch.index, chainMatch.index + raw.length),
        dimension: 'size',
        group,
      });
    }
  }

  const axisItems: Array<{ axis: string; component: DimensionComponent; quote: string; sourceField: string }> = [];
  const seenAxes = new Map<string, string>();
  let axisConflict = false;
  DIM_AXIS_RE.lastIndex = 0;
  let axisMatch: RegExpExecArray | null;
  while ((axisMatch = DIM_AXIS_RE.exec(scan)) !== null) {
    const axisRaw = axisMatch[0].slice(0, axisMatch[0].indexOf(axisMatch[1])).replace(/[\s:：=]/g, '');
    let axis = 'size';
    if (/^(?:长度?|length)$/i.test(axisRaw)) axis = 'length';
    else if (/^(?:宽度?|width)$/i.test(axisRaw)) axis = 'width';
    else if (/^(?:高度?|height)$/i.test(axisRaw)) axis = 'height';
    const comp: DimensionComponent = {
      value: canonicalNumber(axisMatch[1]),
      unit: axisMatch[2] || null,
    };
    if (comp.unit === null) {
      ambiguous = true;
      continue;
    }
    const quote = sliceQuote(original, axisMatch.index, axisMatch.index + axisMatch[0].length);
    const sig = `${axis}:${comp.value}:${canonicalDimUnit(comp.unit)}`;
    if (seenAxes.has(axis) && seenAxes.get(axis) !== sig) axisConflict = true;
    else seenAxes.set(axis, sig);
    axisItems.push({
      axis,
      component: comp,
      quote,
      sourceField: sourceFieldAt(segments, axisMatch.index, axisMatch.index + axisMatch[0].length),
    });
  }

  DIM_SIZE_SINGLE_RE.lastIndex = 0;
  let sizeMatch: RegExpExecArray | null;
  const sizeItems: Array<{ component: DimensionComponent; quote: string; sourceField: string }> = [];
  while ((sizeMatch = DIM_SIZE_SINGLE_RE.exec(scan)) !== null) {
    const comp: DimensionComponent = {
      value: canonicalNumber(sizeMatch[1]),
      unit: sizeMatch[2] || null,
    };
    if (comp.unit === null) {
      ambiguous = true;
      continue;
    }
    const quote = sliceQuote(original, sizeMatch.index, sizeMatch.index + sizeMatch[0].length);
    sizeItems.push({
      component: comp,
      quote,
      sourceField: sourceFieldAt(segments, sizeMatch.index, sizeMatch.index + sizeMatch[0].length),
    });
  }

  if (axisConflict) {
    return {
      items: [],
      allItems: axisItems.map((item) => ({
        attribute: 'dimensions' as const,
        value: item.component.value,
        unit: item.component.unit,
        quote: item.quote,
        sourceField: item.sourceField,
        dimension: item.axis,
        group: `axis:${dimensionGroupSignature([item.component])}`,
      })),
      reason: 'conflict',
      detail: '同一尺寸维度存在多个冲突值',
    };
  }

  // 轴标注按整体组合成一个绑定表达；若出现多个相同轴的不同值已在上方判冲突。
  if (axisItems.length > 0) {
    const order = ['length', 'width', 'height'];
    const ordered = [...axisItems].sort((a, b) => {
      const ai = order.indexOf(a.axis);
      const bi = order.indexOf(b.axis);
      return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi);
    });
    const comps = ordered.map((i) => i.component);
    const group = `axis:${dimensionGroupSignature(comps)}`;
    const quote = ordered[0].quote;
    const sourceField = ordered[0].sourceField;
    expressions.push({
      components: comps,
      quote,
      sourceField,
      dimension: ordered.map((i) => i.axis).join(','),
      group,
    });
    // 每个轴单独的 quote 独立保留，便于追溯。
    if (!ambiguous && expressions.length === 1) {
      return {
        items: ordered.map((item) => ({
          attribute: 'dimensions',
          value: item.component.value,
          unit: item.component.unit,
          quote: item.quote,
          sourceField: item.sourceField,
          dimension: item.axis,
          group,
        })),
      };
    }
  }

  if (ambiguous) {
    return { items: [], reason: 'ambiguous_unit', detail: '尺寸存在缺单位或无法绑定单位的数值' };
  }

  if (sizeItems.length > 0 && expressions.length === 0) {
    const sigs = new Set(sizeItems.map((i) => `${i.component.value}:${canonicalDimUnit(i.component.unit)}`));
    if (sigs.size > 1) {
      return {
        items: [],
        allItems: sizeItems.map((item) => ({
          attribute: 'dimensions' as const,
          value: item.component.value,
          unit: item.component.unit,
          quote: item.quote,
          sourceField: item.sourceField,
          dimension: 'size',
          group: `size:${dimensionGroupSignature([item.component])}`,
        })),
        reason: 'conflict',
        detail: '存在多个冲突尺寸值',
      };
    }
    const first = sizeItems[0];
    const group = `size:${dimensionGroupSignature([first.component])}`;
    return {
      items: [
        {
          attribute: 'dimensions',
          value: first.component.value,
          unit: first.component.unit,
          quote: first.quote,
          sourceField: first.sourceField,
          dimension: 'size',
          group,
        },
      ],
    };
  }

  if (expressions.length > 1) {
    const sigs = new Set(expressions.map((e) => e.group));
    if (sigs.size > 1) {
      const allItems: Selection<'dimensions'>[] = [];
      for (const expr of expressions) {
        for (let index = 0; index < expr.components.length; index += 1) {
          const c = expr.components[index];
          allItems.push({
            attribute: 'dimensions',
            value: c.value,
            unit: c.unit,
            quote: expr.quote,
            sourceField: expr.sourceField,
            dimension: expr.components.length > 1 ? ['length', 'width', 'height'][index] || `dim${index + 1}` : expr.dimension || 'size',
            group: expr.group,
          });
        }
      }
      return { items: [], allItems, reason: 'conflict', detail: '存在多个冲突尺寸值' };
    }
    expressions.splice(1);
  }

  if (expressions.length === 1) {
    const expr = expressions[0];
    return {
      items: expr.components.map((c, index) => ({
        attribute: 'dimensions',
        value: c.value,
        unit: c.unit,
        quote: expr.quote,
        sourceField: expr.sourceField,
        dimension: expr.components.length > 1 ? ['length', 'width', 'height'][index] || `dim${index + 1}` : expr.dimension || 'size',
        group: expr.group,
      })),
    };
  }
  return { items: [], reason: 'missing', detail: '未提供尺寸' };
}

function extractMaterial(
  original: string,
  scan: string,
  segments: Segment[],
): AttributeAnalysis<'material'> {
  const labeled: Array<{ values: string[]; quote: string; sourceField: string }> = [];
  MATERIAL_LABEL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = MATERIAL_LABEL_RE.exec(scan)) !== null) {
    const tokens = splitListTokens(m[1]).map((t) => t.replace(/^[\s:：=为是]+/, ''));
    if (tokens.length === 0) continue;
    const quote = sliceQuote(original, m.index, m.index + m[0].length);
    labeled.push({
      values: tokens,
      quote,
      sourceField: sourceFieldAt(segments, m.index, m.index + m[0].length),
    });
  }

  if (labeled.length > 0) {
    const unique = new Map<string, { values: string[]; quote: string; sourceField: string }>();
    let conflict = false;
    for (const entry of labeled) {
      const key = entry.values.map(canonicalMaterialToken).sort().join('|');
      if (!unique.has(key)) unique.set(key, entry);
      else {
        const prev = unique.get(key)!;
        if (canonicalMaterialToken(prev.values.join('|')) !== canonicalMaterialToken(entry.values.join('|'))) {
          conflict = true;
        }
      }
    }
    if (conflict || unique.size > 1) {
      return { items: [], reason: 'conflict', detail: '存在多个无法消解的材质标注' };
    }
    const entry = [...unique.values()][0];
    const canonSet = new Set(entry.values.map(canonicalMaterialToken));
    if (canonSet.size > 1 && entry.values.length > 1) {
      // 显式多材质并列：共享同一原句 quote。
      return {
        items: [
          {
            attribute: 'material',
            value: entry.values.join('、'),
            unit: null,
            quote: entry.quote,
            sourceField: entry.sourceField,
            values: [...entry.values],
          },
        ],
      };
    }
    return {
      items: [
        {
          attribute: 'material',
          value: entry.values.join('、'),
          unit: null,
          quote: entry.quote,
          sourceField: entry.sourceField,
          values: [...entry.values],
        },
      ],
    };
  }

  const explicit: Array<{ value: string; quote: string; sourceField: string }> = [];
  MATERIAL_EXPLICIT_RE.lastIndex = 0;
  while ((m = MATERIAL_EXPLICIT_RE.exec(scan)) !== null) {
    const rawValue = m[1].trim();
    if (!rawValue || /^(?:什么|这种|该|产品|此|哪种|其)$/.test(rawValue)) continue;
    explicit.push({
      value: rawValue,
      quote: sliceQuote(original, m.index, m.index + m[0].length),
      sourceField: sourceFieldAt(segments, m.index, m.index + m[0].length),
    });
  }
  MATERIAL_KNOWN_QUALITY_RE.lastIndex = 0;
  while ((m = MATERIAL_KNOWN_QUALITY_RE.exec(scan)) !== null) {
    const value = m[0].replace(/质$/, '');
    explicit.push({
      value,
      quote: sliceQuote(original, m.index, m.index + m[0].length),
      sourceField: sourceFieldAt(segments, m.index, m.index + m[0].length),
    });
  }
  MATERIAL_MADE_OF_RE.lastIndex = 0;
  while ((m = MATERIAL_MADE_OF_RE.exec(scan)) !== null) {
    const tokens = splitListTokens(m[1]);
    if (tokens.length === 0) continue;
    explicit.push({
      value: tokens.join('、'),
      quote: sliceQuote(original, m.index, m.index + m[0].length),
      sourceField: sourceFieldAt(segments, m.index, m.index + m[0].length),
    });
  }
  if (explicit.length > 0) {
    const keys = new Set(explicit.map((e) => splitListTokens(e.value).map(canonicalMaterialToken).sort().join('|')));
    if (keys.size > 1) return { items: [], reason: 'conflict', detail: '存在多个无法消解的材质表述' };
    const first = explicit[0];
    const tokens = splitListTokens(first.value);
    return {
      items: [
        {
          attribute: 'material',
          value: tokens.join('、'),
          unit: null,
          quote: first.quote,
          sourceField: first.sourceField,
          values: tokens,
        },
      ],
    };
  }
  return { items: [], reason: 'missing', detail: '未提供材质标注' };
}

function extractColor(
  original: string,
  scan: string,
  segments: Segment[],
): AttributeAnalysis<'color'> {
  const labeled: Array<{ values: string[]; quote: string; sourceField: string }> = [];
  COLOR_LABEL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = COLOR_LABEL_RE.exec(scan)) !== null) {
    const tokens = splitListTokens(m[1]);
    if (tokens.length === 0) continue;
    labeled.push({
      values: tokens,
      quote: sliceQuote(original, m.index, m.index + m[0].length),
      sourceField: sourceFieldAt(segments, m.index, m.index + m[0].length),
    });
  }
  if (labeled.length > 0) {
    const unique = new Map<string, { values: string[]; quote: string; sourceField: string }>();
    for (const entry of labeled) {
      const key = entry.values.map(canonicalColorToken).sort().join('|');
      if (!unique.has(key)) unique.set(key, entry);
    }
    if (unique.size > 1) return { items: [], reason: 'conflict', detail: '存在多个无法消解的颜色标注' };
    const entry = [...unique.values()][0];
    return {
      items: [
        {
          attribute: 'color',
          value: entry.values.join('、'),
          unit: null,
          quote: entry.quote,
          sourceField: entry.sourceField,
          values: [...entry.values],
        },
      ],
    };
  }

  const matches: Array<{ term: string; start: number; end: number; quote: string }> = [];
  COLOR_TERM_RE.lastIndex = 0;
  while ((m = COLOR_TERM_RE.exec(scan)) !== null) {
    matches.push({
      term: m[0],
      start: m.index,
      end: m.index + m[0].length,
      quote: sliceQuote(original, m.index, m.index + m[0].length),
    });
  }
  if (matches.length === 0) return { items: [], reason: 'missing', detail: '未提供颜色标注' };
  const uniqueTerms = new Map<string, { term: string; start: number; end: number }>();
  for (const match of matches) {
    const key = canonicalColorToken(match.term);
    if (!uniqueTerms.has(key)) uniqueTerms.set(key, { term: match.term, start: match.start, end: match.end });
  }
  if (uniqueTerms.size > 1) {
    const sorted = [...uniqueTerms.values()].sort((a, b) => a.start - b.start);
    const field = sourceFieldAt(segments, sorted[0].start, sorted[0].end);
    const sameField = sorted.every((item) => sourceFieldAt(segments, item.start, item.end) === field);
    if (!sameField) return { items: [], reason: 'conflict', detail: '存在多个冲突颜色值' };
    const first = sorted[0];
    const last = sorted[sorted.length - 1];
    const quote = sliceQuote(original, first.start, last.end);
    const values = matches.map((x) => x.term);
    return {
      items: [
        {
          attribute: 'color',
          value: values.join('、'),
          unit: null,
          quote,
          sourceField: field,
          values,
        },
      ],
    };
  }
  const only = [...uniqueTerms.values()][0];
  const term = matches.find((x) => canonicalColorToken(x.term) === canonicalColorToken(only.term))!;
  return {
    items: [
      {
        attribute: 'color',
        value: term.term,
        unit: null,
        quote: term.quote,
        sourceField: sourceFieldAt(segments, term.start, term.end),
        values: [term.term],
      },
    ],
  };
}

function extractInputForbidden(original: string, scan: string): ListingFactForbiddenExpression[] {
  const out: ListingFactForbiddenExpression[] = [];
  const seen = new Set<string>();
  const add = (text: string, quote: string) => {
    const clean = text.replace(/^[\s“"'「《]+|[\s”"'」》]+$/g, '').trim();
    if (!clean) return;
    const key = compactNormalize(clean);
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ text: clean, reason: 'user_declared', source: 'input', quote });
  };

  INPUT_FORBIDDEN_LABEL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = INPUT_FORBIDDEN_LABEL_RE.exec(scan)) !== null) {
    const clauseRaw = m[0];
    const clauseQuote = sliceQuote(original, m.index, m.index + clauseRaw.length);
    const body = sliceQuote(original, m.index + m[0].indexOf(m[1]), m.index + m[0].length);
    const quoted = [...body.matchAll(/[“"'「《]([^”"'」》]{1,40})[”"'」》]/g)].map((x) => x[1]);
    if (quoted.length > 0) {
      for (const q of quoted) add(q, clauseQuote);
      continue;
    }
    const tokens = body
      .split(/\s*(?:\/|、|,|;|\||和|及)\s*/)
      .map((t) => t.trim())
      .filter(Boolean);
    for (const token of tokens) add(token, clauseQuote);
  }

  INPUT_FORBIDDEN_VERB_RE.lastIndex = 0;
  while ((m = INPUT_FORBIDDEN_VERB_RE.exec(scan)) !== null) {
    const quote = sliceQuote(original, m.index, m.index + m[0].length);
    const inner = [...m[1].matchAll(/[“"'「《]([^”"'」》]{1,40})[”"'」》]/g)].map((x) => x[1]);
    if (inner.length > 0) for (const t of inner) add(t, quote);
    else add(m[1], quote);
  }
  INPUT_FORBIDDEN_BARE_RE.lastIndex = 0;
  while ((m = INPUT_FORBIDDEN_BARE_RE.exec(scan)) !== null) {
    const term = m[1].trim();
    if (!term) continue;
    const quote = sliceQuote(original, m.index, m.index + m[0].length);
    add(term, quote);
  }
  return out;
}

function policyForbiddenExpressions(): ListingFactForbiddenExpression[] {
  return POLICY_RULES.filter((r) => r.text !== 'best-selling' && r.text !== 'guaranteed').map((r) => ({
    text: r.text,
    reason: r.reason,
    source: 'policy_rule' as const,
  }));
}

function buildFromFields(
  fields: AdReviewRequestFields,
): { factCheck: ListingFactCheck; collected: CollectedAdReviewInput } {
  const collected = collectAdReviewInput(fields);
  return buildFromCollected(collected, fields);
}

function buildFromCollected(
  collected: CollectedAdReviewInput,
  rawFields?: AdReviewRequestFields,
): { factCheck: ListingFactCheck; collected: CollectedAdReviewInput } {
  const original = collected.combined;
  const scan = normalizeWidth(original);
  const segments = makeSegments(collected, rawFields);

  const quantity = extractQuantity(original, scan, segments);
  const dimensions = extractDimensions(original, scan, segments);
  const material = extractMaterial(original, scan, segments);
  const color = extractColor(original, scan, segments);

  const confirmed: ListingFactConfirmed[] = [];
  const unknown: ListingFactUnknown[] = [];
  const analyses: Record<ListingFactAttribute, AttributeAnalysis<ListingFactAttribute>> = {
    quantity,
    dimensions,
    material,
    color,
  };
  for (const attr of ATTRIBUTE_ORDER) {
    const analysis = analyses[attr];
    if (analysis.items.length > 0) {
      for (const item of analysis.items) {
        confirmed.push({
          attribute: attr,
          value: item.value,
          unit: item.unit,
          quote: item.quote,
          sourceField: item.sourceField,
          ...(item.values ? { values: [...item.values] } : {}),
          ...(item.dimension ? { dimension: item.dimension } : {}),
          ...(item.group ? { group: item.group } : {}),
        });
      }
    } else {
      unknown.push({
        attribute: attr,
        reason: analysis.reason || 'missing',
        ...(analysis.detail ? { detail: analysis.detail } : {}),
      });
    }
  }

  const forbiddenExpressions = [
    ...extractInputForbidden(original, scan),
    ...policyForbiddenExpressions(),
  ];

  const factCheck: ListingFactCheck = {
    schemaVersion: 1,
    enabled: true,
    template: LISTING_FACT_CHECK_TEMPLATE,
    source: 'current_request',
    sourceFields: [...collected.sourceFields],
    confirmed,
    unknown,
    forbiddenExpressions,
    candidateCheck: { passed: true, blocked: false, reasonCodes: [] },
  };
  return { factCheck, collected };
}

/**
 * 统一构建入口：接受本次请求字段 / A-91 已收集输入 / 单段文本。
 * 属性与禁用词抽取、候选校验共用同一次 collectAdReviewInput 的 combined。
 */
export function buildListingFactCheck(
  input: CollectedAdReviewInput | AdReviewRequestFields | string | null | undefined,
): ListingFactCheck {
  if (typeof input === 'string') return buildFromFields({ text: input }).factCheck;
  if (
    input &&
    typeof input === 'object' &&
    'combined' in input &&
    typeof (input as CollectedAdReviewInput).combined === 'string'
  ) {
    const collected = input as CollectedAdReviewInput;
    // 已收集输入仍以 collected.combined 为唯一抽取源；sourceFields 原样保留。
    return buildFromCollected({
      combined: collected.combined,
      sourceFields: Array.isArray(collected.sourceFields)
        ? collected.sourceFields.filter((x): x is string => typeof x === 'string')
        : [],
    }).factCheck;
  }
  return buildFromFields((input || {}) as AdReviewRequestFields).factCheck;
}

function attributeLabel(attr: ListingFactAttribute, language?: string): string {
  return ATTRIBUTE_LABELS[attr][language === 'en' ? 'en' : 'zh'];
}

function unknownReasonLabel(reason: ListingFactUnknownReason, language?: string): string {
  return UNKNOWN_REASON_LABELS[reason][language === 'en' ? 'en' : 'zh'];
}

/** 中英文确定性模板：三态 + 四类绑定 + 卖点追溯硬规则；无示例数值/默认单位。 */
export function renderListingFactCheckTemplate(
  factCheck: ListingFactCheck,
  language?: string,
): string {
  const zh = !(typeof language === 'string' && language.toLowerCase().startsWith('en'));
  const lines: string[] = [];
  lines.push(
    zh
      ? '## Listing 事实核对模板（硬约束，优先于通用分析骨架）'
      : '## Listing Fact Check Template (hard constraint; overrides any generic analysis skeleton)',
  );
  lines.push('');
  lines.push(zh ? '### 已确认属性' : '### Confirmed attributes');
  if (factCheck.confirmed.length === 0) {
    lines.push(zh ? '- 无（未确认任何属性，不得生成属性声明或卖点）' : '- None (no confirmed attributes; do not assert attributes or selling points)');
  } else {
    for (const item of factCheck.confirmed) {
      const unit = item.unit ? ` ${item.unit}` : '';
      lines.push(
        zh
          ? `- ${attributeLabel(item.attribute, 'zh')}：${item.value}${unit}｜原文："${item.quote}"｜字段：${item.sourceField} [依据: ${item.quote}, ${item.sourceField}]`
          : `- ${attributeLabel(item.attribute, 'en')}: ${item.value}${unit} | quote: "${item.quote}" | sourceField: ${item.sourceField} [Evidence: ${item.quote}, ${item.sourceField}]`,
      );
    }
  }
  lines.push('');
  lines.push(zh ? '### 未知属性 / 数据缺口' : '### Unknown attributes / data gaps');
  if (factCheck.unknown.length === 0) {
    lines.push(zh ? '- 无' : '- None');
  } else {
    for (const gap of factCheck.unknown) {
      const reason = unknownReasonLabel(gap.reason, language);
      lines.push(
        zh
          ? `- ${attributeLabel(gap.attribute, 'zh')}：${reason}${gap.detail ? `（${gap.detail}）` : ''}`
          : `- ${attributeLabel(gap.attribute, 'en')}: ${reason}${gap.detail ? ` (${gap.detail})` : ''}`,
      );
    }
  }
  lines.push(
    zh
      ? '- 未知/歧义/冲突项不得写成事实、卖点或结论，不得补默认值或默认单位。'
      : '- Unknown/ambiguous/conflicting items must not be written as facts, selling points, or conclusions; do not fill default values or default units.',
  );
  lines.push('');
  lines.push(zh ? '### 禁用表达' : '### Forbidden expressions');
  for (const item of factCheck.forbiddenExpressions) {
    if (item.source === 'input') {
      lines.push(
        zh
          ? `- "${item.text}"（用户声明禁用；原文："${item.quote || item.text}"；理由：${item.reason}）`
          : `- "${item.text}" (user-declared forbidden; quote: "${item.quote || item.text}"; reason: ${item.reason})`,
      );
    } else {
      lines.push(
        zh
          ? `- ${item.text}（通用规则：绝对化/无依据保证/未证实认证或安全断言；理由：${item.reason}）`
          : `- ${item.text} (policy rule: absolute claim / unsubstantiated guarantee / unverified certification or safety claim; reason: ${item.reason})`,
      );
    }
  }
  lines.push('');
  lines.push(zh ? '### 卖点硬规则' : '### Selling point hard rules');
  lines.push(
    zh
      ? '- 每条卖点必须绑定已确认属性，并附原文 quote 与 sourceField（格式：[依据: quote, sourceField]）。'
      : '- Every selling point must bind a confirmed attribute and include its original quote and sourceField (format: [Evidence: quote, sourceField]).',
  );
  lines.push(
    zh
      ? '- 不得把未知/歧义/冲突项写成事实或卖点；不得新增原文没有的属性值、单位、换算、舍入或默认值。'
      : '- Do not turn unknown/ambiguous/conflicting items into facts or selling points; do not add attribute values, units, conversions, rounding, or defaults not present in the input.',
  );
  lines.push(
    zh ? '- 不得出现上方“禁用表达”中的任何表达。' : '- None of the forbidden expressions listed above may appear.',
  );
  lines.push(
    zh
      ? '- 输出必须保留可识别标题：已确认属性 / 未知属性 / 禁用表达 / 卖点追溯。'
      : '- Output must keep recognizable headings: Confirmed attributes / Unknown attributes / Forbidden expressions / Selling points.',
  );
  lines.push('');
  lines.push(zh ? '### 卖点追溯示范（仅来自已确认属性）' : '### Traceable selling point drafts (confirmed attributes only)');
  if (factCheck.confirmed.length === 0) {
    lines.push(zh ? '- 无（无已确认属性，不生成卖点）' : '- None (no confirmed attributes; no selling points)');
  } else {
    for (const item of factCheck.confirmed) {
      if (item.attribute === 'quantity') {
        lines.push(
          zh
            ? `- 件数：${item.value} ${item.unit || ''} [依据: ${item.quote}, ${item.sourceField}]`
            : `- Quantity: ${item.value} ${item.unit || ''} [Evidence: ${item.quote}, ${item.sourceField}]`,
        );
      } else if (item.attribute === 'dimensions') {
        lines.push(
          zh
            ? `- 尺寸：${item.value} ${item.unit || ''} [依据: ${item.quote}, ${item.sourceField}]`
            : `- Dimensions: ${item.value} ${item.unit || ''} [Evidence: ${item.quote}, ${item.sourceField}]`,
        );
      } else if (item.attribute === 'material') {
        lines.push(
          zh
            ? `- 材质：${item.value} [依据: ${item.quote}, ${item.sourceField}]`
            : `- Material: ${item.value} [Evidence: ${item.quote}, ${item.sourceField}]`,
        );
      } else {
        lines.push(
          zh
            ? `- 颜色：${item.value} [依据: ${item.quote}, ${item.sourceField}]`
            : `- Color: ${item.value} [Evidence: ${item.quote}, ${item.sourceField}]`,
        );
      }
    }
  }
  return lines.join('\n');
}

interface CandidateExtraction {
  quantity: AttributeAnalysis<'quantity'>;
  dimensions: AttributeAnalysis<'dimensions'>;
  material: AttributeAnalysis<'material'>;
  color: AttributeAnalysis<'color'>;
}

function extractCandidateAttributes(original: string, scan: string, segments: Segment[]): CandidateExtraction {
  return {
    quantity: extractQuantity(original, scan, segments),
    dimensions: extractDimensions(original, scan, segments),
    material: extractMaterial(original, scan, segments),
    color: extractColor(original, scan, segments),
  };
}

function sectionHeadingKind(line: string): 'confirmed' | 'unknown' | 'forbidden' | 'selling' | null {
  const cleaned = line
    .trim()
    .replace(/^#{1,6}\s*/, '')
    .replace(/^\*\*|\*\*$/g, '')
    .trim();
  if (/^(?:卖点硬规则|Selling point hard rules)/i.test(cleaned)) return null;
  if (/^(?:已确认属性|确认属性|Confirmed attributes)(?![A-Za-z])/i.test(cleaned)) return 'confirmed';
  if (/^(?:未知属性|数据缺口|Unknown attributes|Data gaps)(?![A-Za-z])/i.test(cleaned)) return 'unknown';
  if (/^(?:禁用表达|禁用词|禁止表达|Forbidden expressions)(?![A-Za-z])/i.test(cleaned)) return 'forbidden';
  if (/^(?:卖点追溯|卖点示范|卖点草稿|卖点|Selling points?|Traceable selling points?)(?![A-Za-z])/i.test(cleaned)) return 'selling';
  return null;
}

function splitSections(text: string): Array<{ kind: 'confirmed' | 'unknown' | 'forbidden' | 'selling' | null; lines: string[] }> {
  const sections: Array<{ kind: 'confirmed' | 'unknown' | 'forbidden' | 'selling' | null; lines: string[] }> = [];
  let current: { kind: 'confirmed' | 'unknown' | 'forbidden' | 'selling' | null; lines: string[] } = {
    kind: null,
    lines: [],
  };
  sections.push(current);
  for (const line of text.split(/\r?\n/)) {
    const kind = sectionHeadingKind(line);
    if (kind) {
      current = { kind, lines: [line] };
      sections.push(current);
    } else {
      current.lines.push(line);
    }
  }
  return sections;
}

function stripForbiddenSection(text: string): string {
  const sections = splitSections(text);
  return sections
    .filter((s) => s.kind !== 'forbidden')
    .map((s) => s.lines.join('\n'))
    .join('\n');
}

/** 去掉未知/数据缺口区：其中“材质：缺失”等是数据缺口报告，不是候选事实声明。 */
function stripUnknownSection(text: string): string {
  const sections = splitSections(text);
  return sections
    .filter((s) => s.kind !== 'unknown')
    .map((s) => s.lines.join('\n'))
    .join('\n');
}

/** 去掉候选中的追溯标记与行内元数据（原文/字段/quote/sourceField），只留被校验的声明正文。 */
function stripCandidateMetadata(text: string): string {
  return text
    .replace(/\[(?:依据|Evidence)\s*[:：][^\]]*\]/gi, ' ')
    .replace(/\s*[｜|]\s*(?:原文|quote)\s*[:：][^｜|\r\n]*/gi, ' ')
    .replace(/\s*[｜|]\s*(?:字段|sourceField)\s*[:：][^｜|\r\n]*/gi, ' ');
}

function normalizeComparableText(text: string): string {
  return normalizeWidth(text).replace(/\s+/g, ' ').trim().toLowerCase();
}

export interface ListingFactCandidateValidation {
  passed: boolean;
  blocked: boolean;
  reasonCodes: string[];
  details: string[];
}

/** 候选校验：结构、卖点追溯、属性/单位绑定、禁用表达；失败必须阻断。 */
export function validateListingFactCandidate(
  candidateText: string,
  factCheck: ListingFactCheck,
  combinedInput: string,
): ListingFactCandidateValidation {
  const candidate = typeof candidateText === 'string' ? candidateText : '';
  const scan = normalizeWidth(candidate);
  const reasonCodes: string[] = [];
  const details: string[] = [];
  const addReason = (code: string, detail?: string) => {
    if (!reasonCodes.includes(code)) reasonCodes.push(code);
    if (detail) details.push(detail);
  };

  const sections = splitSections(candidate);
  const kinds = new Set(sections.map((s) => s.kind).filter(Boolean));
  if (!kinds.has('confirmed') || !kinds.has('unknown') || !kinds.has('forbidden') || !kinds.has('selling')) {
    addReason('missing_structure', 'candidate must include confirmed / unknown / forbidden / selling sections');
  }

  const sellingSection = sections.find((s) => s.kind === 'selling');
  const sellingLines = sellingSection
    ? sellingSection.lines
        .slice(1)
        .map((l) => l.trim())
        .filter((l) => l.length > 0)
    : [];
  const sellingItems = sellingLines
    .filter((l) => /^(?:[-*•]|\d+[.)、])\s+/.test(l))
    .filter((l) => !/^(?:[-*•]|\d+[.)、])\s*(?:无|None)(?:\s*[（(].*[）)]|[。.!！]?$)/i.test(l));
  if (factCheck.confirmed.length > 0 && sellingItems.length === 0) {
    addReason('missing_structure', 'selling section has no traceable list items');
  }
  for (const item of sellingItems) {
    const markers = [
      ...item.matchAll(/\[(?:依据|Evidence)\s*[:：]\s*(.+)\s*[,，]\s*([A-Za-z][A-Za-z0-9_]*)\s*\]/gi),
    ];
    let matched = false;
    const itemBody = item.replace(/\[(?:依据|Evidence)\s*[:：][^\]]*\]/gi, ' ');
    for (const marker of markers) {
      const markerQuote = marker[1].trim();
      const markerField = marker[2].trim();
      const matchingHits = factCheck.confirmed.filter(
        (c) => c.quote.trim() === markerQuote && c.sourceField === markerField,
      );
      if (matchingHits.length === 0) {
        addReason('untraceable_claim', `selling point references unconfirmed quote/sourceField: ${markerQuote}`);
        continue;
      }
      const itemNorm = normalizeComparableText(itemBody);
      const semanticHit = matchingHits.find((confirmedHit) => {
        const valuePresent =
          confirmedHit.value
            .split(/[、,，]/)
            .map((v) => normalizeComparableText(v))
            .filter(Boolean)
            .some((v) => itemNorm.includes(v)) ||
          (normalizeWidth(itemBody).includes(confirmedHit.quote) &&
            normalizeComparableText(itemBody).includes(normalizeComparableText(confirmedHit.value)));
        return valuePresent;
      });
      if (!semanticHit) {
        addReason(
          'untraceable_claim',
          `selling point does not state confirmed value: ${matchingHits[0].value}`,
        );
        continue;
      }
      matched = true;
    }
    if (!matched) addReason('untraceable_claim', `selling point lacks valid confirmed trace marker: ${item}`);
  }

  const attributeScanText = stripCandidateMetadata(stripUnknownSection(stripForbiddenSection(candidate)));
  const attrScanNorm = normalizeWidth(attributeScanText);
  const attrSegments = makeSegments(collectAdReviewInput({ text: attributeScanText }));
  const candidateAttrs = extractCandidateAttributes(attributeScanText, attrScanNorm, attrSegments);

  const confirmedByAttr = (attr: ListingFactAttribute) => factCheck.confirmed.filter((c) => c.attribute === attr);

  // 件数
  const qtyConf = confirmedByAttr('quantity');
  const qtyClaims = candidateAttrs.quantity.allItems ?? candidateAttrs.quantity.items;
  if (qtyClaims.length > 0) {
    if (qtyConf.length === 0) {
      addReason('unsupported_attribute', 'candidate asserts quantity without confirmed binding');
    } else {
      for (const claim of qtyClaims) {
        const hit = qtyConf.some(
          (c) => canonicalNumber(c.value) === canonicalNumber(claim.value) && canonicalDimUnit(c.unit) === canonicalDimUnit(claim.unit),
        );
        if (!hit) {
          const sameNumber = qtyConf.some((c) => canonicalNumber(c.value) === canonicalNumber(claim.value));
          addReason(sameNumber ? 'unit_mismatch' : 'unsupported_attribute', `quantity claim mismatch: ${claim.value} ${claim.unit || ''}`);
        }
      }
    }
  } else if (candidateAttrs.quantity.reason === 'ambiguous_unit' && qtyConf.length > 0) {
    addReason('unit_mismatch', 'candidate quantity claim is missing or uses ambiguous unit');
  } else if (candidateAttrs.quantity.reason === 'ambiguous_unit' && qtyConf.length === 0) {
    addReason('unsupported_attribute', 'candidate quantity claim is missing unit without confirmed binding');
  } else if (candidateAttrs.quantity.reason === 'conflict' && qtyConf.length > 0) {
    addReason('unsupported_attribute', 'candidate quantity claims conflict with confirmed binding');
  }

  // 尺寸
  const dimConf = confirmedByAttr('dimensions');
  const confirmedDimGroups = new Set(dimConf.map((c) => c.group).filter(Boolean) as string[]);
  const dimClaims = candidateAttrs.dimensions.allItems ?? candidateAttrs.dimensions.items;
  if (dimClaims.length > 0) {
    if (dimConf.length === 0) {
      addReason('unsupported_attribute', 'candidate asserts dimensions without confirmed binding');
    } else {
      for (const claim of dimClaims) {
        if (claim.group && confirmedDimGroups.has(claim.group)) continue;
        // 允许候选中按组件逐项列出已确认尺寸（如模板逐项展示），但每个值+单位都必须匹配 confirmed。
        const componentMatch =
          claim.unit !== null &&
          dimConf.some(
            (c) =>
              canonicalNumber(c.value) === canonicalNumber(claim.value) &&
              canonicalDimUnit(c.unit) === canonicalDimUnit(claim.unit),
          );
        if (componentMatch) continue;
        const sameNumber = dimConf.some((c) => canonicalNumber(c.value) === canonicalNumber(claim.value));
        const unitDiff = claim.unit === null || dimConf.every((c) => canonicalDimUnit(c.unit) !== canonicalDimUnit(claim.unit));
        addReason(sameNumber || unitDiff ? 'unit_mismatch' : 'unsupported_attribute', `dimensions claim mismatch: ${claim.value} ${claim.unit || ''}`);
      }
    }
  } else if (candidateAttrs.dimensions.reason === 'ambiguous_unit') {
    addReason(dimConf.length > 0 ? 'unit_mismatch' : 'unsupported_attribute', 'candidate dimensions claim has missing or ambiguous unit');
  } else if (candidateAttrs.dimensions.reason === 'conflict' && dimConf.length > 0) {
    addReason('unsupported_attribute', 'candidate dimension claims conflict with confirmed binding');
  }

  // 材质
  const materialConf = confirmedByAttr('material');
  const confirmedMaterials = new Set<string>();
  for (const c of materialConf) {
    for (const v of c.values && c.values.length > 0 ? c.values : [c.value]) {
      confirmedMaterials.add(canonicalMaterialToken(v));
    }
  }
  if (candidateAttrs.material.items.length > 0) {
    if (materialConf.length === 0) {
      addReason('unsupported_attribute', 'candidate asserts material without confirmed binding');
    } else {
      for (const claim of candidateAttrs.material.items) {
        const tokens = claim.values && claim.values.length > 0 ? claim.values : [claim.value];
        for (const token of tokens) {
          if (!confirmedMaterials.has(canonicalMaterialToken(token))) {
            addReason('unsupported_attribute', `material claim mismatch: ${token}`);
          }
        }
      }
    }
  } else if (candidateAttrs.material.reason === 'conflict' && materialConf.length > 0) {
    addReason('unsupported_attribute', 'candidate material claims conflict with confirmed binding');
  }

  // 颜色
  const colorConf = confirmedByAttr('color');
  const confirmedColors = new Set<string>();
  for (const c of colorConf) {
    for (const v of c.values && c.values.length > 0 ? c.values : [c.value]) {
      confirmedColors.add(canonicalColorToken(v));
    }
  }
  if (candidateAttrs.color.items.length > 0) {
    if (colorConf.length === 0) {
      addReason('unsupported_attribute', 'candidate asserts color without confirmed binding');
    } else {
      for (const claim of candidateAttrs.color.items) {
        const tokens = claim.values && claim.values.length > 0 ? claim.values : [claim.value];
        for (const token of tokens) {
          if (!confirmedColors.has(canonicalColorToken(token))) {
            addReason('unsupported_attribute', `color claim mismatch: ${token}`);
          }
        }
      }
    }
  } else if (candidateAttrs.color.reason === 'conflict' && colorConf.length > 0) {
    addReason('unsupported_attribute', 'candidate color claims conflict with confirmed binding');
  }

  // 禁用表达：排除候选自身的禁用表达清单区，避免模板要求列出清单被误伤。
  const contentWithoutForbidden = normalizeComparableText(attributeScanText);
  for (const forbidden of factCheck.forbiddenExpressions) {
    if (forbidden.source !== 'input') continue;
    const needle = normalizeComparableText(forbidden.text);
    if (needle.length > 0 && contentWithoutForbidden.includes(needle)) {
      addReason('forbidden_expression', `candidate contains user-declared forbidden expression: ${forbidden.text}`);
    }
  }
  for (const rule of POLICY_RULES) {
    if (rule.re.test(attributeScanText)) {
      addReason('forbidden_expression', `candidate contains policy-forbidden expression: ${rule.text}`);
    }
  }

  void combinedInput;

  return {
    passed: reasonCodes.length === 0,
    blocked: reasonCodes.length > 0,
    reasonCodes,
    details,
  };
}

/** 把候选校验结果写入 factCheck.candidateCheck（不修改入参）。 */
export function withListingFactCandidateCheck(
  factCheck: ListingFactCheck,
  candidateText: string,
  combinedInput: string,
): ListingFactCheck {
  const validation = validateListingFactCandidate(candidateText, factCheck, combinedInput);
  return {
    ...factCheck,
    confirmed: factCheck.confirmed.map((c) => ({ ...c })),
    unknown: factCheck.unknown.map((u) => ({ ...u })),
    forbiddenExpressions: factCheck.forbiddenExpressions.map((f) => ({ ...f })),
    candidateCheck: {
      passed: validation.passed,
      blocked: validation.blocked,
      reasonCodes: [...validation.reasonCodes],
      ...(validation.details.length > 0 ? { details: [...validation.details] } : {}),
    },
  };
}

export { collectAdReviewInput };