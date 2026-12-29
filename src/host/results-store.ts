/**
 * 改写结果存储：只追加、只留结果正文，不保存输入原文与任何凭据。
 *
 * 文件是 `~/.dsh/prompt-enhancer/results.jsonl`，一行一条。读取时必须容忍
 * 半行/坏行，避免一次磁盘异常让整个记录页空掉。条数超过上限时只裁剪最旧
 * 的记录；裁剪发生在追加之后，正常路径仍是 append，不做“读整文件再写回”。
 */

import { appendFileSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  RewriteAssumption,
  RewriteQuestion,
  RewriteQuestionKind,
  RewriteQuestionOption,
  RewriteQuestionPriority,
} from '../core/questions.js';
import { isRewriteOutcome, legacyOutcome, type RewriteOutcome } from '../core/outcome.js';
import { normalizeRefineDelta } from '../core/rewrite.js';
import type { ContentIssue, ContentIssueCode, ContentIssueDetails, RefineDelta, RetainedProof } from '../types.js';

export const RESULTS_FILE = 'results.jsonl';
export const RESULTS_LIMIT = 50;
export const RESULT_TEXT_LIMIT = 16 * 1024;
export const RESULT_LIST_LIMIT = 20;

const STORED_QUESTIONS_LIMIT = 64;
const STORED_ASSUMPTIONS_LIMIT = 64;
const STORED_OPTIONS_LIMIT = 32;
const STORED_STRING_LIMIT = 4096;
const STORED_FALLBACK_HINT_LIMIT = 240;

export type ResultStage = 'constraint' | 'expand';

export type ModelSourceKind = 'profile' | 'host' | 'direct' | 'local' | 'none';
export type ModelSourceFallbackReason =
  | 'quota'
  | 'rate'
  | 'error'
  | 'auth'
  | 'global_fallback'
  | 'host_fallback'
  | 'direct_fallback'
  | 'local_fallback';

/** D10：统一模型来源标注；旧记录缺省，读取/写入只透传窄字段，不合成。 */
export interface ResultModelSource {
  requestedModel: string;
  actualModel: string;
  source: ModelSourceKind;
  fallbackReason: ModelSourceFallbackReason | null;
  durationMs: number;
  generationMs: number;
  fallbackMs: number;
  strictSample: boolean;
  verified: boolean;
}

/** 0.39 T5：可选分段耗时；旧记录没有该字段，读取/展示照常。 */
export interface ResultTimings {
  queueMs?: number;
  firstDeltaMs?: number;
  totalMs?: number;
  outChars?: number;
  provider?: string;
  model?: string;
  /** 产生样本的插件版本；旧记录缺省，诊断窗口将其折叠为历史 */
  version?: string;
  /** 0.53.27：产生样本的构建指纹；旧记录缺省 */
  buildVersion?: string;
  /** 实际请求阶段：expand / refine / constraint；旧记录缺省 */
  stage?: string;
}

/** 0.45 T5：结果页只存窄摘要，不存 prompt/正文/响应体 */
export interface PoolAttemptSummary {
  model: string;
  code: string;
  latencyMs?: number;
  health?: 'quota' | 'rate' | 'error' | 'ok';
  skipped?: boolean;
  providerId?: string;
  providerName?: string;
  scope?: 'active' | 'global';
  thinking?: 'disabled' | 'low' | 'off';
  timeoutMs?: number;
  thinkingFallback?: boolean;
}

export interface ResultRecord {
  id: string;
  at: string;
  stage: ResultStage;
  provider: string;
  model: string;
  durationMs: number;
  chars: number;
  text: string;
  applied: boolean;
  /** C09：所属项目/会话，用于作用域隔离；旧记录缺省 */
  projectId?: string;
  sessionId?: string;
  /** D05：请求与草稿版本绑定（只存 id/hash；旧记录缺省，不默认绑定当前活跃版本） */
  requestId?: string;
  draftVersionId?: string;
  baseDraftHash?: string;
  /** 本次候选尝试摘要；旧记录缺省 */
  poolAttempts?: PoolAttemptSummary[];
  /** 请求开始时间；旧记录没有该字段，排序时回退 at */
  startedAt?: string;
  /** 意图标识（如 code_change）；旧记录没有该字段，读出来是空串 */
  intent?: string;
  /** 旧版本记录正文超过 16KB 被截断时为 true；新记录超限不落盘 */
  truncated?: boolean;
  /** 分段耗时；缺省时不生成该字段 */
  timings?: ResultTimings;
  /** 恢复用的结构化待确认项；只保存窄字段，旧记录缺省 */
  questions?: RewriteQuestion[];
  /** 恢复用的默认假设；与 questions 同源，旧记录缺省 */
  assumptions?: RewriteAssumption[];
  /**
   * 恢复时的本地模板/失败提示，三态可区分：
   * - 缺省：旧记录没有保存提示（恢复时走中性文案）；
   * - null：记录显式声明无失败提示（恢复时也走中性文案）；
   * - 非空字符串：实时 failure.hint（如“未配置 API key”）。
   */
  fallbackHint?: string | null;
  /** D01：统一结果的生成/内容/变化/留存/来源/原因；旧记录缺省时只读合成 */
  outcome?: RewriteOutcome;
  /** D02：细分内容失败/裁剪问题（旧记录缺省） */
  contentIssues?: ContentIssue[];
  /** D02：保留项复验安全标签（旧记录缺省） */
  retained?: RetainedProof;
  /** D03：再次修改逐条落实证明（旧记录缺省；只进 results 层） */
  delta?: RefineDelta;
  /** D10：真实模型与降级标注；旧记录缺省，不合成 */
  modelSource?: ResultModelSource;
}

