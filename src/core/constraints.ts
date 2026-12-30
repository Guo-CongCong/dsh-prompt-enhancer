/**
 * 第一段：只给原提示词补「边界 / 约束 / 规范」。
 *
 * 与 notice 的 inject 路径分开：这里不是“会不会注入”的预览，而是用户显式点击后
 * 得到一段可直接组合进提示词的文本。它不扩写需求，也不产生待确认问题。
 */
import { selectTier, type TaskDecision } from './classify.js';
import { buildAdReview, collectAdReviewInput, renderAdReviewTemplate, type AdReviewTemplate } from './ad-review.js';
import {
  buildListingFactCheck,
  renderListingFactCheckTemplate,
  type ListingFactCheck,
  type ListingFactCheckTemplate,
} from './listing-fact-check.js';
import {
  buildBuyerReplyBoundary,
  collectBuyerReplyInput,
  renderBuyerReplyBoundaryTemplate,
  type BuyerReplyBoundary,
  type BuyerReplyBoundaryTemplate,
} from './buyer-reply-boundary.js';
import { preprocess, type HardRequirement, type LengthLimits } from './preprocess.js';
import { renderConstraintOnly, renderMinimalConstraint } from './render.js';
import type { TaskScene } from './rewrite.js';
import type {
  ConstraintConflict,
  ConstraintConflictChoice,
  ConstraintConflictStatus,
  ConstraintLedger,
  ConstraintLedgerReplaceMode,
  ConstraintLedgerTurn,
  ConstraintLedgerTurnStatus,
  ConstraintResolutionInput,
  IntentKind,
  Language,
  ResolvedConfig,
} from '../types.js';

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
export function buildConstraintPack(
  rawText: string,
  config: ResolvedConfig,
  opts?: {
    template?: AdReviewTemplate | ListingFactCheckTemplate | BuyerReplyBoundaryTemplate | null;
    listingFactCheck?: ListingFactCheck | null;
    buyerReplyBoundary?: BuyerReplyBoundary | null;
  },
): ConstraintPack | null {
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

  // E5a（E06）：只有显式 template:'ad_review' 才追加模板段；未启用时保持输出字节不变。
  // E5c（E08）：只有显式 template:'buyer_reply_boundary' 才追加买家回复边界模板段；未启用/其他路径字节不变。
  const buyerReplyBoundarySection =
    opts && opts.template === 'buyer_reply_boundary'
      ? renderBuyerReplyBoundaryTemplate(
          opts.buyerReplyBoundary ??
            buildBuyerReplyBoundary(collectBuyerReplyInput({ text: rawText })),
          language,
        )
      : '';
  const adReviewSection =
    opts && opts.template === 'ad_review'
      ? renderAdReviewTemplate(buildAdReview(collectAdReviewInput({ text: rawText })), language)
      : '';
  // E5b（E07）：只有显式 template:'listing_fact_check' 才追加 Listing 事实核对模板段；未启用/ad_review 路径字节不变。
  const listingFactCheckSection =
    opts && opts.template === 'listing_fact_check'
      ? renderListingFactCheckTemplate(
          opts.listingFactCheck ?? buildListingFactCheck(collectAdReviewInput({ text: rawText })),
          language,
        )
      : '';
  const templateSection = adReviewSection || listingFactCheckSection || buyerReplyBoundarySection;
  const finalConstraintText = templateSection ? `${constraintText}\n\n${templateSection}` : constraintText;
  const baseNoticeText = [
    header,
    ...items.map((item) => `- ${labelFor(item.kind, language)}：${item.text}`),
  ].join('\n');
  const finalNoticeText = templateSection ? `${baseNoticeText}\n\n${templateSection}` : baseNoticeText;

  const originalLabel = language === 'en' ? '[Original task]' : '【原任务】';
  const composedText = `${finalConstraintText}\n\n${originalLabel}\n${sourceText}`;

  return {
    sourceText,
    constraintText: finalConstraintText,
    composedText,
    noticeText: finalNoticeText,
    items,
    requirements: pre.requirements,
    lengthLimits: pre.lengthLimits,
    intent,
    scene,
    language,
    decision,
  };
}

