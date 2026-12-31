/**
 * 预览路由：把「这次到底会注入什么」暴露成只读 HTTP 接口。
 *
 * 为什么放进主包：0.4 的 UI 挂在另一个本地包（@local/dsh-prompt-preview）里，
 * 装主包的人得不到界面。0.5 起 host 半随主包发布，client 半只消费这两个只读端点。
 *
 * 契约（冻结，client 与 host 都以此为准）：
 *   GET  /prompt-enhancer/state
 *        → { ok, version, mode, coverage, style, tier, stats, skips }
 *   POST /prompt-enhancer/preview
 *        body { text, tier?, view?: 'notice' | 'full' }
 *        → { ok, version, mode, requestedTier, appliedTier, intent,
 *            decision: { inject, reason, tier, intent },
 *            noticeText, enhancedText, diff, review, placeholders, guard, durationMs }
 *
 * 设计约束：
 * - 预览只读：不写审计、不改会话、不计入 metrics；
 * - 唯一落盘的是反馈（`feedback.jsonl`，只含枚举与 intent/tier，不含原文）；
 *   预览历史留在进程内存，重启即清空，避免把用户原文留在磁盘上；
 * - 默认 view=notice：返回真实会被注入的那段文本，而不是「换模式会怎样」；
 * - 云端固定关闭：预览要快且免费，深度增强留给显式操作（0.6 之后）。
 */
import { diffLines, foldDiff } from '../core/diff.js';
import {
  buildAdReview,
  collectAdReviewInput,
  parseAdReviewTemplate,
  withCandidateNumericGuard,
  type AdReview,
  type AdReviewTemplate,
} from '../core/ad-review.js';
import {
  buildListingFactCheck,
  parseListingFactTemplate,
  withListingFactCandidateCheck,
  type ListingFactCheck,
  type ListingFactCheckTemplate,
} from '../core/listing-fact-check.js';
import {
  buildBuyerReplyBoundary,
  collectBuyerReplyInput,
  parseBuyerReplyTemplate,
  withBuyerReplyCandidateCheck,
  type BuyerReplyBoundary,
  type BuyerReplyBoundaryTemplate,
} from '../core/buyer-reply-boundary.js';
import { buildFingerprint } from '../core/build-info.js';
import { selectTier, type ClassifyResult, type TaskDecision } from '../core/classify.js';
import {
  buildConstraintPack,
  cloneConstraintLedger,
  processConstraintLedger,
  type ConstraintLedgerProcessSuccess,
} from '../core/constraints.js';
import { createEnhancerEngine } from '../core/engine.js';
import { buildKeyRequirements } from '../core/key-requirements.js';
import { buildTaskBook } from '../core/task-book.js';
import { buildMeaningfulDiff } from '../core/meaningful-diff.js';
import { planConstraintNoticeDetailed } from '../core/notice.js';
import { preprocess } from '../core/preprocess.js';
import {
  guardConstraintPack,
  guardRewriteMessages,
  validateConstraintsBody,
  validatePreviewBody,
  validateRewriteBody,
  InputGuardError,
  type InputGuardIssue,
} from '../core/input-guard.js';
import { checkDeliveryConstraints } from '../core/guard.js';
import { runPipeline } from '../core/pipeline.js';
import {
  effectiveReturnReserveMs,
  realSchedule,
  remainingModelMs,
  systemClock,
  type Clock,
  type Schedule,
} from '../core/timeouts.js';
import {
  buildCompressMessages,
  buildRefinePlan,
  buildRewriteMessages,
  dedupeDeliveryFormLines,
  finalizeRefinePlan,
  localRewrite,
  measureSpecLength,
  missingSectionTitleAnchors,
  parseCharCap,
  restoreWholeWordTitles,
  sectionTitleAnchors,
  trimSpecToCap,
  contentHash,
  type RefinePlan,
  type RewriteOutcome,
  type TaskScene,
} from '../core/rewrite.js';
import {
  mapChange,
  mapOutcomeRetention,
  mapSource,
  safeOutcomeCode,
  safeOutcomeReasonCodes,
  type OutcomeContentVerdict,
  type OutcomeGenerationTerminal,
  type OutcomeRetentionStatus,
  type RewriteOutcome as OutcomeReport,
} from '../core/outcome.js';
import { schemaForScene } from '../core/spec-schema.js';
import { specHeadingTitles } from '../core/outline.js';
import { hardenExpandOutput, sortContentIssues } from './expand-hardening.js';
import {
  anchorCoverage,
  anchorCoverageFor,
  extractConstraintAnchors,
  judgeRefine,
  parseSpecOutline,
  prioritizeCriticalAnchors,
  anchorSectionHints,
} from '../eval/refine.js';
import {
  buildFailureReport,
  classifyFailure,
  explainFailure,
  failureCode,
  retryDisposition,
  type FailureChannel,
  type FailureAttempt,
  type FailurePrimary,
  type FailureReport,
} from '../core/failure-text.js';
import { normalizeRewriteQuestions, primaryQuestions } from '../core/questions.js';
import {
  HEALTH_FILE,
  findModelHealth,
  healthKey,
  isModelCooling,
  loadModelHealth,
  markModelHealth,
  resetModelHealth,
  resetModelHealthFile,
  updateModelHealth,
  type ModelHealthStatus,
} from '../core/model-health.js';
import {
  RETENTION_LAYERS,
  SessionTraceRegistry,
  buildRetentionInfo,
  projectIdForCwd,
  sanitizeDiagnosticText,
} from '../core/retention.js';
import { sanitizeFeedbackReasons, sanitizeFeedbackShare } from '../core/scenario-preferences.js';
import {
  buildCleanupPreview,
  CLEANUP_SCOPE,
  deleteFileLayer,
  readCleanupEpoch,
  runCleanup,
  type CleanupFault,
  type CleanupReceipt,
} from '../core/cleanup.js';
import { baselineFor, baselineMatch, exactBaselineFor, latencyStats, latencyTargetP50 } from '../core/model-baseline.js';
import {
  appendResult,
  clearResults,
  getResultRecord,
  queryResultSummaries,
  markResultApplied,
  readResultRecords,
  RESULT_TEXT_LIMIT,
  type ResultModelSource,
  type ResultStage,
} from './results-store.js';
import {
  activeProfile,
  DEFAULT_BACKUP_TIMEOUT_MS,
  MAX_BACKUP_TIMEOUT_MS,
  MIN_BACKUP_TIMEOUT_MS,
  emptyStore,
  defaultGlobalFallback,
  modelCandidates,
  removeProfile,
  sanitizeStore,
  setActive,
  setGlobalFallback,
  toPublic,
  upsertProfile,
  validateDraft,
  type ProviderProfile,
  type ProviderStore,
} from '../core/providers.js';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type {
  ConstraintConflict,
  ConstraintLedger,
  ContentIssue,
  DiffLine,
  RefineDelta,
  ResolvedConfig,
  RetainedProof,
  Tier,
} from '../types.js';
import {
  computeAccessPolicy,
  copyAccessPolicy,
  hasUnrestrictedOwnKey,
  isDirectAuthorized,
  isHostAuthorized,
  isProfileAuthorized,
  type EffectiveAccessPolicy,
  type EffectiveChannelPolicy,
} from '../core/access-policy.js';
import { matchGlob, normalizePath } from '../core/text.js';

export const PREVIEW_ROUTE_PREFIX = '/prompt-enhancer';

const BODY_LIMIT = 64 * 1024;
const MODELS_PURPOSE = '读取模型列表用于配置选择（会向该地址发起 GET /models 请求）';
const TEST_PURPOSE = '测试连接与模型可用性（会向该地址发起模型列表与最小对话请求）';
const AUTO_PURPOSE = '自动识别服务商（会依次请求候选服务商并保存结果，需显式确认）';
const VALID_TIERS: readonly Tier[] = ['light', 'standard', 'deep'];
const CLIENT_CANCELLED_CODE = 'CLIENT_CANCELLED';
const REWRITE_TIMEOUT_CODE = 'REWRITE_TIMEOUT';

/** 客户端断开与普通失败/超时分开，避免取消被兜底成本地模板。 */
class CancelledError extends Error {
  readonly code = CLIENT_CANCELLED_CODE;

  constructor() {
    super('client_cancelled');
    this.name = 'CancelledError';
  }
}

/** 90s 超时用独立 reason；否则取消和超时都会是 aborted=true，文案会串。 */
class RewriteTimeoutError extends Error {
  readonly code = REWRITE_TIMEOUT_CODE;

  constructor(timeoutMs: number) {
    super(`调用超时（${Math.round(timeoutMs / 1000)} 秒未返回）`);
    this.name = 'RewriteTimeoutError';
  }
}

/**
 * 重试预算用尽：整条请求已花满 180s，不能再等下一次退避。
 * 消息里带 TIMEOUT，失败归因会落 timeout，而不是最后一次的 HTTP_429。
 */
class RetryBudgetError extends Error {
  readonly code = REWRITE_TIMEOUT_CODE;

  constructor(budgetMs: number, attempt: number) {
    super(`TIMEOUT：总预算 ${Math.round(budgetMs / 1000)} 秒已用尽（第 ${attempt} 次尝试前）`);
    this.name = 'RetryBudgetError';
  }
}

/** C01：在途改写完成前策略已变时抛此错；不落盘、不更新 lastRewrite。 */
class AccessDeniedError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super('access_denied');
    this.name = 'AccessDeniedError';
    this.reason = reason;
  }
}

/** 流式已经出字后断开：runRewriteChannels 用已累计的可见文本做 partial 收尾。 */

interface RouteResponseLike {
  writeHead: (status: number, headers: Record<string, string | number>) => void;
  end: (body?: string) => void;
  /** 流式端点用：原生 ServerResponse 提供；其它实现缺失时端点直接判不可用 */
  write?: (chunk: string) => unknown;
  flushHeaders?: () => void;
  headerSent?: boolean;
  writableEnded?: boolean;
  on?: (event: 'close', listener: () => void) => void;
  off?: (event: 'close', listener: () => void) => void;
}

interface RouteRequestLike {
  method?: string;
  url?: string;
  [Symbol.asyncIterator]?: () => AsyncIterator<Uint8Array>;
}

interface WebServerLike {
  register?: (route: {
    kind: 'exact' | 'prefix';
    path: string;
    handler: (req: RouteRequestLike, res: RouteResponseLike) => unknown;
  }) => () => void;
}

interface PreviewBody {
  text?: unknown;
  tier?: unknown;
  view?: unknown;
  stage?: unknown;
  sourceText?: unknown;
  constraintText?: unknown;
  baseText?: unknown;
  verdict?: unknown;
  id?: unknown;
  intent?: unknown;
  noop?: unknown;
  /** C06：客户端内存会话标识与改写幂等键 */
  sessionId?: unknown;
  requestId?: unknown;
  /** D05：客户端草稿版本与绑定基准（只存 id/hash，不存正文） */
  draftVersionId?: unknown;
  baseDraftHash?: unknown;
  /** C03：待发送上下文（序列化后 <= CONTEXT_MAX_CHARS，超限拒绝） */
  context?: unknown;
  /** D04：多轮约束台账协议（仅在携带这些字段时启用；旧请求保持原样） */
  constraintLedgerVersion?: unknown;
  constraintLedger?: unknown;
  constraintIncrement?: unknown;
  replaceMode?: unknown;
  replaces?: unknown;
  turnId?: unknown;
  conflictResolutions?: unknown;
  applied?: unknown;
  name?: unknown;
  baseURL?: unknown;
  apiKey?: unknown;
  model?: unknown;
  modelPool?: unknown;
  fallbackModel?: unknown;
  profileId?: unknown;
  /** E5a/E5b/E5c：可选试点模板（三选一互斥） */
  template?: unknown;
}

const INVALID_TEMPLATE_BODY = {
  ok: false,
  code: 'invalid_template',
  error: 'invalid_template',
  field: 'template',
} as const;

type TemplateSelection = AdReviewTemplate | ListingFactCheckTemplate | BuyerReplyBoundaryTemplate;

/** A-92：三值解析放在 preview-route；各模板走各自解析，其他非空值一律非法。 */
function parseRequestedTemplate(value: unknown): { ok: true; template?: TemplateSelection } | { ok: false } {
  if (value === undefined || value === null) return { ok: true };
  if (value === 'ad_review') return parseAdReviewTemplate(value);
  if (value === 'listing_fact_check') return parseListingFactTemplate(value);
  if (value === 'buyer_reply_boundary') return parseBuyerReplyTemplate(value);
  return parseListingFactTemplate(value);
}

function templateFieldOfBody(value: unknown): { ok: true; template?: TemplateSelection } | { ok: false } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: true };
  return parseRequestedTemplate((value as { template?: unknown }).template);
}

function jsonInvalidTemplate(res: RouteResponseLike): void {
  json(res, 400, INVALID_TEMPLATE_BODY);
}

function json(res: RouteResponseLike, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

/** C03：拒绝响应只含字段/上限/实际长度或敏感 kind，绝不回显原文。 */
function guardIssueBody(issue: InputGuardIssue): Record<string, unknown> {
  return {
    ok: false,
    error: issue.error,
    code: issue.code,
    reason: issue.reason,
    field: issue.field,
    ...(issue.max !== undefined ? { max: issue.max } : {}),
    ...(issue.actual !== undefined ? { actual: issue.actual } : {}),
    ...(issue.kind !== undefined ? { kind: issue.kind } : {}),
  };
}

function guardIssueEvent(issue: InputGuardIssue): RewriteStreamEvent {
  return {
    type: 'error',
    code: issue.code,
    reason: issue.reason,
    field: issue.field,
    message: issue.error,
    failure: null,
    outcome: deniedRouteOutcome(issue.reason ?? issue.code),
    ...(issue.max !== undefined ? { max: issue.max } : {}),
    ...(issue.actual !== undefined ? { actual: issue.actual } : {}),
    ...(issue.kind !== undefined ? { kind: issue.kind } : {}),
  };
}

/** D01：统一 outcome 构造器；只写枚举/短码，绝不回显正文/密钥/响应体。 */
function routeOutcomeReport(input: {
  terminal: OutcomeGenerationTerminal;
  content: OutcomeContentVerdict;
  contentBasis?: string;
  contentBlocked?: boolean;
  contentManualReview?: boolean;
  contentReasonCodes?: unknown;
  change: 'changed' | 'unchanged' | 'not_applicable' | 'format_only' | 'unverified';
  changeReasonCodes?: unknown;
  retentionStatus: OutcomeRetentionStatus;
  retentionReason?: string;
  resultId?: string;
  provider?: string;
  model?: string;
  modelFallback?: unknown;
  fallbackReason?: unknown;
  source?: unknown;
  reasonCode: string;
}): OutcomeReport {
  const reasonCode = safeOutcomeCode(input.reasonCode, 'unknown');
  const contentReasonCodes = safeOutcomeReasonCodes(input.contentReasonCodes);
  const changeReasonCodes = safeOutcomeReasonCodes(input.changeReasonCodes);
  return {
    schemaVersion: 1,
    verified: true,
    generation: {
      terminal: input.terminal,
      ...(input.terminal !== 'completed' ? { reasonCode } : {}),
    },
    content: {
      verdict: input.content,
      basis: input.contentBasis ?? 'status',
      ...(input.contentBlocked !== undefined ? { blocked: input.contentBlocked } : {}),
      ...(input.contentManualReview !== undefined ? { manualReview: input.contentManualReview } : {}),
      ...(contentReasonCodes ? { reasonCodes: contentReasonCodes } : {}),
    },
    change: {
      verdict: input.change,
      ...(changeReasonCodes ? { reasonCodes: changeReasonCodes } : {}),
    },
    retention: {
      status: input.retentionStatus,
      ...(input.retentionStatus !== 'saved'
        ? { reason: safeOutcomeCode(input.retentionReason ?? reasonCode, reasonCode) }
        : {}),
      ...(input.resultId ? { resultId: input.resultId } : {}),
    },
    source: mapSource({
      provider: input.provider,
      model: input.model,
      source: input.source,
      modelFallback: input.modelFallback,
      fallbackReason: input.fallbackReason,
    }),
    reason: { code: reasonCode },
  };
}

function deniedRouteOutcome(reason: string, retentionReason?: string): OutcomeReport {
  const code = safeOutcomeCode(reason, 'denied');
  return routeOutcomeReport({
    terminal: 'denied',
    content: 'not_applicable',
    contentBasis: 'status',
    change: 'not_applicable',
    retentionStatus: 'not_attempted',
    retentionReason: retentionReason ?? code,
    reasonCode: code,
  });
}

function failedRouteOutcome(reason: string, retentionReason?: string): OutcomeReport {
  const code = safeOutcomeCode(reason, 'rewrite_failed');
  return routeOutcomeReport({
    terminal: 'failed',
    content: 'unverified',
    contentBasis: 'status',
    change: 'not_applicable',
    retentionStatus: 'not_attempted',
    retentionReason: retentionReason ?? code,
    reasonCode: code,
  });
}

function staleRouteOutcome(): OutcomeReport {
  return routeOutcomeReport({
    terminal: 'stale',
    content: 'not_applicable',
    contentBasis: 'status',
    change: 'not_applicable',
    retentionStatus: 'not_attempted',
    retentionReason: 'stale',
    reasonCode: 'stale',
  });
}

/**
 * 流式端点（0.32）：一行一个事件，客户端按 NDJSON 解析。
 *
 * 契约：
 *   open → phase(thinking) → delta* → done{payload}
 *   传输层异常走 error{failure}；payload 与 /rewrite 的响应同源（同一 finalize）。
 *   首行必须立刻 flush：客户端把「500ms 内收到 open」当作可流式的能力探测。
 */
type RewriteStreamPhase = 'thinking' | 'writing' | 'retry_wait';

interface RetryPhaseMeta {
  /** 还有多少秒开始下一次尝试（客户端本地倒数，不再逐秒收事件） */
  retryIn: number;
  /** 第几次尝试失败后安排的等待，从 1 开始 */
  attempt: number;
  max: number;
}

interface RewriteStreamEvent {
  type: 'open' | 'phase' | 'delta' | 'done' | 'error';
  phase?: RewriteStreamPhase;
  retryIn?: number;
  attempt?: number;
  max?: number;
  text?: string;
  payload?: Record<string, unknown>;
  failure?: FailureReport | null;
  message?: string;
  /** C01：拒绝类 error 事件的稳定原因（仅类别，不含原文） */
  code?: string;
  reason?: string;
  /** C03：输入边界拒绝只带字段/上限/实际长度或敏感 kind，不含原文 */
  field?: string;
  actual?: number;
  kind?: string;
  /** D01：拒绝/失败早退事件的统一 outcome */
  outcome?: OutcomeReport;
}

/** 一次 rewrite 的增量出口；非流式路径传入空实现，通道仍走 stream:false。 */
interface RewriteSink {
  streaming: boolean;
  phase: (phase: RewriteStreamPhase, meta?: RetryPhaseMeta) => void;
  delta: (text: string) => void;
}

const SILENT_SINK: RewriteSink = { streaming: false, phase: () => undefined, delta: () => undefined };

function writeEvent(res: RouteResponseLike, event: RewriteStreamEvent): boolean {
  if (typeof res.write !== 'function' || res.writableEnded) return false;
  try {
    res.write(`${JSON.stringify(event)}\n`);
    return true;
  } catch {
    return false;
  }
}

function openStream(res: RouteResponseLike, started: number): boolean {
  // 先把头写出去再 flush；gzip 之类的中间件若缓冲，客户端的心跳探测会失败并整版回退。
  res.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.flushHeaders?.();
  return writeEvent(res, { type: 'open' }) && writeEvent(res, { type: 'phase', phase: 'thinking' });
}

function isCancelledError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      (error as { code?: unknown }).code === CLIENT_CANCELLED_CODE,
  );
}

function isClientCancelled(signal: AbortSignal | undefined): boolean {
  return Boolean(
    signal?.aborted &&
      signal.reason &&
      typeof signal.reason === 'object' &&
      (signal.reason as { code?: unknown }).code === CLIENT_CANCELLED_CODE,
  );
}

/** D09：路由内取消检查；外层 clientAbort.signal 只要 aborted 即取消（超时由内层 requestSignal 负责）。 */
function throwIfRouteCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted || isClientCancelled(signal)) throw new CancelledError();
}

/**
 * D09：等待共享在途 promise 时允许仅取消当前 waiter。
 * abort 只 reject 本次等待（CancelledError），不会 abort/reject 原调用方共享的 promise。
 */
function waitForPromiseWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  deadline?: number,
  reserveMs = 0,
  clock: Clock = systemClock,
  schedule: Schedule = realSchedule,
): Promise<T> {
  // D09：取消优先检查；D07：本 waiter 带独立 deadline，超时只结束这次等待。
  if (signal?.aborted) return Promise.reject(new CancelledError());
  const remaining = deadline === undefined ? Number.POSITIVE_INFINITY : remainingModelMs(deadline, reserveMs, clock.now());
  if (remaining <= 0) return Promise.reject(new RetryBudgetError(retryBudgetMs(), 1));
  if (!signal && deadline === undefined) return promise;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: { cancel(): void } | undefined;
    let onAbort: (() => void) | undefined;
    const cleanup = (): void => {
      timer?.cancel();
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    };
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };
    const onTimeout = (): void => finish(() => reject(new RetryBudgetError(retryBudgetMs(), 1)));
    if (signal) {
      onAbort = () => {
        finish(() => reject(new CancelledError()));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
    if (Number.isFinite(remaining)) {
      timer = schedule(onTimeout, remaining);
      if (settled) timer.cancel();
    }
    promise.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    );
  });
}

/** 把 timeout / client abort 的 reason 传出来；不要只凭 AbortError 猜文案。 */
function throwAbortReason(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  const reason = signal.reason as { code?: unknown; message?: unknown } | undefined;
  if (reason?.code === CLIENT_CANCELLED_CODE) throw new CancelledError();
  if (reason?.code === REWRITE_TIMEOUT_CODE) {
    if (reason instanceof Error) throw reason;
    throw new RewriteTimeoutError(REWRITE_TIMEOUT_MS);
  }
  if (typeof reason?.message === 'string' && reason.message.length > 0) throw reason;
  const error = new Error('aborted');
  error.name = 'AbortError';
  throw error;
}

/**
 * 每个请求一个 clientAbort；各通道再叠加自己的 90s timeout。
 * Node 22 起支持 AbortSignal.any；engines 已锁到 22.19，无需手写转发。
 */
function requestSignal(timeoutSignal: AbortSignal, clientSignal?: AbortSignal): AbortSignal {
  return clientSignal ? AbortSignal.any([timeoutSignal, clientSignal]) : timeoutSignal;
}

function timeoutController(
  timeoutMs: number,
  schedule: Schedule = realSchedule,
): { signal: AbortSignal; cancel: () => void } {
  const controller = new AbortController();
  const timer = schedule(() => controller.abort(new RewriteTimeoutError(timeoutMs)), Math.max(0, timeoutMs));
  return {
    signal: controller.signal,
    cancel: () => timer.cancel(),
  };
}

async function readJsonBody(req: RouteRequestLike): Promise<PreviewBody> {
  if (typeof req[Symbol.asyncIterator] !== 'function') return {};
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > BODY_LIMIT) {
      // D1：超限只返回字段/上限/实际长度，不携带任何请求内容
      throw new InputGuardError({
        ok: false,
        code: 'field_too_long',
        error: 'too_long',
        reason: 'field_too_long',
        field: 'body',
        max: BODY_LIMIT,
        actual: size,
      });
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (raw.trim().length === 0) return {};
  try {
    return JSON.parse(raw) as PreviewBody;
  } catch {
    // D1：不把 SyntaxError.message（可能带输入开头片段）或原始请求体带出去
    throw new InputGuardError({
      ok: false,
      code: 'invalid_field',
      error: 'invalid_field',
      reason: 'invalid_field',
      field: 'body',
    });
  }
}

/** C07：mountPreviewRoute 注入的目录优先，其次测试 env，最后生产默认；不再固定写死。 */
let mountedStateDir: string | null = null;

function stateDir(): string {
  if (mountedStateDir && mountedStateDir.trim().length > 0) return mountedStateDir.trim();
  const override = process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
  if (typeof override === 'string' && override.trim().length > 0) return override.trim();
  return join(homedir(), '.dsh', 'prompt-enhancer');
}
/** 预览历史只放进程内存：含用户原文，不落盘、不跨重启，隐私成本最低 */
const HISTORY_LIMIT = 20;
const HISTORY_TEXT_LIMIT = 4000;
/**
 * 改写允许慢，但不能无限挂着。
 * Kimi K3 是思考模型：默认 reasoning_effort=max 时 90 秒都跑不完一段扩写；
 * 即使显式降到 low，实测完整扩写也要约 37 秒。20 秒只够连通性探针，
 * 放在真实扩写上必然 abort，所以这里给长生成留出余量。
 */
const REWRITE_TIMEOUT_MS = 90_000;
/** 同一 provider 的备用模型默认只给 20s，避免一个坏候选吃掉整条请求预算 */
const BACKUP_MODEL_TIMEOUT_MS = DEFAULT_BACKUP_TIMEOUT_MS;

/** 0.47 D2：备用超时解析顺序 modelTimeouts[model] → backupTimeoutMs → 20s，再被剩余预算截断 */
function backupTimeoutFor(profile: ProviderProfile, model: string, capMs: number): number {
  const perModel = profile.modelTimeouts?.[model];
  const configured = Number.isFinite(perModel) ? perModel : profile.backupTimeoutMs;
  const base = Number.isFinite(configured) ? Number(configured) : DEFAULT_BACKUP_TIMEOUT_MS;
  const clamped = Math.min(MAX_BACKUP_TIMEOUT_MS, Math.max(MIN_BACKUP_TIMEOUT_MS, base));
  return Math.max(0, Math.min(clamped, capMs));
}

/** 主模型仍用 90s 上限；备用/压缩走可配备用超时 */
function modelTimeoutFor(profile: ProviderProfile, model: string, capMs: number): number {
  return model === profile.model ? Math.min(REWRITE_TIMEOUT_MS, capMs) : backupTimeoutFor(profile, model, capMs);
}
/** 单请求最多尝试 8 个候选；池本身最多 40 个 */
const MODEL_POOL_MAX_ATTEMPTS = 8;
/**
 * 整条请求的总预算：单次仍 90s，但退避也吃同一份预算。
 * 不加这一层，两次 30s 退避 + 一次 45s 生成会顶穿原来的 90s 硬上限，
 * 把「快速失败」变成「两分钟后失败」。
 */
const REWRITE_BUDGET_MS = 180_000;
/** 同一通道最多尝试 3 次（首次 + 2 次重试） */
const RETRY_MAX_ATTEMPTS = 3;

/** 跨 provider 兜底结果只记「第一类真实失败」，没有失败记录时按额度处理 */
function firstFallbackReasonForAudit(attempts: FailureAttempt[]): 'quota' | 'rate' | 'error' {
  const hit = attempts.find((attempt) => attempt.health === 'quota' || attempt.health === 'rate' || attempt.health === 'error');
  return hit?.health === 'rate' ? 'rate' : hit?.health === 'error' ? 'error' : 'quota';
}

/**
 * 测试用的时间旋钮：生产不设，走 30s / 2s 与 180s。
 * 不放进用户配置，避免有人把退避调成 0 又把限流打成雪崩。
 */
function retryBudgetMs(): number {
  const override = Number(process.env.DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS);
  return Number.isFinite(override) && override > 0 ? override : REWRITE_BUDGET_MS;
}

function retryBackoffMs(code: string): number {
  const override = Number(process.env.DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS);
  if (Number.isFinite(override) && override >= 0) return override;
  // 计划固定：429 等 30s，5xx 等 2s，不做指数叠加
  return code === 'HTTP_429' ? 30_000 : 2_000;
}

/** 可被取消打断的等待；退避期间点取消必须立刻停，而不是等满 30s */
function sleepWithAbort(ms: number, signal: AbortSignal, schedule: Schedule = realSchedule): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      try {
        throwAbortReason(signal);
        resolve();
      } catch (error) {
        reject(error);
      }
      return;
    }
    let settled = false;
    let timer: { cancel(): void } | undefined;
    const cleanup = (): void => {
      timer?.cancel();
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        throwAbortReason(signal);
        reject(new Error('aborted'));
      } catch (error) {
        reject(error);
      }
    };
    signal.addEventListener('abort', onAbort, { once: true });
    timer = schedule(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    }, Math.max(0, ms));
    if (settled) timer.cancel();
  });
}

/**
 * 客户端探针：client 挂载后会自动 GET /state?source=client。
 * 落一个带时间戳的小文件，用来回答「UI 到底有没有被加载」——
 * 这件事无法从 host 侧推断，截图也不总是可用。
 */
const CLIENT_PROBE = 'client-probe.json';

function touchClientProbe(source: string, titlebar?: string | null): void {
  try {
    mkdirSync(stateDir(), { recursive: true });
    const height = Number(titlebar);
    writeFileSync(
      join(stateDir(), CLIENT_PROBE),
      JSON.stringify(
        { at: new Date().toISOString(), source, titlebar: Number.isFinite(height) && height > 0 ? height : null },
        null,
        2,
      ),
      'utf8',
    );
  } catch {
    // 诊断失败不影响接口
  }
}

export interface PreviewHistoryItem {
  id: string;
  at: string;
  text: string;
  tier: string;
  intent: string;
  inject: boolean;
  noop: boolean;
  noticeItems: number;
  /** C06：可选会话归属，closeSession 时清除对应历史；C09：项目归属 */
  sessionId?: string;
  projectId?: string;
}

/** 进程内环形历史；重启清空，避免把用户原文留在磁盘上 */
const history: PreviewHistoryItem[] = [];

function remember(item: PreviewHistoryItem): void {
  history.unshift({
    ...item,
    text: item.text.slice(0, HISTORY_TEXT_LIMIT),
    ...(item.projectId ? { projectId: item.projectId } : {}),
  });
  if (history.length > HISTORY_LIMIT) history.length = HISTORY_LIMIT;
}

function clearHistorySession(sessionId: string, _projectId?: string): number {
  let removed = 0;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const item = history[index]!;
    // C07/C09：窗口关闭按会话一次性清理（含项目切换前同窗口留下的 scoped 条目），避免残留正文
    if (item.sessionId === sessionId) {
      history.splice(index, 1);
      removed += 1;
    }
  }
  return removed;
}

/** 反馈默认只记结构化枚举，不记原文；仅用户显式分享原文时附 sharedOriginal（E6a/A-94） */
function appendFeedback(entry: {
  verdict: string;
  id?: string;
  intent?: string;
  tier?: string;
  noop?: boolean;
  reasons?: string[];
  sharedOriginal?: string;
}): void {
  try {
    mkdirSync(stateDir(), { recursive: true });
    appendFileSync(
      join(stateDir(), 'feedback.jsonl'),
      `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`,
      'utf8',
    );
  } catch {
    // 写盘失败不影响交互
  }
}

function loadFeedbackCounts(): { up: number; down: number } {
  let up = 0;
  let down = 0;
  try {
    const raw = readFileSync(join(stateDir(), 'feedback.jsonl'), 'utf8');
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const item = JSON.parse(trimmed) as { verdict?: string };
        if (item.verdict === 'up') up += 1;
        else if (item.verdict === 'down') down += 1;
      } catch {
        // 跳过损坏行
      }
    }
  } catch {
    // 还没有反馈文件
  }
  return { up, down };
}

/** 计数缓存：首次从文件载入，之后由 feedback 接口增量维护，避免每次 state 都读盘 */
let feedbackCounts: { up: number; down: number } | null = null;

function feedbackSnapshot(): { up: number; down: number } {
  if (feedbackCounts === null) feedbackCounts = loadFeedbackCounts();
  return { ...feedbackCounts };
}

/**
 * 宿主 llm 服务的形态。
 *
 * dsh-llm 的公开调用是 `stream({provider, model, messages})`，返回异步块流
 * （block-start / text-delta / usage / finish）。旧版本可能只提供 complete / chat，
 * 因此按能力探测，而不是写死一种签名。
 */
interface HostLlmLike {
  stream?: (options: Record<string, unknown>) => AsyncIterable<Record<string, unknown>>;
  listProviders?: () => unknown;
  listModels?: (provider?: string) => unknown;
  complete?: (request: Record<string, unknown>) => Promise<unknown>;
  chat?: (request: Record<string, unknown>) => Promise<unknown>;
}

/** 从不同返回形态里取文本：string / {text} / {content} / {message:{content}} */
function extractText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    for (const key of ['text', 'content', 'output']) {
      if (typeof obj[key] === 'string' && (obj[key] as string).length > 0) return obj[key] as string;
    }
    const message = obj.message;
    if (message && typeof message === 'object') {
      const content = (message as Record<string, unknown>).content;
      if (typeof content === 'string') return content;
    }
  }
  return '';
}

/**
 * 列出所有可用 route，并按「账号登录优先」排序。
 *
 * 实测宿主的 routes 是 [deepseek-official, deepseek-account]：
 * 前者要 API key，后者是应用内登录账号。桌面端默认只有账号凭据，
 * 取第一个会直接 NO_ADAPTER，所以必须按可用性排序并逐个尝试。
 */
function listProviders(llm: HostLlmLike): string[] {
  const names: string[] = [];
  try {
    const list = llm.listProviders?.();
    if (Array.isArray(list)) {
      for (const item of list) {
        if (typeof item === 'string' && item.length > 0) names.push(item);
        else if (item && typeof item === 'object') {
          const rec = item as Record<string, unknown>;
          for (const key of ['id', 'provider', 'name']) {
            if (typeof rec[key] === 'string' && (rec[key] as string).length > 0) {
              names.push(rec[key] as string);
              break;
            }
          }
        }
      }
    }
  } catch {
    // 列表拿不到就返回空，由调用方决定兜底
  }
  const rank = (name: string): number => {
    if (/account/i.test(name)) return 0;
    if (/official/i.test(name)) return 1;
    return 2;
  };
  return Array.from(new Set(names)).sort((a, b) => rank(a) - rank(b));
}

const PROVIDERS_FILE = 'providers.json';

/**
 * 自动识别用的候选服务商。
 * 用 `GET /models` 探测：不消耗 token，也不需要调用方知道模型名。
 */