export interface ResultSummary {
  id: string;
  at: string;
  stage: ResultStage;
  provider: string;
  model: string;
  durationMs: number;
  chars: number;
  applied: boolean;
  intent: string;
  truncated: boolean;
  /** D05：与详情同口径透传归属/绑定；旧记录缺省 */
  projectId?: string;
  sessionId?: string;
  requestId?: string;
  draftVersionId?: string;
  baseDraftHash?: string;
  /** 候选尝试摘要，供结果卡展示“本次尝试 N 个候选” */
  poolAttempts?: PoolAttemptSummary[];
  /** 列表预览，不是完整正文；完整正文走单条详情。 */
  preview: string;
  /** D01：与详情同口径的 outcome（旧记录为只读合成的未验证 outcome） */
  outcome?: RewriteOutcome;
  /** D02：细分内容失败/裁剪问题 */
  contentIssues?: ContentIssue[];
  /** D03：再次修改逐条落实证明（旧记录缺省=无证明/未验证） */
  delta?: RefineDelta;
  /** D10：与详情同口径的 modelSource；旧记录缺省 */
  modelSource?: ResultModelSource;
}

export interface AppendResultInput {
  id: string;
  at?: string;
  /** 请求开始时间；列表排序优先使用它，旧记录回退 at */
  startedAt?: string;
  stage: ResultStage;
  provider?: string;
  model?: string;
  durationMs?: number;
  text: string;
  applied?: boolean;
  intent?: string;
  /** C09：项目/会话归属 */
  projectId?: string;
  sessionId?: string;
  /** D05：请求与草稿版本绑定（只存 id/hash；缺省不写） */
  requestId?: string;
  draftVersionId?: string;
  baseDraftHash?: string;
  timings?: ResultTimings;
  poolAttempts?: PoolAttemptSummary[];
  questions?: RewriteQuestion[];
  assumptions?: RewriteAssumption[];
  fallbackHint?: string | null;
  /** D01：可选 outcome；缺省时不写入，旧调用保持兼容 */
  outcome?: RewriteOutcome;
  /** D02：可选细分内容失败/裁剪报告 */
  contentIssues?: ContentIssue[];
  /** D02：可选保留项复验 */
  retained?: RetainedProof;
  /** D03：可选再次修改落实证明（只进 results 层） */
  delta?: RefineDelta;
  /** D10：可选统一模型来源标注；非法/缺省不写入 */
  modelSource?: ResultModelSource;
}

/** 列表查询：只作用于摘要，不返回正文。 */
export interface ResultQuery {
  /** 正文字面子串，最短 2 字；不足 2 字由调用方忽略 */
  q?: string;
  stage?: ResultStage;
  applied?: boolean;
  /** ISO 时间，早于该时间的记录被排除 */
  since?: string;
  /** C09：按项目/会话过滤；缺省维持旧全局读兼容 */
  projectId?: string;
  sessionId?: string;
  limit?: number;
}

export interface ResultQueryPage {
  items: ResultSummary[];
  /** 命中筛选的条数（可能大于 items.length） */
  matched: number;
  /** 文件内有效记录总数 */
  total: number;
}

export interface StoreWriteResult {
  ok: boolean;
  record?: ResultRecord;
  error?: string;
  /** C07：超过 16KB 时返回 result_too_large 及上限/实际字节；不截断、不追加 */
  code?: string;
  max?: number;
  actual?: number;
}

export interface StoreClearResult {
  ok: boolean;
  error?: string;
  /** C08：清理回执所需的删除数与可重试错误码（不含路径/正文） */
  removed?: number;
  errorCode?: string;
}