// ---------- D04：多轮约束台账、明确替换/撤回、矛盾检测与并列确认（仅内存/请求内，不落盘） ----------

export const CONSTRAINT_LEDGER_MAX_ENTRIES = 20;
export const CONSTRAINT_LEDGER_MAX_TEXT_CHARS = 300;
export const CONSTRAINT_LEDGER_MAX_SERIALIZED_BYTES = 4096;

export type ConstraintLedgerErrorCode =
  | 'invalid_ledger'
  | 'invalid_increment'
  | 'invalid_conflict_resolution'
  | 'ledger_limit_entries'
  | 'ledger_limit_text'
  | 'ledger_limit_bytes';

export interface ConstraintLedgerErrorResult {
  ok: false;
  error: 'invalid_field';
  code: ConstraintLedgerErrorCode;
  reason: ConstraintLedgerErrorCode;
  field: string;
  max?: number;
  actual?: number;
}

export interface ConstraintLedgerProcessSuccess {
  ok: true;
  ledger: ConstraintLedger;
  conflicts: ConstraintConflict[];
  requiresConfirmation: boolean;
}

export type ConstraintLedgerProcessResult = ConstraintLedgerProcessSuccess | ConstraintLedgerErrorResult;

export interface ProcessConstraintLedgerInput {
  ledgerInput?: unknown;
  sessionId: string;
  requestId: string;
  draftVersionId: string;
  /** null/undefined 表示本轮不入账（如确认请求或空增量）；空串同样跳过 */
  incrementText?: string | null;
  replaceMode?: unknown;
  turnId?: unknown;
  replaces?: unknown;
  conflictResolutions?: unknown;
}

function constraintLedgerError(
  code: ConstraintLedgerErrorCode,
  field: string,
  extra: { max?: number; actual?: number } = {},
): ConstraintLedgerErrorResult {
  return {
    ok: false,
    error: 'invalid_field',
    code,
    reason: code,
    field,
    ...(extra.max !== undefined ? { max: extra.max } : {}),
    ...(extra.actual !== undefined ? { actual: extra.actual } : {}),
  };
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).length;
}

function isSafeLedgerId(value: unknown, maxLen = 64): value is string {
  return typeof value === 'string' && new RegExp(`^[A-Za-z0-9_.:-]{1,${maxLen}}$`).test(value);
}

function isReplaceMode(value: unknown): value is ConstraintLedgerReplaceMode {
  return value === 'add' || value === 'replace' || value === 'withdraw';
}

function isTurnStatus(value: unknown): value is ConstraintLedgerTurnStatus {
  return value === 'active' || value === 'superseded' || value === 'withdrawn' || value === 'pending_conflict';
}

function isConflictStatus(value: unknown): value is ConstraintConflictStatus {
  return value === 'pending' || value === 'resolved_keep_old' || value === 'resolved_use_new';
}

export function createEmptyConstraintLedger(sessionId: string): ConstraintLedger {
  return {
    schemaVersion: 1,
    sessionId: sessionId.trim() || 'global',
    turns: [],
    conflicts: [],
  };
}

export function cloneConstraintLedger(ledger: ConstraintLedger): ConstraintLedger {
  return {
    schemaVersion: 1,
    sessionId: ledger.sessionId,
    turns: ledger.turns.map((turn) => ({
      turnId: turn.turnId,
      seq: turn.seq,
      source: 'user_explicit',
      replaceMode: turn.replaceMode,
      constraintId: turn.constraintId,
      text: turn.text,
      status: turn.status,
      ...(turn.replaces && turn.replaces.length > 0 ? { replaces: turn.replaces.slice() } : {}),
      ...(turn.replacedBy ? { replacedBy: turn.replacedBy } : {}),
      originRequestId: turn.originRequestId,
      draftVersionId: turn.draftVersionId,
    })),
    conflicts: ledger.conflicts.map((conflict) => ({
      conflictId: conflict.conflictId,
      oldId: conflict.oldId,
      newId: conflict.newId,
      oldText: conflict.oldText,
      newText: conflict.newText,
      status: conflict.status,
      ...(conflict.oldConstraintId ? { oldConstraintId: conflict.oldConstraintId } : {}),
      ...(conflict.newConstraintId ? { newConstraintId: conflict.newConstraintId } : {}),
    })),
  };
}

