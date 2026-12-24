/**
 * 第一段：只给原提示词补「边界 / 约束 / 规范」。
 *
 * 与 notice 的 inject 路径分开：这里不是“会不会注入”的预览，而是用户显式点击后
 * 得到一段可直接组合进提示词的文本。它不扩写需求，也不产生待确认问题。
 */
import { selectTier, type TaskDecision } from './classify.js';
import { preprocess, type HardRequirement, type LengthLimits } from './preprocess.js';
import { renderConstraintOnly, renderMinimalConstraint } from './render.js';
import type { TaskScene } from './rewrite.js';
import type { IntentKind, Language, ResolvedConfig } from '../types.js';

export type ConstraintKind = 'boundary' | 'rule' | 'assume' | 'gap' | 'spec';

export interface ConstraintItem {
  kind: ConstraintKind;
  text: string;
}

export interface ConstraintPack {
  sourceText: string;
  constraintText: string;
  composedText: string;
  /** 面板列表用的逐条文本：第一行是「追加 N 条…」，其余是 `- 边界：…` */
  noticeText: string;
  items: ConstraintItem[];
  /** B06：原句、方向、数值、单位、来源与例外作用域的结构化硬性要求 */
  requirements: HardRequirement[];
  /** B07：交付物 / 提示词 / 界面摘要三种上限 */
  lengthLimits: LengthLimits;
  intent: IntentKind;
  scene: TaskScene;
  language: Language;
  /** B03：本次约束包对应的单一任务决定 */
  decision: TaskDecision;
}

const MAX_ITEMS = 6;

const BOUNDARY_ZH = [
  '只处理下面的原任务，不扩展未要求的功能、范围或交付物。',
  '不编造原文未提供的业务事实、数据、接口、依赖或技术选型；缺失项先列出再执行。',
];
const BOUNDARY_EN = [
  'Handle only the original task below; do not add features, scope, or deliverables that were not requested.',
  'Do not invent business facts, data, interfaces, dependencies, or technology choices that the source did not provide; list what is missing before acting.',
];
const SPEC_ZH = [
  '先给结论，再展开；结构清晰，避免空话。',
  '完成时说明可执行的验证方式，不要只描述“应该能工作”。',
];
const SPEC_EN = [
  'Lead with the conclusion, then support it; keep the structure clear and avoid filler.',
  'State a runnable verification step when done; do not merely say it should work.',
];

function labelFor(kind: ConstraintKind, language: Language): string {
  const zh: Record<ConstraintKind, string> = {
    boundary: '边界',
    rule: '约束',
    assume: '默认',
    gap: '待补充',
    spec: '规范',
  };
  const en: Record<ConstraintKind, string> = {
    boundary: 'Boundary',
    rule: 'Constraint',
    assume: 'Default',
    gap: 'Missing',
    spec: 'Spec',
  };
  return (language === 'en' ? en : zh)[kind];
}

function classifyBullet(text: string): ConstraintItem {
  const body = text
    .replace(/^(角色|规则|缺少|假设|边界|约束|规范|默认|待补充)\s*[:：]\s*/u, '')
    .trim();
  if (/缺少|待补|先列出|不要自行假设/.test(text)) return { kind: 'gap', text: body };
  if (/没有明确说明|默认/.test(text)) return { kind: 'assume', text: body };
  if (/^角色[:：]/.test(text)) return { kind: 'rule', text: body };
  return { kind: 'rule', text: body };
}

/**
 * 生成第一段约束包；输入为空返回 null。
 * 即使原提示词很短，也返回一组通用边界，避免“点生成却什么都没有”。
 */