const VENDOR_CANDIDATES = [
  { name: 'DeepSeek', baseURL: 'https://api.deepseek.com', model: 'deepseek-chat' },
  { name: 'Kimi', baseURL: 'https://api.moonshot.cn/v1', model: 'kimi-k2.6' },
  { name: 'OpenAI', baseURL: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
];

const MODEL_LIST_LIMIT = 100;
/** 方舟 /models 混有视频、图片、3D、语音与翻译模型，这些不能进聊天候选 */
const NON_CHAT_MODEL = /(embedding|audio|whisper|tts|rerank|seedance|seedream|seed3d|hitem3d|hyper3d|translation)/i;
/** 已知聊天模型族；用于排序与“未验证聊天能力”的提示，不当作白名单 */
const CHAT_MODEL_HINT = /(doubao-seed|kimi|deepseek|glm|qwen|gpt|claude|moonshot)/i;
/** 已知服务的推荐模型；Kimi 保留历史候选，避免快速开始的推荐行为变化 */
const MODEL_PREFERENCES: Array<{ pattern: RegExp; models: string[] }> = [
  { pattern: /deepseek/i, models: ['deepseek-chat'] },
  { pattern: /moonshot|kimi/i, models: ['kimi-k3', 'kimi-k2.6'] },
  { pattern: /openai/i, models: ['gpt-4o-mini'] },
];

type ModelsResult =
  | { ok: true; items: Array<{ id: string; chat: boolean }>; recommended: string | null; count: number }
  | { ok: false; error: string; kind: 'AUTH' | 'NOT_API' | 'NO_MODELS' | 'TIMEOUT' | 'NETWORK' | 'HTTP' };

function modelsUrl(baseURL: string): string {
  return `${baseURL.trim().replace(/\/+$/, '')}/models`;
}

/** 是否是“可确认的聊天模型”：先排非聊天族，再由已知聊天族命中 */
export function isChatModelId(id: string): boolean {
  const value = String(id ?? '').trim();
  if (value.length === 0 || NON_CHAT_MODEL.test(value)) return false;
  return CHAT_MODEL_HINT.test(value);
}

/** 推荐顺序：方舟当前主力族优先，再退到已知服务偏好，最后才取列表首个聊天候选 */
export function recommendedModel(baseURL: string, ids: string[], chatIds: string[] = ids.filter(isChatModelId)): string | null {
  const priority: Array<(id: string) => boolean> = [
    (id) => id.startsWith('doubao-seed-2-1-pro'),
    (id) => id.startsWith('doubao-seed-2-1-turbo'),
    (id) => id.startsWith('doubao-seed-2-1-lite'),
    (id) => id.startsWith('kimi-k3'),
    (id) => id.startsWith('deepseek-v4'),
    (id) => /^(glm|qwen)/i.test(id),
  ];
  for (const match of priority) {
    const found = chatIds.find((id) => match(id));
    if (found) return found;
  }
  const preference = MODEL_PREFERENCES.find((item) => item.pattern.test(baseURL));
  if (preference) {
    for (const model of preference.models) {
      if (chatIds.includes(model)) return model;
    }
  }
  return chatIds[0] ?? null;
}

/**
 * 读取 OpenAI 兼容的 /models 列表。只读、不落盘、不带 key 出去。
 * 返回体只保留 id，避免把其他字段或凭据带给前端。
 */
async function fetchModels(baseURL: string, apiKey: string, timeoutMs = 10_000): Promise<ModelsResult> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    const response = await fetch(modelsUrl(baseURL), {
      headers: { authorization: `Bearer ${apiKey}` },
      signal: controller.signal,
    });
    if (!response.ok) {
      const status = response.status;
      if (status === 401 || status === 403) {
        return { ok: false, error: 'API key 无效或没有权限', kind: 'AUTH' };
      }
      if (status === 404) {
        const contentType = response.headers?.get?.('content-type') ?? '';
        if (/text\/html/i.test(contentType)) {
          return { ok: false, error: '这个地址不是 API：返回的是网页，请填写到 /v1 这样的接口地址', kind: 'NOT_API' };
        }
        return { ok: false, error: '该服务不提供模型列表，请手动填写', kind: 'NO_MODELS' };
      }
      return { ok: false, error: `模型列表请求失败（HTTP ${status}）`, kind: 'HTTP' };
    }
    let payload: { data?: Array<{ id?: unknown }> };
    try {
      payload = (await response.json()) as { data?: Array<{ id?: unknown }> };
    } catch {
      return { ok: false, error: '这个地址返回的不是模型列表，请手动填写', kind: 'NO_MODELS' };
    }
    if (!Array.isArray(payload.data)) {
      return { ok: false, error: '该服务不提供模型列表，请手动填写', kind: 'NO_MODELS' };
    }
    const names = payload.data
      .map((item) => (item && typeof item === 'object' ? String(item.id ?? '') : ''))
      .filter((id) => id.length > 0 && !NON_CHAT_MODEL.test(id));
    const ids = Array.from(new Set(names)).slice(0, MODEL_LIST_LIMIT);
    const chatIds = ids.filter(isChatModelId);
    return {
      ok: true,
      items: ids.map((id) => ({ id, chat: chatIds.includes(id) })),
      recommended: recommendedModel(baseURL, ids, chatIds),
      count: ids.length,
    };
  } catch (error) {
    if (timedOut || (error as Error)?.name === 'AbortError') {
      return { ok: false, error: '模型列表请求超时（10 秒），请检查网络或地址', kind: 'TIMEOUT' };
    }
    return { ok: false, error: '无法连接模型列表，请检查网络或地址', kind: 'NETWORK' };
  } finally {
    clearTimeout(timer);
  }
}

/** 用 key 换出服务商身份；命中后顺便取一个账号里真实存在的模型 */
async function detectVendor(
  apiKey: string,
): Promise<{ name: string; baseURL: string; model: string; modelCount: number } | null> {
  for (const candidate of VENDOR_CANDIDATES) {
    const result = await fetchModels(candidate.baseURL, apiKey, 8000);
    if (!result.ok) continue;
    const model = result.recommended ?? candidate.model;
    return { name: candidate.name, baseURL: candidate.baseURL, model, modelCount: result.count };
  }
  return null;
}

function loadProviders(): ProviderStore {
  try {
    const raw = readFileSync(join(stateDir(), PROVIDERS_FILE), 'utf8');
    return sanitizeStore(JSON.parse(raw));
  } catch {
    return emptyStore();
  }
}

function modelHealthPath(): string {
  return join(stateDir(), HEALTH_FILE);
}

function readModelHealth(): ReturnType<typeof loadModelHealth> {
  return loadModelHealth(modelHealthPath());
}

/** 只写枚举、模型名、时间、延迟和错误码；调用方不能把响应正文塞进来 */
async function recordModelHealth(
  profileId: string,
  model: string,
  status: ModelHealthStatus,
  latencyMs?: number,
  errorCode?: string,
  projectId?: string,
): Promise<void> {
  await updateModelHealth(modelHealthPath(), (store) =>
    markModelHealth(store, { profileId, model, status, latencyMs, errorCode, ...(projectId ? { projectId } : {}) }),
  );
}

/**
 * D08：只保留错误消息与网络 errno/cause 机器码，不把响应正文或 key 带进决策；
 * 兼容旧测试里错误只保留 message 的形态（如 TypeError('terminated')）。
 */
function failureDetail(error: unknown, fallback = 'unknown'): string {
  const err = error as { message?: unknown; cause?: unknown; code?: unknown } | undefined;
  const base =
    typeof err?.message === 'string' && err.message.length > 0
      ? err.message
      : error === undefined || error === null
        ? fallback
        : String(error);
  const maybeCause = err?.cause as { code?: unknown; message?: unknown } | undefined;
  const extraCandidates = [maybeCause?.code, maybeCause?.message, err?.code];
  const networkCode = extraCandidates.find(
    (value): value is string =>
      typeof value === 'string' && /^(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ECONNABORTED|EPIPE|UND_ERR_[A-Z_]+)$/i.test(value),
  );
  return networkCode && !base.includes(networkCode) ? `${base} | ${networkCode}` : base;
}

/**
 * D08：按分类给模型健康档位（不扩展落盘 schema）。
 * quota→quota，rate_limit→rate，其余→error；A-82 兼容口径：NETWORK 传输抖动
 * 与 TIMEOUT 保持旧 rate 档（旧测试固定 terminated 已出字 health=rate）。
 */
function healthStatusFor(primary: FailurePrimary, code = '', detail = ''): Exclude<ModelHealthStatus, 'ok'> {
  if (code.length > 0) {
    const failureClass = classifyFailure(code, detail);
    if (failureClass === 'quota') return 'quota';
    if (failureClass === 'rate_limit') return 'rate';
    if (failureClass === 'unreachable') return 'error';
    if (failureClass === 'transient') {
      return code === 'NETWORK' || code === 'TIMEOUT' ? 'rate' : 'error';
    }
    return 'error';
  }
  if (primary === 'quota') return 'quota';
  if (primary === 'rate_limit' || primary === 'timeout' || primary === 'network') return 'rate';
  return 'error';
}

function saveProviders(store: ProviderStore): void {
  mkdirSync(stateDir(), { recursive: true });
  // mode 600 在 Windows 上不生效，但写上无害；文件本身只在用户目录内
  writeFileSync(join(stateDir(), PROVIDERS_FILE), JSON.stringify(store, null, 2), { encoding: 'utf8', mode: 0o600 });
}

/** 0.47：思考档位。disabled=显式关思考；low=低思考；off=不发任何思考字段 */
export type ThinkingMode = 'disabled' | 'low' | 'off';
export interface ThinkingPlan {
  mode: ThinkingMode;
}

function isArkHost(baseURL: string): boolean {
  return /ark[\w.-]*\.volces\.com/i.test(baseURL);
}

function isMoonshotHost(baseURL: string): boolean {
  try {
    const host = new URL(baseURL).hostname;
    return /(^|\.)moonshot\.(cn|com)$/i.test(host) || /(^|\.)kimi\.(com|ai)$/i.test(host);
  } catch {
    return /moonshot|kimi/i.test(baseURL);
  }
}

/**
 * 0.47 D1：按 host + 模型家族决定思考策略。
 * Ark 的 DeepSeek/GLM 默认 thinking=high/max，长扩写会磨穿主预算，因此与 doubao-seed-2 一样关思考；
 * Ark 的 kimi-k3 只降到 low；Moonshot 官方 kimi-k3 同样 low；其余一律 off（保持旧行为）。
 */
export function thinkingPlanFor(baseURL: string, model: string): ThinkingPlan {
  const id = String(model ?? '').trim();
  if (isArkHost(baseURL)) {
    if (/^doubao-seed-2-/i.test(id) || /^deepseek-v4-/i.test(id) || /^glm-5-/i.test(id)) return { mode: 'disabled' };
    if (/^kimi-k3(?:[.-]|$)/i.test(id)) return { mode: 'low' };
    return { mode: 'off' };
  }
  if (isMoonshotHost(baseURL) && /^kimi-k3(?:[.-]|$)/i.test(id)) return { mode: 'low' };
  return { mode: 'off' };
}

/** 上游明确拒绝思考字段时，同模型去掉字段重试一次即可；不做循环 */
function isThinkingRejected(message: string): boolean {
  return /^HTTP_400/i.test(message) || /InvalidParameter/i.test(message);
}

/** OpenAI 兼容请求体：流式与非流式只差一个 stream 标记，避免两处字段漂移 */
function chatRequestBody(
  model: string,
  system: string,
  user: string,
  plan: ThinkingPlan,
  stream: boolean,
): Record<string, unknown> {
  const requestBody: Record<string, unknown> = {
    model,
    stream,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
  };
  if (plan.mode === 'disabled') requestBody.thinking = { type: 'disabled' };
  // Kimi K3 默认 max 思考，长扩写会等到客户端超时；low 是已验证可收敛的档位
  if (plan.mode === 'low') {
    requestBody.reasoning_effort = 'low';
    // K3 的 reasoning 也计入输出预算；不抬上限时复杂规格会拿到空 content
    requestBody.max_tokens = 8000;
  }
  return requestBody;
}

/** 通用的 OpenAI 兼容 chat/completions 调用：baseURL 可配，因此支持第三方兼容服务 */
/** 上游错误体常回显 key；对外 detail / fallbackReason 只留脱敏文本 */
function redactKey(text: string, apiKey: string): string {
  let out = apiKey.length >= 8 ? text.split(apiKey).join('[REDACTED]') : text;
  // 上游可能回显账号级 key（ak-/sk-），与配置里的调用 key 不一定相同；
  // 错误体里的 \u003c 转义会让 \b 失效，所以不依赖词边界。
  out = out.replace(/(?:sk|ak|rk)-[A-Za-z0-9_-]{8,}/g, '[REDACTED]');
  return out;
}

async function callOpenAiChat(
  baseURL: string,
  apiKey: string,
  model: string,
  system: string,
  user: string,
  timeoutMs: number,
  clientSignal?: AbortSignal,
  meta?: { thinkingFallback?: boolean },
  schedule: Schedule = realSchedule,
): Promise<string> {
  const timeout = timeoutController(timeoutMs, schedule);
  const signal = requestSignal(timeout.signal, clientSignal);
  const plan = thinkingPlanFor(baseURL, model);
  try {
    if (isClientCancelled(clientSignal)) throw new CancelledError();
    const send = async (current: ThinkingPlan): Promise<string> => {
      const requestBody = chatRequestBody(model, system, user, current, false);
      const response = await fetch(`${baseURL.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(requestBody),
        signal,
      });
      if (!response.ok) {
        const contentType = response.headers.get('content-type') ?? '';
        const detail = await response.text().catch(() => '');
        // 404 + HTML = 填的是控制台/官网，不是 API 端点；这个区分比裸状态码有用得多
        if (response.status === 404 && contentType.includes('text/html')) {
          throw new Error('NOT_API_ENDPOINT');
        }
        throw new Error(`HTTP_${response.status}${detail.length > 0 ? `:${redactKey(detail, apiKey).slice(0, 160)}` : ''}`);
      }
      const payload = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
      const text = payload.choices?.[0]?.message?.content ?? '';
      if (text.trim().length === 0) throw new Error('EMPTY_RESPONSE(direct)');
      return text.trim();
    };
    try {
      return await send(plan);
    } catch (error) {
      const message = String((error as Error)?.message ?? error);
      if (plan.mode === 'off' || !isThinkingRejected(message)) throw error;
      if (meta) meta.thinkingFallback = true;
      return await send({ mode: 'off' });
    }
  } catch (error) {
    throwAbortReason(signal);
    throw error;
  } finally {
    timeout.cancel();
  }
}

/**
 * 流式解析 OpenAI 兼容的 SSE：`data: {...}` 与 `data: [DONE]`。
 *
 * 只把 `choices[0].delta.content` 当正文；`delta.reasoning_content` 只通知「开始思考」，
 * 内容不落 DOM、不进结果（思维链不该出现在产品界面）。
 * `data:` 行可能被拆进两个网络包，所以按换行缓冲，不按 chunk 直接 JSON.parse。
 */
async function streamChatCompletions(
  url: string,
  apiKey: string,
  requestBody: Record<string, unknown>,
  timeoutMs: number,
  clientSignal: AbortSignal | undefined,
  hooks: { onDelta?: (text: string) => void; onReasoning?: () => void },
  schedule: Schedule = realSchedule,
): Promise<string> {
  const timeout = timeoutController(timeoutMs, schedule);
  const signal = requestSignal(timeout.signal, clientSignal);
  try {
    if (isClientCancelled(clientSignal)) throw new CancelledError();
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}`, accept: 'text/event-stream' },
      body: JSON.stringify(requestBody),
      signal,
    });
    if (!response.ok) {
      const contentType = response.headers.get('content-type') ?? '';
      const detail = await response.text().catch(() => '');
      if (response.status === 404 && contentType.includes('text/html')) throw new Error('NOT_API_ENDPOINT');
      throw new Error(`HTTP_${response.status}${detail.length > 0 ? `:${redactKey(detail, apiKey).slice(0, 160)}` : ''}`);
    }
    const body = response.body as ReadableStream<Uint8Array> | null;
    if (!body || typeof body.getReader !== 'function') throw new Error('EMPTY_RESPONSE(stream)');
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let text = '';
    let sawChunk = false;
    let reasoned = false;
    const handlePayload = (data: string): void => {
      if (data.length === 0) return;
      if (data === '[DONE]') return;
      let parsed: {
        choices?: Array<{
          delta?: { content?: unknown; reasoning_content?: unknown; reasoning?: unknown };
          message?: { content?: unknown };
        }>;
      };
      try {
        parsed = JSON.parse(data) as typeof parsed;
      } catch {
        return; // 个别服务会插非 JSON 的保活行；跳过即可
      }
      const choice = parsed.choices?.[0];
      const delta = choice?.delta;
      const reasoning = delta?.reasoning_content ?? delta?.reasoning;
      if (!reasoned && typeof reasoning === 'string' && reasoning.length > 0) {
        reasoned = true;
        hooks.onReasoning?.();
      }
      const piece = typeof delta?.content === 'string' ? delta.content : typeof choice?.message?.content === 'string' ? choice.message.content : '';
      if (piece.length === 0) return;
      sawChunk = true;
      text += piece;
      hooks.onDelta?.(piece);
    };
    const flushLines = (final: boolean): void => {
      while (true) {
        const newline = buffer.indexOf('\n');
        if (newline < 0) break;
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        if (line.startsWith('data:')) handlePayload(line.slice(5).trim());
      }
      if (final && buffer.trim().length > 0) {
        const line = buffer.trim();
        if (line.startsWith('data:')) handlePayload(line.slice(5).trim());
        buffer = '';
      }
    };
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (signal.aborted) throwAbortReason(signal);
      buffer += decoder.decode(chunk.value, { stream: true });
      flushLines(false);
    }
    buffer += decoder.decode();
    flushLines(true);
    if (signal.aborted) throwAbortReason(signal);
    if (!sawChunk || text.trim().length === 0) throw new Error('EMPTY_RESPONSE(direct)');
    return text.trim();
  } catch (error) {
    throwAbortReason(signal);
    throw error;
  } finally {
    timeout.cancel();
  }
}

/** 配置通道的流式版本：与 callOpenAiChat 同一请求体、同一错误映射 */
async function callOpenAiChatStream(
  baseURL: string,
  apiKey: string,
  model: string,
  system: string,
  user: string,
  timeoutMs: number,
  clientSignal: AbortSignal | undefined,
  hooks: { onDelta?: (text: string) => void; onReasoning?: () => void },
  meta?: { thinkingFallback?: boolean },
  clock: Clock = systemClock,
  schedule: Schedule = realSchedule,
): Promise<string> {
  const plan = thinkingPlanFor(baseURL, model);
  const startedAt = clock.now();
  let started = false;
  const wrapped = {
    onDelta: (text: string) => {
      started = true;
      hooks.onDelta?.(text);
    },
    onReasoning: () => {
      started = true;
      hooks.onReasoning?.();
    },
  };
  const send = (current: ThinkingPlan): Promise<string> => {
    const remaining = timeoutMs - (clock.now() - startedAt);
    if (remaining <= 0) return Promise.reject(new RewriteTimeoutError(timeoutMs));
    return streamChatCompletions(
      `${baseURL.replace(/\/+$/, '')}/chat/completions`,
      apiKey,
      chatRequestBody(model, system, user, current, true),
      remaining,
      clientSignal,
      wrapped,
      schedule,
    );
  };
  try {
    return await send(plan);
  } catch (error) {
    const message = String((error as Error)?.message ?? error);
    // 已经出过字就不能重试，否则前端会收到重复正文
    if (started || plan.mode === 'off' || !isThinkingRejected(message)) throw error;
    if (meta) meta.thinkingFallback = true;
    return await send({ mode: 'off' });
  }
}

/**
 * C05：模型列表缓存上限 32；保存/删除/更新 profile 或通道许可变化时通过 clearModelListCache 失效。
 * 保存配置本身永不访问网络（不需要任何保存前模型探测）。
 */
const MODEL_LIST_CACHE_LIMIT = 32;
const modelListCache = new Map<string, { at: number; ids: Set<string> }>();

export function clearModelListCache(): void {
  modelListCache.clear();
}

export function modelListCacheSize(): number {
  return modelListCache.size;
}

export { MODEL_LIST_CACHE_LIMIT };

function rememberModelIds(key: string, ids: Set<string>): void {
  if (modelListCache.has(key)) modelListCache.delete(key);
  modelListCache.set(key, { at: Date.now(), ids: new Set(ids) });
  while (modelListCache.size > MODEL_LIST_CACHE_LIMIT) {
    const oldest = modelListCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    modelListCache.delete(oldest);
  }
}

/** 记录一次成功拉取的模型列表 id；只做有界内存缓存，不落盘、不触发网络。 */
function rememberModelList(
  baseURL: string,
  apiKey: string,
  ids: Iterable<string>,
  scope: { projectId?: string; providerFingerprint?: string } = {},
): void {
  const project = String(scope.projectId ?? '').trim();
  const fingerprint = String(scope.providerFingerprint ?? '').trim();
  rememberModelIds(`${project}|${fingerprint}|${baseURL.trim().replace(/\/+$/, '')}|${apiKey.slice(-6)}`, new Set(ids));
}

/** 连通性测试：发一条最小请求，只判断「能不能通」 */async function probeProvider(profile: { baseURL: string; apiKey: string; model: string }): Promise<{
  ok: boolean;
  latencyMs: number;
  error?: string;
  errorCode?: string;
  errorLabel?: string;
  errorAction?: string;
}> {
  const started = Date.now();
  try {
    await callOpenAiChat(profile.baseURL, profile.apiKey, profile.model, 'ping', '只回复 ok', 15_000);
    return { ok: true, latencyMs: Date.now() - started };
  } catch (error) {
    const message = String((error as Error)?.message ?? 'unknown');
    const code = message.includes('NOT_API_ENDPOINT') ? 'NOT_API_ENDPOINT' : failureCode(message);
    const explanation = explainFailure(code, message);
    let friendly = explanation.label;
    if (code === 'NOT_API_ENDPOINT') {
      friendly = '这个地址打开是网页，不是 API 端点。API 地址通常以 /v1 结尾，例如 https://api.moonshot.cn/v1';
    } else if (code === 'HTTP_400') {
      friendly = `请求被拒绝：${message}`;
    }
    return {
      ok: false,
      latencyMs: Date.now() - started,
      error: friendly,
      errorCode: code,
      errorLabel: friendly,
      errorAction: explanation.action,
    };
  }
}

/**
 * 直连密钥：只从本地 secret.json 或环境变量读，不写日志、不进 stats。
 * 宿主不把账号凭据开放给插件，所以这一步是「自带 key」的独立通道。
 */
function readDirectApiKey(): string {
  const fromEnv = process.env.DEEPSEEK_API_KEY;
  if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) return fromEnv.trim();
  try {
    const raw = readFileSync(join(stateDir(), 'secret.json'), 'utf8');
    const parsed = JSON.parse(raw) as { deepseekApiKey?: unknown };
    return typeof parsed.deepseekApiKey === 'string' ? parsed.deepseekApiKey.trim() : '';
  } catch {
    return '';
  }
}

/** DeepSeek 官方 HTTP 接口；这是插件完全可控的通道，不依赖宿主凭据 */
async function callDeepseekDirect(
  system: string,
  user: string,
  apiKey: string,
  model: string | undefined,
  timeoutMs: number,
  clientSignal?: AbortSignal,
  schedule: Schedule = realSchedule,
): Promise<string> {
  const timeout = timeoutController(timeoutMs, schedule);
  const signal = requestSignal(timeout.signal, clientSignal);
  try {
    if (isClientCancelled(clientSignal)) throw new CancelledError();
    const response = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: model && model.length > 0 ? model : 'deepseek-chat',
        stream: false,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      }),
      signal,
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`HTTP_${response.status}${detail.length > 0 ? `:${redactKey(detail, apiKey).slice(0, 160)}` : ''}`);
    }
    const payload = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const text = payload.choices?.[0]?.message?.content ?? '';
    if (text.trim().length === 0) throw new Error('EMPTY_RESPONSE(direct)');
    return text.trim();
  } catch (error) {
    throwAbortReason(signal);
    throw error;
  } finally {
    timeout.cancel();
  }
}

/** DeepSeek 直连的流式版本：同一端点，只把 stream 打开并把 delta 转出去 */
async function callDeepseekDirectStream(
  system: string,
  user: string,
  apiKey: string,
  model: string | undefined,
  timeoutMs: number,
  clientSignal: AbortSignal | undefined,
  hooks: { onDelta?: (text: string) => void; onReasoning?: () => void },
  schedule: Schedule = realSchedule,
): Promise<string> {
  return streamChatCompletions(
    'https://api.deepseek.com/chat/completions',
    apiKey,
    chatRequestBody(model && model.length > 0 ? model : 'deepseek-chat', system, user, { mode: 'off' }, true),
    timeoutMs,
    clientSignal,
    hooks,
    schedule,
  );
}

/** 出错时把 provider 列表带出来，省得为“到底注册了哪些 route”再猜一轮 */
function describeProviders(llm: HostLlmLike): string {
  try {
    const list = llm.listProviders?.();
    if (!Array.isArray(list)) return `listProviders->${typeof list}`;
    if (list.length === 0) return 'listProviders->[]';
    return JSON.stringify(list).slice(0, 200);
  } catch (error) {
    return `listProviders-error:${String((error as Error)?.message ?? error)}`;
  }
}

/** listModels 的元素可能是字符串或 {id}/{model} */
function pickModel(llm: HostLlmLike, provider: string | undefined): string | undefined {
  try {
    const list = llm.listModels?.(provider);
    if (!Array.isArray(list)) return undefined;
    for (const item of list) {
      if (typeof item === 'string' && item.length > 0) return item;
      if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        for (const key of ['id', 'model', 'name']) {
          if (typeof rec[key] === 'string' && (rec[key] as string).length > 0) return rec[key] as string;
        }
      }
    }
  } catch {
    // 同上
  }
  return undefined;
}

/**
 * 调宿主模型。
 *
 * 首选 `stream`：这是 dsh-llm 的唯一受支持入口（provider adapter 负责具体 wire）。
 * 块流以 finish 结束；失败时 finish 带 error/failure，或直接抛错。
 */
/** 单次流式调用：把 text-delta 拼成文本，finish 判定成败 */
async function streamOnce(
  llm: HostLlmLike,
  provider: string,
  model: string,
  messages: Array<Record<string, unknown>>,
  timeoutMs: number,
  clientSignal?: AbortSignal,
  hooks?: { onDelta?: (text: string) => void; onReasoning?: () => void },
  schedule: Schedule = realSchedule,
): Promise<string> {
  const timeout = timeoutController(timeoutMs, schedule);
  const signal = requestSignal(timeout.signal, clientSignal);
  try {
    if (isClientCancelled(clientSignal)) throw new CancelledError();
    const stream = llm.stream!({ provider, model, signal, messages, remainingMs: Math.max(0, timeoutMs) });
    let streamed = '';
    /** 有些 adapter 不分片：文本只出现在 block-end 的完整块里，这里做兜底 */
    let fromBlocks = '';
    let emitted = false;
    const types = new Set<string>();
    for await (const chunk of stream) {
      if (signal.aborted) throwAbortReason(signal);
      if (!chunk || typeof chunk !== 'object') continue;
      const type = String(chunk.type ?? '');
      if (type.length > 0) types.add(type);
      if (type === 'text-delta' && typeof chunk.text === 'string') {
        streamed += chunk.text;
        if (chunk.text.length > 0) {
          emitted = true;
          hooks?.onDelta?.(chunk.text);
        }
      } else if (type === 'block-end') {
        const block = chunk.block as Record<string, unknown> | undefined;
        if (block && typeof block === 'object') {
          const blockType = String(block.type ?? '');
          if (blockType !== 'tool-call') {
            const piece = typeof block.text === 'string' ? block.text : typeof block.content === 'string' ? block.content : '';
            if (piece.length > 0) {
              fromBlocks += piece;
              // 只在完全没收到增量时才把整块补出去，避免与 text-delta 重复
              if (!emitted) {
                emitted = true;
                hooks?.onDelta?.(piece);
              }
            }
          }
        }
      } else if (type === 'block-start') {
        // 有的 adapter 先给 block-start 再给正文；把它当作思考阶段的结束信号
        hooks?.onReasoning?.();
      } else if (type === 'error') {
        throw new Error(String(chunk.code ?? chunk.failure ?? 'LLM_ERROR'));
      } else if (type === 'finish') {
        // reason 可能是字符串，也可能是 { kind, failure }；按对象处理才能拿到真实错误码
        const reason = chunk.reason as unknown;
        let kind = '';
        let failureCode = '';
        if (typeof reason === 'string') {
          kind = reason;
        } else if (reason && typeof reason === 'object') {
          const rec = reason as Record<string, unknown>;
          kind = String(rec.kind ?? '');
          const failure = rec.failure as Record<string, unknown> | undefined;
          if (failure && typeof failure === 'object') failureCode = String(failure.code ?? '');
        }
        if (failureCode.length === 0 && chunk.failure !== undefined && chunk.failure !== null) {
          const inline = chunk.failure as Record<string, unknown>;
          if (typeof inline === 'object') failureCode = String(inline.code ?? '');
        }
        // 兼容把错误码直接放在 chunk 上的实现
        if (failureCode.length === 0 && typeof chunk.code === 'string') failureCode = chunk.code;
        if (kind === 'error' || kind === 'failed' || failureCode.length > 0) {
          throw new Error(failureCode.length > 0 ? failureCode : `LLM_FINISH_${kind || 'ERROR'}`);
        }
        break;
      }
    }
    if (signal.aborted) throwAbortReason(signal);
    const trimmed = (streamed.trim().length > 0 ? streamed : fromBlocks).trim();
    // 失败也把看到的块类型带出来：下一次诊断不用再猜字段名
    if (trimmed.length === 0) {
      throw new Error(`EMPTY_RESPONSE(${types.size > 0 ? [...types].join(',') : 'no-chunks'})`);
    }
    return trimmed;
  } catch (error) {
    throwAbortReason(signal);
    throw error;
  } finally {
    timeout.cancel();
  }
}

/**
 * 调宿主模型。
 *
 * 首选 `stream`：这是 dsh-llm 的唯一受支持入口（provider adapter 负责具体 wire）。
 * 部分版本对无 id 的 system 消息校验较严，若首次因参数被拒，自动合并成单条 user 再试一次——
 * 避免用户点一次就撞上版本差异。
 */
async function callHostLlm(
  llm: HostLlmLike,
  system: string,
  user: string,
  model: string | undefined,
  remainingProvider: (() => number) | number,
  clientSignal?: AbortSignal,
  hooks?: { onDelta?: (text: string) => void; onReasoning?: () => void },
  schedule: Schedule = realSchedule,
): Promise<{ text: string; model: string }> {
  if (isClientCancelled(clientSignal)) throw new CancelledError();
  const readRemaining = (): number =>
    Math.max(0, typeof remainingProvider === 'function' ? remainingProvider() : remainingProvider);
  const timeoutError = (): Error & { code?: string } => {
    const error = new RewriteTimeoutError(REWRITE_TIMEOUT_MS) as Error & { code?: string };
    error.message = `调用超时（${Math.round(readRemaining() / 1000)} 秒未返回）`;
    error.code = REWRITE_TIMEOUT_CODE;
    return error;
  };
  if (typeof llm.stream === 'function') {
    const providers = listProviders(llm);
    if (providers.length === 0) throw new Error(`NO_PROVIDER(${describeProviders(llm)})`);
    const withSystem: Array<Record<string, unknown>> = [
      { role: 'system', content: [{ type: 'text', text: system }] },
      { role: 'user', content: [{ type: 'text', text: user }] },
    ];
    const merged: Array<Record<string, unknown>> = [
      { role: 'user', content: [{ type: 'text', text: `${system}\n\n${user}` }] },
    ];
    let lastError: Error | null = null;
    let timedOut = false;
    // D08：host 多 provider 也读统一分类：只有 rate_limit/transient/unreachable 才继续下一 provider；
    // 旧测试固定的 MISSING_CREDENTIAL（宿主凭据未开放）保留换下一 provider 的兼容路径。
    const canTryNextHostProvider = (message: string): boolean => {
      if (/\bMISSING_CREDENTIAL\b/i.test(message)) return true;
      const disposition = retryDisposition(failureCode(message), message);
      return (
        disposition.class === 'rate_limit' ||
        disposition.class === 'transient' ||
        disposition.class === 'unreachable'
      );
    };
    const isMergeableSystemShape = (message: string): boolean => {
      if (!/INVALID|UNSUPPORTED|BAD_REQUEST|400|MESSAGE/i.test(message)) return false;
      return retryDisposition(failureCode(message), message).class === 'config';
    };
    // D07：每个 provider、每次合并 system 重试前都重算同一剩余；剩余 <=0 立即停止，不再试下一 provider。
    for (const provider of providers.slice(0, 3)) {
      if (isClientCancelled(clientSignal)) throw new CancelledError();
      const beforeProvider = readRemaining();
      if (beforeProvider <= 0) {
        lastError = timeoutError();
        timedOut = true;
        break;
      }
      const chosen = model ?? pickModel(llm, provider) ?? 'deepseek-flash';
      try {
        return {
          text: await streamOnce(llm, provider, chosen, withSystem, beforeProvider, clientSignal, hooks, schedule),
          model: chosen,
        };
      } catch (error) {
        if (isClientCancelled(clientSignal) || isCancelledError(error)) throw new CancelledError();
        const message = failureDetail(error, '');
        lastError = error as Error;
        if ((error as { code?: unknown })?.code === REWRITE_TIMEOUT_CODE || /timeout|超时/i.test(message)) {
          timedOut = true;
          break;
        }
        // 参数形态问题：合并 system 再试同一 route（重试前重算剩余；仅 config/400 形态受分类约束）
        if (isMergeableSystemShape(message)) {
          const beforeMergeRetry = readRemaining();
          if (beforeMergeRetry <= 0) {
            lastError = timeoutError();
            timedOut = true;
            break;
          }
          try {
            return {
              text: await streamOnce(llm, provider, chosen, merged, beforeMergeRetry, clientSignal, hooks, schedule),
              model: chosen,
            };
          } catch (second) {
            if (isClientCancelled(clientSignal) || isCancelledError(second)) throw new CancelledError();
            const secondMessage = failureDetail(second, '');
            lastError = second as Error;
            if ((second as { code?: unknown })?.code === REWRITE_TIMEOUT_CODE || /timeout|超时/i.test(secondMessage)) {
              timedOut = true;
              break;
            }
            if (!canTryNextHostProvider(secondMessage)) break;
            continue;
          }
        }
        // auth/quota/config/ambiguous 不切下一 provider；只有瞬时类（或旧 MISSING_CREDENTIAL 兼容）才继续。
        if (!canTryNextHostProvider(message)) break;
      }
    }
    const finalError = new Error(`${String(lastError?.message ?? 'LLM_ERROR')} | ${describeProviders(llm)}`) as Error & {
      code?: string;
    };
    if (timedOut) finalError.code = REWRITE_TIMEOUT_CODE;
    throw finalError;
  }

  if (typeof llm.complete === 'function') {
    const remaining = readRemaining();
    if (remaining <= 0) throw timeoutError();
    const timeout = timeoutController(remaining, schedule);
    const signal = requestSignal(timeout.signal, clientSignal);
    try {
      if (isClientCancelled(clientSignal)) throw new CancelledError();
      const out = await llm.complete({ system, user, model, signal, remainingMs: remaining });
      const text = extractText(out).trim();
      if (text.length > 0) return { text, model: model ?? 'host-default' };
    } catch (error) {
      throwAbortReason(signal);
      throw error;
    } finally {
      timeout.cancel();
    }
  }
  if (typeof llm.chat === 'function') {
    const remaining = readRemaining();
    if (remaining <= 0) throw timeoutError();
    const timeout = timeoutController(remaining, schedule);
    const signal = requestSignal(timeout.signal, clientSignal);
    try {
      if (isClientCancelled(clientSignal)) throw new CancelledError();
      const out = await llm.chat({
        model,
        signal,
        remainingMs: remaining,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      });
      const text = extractText(out).trim();
      if (text.length > 0) return { text, model: model ?? 'host-default' };
    } catch (error) {
      throwAbortReason(signal);
      throw error;
    } finally {
      timeout.cancel();
    }
  }
  throw new Error('NO_STREAM_METHOD');
}