function resultsPath(dir: string): string {
  return join(dir, RESULTS_FILE);
}

function bytesOf(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

function finiteTiming(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
}

const MODEL_SOURCE_KINDS = new Set<ModelSourceKind>(['profile', 'host', 'direct', 'local', 'none']);
const MODEL_SOURCE_FALLBACKS = new Set<ModelSourceFallbackReason>([
  'quota',
  'rate',
  'error',
  'auth',
  'global_fallback',
  'host_fallback',
  'direct_fallback',
  'local_fallback',
]);
const MODEL_SOURCE_TEXT_LIMIT = 128;

function narrowModelSourceText(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > MODEL_SOURCE_TEXT_LIMIT) return undefined;
  if (/[\u0000-\u001f\u007f]/.test(value)) return undefined;
  return value.trim();
}

function finiteModelSourceMs(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return Math.round(value);
}

/** D10：只保留固定字段并做枚举/长度/有限数字校验；不复制任何额外字段，防原文/key 泄漏。 */
export function normalizeModelSource(value: unknown): ResultModelSource | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const item = value as Record<string, unknown>;
  const requestedModel = narrowModelSourceText(item.requestedModel);
  const actualModel = narrowModelSourceText(item.actualModel);
  if (requestedModel === undefined || actualModel === undefined) return undefined;
  if (typeof item.source !== 'string' || !MODEL_SOURCE_KINDS.has(item.source as ModelSourceKind)) return undefined;
  const fallbackReason =
    item.fallbackReason === null
      ? null
      : typeof item.fallbackReason === 'string' &&
          MODEL_SOURCE_FALLBACKS.has(item.fallbackReason as ModelSourceFallbackReason)
        ? (item.fallbackReason as ModelSourceFallbackReason)
        : undefined;
  if (fallbackReason === undefined) return undefined;
  const durationMs = finiteModelSourceMs(item.durationMs);
  const generationMs = finiteModelSourceMs(item.generationMs);
  const fallbackMs = finiteModelSourceMs(item.fallbackMs);
  if (durationMs === undefined || generationMs === undefined || fallbackMs === undefined) return undefined;
  if (typeof item.strictSample !== 'boolean' || typeof item.verified !== 'boolean') return undefined;
  return {
    requestedModel,
    actualModel,
    source: item.source as ModelSourceKind,
    fallbackReason,
    durationMs,
    generationMs,
    fallbackMs,
    strictSample: item.strictSample,
    verified: item.verified,
  };
}

/** 只接受非负有限数；旧记录/坏字段不生成 timings，避免诊断页被 NaN 污染。 */
function normalizeTimings(value: unknown): ResultTimings | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const item = value as Record<string, unknown>;
  const timings: ResultTimings = {};
  const queueMs = finiteTiming(item.queueMs);
  const firstDeltaMs = finiteTiming(item.firstDeltaMs);
  const totalMs = finiteTiming(item.totalMs);
  const outChars = finiteTiming(item.outChars);
  if (queueMs !== undefined) timings.queueMs = queueMs;
  if (firstDeltaMs !== undefined) timings.firstDeltaMs = firstDeltaMs;
  if (totalMs !== undefined) timings.totalMs = totalMs;
  if (outChars !== undefined) timings.outChars = outChars;
  if (typeof item.provider === 'string' && item.provider.length > 0) timings.provider = item.provider;
  if (typeof item.model === 'string' && item.model.length > 0) timings.model = item.model;
  if (typeof item.version === 'string' && item.version.length > 0) timings.version = item.version;
  if (typeof item.buildVersion === 'string' && item.buildVersion.length > 0) timings.buildVersion = item.buildVersion;
  if (typeof item.stage === 'string' && item.stage.length > 0) timings.stage = item.stage;
  return Object.keys(timings).length > 0 ? timings : undefined;
}

/**
 * C07：正文 UTF-8 字节 ≤16384 原样返回；超限时不截断（返回原文并标记 tooLarge），
 * 由 appendResult 明确返回 result_too_large，不伪装成功。
 */
export function truncateResultText(text: string): {
  text: string;
  truncated: boolean;
  tooLarge: boolean;
  bytes: number;
} {
  const bytes = bytesOf(text);
  if (bytes <= RESULT_TEXT_LIMIT) return { text, truncated: false, tooLarge: false, bytes };
  return { text, truncated: false, tooLarge: true, bytes };
}