/** 仅做结构校验与边界校验，不改变内容；任何超限都返回 400 错误，不截断、不静默丢弃。 */
function parseConstraintLedgerInput(
  raw: unknown,
  requestSessionId: string,
): { ok: true; ledger: ConstraintLedger } | ConstraintLedgerErrorResult {
  if (raw === undefined) {
    const sid = requestSessionId.trim() || 'global';
    if (!isSafeLedgerId(sid, 128)) return constraintLedgerError('invalid_ledger', 'sessionId');
    return { ok: true, ledger: createEmptyConstraintLedger(sid) };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return constraintLedgerError('invalid_ledger', 'constraintLedger');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) return constraintLedgerError('invalid_ledger', 'constraintLedger.schemaVersion');
  if (!isSafeLedgerId(obj.sessionId, 128)) return constraintLedgerError('invalid_ledger', 'constraintLedger.sessionId');
  const ledgerSession = obj.sessionId;
  const sid = requestSessionId.trim();
  if (sid.length > 0 && ledgerSession !== sid) {
    return constraintLedgerError('invalid_ledger', 'sessionId');
  }
  if (!Array.isArray(obj.turns)) return constraintLedgerError('invalid_ledger', 'constraintLedger.turns');
  if (!Array.isArray(obj.conflicts)) return constraintLedgerError('invalid_ledger', 'constraintLedger.conflicts');
  if (obj.turns.length > CONSTRAINT_LEDGER_MAX_ENTRIES) {
    return constraintLedgerError('ledger_limit_entries', 'constraintLedger.turns', {
      max: CONSTRAINT_LEDGER_MAX_ENTRIES,
      actual: obj.turns.length,
    });
  }
  if (obj.conflicts.length > CONSTRAINT_LEDGER_MAX_ENTRIES) {
    return constraintLedgerError('ledger_limit_entries', 'constraintLedger.conflicts', {
      max: CONSTRAINT_LEDGER_MAX_ENTRIES,
      actual: obj.conflicts.length,
    });
  }
  const turns: ConstraintLedgerTurn[] = [];
  for (let index = 0; index < obj.turns.length; index += 1) {
    const item = obj.turns[index];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return constraintLedgerError('invalid_ledger', `constraintLedger.turns[${index}]`);
    }
    const turn = item as Record<string, unknown>;
    if (!isSafeLedgerId(turn.turnId, 64)) {
      return constraintLedgerError('invalid_ledger', `constraintLedger.turns[${index}].turnId`);
    }
    if (!Number.isSafeInteger(turn.seq) || (turn.seq as number) <= 0) {
      return constraintLedgerError('invalid_ledger', `constraintLedger.turns[${index}].seq`);
    }
    if (turn.source !== 'user_explicit') {
      return constraintLedgerError('invalid_ledger', `constraintLedger.turns[${index}].source`);
    }
    if (!isReplaceMode(turn.replaceMode)) {
      return constraintLedgerError('invalid_ledger', `constraintLedger.turns[${index}].replaceMode`);
    }
    if (!isSafeLedgerId(turn.constraintId, 64)) {
      return constraintLedgerError('invalid_ledger', `constraintLedger.turns[${index}].constraintId`);
    }
    if (typeof turn.text !== 'string') {
      return constraintLedgerError('invalid_ledger', `constraintLedger.turns[${index}].text`);
    }
    const textLen = Array.from(turn.text).length;
    if (textLen > CONSTRAINT_LEDGER_MAX_TEXT_CHARS) {
      return constraintLedgerError('ledger_limit_text', `constraintLedger.turns[${index}].text`, {
        max: CONSTRAINT_LEDGER_MAX_TEXT_CHARS,
        actual: textLen,
      });
    }
    if (!isTurnStatus(turn.status)) {
      return constraintLedgerError('invalid_ledger', `constraintLedger.turns[${index}].status`);
    }
    if (turn.replaces !== undefined) {
      if (!Array.isArray(turn.replaces) || turn.replaces.length > CONSTRAINT_LEDGER_MAX_ENTRIES) {
        return constraintLedgerError('invalid_ledger', `constraintLedger.turns[${index}].replaces`);
      }
      for (const id of turn.replaces) {
        if (!isSafeLedgerId(id, 64)) {
          return constraintLedgerError('invalid_ledger', `constraintLedger.turns[${index}].replaces`);
        }
      }
    }
    if (turn.replacedBy !== undefined && !isSafeLedgerId(turn.replacedBy, 64)) {
      return constraintLedgerError('invalid_ledger', `constraintLedger.turns[${index}].replacedBy`);
    }
    if (typeof turn.originRequestId !== 'string' || typeof turn.draftVersionId !== 'string') {
      return constraintLedgerError('invalid_ledger', `constraintLedger.turns[${index}]`);
    }
    turns.push({
      turnId: turn.turnId,
      seq: turn.seq as number,
      source: 'user_explicit',
      replaceMode: turn.replaceMode,
      constraintId: turn.constraintId,
      text: turn.text,
      status: turn.status,
      ...(Array.isArray(turn.replaces) && turn.replaces.length > 0
        ? { replaces: (turn.replaces as string[]).slice() }
        : {}),
      ...(typeof turn.replacedBy === 'string' ? { replacedBy: turn.replacedBy } : {}),
      originRequestId: turn.originRequestId,
      draftVersionId: turn.draftVersionId,
    });
  }
  const conflicts: ConstraintConflict[] = [];
  for (let index = 0; index < obj.conflicts.length; index += 1) {
    const item = obj.conflicts[index];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return constraintLedgerError('invalid_ledger', `constraintLedger.conflicts[${index}]`);
    }
    const conflict = item as Record<string, unknown>;
    if (!isSafeLedgerId(conflict.conflictId, 96)) {
      return constraintLedgerError('invalid_ledger', `constraintLedger.conflicts[${index}].conflictId`);
    }
    if (!isSafeLedgerId(conflict.oldId, 64) || !isSafeLedgerId(conflict.newId, 64)) {
      return constraintLedgerError('invalid_ledger', `constraintLedger.conflicts[${index}]`);
    }
    if (typeof conflict.oldText !== 'string' || typeof conflict.newText !== 'string') {
      return constraintLedgerError('invalid_ledger', `constraintLedger.conflicts[${index}]`);
    }
    if (
      Array.from(conflict.oldText).length > CONSTRAINT_LEDGER_MAX_TEXT_CHARS ||
      Array.from(conflict.newText).length > CONSTRAINT_LEDGER_MAX_TEXT_CHARS
    ) {
      return constraintLedgerError('ledger_limit_text', `constraintLedger.conflicts[${index}]`, {
        max: CONSTRAINT_LEDGER_MAX_TEXT_CHARS,
        actual: Math.max(Array.from(conflict.oldText).length, Array.from(conflict.newText).length),
      });
    }
    if (!isConflictStatus(conflict.status)) {
      return constraintLedgerError('invalid_ledger', `constraintLedger.conflicts[${index}].status`);
    }
    conflicts.push({
      conflictId: conflict.conflictId,
      oldId: conflict.oldId,
      newId: conflict.newId,
      oldText: conflict.oldText,
      newText: conflict.newText,
      status: conflict.status,
      oldConstraintId:
        typeof conflict.oldConstraintId === 'string' && isSafeLedgerId(conflict.oldConstraintId, 64)
          ? conflict.oldConstraintId
          : conflict.oldId,
      newConstraintId:
        typeof conflict.newConstraintId === 'string' && isSafeLedgerId(conflict.newConstraintId, 64)
          ? conflict.newConstraintId
          : conflict.newId,
    });
  }
  const ledger: ConstraintLedger = { schemaVersion: 1, sessionId: ledgerSession, turns, conflicts };
  const bytes = utf8Bytes(JSON.stringify(ledger));
  if (bytes > CONSTRAINT_LEDGER_MAX_SERIALIZED_BYTES) {
    return constraintLedgerError('ledger_limit_bytes', 'constraintLedger', {
      max: CONSTRAINT_LEDGER_MAX_SERIALIZED_BYTES,
      actual: bytes,
    });
  }
  return { ok: true, ledger };
}