/**
 * 0.32：把「准备 → 调通道 → 收尾」拆成三段，/rewrite 与 /rewrite/stream 共用。
 *
 * `finalizeRewrite` 是「流式与非流式结果一致」的唯一保证：两条端点都调它，
 * done.payload 与 /rewrite 的响应自然逐字段相等，不存在复制后处理而漂移的可能。
 */
interface LastRewriteInfo {
  provider: string;
  name?: string;
  model: string;
  at: string;
  durationMs: number;
  /** C09：作用域归属 */
  sessionId?: string;
  projectId?: string;
  /** 0.49 T4：本次样本能否计入模型基线（profile + 有模型名 + 非降级 + 非 partial） */
  validSample?: boolean;
  /** D01：与响应同口径的 outcome */
  outcome?: OutcomeReport;
  /** D02：细分内容失败/裁剪问题（固定顺序） */
  contentIssues?: ContentIssue[];
  /** D02：保留项复验（安全标签） */
  retained?: RetainedProof;
  /** D03：再次修改逐条落实证明（不写 audit/diagnostics） */
  delta?: RefineDelta;
  /** D10：统一模型来源标注；新记录必填，旧记录缺省不合成 */
  modelSource?: ResultModelSource;
}

type LastFailureInfo = FailureReport & {
  at: string;
  channel: string;
  sessionId?: string;
  projectId?: string;
  /** D10：失败旁路同口径模型来源标注（按需） */
  modelSource?: ResultModelSource;
};

type ChannelFallbackReason = 'host_fallback' | 'direct_fallback';

interface PreparedRewrite {
  text: string;
  stage: 'raw' | 'expand' | 'refine';
  sourceText: string;
  constraintText: string;
  requestedTier: Tier;
  classification: ClassifyResult;
  scene: TaskScene;
  /** B03：从准备到通道兜底、收尾问题归一化共用的单一任务决定 */
  decision: TaskDecision;
  messages: { system: string; user: string };
  model: string | undefined;
  /** D03：refine 增量条目规划（本地格式先应用，原稿哈希基准） */
  refinePlan?: RefinePlan;
  /** D03：当前稿原文（change 判定与 model 复验基准，不被本地格式改写） */
  refineBaseText?: string;
  /** E5a（E06）：显式 template:'ad_review' 时的本次请求抽取与数值白名单基准 */
  template?: TemplateSelection;
  adReview?: AdReview;
  adReviewInput?: string;
  /** E5b（E07）：显式 template:'listing_fact_check' 时的本次请求抽取与候选校验基准 */
  listingFactCheck?: ListingFactCheck;
  listingFactCheckInput?: string;
  /** E5c（E08）：显式 template:'buyer_reply_boundary' 时的本次请求抽取与候选校验基准 */
  buyerReplyBoundary?: BuyerReplyBoundary;
  buyerReplyBoundaryInput?: string;
}

function prepareRewrite(body: PreviewBody, config: ResolvedConfig): PreparedRewrite {
  const text = typeof body.text === 'string' ? body.text : '';
  const isRefine = body.stage === 'refine';
  if (isRefine) {
    // refine 三段缺一不可：少任何一段都会让模型改错对象或丢掉补充要求
    const source = typeof body.sourceText === 'string' ? body.sourceText.trim() : '';
    const constraint = typeof body.constraintText === 'string' ? body.constraintText.trim() : '';
    if (source.length === 0 || constraint.length === 0 || text.trim().length === 0) {
      throw new Error('refine_missing_input');
    }
  }
  const stage: PreparedRewrite['stage'] = isRefine ? 'refine' : body.stage === 'expand' ? 'expand' : 'raw';
  const sourceText =
    typeof body.sourceText === 'string' && body.sourceText.trim().length > 0 ? body.sourceText : text;
  const rawConstraintText = typeof body.constraintText === 'string' ? body.constraintText : '';
  const refinePlan = isRefine ? buildRefinePlan(sourceText, rawConstraintText, text) : undefined;
  const constraintText = refinePlan ? refinePlan.workingDraft : rawConstraintText;
  const pre = preprocess(sourceText, config.values.maxInputChars);
  const requestedTier = pickTier(body.tier) ?? config.values.defaultTier;
  const classification = selectTier({
    text: pre.text,
    requestedTier,
    defaultTier: config.values.defaultTier,
    alreadyStructured: pre.alreadyStructured,
    longMode: pre.longMode,
    // 显式改写自己就是“深度”入口，不再受 inject 的 systemPrompt 依赖限制
    deepAvailable: true,
  });
  const decision = classification.decision;
  const scene = decision.scene;
  const templateCheck = parseRequestedTemplate(body.template);
  const template = templateCheck.ok ? templateCheck.template : undefined;
  const requestFields = {
    sourceText: body.sourceText,
    constraintText: body.constraintText,
    baseText: body.baseText,
    text: body.text,
  };
  const collected =
    template === 'ad_review' || template === 'listing_fact_check'
      ? collectAdReviewInput(requestFields)
      : undefined;
  const adReview =
    template === 'ad_review' && collected && collected.combined.length > 0
      ? buildAdReview(collected)
      : undefined;
  const listingFactCheck =
    template === 'listing_fact_check' && collected && collected.combined.length > 0
      ? buildListingFactCheck(requestFields)
      : undefined;
  const buyerCollected =
    template === 'buyer_reply_boundary' ? collectBuyerReplyInput(requestFields) : undefined;
  const buyerReplyBoundary =
    template === 'buyer_reply_boundary' && buyerCollected && buyerCollected.combined.length > 0
      ? buildBuyerReplyBoundary(requestFields)
      : undefined;
  const messages = buildRewriteMessages(
    text,
    classification.language,
    stage,
    sourceText,
    constraintText,
    scene,
    decision,
    adReview
      ? { template, adReview }
      : listingFactCheck
        ? { template: 'listing_fact_check', listingFactCheck }
        : buyerReplyBoundary
          ? { template: 'buyer_reply_boundary', buyerReplyBoundary }
          : undefined,
  );
  // cloud.model 的默认值是占位符 'default'，不能当真实模型名发给接口
  const raw = config.values.cloudModel || '';
  const preferred = config.values.cloudRewriteModel || '';
  const chosen = preferred.length > 0 ? preferred : raw;
  const model = chosen.length === 0 || chosen === 'default' ? undefined : chosen;
  return {
    text,
    stage,
    sourceText,
    constraintText,
    requestedTier,
    classification,
    scene,
    decision,
    messages,
    model,
    ...(refinePlan ? { refinePlan, refineBaseText: rawConstraintText } : {}),
    ...(adReview && collected
      ? { template: 'ad_review' as const, adReview, adReviewInput: collected.combined }
      : {}),
    ...(listingFactCheck && collected
      ? {
          template: 'listing_fact_check' as const,
          listingFactCheck,
          listingFactCheckInput: collected.combined,
        }
      : {}),
    ...(buyerReplyBoundary && buyerCollected
      ? {
          template: 'buyer_reply_boundary' as const,
          buyerReplyBoundary,
          buyerReplyBoundaryInput: buyerCollected.combined,
        }
      : {}),
  };
}

interface RetryEvent {
  code: string;
  latencyMs: number;
  attempt: number;
}

/**
 * 单通道重试（D08）：统一走 retryDisposition，仅 rate_limit / transient / unreachable
 * 允许同候选最多 3 次总尝试；auth / quota / config / ambiguous 立即抛出，不退避。
 *
 * 不换通道——换通道仍由 runRewriteChannels 的四级顺序与 C04 授权清单负责；
 * 这里只回答「同一个通道要不要再试一次」。
 */
async function withChannelRetry<T>(args: {
  deadline: number;
  /** D07：已按总预算计算好的有效返回预留 */
  reserveMs: number;
  clock: Clock;
  schedule: Schedule;
  signal: AbortSignal;
  sink: RewriteSink;
  /** retry.enabled=false 时回到 0.33：失败立刻换通道 */
  enabled: boolean;
  /** 单次尝试局部上限（主/备模型超时）；仍会被共享剩余再次截断 */
  attemptLimitMs?: number;
  /** 已经给客户端发过正文，重试会拼出两段开头，只能 partial 收尾 */
  hasVisibleOutput: () => boolean;
  attempt: (timeoutMs: number) => Promise<T>;
  /** 本次确实要退避重试时回调；只用于观测，不改变重试策略 */
  onRetry?: (event: { code: string; latencyMs: number; attempt: number }) => void;
}): Promise<T> {
  let attemptNo = 0;
  while (true) {
    throwIfRouteCancelled(args.signal);
    attemptNo += 1;
    const remaining = remainingModelMs(args.deadline, args.reserveMs, args.clock.now());
    if (remaining <= 0) throw new RetryBudgetError(retryBudgetMs(), attemptNo);
    const attemptTimeout = Math.min(args.attemptLimitMs ?? REWRITE_TIMEOUT_MS, remaining);
    if (attemptTimeout <= 0) throw new RetryBudgetError(retryBudgetMs(), attemptNo);
    const attemptStarted = args.clock.now();
    try {
      return await args.attempt(attemptTimeout);
    } catch (error) {
      if (isClientCancelled(args.signal) || isCancelledError(error) || args.signal.aborted) throw new CancelledError();
      const detail = failureDetail(error);
      const code = failureCode(detail);
      const disposition = retryDisposition(code, detail);
      // D08：仅 rate_limit / transient / unreachable 同候选限次重试；auth/quota/config/ambiguous 立即抛出。
      if (!args.enabled || !disposition.retrySameCandidate || args.hasVisibleOutput() || attemptNo >= RETRY_MAX_ATTEMPTS) throw error;
      const wait = retryBackoffMs(code);
      // D07：等完这次退避会侵占返回预留/超出 deadline：直接按 TIMEOUT 收尾，不睡眠、不重试
      if (args.clock.now() + wait + args.reserveMs >= args.deadline) {
        throw new RetryBudgetError(retryBudgetMs(), attemptNo + 1);
      }
      args.onRetry?.({ code, latencyMs: args.clock.now() - attemptStarted, attempt: attemptNo });
      args.sink.phase('retry_wait', {
        retryIn: Math.ceil(wait / 1000),
        attempt: attemptNo,
        max: RETRY_MAX_ATTEMPTS,
      });
      await sleepWithAbort(wait, args.signal, args.schedule);
      throwIfRouteCancelled(args.signal);
      // 退避结束回到思考态；客户端据此停掉倒计时
      args.sink.phase('thinking');
    }
  }
}

/**
 * 逐级降级调用各通道；流式时把第一段可见文本转出去。
 *
 * 只有「第一个真正开始出字的通道」拥有可见文本：一旦有增量发出去，
 * 后续降级通道就不再抢屏（否则用户会看到两段不同开头拼在一起），
 * 由最终 done.payload 一次性覆盖。
 */
async function runRewriteChannels(args: {
  prepared: PreparedRewrite;
  llm: HostLlmLike | undefined;
  config: ResolvedConfig;
  /** C04：仅在此授权通道集合内尝试与重试 */
  channels: EffectiveChannelPolicy;
  signal: AbortSignal;
  sink: RewriteSink;
  /** 请求开始时间 + 总预算 */
  deadline: number;
  /** D07：统一剩余/调度/有效预留 */
  reserveMs: number;
  clock: Clock;
  schedule: Schedule;
  /** C09：健康状态按项目隔离 */
  projectId?: string;
}): Promise<{
  finalOutcome: RewriteOutcome;
  failure: FailureReport | undefined;
  poolAttempts: FailureAttempt[];
  retryEvents: RetryEvent[];
  /** 是否已向客户端发出过增量；已出字时不能再做 underMin 重试，避免拼出两段开头。 */
  visibleStarted: boolean;
  /** D10：宿主/直连通道是否属于前序通道失败后的降级切换 */
  channelFallbackReason?: ChannelFallbackReason;
}> {
  const { prepared, llm, config, channels, signal, sink, deadline, projectId, clock, schedule, reserveMs } = args;
  const remainingNow = (): number => remainingModelMs(deadline, reserveMs, clock.now());
  throwIfRouteCancelled(signal);
  const { messages, model, stage, sourceText, constraintText, classification } = prepared;
  const language = classification.language;
  const errors: string[] = [];
  const failureChannels: FailureChannel[] = [];
  const retryEvents: RetryEvent[] = [];
  const onRetry = (event: RetryEvent): void => {
    retryEvents.push(event);
  };
  let outcome: RewriteOutcome | undefined;
  /** D08：ambiguous 立即终止本次动作的全部后续云端切换（候选/全局/宿主/直连）。 */
  let ambiguousTerminal = false;
  /** 只有真正进入授权通道调用/尝试才计数，供 fallbackPolicy=error 与矩阵核对 */
  let authorizedAttempts = 0;
  let deltasStarted = false;
  /** 已发给客户端的正文，用于「已出字后不能重试」的 partial 收尾 */
  let visibleText = '';
  let partialFailure: FailureReport | undefined;
  // D10：记录通道切换来源，供 modelSource.fallbackReason 映射 host_fallback/direct_fallback。
  let profileFailureSeen = false;
  let hostFailureSeen = false;
  let directFailureSeen = false;

  /** 谁先出字谁拥有增量；后续通道只负责兜底结果 */
  const hooksFor = (): { onDelta?: (text: string) => void; onReasoning?: () => void } | undefined => {
    if (!sink.streaming || deltasStarted) return undefined;
    return {
      onDelta: (piece: string) => {
        if (piece.length === 0) return;
        if (!deltasStarted) {
          deltasStarted = true;
          sink.phase('writing');
        }
        visibleText += piece;
        sink.delta(piece);
      },
      onReasoning: () => {
        if (!deltasStarted) sink.phase('thinking');
      },
    };
  };

  /** 流式已出字：保留已出文本，标不完整，不再换通道重试 */
  const settlePartial = (provider: RewriteOutcome['provider'], name: string, modelName: string, detail: string): boolean => {
    if (!deltasStarted || visibleText.trim().length === 0) return false;
    const code = failureCode(detail);
    outcome = {
      text: visibleText.trim(),
      provider,
      profileName: provider === 'profile' ? name : undefined,
      model: modelName,
      partial: true,
      partialCode: code,
    };
    partialFailure = buildFailureReport(
      [{ name, code, hint: explainFailure(code, detail, language).label, detail }],
      language,
    );
    return true;
  };

  // 1) 用户显式选择的配置：这是用户自己挑的服务，优先级最高
  const providerStore = loadProviders();
  const active = activeProfile(providerStore);
  const activeAuthorized = active !== null && isProfileAuthorized(channels, active.id);
  const poolAttempts: FailureAttempt[] = [];
  let poolExhausted = false;
  let poolRetryAt: string | undefined;
  if (active && activeAuthorized) {
    const generate = async (modelName: string, timeoutMs: number, meta?: { thinkingFallback?: boolean }): Promise<string> => {
      const hooks = hooksFor();
      return hooks
        ? await callOpenAiChatStream(
            active.baseURL,
            active.apiKey,
            modelName,
            messages.system,
            messages.user,
            timeoutMs,
            signal,
            hooks,
            meta,
            clock,
            schedule,
          )
        : await callOpenAiChat(
            active.baseURL,
            active.apiKey,
            modelName,
            messages.system,
            messages.user,
            timeoutMs,
            signal,
            meta,
            schedule,
          );
    };
    const allCandidates = modelCandidates(active);
    const candidates = allCandidates.slice(0, MODEL_POOL_MAX_ATTEMPTS);
    const health = readModelHealth();
    const healthNow = clock.now();
    let firstFallbackReason: 'quota' | 'rate' | 'error' | undefined;

    for (let index = 0; index < candidates.length; index += 1) {
      throwIfRouteCancelled(signal);
      if (deltasStarted) break;
      const modelName = candidates[index];
      const entry = findModelHealth(health, active.id, modelName, projectId);
      if (isModelCooling(entry, healthNow)) {
        const status = entry!.status === 'ok' ? 'rate' : entry!.status;
        const code = status === 'quota' ? 'QUOTA_EXCEEDED' : status === 'rate' ? 'HTTP_429' : 'MODEL_NOT_FOUND';
        const hint = status === 'quota' ? explainFailure(code, '', language).label : '模型冷却中';
        poolAttempts.push({ model: modelName, code, hint, health: status, skipped: true, providerId: active.id, providerName: active.name, scope: 'active' });
        failureChannels.push({ name: `${active.name} · ${modelName}`, code, hint, detail: '冷却中，本次未调用' });
        firstFallbackReason ??= status;
        continue;
      }

      const primaryCandidate = modelName === active.model;
      const remaining = remainingNow();
      const budget = primaryCandidate
        ? Math.min(REWRITE_TIMEOUT_MS, remaining)
        : backupTimeoutFor(active, modelName, remaining);
      const plan = thinkingPlanFor(active.baseURL, modelName);
      // 主模型只要还有正预算就试一次；备用候选不足 1s 直接判超时，避免必然失败的调用
      if (budget <= 0 || (!primaryCandidate && budget < 1_000)) {
        poolAttempts.push({ model: modelName, code: 'TIMEOUT', hint: explainFailure('TIMEOUT', '', language).label, providerId: active.id, providerName: active.name, scope: 'active', thinking: plan.mode, timeoutMs: Math.max(0, budget) });
        failureChannels.push({
          name: `${active.name} · ${modelName}`,
          code: 'TIMEOUT',
          hint: explainFailure('TIMEOUT', '', language).label,
          detail: '总预算已用尽',
        });
        break;
      }

      const startedAt = clock.now();
      const attemptMeta: { thinkingFallback?: boolean } = {};
      try {
        authorizedAttempts += 1;
        const generated = await withChannelRetry({
          deadline,
          reserveMs,
          clock,
          schedule,
          attemptLimitMs: budget,
          signal,
          sink,
          enabled: config.values.retryEnabled !== false,
          hasVisibleOutput: () => deltasStarted,
          onRetry,
          attempt: async (timeoutMs) => generate(modelName, timeoutMs, attemptMeta),
        });
        throwIfRouteCancelled(signal);
        await recordModelHealth(active.id, modelName, 'ok', clock.now() - startedAt, undefined, projectId);
        poolAttempts.push({
          model: modelName,
          code: 'OK',
          hint: '调用成功',
          latencyMs: clock.now() - startedAt,
          health: 'ok',
          providerId: active.id,
          providerName: active.name,
          scope: 'active',
          thinking: plan.mode,
          timeoutMs: budget,
          ...(attemptMeta.thinkingFallback ? { thinkingFallback: true } : {}),
        });
        outcome = {
          text: generated,
          provider: 'profile',
          profileName: active.name,
          model: modelName,
          ...(modelName !== active.model
            ? {
                modelFallback: {
                  from: active.model,
                  to: modelName,
                  index: index + 1,
                  poolSize: allCandidates.length,
                  reason: firstFallbackReason ?? 'quota',
                },
              }
            : {}),
        };
        break;
      } catch (error) {
        if (isClientCancelled(signal) || isCancelledError(error) || signal.aborted) throw new CancelledError();
        const detail = failureDetail(error);
        const code = failureCode(detail);
        const disposition = retryDisposition(code, detail);
        if (disposition.class === 'ambiguous') ambiguousTerminal = true;
        const explanation = explainFailure(code, detail, language);
        const healthStatus = healthStatusFor(explanation.primary, code, detail);
        await recordModelHealth(active.id, modelName, healthStatus, clock.now() - startedAt, code, projectId);
        poolAttempts.push({
          model: modelName,
          code,
          hint: explanation.label,
          latencyMs: clock.now() - startedAt,
          health: healthStatus,
          providerId: active.id,
          providerName: active.name,
          scope: 'active',
          thinking: plan.mode,
          timeoutMs: budget,
          ...(attemptMeta.thinkingFallback ? { thinkingFallback: true } : {}),
        });
        failureChannels.push({
          name: `${active.name} · ${modelName}`,
          code,
          hint: explanation.label,
          detail,
        });
        errors.push(`配置「${active.name}」模型 ${modelName} 调用失败：${detail}`);
        firstFallbackReason ??= healthStatus;
        if (settlePartial('profile', active.name, modelName, detail)) break;
        if (disposition.class === 'ambiguous' || deltasStarted) break;
      }
    }

    if (outcome === undefined && partialFailure === undefined) {
      poolExhausted = true;
      if (poolAttempts.length === 0) {
        poolAttempts.push({ model: active.model, code: 'NO_MODEL', hint: '没有可尝试的候选模型' });
        failureChannels.push({ name: active.name, code: 'NO_MODEL', hint: '没有可尝试的候选模型', detail: '' });
      }
      const after = readModelHealth();
      const retryTimes = allCandidates
        .map((modelName) => findModelHealth(after, active.id, modelName, projectId)?.until)
        .filter((value): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value)))
        .sort();
      poolRetryAt = retryTimes[0];
    }
  } else if (!active) {
    const code = 'NO_ACTIVE';
    failureChannels.push({
      name: '配置',
      code,
      hint: explainFailure(code, '', language).label,
      detail: '',
    });
  }
  if (active && activeAuthorized && outcome === undefined && partialFailure === undefined) {
    profileFailureSeen = true;
  }

  // 1.5) 跨 provider 兜底：仅在 active 同 provider 候选全部失败、没出字、没取消、
  // 预算还够一次短调用时触发。默认关闭，顺序由用户在配置页显式选择。
  const globalFallback = providerStore.globalFallback;
  if (
    outcome === undefined &&
    partialFailure === undefined &&
    !deltasStarted &&
    !ambiguousTerminal &&
    poolExhausted &&
    active !== null &&
    activeAuthorized &&
    globalFallback?.enabled === true &&
    globalFallback.order.length > 0 &&
    remainingNow() > 0
  ) {
    const activeCandidates = modelCandidates(active).slice(0, MODEL_POOL_MAX_ATTEMPTS);
    let crossAttempts = 0;
    outer: for (const providerId of globalFallback.order) {
      if (providerId === active.id) continue;
      if (!isProfileAuthorized(channels, providerId)) continue;
      const profile = providerStore.items.find((item) => item.id === providerId);
      if (!profile) continue;
      // 跨 provider 每个只取主模型 + 池首项，避免把一次兜底拖成全量巡检
      for (const modelName of modelCandidates(profile).slice(0, 2)) {
        if (poolAttempts.length >= MODEL_POOL_MAX_ATTEMPTS) break outer;
        throwIfRouteCancelled(signal);
        if (deltasStarted || partialFailure !== undefined) break outer;
        if (remainingNow() <= 0) break outer;
        const health = findModelHealth(readModelHealth(), profile.id, modelName, projectId);
        if (isModelCooling(health, clock.now())) {
          const status = health!.status === 'ok' ? 'rate' : health!.status;
          const code = status === 'quota' ? 'QUOTA_EXCEEDED' : status === 'rate' ? 'HTTP_429' : 'MODEL_NOT_FOUND';
          poolAttempts.push({
            model: modelName,
            code,
            hint: status === 'quota' ? explainFailure(code, '', language).label : '模型冷却中',
            health: status,
            skipped: true,
            providerId: profile.id,
            providerName: profile.name,
            scope: 'global',
          });
          failureChannels.push({
            name: `${profile.name} · ${modelName}`,
            code,
            hint: '模型冷却中，本次未调用',
            detail: '跨配置兜底候选冷却中',
          });
          continue;
        }
        const startedAt = clock.now();
        const remaining = remainingNow();
        const timeoutMs = backupTimeoutFor(profile, modelName, remaining);
        const plan = thinkingPlanFor(profile.baseURL, modelName);
        if (timeoutMs < 1_000) break outer;
        const attemptMeta: { thinkingFallback?: boolean } = {};
        try {
          // 跨 provider 固定非流式、纯文本：不把 response_format 带到第三方
          authorizedAttempts += 1;
          const generated = await callOpenAiChat(
            profile.baseURL,
            profile.apiKey,
            modelName,
            messages.system,
            messages.user,
            timeoutMs,
            signal,
            attemptMeta,
            schedule,
          );
          throwIfRouteCancelled(signal);
          await recordModelHealth(profile.id, modelName, 'ok', clock.now() - startedAt, undefined, projectId);
          crossAttempts += 1;
          poolAttempts.push({
            model: modelName,
            code: 'OK',
            hint: '调用成功',
            latencyMs: clock.now() - startedAt,
            health: 'ok',
            providerId: profile.id,
            providerName: profile.name,
            scope: 'global',
            thinking: plan.mode,
            timeoutMs,
            ...(attemptMeta.thinkingFallback ? { thinkingFallback: true } : {}),
          });
          const sequenceIndex = activeCandidates.length + crossAttempts;
          outcome = {
            text: generated,
            provider: 'profile',
            profileName: profile.name,
            model: modelName,
            modelFallback: {
              from: active.model,
              to: modelName,
              index: sequenceIndex,
              poolSize: activeCandidates.length + crossAttempts,
              reason: firstFallbackReasonForAudit(poolAttempts),
              scope: 'provider',
              fromProviderId: active.id,
              fromProviderName: active.name,
              toProviderId: profile.id,
              toProviderName: profile.name,
            },
          };
          break outer;
        } catch (error) {
          if (isClientCancelled(signal) || isCancelledError(error) || signal.aborted) throw new CancelledError();
          crossAttempts += 1;
          const detail = failureDetail(error);
          const code = failureCode(detail);
          const disposition = retryDisposition(code, detail);
          const explanation = explainFailure(code, detail, language);
          const healthStatus = healthStatusFor(explanation.primary, code, detail);
          await recordModelHealth(profile.id, modelName, healthStatus, clock.now() - startedAt, code, projectId);
          poolAttempts.push({
            model: modelName,
            code,
            hint: explanation.label,
            latencyMs: clock.now() - startedAt,
            health: healthStatus,
            providerId: profile.id,
            providerName: profile.name,
            scope: 'global',
            thinking: plan.mode,
            timeoutMs,
            ...(attemptMeta.thinkingFallback ? { thinkingFallback: true } : {}),
          });
          failureChannels.push({
            name: `${profile.name} · ${modelName}`,
            code,
            hint: explanation.label,
            detail,
          });
          errors.push(`跨配置「${profile.name}」模型 ${modelName} 调用失败：${detail}`);
          if (disposition.class === 'ambiguous') {
            ambiguousTerminal = true;
            break outer;
          }
        }
      }
    }
  }

  // 2) 宿主 llm / 3) 单 key 直连：顺序由 channelOrder 决定，逐级降级不变。
  // 0.29 对照数据：direct 12/12、P50 3.4s；host 10/12、P50 18.6s，默认直连先行。
  const channelOrder = config.values.channelOrder ?? 'own-key-first';
  const usable =
    llm !== undefined &&
    llm !== null &&
    (typeof llm.stream === 'function' || typeof llm.complete === 'function' || typeof llm.chat === 'function');

  const attemptHost = async (): Promise<RewriteOutcome | undefined> => {
    if (!usable) {
      const detail = llm ? '宿主 llm 服务未暴露 stream / complete / chat 任一入口' : '宿主未提供 llm 服务';
      const code = llm ? 'NO_HOST_LLM_ENDPOINT' : 'NO_HOST_LLM';
      errors.push(detail);
      failureChannels.push({
        name: '宿主账号',
        code,
        hint: explainFailure(code, detail, language).label,
        detail,
      });
      return undefined;
    }
    try {
      const remainingBefore = remainingNow();
      if (remainingBefore <= 0) {
        const detail = `总预算 ${Math.round(retryBudgetMs() / 1000)} 秒已用尽`;
        errors.push(detail);
        failureChannels.push({
          name: '宿主账号',
          code: 'TIMEOUT',
          hint: explainFailure('TIMEOUT', detail, language).label,
          detail,
        });
        return undefined;
      }
      authorizedAttempts += 1;
      const generated = await callHostLlm(
        llm,
        messages.system,
        messages.user,
        model,
        () => Math.min(REWRITE_TIMEOUT_MS, remainingNow()),
        signal,
        hooksFor(),
        schedule,
      );
      return { text: generated.text, provider: 'host-llm', model: generated.model };
    } catch (error) {
      if (isClientCancelled(signal) || isCancelledError(error)) throw new CancelledError();
      hostFailureSeen = true;
      const detail = failureDetail(error, 'llm_failed');
      const code = failureCode(detail);
      const disposition = retryDisposition(code, detail);
      if (disposition.class === 'ambiguous') ambiguousTerminal = true;
      errors.push(detail);
      failureChannels.push({
        name: '宿主账号',
        code,
        hint: explainFailure(code, detail, language).label,
        detail,
      });
      return undefined;
    }
  };

  const attemptDirect = async (): Promise<RewriteOutcome | undefined> => {
    const apiKey = readDirectApiKey();
    if (apiKey.length === 0) {
      const detail = '未配置 API key';
      const code = 'NO_KEY';
      errors.push(detail);
      failureChannels.push({
        name: '直连',
        code,
        hint: explainFailure(code, detail, language).label,
        detail,
      });
      return undefined;
    }
    try {
      authorizedAttempts += 1;
      const directModel = model ?? 'deepseek-chat';
      const generated = await withChannelRetry({
        deadline,
        reserveMs,
        clock,
        schedule,
        attemptLimitMs: REWRITE_TIMEOUT_MS,
        signal,
        sink,
        enabled: config.values.retryEnabled !== false,
        hasVisibleOutput: () => deltasStarted,
        onRetry,
        attempt: async (timeoutMs) => {
          const hooks = hooksFor();
          return hooks
            ? await callDeepseekDirectStream(messages.system, messages.user, apiKey, model, timeoutMs, signal, hooks, schedule)
            : await callDeepseekDirect(messages.system, messages.user, apiKey, model, timeoutMs, signal, schedule);
        },
      });
      return { text: generated, provider: 'deepseek-api', model: directModel };
    } catch (error) {
      if (isClientCancelled(signal) || isCancelledError(error)) throw new CancelledError();
      directFailureSeen = true;
      const detail = failureDetail(error);
      const code = failureCode(detail);
      const disposition = retryDisposition(code, detail);
      if (disposition.class === 'ambiguous') ambiguousTerminal = true;
      if (!settlePartial('deepseek-api', '直连', model ?? 'deepseek-chat', detail)) {
        errors.push(`直连失败：${detail}`);
        failureChannels.push({
          name: '直连',
          code,
          hint: explainFailure(code, detail, language).label,
          detail,
        });
      }
      return undefined;
    }
  };

  const configuredOrder = channelOrder === 'own-key-first' ? (['direct', 'host'] as const) : (['host', 'direct'] as const);
  // C04：未授权通道不进入尝试/重试列表，失败也不会跨到未授权通道
  const attempts = configuredOrder
    .filter((kind) => (kind === 'host' ? isHostAuthorized(channels) : isDirectAuthorized(channels)))
    .map((kind) => (kind === 'host' ? attemptHost : attemptDirect));
  if (outcome === undefined && !ambiguousTerminal) {
    // 预算已花完就不再开下一个通道：再开也只会立刻超时，反而把失败拖长
    if (remainingNow() <= 0) {
      if (!failureChannels.some((channel) => channel.code === 'TIMEOUT')) {
        failureChannels.push({
          name: '时间预算',
          code: 'TIMEOUT',
          hint: explainFailure('TIMEOUT', '', language).label,
          detail: `总预算 ${Math.round(retryBudgetMs() / 1000)} 秒已用尽`,
        });
      }
    } else {
      for (const attempt of attempts) {
        throwIfRouteCancelled(signal);
        outcome = await attempt();
        throwIfRouteCancelled(signal);
        if (outcome !== undefined) break;
        if (ambiguousTerminal) break;
        if (remainingNow() <= 0) break;
      }
    }
  }

  let channelFallbackReason: ChannelFallbackReason | undefined;
  if (outcome?.provider === 'host-llm' && (profileFailureSeen || directFailureSeen)) {
    channelFallbackReason = 'host_fallback';
  } else if (outcome?.provider === 'deepseek-api' && (profileFailureSeen || hostFailureSeen)) {
    channelFallbackReason = 'direct_fallback';
  }

  // 3.5) A3 opt-in 硬失败：已有配置、一次都没成功、也没出过字时，不再伪装成本地模板。
  // 没有 active 配置的首次使用不在此列，仍走 4) 的模板，保证空手也能用。
  if (config.values.fallbackPolicy === 'error' &&
    active !== null &&
    authorizedAttempts > 0 &&
    outcome === undefined &&
    !deltasStarted &&
    visibleText.trim().length === 0
  ) {
    throwIfRouteCancelled(signal);
    const hardFailure = buildFailureReport(
      failureChannels.length > 0
        ? failureChannels
        : [{ name: '配置', code: 'NO_CHANNEL', hint: explainFailure('NO_CHANNEL', '', language).label, detail: '' }],
      language,
      { poolExhausted, retryAt: poolRetryAt, attempts: poolAttempts },
    );
    return {
      finalOutcome: { text: '', provider: 'none', fallbackReason: errors.join('；') },
      failure: partialFailure ?? hardFailure,
      poolAttempts,
      retryEvents,
      visibleStarted: deltasStarted,
      ...(channelFallbackReason ? { channelFallbackReason } : {}),
    };
  }

  // 4) 兜底：本地场景模板，保证用户点了就有东西
  // 客户端已经断开时不能再走兜底：否则取消会变成一次模板生成并落盘。
  throwIfRouteCancelled(signal);
  const local = localRewrite(sourceText, classification.intent, language, prepared.decision);
  const localText =
    stage === 'refine' && constraintText.trim().length > 0
      ? constraintText.trim()
      : stage === 'expand' && constraintText.trim().length > 0
        ? `${constraintText.trim()}\n\n${local.text}`
        : local.text;
  const finalOutcome: RewriteOutcome =
    outcome ??
    ({
      ...local,
      text: localText,
      fallbackReason: errors.join('；'),
    } as RewriteOutcome);
  const failure =
    partialFailure ??
    (finalOutcome.provider === 'local-template' || finalOutcome.provider === 'none'
      ? buildFailureReport(
          failureChannels.length > 0
            ? failureChannels
            : [{ name: '本地模板', code: 'NO_CHANNEL', hint: explainFailure('NO_CHANNEL', '', language).label, detail: '' }],
          language,
          { poolExhausted, retryAt: poolRetryAt, attempts: poolAttempts },
        )
      : undefined);

  return {
    finalOutcome,
    failure,
    poolAttempts,
    retryEvents,
    visibleStarted: deltasStarted,
    ...(channelFallbackReason ? { channelFallbackReason } : {}),
  };
}