export function buildConstraintPack(rawText: string, config: ResolvedConfig): ConstraintPack | null {
  const sourceText = rawText.trim();
  if (sourceText.length === 0) return null;

  const pre = preprocess(sourceText, config.values.maxInputChars);
  const classification = selectTier({
    text: pre.text,
    requestedTier: 'deep',
    defaultTier: 'deep',
    alreadyStructured: false,
    longMode: false,
    deepAvailable: true,
  });
  const language = classification.language;
  const intent = classification.intent;
  const decision = classification.decision;
  const scene = decision.scene;

  const rendered = renderConstraintOnly(
    {
      rawText: pre.text,
      intent,
      tier: 'deep',
      language,
      longMode: pre.longMode,
      structured: pre.alreadyStructured,
      style: config.values.style,
      task: decision,
      contextApproved: false,
    },
    { notice: false },
  );

  const bullets = rendered.text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('-'))
    .map((line) => classifyBullet(line.replace(/^-\s*/, '')));

  const rule = bullets.find((item) => item.kind === 'rule' && item.text.length > 0);
  const gap = bullets.find((item) => item.kind === 'gap');
  const assume = bullets.find((item) => item.kind === 'assume');
  const fallbackRule = renderMinimalConstraint(language);
  const coreRule = rule?.text || fallbackRule;

  const isTranslation = intent === 'translation' || scene === 'translation';
  const isSpreadsheet = scene === 'spreadsheet' && decision.spreadsheet !== undefined;
  let items: ConstraintItem[];
  if (isSpreadsheet && decision.spreadsheet) {
    // B09：表格 / CSV 使用表格边界与列约束，不套用分析框架或软件工程规范
    const sp = decision.spreadsheet;
    const columns = sp.columns.length > 0 ? sp.columns : sp.structureColumns;
    const cn = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
    const countLabel = cn[columns.length] ?? String(columns.length);
    const pendingNames = new Set(sp.pendingColumns.map((item) => item.column));
    const boundaryTexts = language === 'en'
      ? [
          'Only handle the spreadsheet/CSV task; do not turn it into an extra report or software plan.',
          'Do not invent columns, formulas, or data that the source did not provide.',
        ]
      : [
          '只处理表格 / CSV 整理或清洗任务，不扩展为额外报告或软件方案。',
          '不编造原文未提供的列名、口径或数据。',
        ];
    const ruleTexts: string[] = [];
    if (columns.length > 0) {
      ruleTexts.push(
        language === 'en'
          ? sp.preserveOrder
            ? `Keep these ${columns.length} columns in their original order: ${columns.join(', ')}; do not add or reorder columns.`
            : `Keep these ${columns.length} columns: ${columns.join(', ')}; do not add columns.`
          : sp.preserveOrder
            ? `只保留${countLabel}列：${columns.join('、')}；顺序不变，按原顺序排列，不额外增列或改列名。`
            : `只保留${countLabel}列：${columns.join('、')}；不额外增列或改列名。`,
      );
    }
    for (const item of sp.pendingColumns) {
      ruleTexts.push(
        language === 'en'
          ? `${item.column}: formula is not given; mark it "pending" (待定), do not guess or drop the column.`
          : `${item.column}：计算口径未明确，先标“待定”，不得自行补口径或删列。`,
      );
    }
    for (const column of sp.derivedColumns.filter((name) => !pendingNames.has(name))) {
      ruleTexts.push(language === 'en' ? `${column}: compute and keep this column.` : `${column}：按给定口径计算并保留该列。`);
    }
    for (const constraint of sp.constraints) {
      if (['columns', 'column-order', 'no-extra-columns', 'preserve-existing-structure'].includes(constraint.id)) continue;
      if (constraint.id.startsWith('derived-')) continue;
      if (constraint.source === 'structure') continue;
      const enText: Record<string, string> = {
        'keep-header': 'Keep the header row.',
        'protect-original': 'Never overwrite the original file; write the result to a new file.',
        'leading-zero': 'Preserve leading zeros.',
        'new-file': 'Write the result to a new file.',
        stack: `Use ${sp.stack ?? constraint.text.replace(/^使用\s*/, '').replace(/\s*处理$/, '')} to process the CSV.`,
      };
      ruleTexts.push(constraint.id === 'stack' ? (language === 'en' ? enText.stack : constraint.text + '。') : (language === 'en' ? enText[constraint.id] ?? constraint.text : `${constraint.text}。`));
    }
    if (sp.existingStructure !== 'none') {
      ruleTexts.push(
        language === 'en'
          ? 'Keep the existing header, column order and existing rows; only fill gaps, do not stack generic sections.'
          : '保留已有表头、列顺序与已有内容，只补充缺漏，不叠加通用章节。',
      );
    }
    if (ruleTexts.length === 0) {
      ruleTexts.push(language === 'en' ? 'Keep input columns in order; do not add columns.' : '沿用输入已有列名与列顺序，不额外增列。');
    }
    const specTexts = language === 'en'
      ? [
          'Before delivery, check column names, count, order, pending marks and all constraints above; output only the table/CSV and a brief note when requested.',
          'When the input already contains a Markdown table, CSV data or an explicit outline, fill only the missing parts.',
        ]
      : [
          '交付前逐项核对列名、列数、列顺序、待定标识与上述约束；只输出表格与必要的简要说明，不追加额外章节。',
          '输入已有 Markdown 表格、CSV 数据或显式提纲时只补缺漏，不机械叠加通用章节。',
        ];
    items = [
      ...boundaryTexts.map((text) => ({ kind: 'boundary' as const, text })),
      ...ruleTexts.map((text) => ({ kind: 'rule' as const, text })),
      ...specTexts.map((text) => ({ kind: 'spec' as const, text })),
    ];
  } else if (isTranslation) {
    // B05：翻译只保留忠实传达约束，不套写作的结构/语气/售后规范
    const boundaryTexts = language === 'en'
      ? [
          'Only handle the original task; do not expand scope or add extra information.',
          'Convey only the facts and meaning in the source; add or remove nothing.',
        ]
      : [
          '只处理下面的原任务，不扩展未要求的内容或额外信息。',
          '只传达原文已有的事实与含义，不增删细节。',
        ];
    const ruleText = language === 'en'
      ? 'Translate faithfully; keep terminology consistent; keep every negation, limitation, and promise unchanged.'
      : '忠实翻译原文，保持术语一致，不改变原有的否定、限定或承诺。';
    const specTexts = language === 'en'
      ? [
          'Deliver only the translation; do not add content or notes that are not in the source.',
          'Preserve existing markup and formatting.',
        ]
      : [
          '只交付译文，不添加原文没有的内容、附注或额外段落。',
          '保留原有标记与格式。',
        ];
    items = [
      ...boundaryTexts.map((text) => ({ kind: 'boundary' as const, text })),
      { kind: 'rule' as const, text: ruleText },
      ...specTexts.map((text) => ({ kind: 'spec' as const, text })),
    ];
  } else {
    const itemsGeneric: ConstraintItem[] = [
      ...(language === 'en' ? BOUNDARY_EN : BOUNDARY_ZH).map((text) => ({ kind: 'boundary' as const, text })),
      { kind: 'rule', text: coreRule },
      gap || assume ? { kind: gap ? 'gap' : 'assume', text: (gap || assume)!.text } : null,
      ...(language === 'en' ? SPEC_EN : SPEC_ZH).map((text) => ({ kind: 'spec' as const, text })),
    ].filter((item): item is ConstraintItem => item !== null).slice(0, MAX_ITEMS);
    items = itemsGeneric;
  }

  const boundary = items.filter((item) => item.kind === 'boundary');
  const rules = items.filter((item) => item.kind === 'rule' || item.kind === 'assume' || item.kind === 'gap');
  const specs = items.filter((item) => item.kind === 'spec');

  const constraintText = isSpreadsheet
    ? language === 'en'
      ? [
          '【Boundary】',
          ...boundary.map((item) => `- ${item.text}`),
          '',
          '【Requirements】',
          ...rules.map((item) => `- ${item.text}`),
          '',
          '【Delivery checks】',
          ...specs.map((item) => `- ${item.text}`),
        ].join('\n')
      : [
          '【边界】',
          ...boundary.map((item) => `- ${item.text}`),
          '',
          '【要求】',
          ...rules.map((item) => `- ${item.text}`),
          '',
          '【交付校验】',
          ...specs.map((item) => `- ${item.text}`),
        ].join('\n')
    : language === 'en'
    ? [
        '【Execution boundary】',
        ...boundary.map((item) => `- ${item.text}`),
        '',
        '【Constraints】',
        ...rules.map((item) => `- ${item.text}`),
        '',
        '【Output spec】',
        ...specs.map((item) => `- ${item.text}`),
      ].join('\n')
    : [
        '【执行边界】',
        ...boundary.map((item) => `- ${item.text}`),
        '',
        '【约束】',
        ...rules.map((item) => `- ${item.text}`),
        '',
        '【输出规范】',
        ...specs.map((item) => `- ${item.text}`),
      ].join('\n');

  const header = language === 'en'
    ? `Prompt enhancer: ${items.length} boundaries and constraints added`
    : `提示词增强：追加 ${items.length} 条边界与约束`;
  const noticeText = [
    header,
    ...items.map((item) => `- ${labelFor(item.kind, language)}：${item.text}`),
  ].join('\n');

  const originalLabel = language === 'en' ? '[Original task]' : '【原任务】';
  const composedText = `${constraintText}\n\n${originalLabel}\n${sourceText}`;

  return {
    sourceText,
    constraintText,
    composedText,
    noticeText,
    items,
    requirements: pre.requirements,
    lengthLimits: pre.lengthLimits,
    intent,
    scene,
    language,
    decision,
  };
}