/** 只保留窄字段；任何 prompt/正文/响应体字段在读取和写入时都被丢弃 */
export function normalizePoolAttempts(value: unknown): PoolAttemptSummary[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: PoolAttemptSummary[] = [];
  for (const raw of value.slice(0, 8)) {
    if (raw === null || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const model = typeof item.model === 'string' ? item.model.trim().slice(0, 128) : '';
    const code = typeof item.code === 'string' ? item.code.trim().slice(0, 64) : '';
    if (model.length === 0 || code.length === 0) continue;
    const health = item.health === 'quota' || item.health === 'rate' || item.health === 'error' || item.health === 'ok'
      ? item.health
      : undefined;
    const scope = item.scope === 'active' || item.scope === 'global' ? item.scope : undefined;
    const latency = Number(item.latencyMs);
    const thinking = item.thinking === 'disabled' || item.thinking === 'low' || item.thinking === 'off' ? item.thinking : undefined;
    const timeout = Number(item.timeoutMs);
    out.push({
      model,
      code,
      ...(Number.isFinite(latency) && latency >= 0 ? { latencyMs: Math.round(latency) } : {}),
      ...(health ? { health } : {}),
      ...(item.skipped === true ? { skipped: true } : {}),
      ...(typeof item.providerId === 'string' && item.providerId.length > 0 ? { providerId: item.providerId.slice(0, 128) } : {}),
      ...(typeof item.providerName === 'string' && item.providerName.length > 0 ? { providerName: item.providerName.slice(0, 128) } : {}),
      ...(scope ? { scope } : {}),
      ...(thinking ? { thinking } : {}),
      ...(Number.isFinite(timeout) && timeout >= 0 ? { timeoutMs: Math.round(timeout) } : {}),
      ...(item.thinkingFallback === true ? { thinkingFallback: true } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

function narrowStoredString(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > STORED_STRING_LIMIT) return undefined;
  return value;
}

/** 恢复元数据只接受界面需要的窄字段；任何原文/prompt/响应体/凭据字段都不会被复制。 */
export function normalizeRestoreQuestions(value: unknown): RewriteQuestion[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: RewriteQuestion[] = [];
  for (const raw of value.slice(0, STORED_QUESTIONS_LIMIT)) {
    if (raw === null || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const id = narrowStoredString(item.id);
    const rawText = narrowStoredString(item.raw);
    const label = narrowStoredString(item.label);
    if (id === undefined || rawText === undefined || label === undefined) continue;
    if (!Array.isArray(item.raws) || item.raws.length === 0 || item.raws.length > STORED_OPTIONS_LIMIT) continue;
    const raws = item.raws.map((entry) => narrowStoredString(entry));
    if (raws.some((entry) => entry === undefined)) continue;
    const kind: RewriteQuestionKind | null =
      item.kind === 'choice' || item.kind === 'boolean' || item.kind === 'text' ? item.kind : null;
    const priority: RewriteQuestionPriority | null =
      item.priority === 'blocking' || item.priority === 'defaultable' ? item.priority : null;
    if (kind === null || priority === null || typeof item.allowOther !== 'boolean') continue;
    if (!Array.isArray(item.options) || item.options.length > STORED_OPTIONS_LIMIT) continue;
    const options: RewriteQuestionOption[] = [];
    let optionsValid = true;
    for (const optionRaw of item.options) {
      if (optionRaw === null || typeof optionRaw !== 'object') {
        optionsValid = false;
        break;
      }
      const option = optionRaw as Record<string, unknown>;
      const optionValue = narrowStoredString(option.value);
      const optionLabel = narrowStoredString(option.label);
      if (optionValue === undefined || optionLabel === undefined) {
        optionsValid = false;
        break;
      }
      options.push({ value: optionValue, label: optionLabel });
    }
    if (!optionsValid) continue;
    out.push({
      id,
      raw: rawText,
      raws: raws as string[],
      label,
      kind,
      options,
      priority,
      allowOther: item.allowOther,
      ...(typeof item.section === 'string' && item.section.length > 0 ? { section: item.section } : {}),
      ...(typeof item.default === 'string' && item.default.length > 0 ? { default: item.default } : {}),
      ...(typeof item.reason === 'string' && item.reason.length > 0 ? { reason: item.reason } : {}),
    });
  }
  return out;
}

export function normalizeRestoreAssumptions(value: unknown): RewriteAssumption[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: RewriteAssumption[] = [];
  for (const raw of value.slice(0, STORED_ASSUMPTIONS_LIMIT)) {
    if (raw === null || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const id = narrowStoredString(item.id);
    const label = narrowStoredString(item.label);
    const assumptionValue = narrowStoredString(item.value);
    if (id === undefined || label === undefined || assumptionValue === undefined) continue;
    out.push({ id, label, value: assumptionValue });
  }
  return out;
}

/**
 * 读取三态 fallback 元数据：
 * - 缺省：旧记录没有该字段；
 * - 显式 null：新记录声明无提示，也兼容旧格式 failure:null；
 * - 非空字符串：实时 failure.hint，或旧格式 failure:{hint}。
 */
export function normalizeRestoreFallback(value: unknown): { present: boolean; value?: string | null } {
  if (value === null || typeof value !== 'object') return { present: false };
  const item = value as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(item, 'fallbackHint')) {
    const raw = item.fallbackHint;
    if (typeof raw === 'string' && raw.trim().length > 0 && raw.length <= STORED_FALLBACK_HINT_LIMIT) {
      return { present: true, value: raw };
    }
    return { present: true, value: null };
  }
  if (Object.prototype.hasOwnProperty.call(item, 'failure')) {
    const raw = item.failure;
    if (raw === null) return { present: true, value: null };
    if (raw !== null && typeof raw === 'object') {
      const hint = (raw as Record<string, unknown>).hint;
      if (typeof hint === 'string' && hint.trim().length > 0 && hint.length <= STORED_FALLBACK_HINT_LIMIT) {
        return { present: true, value: hint };
      }
    }
    return { present: true, value: null };
  }
  return { present: false };
}

const CONTENT_ISSUE_CODES = new Set<ContentIssueCode>([
  'length_overflow',
  'trim_complete_failed',
  'required_sections_missing',
  'recommended_sections_missing',
]);
const CONTENT_ISSUE_ORDER: ContentIssueCode[] = [
  'length_overflow',
  'trim_complete_failed',
  'required_sections_missing',
  'recommended_sections_missing',
];

function normalizeStoredContentIssues(value: unknown): ContentIssue[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: ContentIssue[] = [];
  for (const raw of value.slice(0, 12)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    if (typeof item.code !== 'string' || !CONTENT_ISSUE_CODES.has(item.code as ContentIssueCode)) continue;
    if (item.severity !== 'error' && item.severity !== 'warning') continue;
    const issue: ContentIssue = {
      code: item.code as ContentIssueCode,
      severity: item.severity,
    };
    if (item.details && typeof item.details === 'object' && !Array.isArray(item.details)) {
      const rawDetails = item.details as Record<string, unknown>;
      const details: ContentIssueDetails = {};
      if (typeof rawDetails.kind === 'string' && /^[a-z0-9_]{1,48}$/.test(rawDetails.kind)) {
        details.kind = rawDetails.kind;
      }
      if (typeof rawDetails.cap === 'number' && Number.isFinite(rawDetails.cap)) details.cap = rawDetails.cap;
      if (typeof rawDetails.actual === 'number' && Number.isFinite(rawDetails.actual)) details.actual = rawDetails.actual;
      if (typeof rawDetails.coverage === 'number' && Number.isFinite(rawDetails.coverage)) {
        details.coverage = rawDetails.coverage;
      }
      if (Array.isArray(rawDetails.missing)) {
        const missing = rawDetails.missing
          .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
          .slice(0, 24)
          .map((entry) => narrowStoredString(entry))
          .filter((entry): entry is string => entry !== undefined);
        if (missing.length > 0) details.missing = missing;
      }
      if (Object.keys(details).length > 0) issue.details = details;
    }
    out.push(issue);
  }
  out.sort((a, b) => CONTENT_ISSUE_ORDER.indexOf(a.code) - CONTENT_ISSUE_ORDER.indexOf(b.code));
  return out.length > 0 ? out : undefined;
}

function normalizeStoredRetained(value: unknown): RetainedProof | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (!Array.isArray(raw.kept) || !Array.isArray(raw.lost)) return undefined;
  const clean = (list: unknown[]): string[] =>
    list
      .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
      .slice(0, 64)
      .map((entry) => narrowStoredString(entry))
      .filter((entry): entry is string => entry !== undefined);
  return { kept: clean(raw.kept), lost: clean(raw.lost) };
}

/** 标记哪些 ResultRecord 的 outcome 是读取旧记录时只读合成的，写回时不得落盘。 */
const SYNTHESIZED_LEGACY_OUTCOMES = new WeakSet<ResultRecord>();

function recordForDisk(record: ResultRecord): ResultRecord {
  if (!SYNTHESIZED_LEGACY_OUTCOMES.has(record)) return record;
  const { outcome: _outcome, ...legacy } = record;
  return legacy;
}

function normalizeRecord(value: unknown): ResultRecord | null {
  if (value === null || typeof value !== 'object') return null;
  const item = value as Record<string, unknown>;
  if (typeof item.id !== 'string' || item.id.trim().length === 0) return null;
  if (typeof item.text !== 'string') return null;
  if (item.stage !== 'constraint' && item.stage !== 'expand') return null;
  const chars = typeof item.chars === 'number' && Number.isFinite(item.chars) ? item.chars : item.text.length;
  const timings = normalizeTimings(item.timings);
  const poolAttempts = normalizePoolAttempts(item.poolAttempts);
  const questions = normalizeRestoreQuestions(item.questions);
  const assumptions = normalizeRestoreAssumptions(item.assumptions);
  const fallback = normalizeRestoreFallback(item);
  const contentIssues = normalizeStoredContentIssues(item.contentIssues);
  const retained = normalizeStoredRetained(item.retained);
  const delta = normalizeRefineDelta(item.delta, item.text);
  const modelSource = normalizeModelSource(item.modelSource);
  const record: ResultRecord = {
    id: item.id,
    at: typeof item.at === 'string' ? item.at : '',
    stage: item.stage,
    provider: typeof item.provider === 'string' ? item.provider : '',
    model: typeof item.model === 'string' ? item.model : '',
    durationMs: typeof item.durationMs === 'number' && Number.isFinite(item.durationMs) ? item.durationMs : 0,
    chars: Math.max(0, chars),
    text: item.text,
    applied: item.applied === true,
    ...(typeof item.projectId === 'string' && item.projectId.trim().length > 0
      ? { projectId: item.projectId.trim().slice(0, 64) }
      : {}),
    ...(typeof item.sessionId === 'string' && item.sessionId.trim().length > 0
      ? { sessionId: item.sessionId.trim().slice(0, 128) }
      : {}),
    ...(typeof item.requestId === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(item.requestId)
      ? { requestId: item.requestId }
      : {}),
    ...(typeof item.draftVersionId === 'string' &&
    (/^dv-[1-9]\d*-[A-Za-z0-9_-]{1,32}$/.test(item.draftVersionId) || /^hash:[0-9a-f]{16}$/.test(item.draftVersionId))
      ? { draftVersionId: item.draftVersionId }
      : {}),
    ...(typeof item.baseDraftHash === 'string' && /^[0-9a-f]{16}$/.test(item.baseDraftHash)
      ? { baseDraftHash: item.baseDraftHash }
      : {}),
    ...(poolAttempts ? { poolAttempts } : {}),
    ...(typeof item.startedAt === 'string' && item.startedAt.length > 0 ? { startedAt: item.startedAt } : {}),
    ...(typeof item.intent === 'string' && item.intent.length > 0 ? { intent: item.intent } : {}),
    ...(item.truncated === true ? { truncated: true } : {}),
    ...(timings ? { timings } : {}),
    ...(questions !== undefined ? { questions } : {}),
    ...(assumptions !== undefined ? { assumptions } : {}),
    ...(fallback.present ? { fallbackHint: fallback.value ?? null } : {}),
    ...(contentIssues ? { contentIssues } : {}),
    ...(retained ? { retained } : {}),
    ...(delta ? { delta } : {}),
    ...(modelSource ? { modelSource } : {}),
  };
  if (isRewriteOutcome(item.outcome)) {
    record.outcome = item.outcome;
  } else {
    const hasText = record.text.trim().length > 0;
    record.outcome = legacyOutcome({
      text: record.text,
      provider: record.provider,
      model: record.model,
      retention: hasText ? 'saved' : 'not_attempted',
      ...(hasText ? { resultId: record.id } : { retentionReason: 'no_text' }),
    });
    SYNTHESIZED_LEGACY_OUTCOMES.add(record);
  }
  return record;
}

/** 读取全部有效记录（旧到新）。坏行直接跳过；超过上限时只保留最新 50 条。 */
export function readResultRecords(dir: string): ResultRecord[] {
  let raw = '';
  try {
    raw = readFileSync(resultsPath(dir), 'utf8');
  } catch {
    return [];
  }
  const records: ResultRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.trim().length === 0) continue;
    try {
      const parsed = normalizeRecord(JSON.parse(line));
      if (parsed) records.push(parsed);
    } catch {
      // 半行 / 坏行不阻塞后面的记录
    }
  }
  return records.length > RESULTS_LIMIT ? records.slice(-RESULTS_LIMIT) : records;
}

function toSummary(record: ResultRecord): ResultSummary {
  return {
    id: record.id,
    at: record.at,
    stage: record.stage,
    provider: record.provider,
    model: record.model,
    durationMs: record.durationMs,
    chars: record.chars,
    applied: record.applied,
    intent: record.intent ?? '',
    truncated: record.truncated === true,
    ...(record.projectId ? { projectId: record.projectId } : {}),
    ...(record.sessionId ? { sessionId: record.sessionId } : {}),
    ...(record.requestId ? { requestId: record.requestId } : {}),
    ...(record.draftVersionId ? { draftVersionId: record.draftVersionId } : {}),
    ...(record.baseDraftHash ? { baseDraftHash: record.baseDraftHash } : {}),
    ...(record.poolAttempts ? { poolAttempts: record.poolAttempts } : {}),
    preview: record.text.replace(/\s+/g, ' ').trim().slice(0, 160),
    ...(record.outcome ? { outcome: record.outcome } : {}),
    ...(record.contentIssues ? { contentIssues: record.contentIssues } : {}),
    ...(record.delta ? { delta: record.delta } : {}),
    ...(record.modelSource ? { modelSource: record.modelSource } : {}),
  };
}

/**
 * 列表查询：先按条件过滤，再按“开始时间”降序，最后截断 limit。
 *
 * 新记录带 startedAt；旧记录没有该字段时回退 at，不批量改写历史文件。
 * 必须先排序再截断，否则 limit 会按文件顺序截到错误的一批。
 * 搜索在正文上做（列表本身不带正文），因此必须在这里完成，前端过滤做不到。
 * 任何非法参数都按“不过滤”处理，不让查询参数把记录页打成 500。
 */
function startTime(record: ResultRecord): number {
  const parsed = Date.parse(record.startedAt && record.startedAt.length > 0 ? record.startedAt : record.at);
  return Number.isFinite(parsed) ? parsed : 0;
}

function compareByStartDesc(a: ResultRecord, b: ResultRecord): number {
  const delta = startTime(b) - startTime(a);
  if (delta !== 0) return delta;
  // 同一毫秒内的记录按完成时间再排，保持稳定且不把新记录压到旧记录下面。
  const atDelta = Date.parse(b.at) - Date.parse(a.at);
  return Number.isFinite(atDelta) ? atDelta : 0;
}

export function queryResultSummaries(dir: string, query: ResultQuery = {}): ResultQueryPage {
  const records = readResultRecords(dir);
  const limit = Math.max(1, Math.min(RESULTS_LIMIT, Number.isFinite(query.limit as number) ? Math.floor(query.limit as number) : RESULT_LIST_LIMIT));
  const q = (query.q ?? '').trim().toLowerCase();
  const sinceMs = query.since ? Date.parse(query.since) : Number.NaN;
  const hasSince = Number.isFinite(sinceMs);
  const filtered = records.filter((record) => {
    if (query.stage && record.stage !== query.stage) return false;
    if (typeof query.applied === 'boolean' && record.applied !== query.applied) return false;
    if (query.projectId && record.projectId !== query.projectId) return false;
    if (query.sessionId && record.sessionId !== query.sessionId) return false;
    if (hasSince) {
      const at = Date.parse(record.at);
      if (!Number.isFinite(at) || at < sinceMs) return false;
    }
    if (q.length > 0 && !record.text.toLowerCase().includes(q)) return false;
    return true;
  });
  return {
    items: filtered.sort(compareByStartDesc).slice(0, limit).map(toSummary),
    matched: filtered.length,
    total: query.projectId || query.sessionId ? filtered.length : records.length,
  };
}

export function listResultSummaries(dir: string, limit = RESULT_LIST_LIMIT): ResultSummary[] {
  return queryResultSummaries(dir, { limit }).items;
}

export function getResultRecord(dir: string, id: string): ResultRecord | null {
  const records = readResultRecords(dir);
  for (let index = records.length - 1; index >= 0; index -= 1) {
    if (records[index].id === id) return records[index];
  }
  return null;
}

/** 追加一条结果；超过 16KB 明确拒绝且不截断；其他磁盘错误返回 ok:false。 */
export function appendResult(dir: string, input: AppendResultInput): StoreWriteResult {
  const actualBytes = bytesOf(input.text);
  if (actualBytes > RESULT_TEXT_LIMIT) {
    return {
      ok: false,
      error: 'result_too_large',
      code: 'result_too_large',
      max: RESULT_TEXT_LIMIT,
      actual: actualBytes,
    };
  }
  try {
    mkdirSync(dir, { recursive: true });
    const existing = readResultRecords(dir);
    const duplicate = existing.find((record) => record.id === input.id);
    if (duplicate) return { ok: true, record: duplicate };
    const clipped = truncateResultText(input.text);
    const timings = normalizeTimings(input.timings);
    const poolAttempts = normalizePoolAttempts(input.poolAttempts);
    const questions = normalizeRestoreQuestions(input.questions);
    const assumptions = normalizeRestoreAssumptions(input.assumptions);
    const fallback = normalizeRestoreFallback(input);
    const contentIssues = Array.isArray(input.contentIssues)
      ? normalizeStoredContentIssues(input.contentIssues)
      : undefined;
    const retained = normalizeStoredRetained(input.retained);
    const delta = normalizeRefineDelta(input.delta, clipped.text);
    const modelSource = normalizeModelSource(input.modelSource);
    const record: ResultRecord = {
      id: input.id,
      at: input.at ?? new Date().toISOString(),
      stage: input.stage,
      provider: input.provider ?? '',
      model: input.model ?? '',
      durationMs: Math.max(0, input.durationMs ?? 0),
      chars: input.text.length,
      text: clipped.text,
      applied: input.applied === true,
      ...(input.projectId && input.projectId.trim().length > 0
        ? { projectId: input.projectId.trim().slice(0, 64) }
        : {}),
      ...(input.sessionId && input.sessionId.trim().length > 0
        ? { sessionId: input.sessionId.trim().slice(0, 128) }
        : {}),
      ...(input.requestId && /^[A-Za-z0-9_.:-]{1,128}$/.test(input.requestId)
        ? { requestId: input.requestId }
        : {}),
      ...(input.draftVersionId &&
      (/^dv-[1-9]\d*-[A-Za-z0-9_-]{1,32}$/.test(input.draftVersionId) || /^hash:[0-9a-f]{16}$/.test(input.draftVersionId))
        ? { draftVersionId: input.draftVersionId }
        : {}),
      ...(input.baseDraftHash && /^[0-9a-f]{16}$/.test(input.baseDraftHash) ? { baseDraftHash: input.baseDraftHash } : {}),
      ...(poolAttempts ? { poolAttempts } : {}),
      ...(typeof input.startedAt === 'string' && input.startedAt.length > 0 ? { startedAt: input.startedAt } : {}),
      ...(input.intent && input.intent.length > 0 ? { intent: input.intent } : {}),
      ...(questions !== undefined ? { questions } : {}),
      ...(assumptions !== undefined ? { assumptions } : {}),
      ...(fallback.present ? { fallbackHint: fallback.value ?? null } : {}),
      ...(clipped.truncated ? { truncated: true } : {}),
      ...(timings ? { timings } : {}),
      ...(input.outcome !== undefined ? { outcome: input.outcome } : {}),
      ...(contentIssues ? { contentIssues } : {}),
      ...(retained ? { retained } : {}),
      ...(delta ? { delta } : {}),
      ...(modelSource ? { modelSource } : {}),
    };
    appendFileSync(resultsPath(dir), `${JSON.stringify(record)}\n`, 'utf8');
    if (existing.length + 1 > RESULTS_LIMIT) {
      const kept = [...existing.map(recordForDisk), record].slice(-RESULTS_LIMIT);
      writeFileSync(resultsPath(dir), kept.map((item) => JSON.stringify(item)).join('\n') + '\n', 'utf8');
    }
    return { ok: true, record };
  } catch (error) {
    return { ok: false, error: (error as Error)?.message ?? 'results_write_failed' };
  }
}

/** 标记“这一条结果是否写入过聊天框”。只改 applied，不碰正文。 */
export function markResultApplied(dir: string, id: string, applied = true): StoreWriteResult {
  try {
    const records = readResultRecords(dir);
    const index = records.findIndex((record) => record.id === id);
    if (index < 0) return { ok: false, error: 'not_found' };
    if (records[index].applied === applied) return { ok: true, record: records[index] };
    const next = records.map((record, itemIndex) => {
      const base = recordForDisk(record);
      return itemIndex === index ? { ...base, applied } : base;
    });
    writeFileSync(resultsPath(dir), next.map((item) => JSON.stringify(item)).join('\n') + '\n', 'utf8');
    const saved = records[index].outcome ? { ...next[index], outcome: records[index].outcome } : next[index];
    return { ok: true, record: saved };
  } catch (error) {
    return { ok: false, error: (error as Error)?.message ?? 'results_write_failed' };
  }
}

/** 只删 results.jsonl；stats.json / providers.json 保持不动。 */
export function clearResults(dir: string): StoreClearResult {
  try {
    unlinkSync(resultsPath(dir));
    return { ok: true, removed: 1 };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { ok: true, removed: 0 };
    return {
      ok: false,
      error: (error as Error)?.message ?? 'results_clear_failed',
      errorCode: typeof code === 'string' && code.length > 0 ? code : 'EIO',
    };
  }
}