interface AutoCompressResult {
  status: 'ok' | 'failed' | 'unsupported';
  capChars: number;
  /** 0.46 T2：软目标（300 字档 292）；afterChars ≤ 该值才算真正留出余量 */
  softCapChars?: number;
  /** 是否命中软目标（≤292）；false 时只是没破 300 硬上限 */
  targetMet?: boolean;
  beforeChars: number;
  afterChars: number;
  compressCalls: number;
  reason?: string;
  /** 第一次未通过时的最小失败原因，便于诊断页直接定位 */
  rejectDetail?: string;
  /** 全量锚点覆盖率（报告用） */
  anchorCoverage?: number;
  /** 低上限硬门禁使用的数字/标识符锚点覆盖率 */
  criticalAnchorCoverage?: number;
  /** 0.49 T3：确定性兜底只能删低优先节/省略可省锚点时置 true，不静默降级 */
  shortCapDegraded?: boolean;
}

/** 0.46 T2：300 字档先压到 292，给 8 字余量，P90 才不会顶到 300 外。 */
const AUTO_COMPRESS_TARGET_MARGIN = 8;
/** 0.49 T3：短规格软目标再收紧 20 字，避免模型写足 cap 就收手。 */
const AUTO_COMPRESS_LOWCAP_MARGIN = 20;
const AUTO_COMPRESS_MIN_ANCHOR = 0.8;
const AUTO_COMPRESS_MAX_CALLS = 2;

function autoCompressMeta(args: {
  status: 'ok' | 'failed' | 'unsupported';
  capChars: number;
  softCapChars?: number;
  targetMet?: boolean;
  beforeChars: number;
  afterChars: number;
  compressCalls: number;
  reason?: string;
  rejectDetail?: string;
  anchorCoverage?: number;
  criticalAnchorCoverage?: number;
  shortCapDegraded?: boolean;
}): AutoCompressResult {
  return {
    status: args.status,
    capChars: args.capChars,
    ...(args.softCapChars !== undefined ? { softCapChars: args.softCapChars } : {}),
    ...(args.targetMet !== undefined ? { targetMet: args.targetMet } : {}),
    beforeChars: args.beforeChars,
    afterChars: args.afterChars,
    compressCalls: args.compressCalls,
    ...(args.reason ? { reason: args.reason } : {}),
    ...(args.rejectDetail ? { rejectDetail: args.rejectDetail } : {}),
    ...(args.anchorCoverage !== undefined ? { anchorCoverage: args.anchorCoverage } : {}),
    ...(args.criticalAnchorCoverage !== undefined ? { criticalAnchorCoverage: args.criticalAnchorCoverage } : {}),
    ...(args.shortCapDegraded === true ? { shortCapDegraded: true } : {}),
  };
}

/**
 * refine 的确定性上限：只在正文 > 上限 ×1.1 时，再调一次「同通道同模型」的
 * 压缩专用提示词。压缩不是无脑截断：必须先通过小节 100% + mustKeep 100% +
 * 锚点 ≥80%，否则回退未压缩正文，标 failed。低上限（≤150）只把数字/标识符
 * 当硬门禁，允许一次 cap-first 重试，最后才做确定性删句兜底。
 */
async function compressRefineOutcome(args: {
  prepared: PreparedRewrite;
  outcome: RewriteOutcome;
  deps: PreviewRouteDeps;
  /** C04：压缩也必须回到并只使用已授权通道 */
  channels: EffectiveChannelPolicy;
  signal: AbortSignal;
  deadline: number;
  /** D07：统一时钟/调度/有效预留 */
  clock: Clock;
  schedule: Schedule;
  reserveMs: number;
}): Promise<{ outcome: RewriteOutcome; compression?: AutoCompressResult }> {
  const { prepared, deps, channels, signal, deadline, clock, schedule, reserveMs } = args;
  throwIfRouteCancelled(signal);
  let before = args.outcome;
  const cap = parseCharCap(prepared.text);
  if (
    prepared.stage !== 'refine' ||
    cap === 0 ||
    before.partial === true ||
    before.text.trim().length === 0
  ) {
    return { outcome: before };
  }

  // 0.46 T2：先做一次整词标题还原（`界面：` → `界面与体验：`），
  // 这是确定性修复，不调模型；随后所有长度/锚点判定都基于还原后的正文。
  const schemaTitles = schemaForScene(prepared.scene, prepared.classification.language).sections;
  // 0.53.14：压缩校验的对象是「当前规格的小节」，不是场景骨架。
  // 150 字任务的原规格常是 5 节（目标/结构/风格/边界/交付），generic 骨架是 7 节；
  // 用 schema 校验会把「换成 7 节」判成结构完整。
  const specTitles = specHeadingTitles(prepared.constraintText);
  const titleFallback = specTitles.length > 0 ? specTitles : schemaTitles;
  const initialOutline = parseSpecOutline(before.text, { fallbackTitles: titleFallback });
  const restored = restoreWholeWordTitles(before.text, [...titleFallback, ...initialOutline.titles]);
  if (restored !== before.text) before = { ...before, text: restored };
  const beforeLength = measureSpecLength(before.text, prepared.classification.language);

  // cap 低于 120 时，按小节压到 120/7 ≈ 17 个汉字会先丢掉数字/字段名，再谈
  // 「约束保真」没有意义。直接保留原文并标 unsupported，不调模型、不产生费用。
  if (cap < 120) {
    return {
      outcome: before,
      compression: autoCompressMeta({
        status: 'unsupported',
        capChars: cap,
        beforeChars: beforeLength,
        afterChars: beforeLength,
        compressCalls: 0,
        reason: 'cap_too_short',
      }),
    };
  }

  const lowCap = cap <= 150;
  // 0.49 T3：短规格软目标从 cap-8 收紧到 cap-20（120→100、150→130），
  // 给模型留出 20 字余量；硬上限仍是 cap，不靠调高上限过线。
  const softCap = lowCap
    ? Math.max(20, cap - AUTO_COMPRESS_LOWCAP_MARGIN)
    : Math.max(20, cap - AUTO_COMPRESS_TARGET_MARGIN);
  const baselineText = prepared.constraintText.trim().length > 0 ? prepared.constraintText : before.text;
  const baselineAnchorCoverage = anchorCoverage(baselineText, before.text);
  const beforeCriticalCoverage = anchorCoverageFor(baselineText, before.text, ['number', 'identifier']).coverage;
  // 0.37 的 120 字失败不是「超限」，而是 119 字时 anchor 只有 0.73：
  // 结果没超上限，但压缩把标识符删了。低上限下 anchor 不足也要再压一次，
  // 用同一套约束门禁把它修回来。
  // 0.45：300 字主路径同样在 anchor <0.8 时触发一次修复；
  // 0.46：长度触发门槛从 1.1×cap（330）收紧到软目标 292，
  // 否则 301–330 的样本根本不会进压缩，P90 的尾巴全落在这里。
  const anchorRepair = lowCap
    ? beforeCriticalCoverage < AUTO_COMPRESS_MIN_ANCHOR
    : baselineAnchorCoverage.coverage < AUTO_COMPRESS_MIN_ANCHOR;
  const overLimit = beforeLength > softCap;
  if (!anchorRepair && !overLimit) {
    return { outcome: before };
  }

  const fail = (
    reason: string,
    calls = 0,
    detail?: string,
    anchor?: number,
    critical?: number,
  ): { outcome: RewriteOutcome; compression: AutoCompressResult } => ({
    outcome: before,
    compression: autoCompressMeta({
      status: 'failed',
      capChars: cap,
      softCapChars: softCap,
      targetMet: false,
      beforeChars: beforeLength,
      afterChars: beforeLength,
      compressCalls: calls,
      reason,
      ...(detail ? { rejectDetail: detail } : {}),
      ...(anchor !== undefined ? { anchorCoverage: anchor } : {}),
      ...(critical !== undefined ? { criticalAnchorCoverage: critical } : {}),
    }),
  });

  const remaining = remainingModelMs(deadline, reserveMs, clock.now());
  if (remaining < 5_000) return fail('compress_budget_exhausted');
  if (isClientCancelled(signal)) throw new CancelledError();

  // 模型偶尔会多写一个「需要你提供」小节。压缩时如果只保护当前规格标题，
  // 这个额外标题会被当正文删掉，随后 judgeRefine 又会判 missing_sections；
  // 这里把 before 的实际小标题也纳入保护，正文仍可删。
  const trimOutline = parseSpecOutline(before.text, { fallbackTitles: titleFallback });
  const trimTitles = [...new Set([...titleFallback, ...trimOutline.titles])];
  const sectionCount = specTitles.length > 0 ? specTitles.length : trimOutline.titles.length || schemaTitles.length;
  // 0.46 T2：整词锚点只对「本次规格里真实存在的标题」要求 100%，
  // 避免把 schema 里没出现的小节变成新的硬约束。
  const titleAnchors = sectionTitleAnchors(
    specTitles.length > 0 ? specTitles : trimOutline.titles.length > 0 ? trimOutline.titles : schemaTitles,
  );
  // 交付形态不是 schema 小节（写法是「交付形态：成品」行内式），但它是成品的硬事实；
  // 只在这个规格本身有这一行时才要求整词保留，避免把别的场景变成新硬约束。
  const deliveryAnchor =
    prepared.classification.language === 'en'
      ? /delivery\s*form/i.test(before.text)
        ? 'Delivery form'
        : ''
      : before.text.includes('交付形态')
        ? '交付形态'
        : '';
  const wholeWordAnchors = deliveryAnchor === '' ? titleAnchors : [...titleAnchors, deliveryAnchor];
  const allAnchors = extractConstraintAnchors(baselineText);
  const criticalAnchors = allAnchors.filter((anchor) => anchor.kind === 'number' || anchor.kind === 'identifier');
  // 120/150 的低上限只要求数字/字段名；引号短语保留在全量报告里，不逼模型塞回去。
  const promptAnchors = [
    ...(lowCap ? criticalAnchors : allAnchors).map((anchor) => anchor.value),
    ...(lowCap ? [] : wholeWordAnchors),
  ];
  // 0.49 T3：短规格把关键锚点拆成 mustKeep / optional，提示词只说「只允许从
  // optional 里省」，数字、字段名、命令与【待补充】项全部进 mustKeep。
  const prioritizedAnchors = lowCap ? prioritizeCriticalAnchors(allAnchors, AUTO_COMPRESS_MIN_ANCHOR) : null;
  const anchorOptions = prioritizedAnchors
    ? {
        mustKeepAnchors: prioritizedAnchors.mustKeep,
        optionalAnchors: prioritizedAnchors.optional,
        // 0.50 T1：只有低上限需要「锚点放回哪一节」；300 字保持旧提示词。
        anchorHints: anchorSectionHints(baselineText, prioritizedAnchors.mustKeep, trimTitles),
      }
    : {};
  const messages = buildCompressMessages(
    before.text,
    softCap,
    prepared.classification.language,
    sectionCount,
    promptAnchors,
    false,
    cap,
    anchorOptions,
  );
  const capFirstMessages = lowCap
    ? buildCompressMessages(
        before.text,
        cap,
        prepared.classification.language,
        sectionCount,
        promptAnchors,
        true,
        cap,
        anchorOptions,
      )
    : null;

  type Attempt = {
    text: string;
    verdict: ReturnType<typeof judgeRefine>;
    anchorCoverage: number;
    criticalCoverage: number;
    length: number;
    rejectDetail?: string;
  };

  const evaluate = (raw: string): Attempt => {
    // 压缩模型也可能把「界面与体验」写成「界面」；先确定性还原整词，再判结构与长度。
    const text = restoreWholeWordTitles(dedupeDeliveryFormLines(String(raw ?? '').trim()), trimTitles);
    const verdict = judgeRefine({
      // 0.53.14：结构基线与锚点统一用「当前规格」，不用第一遍输出；
      // 否则第一遍已经把 5 节写成 7 节时，压缩会把 7 节当基准放过。
      baselineText,
      resultText: text,
      // 压缩只复核结构/约束；篇幅由 candidate.length 自己判，不借用旧指令的降幅门槛
      expectation: {
        kind: 'shorten',
        instruction: `压缩到 ${cap} 字内`,
        minCharDropPct: 0,
        capChars: cap,
        capTolerancePct: 100,
        lengthUnit: prepared.classification.language === 'en' ? 'chars' : 'hanzi',
      },
      fallbackTitles: titleFallback,
    });
    const anchorCoverageValue = anchorCoverageFor(baselineText, text).coverage;
    const criticalCoverageValue = anchorCoverageFor(baselineText, text, ['number', 'identifier']).coverage;
    const missingWords = lowCap ? [] : missingSectionTitleAnchors(text, wholeWordAnchors);
    let rejectDetail: string | undefined;
    if (text.trim().length === 0) rejectDetail = 'empty_result';
    else if (verdict.missingSections.length > 0) rejectDetail = `missing_sections:${verdict.missingSections.join('/')}`;
    else if (verdict.mustKeepHit < 1) rejectDetail = `must_keep:${verdict.mustKeepMissing.join('/')}`;
    else if (verdict.todoCount > 5) rejectDetail = `todo_count:${verdict.todoCount}`;
    else if (missingWords.length > 0) rejectDetail = `anchor_word:${missingWords.join('/')}`;
    else if (lowCap && criticalCoverageValue < AUTO_COMPRESS_MIN_ANCHOR) {
      rejectDetail = `critical_anchor:${anchorCoverageFor(baselineText, text, ['number', 'identifier']).missing.join('/')}`;
    } else if (!lowCap && anchorCoverageValue < AUTO_COMPRESS_MIN_ANCHOR) {
      rejectDetail = `anchor:${anchorCoverageFor(baselineText, text).missing.join('/')}`;
    }
    return {
      text,
      verdict,
      anchorCoverage: anchorCoverageValue,
      criticalCoverage: criticalCoverageValue,
      length: measureSpecLength(text, prepared.classification.language),
      ...(rejectDetail ? { rejectDetail } : {}),
    };
  };

  const ok = (attempt: Attempt, calls: number, degraded = false): { outcome: RewriteOutcome; compression: AutoCompressResult } => ({
    outcome: { ...before, text: attempt.text },
    compression: autoCompressMeta({
      status: 'ok',
      capChars: cap,
      softCapChars: softCap,
      targetMet: attempt.length <= softCap,
      beforeChars: beforeLength,
      afterChars: attempt.length,
      compressCalls: calls,
      anchorCoverage: attempt.anchorCoverage,
      criticalAnchorCoverage: attempt.criticalCoverage,
      ...(degraded ? { shortCapDegraded: true } : {}),
    }),
  });

  const request = async (payload: { system: string; user: string }): Promise<string> => {
    throwIfRouteCancelled(signal);
    const timeoutMs = Math.min(REWRITE_TIMEOUT_MS, remainingModelMs(deadline, reserveMs, clock.now()));
    if (timeoutMs <= 0) throw new RewriteTimeoutError(0);
    if (before.provider === 'profile') {
      const store = loadProviders();
      // 跨 provider 成功时 active 可能还在冷却；压缩必须回到产出正文的那个 provider
      if (before.modelFallback?.scope === 'provider') {
        const target = store.items.find((item) => item.id === before.modelFallback?.toProviderId);
        if (!target || !isProfileAuthorized(channels, target.id) || (before.profileName !== undefined && target.name !== before.profileName)) {
          throw new Error('compress_channel_mismatch');
        }
        const targetTimeout = modelTimeoutFor(target, before.modelFallback.to, remainingModelMs(deadline, reserveMs, clock.now()));
        if (targetTimeout <= 0) throw new RewriteTimeoutError(0);
        return callOpenAiChat(
          target.baseURL,
          target.apiKey,
          before.modelFallback.to,
          payload.system,
          payload.user,
          targetTimeout,
          signal,
          undefined,
          schedule,
        );
      }
      const active = activeProfile(store);
      const effectiveModel =
        before.modelFallback && before.model === before.modelFallback.to
          ? before.modelFallback.to
          : (before.model ?? active?.model);
      if (
        !active ||
        !isProfileAuthorized(channels, active.id) ||
        (before.profileName !== undefined && active.name !== before.profileName) ||
        (before.model !== undefined &&
          active.model !== before.model &&
          !(before.modelFallback && before.modelFallback.to === before.model && before.modelFallback.from === active.model))
      ) {
        throw new Error('compress_channel_mismatch');
      }
      const activeTimeout = modelTimeoutFor(
        active,
        effectiveModel ?? active.model,
        remainingModelMs(deadline, reserveMs, clock.now()),
      );
      if (activeTimeout <= 0) throw new RewriteTimeoutError(0);
      return callOpenAiChat(
        active.baseURL,
        active.apiKey,
        effectiveModel ?? active.model,
        payload.system,
        payload.user,
        activeTimeout,
        signal,
        undefined,
        schedule,
      );
    }
    if (before.provider === 'host-llm') {
      if (!isHostAuthorized(channels)) throw new Error('compress_channel_unavailable');
      const llm = deps.llm as HostLlmLike | undefined;
      const usable =
        llm !== undefined &&
        llm !== null &&
        (typeof llm.stream === 'function' || typeof llm.complete === 'function' || typeof llm.chat === 'function');
      if (!usable) throw new Error('compress_channel_unavailable');
      const generated = await callHostLlm(
        llm,
        payload.system,
        payload.user,
        before.model ?? prepared.model,
        () => Math.min(REWRITE_TIMEOUT_MS, remainingModelMs(deadline, reserveMs, clock.now())),
        signal,
        undefined,
        schedule,
      );
      return generated.text;
    }
    if (before.provider === 'deepseek-api') {
      if (!isDirectAuthorized(channels)) throw new Error('compress_channel_unavailable');
      const apiKey = readDirectApiKey();
      if (apiKey.length === 0) throw new Error('compress_channel_unavailable');
      return callDeepseekDirect(
        payload.system,
        payload.user,
        apiKey,
        before.model ?? prepared.model,
        timeoutMs,
        signal,
        schedule,
      );
    }
    throw new Error('compress_no_model');
  };

  let calls = 0;
  let first: Attempt;
  try {
    const candidate = await request(messages);
    calls = 1;
    throwIfRouteCancelled(signal);
    first = evaluate(candidate);
  } catch (error) {
    if (isClientCancelled(signal) || isCancelledError(error) || signal.aborted) throw new CancelledError();
    const code = String((error as Error)?.message ?? '');
    if (code === 'compress_channel_mismatch' || code === 'compress_channel_unavailable' || code === 'compress_no_model') {
      // 0.46 T2：压缩模型不可用（额度耗尽/通道切换/未配置）时，不能让超限正文原样放行。
      // 确定性 trim 不调模型，仍按软目标 → 硬上限的顺序试；删不动才显式失败。
      for (const candidate of [
        { text: before.text, degraded: false },
        ...(!lowCap && baselineText !== before.text ? [{ text: baselineText, degraded: true }] : []),
      ]) {
        for (const candidateCap of [...new Set([softCap, cap])]) {
          const trimmed = trimSpecToCap(
            candidate.text,
            candidateCap,
            prepared.classification.language,
            (lowCap ? criticalAnchors : allAnchors).map((anchor) => anchor.value),
            trimTitles,
          );
          if (!trimmed) continue;
          const afterTrim = evaluate(trimmed.text);
          if (!afterTrim.rejectDetail && afterTrim.length <= candidateCap) {
            return ok(afterTrim, calls, candidate.degraded);
          }
        }
      }
      return fail(code, calls);
    }
    return fail(failureCode(code || 'unknown'), calls);
  }

  const settle = (
    attempt: Attempt,
    attemptCalls: number,
  ): { outcome: RewriteOutcome; compression: AutoCompressResult } | undefined => {
    // 0.50 T1：只在第二次压缩之后补锚点；第一次仍要先让模型按 0k 定向修复，
    // 否则会把占位符版本直接放行，跳过本该发生的第二次请求。
    if (lowCap && attemptCalls >= 2) {
      for (const source of [attempt.text, before.text]) {
        const missing = anchorCoverageFor(baselineText, source).missing;
        if (missing.length === 0) continue;
        const repaired = `${source.replace(/\s+$/, '')}\n补充：${missing.join('、')}。`;
        const afterRepair = evaluate(repaired);
        if (!afterRepair.rejectDetail && afterRepair.length <= cap) {
          return ok(afterRepair, attemptCalls);
        }
      }
    }
    // 压缩模型可能交回一段比原文更难删的候选，也可能直接丢小节/约束。
    // 只要原文本身还能确定性压到上限，就不能把原文直接判死；候选不合格时只试原文。
    // 0.49 T3：低上限也允许用完整基线做最后一次确定性删句（保留关键锚点、
    // 删低优先节），但要显式标 shortCapDegraded，不能静默冒充模型压缩。
    const candidates: Array<{ text: string; degraded: boolean }> = [];
    if (!attempt.rejectDetail) candidates.push({ text: attempt.text, degraded: false });
    if (before.text !== attempt.text) candidates.push({ text: before.text, degraded: false });
    // 0.49 T3：300 字主路径允许退到完整基线做确定性删句；短规格不走这条路——
    // 120/150 从 900 字基线硬删只会留下断句和空小节，宁可显式 cap_unreachable。
    if (!lowCap && baselineText !== before.text && baselineText !== attempt.text) {
      candidates.push({ text: baselineText, degraded: true });
    }
    for (const candidate of candidates) {
      // 先压软目标（300→292、120→100、150→130）；确实压不到时再退到硬上限。
      const caps = [...new Set([softCap, cap])];
      for (const candidateCap of caps) {
        const trimmed = trimSpecToCap(
          candidate.text,
          candidateCap,
          prepared.classification.language,
          (lowCap ? criticalAnchors : allAnchors).map((anchor) => anchor.value),
          trimTitles,
        );
        if (!trimmed) continue;
        const afterTrim = evaluate(trimmed.text);
        if (!afterTrim.rejectDetail && afterTrim.length <= candidateCap) {
          return ok(afterTrim, attemptCalls, candidate.degraded);
        }
      }
    }
    if (!lowCap) {
      // 300 字主路径也必须给确定性兜底一次机会；确实删不下去时显式失败，
      // 不返回超限文本冒充成功，也不静默截断。
      return fail('cap_failed', attemptCalls, 'trim_impossible', attempt.anchorCoverage, attempt.criticalCoverage);
    }
    return undefined;
  };

  const settledFirst = settle(first, 1);
  if (settledFirst) return settledFirst;
  if (!lowCap) {
    return fail('cap_failed', 1, first.rejectDetail, first.anchorCoverage, first.criticalCoverage);
  }

  // 低上限：第一次失败后做一次 cap-first（不是普通重试），仍然失败才承认 cap_unreachable。
  if (remainingModelMs(deadline, reserveMs, clock.now()) < 1_000) {
    return fail('cap_unreachable', 1, first.rejectDetail, first.anchorCoverage, first.criticalCoverage);
  }
  if (!capFirstMessages || calls >= AUTO_COMPRESS_MAX_CALLS) {
    return fail('cap_unreachable', calls, first.rejectDetail, first.anchorCoverage, first.criticalCoverage);
  }
  // 0.49 T3：第二次压缩带上「上一版缺了哪些锚点」，让模型定向补回，
  // 而不是把同一份提示词原样重发（0.48 的 10 次压缩只成功 1 次）。
  const repairMissing = lowCap
    ? anchorCoverageFor(baselineText, first.text, ['number', 'identifier']).missing
    : [];
  const capFirstRepair =
    capFirstMessages && repairMissing.length > 0
      ? {
          system: `${capFirstMessages.system}\n0k. 上一版缺少这些锚点，必须逐字补回：${repairMissing.join('、')}；补回后全文仍须 ≤ ${cap} 个汉字，宁可删解释句。`,
          user: capFirstMessages.user,
        }
      : capFirstMessages;
  let second: Attempt;
  try {
    const candidate = await request(capFirstRepair);
    calls += 1;
    throwIfRouteCancelled(signal);
    second = evaluate(candidate);
  } catch (error) {
    if (isClientCancelled(signal) || isCancelledError(error) || signal.aborted) throw new CancelledError();
    return fail('cap_unreachable', calls, first.rejectDetail, first.anchorCoverage, first.criticalCoverage);
  }
  const settledSecond = settle(second, calls);
  if (settledSecond) return settledSecond;
  // 0.49 T3：两次都达不到锚点门槛时，至少不能再把超限正文原样放行。
  // 最后做一次「只保上限」的确定性删句（允许牺牲锚点），显式标 shortCapDegraded；
  // 这样 120/150 模式不会返回 177 字冒充完成，质量降级由标记和诊断卡暴露。
  for (const source of [second.text, first.text]) {
    const trimmed = trimSpecToCap(
      source,
      cap,
      prepared.classification.language,
      [],
      trimTitles,
    );
    if (!trimmed) continue;
    const length = measureSpecLength(trimmed.text, prepared.classification.language);
    if (length > cap) continue;
    return ok(
      {
        text: trimmed.text,
        verdict: second.verdict,
        anchorCoverage: anchorCoverageFor(baselineText, trimmed.text).coverage,
        criticalCoverage: anchorCoverageFor(baselineText, trimmed.text, ['number', 'identifier']).coverage,
        length,
      },
      calls,
      true,
    );
  }
  return fail('cap_unreachable', calls, second.rejectDetail, second.anchorCoverage, second.criticalCoverage);
}

/** 0.53.24：expand 形态下限的一次定向重试记录；第二次仍不足时按失败返回。 */
interface UnderMinRetryInfo {
  attempted: boolean;
  firstHanzi: number;
  secondHanzi: number | null;
  minChars: number;
  recovered: boolean;
}

function modelSourceKindFromProvider(provider: RewriteOutcome['provider']): ResultModelSource['source'] {
  if (provider === 'profile') return 'profile';
  if (provider === 'host-llm') return 'host';
  if (provider === 'deepseek-api') return 'direct';
  if (provider === 'local-template') return 'local';
  return 'none';
}

function resolveModelSourceRequestedModel(args: {
  finalOutcome: RewriteOutcome;
  preparedModel?: string;
  requestedProfileModel?: string;
}): string {
  const preparedModel = typeof args.preparedModel === 'string' ? args.preparedModel.trim() : '';
  const profileModel = typeof args.requestedProfileModel === 'string' ? args.requestedProfileModel.trim() : '';
  const provider = args.finalOutcome.provider;
  if (provider === 'profile') {
    if (profileModel.length > 0) return profileModel;
    const fallback = args.finalOutcome.modelFallback;
    const from = fallback && typeof fallback.from === 'string' ? fallback.from.trim() : '';
    if (from.length > 0) return from;
    return String(args.finalOutcome.model ?? '').trim();
  }
  if (provider === 'deepseek-api') {
    return preparedModel.length > 0 ? preparedModel : 'deepseek-chat';
  }
  if (provider === 'host-llm') {
    return preparedModel;
  }
  // local-template / none：配置仍存在时保留已配置主模型，否则回退到本次配置/空串。
  if (profileModel.length > 0) return profileModel;
  return preparedModel;
}

function resolveModelSourceFallbackReason(
  finalOutcome: RewriteOutcome,
  channelFallbackReason?: ChannelFallbackReason,
): ResultModelSource['fallbackReason'] {
  const fallback = finalOutcome.modelFallback;
  if (fallback && typeof fallback === 'object') {
    const scope = (fallback as { scope?: unknown }).scope;
    if (scope === 'provider' || scope === 'global' || scope === 'global_fallback') return 'global_fallback';
    if (scope === 'host' || scope === 'host_fallback') return 'host_fallback';
    if (scope === 'direct' || scope === 'direct_fallback') return 'direct_fallback';
    if (scope === 'local' || scope === 'local_fallback') return 'local_fallback';
    const reason = (fallback as { reason?: unknown }).reason;
    if (reason === 'quota' || reason === 'rate' || reason === 'error' || reason === 'auth') return reason;
    return 'error';
  }
  if (channelFallbackReason === 'host_fallback' || channelFallbackReason === 'direct_fallback') {
    return channelFallbackReason;
  }
  if (finalOutcome.provider === 'local-template') {
    // local_refine 的确定性格式改写不是失败降级；其余本地模板兜底映射 local_fallback。
    if (finalOutcome.fallbackReason === 'local_format_only') return null;
    return 'local_fallback';
  }
  return null;
}

/** D10：统一计算 modelSource；所有字段只含安全枚举/模型名/非负整数。 */
function buildRewriteModelSource(args: {
  preparedModel?: string;
  finalOutcome: RewriteOutcome;
  durationMs: number;
  poolAttempts?: FailureAttempt[];
  compression?: AutoCompressResult;
  underMinFailure?: UnderMinRetryInfo;
  requestedProfileModel?: string;
  channelFallbackReason?: ChannelFallbackReason;
}): ResultModelSource {
  const source = modelSourceKindFromProvider(args.finalOutcome.provider);
  const requestedModel = resolveModelSourceRequestedModel({
    finalOutcome: args.finalOutcome,
    preparedModel: args.preparedModel,
    requestedProfileModel: args.requestedProfileModel,
  });
  const actualModel =
    args.finalOutcome.provider === 'local-template' || args.finalOutcome.provider === 'none'
      ? ''
      : String(args.finalOutcome.model ?? args.preparedModel ?? '').trim();
  const fallbackReason = resolveModelSourceFallbackReason(args.finalOutcome, args.channelFallbackReason);
  const rawDuration = Number.isFinite(args.durationMs) ? args.durationMs : 0;
  const durationMs = Math.max(0, Math.round(rawDuration));
  let generationMs = 0;
  if (actualModel.length > 0 && source !== 'local' && source !== 'none' && args.finalOutcome.partial !== true) {
    if (source === 'profile') {
      const attempts = Array.isArray(args.poolAttempts) ? args.poolAttempts : [];
      for (let index = attempts.length - 1; index >= 0; index -= 1) {
        const attempt = attempts[index];
        if (
          attempt &&
          attempt.code === 'OK' &&
          attempt.skipped !== true &&
          typeof attempt.latencyMs === 'number' &&
          Number.isFinite(attempt.latencyMs) &&
          attempt.latencyMs >= 0
        ) {
          generationMs = Math.round(attempt.latencyMs);
          break;
        }
      }
    } else {
      // host/direct 没有单步分段耗时：按端到端口径记 generationMs，fallbackMs 为 0。
      generationMs = durationMs;
    }
  }
  const fallbackMs = Math.max(0, durationMs - generationMs);
  const strictSample =
    source === 'profile' &&
    args.finalOutcome.provider === 'profile' &&
    requestedModel.length > 0 &&
    actualModel === requestedModel &&
    !args.finalOutcome.modelFallback &&
    args.finalOutcome.partial !== true &&
    args.compression?.shortCapDegraded !== true &&
    args.underMinFailure === undefined;
  return {
    requestedModel,
    actualModel,
    source,
    fallbackReason,
    durationMs,
    generationMs,
    fallbackMs,
    strictSample,
    verified: true,
  };
}

/**
 * 生成后处理：分节所需的问题清单、档位说明、诊断状态、落盘与响应体。
 * 取消时抛 CancelledError：两条端点都不得写出半截状态。
 */