function parseResolutions(
  raw: unknown,
  ledger: ConstraintLedger,
): { ok: true; resolutions: ConstraintResolutionInput[] } | ConstraintLedgerErrorResult {
  if (raw === undefined) return { ok: true, resolutions: [] };
  if (!Array.isArray(raw) || raw.length > CONSTRAINT_LEDGER_MAX_ENTRIES) {
    return constraintLedgerError('invalid_conflict_resolution', 'conflictResolutions');
  }
  const resolutions: ConstraintResolutionInput[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < raw.length; index += 1) {
    const item = raw[index];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return constraintLedgerError('invalid_conflict_resolution', `conflictResolutions[${index}]`);
    }
    const entry = item as Record<string, unknown>;
    if (!isSafeLedgerId(entry.conflictId, 96) || seen.has(entry.conflictId)) {
      return constraintLedgerError('invalid_conflict_resolution', `conflictResolutions[${index}].conflictId`);
    }
    if (entry.choice !== 'keep_old' && entry.choice !== 'use_new') {
      return constraintLedgerError('invalid_conflict_resolution', `conflictResolutions[${index}].choice`);
    }
    const conflict = ledger.conflicts.find((candidate) => candidate.conflictId === entry.conflictId);
    if (!conflict) {
      return constraintLedgerError('invalid_conflict_resolution', `conflictResolutions[${index}].conflictId`);
    }
    if (conflict.status !== 'pending') {
      const expected = entry.choice === 'keep_old' ? 'resolved_keep_old' : 'resolved_use_new';
      if (conflict.status !== expected) {
        return constraintLedgerError('invalid_conflict_resolution', `conflictResolutions[${index}].choice`);
      }
    }
    seen.add(entry.conflictId);
    resolutions.push({ conflictId: entry.conflictId, choice: entry.choice as ConstraintConflictChoice });
  }
  return { ok: true, resolutions };
}

