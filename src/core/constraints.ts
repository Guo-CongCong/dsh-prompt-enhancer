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
  let items: ConstraintItem[];
  if (isTranslation) {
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

  const constraintText = language === 'en'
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