function finalizeRewrite(args: {
  prepared: PreparedRewrite;
  finalOutcome: RewriteOutcome;
  failure: FailureReport | undefined;
  poolAttempts?: FailureAttempt[];
  retryEvents?: RetryEvent[];
  compression?: AutoCompressResult;
  underMinFailure?: UnderMinRetryInfo;
  version: string;
  started: number;
  signal: AbortSignal;
  /** D07：耗时/ID 使用注入 clock */
  clock?: Clock;
  setLastRewrite: (info: LastRewriteInfo) => void;
  setLastFailure: (info: LastFailureInfo) => void;
  /** C07/C09：归属与留存门控 */
  sessionId?: string;
  projectId?: string;
  traced?: boolean;
  persistenceEnabled?: boolean;
  /** D05：请求绑定的 id/hash（可选，只透传到响应与 results） */
  binding?: RewriteOutcomeExtra;
  /** C08：请求开始时捕获的清理代际；落盘/写内存前失配则跳过 */
  cleanupEpoch?: number;
  cleanupEpochCurrent?: (epoch: number | undefined) => boolean;
  /** D10：本次请求开始时配置的 profile 主模型与通道降级来源 */
  requestedProfileModel?: string;
  channelFallbackReason?: ChannelFallbackReason;
}): Record<string, unknown> {
  const { prepared, finalOutcome, failure, poolAttempts, retryEvents, compression, underMinFailure, version, started, signal } = args;
  const clock = args.clock ?? systemClock;
  // D09：写盘前 finalize 再确认取消；取消后 results/history/audit/idempotency/cache/lastRewrite 均 0 新增。
  throwIfRouteCancelled(signal);
  const retries = retryEvents?.length ?? 0;
  const retryCodes = [...new Set((retryEvents ?? []).map((event) => event.code))];
  const { stage, requestedTier, classification, scene, model } = prepared;
  // 0.53.22：expand 出口先做确定性硬化；normalize / trim 的失败都要在响应里显式可见。
  const hardened =
    stage === 'expand' && finalOutcome.provider !== 'none'
      ? hardenExpandOutput(
          finalOutcome.text,
          prepared.sourceText,
          prepared.constraintText,
          scene,
          classification.language,
          { decision: prepared.decision },
        )
      : null;
  const finalText = hardened?.text ?? finalOutcome.text;
  // E5a（E06）：ad_review 最终候选必须先通过金额/百分比/阈值支持性校验；失败直接阻断，不落盘、不返回可接受改写。
  let finalAdReview = prepared.adReview;
  if (finalAdReview && prepared.adReviewInput !== undefined && finalOutcome.provider !== 'none') {
    const guarded = withCandidateNumericGuard(finalAdReview, finalText, prepared.adReviewInput);
    if (!guarded.numericGuard.passed) {
      throw new Error('ad_review_numeric_unsupported');
    }
    finalAdReview = guarded;
  }
  // E5b（E07）：listing_fact_check 最终候选必须通过三态/追溯/属性单位/禁用表达校验；失败直接阻断，不落盘、不返回违规候选。
  let finalListingFactCheck = prepared.listingFactCheck;
  if (finalListingFactCheck && prepared.listingFactCheckInput !== undefined) {
    const checked = withListingFactCandidateCheck(
      finalListingFactCheck,
      finalText,
      prepared.listingFactCheckInput,
    );
    if (!checked.candidateCheck.passed) {
      throw new Error('listing_fact_unsupported');
    }
    finalListingFactCheck = checked;
  }
  // E5c（E08）：buyer_reply_boundary 最终候选必须通过可讨论/禁承诺/事实/词数/语言校验；失败直接阻断，不落盘、不返回违规候选。
  let finalBuyerReplyBoundary = prepared.buyerReplyBoundary;
  if (finalBuyerReplyBoundary && prepared.buyerReplyBoundaryInput !== undefined) {
    const checked = withBuyerReplyCandidateCheck(
      finalBuyerReplyBoundary,
      finalText,
      prepared.buyerReplyBoundaryInput,
    );
    if (!checked.candidateCheck.passed) {
      throw new Error('buyer_reply_unsupported');
    }
    finalBuyerReplyBoundary = checked;
  }
  // B10：最终交付出口统一逐项比对约束；裁剪/流合并/回退/编辑后都在这里重算
  const deliveryCheckRaw =
    hardened?.deliveryCheck ??
    checkDeliveryConstraints({
      sourceText: prepared.sourceText,
      finalText,
      decision: prepared.decision,
    });
  // D02：固定顺序汇总四类内容失败/裁剪问题；旧 deliveryCheck 旧字段语义不变，只附加可选报告字段。
  const collectedIssues: ContentIssue[] = [...(hardened?.issues ?? [])];
  const compressionFailed = compression?.status === 'failed';
  if (compressionFailed && compression) {
    if (
      compression.afterChars > compression.capChars ||
      compression.reason === 'cap_failed' ||
      compression.rejectDetail === 'trim_impossible'
    ) {
      collectedIssues.push({
        code: 'length_overflow',
        severity: 'error',
        details: {
          kind: safeOutcomeCode(compression.rejectDetail ?? compression.reason ?? 'refine_compress', 'refine_compress'),
          cap: compression.capChars,
          actual: compression.afterChars,
        },
      });
    }
    collectedIssues.push({
      code: 'trim_complete_failed',
      severity: 'error',
      details: {
        kind: safeOutcomeCode(compression.rejectDetail ?? compression.reason ?? 'refine_compress', 'refine_compress'),
        cap: compression.capChars,
        actual: compression.afterChars,
      },
    });
  }
  const finalBytes = Buffer.byteLength(finalText, 'utf8');
  const overResultLimit = finalBytes > RESULT_TEXT_LIMIT;
  if (overResultLimit) {
    collectedIssues.push({
      code: 'length_overflow',
      severity: 'error',
      details: { kind: 'result_too_large', cap: RESULT_TEXT_LIMIT, actual: finalBytes },
    });
  }
  const contentIssues = sortContentIssues(collectedIssues);
  const hasContentError = contentIssues.some((issue) => issue.severity === 'error');
  const hasContentWarning = contentIssues.some((issue) => issue.severity === 'warning');
  const contentErrorCodes = contentIssues.filter((issue) => issue.severity === 'error').map((issue) => issue.code);
  const retained = hardened?.retained ?? deliveryCheckRaw.retained;
  const deliveryCheck =
    contentIssues.length > 0 || retained
      ? {
          ...deliveryCheckRaw,
          ...(contentIssues.length > 0 ? { contentIssues } : {}),
          ...(retained ? { retained } : {}),
        }
      : deliveryCheckRaw;
  // D03：refine 逐条复验并生成 delta（只进响应/results；旧记录无 delta 则保持 undefined）。
  const refineDelta =
    prepared.stage === 'refine' && prepared.refinePlan
      ? finalizeRefinePlan(prepared.refinePlan, finalText, {
          modelPath: !prepared.refinePlan.allLocalApplied,
        }).delta
      : undefined;
  const changeOriginal = prepared.stage === 'refine' ? prepared.refineBaseText ?? prepared.constraintText : prepared.text;
  const questionBundle = normalizeRewriteQuestions(finalText, scene, {
    decision: prepared.decision,
  });
  // B08：先问真正改变结论的项，默认最多 2 条；其余作为默认假设保留
  const shownQuestions = primaryQuestions(questionBundle.questions, 2);
  // 显式扩写不再按“短输入”降档：用户已经点了详细，轻改会让两段式失去意义。
  // provider=local-template 仍由 provider 字段单独说明，不伪装成模型输出。
  const explicitDetail = stage === 'expand' || stage === 'refine';
  const fallbackDowngrade =
    !explicitDetail && finalOutcome.provider === 'local-template' && classification.tier === 'deep'
      ? ['rewrite_fallback_local']
      : [];
  const appliedTier: Tier = explicitDetail
    ? 'deep'
    : finalOutcome.provider === 'local-template' && classification.tier === 'deep'
      ? 'standard'
      : classification.tier;
  const durationMs = clock.now() - started;
  const finishedAt = new Date(clock.now()).toISOString();
  const modelSource = buildRewriteModelSource({
    preparedModel: model,
    finalOutcome,
    durationMs,
    poolAttempts,
    compression,
    underMinFailure,
    requestedProfileModel: args.requestedProfileModel,
    channelFallbackReason: args.channelFallbackReason,
  });
  // 0.53.27 P0-1：响应与落盘记录都带同一份构建指纹
  const build = buildFingerprint();
  const cleanupStale = args.cleanupEpochCurrent ? !args.cleanupEpochCurrent(args.cleanupEpoch) : false;
  const persistAllowed = args.persistenceEnabled !== false && args.traced !== true && !cleanupStale;
  // 只有第二段扩写与 refine 进入“改写结果”；第一段另由 /constraints 写入。
  // 直接 /rewrite 的 raw 路径是预览能力，不落盘，避免把半成品当成历史结果。
  // refine 按计划新增一条 stage=expand 记录，不覆盖原结果；partial 不落盘。
  const resultId = `rw-${clock.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const persistEligible =
    (stage === 'expand' || stage === 'refine') &&
    !finalOutcome.partial &&
    finalOutcome.provider !== 'none' &&
    underMinFailure === undefined;
  const willAttemptPersist = persistEligible && persistAllowed;

  const hardContentFailure =
    hasContentError &&
    (compressionFailed === true ||
      contentIssues.some(
        (issue) =>
          issue.severity === 'error' &&
          (issue.code === 'required_sections_missing' ||
            issue.code === 'trim_complete_failed' ||
            (issue.code === 'length_overflow' && issue.details?.kind !== 'result_too_large')),
      ));
  const terminalForOutcome = (): OutcomeGenerationTerminal => {
    if (finalOutcome.partial) return 'partial';
    if (underMinFailure !== undefined || finalOutcome.provider === 'none') return 'failed';
    if (cleanupStale) return 'cleanup_stale';
    if (hardContentFailure) return 'failed';
    return 'completed';
  };
  const failureReasonCode = (): string => {
    if (underMinFailure !== undefined) return 'under_min';
    if (finalOutcome.provider === 'none') return 'provider_none';
    const firstErrorCode = contentIssues.find((issue) => issue.severity === 'error')?.code;
    if (compressionFailed) {
      return safeOutcomeCode(compression?.reason ?? firstErrorCode ?? 'content_failed', 'content_failed');
    }
    if (hardContentFailure && firstErrorCode) return firstErrorCode;
    const channel = failure
      ? failure.channels.find((item) => item.code !== 'NO_ACTIVE') ?? failure.channels[0]
      : undefined;
    return safeOutcomeCode(channel?.code, 'rewrite_failed');
  };
  const retentionFor = (saved: boolean, persistFailureCode?: string): OutcomeReport['retention'] =>
    mapOutcomeRetention({
      saved,
      resultId,
      cleanupStale,
      traced: args.traced === true,
      persistenceDisabled: args.persistenceEnabled === false,
      persistError: persistFailureCode,
      preview: stage === 'raw',
      partial: finalOutcome.partial === true,
      partialReason: finalOutcome.partialCode,
      providerNone: finalOutcome.provider === 'none',
      underMin: underMinFailure !== undefined,
      fallbackReason: 'not_stored',
    });
  const buildReport = (retention: OutcomeReport['retention']): OutcomeReport => {
    const terminal = terminalForOutcome();
    const contentVerdict: OutcomeContentVerdict =
      terminal === 'failed' || terminal === 'partial'
        ? 'fail'
        : deliveryCheck.blocked === true || hasContentError
          ? 'fail'
          : deliveryCheck.manualReview === true || hasContentWarning
            ? 'manual_review'
            : 'pass';
    const localFormatOnly =
      prepared.stage === 'refine' &&
      prepared.refinePlan?.allLocalApplied === true &&
      prepared.refinePlan.formatOnly === true &&
      finalText !== changeOriginal;
    const changeVerdict =
      terminal === 'completed' || terminal === 'partial' || terminal === 'cleanup_stale'
        ? localFormatOnly
          ? 'format_only'
          : mapChange(changeOriginal, finalText)
        : 'not_applicable';
    const firstErrorCode = contentIssues.find((issue) => issue.severity === 'error')?.code;
    const firstWarningCode = contentIssues.find((issue) => issue.severity === 'warning')?.code;
    const reasonCode =
      terminal === 'partial'
        ? safeOutcomeCode(finalOutcome.partialCode, 'partial')
        : terminal === 'failed'
          ? failureReasonCode()
          : terminal === 'cleanup_stale'
            ? 'cleanup_stale'
            : contentVerdict === 'fail'
              ? firstErrorCode ?? 'delivery_blocked'
              : contentVerdict === 'manual_review'
                ? firstWarningCode ?? 'manual_review'
                : 'ok';
    return routeOutcomeReport({
      terminal,
      content: contentVerdict,
      contentBasis: contentIssues.length > 0 ? 'content_issues' : 'delivery_check',
      contentBlocked: deliveryCheck.blocked === true,
      contentManualReview: deliveryCheck.manualReview === true,
      contentReasonCodes: contentIssues.map((issue) => issue.code),
      change: changeVerdict,
      ...(localFormatOnly ? { changeReasonCodes: ['local_format_only'] } : {}),
      retentionStatus: retention.status,
      retentionReason: retention.reason,
      resultId: retention.resultId,
      provider: finalOutcome.provider ?? '',
      model: finalOutcome.model ?? model ?? '',
      modelFallback: finalOutcome.modelFallback,
      fallbackReason: finalOutcome.fallbackReason,
      reasonCode,
    });
  };

  const lastRewriteInfo = (report: OutcomeReport): LastRewriteInfo => ({
    provider: finalOutcome.provider ?? '',
    name: finalOutcome.provider === 'profile' ? finalOutcome.profileName ?? '' : '',
    model: finalOutcome.model ?? model ?? '',
    at: finishedAt,
    durationMs,
    ...(args.sessionId ? { sessionId: args.sessionId } : {}),
    ...(args.projectId ? { projectId: args.projectId } : {}),
    // 0.49 T4：只读标记，不参与提示词；local-template / 空模型 / 降级压缩都不算有效样本。
    validSample:
      finalOutcome.provider === 'profile' &&
      String(finalOutcome.model ?? '').trim().length > 0 &&
      finalOutcome.partial !== true &&
      compression?.shortCapDegraded !== true &&
      underMinFailure === undefined,
    outcome: report,
    contentIssues,
    ...(retained ? { retained } : {}),
    ...(refineDelta ? { delta: refineDelta } : {}),
    modelSource,
  });

  let persisted = false;
  let persistError: string | undefined;
  let persistSkipped: string | undefined;
  let persistMax: number | undefined;
  let persistActual: number | undefined;
  let report = buildReport(retentionFor(willAttemptPersist));
  if (persistAllowed) {
    args.setLastRewrite(lastRewriteInfo(report));
    if (failure) {
      const failedChannel =
        failure.channels.find((channel) => channel.code !== 'NO_ACTIVE') ?? failure.channels[0];
      args.setLastFailure({
        ...failure,
        at: finishedAt,
        channel: failedChannel?.name ?? '',
        ...(args.sessionId ? { sessionId: args.sessionId } : {}),
        ...(args.projectId ? { projectId: args.projectId } : {}),
        modelSource,
      });
    }
  }
  if (persistEligible) {
    // 生成结束与落盘之间仍可能断开；落盘前再确认一次，取消的记录不进历史。
    if (isClientCancelled(signal)) throw new CancelledError();
    if (cleanupStale) {
      persistSkipped = 'cleanup_stale';
      persistError = 'cleanup_stale';
    } else if (!persistAllowed) {
      persistError = args.traced === true ? 'trace' : 'persistence_disabled';
    } else {
      const stored = appendResult(stateDir(), {
        id: resultId,
        at: new Date().toISOString(),
        startedAt: new Date(started).toISOString(),
        stage: 'expand',
        provider: finalOutcome.provider ?? '',
        model: finalOutcome.model ?? model ?? '',
        durationMs,
        text: finalText,
        intent: classification.intent,
        ...(args.sessionId ? { sessionId: args.sessionId } : {}),
        ...(args.projectId ? { projectId: args.projectId } : {}),
        ...(args.binding?.requestId ? { requestId: args.binding.requestId } : {}),
        ...(args.binding?.draftVersionId ? { draftVersionId: args.binding.draftVersionId } : {}),
        ...(args.binding?.baseDraftHash ? { baseDraftHash: args.binding.baseDraftHash } : {}),
        questions: shownQuestions,
        assumptions: questionBundle.assumptions,
        fallbackHint: failure && typeof failure.hint === 'string' && failure.hint.trim().length > 0 ? failure.hint : null,
        ...(poolAttempts && poolAttempts.length > 0 ? { poolAttempts } : {}),
        timings: {
          totalMs: durationMs,
          outChars: finalText.length,
          provider: finalOutcome.provider ?? '',
          model: finalOutcome.model ?? model ?? '',
          version,
          buildVersion: build.buildVersion,
          stage,
        },
        outcome: report,
        ...(contentIssues.length > 0 ? { contentIssues } : {}),
        ...(retained ? { retained } : {}),
        ...(refineDelta ? { delta: refineDelta } : {}),
        modelSource,
      });
      persisted = stored.ok;
      if (!stored.ok) {
        persistError = stored.code ?? stored.error ?? 'persist_failed';
        if (stored.code === 'result_too_large') {
          persistMax = stored.max ?? RESULT_TEXT_LIMIT;
          persistActual = stored.actual ?? Buffer.byteLength(finalText, 'utf8');
        }
        // 只记失败类别，不把正文/路径写入诊断或日志
        console.warn(`[prompt-enhancer] result not persisted: ${sanitizeDiagnosticText(persistError)}`);
      }
    }
    report = buildReport(
      persisted
        ? retentionFor(true)
        : willAttemptPersist
          ? retentionFor(false, persistError)
          : retentionFor(false),
    );
    if (persistAllowed && !persisted) args.setLastRewrite(lastRewriteInfo(report));
  }

  if (isClientCancelled(signal)) throw new CancelledError();
  const ok = finalOutcome.provider !== 'none' && underMinFailure === undefined;
  // E01：仅在成功 finalize 出口构建关键要求；/rewrite 与 /rewrite/stream done 共用同一结果，不写入 results。
  const keyRequirements = ok
    ? buildKeyRequirements({
        sourceText: prepared.sourceText,
        constraintText: prepared.constraintText,
        decision: prepared.decision,
        questionBundle,
      })
    : undefined;
  // E02/E03：仅成功 finalize 出口附加任务书与语义差异；与 keyRequirements 同源返回给 /rewrite 与 /rewrite/stream done。
  const taskBook = ok
    ? buildTaskBook({
        keyRequirements,
        decision: prepared.decision,
        sourceText: prepared.sourceText,
        finalText,
      })
    : undefined;
  const meaningfulDiff = ok
    ? buildMeaningfulDiff({
        sourceText: prepared.sourceText,
        changeOriginal,
        finalText,
        compareBase: prepared.stage === 'refine' ? 'refineBase' : 'source',
        keyRequirements,
        deliveryCheck,
        contentIssues,
        delta: refineDelta,
      })
    : undefined;
  return {
    ok,
    ...(ok && finalAdReview ? { adReview: finalAdReview } : {}),
    ...(ok && finalListingFactCheck ? { listingFactCheck: finalListingFactCheck } : {}),
    ...(ok && finalBuyerReplyBoundary ? { buyerReplyBoundary: finalBuyerReplyBoundary } : {}),
    ...(keyRequirements ? { keyRequirements } : {}),
    ...(taskBook ? { taskBook } : {}),
    ...(meaningfulDiff ? { meaningfulDiff } : {}),
    id: resultId,
    persisted,
    ...(persistSkipped ? { persistSkipped } : {}),
    ...(persistError ? { persistError } : {}),
    ...(persistError === 'result_too_large'
      ? {
          error: 'result_too_large',
          code: 'result_too_large',
          max: persistMax ?? RESULT_TEXT_LIMIT,
          actual: persistActual ?? Buffer.byteLength(finalText, 'utf8'),
        }
      : {}),
    schemaVersion: 2,
    stage,
    build,
    ...(args.sessionId ? { sessionId: args.sessionId } : {}),
    ...(args.binding?.requestId ? { requestId: args.binding.requestId } : {}),
    ...(args.binding?.draftVersionId ? { draftVersionId: args.binding.draftVersionId } : {}),
    ...(args.binding?.baseDraftHash ? { baseDraftHash: args.binding.baseDraftHash } : {}),
    ...finalOutcome,
    text: finalText,
    outcome: report,
    modelSource,
    contentIssues,
    ...(retained ? { retained } : {}),
    ...(refineDelta ? { delta: refineDelta } : {}),
    ...(hardened
      ? {
          expandHardening: {
            sections: hardened.sections,
            kind: hardened.kind,
            cap: hardened.cap,
            minChars: hardened.minChars,
            before: hardened.before,
            after: hardened.after,
            normalized: hardened.normalized,
            trimmed: hardened.trimmed,
            trimFailed: hardened.trimFailed,
            underMin: hardened.underMin,
            issues: hardened.issues,
            ...(hardened.retained ? { retained: hardened.retained } : {}),
          },
        }
      : {}),
    failure: underMinFailure === undefined ? failure ?? null : 'underMin',
    ...(underMinFailure === undefined ? {} : { underMinRetry: underMinFailure }),
    ...(poolAttempts && poolAttempts.length > 0 ? { poolAttempts } : {}),
    retries,
    retryCodes,
    questions: shownQuestions,
    assumptions: questionBundle.assumptions,
    intent: classification.intent,
    scene,
    deliveryCheck,
    blocked: deliveryCheck.blocked,
    manualReview: deliveryCheck.manualReview,
    tierMeta: {
      requested: requestedTier,
      applied: appliedTier,
      downgrades: explicitDetail
        ? finalOutcome.partial
          ? ['rewrite_partial']
          : []
        : [...classification.downgrades, ...fallbackDowngrade, ...(finalOutcome.partial ? ['rewrite_partial'] : [])],
    },
    ...(compression
      ? {
          autoCompressed: compression.status,
          autoCompressedCap: compression.capChars,
          ...(compression.softCapChars !== undefined ? { autoCompressedSoftCap: compression.softCapChars } : {}),
          ...(compression.targetMet !== undefined ? { autoCompressedTargetMet: compression.targetMet } : {}),
          autoCompressedBefore: compression.beforeChars,
          autoCompressedAfter: compression.afterChars,
          compressCalls: compression.compressCalls,
          ...(compression.reason ? { autoCompressedReason: compression.reason } : {}),
          ...(compression.rejectDetail ? { autoCompressedRejectDetail: compression.rejectDetail } : {}),
          ...(compression.anchorCoverage !== undefined ? { autoCompressedAnchor: compression.anchorCoverage } : {}),
          ...(compression.criticalAnchorCoverage !== undefined
            ? { autoCompressedCriticalAnchor: compression.criticalAnchorCoverage }
            : {}),
          ...(compression.shortCapDegraded === true ? { shortCapDegraded: true } : {}),
        }
      : {}),
    durationMs,
  };
}

/**
 * 0.53.24：underMin 的一次定向重试。同一 sourceText / constraintText，只在补充要求里
 * 追加确定性的下限约束，不改原文、不改判分。重试仍不足时由 finalize 显式失败。
 */
function withUnderMinRetryConstraint(prepared: PreparedRewrite, minChars: number): PreparedRewrite {
  const rule =
    prepared.classification.language === 'en'
      ? `Hard length requirement: the body must reach at least ${minChars} characters for this deliverable form; anything shorter fails. Do not pad with placeholders, repeated sentences, or generic filler.`
      : `补充硬约束：正文汉字数不得低于 ${minChars} 个（本形态下限）；不足即判定失败。不得用占位符、重复句或空泛套话凑字。`;
  const constraintText = [prepared.constraintText.trim(), rule].filter((item) => item.length > 0).join('\n');
  return {
    ...prepared,
    constraintText,
    messages: buildRewriteMessages(
      prepared.text,
      prepared.classification.language,
      'expand',
      prepared.sourceText,
      constraintText,
      prepared.scene,
      prepared.decision,
      prepared.adReview
        ? { template: 'ad_review', adReview: prepared.adReview }
        : prepared.listingFactCheck
          ? { template: 'listing_fact_check', listingFactCheck: prepared.listingFactCheck }
          : prepared.buyerReplyBoundary
            ? { template: 'buyer_reply_boundary', buyerReplyBoundary: prepared.buyerReplyBoundary }
            : undefined,
    ),
  };
}

interface DraftVersionState {
  activeSeq: number;
  activeDraftVersionId: string;
  activeDraftHash: string;
  generation: number;
}

interface RewriteBinding {
  requestId?: string;
  sessionId?: string;
  draftVersionId?: string;
  baseDraftHash?: string;
  draftSeq: number;
}

interface RewriteOutcomeExtra {
  requestId?: string;
  sessionId?: string;
  draftVersionId?: string;
  baseDraftHash?: string;
}

/** D05：客户端草稿版本 `dv-<正整数>-<安全短串>`；非法返回 null。 */
function parseDraftVersionId(value: unknown): { id: string; seq: number } | null {
  if (typeof value !== 'string') return null;
  const match = /^dv-([1-9]\d*)-([A-Za-z0-9_-]{1,32})$/.exec(value);
  if (!match) return null;
  const seq = Number(match[1]);
  if (!Number.isSafeInteger(seq) || seq <= 0) return null;
  return { id: value, seq };
}

function isDraftHash(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{16}$/.test(value);
}

function isSafeRequestId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
}

function isSafeSessionId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
}

/** A-77 口径 3：旧客户端缺 baseDraftHash 时按 stage 复用 D03 contentHash 口径。 */
function fallbackBaseDraftHash(stageKey: 'raw' | 'expand' | 'refine', body: PreviewBody): string {
  if (stageKey === 'refine') {
    return contentHash(typeof body.constraintText === 'string' ? body.constraintText : '');
  }
  if (stageKey === 'expand') {
    const baseText = typeof body.baseText === 'string' && body.baseText.trim().length > 0 ? body.baseText : '';
    if (baseText.length > 0) return contentHash(baseText);
    const sourceText =
      typeof body.sourceText === 'string' && body.sourceText.trim().length > 0
        ? body.sourceText
        : typeof body.text === 'string'
          ? body.text
          : '';
    return contentHash(sourceText);
  }
  return contentHash(typeof body.text === 'string' ? body.text : '');
}

function staleRewritePayload(
  stage: string,
  started: number,
  binding?: RewriteOutcomeExtra,
  clock: Clock = systemClock,
): Record<string, unknown> {
  return {
    ok: false,
    stale: true,
    error: 'stale',
    code: 'stale',
    reason: 'stale',
    stage,
    durationMs: Math.max(0, clock.now() - started),
    ...(binding?.sessionId ? { sessionId: binding.sessionId } : {}),
    ...(binding?.requestId ? { requestId: binding.requestId } : {}),
    ...(binding?.draftVersionId ? { draftVersionId: binding.draftVersionId } : {}),
    ...(binding?.baseDraftHash ? { baseDraftHash: binding.baseDraftHash } : {}),
    outcome: staleRouteOutcome(),
  };
}

/** 两条端点共用的一次完整改写：准备 → 通道 → 收尾 */
async function executeRewrite(args: {
  body: PreviewBody;
  deps: PreviewRouteDeps;
  /** C01：路由入口与收尾都从同一策略源取快照；中途变化则丢弃结果 */
  policy: () => EffectiveAccessPolicy;
  started: number;
  signal: AbortSignal;
  sink: RewriteSink;
  setLastRewrite: (info: LastRewriteInfo) => void;
  setLastFailure: (info: LastFailureInfo) => void;
  /** C06：同会话同阶段的新请求或 closeSession 后，旧请求迟到完成不得落库 */
  generationCheck?: () => boolean;
  /** C07/C09：会话/项目归属与留存门控 */
  sessionId?: string;
  projectId?: string;
  traced?: boolean;
  persistenceEnabled?: boolean;
  /** D05：请求绑定的 id/hash（可选，只透传到响应与 results） */
  binding?: RewriteOutcomeExtra;
  cleanupEpoch?: number;
  cleanupEpochCurrent?: (epoch: number | undefined) => boolean;
}): Promise<Record<string, unknown>> {
  const startPolicy = args.policy();
  if (!startPolicy.allowed) throw new AccessDeniedError(startPolicy.reason);
  throwIfRouteCancelled(args.signal);
  const channels = startPolicy.channels;
  const prepared = prepareRewrite(args.body, args.deps.config);
  const preparedGuard = guardRewriteMessages(prepared, args.deps.config);
  if (!preparedGuard.ok) throw new InputGuardError(preparedGuard);
  const clock = args.deps.clock ?? systemClock;
  const schedule = args.deps.schedule ?? realSchedule;
  const requestedProfileModel = activeProfile(loadProviders())?.model ?? '';
  const budgetMs = retryBudgetMs();
  const reserveMs = effectiveReturnReserveMs(args.deps.returnReserveMs, budgetMs);
  const deadline = args.started + budgetMs;
  if (args.generationCheck && !args.generationCheck()) return staleRewritePayload(prepared.stage, args.started, args.binding, clock);
  // D03：增量要求全部属于本地可确定的格式变更且成功时，直接本地返回终稿，0 模型调用。
  const localRefine = prepared.stage === 'refine' && prepared.refinePlan?.allLocalApplied === true;
  const run: {
    finalOutcome: RewriteOutcome;
    failure: FailureReport | undefined;
    poolAttempts: FailureAttempt[];
    retryEvents: RetryEvent[];
    visibleStarted: boolean;
    channelFallbackReason?: ChannelFallbackReason;
  } = localRefine
    ? {
        finalOutcome: {
          text: prepared.refinePlan!.workingDraft,
          provider: 'local-template',
          model: '',
          fallbackReason: 'local_format_only',
        },
        failure: undefined,
        poolAttempts: [],
        retryEvents: [],
        visibleStarted: false,
      }
    : await runRewriteChannels({
        prepared,
        llm: args.deps.llm as HostLlmLike | undefined,
        config: args.deps.config,
        channels,
        signal: args.signal,
        sink: args.sink,
        deadline,
        reserveMs,
        clock,
        schedule,
        projectId: args.projectId,
      });
  if (args.generationCheck && !args.generationCheck()) return staleRewritePayload(prepared.stage, args.started, args.binding, clock);
  throwIfRouteCancelled(args.signal);
  const compressed = localRefine
    ? { outcome: run.finalOutcome, compression: undefined }
    : await compressRefineOutcome({
        prepared,
        outcome: run.finalOutcome,
        deps: args.deps,
        channels,
        signal: args.signal,
        deadline,
        clock,
        schedule,
        reserveMs,
      });
  let finalOutcome = compressed.outcome;
  throwIfRouteCancelled(args.signal);
  let failure = run.failure;
  let poolAttempts = run.poolAttempts;
  let retryEvents = run.retryEvents;
  let channelFallbackReason = run.channelFallbackReason;
  let underMinFailure: UnderMinRetryInfo | undefined;
  // 只在 expand / profile / 非 partial 且客户端还没看到正文时做一次定向重试；
  // 流式已出字时无法安全重试，保持原有收尾行为，不额外改写落盘结论。
  if (prepared.stage === 'expand' && finalOutcome.provider === 'profile' && finalOutcome.partial !== true) {
    const first = hardenExpandOutput(
      finalOutcome.text,
      prepared.sourceText,
      prepared.constraintText,
      prepared.scene,
      prepared.classification.language,
      { decision: prepared.decision },
    );
    if (first.underMin && !run.visibleStarted) {
      let retryRun: Awaited<ReturnType<typeof runRewriteChannels>> | undefined;
      try {
        // C03：重试追加约束后必须复检长度与敏感；不通过则不发起重试
        const retryPrepared = withUnderMinRetryConstraint(prepared, first.minChars);
        throwIfRouteCancelled(args.signal);
        if (guardRewriteMessages(retryPrepared, args.deps.config).ok) {
          retryRun = await runRewriteChannels({
            prepared: retryPrepared,
            llm: args.deps.llm as HostLlmLike | undefined,
            config: args.deps.config,
            channels,
            signal: args.signal,
            sink: args.sink,
            deadline,
            reserveMs,
            clock,
            schedule,
            projectId: args.projectId,
          });
          throwIfRouteCancelled(args.signal);
        }
      } catch (error) {
        if (isClientCancelled(args.signal) || isCancelledError(error) || args.signal.aborted) throw new CancelledError();
        retryRun = undefined;
      }
      if (retryRun) retryEvents = [...retryEvents, ...retryRun.retryEvents];
      const secondOutcome = retryRun?.finalOutcome;
      if (secondOutcome && secondOutcome.provider === 'profile' && secondOutcome.partial !== true) {
        const second = hardenExpandOutput(
          secondOutcome.text,
          prepared.sourceText,
          prepared.constraintText,
          prepared.scene,
          prepared.classification.language,
          { decision: prepared.decision },
        );
        finalOutcome = secondOutcome;
        failure = retryRun?.failure;
        poolAttempts = [...run.poolAttempts, ...(retryRun?.poolAttempts ?? [])];
        channelFallbackReason = retryRun?.channelFallbackReason;
        if (second.underMin) {
          underMinFailure = {
            attempted: true,
            firstHanzi: first.after,
            secondHanzi: second.after,
            minChars: second.minChars,
            recovered: false,
          };
        }
      } else {
        underMinFailure = {
          attempted: true,
          firstHanzi: first.after,
          secondHanzi: null,
          minChars: first.minChars,
          recovered: false,
        };
      }
    }
  }
  if (args.generationCheck && !args.generationCheck()) return staleRewritePayload(prepared.stage, args.started, args.binding, clock);
  throwIfRouteCancelled(args.signal);
  // C01：已进入的改写若运行中策略关闭/版本变化，丢弃结果：不落盘、不更新 lastRewrite
  const endPolicy = args.policy();
  if (!endPolicy.allowed || endPolicy.revision !== startPolicy.revision) {
    throw new AccessDeniedError(endPolicy.allowed ? 'runtime_off' : endPolicy.reason);
  }
  if (args.generationCheck && !args.generationCheck()) return staleRewritePayload(prepared.stage, args.started, args.binding, clock);
  return finalizeRewrite({
    prepared,
    finalOutcome,
    failure,
    poolAttempts,
    retryEvents,
    compression: compressed.compression,
    underMinFailure,
    version: buildFingerprint().version,
    started: args.started,
    signal: args.signal,
    clock,
    setLastRewrite: args.setLastRewrite,
    setLastFailure: args.setLastFailure,
    sessionId: args.sessionId,
    projectId: args.projectId,
    traced: args.traced,
    persistenceEnabled: args.persistenceEnabled,
    binding: args.binding,
    cleanupEpoch: args.cleanupEpoch,
    cleanupEpochCurrent: args.cleanupEpochCurrent,
    requestedProfileModel,
    ...(channelFallbackReason ? { channelFallbackReason } : {}),
  });
}

export interface PreviewStatsSnapshot {
  steps?: number;
  injected?: number;
  skipped?: number;
  repeats?: number;
  injectSkips?: Record<string, number>;
  /** intent|tier|route 的计数，不含正文；用于验收与诊断 */
  intentDistribution?: Record<string, number>;
  lastReason?: string;
  updatedAt?: string;
}

export interface CleanupRuntimeBridge {
  getEpoch: () => number;
  setEpoch: (epoch: number) => void;
  /** 清 SessionStore/previews/lastResult 等会话内存层 */
  cleanupSession: () => number;
  /** 清 CloudCache 并 bump 代际 */
  cleanupCloudCache: () => number;
  /** 清幂等内存并删除 idempotency.json */
  cleanupIdempotency: () => number;
  /** 清审计 ring 并删除 audit.jsonl */
  cleanupAudit: () => number;
  /** 删除 stateDir 诊断文件并通知宿主重置内存统计 */
  cleanupDiagnostics: () => number;
}

export interface PreviewRouteDeps {
  ctx: { get?: (name: string) => unknown; effect?: unknown };
  config: ResolvedConfig;
  /** D07：可选时钟；缺省 systemClock，预算/耗时/退避统一走它 */
  clock?: Clock;
  /** D07：可选调度器；缺省 realSchedule，所有超时/退避/waiter 统一走它 */
  schedule?: Schedule;
  /** D07：返回预留配置；注入只能调小，硬上限 500ms */
  returnReserveMs?: number;
  /** 兼容旧调用方保留；/state 与响应版本统一取自 buildFingerprint() */
  version?: string;
  /** 只读快照，调用时才取，保证数字是最新的 */
  snapshot: () => PreviewStatsSnapshot;
  /** 宿主 llm 服务（dsh-llm）；缺失时深度改写降级为本地模板 */
  llm?: unknown;
  /** C01 统一策略快照；真实宿主每次请求读取，拒绝在去重/落盘/模型/探测前返回 */
  policy?: () => EffectiveAccessPolicy;
  /** 拒绝日志回调（只传原因类别，不传正文） */
  onAccessDenied?: (entry: string, policy: EffectiveAccessPolicy) => void;
  /** C03：输入边界拒绝日志（只传入口、字段、原因类别） */
  onInputBlocked?: (entry: string, issue: InputGuardIssue) => void;
  /** C06：关闭单个会话时同步释放运行时快照/previews/宿主去重，返回计数摘要 */
  closeSession?: (sessionId: string) => Record<string, number>;
  /** C07/C09：统一状态/探针目录、内存无痕登记、项目归属与缓存失效桥 */
  stateDir?: string;
  probeDir?: string;
  trace?: SessionTraceRegistry;
  hostSessionId?: () => string | null | undefined;
  getHostSessionId?: () => string | null | undefined;
  fallbackHostSessionId?: () => string | null | undefined;
  projectId?: string;
  cwd?: string;
  invalidateCaches?: (reason: string, scope?: { sessionId?: string; projectId?: string }) => void;
  /** C08：仅测试注入的逐层故障（不暴露配置/env/HTTP 开关） */
  cleanupFaults?: CleanupFault[];
  /** C08：清理桥（真实宿主把 runtime 的内存层清理方法接进来） */
  cleanupBridge?: CleanupRuntimeBridge;
}

export interface PreviewRouteReport {
  mounted: boolean;
  reason?: string;
  dispose?: () => void;
}

function pickTier(value: unknown): Tier | undefined {
  return typeof value === 'string' && (VALID_TIERS as readonly string[]).includes(value) ? (value as Tier) : undefined;
}

/**
 * 只算「会不会注入、注入什么」。
 * 复用与真实链路完全相同的两个纯函数，保证预览与运行结果不会漂移。
 */
function buildNoticeView(text: string, tierOverride: Tier | undefined, config: ResolvedConfig) {
  const pre = preprocess(text, config.values.maxInputChars);
  const requestedTier = tierOverride ?? config.values.defaultTier;
  const classification = selectTier({
    text: pre.text,
    requestedTier,
    defaultTier: config.values.defaultTier,
    alreadyStructured: pre.alreadyStructured,
    longMode: pre.longMode,
    deepAvailable: false,
  });
  const decision = planConstraintNoticeDetailed(text, config);
  return {
    requestedTier,
    appliedTier: decision.plan?.tier ?? classification.tier,
    intent: classification.intent,
    classificationTier: classification.tier,
    decision: {
      inject: decision.plan !== null,
      reason: decision.reason,
      tier: decision.plan?.tier ?? null,
      intent: classification.intent,
    },
    noticeText: decision.plan?.text ?? null,
    /** need_detail 时给出：让用户补齐需求，而不是硬塞一条约束 */
    suggestions: decision.suggestions ?? [],
    enhancedText: null as string | null,
    diff: null as DiffLine[] | null,
    review: [] as string[],
    placeholders: [] as string[],
    guard: { passed: true, failures: [] as string[], newFacts: [] as string[] },
    durationMs: 0,
  };
}

/** 跑一遍完整管线的本地路径，供「完整增强」Tab 使用 */
async function buildFullView(
  text: string,
  tierOverride: Tier | undefined,
  config: ResolvedConfig,
  clock: Clock = systemClock,
  schedule: Schedule = realSchedule,
  returnReserveMs?: number,
) {
  const notice = buildNoticeView(text, tierOverride, config);
  const requestedTier = notice.requestedTier;
  const started = clock.now();
  const engine = createEnhancerEngine({ config, llm: undefined });
  const result = await runPipeline(
    {
      requestId: `preview-${started}`,
      sessionId: 'prompt-preview',
      turnId: `preview-${started}`,
      rawText: text,
      tier: requestedTier,
      contextApproved: false,
      policy: { cloudAllowed: false, projectDisabled: false, sensitiveHit: false, subagent: false },
    },
    {
      config,
      engine,
      clock,
      schedule,
      ...(returnReserveMs !== undefined ? { returnReserveMs } : {}),
      deepAvailable: false,
      budgets: {},
    },
  );
  const enhanced = result.enhancedText ?? '';
  const rawDiff = enhanced.length > 0 ? diffLines(text, enhanced) : [];
  const folded = foldDiff(rawDiff, 1);
  return {
    ...notice,
    appliedTier: result.appliedTier ?? notice.appliedTier,
    enhancedText: enhanced.length > 0 ? enhanced : null,
    /** 已折叠：连续未变段收成 gap，空行已丢弃，add/remove 带行内片段 */
    diff: enhanced.length > 0 ? folded : null,
    diffStats: {
      added: rawDiff.filter((line) => line.op === 'add' && line.text.trim().length > 0).length,
      removed: rawDiff.filter((line) => line.op === 'remove' && line.text.trim().length > 0).length,
      hidden: folded.reduce((sum, line) => sum + (line.gap ?? 0), 0),
    },
    /** 与原文逐字相同：UI 应显示「原文已足够」，而不是渲染一段只有空行的 diff */
    noop: enhanced.length > 0 && enhanced === text,
    review: result.review ? [...result.review] : [],
    placeholders: (result.placeholders ?? []).map((item) => item.prompt),
    guard: {
      passed: result.guard?.passed !== false,
      failures: [...(result.guard?.failures ?? [])],
      newFacts: [...(result.guard?.newFacts ?? [])],
    },
    durationMs: clock.now() - started,
  };
}

export function mountPreviewRoute(deps: PreviewRouteDeps): PreviewRouteReport {
  let webServer: WebServerLike | undefined;
  try {
    webServer = deps.ctx.get?.('webServer') as WebServerLike | undefined;
  } catch {
    webServer = undefined;
  }
  if (!webServer || typeof webServer.register !== 'function') {
    return { mounted: false, reason: 'webServer 不可用' };
  }

  const { config } = deps;
  // D07：整个路由只读使用这一组 clock/schedule；所有请求入口各自只建一次 deadline。
  const routeClock: Clock = deps.clock ?? systemClock;
  const routeSchedule: Schedule = deps.schedule ?? realSchedule;
  // C07：stateDir/probeDir 由挂载方注入；测试使用临时目录，生产默认 ~/.dsh/prompt-enhancer
  const injectedStateDir = deps.stateDir ?? deps.probeDir ?? null;
  mountedStateDir =
    typeof injectedStateDir === 'string' && injectedStateDir.trim().length > 0 ? injectedStateDir.trim() : null;
  const traceRegistry = deps.trace ?? new SessionTraceRegistry();
  // C08：清理代际由 stateDir/cleanup.json + runtime 桥共同恢复；marker 先写，逐层回执后更新。
  let cleanupEpochValue = 0;
  try {
    const bridgeEpoch = Number(deps.cleanupBridge?.getEpoch?.() ?? 0) || 0;
    const markerEpoch = mountedStateDir ? readCleanupEpoch(mountedStateDir) : 0;
    cleanupEpochValue = Math.max(0, Math.floor(Math.max(bridgeEpoch, markerEpoch)));
    deps.cleanupBridge?.setEpoch?.(cleanupEpochValue);
  } catch {
    cleanupEpochValue = 0;
  }
  const getCleanupEpoch = (): number => cleanupEpochValue;
  const setCleanupEpoch = (epoch: number): void => {
    cleanupEpochValue = Math.max(0, Math.floor(Number(epoch) || 0));
    try {
      deps.cleanupBridge?.setEpoch?.(cleanupEpochValue);
    } catch {
      // 桥接失败不影响清理回执
    }
  };
  const isCleanupEpochCurrent = (captured: number | undefined): boolean =>
    captured === undefined || captured === cleanupEpochValue;
  const resolveProjectId = (): string => {
    const explicit = typeof deps.projectId === 'string' ? deps.projectId.trim() : '';
    return explicit.length > 0 ? explicit : projectIdForCwd(deps.cwd ?? process.cwd());
  };
  const readHostSessionId = (): string | null => {
    try {
      const getter = deps.getHostSessionId ?? deps.hostSessionId;
      const observed = getter?.();
      if (typeof observed === 'string' && observed.trim().length > 0) return observed.trim();
    } catch {
      // 宿主观测失败时回落到内存登记
    }
    return traceRegistry.getCurrentHostSessionId() ?? null;
  };
  const invalidateBridge = (
    reason: string,
    scope?: { sessionId?: string; projectId?: string },
    healthScope?: { profileId?: string; model?: string; projectId?: string },
    clearModelList = true,
  ): void => {
    // C09/A-67：缓存失效桥：清模型列表缓存，必要时 reset 对应 scope model-health，并通知运行时清 CloudCache/递增 epoch
    if (clearModelList) clearModelListCache();
    if (healthScope) {
      try {
        resetModelHealthFile(modelHealthPath(), healthScope);
      } catch {
        // 诊断性重置失败不得阻断路由
      }
    }
    try {
      deps.invalidateCaches?.(reason, scope);
    } catch {
      // 桥接失败不影响主流程
    }
  };
  let lastChannelKey = '';
  let lastPolicyKey = '';
  let lastProjectIdSeen = '';
  const currentPolicy = (): EffectiveAccessPolicy => {
    const projectId = resolveProjectId();
    if (lastProjectIdSeen.length === 0) {
      lastProjectIdSeen = projectId;
    } else if (projectId !== lastProjectIdSeen) {
      const previousProject = lastProjectIdSeen;
      lastProjectIdSeen = projectId;
      lastChannelKey = '';
      lastPolicyKey = '';
      // 项目切换：同时清理旧项目与本项目的健康 scope，并全量清 CloudCache/modelListCache（避免切回时命中旧项）
      try {
        resetModelHealthFile(modelHealthPath(), { projectId: previousProject });
        resetModelHealthFile(modelHealthPath(), { projectId });
      } catch {
        // 诊断性重置失败不得阻断路由
      }
      invalidateBridge('project_change');
    }
    const policy =
      typeof deps.policy === 'function'
        ? deps.policy()
        : (() => {
            const path = normalizePath(resolve(process.cwd()));
            const pathDisabled = config.values.disablePaths.some(
              (pattern) => matchGlob(path, pattern) || matchGlob(`${path}/`, pattern),
            );
            return computeAccessPolicy({
              disposed: false,
              configuredEnabled: config.values.enabled,
              runtimeEnabled: true,
              managedLocked: config.lockedByPolicy.includes('enabled'),
              pathDisabled,
              cloudEnabled: config.values.cloudEnabled,
              channelHostModel: config.values.channelHostModel,
              channelOwnKey: config.values.channelOwnKey,
              channelAllowedProviders: config.values.channelAllowedProviders,
            });
          })();
    const channelKey = JSON.stringify([
      policy.channels.cloudEnabled,
      policy.channels.hostModel,
      policy.channels.ownKey,
      policy.channels.direct,
      policy.channels.profiles,
    ]);
    const policyKey = JSON.stringify([
      policy.allowed,
      policy.reason,
      policy.revision ?? null,
      policy.providerFingerprint ?? null,
      channelKey,
    ]);
    const changed =
      (lastChannelKey.length > 0 && channelKey !== lastChannelKey) ||
      (lastPolicyKey.length > 0 && policyKey !== lastPolicyKey);
    if (changed) invalidateBridge('policy_change', undefined, { projectId });
    lastChannelKey = channelKey;
    lastPolicyKey = policyKey;
    return policy;
  };
  const deny = (res: RouteResponseLike, entry: string, policy: EffectiveAccessPolicy, extra: Record<string, unknown> = {}): void => {
    deps.onAccessDenied?.(entry, policy);
    json(res, 200, {
      ok: false,
      error: 'access_denied',
      reason: policy.reason,
      allowed: false,
      policy: copyAccessPolicy(policy),
      outcome: extra.outcome ?? deniedRouteOutcome(policy.reason, 'policy_denied'),
      ...extra,
    });
  };
  const denyChannel = (res: RouteResponseLike, entry: string, policy: EffectiveAccessPolicy, extra: Record<string, unknown> = {}): void => {
    deps.onAccessDenied?.(entry, policy);
    json(res, 200, {
      ok: false,
      error: 'channel_not_allowed',
      reason: 'channel_not_allowed',
      allowed: false,
      policy: copyAccessPolicy(policy),
      ...extra,
    });
  };
  const denyProvider = (
    res: RouteResponseLike,
    entry: string,
    policy: EffectiveAccessPolicy,
    profileId?: string,
    extra: Record<string, unknown> = {},
  ): void => {
    deps.onAccessDenied?.(entry, policy);
    json(res, 200, {
      ok: false,
      error: 'provider_not_allowed',
      reason: 'provider_not_allowed',
      ...(profileId ? { profileId } : {}),
      policy: copyAccessPolicy(policy),
      ...extra,
    });
  };
  const denyInput = (res: RouteResponseLike, entry: string, issue: InputGuardIssue, extra: Record<string, unknown> = {}): void => {
    deps.onInputBlocked?.(entry, issue);
    json(res, 200, {
      ...guardIssueBody(issue),
      outcome: extra.outcome ?? deniedRouteOutcome(issue.reason ?? issue.code),
      ...extra,
    });
  };
  const authorizationHint = (policy: EffectiveAccessPolicy): string => {
    if (!policy.allowed) return `当前不可用：${policy.reason}`;
    const parts: string[] = ['本地模板'];
    if (policy.channels.hostModel) parts.push('宿主模型');
    if (policy.channels.ownKey) {
      if (policy.channels.profiles === 'all') parts.push('全部自配 profile');
      else if (policy.channels.profiles.length > 0) parts.push(`profile: ${policy.channels.profiles.join(',')}`);
      if (policy.channels.direct) parts.push('直连');
    }
    return `当前授权范围：${parts.join(' + ')}`;
  };
  const writeDeniedEvent = (res: RouteResponseLike, policy: EffectiveAccessPolicy): void => {
    deps.onAccessDenied?.('rewrite/stream', policy);
    writeEvent(res, {
      type: 'error',
      code: 'access_denied',
      message: 'access_denied',
      reason: policy.reason,
      failure: null,
      outcome: deniedRouteOutcome(policy.reason, 'policy_denied'),
    });
    res.end();
  };
  const disposers: Array<() => void> = [];
  /** 仅进程内存：供诊断显示“最近一次失败”，不落盘、不带原文。 */
  let lastFailure: LastFailureInfo | undefined;
  let lastRewrite: LastRewriteInfo | undefined;

  /**
   * 诊断「模型与基线」块。
   *
   * 当前模型取 active 配置（没有配置才退回最近一次改写），基线取静态登记表，
   * 耗时从 results.jsonl 现算——不新增任何持久化字段，也不回填旧记录。
   * 样本不足 5 条时 p50/p90 为 null，由客户端显示「样本不足」。
   */
  const poolDiagnostics = () => {
    const store = loadProviders();
    const active = activeProfile(store);
    if (!active) {
      return {
        size: 0,
        healthy: 0,
        cooling: [] as Array<{ model: string; until: string }>,
        activeId: store.activeId,
        globalFallback: store.globalFallback ?? defaultGlobalFallback(),
        backupTimeoutMs: DEFAULT_BACKUP_TIMEOUT_MS,
        candidates: [] as Array<{ model: string; thinking: ThinkingMode; timeoutMs: number }>,
      };
    }
    const candidates = modelCandidates(active);
    const health = readModelHealth();
    const now = Date.now();
    const projectId = resolveProjectId();
    const cooling: Array<{ model: string; until: string }> = [];
    let healthy = 0;
    for (const modelName of candidates) {
      const entry = findModelHealth(health, active.id, modelName, projectId);
      if (isModelCooling(entry, now)) {
        if (entry!.until) cooling.push({ model: modelName, until: entry!.until });
      } else {
        healthy += 1;
      }
    }
    return {
      size: candidates.length,
      healthy,
      cooling,
      activeId: active.id,
      globalFallback: store.globalFallback ?? defaultGlobalFallback(),
      backupTimeoutMs: Number.isFinite(active.backupTimeoutMs) ? active.backupTimeoutMs : DEFAULT_BACKUP_TIMEOUT_MS,
      // 0.47：只读诊断，解释「为什么这个模型会超时」
      candidates: candidates.map((model) => ({
        model,
        thinking: thinkingPlanFor(active.baseURL, model).mode,
        timeoutMs: modelTimeoutFor(active, model, MAX_BACKUP_TIMEOUT_MS),
      })),
    };
  };

  const modelDiagnostics = (includeModelSource = true) => {
    const active = activeProfile(loadProviders());
    // 0.46 T1：把「配置的模型」和「最近一次实际产出模型」拆成两个字段。
    // 0.45 只有一个 current，额度切换后 pro 配置 + lite 样本被算成 mismatch，
    // 用户看到 pro=pro 却红字，语义混在一起。
    const configured = active
      ? { provider: 'profile' as const, name: active.name, model: active.model }
      : null;
    // local-template 没有模型名；不要把空 model 当成一次「实际模型」样本。
    const effective =
      lastRewrite && String(lastRewrite.model ?? '').trim().length > 0
        ? { model: lastRewrite.model, at: lastRewrite.at }
        : null;
    // 只有同一 profile 内的模型替换才算 fallback；用户主动改 active 配置不算。
    const fallbackActive = Boolean(
      configured &&
        lastRewrite &&
        lastRewrite.provider === 'profile' &&
        lastRewrite.name === configured.name &&
        lastRewrite.model !== configured.model,
    );
    // 兼容旧字段：current 仍表示 active 配置（未配置时退回最近一次改写）。
    const current = configured
      ? { provider: configured.provider, name: configured.name, model: configured.model }
      : lastRewrite
        ? { provider: lastRewrite.provider, name: lastRewrite.name ?? '', model: lastRewrite.model }
        : null;
    // 耗时/基线按本次样本真正使用的模型算；配置基线另给 configuredTargetP50。
    const sampleModel = fallbackActive ? lastRewrite?.model ?? null : (configured?.model ?? lastRewrite?.model ?? null);
    const baseline = baselineFor(configured?.model ?? lastRewrite?.model ?? null);
    const effectiveBaseline = effective ? exactBaselineFor(effective.model) : null;
    const records = readResultRecords(stateDir());
    const currentProjectId = resolveProjectId();
    const scopedRecords = records.filter(
      (record) => !record.projectId || record.projectId === currentProjectId,
    );
    const fingerprintVersion = buildFingerprint().version;
    const sameWindow = (record: (typeof records)[number]): boolean => {
      const timings = record.timings;
      if (!timings || !sampleModel) return false;
      return (
        timings.version === fingerprintVersion &&
        timings.provider === (configured?.provider ?? lastRewrite?.provider ?? '') &&
        String(timings.model ?? '').toLowerCase() === String(sampleModel ?? '').toLowerCase()
      );
    };
    const currentRows = scopedRecords.filter(sameWindow);
    const recent = currentRows.slice(-20);
    const latency = latencyStats(recent.map((record) => record.timings?.totalMs ?? record.durationMs));
    const targetP50 = latencyTargetP50(sampleModel);
    const configuredTargetP50 = latencyTargetP50(configured?.model);
    const byStage = (['expand', 'refine', 'constraint'] as const).map((stage) => {
      const rows = currentRows
        .filter((record) => (record.timings?.stage ?? record.stage) === stage)
        .slice(-20);
      return {
        stage,
        ...latencyStats(rows.map((record) => record.timings?.totalMs ?? record.durationMs)),
      };
    });
    return {
      current,
      configured,
      effective,
      fallbackActive,
      baseline: baseline
        ? {
            provider: baseline.provider,
            model: baseline.model,
            at: baseline.at,
            ...(baseline.samples ? { samples: baseline.samples } : {}),
            ...(baseline.p50Ms ? { p50Ms: baseline.p50Ms } : {}),
            ...(baseline.previous ? { previous: baseline.previous } : {}),
          }
        : null,
      effectiveBaseline: effectiveBaseline
        ? {
            provider: effectiveBaseline.provider,
            model: effectiveBaseline.model,
            at: effectiveBaseline.at,
            ...(effectiveBaseline.samples ? { samples: effectiveBaseline.samples } : {}),
            ...(effectiveBaseline.p50Ms ? { p50Ms: effectiveBaseline.p50Ms } : {}),
          }
        : null,
      // 顶层 match：配置的模型有没有自己的基线（不再被兜底样本带偏）。
      match: currentRows.length === 0 ? 'untested' : baselineMatch(configured?.model ?? null, baseline?.model ?? null),
      // 本次样本该对哪套基线：最近一次实际产出模型 vs 它自己的基线。
      effectiveMatch: effective
        ? baselineMatch(effective.model, effectiveBaseline?.model ?? null)
        : 'untested',
      latency: {
        ...latency,
        window: 20,
        sampled: recent.length,
        targetP50,
        configuredTargetP50,
        targetHit: latency.p50 !== null && targetP50 !== null ? latency.p50 <= targetP50 : null,
      },
      byStage,
      history: {
        folded: true,
        sample: scopedRecords.length - currentRows.length,
        note: '仅统计当前版本+当前模型；旧版本/旧模型样本保留但已剔除',
      },
      ...(includeModelSource && lastRewrite?.modelSource ? { modelSource: lastRewrite.modelSource } : {}),
    };
  };

  try {
    const offState = webServer.register({
      kind: 'exact',
      path: `${PREVIEW_ROUTE_PREFIX}/state`,
      handler: (req, res) => {
        if (req.method !== 'GET') {
          json(res, 405, { ok: false, error: 'method not allowed' });
          return;
        }
        let querySession = '';
        let queryProject = '';
        let source = '';
        let titlebar: string | null = null;
        try {
          const url = new URL(req.url ?? '/', 'http://local');
          querySession = (url.searchParams.get('sessionId') ?? '').trim();
          queryProject = (url.searchParams.get('projectId') ?? '').trim();
          source = url.searchParams.get('source') ?? '';
          titlebar = url.searchParams.get('titlebar');
        } catch {
          // URL 解析失败按无 query 处理
        }
        const projectId = resolveProjectId();
        const traced = querySession.length > 0 && traceRegistry.isTraced(querySession);
        // C3-fix-1 D1：trace 绑定值必须取当前窗口条目，不能沿用 traceStateFor 的当前宿主回落值
        const traceState = traceRegistry.traceStateFor(querySession || undefined);
        const traceEntry = querySession.length > 0 ? traceRegistry.getWindow(querySession) : undefined;
        const traceEnabled = Boolean(traceEntry && traceState.enabled);
        const entryHost = traceEntry?.hostSessionId ?? null;
        const currentHost = readHostSessionId();
        const hostStale = Boolean(traceEnabled && entryHost !== null && currentHost !== null && entryHost !== currentHost);
        const traceInfo = {
          enabled: traceEnabled,
          hostBound: Boolean(traceEnabled && entryHost && !hostStale),
          hostSessionId: entryHost,
          hostStale,
          windowSessionId: querySession || null,
        };
        const persistenceEnabled = config.values.persistenceEnabled !== false;
        if (source === 'client' && !traced && persistenceEnabled) {
          touchClientProbe(source, titlebar);
        }
        const scoped = querySession.length > 0 || queryProject.length > 0;
        const matchesScope = (item: { sessionId?: string; projectId?: string } | undefined): boolean => {
          if (!item) return false;
          if (querySession.length > 0 && item.sessionId !== querySession) return false;
          if (queryProject.length > 0 && item.projectId !== queryProject) return false;
          return true;
        };
        const scopedHistory = scoped
          ? history.filter((item) => matchesScope(item))
          : history;
        const stats = deps.snapshot();
        const build = buildFingerprint();
        const policy = currentPolicy();
        json(res, 200, {
          ok: true,
          enabled: policy.allowed,
          policy: copyAccessPolicy(policy),
          version: build.version,
          // 0.53.27 P0-1：版本号相同也要能区分构建
          buildVersion: build.buildVersion,
          gitSha: build.gitSha,
          builtAt: build.builtAt,
          dirty: build.dirty,
          build,
          mode: config.values.interactionMode,
          coverage: config.values.injectCoverage,
          fallbackPolicy: config.values.fallbackPolicy,
          style: config.values.style,
          tier: config.values.defaultTier,
          // C07/C09：项目隔离、宿主 session 与无痕状态（无痕状态仅内存，不写盘）
          projectId,
          hostSessionId: currentHost,
          persistenceEnabled,
          trace: traceInfo,
          configDiagnostics: JSON.parse(JSON.stringify(config.diagnostics)) as ResolvedConfig['diagnostics'],
          stats: {
            steps: stats.steps ?? 0,
            injected: stats.injected ?? 0,
            skipped: stats.skipped ?? 0,
            repeats: stats.repeats ?? 0,
            lastReason: stats.lastReason ?? '',
            updatedAt: stats.updatedAt ?? '',
            intentDistribution: { ...(stats.intentDistribution ?? {}) },
          },
          skips: { ...(stats.injectSkips ?? {}) },
          feedback: feedbackSnapshot(),
          historySize: traced ? 0 : scopedHistory.length,
          lastRewrite: traced ? null : scoped ? (matchesScope(lastRewrite) ? lastRewrite : null) : lastRewrite ?? null,
          lastFailure: traced ? null : scoped ? (matchesScope(lastFailure) ? lastFailure : null) : lastFailure ?? null,
          model: modelDiagnostics(!traced),
          pool: poolDiagnostics(),
        });
      },
    });
    disposers.push(offState);

    // C07：留存层清单与首次使用说明；策略拒绝态仍只读放行，不触发生成/模型/外连
    const offRetention = webServer.register({
      kind: 'exact',
      path: `${PREVIEW_ROUTE_PREFIX}/retention`,
      handler: (req, res) => {
        if ((req.method ?? 'GET').toUpperCase() !== 'GET') {
          json(res, 405, { ok: false, error: 'method not allowed' });
          return;
        }
        const info = buildRetentionInfo({
          persistenceEnabled: config.values.persistenceEnabled !== false,
          telemetryEnabled: config.values.telemetryEnabled !== false,
        });
        json(res, 200, { ...info, layerCount: RETENTION_LAYERS.length });
      },
    });
    disposers.push(offRetention);

    // C07：会话无痕开关（仅内存；不写盘、不写 localStorage、不触发模型或外连）
    const offSessionTrace = webServer.register({
      kind: 'exact',
      path: `${PREVIEW_ROUTE_PREFIX}/session/trace`,
      handler: async (req, res) => {
        if ((req.method ?? '').toUpperCase() !== 'POST') {
          json(res, 405, { ok: false, error: 'method not allowed' });
          return;
        }
        try {
          const raw = await readJsonBody(req);
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            denyInput(res, 'session/trace', {
              ok: false, code: 'invalid_field', error: 'invalid_field', reason: 'invalid_field', field: 'body',
            });
            return;
          }
          const body = raw as { sessionId?: unknown; trace?: unknown; hostSessionId?: unknown };
          const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
          if (sessionId.length === 0 || sessionId.length > 256) {
            denyInput(res, 'session/trace', {
              ok: false, code: 'invalid_field', error: 'invalid_field', reason: 'invalid_field', field: 'sessionId',
            });
            return;
          }
          if (typeof body.trace !== 'boolean') {
            denyInput(res, 'session/trace', {
              ok: false, code: 'invalid_field', error: 'invalid_field', reason: 'invalid_field', field: 'trace',
            });
            return;
          }
          let explicitHost: string | undefined;
          if (body.hostSessionId !== undefined && body.hostSessionId !== null) {
            if (typeof body.hostSessionId !== 'string' || body.hostSessionId.trim().length > 256) {
              denyInput(res, 'session/trace', {
                ok: false, code: 'invalid_field', error: 'invalid_field', reason: 'invalid_field', field: 'hostSessionId',
              });
              return;
            }
            const trimmed = body.hostSessionId.trim();
            if (trimmed.length > 0) explicitHost = trimmed;
          }
          const observedCurrent = readHostSessionId() ?? undefined;
          const result = traceRegistry.setTrace({
            sessionId,
            trace: body.trace,
            ...(explicitHost ? { hostSessionId: explicitHost } : {}),
            ...(observedCurrent ? { currentHostSessionId: observedCurrent } : {}),
          });
          json(res, 200, { ...result, state: traceRegistry.traceStateFor(sessionId) });
        } catch (error) {
          if (error instanceof InputGuardError) {
            denyInput(res, 'session/trace', error.issue);
            return;
          }
          json(res, 200, { ok: false, error: 'session_trace_failed' });
        }
      },
    });
    disposers.push(offSessionTrace);

    const offPreview = webServer.register({
      kind: 'exact',
      path: `${PREVIEW_ROUTE_PREFIX}/preview`,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          json(res, 405, { ok: false, error: 'method not allowed' });
          return;
        }
        const policy = currentPolicy();
        if (!policy.allowed) {
          deny(res, 'preview', policy);
          return;
        }
        const requestCleanupEpoch = getCleanupEpoch();
        try {
          const rawBody = await readJsonBody(req);
          const templateCheck = templateFieldOfBody(rawBody);
          if (!templateCheck.ok) {
            jsonInvalidTemplate(res);
            return;
          }
          const bodyGuard = validatePreviewBody(rawBody, config);
          if (!bodyGuard.ok) {
            denyInput(res, 'preview', bodyGuard);
            return;
          }
          const body = rawBody as PreviewBody;
          const text = body.text as string;
          const sessionId =
            typeof body.sessionId === 'string' && body.sessionId.trim().length > 0 ? body.sessionId.trim() : undefined;
          const tier = pickTier(body.tier);
          const view = body.view === 'full' ? 'full' : 'notice';
          const payload =
            view === 'full'
              ? await buildFullView(text, tier, config, routeClock, routeSchedule, deps.returnReserveMs)
              : buildNoticeView(text, tier, config);
          const adReview =
            templateCheck.template === 'ad_review'
              ? buildAdReview(collectAdReviewInput({ text }))
              : undefined;
          const listingFactCheck =
            templateCheck.template === 'listing_fact_check'
              ? buildListingFactCheck({ text })
              : undefined;
          const buyerReplyBoundary =
            templateCheck.template === 'buyer_reply_boundary'
              ? buildBuyerReplyBoundary({ text })
              : undefined;
          const id = `pv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
          // C07/C09：无痕或关闭持久化时不写入进程内预览历史
          const traced = sessionId !== undefined && traceRegistry.isTraced(sessionId);
          const cleanupStale = !isCleanupEpochCurrent(requestCleanupEpoch);
          const persistAllowed = config.values.persistenceEnabled !== false && !traced && !cleanupStale;
          if (persistAllowed) {
            remember({
              id,
              at: new Date().toISOString(),
              text,
              tier: payload.appliedTier,
              intent: payload.intent,
              inject: payload.decision.inject,
              noop: 'noop' in payload ? Boolean(payload.noop) : false,
              noticeItems: payload.noticeText
                ? payload.noticeText.split('\n').filter((line) => line.trim().startsWith('-')).length
                : 0,
              ...(sessionId ? { sessionId } : {}),
              projectId: resolveProjectId(),
            });
          }
          json(res, 200, {
            ok: true,
            id,
            version: buildFingerprint().version,
            mode: config.values.interactionMode,
            view,
            ...(adReview ? { adReview } : {}),
            ...(listingFactCheck ? { listingFactCheck } : {}),
            ...(buyerReplyBoundary ? { buyerReplyBoundary } : {}),
            ...payload,
            ...(traced ? { trace: true } : {}),
            ...(cleanupStale
              ? { persisted: false, persistSkipped: 'cleanup_stale' }
              : persistAllowed
                ? {}
                : { persisted: false, persistError: traced ? 'trace' : 'persistence_disabled' }),
          });
        } catch (error) {
          if (error instanceof InputGuardError) {
            denyInput(res, 'preview', error.issue);
            return;
          }
          json(res, 200, { ok: false, error: (error as Error)?.message ?? 'preview_failed' });
        }
      },
    });
    disposers.push(offPreview);

    const offConstraints = webServer.register({
      kind: 'exact',
      path: `${PREVIEW_ROUTE_PREFIX}/constraints`,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          json(res, 405, { ok: false, error: 'method not allowed' });
          return;
        }
        const policy = currentPolicy();
        if (!policy.allowed) {
          deny(res, 'constraints', policy);
          return;
        }
        const started = routeClock.now();
        const requestCleanupEpoch = getCleanupEpoch();
        try {
          const rawBody = await readJsonBody(req);
          const templateCheck = templateFieldOfBody(rawBody);
          if (!templateCheck.ok) {
            jsonInvalidTemplate(res);
            return;
          }
          const bodyGuard = validateConstraintsBody(rawBody, config);
          if (!bodyGuard.ok) {
            denyInput(res, 'constraints', bodyGuard);
            return;
          }
          const body = rawBody as PreviewBody;
          const text = body.text as string;
          const sessionId =
            typeof body.sessionId === 'string' && body.sessionId.trim().length > 0 ? body.sessionId.trim() : undefined;
          const listingFactCheck =
            templateCheck.template === 'listing_fact_check'
              ? buildListingFactCheck({ text })
              : undefined;
          const buyerReplyBoundary =
            templateCheck.template === 'buyer_reply_boundary'
              ? buildBuyerReplyBoundary({ text })
              : undefined;
          const pack = buildConstraintPack(
            text,
            config,
            templateCheck.template === 'ad_review'
              ? { template: 'ad_review' }
              : templateCheck.template === 'listing_fact_check'
                ? { template: 'listing_fact_check', listingFactCheck }
                : templateCheck.template === 'buyer_reply_boundary'
                  ? { template: 'buyer_reply_boundary', buyerReplyBoundary }
                  : undefined,
          );
          if (pack === null) {
            json(res, 200, { ok: false, error: 'empty_text' });
            return;
          }
          // C03：最终合成约束包复检（长度与敏感）通过前不写 history/results/notice
          const packGuard = guardConstraintPack(pack, config);
          if (!packGuard.ok) {
            denyInput(res, 'constraints', packGuard);
            return;
          }
          const adReview =
            templateCheck.template === 'ad_review'
              ? buildAdReview(collectAdReviewInput({ text }))
              : undefined;
          const listingFactCheckForResponse =
            templateCheck.template === 'listing_fact_check' ? listingFactCheck : undefined;
          const buyerReplyBoundaryForResponse =
            templateCheck.template === 'buyer_reply_boundary' ? buyerReplyBoundary : undefined;
          const id = `pc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
          const at = new Date().toISOString();
          const projectId = resolveProjectId();
          const traced = sessionId !== undefined && traceRegistry.isTraced(sessionId);
          const cleanupStale = !isCleanupEpochCurrent(requestCleanupEpoch);
          const persistAllowed = config.values.persistenceEnabled !== false && !traced && !cleanupStale;
          if (persistAllowed) {
            remember({
              id,
              at,
              text,
              tier: 'deep',
              intent: pack.intent,
              inject: true,
              noop: false,
              noticeItems: pack.items.length,
              ...(sessionId ? { sessionId } : {}),
              projectId,
            });
          }
          const durationMs = routeClock.now() - started;
          const fingerprintVersion = buildFingerprint().version;
          let stored: { ok: boolean; error?: string; code?: string; max?: number; actual?: number } = {
            ok: false,
            error: cleanupStale ? 'cleanup_stale' : traced ? 'trace' : 'persistence_disabled',
          };
          if (persistAllowed) {
            const constraintDurationMs = Math.max(0, Math.round(durationMs));
            const constraintModelSource: ResultModelSource = {
              requestedModel: activeProfile(loadProviders())?.model ?? '',
              actualModel: '',
              source: 'local',
              fallbackReason: null,
              durationMs: constraintDurationMs,
              generationMs: 0,
              fallbackMs: constraintDurationMs,
              strictSample: false,
              verified: true,
            };
            stored = appendResult(stateDir(), {
              id,
              at,
              stage: 'constraint',
              provider: 'local-template',
              model: '',
              durationMs,
              text: pack.constraintText,
              intent: pack.intent,
              ...(sessionId ? { sessionId } : {}),
              projectId,
              questions: [],
              assumptions: [],
              fallbackHint: null,
              timings: {
                totalMs: durationMs,
                outChars: pack.constraintText.length,
                provider: 'local-template',
                model: '',
                version: fingerprintVersion,
                stage: 'constraint',
              },
              modelSource: constraintModelSource,
            });
          }
          if (stored.ok === false && stored.code === 'result_too_large') {
            // C07：>16KiB 不截断、不追加、不伪装成功
            json(res, 200, {
              ok: false,
              error: 'result_too_large',
              code: 'result_too_large',
              max: stored.max ?? 16384,
              actual: stored.actual ?? Buffer.byteLength(pack.constraintText, 'utf8'),
              persisted: false,
              persistError: 'result_too_large',
              id,
              durationMs,
            });
            return;
          }
          if (persistAllowed && stored.ok === false) {
            console.warn(`[prompt-enhancer] result not persisted: ${sanitizeDiagnosticText(stored.error ?? 'persist_failed')}`);
          }
          json(res, 200, {
            ok: true,
            ...(adReview ? { adReview } : {}),
            ...(listingFactCheckForResponse ? { listingFactCheck: listingFactCheckForResponse } : {}),
            ...(buyerReplyBoundaryForResponse ? { buyerReplyBoundary: buyerReplyBoundaryForResponse } : {}),
            id,
            version: fingerprintVersion,
            schemaVersion: 2,
            requestedTier: 'deep',
            appliedTier: 'deep',
            decision: { inject: true, reason: 'ok', tier: 'deep', intent: pack.intent },
            suggestions: [],
            guard: { passed: true, failures: [], newFacts: [] },
            sourceText: pack.sourceText,
            constraintText: pack.constraintText,
            composedText: pack.composedText,
            noticeText: pack.noticeText,
            items: pack.items,
            intent: pack.intent,
            scene: pack.scene,
            language: pack.language,
            durationMs,
            persisted: stored.ok,
            ...(stored.ok
              ? {}
              : cleanupStale
                ? { persisted: false, persistSkipped: 'cleanup_stale', persistError: 'cleanup_stale' }
                : { persistError: traced ? 'trace' : !persistAllowed ? 'persistence_disabled' : stored.error }),
            ...(traced ? { trace: true } : {}),
          });
        } catch (error) {
          if (error instanceof InputGuardError) {
            denyInput(res, 'constraints', error.issue);
            return;
          }
          json(res, 200, { ok: false, error: (error as Error)?.message ?? 'constraints_failed' });
        }
      },
    });
    disposers.push(offConstraints);

    const offHistory = webServer.register({
      kind: 'exact',
      path: `${PREVIEW_ROUTE_PREFIX}/history`,
      handler: (req, res) => {
        if (req.method !== 'GET') {
          json(res, 405, { ok: false, error: 'method not allowed' });
          return;
        }
        let querySession = '';
        let queryProject = '';
        try {
          const url = new URL(req.url ?? '/', 'http://local');
          querySession = (url.searchParams.get('sessionId') ?? '').trim();
          queryProject = (url.searchParams.get('projectId') ?? '').trim();
        } catch {
          // 无 query 维持旧全局读兼容
        }
        // C07：无痕窗口不读历史（不复用旧内容）
        if (querySession.length > 0 && traceRegistry.isTraced(querySession)) {
          json(res, 200, { ok: true, items: [], limit: HISTORY_LIMIT, trace: true });
          return;
        }
        // C09：带 query 时仅返回匹配项目/会话记录
        const items =
          querySession.length > 0 || queryProject.length > 0
            ? history.filter(
                (item) =>
                  (querySession.length === 0 || item.sessionId === querySession) &&
                  (queryProject.length === 0 || item.projectId === queryProject),
              )
            : history;
        json(res, 200, { ok: true, items, limit: HISTORY_LIMIT });
      },
    });
    disposers.push(offHistory);

    const resultsPath = `${PREVIEW_ROUTE_PREFIX}/results`;
    const offResults = webServer.register({
      kind: 'prefix',
      path: resultsPath,
      handler: async (req, res) => {
        const method = (req.method ?? 'GET').toUpperCase();
        let url: URL;
        try {
          url = new URL(req.url ?? '/', 'http://local');
        } catch {
          json(res, 404, { ok: false, error: 'not_found' });
          return;
        }
        const pathname = url.pathname;
        if (pathname === resultsPath) {
          if (method === 'GET') {
            const rawLimit = url.searchParams.get('limit');
            const parsedLimit = rawLimit === null ? Number.NaN : Number(rawLimit);
            const limit = Math.max(1, Math.min(50, Number.isFinite(parsedLimit) ? Math.floor(parsedLimit) : 20));
            // 搜索在正文上做；少于 2 字不做过滤，避免单字命中全部记录
            const qRaw = (url.searchParams.get('q') ?? '').trim();
            const q = qRaw.length >= 2 ? qRaw.slice(0, 64) : '';
            const stageRaw = url.searchParams.get('stage');
            const stage: ResultStage | undefined =
              stageRaw === 'constraint' || stageRaw === 'expand' ? stageRaw : undefined;
            const appliedRaw = url.searchParams.get('applied');
            const applied = appliedRaw === 'true' ? true : appliedRaw === 'false' ? false : undefined;
            const sinceRaw = url.searchParams.get('since') ?? '';
            const since = sinceRaw.length > 0 && Number.isFinite(Date.parse(sinceRaw)) ? sinceRaw : undefined;
            const querySession = (url.searchParams.get('sessionId') ?? '').trim();
            const queryProject = (url.searchParams.get('projectId') ?? '').trim();
            const viewerSession = (url.searchParams.get('viewerSessionId') ?? '').trim();
            // C07/C3-fix-1 D3：viewerSessionId 仅参与 trace 阻断，不参与项目过滤
            if (
              (querySession.length > 0 && traceRegistry.isTraced(querySession)) ||
              (viewerSession.length > 0 && traceRegistry.isTraced(viewerSession))
            ) {
              json(res, 200, { ok: true, items: [], limit, matched: 0, total: 0, trace: true });
              return;
            }
            const page = queryResultSummaries(stateDir(), {
              q,
              stage,
              applied,
              since,
              limit,
              ...(querySession.length > 0 ? { sessionId: querySession } : {}),
              ...(queryProject.length > 0 ? { projectId: queryProject } : {}),
            });
            json(res, 200, { ok: true, items: page.items, limit, matched: page.matched, total: page.total });
            return;
          }
          if (method === 'DELETE') {
            const cleared = clearResults(stateDir());
            if (!cleared.ok) {
              json(res, 500, { ok: false, error: cleared.error ?? 'results_clear_failed' });
              return;
            }
            json(res, 200, { ok: true, cleared: true });
            return;
          }
          json(res, 405, { ok: false, error: 'method not allowed' });
          return;
        }
        if (!pathname.startsWith(`${resultsPath}/`)) {
          json(res, 404, { ok: false, error: 'not_found' });
          return;
        }
        let parts: string[];
        try {
          parts = pathname
            .slice(resultsPath.length + 1)
            .split('/')
            .map((part) => decodeURIComponent(part));
        } catch {
          json(res, 404, { ok: false, error: 'not_found' });
          return;
        }
        const traceQuery = (url.searchParams.get('sessionId') ?? '').trim();
        const viewerTraceQuery = (url.searchParams.get('viewerSessionId') ?? '').trim();
        if (
          (traceQuery.length > 0 && traceRegistry.isTraced(traceQuery)) ||
          (viewerTraceQuery.length > 0 && traceRegistry.isTraced(viewerTraceQuery))
        ) {
          // C07/C3-fix-1 D3：无痕窗口不读、不改写旧结果（逐条读取与已写入标记同样阻断，含 viewerSessionId）
          json(res, 404, { ok: false, error: 'not_found', trace: true });
          return;
        }
        if (parts.length === 1 && parts[0].length > 0 && method === 'GET') {
          const item = getResultRecord(stateDir(), parts[0]);
          if (item === null) {
            json(res, 404, { ok: false, error: 'not_found' });
            return;
          }
          json(res, 200, { ok: true, item });
          return;
        }
        if (parts.length === 2 && parts[0].length > 0 && parts[1] === 'applied' && method === 'POST') {
          const requestCleanupEpoch = getCleanupEpoch();
          // 空 body / 非法 body 维持 0.21 之后的一键写入语义（true）；显式 false 才撤销。
          let applied = true;
          try {
            const body = await readJsonBody(req);
            if (body.applied === false) applied = false;
            else if (body.applied === true) applied = true;
          } catch {
            // 旧客户端可能不带 body；不能因为解析失败把“已写入”改成撤销。
          }
          if (!isCleanupEpochCurrent(requestCleanupEpoch)) {
            json(res, 200, {
              ok: false,
              error: 'cleanup_stale',
              code: 'cleanup_stale',
              persisted: false,
              persistSkipped: 'cleanup_stale',
            });
            return;
          }
          const marked = markResultApplied(stateDir(), parts[0], applied);
          if (!marked.ok) {
            if (marked.error === 'not_found') {
              json(res, 404, { ok: false, error: 'not_found' });
            } else {
              json(res, 500, { ok: false, error: marked.error ?? 'results_write_failed' });
            }
            return;
          }
          json(res, 200, { ok: true, item: marked.record });
          return;
        }
        json(res, 404, { ok: false, error: 'not_found' });
      },
    });
    disposers.push(offResults);

    const offFeedback = webServer.register({
      kind: 'exact',
      path: `${PREVIEW_ROUTE_PREFIX}/feedback`,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          json(res, 405, { ok: false, error: 'method not allowed' });
          return;
        }
        const requestCleanupEpoch = getCleanupEpoch();
        try {
          const body = (await readJsonBody(req)) as PreviewBody & {
            reasons?: unknown;
            shareOriginal?: unknown;
            sharedText?: unknown;
          };
          const verdict = body.verdict === 'up' || body.verdict === 'down' ? body.verdict : null;
          if (verdict === null) {
            json(res, 200, { ok: false, error: 'invalid_verdict' });
            return;
          }
          const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
          const cleanupStale = !isCleanupEpochCurrent(requestCleanupEpoch);
          // E6a/A-94：原因仅保留固定枚举 code；原文仅在严格 shareOriginal===true 且非空 ≤20000 字符时保留逐字副本
          const reasons = sanitizeFeedbackReasons(body.reasons);
          const shared = sanitizeFeedbackShare(body.shareOriginal, body.sharedText);
          // C07：无痕或关闭持久化时不追加 feedback.jsonl；C08：清理代际失配跳过
          const persisted =
            config.values.persistenceEnabled !== false &&
            !cleanupStale &&
            !(sessionId.length > 0 && traceRegistry.isTraced(sessionId));
          if (persisted) {
            appendFeedback({
              verdict,
              id: typeof body.id === 'string' ? body.id : undefined,
              intent: typeof body.intent === 'string' ? body.intent : undefined,
              tier: typeof body.tier === 'string' ? body.tier : undefined,
              noop: body.noop === true,
              ...(reasons.length > 0 ? { reasons } : {}),
              ...(shared ? { sharedOriginal: shared.sharedOriginal } : {}),
            });
            if (feedbackCounts === null) feedbackCounts = loadFeedbackCounts();
            if (verdict === 'up') feedbackCounts.up += 1;
            else feedbackCounts.down += 1;
          }
          json(res, 200, {
            ok: true,
            ...(persisted ? {} : { skipped: true, persisted: false }),
            ...(cleanupStale ? { persistSkipped: 'cleanup_stale' } : {}),
            sharedOriginalStored: Boolean(persisted && shared),
            feedback: feedbackSnapshot(),
          });
        } catch (error) {
          json(res, 200, { ok: false, error: (error as Error)?.message ?? 'feedback_failed' });
        }
      },
    });
    disposers.push(offFeedback);

    const rewriteRuntime = {
      setLastRewrite: (info: LastRewriteInfo) => {
        lastRewrite = info;
      },
      setLastFailure: (info: LastFailureInfo) => {
        lastFailure = info;
      },
    };

    // ---------- C06/D05：改写幂等键、会话代际、草稿版本与关闭 ----------
    type RewriteIdemEntry = {
      key: string;
      sessionId: string;
      stage: string;
      /** D05：同 requestId 不同 body/版本冲突检测（只存 sha256 摘要） */
      signature: string;
      status: 'inflight' | 'done';
      promise: Promise<Record<string, unknown>>;
      payload?: Record<string, unknown>;
    };
    const REWRITE_IDEM_LIMIT = 128;
    const rewriteIdem = new Map<string, RewriteIdemEntry>();
    const rewriteIdemBySession = new Map<string, Set<string>>();
    /** D05：会话级单一代际（不再按 stage 拆分）；键为 sessionId 或 global */
    const rewriteGenerations = new Map<string, number>();
    const rewriteSessionEpochs = new Map<string, number>();
    /** D05：仅进程内保存活跃草稿 id/hash 与 generation，不存正文、不写盘 */
    const draftVersionStates = new Map<string, DraftVersionState>();

    const bumpRewriteGeneration = (sessionKey: string): number => {
      const next = (rewriteGenerations.get(sessionKey) ?? 0) + 1;
      rewriteGenerations.set(sessionKey, next);
      const state = draftVersionStates.get(sessionKey);
      if (state) state.generation = next;
      return next;
    };

    const removeRewriteIdem = (key: string): void => {
      const entry = rewriteIdem.get(key);
      if (!entry) return;
      rewriteIdem.delete(key);
      const keys = rewriteIdemBySession.get(entry.sessionId);
      if (keys) {
        keys.delete(key);
        if (keys.size === 0) rewriteIdemBySession.delete(entry.sessionId);
      }
    };

    const evictRewriteIdem = (): void => {
      while (rewriteIdem.size > REWRITE_IDEM_LIMIT) {
        let victim: string | undefined;
        for (const [key, entry] of rewriteIdem) {
          if (entry.status === 'done') {
            victim = key;
            break;
          }
        }
        if (!victim) break;
        removeRewriteIdem(victim);
      }
    };

    // ---------- D06：进程内操作状态表（仅元数据，不存正文、不写盘、不接触 C06 幂等表） ----------
    type OperationStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled' | 'unknown';
    interface OperationEntry {
      key: string;
      sessionId: string;
      operationId: string;
      status: OperationStatus;
      modelCalls: number;
      startedAt: number;
      updatedAt: number;
      resultAvailable: boolean;
      resultId?: string;
      inflightPromise?: Promise<Record<string, unknown>>;
    }
    const OPERATION_LIMIT = 128;
    const OPERATION_TTL_MS = 5 * 60 * 1000;
    const operationRegistry = new Map<string, OperationEntry>();
    const operationKey = (sessionId: string, operationId: string): string => `${sessionId || 'global'}\u0000${operationId}`;
    const isOperationTerminal = (status: OperationStatus): boolean =>
      status !== 'queued' && status !== 'running';
    const pruneOperations = (now = routeClock.now()): void => {
      for (const [key, entry] of [...operationRegistry.entries()]) {
        if (isOperationTerminal(entry.status) && now - entry.updatedAt > OPERATION_TTL_MS) {
          operationRegistry.delete(key);
        }
      }
      while (operationRegistry.size > OPERATION_LIMIT) {
        let victim: string | undefined;
        for (const [key, entry] of operationRegistry) {
          if (isOperationTerminal(entry.status)) {
            victim = key;
            break;
          }
        }
        if (!victim) break;
        operationRegistry.delete(victim);
      }
    };
    const touchOperation = (entry: OperationEntry): void => {
      entry.updatedAt = routeClock.now();
    };
    const createOperationEntry = (sessionId: string, operationId: string): OperationEntry => {
      pruneOperations();
      const now = routeClock.now();
      const entry: OperationEntry = {
        key: operationKey(sessionId, operationId),
        sessionId: sessionId || 'global',
        operationId,
        status: 'queued',
        modelCalls: 0,
        startedAt: now,
        updatedAt: now,
        resultAvailable: false,
      };
      operationRegistry.set(entry.key, entry);
      pruneOperations();
      return entry;
    };
    const removeSessionOperations = (sessionId: string): void => {
      const prefix = `${sessionId || 'global'}\u0000`;
      for (const key of [...operationRegistry.keys()]) {
        if (key.startsWith(prefix)) operationRegistry.delete(key);
      }
    };
    const wrapLlmForOperation = (llm: unknown, onCall: () => void): unknown => {
      if (!llm || typeof llm !== 'object') return llm;
      const source = llm as HostLlmLike;
      const wrapped: HostLlmLike = {
        ...(typeof source.listProviders === 'function'
          ? { listProviders: source.listProviders.bind(source) }
          : {}),
        ...(typeof source.listModels === 'function' ? { listModels: source.listModels.bind(source) } : {}),
        ...(typeof source.complete === 'function'
          ? {
              complete: (request: Record<string, unknown>) => {
                onCall();
                return source.complete!(request);
              },
            }
          : {}),
        ...(typeof source.chat === 'function'
          ? {
              chat: (request: Record<string, unknown>) => {
                onCall();
                return source.chat!(request);
              },
            }
          : {}),
        ...(typeof source.stream === 'function'
          ? {
              stream: (request: Record<string, unknown>) => {
                onCall();
                return source.stream!(request);
              },
            }
          : {}),
      };
      return wrapped;
    };

    const runRewriteRequest = async (args: {
      body: PreviewBody;
      signal: AbortSignal;
      sink: RewriteSink;
      started: number;
      cleanupEpoch?: number;
    }): Promise<Record<string, unknown>> => {
      const body = args.body;
      const sessionId =
        typeof body.sessionId === 'string' && body.sessionId.trim().length > 0 ? body.sessionId.trim() : '';
      const requestId =
        typeof body.requestId === 'string' && body.requestId.trim().length > 0 ? body.requestId.trim() : '';
      const stageKey = body.stage === 'expand' ? 'expand' : body.stage === 'refine' ? 'refine' : 'raw';
      const projectId = resolveProjectId();
      const traced = sessionId.length > 0 && traceRegistry.isTraced(sessionId);
      const persistenceEnabled = config.values.persistenceEnabled !== false;
      const cleanupStaleAtStart = !isCleanupEpochCurrent(args.cleanupEpoch);
      const persistAllowed = persistenceEnabled && !traced && !cleanupStaleAtStart;
      // D07：本请求 waiter 与执行共享同一绝对 deadline/有效预留；clock/schedule 来自路由注入。
      const waiterBudgetMs = retryBudgetMs();
      const waiterReserveMs = effectiveReturnReserveMs(deps.returnReserveMs, waiterBudgetMs);
      const waiterDeadline = args.started + waiterBudgetMs;

      // D05：新字段在 preview-route 内校验（不改 input-guard）；非法直接 400，0 模型/0 落盘。
      if (requestId.length > 0 && !isSafeRequestId(requestId)) {
        return {
          ok: false,
          error: 'invalid_field',
          code: 'invalid_field',
          reason: 'invalid_field',
          field: 'requestId',
          __httpStatus: 400,
        };
      }
      let parsedDraft: { id: string; seq: number } | null = null;
      if (body.draftVersionId !== undefined) {
        parsedDraft = parseDraftVersionId(body.draftVersionId);
        if (!parsedDraft) {
          return {
            ok: false,
            error: 'invalid_field',
            code: 'invalid_field',
            reason: 'invalid_field',
            field: 'draftVersionId',
            __httpStatus: 400,
          };
        }
      }
      if (body.baseDraftHash !== undefined && !isDraftHash(body.baseDraftHash)) {
        return {
          ok: false,
          error: 'invalid_field',
          code: 'invalid_field',
          reason: 'invalid_field',
          field: 'baseDraftHash',
          __httpStatus: 400,
        };
      }
      // A-77 口径 3：旧客户端缺 baseDraftHash / draftVersionId 时按 stage 计算基准并落为 hash:<hex>。
      const baseDraftHash = isDraftHash(body.baseDraftHash)
        ? body.baseDraftHash
        : fallbackBaseDraftHash(stageKey, body);
      const draftVersionId = parsedDraft ? parsedDraft.id : `hash:${baseDraftHash}`;
      const draftSeq = parsedDraft ? parsedDraft.seq : 0;
      const bindingInfo: RewriteOutcomeExtra = {
        ...(sessionId.length > 0 ? { sessionId } : {}),
        ...(requestId.length > 0 ? { requestId } : {}),
        draftVersionId,
        baseDraftHash,
      };
      const signature = createHash('sha256')
        .update(
          JSON.stringify([
            stageKey,
            draftVersionId,
            baseDraftHash,
            typeof body.text === 'string' ? body.text : '',
            typeof body.sourceText === 'string' ? body.sourceText : '',
            typeof body.constraintText === 'string' ? body.constraintText : '',
            typeof body.baseText === 'string' ? body.baseText : '',
            typeof body.tier === 'string' ? body.tier : '',
          ]),
        )
        .digest('hex');

      // D04：仅当请求明确携带新协议字段时才建账/校验/检测冲突；旧请求完全不进入此分支。
      const d04Active =
        body.constraintLedgerVersion === 1 ||
        body.constraintLedger !== undefined ||
        body.conflictResolutions !== undefined;
      let d04Processed: ConstraintLedgerProcessSuccess | null = null;
      if (d04Active) {
        if (body.constraintIncrement !== undefined && typeof body.constraintIncrement !== 'string') {
          return {
            ok: false,
            error: 'invalid_field',
            code: 'invalid_field',
            reason: 'invalid_field',
            field: 'constraintIncrement',
            __httpStatus: 400,
          };
        }
        const hasResolutions = Array.isArray(body.conflictResolutions) && body.conflictResolutions.length > 0;
        let incrementText: string | null;
        if (body.constraintIncrement !== undefined) {
          incrementText = body.constraintIncrement as string;
        } else if (hasResolutions) {
          incrementText = null;
        } else if (stageKey === 'refine') {
          incrementText = typeof body.text === 'string' ? body.text : '';
        } else {
          incrementText =
            typeof body.constraintText === 'string'
              ? body.constraintText
              : typeof body.text === 'string'
                ? body.text
                : '';
        }
        const processed = processConstraintLedger({
          ledgerInput: body.constraintLedger,
          sessionId,
          requestId,
          draftVersionId,
          incrementText,
          replaceMode: body.replaceMode,
          turnId: body.turnId,
          replaces: body.replaces,
          conflictResolutions: body.conflictResolutions,
        });
        if (!processed.ok) {
          return { ...processed, __httpStatus: 400 };
        }
        d04Processed = processed;
      }

      const requestConflictPayload = (error: string, stale: boolean): Record<string, unknown> => ({
        ok: false,
        error,
        code: error,
        reason: error,
        stage: stageKey,
        durationMs: Math.max(0, routeClock.now() - args.started),
        ...bindingInfo,
        ...(stale ? { stale: true, conflict: true } : { conflict: true }),
        outcome: error === 'request_conflict' ? failedRouteOutcome('request_conflict') : staleRouteOutcome(),
        __httpStatus: 409,
      });

      let idemKey = '';
      // A-77 口径 1 / C07：无痕、关闭持久化或 cleanup stale 时不读不写幂等表，也不消费去重。
      if (persistAllowed && (requestId.length > 0 || sessionId.length > 0)) {
        const scope = sessionId || 'global';
        if (requestId.length > 0) {
          idemKey = `${scope}\u0000rid:${requestId}`;
        } else {
          const digest = createHash('sha256')
            .update(
              JSON.stringify([
                stageKey,
                typeof body.text === 'string' ? body.text : '',
                typeof body.sourceText === 'string' ? body.sourceText : '',
                typeof body.constraintText === 'string' ? body.constraintText : '',
                typeof body.tier === 'string' ? body.tier : '',
              ]),
            )
            .digest('hex');
          idemKey = `${scope}\u0000hash:${digest}`;
        }
        const existing = rewriteIdem.get(idemKey);
        if (existing) {
          if (existing.signature !== signature) {
            return requestConflictPayload('request_conflict', false);
          }
          if (existing.status === 'done' && existing.payload) {
            return { ...existing.payload, deduplicated: true };
          }
          const reused = await waitForPromiseWithSignal(
            existing.promise,
            args.signal,
            waiterDeadline,
            waiterReserveMs,
            routeClock,
            routeSchedule,
          );
          return { ...reused, deduplicated: true };
        }
      }

      // D06：仅同 operationId 仍在途时附挂同一操作，避免第二次付费调用；不是完成结果去重。
      if (requestId.length > 0) {
        pruneOperations();
        const existingOperation = operationRegistry.get(operationKey(sessionId, requestId));
        if (
          existingOperation &&
          (existingOperation.status === 'queued' || existingOperation.status === 'running') &&
          existingOperation.inflightPromise
        ) {
          const attachedPayload = await waitForPromiseWithSignal(
            existingOperation.inflightPromise,
            args.signal,
            waiterDeadline,
            waiterReserveMs,
            routeClock,
            routeSchedule,
          );
          return { ...attachedPayload, attached: true };
        }
      }

      const sessionKey = sessionId || 'global';
      let draftState = draftVersionStates.get(sessionKey);
      if (!draftState) {
        draftState = {
          activeSeq: 0,
          activeDraftVersionId: '',
          activeDraftHash: '',
          generation: rewriteGenerations.get(sessionKey) ?? 0,
        };
        draftVersionStates.set(sessionKey, draftState);
      }
      // A-77 口径 2：新请求携带更高 seq 且绑定基准合法时进站即原子提升；低 seq / 同 seq 异 hash 早退。
      if (draftSeq > 0) {
        if (draftSeq < draftState.activeSeq) {
          return staleRewritePayload(stageKey, args.started, bindingInfo, routeClock);
        }
        if (draftSeq === draftState.activeSeq) {
          if (draftState.activeDraftVersionId !== draftVersionId || draftState.activeDraftHash !== baseDraftHash) {
            return requestConflictPayload('draft_version_conflict', true);
          }
        } else {
          draftState.activeSeq = draftSeq;
          draftState.activeDraftVersionId = draftVersionId;
          draftState.activeDraftHash = baseDraftHash;
        }
      } else if (draftState.activeSeq === 0) {
        // 旧客户端无序号：只记录当前 hash 供观测，不覆盖任何更高版本。
        draftState.activeDraftVersionId = draftVersionId;
        draftState.activeDraftHash = baseDraftHash;
      }

      const generation = bumpRewriteGeneration(sessionKey);
      draftState.generation = generation;
      const epoch = sessionId ? (rewriteSessionEpochs.get(sessionId) ?? 0) : 0;
      const generationCheck = (): boolean => {
        if (rewriteGenerations.get(sessionKey) !== generation) return false;
        if (sessionId && (rewriteSessionEpochs.get(sessionId) ?? 0) !== epoch) return false;
        const current = draftVersionStates.get(sessionKey);
        if (draftSeq > 0) {
          if (
            !current ||
            current.activeSeq !== draftSeq ||
            current.activeDraftVersionId !== draftVersionId ||
            current.activeDraftHash !== baseDraftHash
          ) {
            return false;
          }
        } else if (current && current.activeSeq > 0 && current.activeDraftHash !== baseDraftHash) {
          return false;
        }
        return true;
      };
      const execute = (): Promise<Record<string, unknown>> => {
        // D04：未确认冲突并列返回，0 模型/0 外连/0 results/history/audit 写入，不生成正文。
        if (d04Processed && d04Processed.requiresConfirmation) {
          return Promise.resolve({
            ok: false,
            error: 'requires_confirmation',
            code: 'requires_confirmation',
            reason: 'requires_confirmation',
            provider: 'none',
            stage: stageKey,
            durationMs: Math.max(0, routeClock.now() - args.started),
            ...bindingInfo,
            requiresConfirmation: true,
            conflicts: d04Processed.conflicts,
            constraintConflicts: d04Processed.conflicts,
            constraintLedger: cloneConstraintLedger(d04Processed.ledger),
            persisted: false,
          });
        }
        const d04Outcome: { ledger: ConstraintLedger; conflicts: ConstraintConflict[] } | null = d04Processed
          ? { ledger: d04Processed.ledger, conflicts: d04Processed.conflicts }
          : null;
        let operationEntry: OperationEntry | undefined = requestId.length > 0 ? createOperationEntry(sessionKey, requestId) : undefined;
        const entry = operationEntry;
        if (entry) {
          entry.status = 'running';
          touchOperation(entry);
        }
        const depsForExecute = entry
          ? {
              ...deps,
              llm: wrapLlmForOperation(deps.llm, () => {
                entry.modelCalls += 1;
                touchOperation(entry);
              }),
            }
          : deps;
        const holder: { promise?: Promise<Record<string, unknown>> } = {};
        const promise = (async () => {
          try {
            const result = await executeRewrite({
              body,
              deps: depsForExecute,
              policy: currentPolicy,
              started: args.started,
              signal: args.signal,
              sink: args.sink,
              ...rewriteRuntime,
              generationCheck,
              ...(sessionId.length > 0 ? { sessionId } : {}),
              projectId,
              traced,
              persistenceEnabled,
              binding: bindingInfo,
              cleanupEpoch: args.cleanupEpoch,
              cleanupEpochCurrent: isCleanupEpochCurrent,
            });
            if (entry) {
              touchOperation(entry);
              if (result && result.stale === true) entry.status = 'cancelled';
              else if (result && result.ok === false && result.provider !== 'none' && result.persisted !== true) {
                entry.status = 'failed';
              } else {
                entry.status = 'done';
              }
              if (result && typeof result.id === 'string') entry.resultId = result.id;
              entry.resultAvailable = Boolean(result && result.persisted === true && result.stale !== true);
            }
            if (d04Outcome && result && result.stale !== true) {
              return {
                ...result,
                constraintLedger: cloneConstraintLedger(d04Outcome.ledger),
                constraintConflicts: d04Outcome.conflicts.map((item) => ({ ...item })),
                requiresConfirmation: false,
              };
            }
            return result;
          } catch (error) {
            if (entry) {
              entry.status =
                error instanceof CancelledError || isCancelledError(error) || isClientCancelled(args.signal) || args.signal.aborted
                  ? 'cancelled'
                  : 'failed';
              entry.resultAvailable = false;
              entry.resultId = undefined;
              touchOperation(entry);
            }
            throw error;
          } finally {
            if (entry) {
              if (holder.promise && entry.inflightPromise === holder.promise) delete entry.inflightPromise;
              touchOperation(entry);
            }
          }
        })();
        holder.promise = promise;
        if (entry) entry.inflightPromise = promise;
        return promise;
      };
      if (cleanupStaleAtStart) {
        const stalePayload = await execute();
        return {
          ...stalePayload,
          ...bindingInfo,
          persisted: false,
          persistSkipped: 'cleanup_stale',
          persistError: 'cleanup_stale',
        };
      }
      if (idemKey.length === 0) return execute();

      let entry: RewriteIdemEntry;
      const promise = execute()
        .then((payload) => {
          if (payload && (payload.stale === true || !isCleanupEpochCurrent(args.cleanupEpoch))) {
            removeRewriteIdem(idemKey);
            return payload;
          }
          entry.status = 'done';
          entry.payload = payload;
          return payload;
        })
        .catch((error) => {
          removeRewriteIdem(idemKey);
          throw error;
        });
      entry = {
        key: idemKey,
        sessionId: sessionId || 'global',
        stage: stageKey,
        signature,
        status: 'inflight',
        promise,
      };
      rewriteIdem.set(idemKey, entry);
      let keys = rewriteIdemBySession.get(entry.sessionId);
      if (!keys) {
        keys = new Set<string>();
        rewriteIdemBySession.set(entry.sessionId, keys);
      }
      keys.add(idemKey);
      evictRewriteIdem();
      return promise;
    };

    const cleanupRewriteSession = (sessionId: string): Record<string, number> => {
      rewriteSessionEpochs.set(sessionId, (rewriteSessionEpochs.get(sessionId) ?? 0) + 1);
      let rewriteRequests = 0;
      let rewriteIdempotency = 0;
      const keys = rewriteIdemBySession.get(sessionId);
      if (keys) {
        for (const key of [...keys]) {
          const entry = rewriteIdem.get(key);
          if (!entry) continue;
          if (entry.status === 'inflight') rewriteRequests += 1;
          rewriteIdempotency += 1;
          rewriteIdem.delete(key);
        }
        rewriteIdemBySession.delete(sessionId);
      }
      const prefix = `${sessionId}\u0000`;
      for (const key of [...rewriteGenerations.keys()]) {
        if (key === sessionId || key.startsWith(prefix)) rewriteGenerations.delete(key);
      }
      // D05：会话关闭同时丢弃进程内活跃草稿 id/hash；旧请求由 epoch/generation 判 stale。
      draftVersionStates.delete(sessionId);
      // D06：同步清理进程内操作状态元数据（不存正文、不写盘）
      removeSessionOperations(sessionId);
      // C07/C09：同步清除窗口无痕登记、宿主绑定、当前会话对应的 last 记录与 scoped history
      const projectId = resolveProjectId();
      const traceCleared = traceRegistry.clearSession(sessionId);
      let lastCleared = 0;
      if (lastRewrite?.sessionId === sessionId) {
        lastRewrite = undefined;
        lastCleared += 1;
      }
      if (lastFailure?.sessionId === sessionId) {
        lastFailure = undefined;
        lastCleared += 1;
      }
      const historyCleared = clearHistorySession(sessionId, projectId);
      let hostCounts: Record<string, number> = {};
      try {
        hostCounts = deps.closeSession?.(sessionId) ?? {};
      } catch {
        hostCounts = {};
      }
      // 桥接：清对应 scope 的 CloudCache/modelListCache；单独挂载无 runtime 时也能失效
      invalidateBridge('session_close', { sessionId, projectId });
      const summary: Record<string, number> = { history: historyCleared, rewriteRequests, rewriteIdempotency };
      if (traceCleared > 0) summary.trace = traceCleared;
      if (lastCleared > 0) summary.last = lastCleared;
      for (const [key, value] of Object.entries(hostCounts)) {
        if (typeof value === 'number' && Number.isFinite(value)) {
          summary[key] = (summary[key] ?? 0) + value;
        }
      }
      return summary;
    };

    // ---------- C08：清除全部插件文本（范围预览 + 逐层回执） ----------
    const cleanupDiagnosticFiles = [
      'stats.json',
      'client-probe.json',
      'model-health.json',
      'mount.json',
      'real-host-error.json',
      'apply-error.json',
    ];
    const cleanupProbeDir =
      typeof deps.probeDir === 'string' && deps.probeDir.trim().length > 0 ? deps.probeDir.trim() : null;
    const deleteDiagnosticsFilesIn = (dir: string): number => {
      let removed = 0;
      for (const file of cleanupDiagnosticFiles) removed += deleteFileLayer(join(dir, file));
      return removed;
    };
    const offCleanup = webServer.register({
      kind: 'exact',
      path: `${PREVIEW_ROUTE_PREFIX}/cleanup`,
      handler: async (req, res) => {
        const method = (req.method ?? 'GET').toUpperCase();
        if (method === 'GET') {
          json(res, 200, buildCleanupPreview(getCleanupEpoch()));
          return;
        }
        if (method !== 'POST') {
          json(res, 405, { ok: false, error: 'method not allowed' });
          return;
        }
        let body: Record<string, unknown>;
        try {
          const raw = await readJsonBody(req);
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            json(res, 200, { ok: false, error: 'invalid_field', code: 'invalid_field', field: 'body' });
            return;
          }
          body = raw as Record<string, unknown>;
        } catch {
          json(res, 200, { ok: false, error: 'invalid_field', code: 'invalid_field', field: 'body' });
          return;
        }
        if (body.scope !== CLEANUP_SCOPE) {
          json(res, 200, { ok: false, error: 'invalid_field', code: 'invalid_field', field: 'scope' });
          return;
        }
        if (body.confirm !== true) {
          json(res, 200, { ok: false, error: 'invalid_field', code: 'invalid_field', field: 'confirm' });
          return;
        }
        const actions = {
          results: (): number => {
            const cleared = clearResults(stateDir());
            if (!cleared.ok) {
              throw Object.assign(new Error('results_clear_failed'), {
                code: cleared.errorCode ?? 'EACCES',
              });
            }
            return cleared.removed ?? 0;
          },
          history: (): number => {
            const removed = history.length;
            history.length = 0;
            let cleared = removed;
            if (lastRewrite !== undefined) {
              lastRewrite = undefined;
              cleared += 1;
            }
            if (lastFailure !== undefined) {
              lastFailure = undefined;
              cleared += 1;
            }
            return cleared;
          },
          session: (): number => {
            let removed = 0;
            try {
              removed += deps.cleanupBridge?.cleanupSession?.() ?? 0;
            } catch {
              // 会话内存层仍继续清本路由内的表
            }
            removed += rewriteIdem.size;
            rewriteIdem.clear();
            rewriteIdemBySession.clear();
            // D05：清理进程内草稿版本表（只存 id/hash，不写盘）；在途请求另由 cleanup epoch 判 stale。
            draftVersionStates.clear();
            // D06：清理进程内操作状态元数据（不存正文、不写盘、不触碰 C06 幂等表）
            operationRegistry.clear();
            // 保留 generation/sessionEpoch 计数：在途请求由 cleanup epoch 判定 stale 并跳过落盘，
            // 避免提前返回 legacy stale 载荷而丢失 persisted/persistSkipped 回执字段。
            return removed;
          },
          cloudCache: (): number => {
            clearModelListCache();
            return deps.cleanupBridge?.cleanupCloudCache?.() ?? 0;
          },
          idempotency: (): number => {
            if (deps.cleanupBridge?.cleanupIdempotency) return deps.cleanupBridge.cleanupIdempotency();
            return deleteFileLayer(join(stateDir(), 'idempotency.json'));
          },
          feedback: (): number => {
            const removed = deleteFileLayer(join(stateDir(), 'feedback.jsonl'));
            feedbackCounts = { up: 0, down: 0 };
            return removed;
          },
          audit: (): number => {
            if (deps.cleanupBridge?.cleanupAudit) return deps.cleanupBridge.cleanupAudit();
            return deleteFileLayer(join(stateDir(), 'audit.jsonl'));
          },
          diagnostics: (): number => {
            let removed = 0;
            if (deps.cleanupBridge?.cleanupDiagnostics) {
              removed += deps.cleanupBridge.cleanupDiagnostics();
            } else {
              removed += deleteDiagnosticsFilesIn(stateDir());
            }
            if (cleanupProbeDir && cleanupProbeDir !== stateDir()) {
              removed += deleteDiagnosticsFilesIn(cleanupProbeDir);
            }
            return removed;
          },
        };
        const receipt: CleanupReceipt = runCleanup({
          stateDir: stateDir(),
          currentEpoch: getCleanupEpoch(),
          faults: deps.cleanupFaults,
          actions,
          applyEpoch: setCleanupEpoch,
        });
        json(res, 200, receipt);
      },
    });
    disposers.push(offCleanup);

    // ---------- D05：进程内草稿版本公告（只存 id/hash，不存正文、不写盘、0 模型/0 外连） ----------
    const offDraftVersion = webServer.register({
      kind: 'exact',
      path: `${PREVIEW_ROUTE_PREFIX}/draft/version`,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          json(res, 405, { ok: false, error: 'method not allowed' });
          return;
        }
        let raw: unknown;
        try {
          raw = await readJsonBody(req);
        } catch {
          json(res, 400, { ok: false, error: 'invalid_field', code: 'invalid_field', field: 'body' });
          return;
        }
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          json(res, 400, { ok: false, error: 'invalid_field', code: 'invalid_field', field: 'body' });
          return;
        }
        const body = raw as Record<string, unknown>;
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
        if (!isSafeSessionId(sessionId)) {
          json(res, 400, { ok: false, error: 'invalid_field', code: 'invalid_field', field: 'sessionId' });
          return;
        }
        const parsed = parseDraftVersionId(body.draftVersionId);
        if (!parsed) {
          json(res, 400, { ok: false, error: 'invalid_field', code: 'invalid_field', field: 'draftVersionId' });
          return;
        }
        if (!isDraftHash(body.draftHash)) {
          json(res, 400, { ok: false, error: 'invalid_field', code: 'invalid_field', field: 'draftHash' });
          return;
        }
        const draftHash = body.draftHash;
        let state = draftVersionStates.get(sessionId);
        if (!state) {
          state = {
            activeSeq: 0,
            activeDraftVersionId: '',
            activeDraftHash: '',
            generation: rewriteGenerations.get(sessionId) ?? 0,
          };
          draftVersionStates.set(sessionId, state);
        }
        const currentPayload = (): Record<string, unknown> => ({
          sessionId,
          activeSeq: state!.activeSeq,
          activeDraftVersionId: state!.activeDraftVersionId,
          activeDraftHash: state!.activeDraftHash,
          draftVersionId: state!.activeDraftVersionId,
          draftHash: state!.activeDraftHash,
          generation: state!.generation,
        });
        if (parsed.seq < state.activeSeq) {
          json(res, 200, { ok: true, ignored: true, ...currentPayload() });
          return;
        }
        if (parsed.seq === state.activeSeq) {
          if (state.activeDraftVersionId === parsed.id && state.activeDraftHash === draftHash) {
            json(res, 200, { ok: true, ignored: false, idempotent: true, ...currentPayload() });
            return;
          }
          json(res, 409, {
            ok: false,
            error: 'draft_version_conflict',
            code: 'draft_version_conflict',
            conflict: true,
            sessionId,
            requestedDraftVersionId: parsed.id,
            requestedDraftHash: draftHash,
            ...currentPayload(),
          });
          return;
        }
        state.activeSeq = parsed.seq;
        state.activeDraftVersionId = parsed.id;
        state.activeDraftHash = draftHash;
        // A-77：更高版本公告使在途旧请求失效（会话级 generation 递增）。
        bumpRewriteGeneration(sessionId);
        state.generation = rewriteGenerations.get(sessionId) ?? state.generation;
        json(res, 200, { ok: true, ignored: false, promoted: true, ...currentPayload() });
      },
    });
    disposers.push(offDraftVersion);

    const offSessionClose = webServer.register({
      kind: 'exact',
      path: `${PREVIEW_ROUTE_PREFIX}/session/close`,
      handler: async (req, res) => {
        if ((req.method ?? '').toUpperCase() !== 'POST') {
          json(res, 405, { ok: false, error: 'method not allowed' });
          return;
        }
        try {
          const raw = await readJsonBody(req);
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            json(res, 200, {
              ok: false,
              error: 'invalid_field',
              code: 'invalid_field',
              reason: 'invalid_field',
              field: 'body',
            });
            return;
          }
          const rawId = (raw as PreviewBody).sessionId;
          if (typeof rawId !== 'string' || rawId.trim().length === 0) {
            json(res, 200, {
              ok: false,
              error: 'invalid_field',
              code: 'invalid_field',
              reason: 'invalid_field',
              field: 'sessionId',
            });
            return;
          }
          const sessionId = rawId.trim();
          // 策略拒绝态也允许关闭会话；只清内存、不联网、不回显正文
          const cleared = cleanupRewriteSession(sessionId);
          const total = Object.values(cleared).reduce((sum, value) => sum + value, 0);
          json(res, 200, { ok: true, closed: true, sessionId, cleared, total });
        } catch (error) {
          json(res, 200, { ok: false, error: (error as Error)?.message ?? 'session_close_failed' });
        }
      },
    });
    disposers.push(offSessionClose);

    // ---------- D06：能力查询（0 模型/0 外连/0 写入/无正文） ----------
    const offRewriteCapabilities = webServer.register({
      kind: 'exact',
      path: `${PREVIEW_ROUTE_PREFIX}/rewrite/capabilities`,
      handler: async (req, res) => {
        const method = (req.method ?? 'GET').toUpperCase();
        if (method !== 'GET') {
          json(res, 405, { ok: false, error: 'method not allowed' });
          return;
        }
        const streaming = typeof res.write === 'function';
        json(res, 200, {
          ok: true,
          streaming,
          endpoints: { rewrite: true, stream: streaming },
          operationStatus: true,
        });
      },
    });
    disposers.push(offRewriteCapabilities);

    // ---------- D06：操作状态查询（仅内存元数据，无正文，0 模型/0 外连/0 写入） ----------
    const offRewriteOperation = webServer.register({
      kind: 'exact',
      path: `${PREVIEW_ROUTE_PREFIX}/rewrite/operation`,
      handler: async (req, res) => {
        const method = (req.method ?? 'GET').toUpperCase();
        if (method !== 'GET') {
          json(res, 405, { ok: false, error: 'method not allowed' });
          return;
        }
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const operationId = (url.searchParams.get('operationId') ?? '').trim();
        const sessionId = (url.searchParams.get('sessionId') ?? '').trim();
        if (!isSafeRequestId(operationId)) {
          json(res, 400, { ok: false, error: 'invalid_field', code: 'invalid_field', field: 'operationId' });
          return;
        }
        if (!isSafeSessionId(sessionId)) {
          json(res, 400, { ok: false, error: 'invalid_field', code: 'invalid_field', field: 'sessionId' });
          return;
        }
        pruneOperations();
        const entry = operationRegistry.get(operationKey(sessionId, operationId));
        if (!entry) {
          json(res, 200, {
            ok: true,
            found: false,
            operationId,
            sessionId,
            status: 'not_found',
            modelCalls: 0,
            resultAvailable: false,
          });
          return;
        }
        json(res, 200, {
          ok: true,
          found: true,
          operationId,
          sessionId,
          status: entry.status,
          modelCalls: entry.modelCalls,
          startedAt: new Date(entry.startedAt).toISOString(),
          updatedAt: new Date(entry.updatedAt).toISOString(),
          resultAvailable: entry.resultAvailable,
          ...(entry.resultId ? { resultId: entry.resultId } : {}),
        });
      },
    });
    disposers.push(offRewriteOperation);

    const offRewrite = webServer.register({
      kind: 'exact',
      path: `${PREVIEW_ROUTE_PREFIX}/rewrite`,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          json(res, 405, { ok: false, error: 'method not allowed', outcome: deniedRouteOutcome('method_not_allowed') });
          return;
        }
        const entryPolicy = currentPolicy();
        if (!entryPolicy.allowed) {
          deny(res, 'rewrite', entryPolicy);
          return;
        }
        const started = routeClock.now();
        const requestCleanupEpoch = getCleanupEpoch();
        const clientAbort = new AbortController();
        // 只认 res 的 close，且必须还没正常结束；req.close 在 body 读完就会触发，不能当取消。
        const onClose = () => {
          if (!res.writableEnded) clientAbort.abort(new CancelledError());
        };
        res.on?.('close', onClose);
        try {
          const rawBody = await readJsonBody(req);
          if (isClientCancelled(clientAbort.signal)) throw new CancelledError();
          const templateCheck = templateFieldOfBody(rawBody);
          if (!templateCheck.ok) {
            jsonInvalidTemplate(res);
            return;
          }
          const bodyGuard = validateRewriteBody(rawBody, config);
          if (!bodyGuard.ok) {
            denyInput(res, 'rewrite', bodyGuard, { durationMs: routeClock.now() - started });
            return;
          }
          const payload = await runRewriteRequest({
            body: rawBody as PreviewBody,
            signal: clientAbort.signal,
            sink: SILENT_SINK,
            started,
            cleanupEpoch: requestCleanupEpoch,
          });
          const status = payload.__httpStatus === 400 || payload.__httpStatus === 409 ? payload.__httpStatus : 200;
          delete payload.__httpStatus;
          json(res, status, payload);
        } catch (error) {
          // 取消不是失败：不写错误响应、不触发兜底、不落盘。
          if (isClientCancelled(clientAbort.signal) || isCancelledError(error)) return;
          if (error instanceof InputGuardError) {
            denyInput(res, 'rewrite', error.issue, { durationMs: routeClock.now() - started });
            return;
          }
          if (error instanceof AccessDeniedError) {
            const policy = currentPolicy();
            deps.onAccessDenied?.('rewrite', policy);
            json(res, 200, {
              ok: false,
              error: 'access_denied',
              reason: error.reason,
              allowed: false,
              policy: copyAccessPolicy(policy),
              outcome: deniedRouteOutcome(error.reason, 'policy_denied'),
            });
            return;
          }
          const message = (error as Error)?.message ?? 'rewrite_failed';
          json(res, 200, {
            ok: false,
            error: message,
            durationMs: routeClock.now() - started,
            outcome: failedRouteOutcome(safeOutcomeCode(failureCode(message), 'rewrite_failed')),
          });
        } finally {
          res.off?.('close', onClose);
        }
      },
    });
    disposers.push(offRewrite);

    /**
     * 流式端点（0.32）：与 /rewrite 同一套准备、通道与 finalize，只多了增量事件。
     * 客户端把「500ms 内收到 open」当作能力探测；探不到就整版回退 /rewrite。
     */
    const offRewriteStream = webServer.register({
      kind: 'exact',
      path: `${PREVIEW_ROUTE_PREFIX}/rewrite/stream`,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          json(res, 405, { ok: false, error: 'method not allowed', outcome: deniedRouteOutcome('method_not_allowed') });
          return;
        }
        // 老宿主可能只给了一个最小 response 实现；没有 write 就不要装成流式。
        if (typeof res.write !== 'function') {
          json(res, 503, { ok: false, error: 'stream_unavailable', outcome: failedRouteOutcome('stream_unavailable') });
          return;
        }
        const entryPolicy = currentPolicy();
        if (!entryPolicy.allowed) {
          writeDeniedEvent(res, entryPolicy);
          return;
        }
        const entryRevision = entryPolicy.revision;
        const policyStillCurrent = (): boolean => {
          const policy = currentPolicy();
          return policy.allowed && policy.revision === entryRevision;
        };
        const started = routeClock.now();
        const requestCleanupEpoch = getCleanupEpoch();
        const clientAbort = new AbortController();
        const onClose = () => {
          if (!res.writableEnded) clientAbort.abort(new CancelledError());
        };
        res.on?.('close', onClose);
        // E5a（E06）：流式也要对非法 template 统一返回 HTTP 400 JSON；先读请求体，
        // 其他字段错误仍在打开流后按既有 error/end 事件路径处理。
        let preReadRawBody: unknown;
        let preReadError: unknown;
        try {
          preReadRawBody = await readJsonBody(req);
        } catch (error) {
          preReadError = error;
        }
        if (isClientCancelled(clientAbort.signal)) {
          res.off?.('close', onClose);
          return;
        }
        if (preReadError === undefined) {
          const templateCheck = templateFieldOfBody(preReadRawBody);
          if (!templateCheck.ok) {
            res.off?.('close', onClose);
            jsonInvalidTemplate(res);
            return;
          }
        }
        if (!openStream(res, started)) {
          res.off?.('close', onClose);
          res.end();
          return;
        }
        let phase: RewriteStreamPhase = 'thinking';
        const sink: RewriteSink = {
          streaming: true,
          phase: (next, meta) => {
            if (!policyStillCurrent()) return;
            if (next === phase) return;
            phase = next;
            writeEvent(res, {
              type: 'phase',
              phase: next,
              ...(meta ? { retryIn: meta.retryIn, attempt: meta.attempt, max: meta.max } : {}),
            });
          },
          delta: (text) => {
            if (!policyStillCurrent()) return;
            writeEvent(res, { type: 'delta', text });
          },
        };
        try {
          if (preReadError !== undefined) throw preReadError;
          const rawBody = preReadRawBody;
          if (isClientCancelled(clientAbort.signal)) throw new CancelledError();
          const bodyGuard = validateRewriteBody(rawBody, config);
          if (!bodyGuard.ok) {
            deps.onInputBlocked?.('rewrite/stream', bodyGuard);
            writeEvent(res, guardIssueEvent(bodyGuard));
            res.end();
            return;
          }
          const payload = await runRewriteRequest({
            body: rawBody as PreviewBody,
            signal: clientAbort.signal,
            sink,
            started,
            cleanupEpoch: requestCleanupEpoch,
          });
          // 取消：不写 done、不落盘（finalize 内部已再确认一次）
          if (isClientCancelled(clientAbort.signal)) return;
          delete payload.__httpStatus;
          writeEvent(res, { type: 'done', payload });
          res.end();
        } catch (error) {
          if (isClientCancelled(clientAbort.signal) || isCancelledError(error)) return;
          if (error instanceof InputGuardError) {
            deps.onInputBlocked?.('rewrite/stream', error.issue);
            writeEvent(res, guardIssueEvent(error.issue));
            res.end();
            return;
          }
          if (error instanceof AccessDeniedError) {
            const policy = currentPolicy();
            deps.onAccessDenied?.('rewrite/stream', policy);
            writeEvent(res, {
              type: 'error',
              code: 'access_denied',
              message: 'access_denied',
              reason: error.reason,
              failure: null,
              outcome: deniedRouteOutcome(error.reason, 'policy_denied'),
            });
            res.end();
            return;
          }
          const message = (error as Error)?.message ?? 'rewrite_failed';
          const code = failureCode(message);
          const failure = buildFailureReport(
            [{ name: '流式输出', code, hint: explainFailure(code, message).label, detail: message }],
            'zh',
          );
          writeEvent(res, {
            type: 'error',
            message,
            failure: failure ?? null,
            outcome: failedRouteOutcome(safeOutcomeCode(code, 'rewrite_failed')),
          });
          res.end();
        } finally {
          res.off?.('close', onClose);
        }
      },
    });
    disposers.push(offRewriteStream);

    const offProviders = webServer.register({
      kind: 'exact',
      path: `${PREVIEW_ROUTE_PREFIX}/providers`,
      handler: async (req, res) => {
        const method = (req.method ?? 'GET').toUpperCase();
        if (method === 'GET') {
          const store = loadProviders();
          const policy = currentPolicy();
          json(res, 200, {
            ok: true,
            activeId: store.activeId,
            items: store.items.map(toPublic),
            globalFallback: store.globalFallback ?? defaultGlobalFallback(),
            policy: copyAccessPolicy(policy),
            authorizationHint: authorizationHint(policy),
          });
          return;
        }
        if (method === 'POST') {
          try {
            const body = await readJsonBody(req);
            const result = validateDraft(body);
            if (!result.ok) {
              json(res, 200, { ok: false, error: result.error });
              return;
            }
            const store = loadProviders();
            // C05：保存只做 validateDraft 格式校验，绝不触发网络探测
            const merged = upsertProfile(store, result.value, new Date().toISOString(), () =>
              `pv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
            );
            if (!merged.ok) {
              json(res, 200, { ok: false, error: merged.error });
              return;
            }
            saveProviders(merged.store);
            // C05/C09：保存/更新 profile 后模型列表缓存立即失效，并通知跨模块缓存失效桥
            invalidateBridge('provider_save');
            json(res, 200, {
              ok: true,
              item: toPublic(merged.item),
              activeId: merged.store.activeId,
              formatOnly: true,
              probed: false,
            });
          } catch (error) {
            json(res, 200, { ok: false, error: (error as Error)?.message ?? '保存失败' });
          }
          return;
        }
        if (method === 'DELETE') {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1');
          const id = url.searchParams.get('id') ?? '';
          if (id.length === 0) {
            json(res, 200, { ok: false, error: '缺少 id' });
            return;
          }
          const next = removeProfile(loadProviders(), id);
          saveProviders(next);
          // C09：删除 profile 时清对应模型健康与缓存
          invalidateBridge('provider_delete', undefined, { profileId: id });
          const policy = currentPolicy();
          json(res, 200, {
            ok: true,
            activeId: next.activeId,
            policy: copyAccessPolicy(policy),
            authorizationHint: authorizationHint(policy),
          });
          return;
        }
        json(res, 405, { ok: false, error: 'method not allowed' });
      },
    });
    disposers.push(offProviders);

    const offProvidersActive = webServer.register({
      kind: 'exact',
      path: `${PREVIEW_ROUTE_PREFIX}/providers/active`,
      handler: async (req, res) => {
        if ((req.method ?? '').toUpperCase() !== 'POST') {
          json(res, 405, { ok: false, error: 'method not allowed' });
          return;
        }
        try {
          const body = await readJsonBody(req);
          const raw = body.id;
          const id = raw === null ? null : typeof raw === 'string' && raw.length > 0 ? raw : undefined;
          if (id === undefined) {
            json(res, 200, { ok: false, error: 'id 必须是字符串或 null' });
            return;
          }
          const next = setActive(loadProviders(), id);
          saveProviders(next);
          invalidateBridge('provider_active');
          const policy = currentPolicy();
          const active = next.items.find((item) => item.id === next.activeId);
          const activeAllowed = active ? isProfileAuthorized(policy.channels, active.id) : false;
          json(res, 200, {
            ok: true,
            activeId: next.activeId,
            policy: copyAccessPolicy(policy),
            authorizationHint: authorizationHint(policy),
            ...(active
              ? {
                  authorized: activeAllowed,
                  notice: activeAllowed
                    ? authorizationHint(policy)
                    : `当前激活 profile 不在授权范围内，改写不会使用它。${authorizationHint(policy)}`,
                }
              : {}),
          });
        } catch (error) {
          json(res, 200, { ok: false, error: (error as Error)?.message ?? '切换失败' });
        }
      },
    });
    disposers.push(offProvidersActive);

    const offProvidersFallback = webServer.register({
      kind: 'exact',
      path: `${PREVIEW_ROUTE_PREFIX}/providers/fallback`,
      handler: async (req, res) => {
        if ((req.method ?? '').toUpperCase() !== 'POST') {
          json(res, 405, { ok: false, error: 'method not allowed' });
          return;
        }
        try {
          const body = (await readJsonBody(req)) as unknown as { enabled?: unknown; order?: unknown };
          const store = loadProviders();
          const result = setGlobalFallback(store, { enabled: body.enabled, order: body.order });
          if (!result.ok) {
            json(res, 200, { ok: false, error: result.error });
            return;
          }
          saveProviders(result.store);
          invalidateBridge('provider_fallback');
          const policy = currentPolicy();
          json(res, 200, {
            ok: true,
            globalFallback: result.globalFallback,
            policy: copyAccessPolicy(policy),
            authorizationHint: authorizationHint(policy),
            notice:
              policy.channels.ownKey && policy.channels.direct
                ? `跨服务商回退仍只使用已授权 profile。${authorizationHint(policy)}`
                : `多服务商回退需要直连（direct）授权；当前未开启时回退只会留在本地模板。${authorizationHint(policy)}`,
          });
        } catch (error) {
          json(res, 200, { ok: false, error: (error as Error)?.message ?? '保存失败' });
        }
      },
    });
    disposers.push(offProvidersFallback);

    const offProvidersHealth = webServer.register({
      kind: 'exact',
      path: `${PREVIEW_ROUTE_PREFIX}/providers/health`,
      handler: async (req, res) => {
        const method = (req.method ?? 'GET').toUpperCase();
        if (method !== 'GET') {
          json(res, 405, { ok: false, error: 'method not allowed' });
          return;
        }
        const now = Date.now();
        const store = readModelHealth();
        const currentProject = resolveProjectId();
        json(res, 200, {
          ok: true,
          checkedAt: new Date(now).toISOString(),
          items: Object.values(store.entries)
            .filter((entry) => !entry.projectId || entry.projectId === currentProject)
            .map((entry) => ({
              profileId: entry.profileId,
              model: entry.model,
              ...(entry.projectId ? { projectId: entry.projectId } : {}),
              status: entry.status,
              checkedAt: entry.checkedAt,
              until: entry.until,
              cooling: isModelCooling(entry, now),
              ...(entry.latencyMs === undefined ? {} : { latencyMs: entry.latencyMs }),
              ...(entry.errorCode === undefined ? {} : { errorCode: entry.errorCode }),
            })),
        });
      },
    });
    disposers.push(offProvidersHealth);

    const offProvidersHealthReset = webServer.register({
      kind: 'exact',
      path: `${PREVIEW_ROUTE_PREFIX}/providers/health/reset`,
      handler: async (req, res) => {
        if ((req.method ?? '').toUpperCase() !== 'POST') {
          json(res, 405, { ok: false, error: 'method not allowed' });
          return;
        }
        try {
          const body = await readJsonBody(req);
          const profileId = typeof body.profileId === 'string' ? body.profileId.trim() : '';
          const model = typeof body.model === 'string' ? body.model.trim() : '';
          const rawProject = (body as unknown as { projectId?: unknown }).projectId;
          const projectId = typeof rawProject === 'string' ? rawProject.trim() : '';
          if (profileId.length === 0 && model.length > 0) {
            json(res, 200, { ok: false, error: '按模型重置时也要给 profileId' });
            return;
          }
          const next = await updateModelHealth(modelHealthPath(), (store) =>
            resetModelHealth(store, profileId || undefined, model || undefined, projectId || undefined),
          );
          json(res, 200, { ok: true, remaining: Object.keys(next.entries).length });
        } catch (error) {
          json(res, 200, { ok: false, error: (error as Error)?.message ?? '重置失败' });
        }
      },
    });
    disposers.push(offProvidersHealthReset);

    const offProvidersModels = webServer.register({
      kind: 'exact',
      path: `${PREVIEW_ROUTE_PREFIX}/providers/models`,
      handler: async (req, res) => {
        if ((req.method ?? '').toUpperCase() !== 'POST') {
          json(res, 405, { ok: false, error: 'method not allowed' });
          return;
        }
        const policy = currentPolicy();
        if (!policy.allowed) {
          deny(res, 'providers/models', policy, { purpose: MODELS_PURPOSE });
          return;
        }
        if (!policy.channels.cloudEnabled || !policy.channels.ownKey) {
          denyChannel(res, 'providers/models', policy, { purpose: MODELS_PURPOSE });
          return;
        }
        const scope = {
          policy: copyAccessPolicy(policy),
          authorizationHint: authorizationHint(policy),
          purpose: MODELS_PURPOSE,
        };
        try {
          const body = await readJsonBody(req);
          const id = typeof body.id === 'string' ? body.id : '';
          // 已保存 id 必须通过白名单；无 id 的草稿探测只需 cloud.enabled && ownKey（上面已校验）
          if (id.length > 0 && policy.channels.profiles !== 'all' && !isProfileAuthorized(policy.channels, id)) {
            denyProvider(res, 'providers/models', policy, id, scope);
            return;
          }
          const found = id.length > 0 ? loadProviders().items.find((item) => item.id === id) : undefined;
          if (id.length > 0 && !found) {
            json(res, 200, { ok: false, error: '找不到这条配置', ...scope });
            return;
          }
          const baseURL = typeof body.baseURL === 'string' && body.baseURL.trim().length > 0
            ? body.baseURL.trim()
            : (found?.baseURL ?? '');
          const rawKey = body.apiKey;
          const apiKey = typeof rawKey === 'string' && rawKey.trim().length > 0 ? rawKey.trim() : (found?.apiKey ?? '');
          if (baseURL.length === 0) {
            json(res, 200, { ok: false, error: '请填写 API 地址', ...scope });
            return;
          }
          try {
            const parsed = new URL(baseURL);
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('protocol');
          } catch {
            json(res, 200, { ok: false, error: 'API 地址格式不正确，请填写 https://… 的接口地址', ...scope });
            return;
          }
          if (apiKey.length === 0) {
            json(res, 200, { ok: false, error: '请填写 API key', ...scope });
            return;
          }
          const result = await fetchModels(baseURL, apiKey);
          if (result.ok) {
            // C09：模型列表刷新触发失效桥（保留刚写入的模型列表缓存，只清运行时 CloudCache/健康）；随后写入带项目/授权指纹的缓存
            invalidateBridge('models_refresh', undefined, undefined, false);
            rememberModelList(baseURL, apiKey, result.items.map((item) => item.id), {
              projectId: resolveProjectId(),
              providerFingerprint: policy.providerFingerprint ?? '',
            });
          }
          // 只回传 id 列表与推荐项；fetchModels 的结果不含 key，也没有落盘。
          json(res, 200, {
            ...(result.ok ? result : { ok: false, error: result.error }),
            ...scope,
          });
        } catch (error) {
          json(res, 200, { ok: false, error: (error as Error)?.message ?? '读取模型列表失败', ...scope });
        }
      },
    });
    disposers.push(offProvidersModels);

    const offProvidersTest = webServer.register({
      kind: 'exact',
      path: `${PREVIEW_ROUTE_PREFIX}/providers/test`,
      handler: async (req, res) => {
        if ((req.method ?? '').toUpperCase() !== 'POST') {
          json(res, 405, { ok: false, error: 'method not allowed' });
          return;
        }
        const policy = currentPolicy();
        if (!policy.allowed) {
          deny(res, 'providers/test', policy, { purpose: TEST_PURPOSE });
          return;
        }
        if (!policy.channels.cloudEnabled || !policy.channels.ownKey) {
          denyChannel(res, 'providers/test', policy, { purpose: TEST_PURPOSE });
          return;
        }
        const scope = {
          policy: copyAccessPolicy(policy),
          authorizationHint: authorizationHint(policy),
          purpose: TEST_PURPOSE,
        };
        try {
          const body = await readJsonBody(req);
          const id = typeof body.id === 'string' ? body.id : '';
          if (id.length > 0 && policy.channels.profiles !== 'all' && !isProfileAuthorized(policy.channels, id)) {
            denyProvider(res, 'providers/test', policy, id, scope);
            return;
          }
          const found = id.length > 0 ? loadProviders().items.find((item) => item.id === id) : undefined;
          if (id.length > 0 && !found) {
            json(res, 200, { ok: false, error: '找不到这条配置', ...scope });
            return;
          }

          // 表单里改过的值优先：用户常改完地址直接点「测试」，不该去测已保存的旧值
          const pick = (key: 'baseURL' | 'model', fallback: string | undefined): string => {
            const raw = body[key];
            return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : (fallback ?? '');
          };
          const baseURL = pick('baseURL', found?.baseURL);
          const model = pick('model', found?.model);
          const rawKey = body.apiKey;
          // 编辑时 key 留空表示「沿用已保存的」，这里补上，否则测试必然失败
          const apiKey = typeof rawKey === 'string' && rawKey.trim().length > 0 ? rawKey.trim() : (found?.apiKey ?? '');

          const check = validateDraft({ name: 'probe', baseURL, model, apiKey });
          if (!check.ok) {
            json(res, 200, { ok: false, error: check.error, ...scope });
            return;
          }
          if (check.value.apiKey.length === 0) {
            json(res, 200, { ok: false, error: '请填写 API key', ...scope });
            return;
          }

          const [models, probe] = await Promise.all([
            fetchModels(check.value.baseURL, check.value.apiKey, 10_000),
            probeProvider({
              baseURL: check.value.baseURL,
              apiKey: check.value.apiKey,
              model: check.value.model,
            }),
          ]);
          // 列表为空或不可用时返回 null，不能把「拿不到列表」误报成「模型不存在」。
          const modelExists = models.ok && models.count > 0
            ? models.items.some((item) => item.id === check.value.model)
            : null;
          const payload: Record<string, unknown> = {
            ok: probe.ok,
            latencyMs: probe.latencyMs,
            modelExists,
            modelCount: models.ok ? models.count : null,
            ...scope,
          };
          if (!probe.ok) {
            payload.error = probe.error;
            payload.errorCode = probe.errorCode;
            payload.errorLabel = probe.errorLabel;
            payload.errorAction = probe.errorAction;
          }
          json(res, 200, payload);
        } catch (error) {
          json(res, 200, { ok: false, error: (error as Error)?.message ?? '测试失败', ...scope });
        }
      },
    });
    disposers.push(offProvidersTest);

    const offProvidersAuto = webServer.register({
      kind: 'exact',
      path: `${PREVIEW_ROUTE_PREFIX}/providers/auto`,
      handler: async (req, res) => {
        if ((req.method ?? '').toUpperCase() !== 'POST') {
          json(res, 405, { ok: false, error: 'method not allowed' });
          return;
        }
        const policy = currentPolicy();
        if (!policy.allowed) {
          deny(res, 'providers/auto', policy, { purpose: AUTO_PURPOSE, probed: false, saved: false });
          return;
        }
        if (!policy.channels.cloudEnabled || !policy.channels.ownKey) {
          denyChannel(res, 'providers/auto', policy, { purpose: AUTO_PURPOSE, probed: false, saved: false });
          return;
        }
        if (!hasUnrestrictedOwnKey(policy.channels)) {
          denyProvider(res, 'providers/auto', policy, undefined, {
            purpose: AUTO_PURPOSE,
            probed: false,
            saved: false,
          });
          return;
        }
        const scope = {
          policy: copyAccessPolicy(policy),
          authorizationHint: authorizationHint(policy),
          purpose: AUTO_PURPOSE,
        };
        const started = routeClock.now();
        try {
          const body = await readJsonBody(req);
          // C05：必须显式二次确认；未确认前 0 网络、0 保存
          if ((body as { confirm?: unknown }).confirm !== true) {
            json(res, 200, {
              ok: false,
              error: 'confirmation_required',
              reason: 'confirmation_required',
              probed: false,
              saved: false,
              ...scope,
            });
            return;
          }
          const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
          if (apiKey.length < 8) {
            json(res, 200, { ok: false, error: '请粘贴完整的 API key', probed: false, saved: false, ...scope });
            return;
          }

          const detected = await detectVendor(apiKey);
          if (!detected) {
            json(res, 200, {
              ok: false,
              error: '这个 key 在 DeepSeek / Kimi / OpenAI 都没有通过验证，请确认是否复制完整、是否已开通',
              durationMs: routeClock.now() - started,
              probed: true,
              saved: false,
              ...scope,
            });
            return;
          }

          const store = loadProviders();
          const now = new Date().toISOString();
          // 同一地址已有配置就更新它，避免每次识别都堆一条
          const existing = store.items.find((item) => item.baseURL === detected.baseURL);
          let nextStore: ProviderStore;
          let saved: ProviderProfile;

          if (existing) {
            saved = { ...existing, apiKey, model: detected.model, updatedAt: now };
            nextStore = {
              ...store,
              items: store.items.map((item) => (item.id === existing.id ? saved : item)),
              activeId: existing.id,
            };
          } else {
            saved = {
              id: `pv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
              name: detected.name,
              baseURL: detected.baseURL,
              apiKey,
              model: detected.model,
              createdAt: now,
              updatedAt: now,
            };
            nextStore = { ...store, items: [...store.items, saved], activeId: saved.id };
          }

          saveProviders(nextStore);
          invalidateBridge('provider_auto');
          json(res, 200, {
            ok: true,
            item: toPublic(saved),
            activeId: nextStore.activeId,
            vendor: detected.name,
            modelCount: detected.modelCount,
            durationMs: routeClock.now() - started,
            probed: true,
            saved: true,
            ...scope,
          });
        } catch (error) {
          json(res, 200, { ok: false, error: (error as Error)?.message ?? '识别失败', probed: false, saved: false, ...scope });
        }
      },
    });
    disposers.push(offProvidersAuto);
  } catch (error) {
    for (const dispose of disposers) {
      try {
        dispose();
      } catch {
        // 卸载失败不影响宿主
      }
    }
    return { mounted: false, reason: (error as Error)?.message ?? 'register_failed' };
  }

  return {
    mounted: true,
    dispose: () => {
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          // 同上
        }
      }
      if (mountedStateDir === (injectedStateDir && injectedStateDir.trim().length > 0 ? injectedStateDir.trim() : null)) {
        mountedStateDir = null;
      }
    },
  };
}