function extractMinValues(text: string): number[] {
  const values: number[] = [];
  const patterns = [
    /(?:至少|不少于|不低于|最少|起码|at\s+least|no\s+less\s+than|not\s+less\s+than|minimum(?:\s+of)?|>=|≥)\s*(\d+(?:\.\d+)?)/gi,
    /(\d+(?:\.\d+)?)\s*(?:个)?(?:字|词|字符|条|页|项|段|句|chars?|words?|items?|lines?)?\s*(?:以上|起|or\s+more|at\s+least)/gi,
  ];
  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const value = Number(match[1]);
      if (Number.isFinite(value)) values.push(value);
    }
  }
  return values;
}

function extractMaxValues(text: string): number[] {
  const values: number[] = [];
  const patterns = [
    /(?:不超过|最多|至多|不高于|不能超过|不得超过|at\s+most|no\s+more\s+than|not\s+more\s+than|maximum(?:\s+of)?|<=|≤)\s*(\d+(?:\.\d+)?)/gi,
    /(\d+(?:\.\d+)?)\s*(?:个)?(?:字|词|字符|条|页|项|段|句|chars?|words?|items?|lines?)?\s*(?:以内|以下|内|or\s+less|or\s+fewer)/gi,
  ];
  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const value = Number(match[1]);
      if (Number.isFinite(value)) values.push(value);
    }
  }
  return values;
}

function normalizeKeyword(raw: string): string {
  return raw
    .trim()
    .replace(/^[“”"'「」《》【】\[\]()（）]+|[“”"'「」《》【】\[\]()（）。，,；;：:]+$/g, '')
    .toLowerCase();
}

function extractKeywords(text: string, mode: 'keep' | 'drop'): string[] {
  const keepRe =
    /(?:必须保留|必须包含|必须带上|务必保留|不能删除|不可删除|不得删除|must\s+keep|must\s+preserve|must\s+include|保留|keep)\s*["“”'「」《》]?\s*([^\s，,。；;、"'“”「」《》]{1,30})/gi;
  const dropRe =
    /(?:不要|不能出现|不得出现|禁止|不得包含|不能包含|删除|删掉|移除|去掉|do\s+not\s+include|must\s+not\s+include|remove|delete|without)\s*["“”'「」《》]?\s*([^\s，,。；;、"'“”「」《》]{1,30})/gi;
  const pattern = mode === 'keep' ? keepRe : dropRe;
  const out: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const keyword = normalizeKeyword(match[1] || '');
    if (keyword.length > 0) out.push(keyword);
  }
  return out;
}

function keywordsOverlap(a: string, b: string): boolean {
  if (a.length === 0 || b.length === 0) return false;
  if (a === b) return true;
  if (a.length >= 2 && b.includes(a)) return true;
  if (b.length >= 2 && a.includes(b)) return true;
  return false;
}

/** D04 确定性矛盾规则：相反数值上下限、同一关键词必须保留 vs 不要/删除。 */
export function detectConstraintConflict(oldText: string, newText: string): boolean {
  const oldMin = extractMinValues(oldText);
  const oldMax = extractMaxValues(oldText);
  const newMin = extractMinValues(newText);
  const newMax = extractMaxValues(newText);
  for (const min of oldMin) {
    for (const max of newMax) {
      if (min > max) return true;
    }
  }
  for (const max of oldMax) {
    for (const min of newMin) {
      if (max < min) return true;
    }
  }
  const oldKeep = extractKeywords(oldText, 'keep');
  const oldDrop = extractKeywords(oldText, 'drop');
  const newKeep = extractKeywords(newText, 'keep');
  const newDrop = extractKeywords(newText, 'drop');
  for (const a of oldKeep) {
    for (const b of newDrop) {
      if (keywordsOverlap(a, b)) return true;
    }
  }
  for (const a of oldDrop) {
    for (const b of newKeep) {
      if (keywordsOverlap(a, b)) return true;
    }
  }
  return false;
}

function classifyReplaceMode(text: string): ConstraintLedgerReplaceMode {
  if (/(?:取消|撤回|删掉要求|删除要求|去掉要求|不再)/.test(text)) return 'withdraw';
  if (/(?:改成|改为|替换为|换成|替换成|调整为|改写为|turn\s+into|replace\s+with)/i.test(text)) return 'replace';
  return 'add';
}

function syncConflictTexts(ledger: ConstraintLedger): void {
  for (const conflict of ledger.conflicts) {
    const oldTurn = ledger.turns.find((turn) => turn.constraintId === conflict.oldId);
    const newTurn = ledger.turns.find((turn) => turn.constraintId === conflict.newId);
    if (oldTurn) conflict.oldText = oldTurn.text;
    if (newTurn) conflict.newText = newTurn.text;
    conflict.oldConstraintId = conflict.oldId;
    conflict.newConstraintId = conflict.newId;
  }
}

export function processConstraintLedger(input: ProcessConstraintLedgerInput): ConstraintLedgerProcessResult {
  const parsed = parseConstraintLedgerInput(input.ledgerInput, input.sessionId);
  if (!parsed.ok) return parsed;
  const ledger = cloneConstraintLedger(parsed.ledger);
  const resolutionsParsed = parseResolutions(input.conflictResolutions, ledger);
  if (!resolutionsParsed.ok) return resolutionsParsed;

  // 1）先应用用户确认：keep_old → 新项 withdrawn、旧项 active；use_new → 旧项 superseded、新项 active。
  for (const resolution of resolutionsParsed.resolutions) {
    const conflict = ledger.conflicts.find((item) => item.conflictId === resolution.conflictId);
    if (!conflict || conflict.status !== 'pending') continue;
    const oldTurn = ledger.turns.find((turn) => turn.constraintId === conflict.oldId);
    const newTurn = ledger.turns.find((turn) => turn.constraintId === conflict.newId);
    if (resolution.choice === 'keep_old') {
      conflict.status = 'resolved_keep_old';
      if (newTurn) newTurn.status = 'withdrawn';
      if (oldTurn) oldTurn.status = 'active';
    } else {
      conflict.status = 'resolved_use_new';
      if (oldTurn) {
        oldTurn.status = 'superseded';
        oldTurn.replacedBy = newTurn ? newTurn.constraintId : conflict.newId;
      }
      if (newTurn) newTurn.status = 'active';
    }
  }

  // 2）仍有未确认冲突：并列返回，不继续新增，也不自动选边。
  const pendingBefore = ledger.conflicts.filter((item) => item.status === 'pending');
  if (pendingBefore.length > 0) {
    syncConflictTexts(ledger);
    return { ok: true, ledger, conflicts: ledger.conflicts.slice(), requiresConfirmation: true };
  }

  // 3）本轮增量入账：只有非空增量才新增 turn。
  const rawIncrement = input.incrementText === null || input.incrementText === undefined ? '' : input.incrementText;
  if (rawIncrement.trim().length > 0) {
    const text = rawIncrement.trim();
    const textLen = Array.from(text).length;
    if (textLen > CONSTRAINT_LEDGER_MAX_TEXT_CHARS) {
      return constraintLedgerError('ledger_limit_text', 'constraintIncrement', {
        max: CONSTRAINT_LEDGER_MAX_TEXT_CHARS,
        actual: textLen,
      });
    }
    if (ledger.turns.length >= CONSTRAINT_LEDGER_MAX_ENTRIES) {
      return constraintLedgerError('ledger_limit_entries', 'constraintLedger.turns', {
        max: CONSTRAINT_LEDGER_MAX_ENTRIES,
        actual: ledger.turns.length + 1,
      });
    }
    let replaceMode: ConstraintLedgerReplaceMode;
    if (input.replaceMode !== undefined) {
      if (!isReplaceMode(input.replaceMode)) {
        return constraintLedgerError('invalid_increment', 'replaceMode');
      }
      replaceMode = input.replaceMode;
    } else {
      replaceMode = classifyReplaceMode(text);
    }
    let explicitReplaces: string[] | undefined;
    if (input.replaces !== undefined) {
      if (!Array.isArray(input.replaces) || input.replaces.length > CONSTRAINT_LEDGER_MAX_ENTRIES) {
        return constraintLedgerError('invalid_increment', 'replaces');
      }
      explicitReplaces = [];
      for (const id of input.replaces) {
        if (!isSafeLedgerId(id, 64)) return constraintLedgerError('invalid_increment', 'replaces');
        explicitReplaces.push(id);
      }
    }
    const maxSeq = ledger.turns.reduce((max, turn) => Math.max(max, turn.seq), 0);
    const seq = maxSeq + 1;
    let turnId = isSafeLedgerId(input.turnId, 64) ? input.turnId : `turn-${seq}`;
    if (ledger.turns.some((turn) => turn.turnId === turnId)) {
      if (isSafeLedgerId(input.turnId, 64)) return constraintLedgerError('invalid_increment', 'turnId');
      let suffix = 1;
      while (ledger.turns.some((turn) => turn.turnId === `turn-${seq}-${suffix}`)) suffix += 1;
      turnId = `turn-${seq}-${suffix}`;
    }
    let constraintId = `c-${seq}`;
    let cidSuffix = 1;
    while (ledger.turns.some((turn) => turn.constraintId === constraintId)) {
      constraintId = `c-${seq}-${cidSuffix}`;
      cidSuffix += 1;
    }
    const activeOld = ledger.turns.filter((turn) => turn.status === 'active');
    const targets =
      replaceMode === 'add'
        ? []
        : explicitReplaces && explicitReplaces.length > 0
          ? activeOld.filter(
              (turn) => explicitReplaces!.includes(turn.constraintId) || explicitReplaces!.includes(turn.turnId),
            )
          : activeOld.slice();
    for (const target of targets) {
      target.status = replaceMode === 'replace' ? 'superseded' : 'withdrawn';
      target.replacedBy = constraintId;
    }
    const newTurn: ConstraintLedgerTurn = {
      turnId,
      seq,
      source: 'user_explicit',
      replaceMode,
      constraintId,
      text,
      status: replaceMode === 'withdraw' ? 'withdrawn' : 'active',
      ...(targets.length > 0 ? { replaces: targets.map((turn) => turn.constraintId) } : {}),
      originRequestId: input.requestId || `request-${seq}`,
      draftVersionId: input.draftVersionId || `version-${seq}`,
    };
    ledger.turns.push(newTurn);
    if (newTurn.status === 'active') {
      const remainingActiveOld = ledger.turns.filter(
        (turn) => turn.constraintId !== newTurn.constraintId && turn.status === 'active',
      );
      let conflictFound = false;
      for (const oldTurn of remainingActiveOld) {
        if (!detectConstraintConflict(oldTurn.text, newTurn.text)) continue;
        const duplicate = ledger.conflicts.some(
          (item) =>
            item.status === 'pending' && item.oldId === oldTurn.constraintId && item.newId === newTurn.constraintId,
        );
        if (duplicate) continue;
        let conflictId = `cf-${oldTurn.constraintId}-${newTurn.constraintId}`;
        let suffix = 1;
        while (ledger.conflicts.some((item) => item.conflictId === conflictId)) {
          conflictId = `cf-${oldTurn.constraintId}-${newTurn.constraintId}-${suffix}`;
          suffix += 1;
        }
        ledger.conflicts.push({
          conflictId,
          oldId: oldTurn.constraintId,
          newId: newTurn.constraintId,
          oldText: oldTurn.text,
          newText: newTurn.text,
          status: 'pending',
          oldConstraintId: oldTurn.constraintId,
          newConstraintId: newTurn.constraintId,
        });
        conflictFound = true;
      }
      if (conflictFound) newTurn.status = 'pending_conflict';
    }
  }

  // 4）最终边界复核：条目 ≤20、单条文本 ≤300、总序列化 ≤4KiB；超限 400。
  if (ledger.turns.length > CONSTRAINT_LEDGER_MAX_ENTRIES) {
    return constraintLedgerError('ledger_limit_entries', 'constraintLedger.turns', {
      max: CONSTRAINT_LEDGER_MAX_ENTRIES,
      actual: ledger.turns.length,
    });
  }
  for (const turn of ledger.turns) {
    const len = Array.from(turn.text).length;
    if (len > CONSTRAINT_LEDGER_MAX_TEXT_CHARS) {
      return constraintLedgerError('ledger_limit_text', `constraintLedger.turns.${turn.turnId}.text`, {
        max: CONSTRAINT_LEDGER_MAX_TEXT_CHARS,
        actual: len,
      });
    }
  }
  syncConflictTexts(ledger);
  const bytes = utf8Bytes(JSON.stringify(ledger));
  if (bytes > CONSTRAINT_LEDGER_MAX_SERIALIZED_BYTES) {
    return constraintLedgerError('ledger_limit_bytes', 'constraintLedger', {
      max: CONSTRAINT_LEDGER_MAX_SERIALIZED_BYTES,
      actual: bytes,
    });
  }
  const requiresConfirmation = ledger.conflicts.some((item) => item.status === 'pending');
  return { ok: true, ledger, conflicts: ledger.conflicts.slice(), requiresConfirmation };
}
