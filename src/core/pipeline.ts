import {
  DEFAULT_BUDGETS,
  type Budgets,
  type ChangeItem,
  type EnhanceRequest,
  type EnhanceResult,
  type EngineSource,
  type GuardReport,
  type Placeholder,
  type ReasonCode,
  type RouteDecision,
} from '../types.js';
import type { ResolvedConfig } from '../types.js';
import type { ClassifyResult, TaskDecision } from './classify.js';
import { selectTier } from './classify.js';
import { classifyFailure, failureCode, retryDisposition } from './failure-text.js';
import { guardPrompt, type GuardInput } from './guard.js';
import { preprocess, type PreprocessResult } from './preprocess.js';
import { modelForRoute, resolveRoute } from './route.js';
import type { RenderOutput } from './render.js';
import { sha256 } from './text.js';
import {
  effectiveReturnReserveMs,
  realSchedule,
  remainingModelMs,
  systemClock,
  withTimeout,
  type Clock,
  type Schedule,
} from './timeouts.js';
import { mapChange, mapOutcomeRetention, mapSource, safeOutcomeCode, type RewriteOutcome, type OutcomeGenerationTerminal } from './outcome.js';

export interface EngineInput {
  request: EnhanceRequest;
  preprocessed: PreprocessResult;
  classification: ClassifyResult;
  /** B03：可选单一任务决定；缺省沿用 classification.decision */
  decision?: TaskDecision;
  /** 本轮路由；引擎据此选模式与模型，自定义引擎可忽略 */
  route?: RouteDecision;
}

export interface LocalDraft extends RenderOutput {
  source: EngineSource;
}

export interface EngineStats {
  calls: number;
  parseErrors: number;
}

export interface EnhanceEngine {
  local(input: EngineInput): LocalDraft;
  cloud?(input: EngineInput, local: LocalDraft, signal: AbortSignal, attempt?: number): Promise<LocalDraft>;
  stats?(): EngineStats;
}

/** 只缓存在守卫通过后的云端结果，避免把失败结果反复喂回重试 */
export interface DraftCache {
  get(key: string): LocalDraft | undefined;
  set(key: string, draft: LocalDraft, meta?: { projectId?: string; sessionId?: string }): void;
}

export interface PipelineDeps {
  config: ResolvedConfig;
  engine: EnhanceEngine;
  clock?: Clock;
  /** D07：可选调度器；缺省 realSchedule，旧调用行为不变 */
  schedule?: Schedule;
  /** D07：返回预留配置；注入只能调小，硬上限 500ms */
  returnReserveMs?: number;
  budgets?: Partial<Budgets>;
  guard?: (input: GuardInput) => GuardReport;
  cache?: DraftCache;
  /** 深度档依赖 systemPrompt 注入；宿主不支持时为 false（§3.1） */
  deepAvailable?: boolean;
  /** D09：可选外部取消信号；缺省行为与旧调用完全一致 */
  signal?: AbortSignal;
}

export const EMPTY_GUARD: GuardReport = {
  intentCoverage: 1,
  missingSlots: [],
  newFacts: [],
  lengthRatio: 1,
  pasteSafe: true,
  passed: true,
  failures: [],
  softFindings: [],
};

const CANCELLED_GUARD: GuardReport = {
  ...EMPTY_GUARD,
  missingSlots: [],
  newFacts: [],
  pasteSafe: false,
  passed: false,
  failures: [],
  softFindings: [],
};

/** D09：识别取消类错误；外层 catch 必须先判断取消，不能落成 internal_error。 */
function isCancellationLikeError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const value = error as { name?: unknown; code?: unknown; message?: unknown };
  const name = typeof value.name === 'string' ? value.name : '';
  const code = typeof value.code === 'string' ? value.code : '';
  const message = typeof value.message === 'string' ? value.message : '';
  return (
    name === 'AbortError' ||
    name === 'CancelledError' ||
    (name === 'TimeoutError' && /abort|cancel/i.test(message)) ||
    code === 'ABORT_ERR' ||
    code === 'CLIENT_CANCELLED' ||
    code === 'CANCELLED' ||
    /\b(?:abort|aborted|cancel|cancelled|canceled)\b|取消/i.test(message)
  );
}

function baseResult(
  status: EnhanceResult['status'],
  appliedTier: EnhanceResult['appliedTier'],
  durationMs: number,
  guard: GuardReport,
  extra: Partial<EnhanceResult> = {},
): EnhanceResult {
  return {
    status,
    appliedTier,
    changes: extra.changes ?? [],
    placeholders: extra.placeholders ?? [],
    guard,
    source: extra.source ?? 'none',
    durationMs: Math.max(0, Math.round(durationMs)),
    ...extra,
  };
}

const DENIED_PIPELINE_REASONS = new Set([
  'disabled',
  'empty_input',
  'too_long',
  'policy_denied',
  'sensitive_blocked',
  'invalid_field',
  'field_too_long',
  'composed_too_long',
]);

function pipelineTerminal(status: EnhanceResult['status'], reasonCode?: string, policyDenied = false): OutcomeGenerationTerminal {
  if (policyDenied || (reasonCode !== undefined && DENIED_PIPELINE_REASONS.has(reasonCode))) return 'denied';
  if (status === 'success' || status === 'preview') return 'completed';
  if (status === 'skipped') return 'skipped';
  return 'failed';
}

function attachPipelineOutcome(
  result: EnhanceResult,
  request: EnhanceRequest,
  options: { policyDenied?: boolean } = {},
): EnhanceResult {
  // D09：取消结果固定口径，旧字段不得冒充 success/preview。
  if (result.cancelled === true || result.reasonCode === 'cancelled') {
    const provider = result.source === 'cloud' ? 'host-llm' : result.source === 'local' ? 'local-template' : '';
    const cancelledOutcome: RewriteOutcome = {
      schemaVersion: 1,
      verified: true,
      generation: { terminal: 'cancelled', reasonCode: 'cancelled' },
      content: { verdict: 'fail', basis: 'guard' },
      change: { verdict: 'unverified' },
      retention: { status: 'not_attempted', reason: 'cancelled' },
      source: mapSource({ provider, model: '', source: result.source }),
      reason: { code: 'cancelled' },
    };
    const sanitized: EnhanceResult = { ...result };
    delete sanitized.enhancedText;
    return {
      ...sanitized,
      status: 'failed',
      reasonCode: 'cancelled',
      cancelled: true,
      outcome: cancelledOutcome,
    };
  }
  const terminal = pipelineTerminal(result.status, result.reasonCode, options.policyDenied === true);
  const generated = result.status === 'success' || result.status === 'preview';
  const contentVerdict =
    terminal === 'denied' || terminal === 'skipped'
      ? 'not_applicable'
      : result.status === 'success' || result.status === 'preview'
        ? result.guard.passed
          ? 'pass'
          : 'fail'
        : result.reasonCode === 'guard_rejected' || result.guard?.passed === false
          ? 'fail'
          : 'unverified';
  const changeVerdict = generated && typeof result.enhancedText === 'string'
    ? mapChange(request.rawText, result.enhancedText)
    : 'not_applicable';
  const persistSkipped = typeof result.persistSkipped === 'string' ? result.persistSkipped : undefined;
  const resultId =
    typeof (result as { resultId?: unknown }).resultId === 'string'
      ? (result as { resultId?: string }).resultId
      : undefined;
  const retention = mapOutcomeRetention({
    saved: result.persisted === true,
    resultId,
    cleanupStale: persistSkipped === 'cleanup_stale',
    traced: request.trace === true || persistSkipped === 'trace',
    persistenceDisabled: request.persistenceAllowed === false || persistSkipped === 'persistence_disabled',
    persistError: result.persistError,
    persistSkipped,
    fallbackReason: safeOutcomeCode(
      result.reasonCode ?? (options.policyDenied === true ? 'policy_denied' : 'not_stored'),
      'not_stored',
    ),
  });
  const provider = result.source === 'cloud' ? 'host-llm' : result.source === 'local' ? 'local-template' : '';
  const reasonCode = safeOutcomeCode(
    result.reasonCode ?? (options.policyDenied ? 'policy_denied' : result.status === 'success' ? 'ok' : result.status),
    'unknown',
  );
  const outcome: RewriteOutcome = {
    schemaVersion: 1,
    verified: true,
    generation: {
      terminal,
      ...(result.reasonCode ? { reasonCode } : {}),
    },
    content: { verdict: contentVerdict, basis: result.guard.passed ? 'guard' : 'guard' },
    change: { verdict: changeVerdict },
    retention,
    source: mapSource({ provider, model: '', source: result.source }),
    reason: { code: reasonCode },
  };
  return { ...result, outcome };
}

/**
 * C09：缓存键覆盖项目/会话/规则/语言/路由模型/来源与授权快照；
 * 任何影响输出或授权条件的字段变化都必须不命中旧项。
 */
function cacheKey(
  request: EnhanceRequest,
  config: ResolvedConfig,
  route: RouteDecision,
  classification: ClassifyResult,
): string {
  const tags = request.contextApproved ? JSON.stringify(request.context ?? {}) : '';
  const values = config.values;
  return sha256(
    JSON.stringify({
      schema: 2,
      projectId: request.projectId ?? '',
      sessionId: request.sessionId ?? '',
      rules: {
        tier: request.tier,
        defaultTier: values.defaultTier,
        style: values.style,
        maxOutputChars: values.maxOutputChars,
        maxInputChars: values.maxInputChars,
        systemPromptEnabled: values.systemPromptEnabled,
        contextEnabled: values.contextEnabled,
        includeWorkdirTags: values.includeWorkdirTags,
        detectDependencies: values.detectDependencies,
        contextApproved: Boolean(request.contextApproved),
        context: tags,
        language: classification.language ?? request.language ?? '',
      },
      route: {
        mode: route.mode,
        model: modelForRoute(route.mode, config),
        cloudMode: values.cloudMode,
        cloudSlotsModel: values.cloudSlotsModel,
        cloudRewriteModel: values.cloudRewriteModel,
        channelOrder: values.channelOrder,
        fallbackPolicy: values.fallbackPolicy,
      },
      auth: {
        cloudEnabled: values.cloudEnabled,
        cloudAllowed: request.policy.cloudAllowed,
        channelHostModel: values.channelHostModel,
        channelOwnKey: values.channelOwnKey,
        channelAllowedProviders: [...values.channelAllowedProviders],
        projectDisabled: request.policy.projectDisabled,
        sensitiveHit: request.policy.sensitiveHit,
        policyRevision: request.policy.revision ?? null,
        providerFingerprint: request.providerFingerprint ?? request.policy.providerFingerprint ?? '',
      },
      rawText: request.rawText,
    }),
  );
}

/**
 * 一次增强的七步时序（§3.5）。函数不抛错：所有异常在边界内转换为结果对象（I2）。
 * 第 5 步守卫是安全阀，第 6 步由调用方执行（这里是纯计算，便于测试与回滚）。
 */
export async function runPipeline(request: EnhanceRequest, deps: PipelineDeps): Promise<EnhanceResult> {
  const clock = deps.clock ?? systemClock;
  const schedule = deps.schedule ?? realSchedule;
  const budgets: Budgets = { ...DEFAULT_BUDGETS, ...deps.budgets };
  const guardFn = deps.guard ?? guardPrompt;
  const started = clock.now();
  // D07：每次动作入口只建一次绝对 deadline；所有云端尝试共享同一剩余与有效返回预留。
  const deadline = started + budgets.totalMs;
  const effectiveReserveMs = effectiveReturnReserveMs(deps.returnReserveMs, budgets.totalMs);
  const remainingModel = (): number => remainingModelMs(deadline, effectiveReserveMs, clock.now());

  const elapsed = (): number => clock.now() - started;

  // D01：所有返回点统一附带 outcome，并保留全部旧字段
  const result = (
    status: EnhanceResult['status'],
    appliedTier: EnhanceResult['appliedTier'],
    durationMs: number,
    guard: GuardReport,
    extra: Partial<EnhanceResult> = {},
  ): EnhanceResult => attachPipelineOutcome(baseResult(status, appliedTier, durationMs, guard, extra), request);

  let currentTier: EnhanceResult['appliedTier'] = request.tier;
  let currentSource: EngineSource = 'none';
  let cloudAttempts = 0;
  let cloudFailure: string[] | undefined;
  let route: RouteDecision | undefined;
  const isCancelledSignal = (): boolean => deps.signal?.aborted === true;
  const cancelledResult = (): EnhanceResult =>
    result('failed', currentTier, elapsed(), CANCELLED_GUARD, {
      cancelled: true,
      reasonCode: 'cancelled',
      source: currentSource,
      cloudAttempts,
      ...(cloudFailure ? { cloudFailure: [...cloudFailure] } : {}),
      ...(route ? { route } : {}),
    });

  try {
    // D09：任何阶段前先看取消；已取消直接返回取消结果，不进入后续步骤。
    if (isCancelledSignal()) return cancelledResult();

    // 1. 策略与空输入：不进入增强
    if (!deps.config.values.enabled || request.policy.projectDisabled) {
      return result('skipped', request.tier, elapsed(), EMPTY_GUARD, { reasonCode: 'disabled' });
    }
    if (request.rawText.trim().length === 0) {
      return result('skipped', request.tier, elapsed(), EMPTY_GUARD, { reasonCode: 'empty_input' });
    }
    if (isCancelledSignal()) return cancelledResult();

    // 2. 预处理（预算 30ms）
    const pre = preprocess(request.rawText, deps.config.values.maxInputChars);
    if (isCancelledSignal()) return cancelledResult();
    if (pre.isEmpty) {
      return result('skipped', request.tier, elapsed(), EMPTY_GUARD, { reasonCode: 'empty_input' });
    }
    if (pre.tooLong) {
      // 超过长度阈值：不改写正文，按原文放行并给出原因（§6.2 超长）
      return result('skipped', request.tier, elapsed(), EMPTY_GUARD, { reasonCode: 'too_long' });
    }
    if (elapsed() > budgets.interceptMs) {
      return result('degraded', request.tier, elapsed(), EMPTY_GUARD, { reasonCode: 'timeout' });
    }

    const sensitiveHit = pre.sensitiveHits.length > 0 || request.policy.sensitiveHit;

    // 3. 分类与选档
    const classification = selectTier({
      text: pre.text,
      requestedTier: request.tier,
      defaultTier: deps.config.values.defaultTier,
      alreadyStructured: pre.alreadyStructured,
      longMode: pre.longMode,
      deepAvailable: Boolean(deps.deepAvailable && deps.config.values.systemPromptEnabled),
    });
    currentTier = classification.tier;

    if (classification.skip) {
      return result('skipped', classification.tier, elapsed(), EMPTY_GUARD, {
        reasonCode: classification.skipReason,
        route: resolveRoute(classification.intent, deps.config, classification.tier),
      });
    }
    if (isCancelledSignal()) return cancelledResult();

    // 4. 本地增强（预算 300ms）。引擎异常不抛出，按原文放行；本地结果同时是云端兜底。
    let draft: LocalDraft;
    try {
      draft = deps.engine.local({ request, preprocessed: pre, classification, decision: classification.decision });
    } catch (error) {
      if (isCancelledSignal() || isCancellationLikeError(error)) return cancelledResult();
      return result('degraded', classification.tier, elapsed(), EMPTY_GUARD, {
        reasonCode: 'engine_unavailable',
      });
    }
    currentSource = draft.source;
    if (isCancelledSignal()) return cancelledResult();
    if (elapsed() > budgets.interceptMs + budgets.localMs) {
      return result('degraded', classification.tier, elapsed(), EMPTY_GUARD, { reasonCode: 'timeout' });
    }

    // 4.5 路由：按意图决定 rewrite / slots / local（评测结论的落地位置）
    route = resolveRoute(classification.intent, deps.config, classification.tier);
    const slotsMode = route.mode === 'slots';
    // C07/C09：无痕或关闭持久化时不读不写缓存；拒绝路径在 cloudAllowed 之外，cache.get 0 次。
    const cache =
      deps.config.values.cloudCache && request.trace !== true && request.persistenceAllowed !== false
        ? deps.cache
        : undefined;
    const cloudGuardInput = (candidate: LocalDraft): GuardInput => ({
      original: pre.text,
      enhanced: candidate.text,
      skeleton: candidate.skeleton,
      tier: classification.tier,
      language: classification.language,
      maxOutputChars: deps.config.values.maxOutputChars,
      // 两种云模式都只拦数字/版本类事实：槽位里的“SQL/Node”是框架措辞，不是事实
      factMode: 'numeric',
      minIntentCoverage: slotsMode ? 0.95 : 0.3,
      requireKeyAnchors: true,
      // 云改写常带完整代码块；只要成对就允许，本地路径仍要求围栏数量不变
      allowFences: true,
      requirements: pre.requirements,
      lengthLimits: pre.lengthLimits,
    });

    // 5. 混合路由：本地基线 → 缓存 → 云端（可重试）→ 失败保留本地
    const cloudAllowed =
      route.mode !== 'local' &&
      deps.config.values.cloudEnabled &&
      request.policy.cloudAllowed &&
      !sensitiveHit &&
      typeof deps.engine.cloud === 'function';

    if (cloudAllowed) {
      if (isCancelledSignal()) return cancelledResult();
      const key = cache ? cacheKey(request, deps.config, route, classification) : '';
      const cached = key ? cache?.get(key) : undefined;
      if (cached && guardFn(cloudGuardInput(cached)).passed) {
        draft = { ...cached, source: 'cloud' };
        currentSource = draft.source;
      }
      if (isCancelledSignal()) return cancelledResult();

      if (draft.source !== 'cloud') {
        const maxAttempts = 1 + Math.max(0, deps.config.values.cloudRetry);
        for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
          if (isCancelledSignal()) return cancelledResult();
          const cloudBudget = Math.min(budgets.cloudMs, remainingModel());
          if (cloudBudget <= 0) {
            cloudFailure = ['budget_exhausted'];
            break;
          }

          cloudAttempts += 1;
          // D09：本次云端尝试使用「外部取消 + 本次预算超时」合成 AbortController。
          const attemptController = new AbortController();
          const externalSignal = deps.signal;
          const onExternalAbort = (): void => {
            if (!attemptController.signal.aborted) attemptController.abort(externalSignal?.reason);
          };
          if (externalSignal) externalSignal.addEventListener('abort', onExternalAbort, { once: true });
          const budgetTimer = schedule(() => {
            if (!attemptController.signal.aborted) attemptController.abort(new Error('cloud_budget_timeout'));
          }, cloudBudget);
          try {
            // D08：把 engine.cloud 的异步拒绝从 withTimeout 的“超时兜底”里区分出来，
            // 才能真正进入 catch 按 classifyFailure/retryDisposition 分类；真超时仍走 timedOut。
            let cloudThrew = false;
            let thrownByCloud: unknown;
            const trackedCloud = Promise.resolve(
              deps.engine.cloud!(
                { request, preprocessed: pre, classification, decision: classification.decision, route },
                draft,
                attemptController.signal,
                attempt,
              ),
            ).catch((error: unknown) => {
              cloudThrew = true;
              thrownByCloud = error;
              return null as never;
            });
            const cloud = await withTimeout(
              trackedCloud,
              cloudBudget,
              () => null,
              externalSignal,
              schedule,
            );
            // 取消优先于超时/空结果/守卫：不进入下一 attempt，不重试，不写 cache。
            if (cloud.aborted || isCancelledSignal()) return cancelledResult();
            if (cloudThrew) throw thrownByCloud;
            if (cloud.timedOut) {
              attemptController.abort();
              cloudFailure = ['timeout'];
              break;
            }
            if (!cloud.value) {
              cloudFailure = ['empty_cloud_result'];
              continue;
            }
            const cloudReport = guardFn(cloudGuardInput(cloud.value));
            if (cloudReport.passed) {
              if (isCancelledSignal()) return cancelledResult();
              draft = { ...cloud.value, source: 'cloud' };
              currentSource = draft.source;
              if (key && cache) {
                cache.set(key, draft, {
                  projectId: request.projectId ?? '',
                  sessionId: request.sessionId ?? '',
                });
              }
              break;
            }
            cloudFailure = [...cloudReport.failures];
          } catch (error) {
            if (isCancelledSignal()) return cancelledResult();
            if (attemptController.signal.aborted) {
              // 本次预算超时触发的 abort 不是外部取消：按超时结束，不返回 cancelled。
              cloudFailure = ['timeout'];
              break;
            }
            if (isCancellationLikeError(error)) return cancelledResult();
            // D08：pipeline 与路由共用 classifyFailure/retryDisposition；不写 model-health：
            // EnhanceEngine.cloud 没有稳定 provider/model 身份，禁止伪造冷却 key，冷却复用由路由承担。
            const err = error as { message?: unknown; code?: unknown; cause?: unknown; status?: unknown } | undefined;
            const maybeCause = err?.cause as { code?: unknown; message?: unknown } | undefined;
            let detail =
              typeof err?.message === 'string' && err.message.length > 0 ? err.message : String(error);
            if (/^[45]\d\d$/.test(detail.trim())) detail = `HTTP_${detail.trim()}`;
            const networkCode = [maybeCause?.code, maybeCause?.message, err?.code].find(
              (value): value is string =>
                typeof value === 'string' &&
                /^(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ECONNABORTED|EPIPE|UND_ERR_[A-Z_]+)$/i.test(value),
            );
            if (networkCode && !detail.includes(networkCode)) detail += ` | ${networkCode}`;
            const status = typeof err?.status === 'number' ? err.status : Number(err?.status);
            if (Number.isFinite(status) && status >= 400 && status <= 599 && !new RegExp(`HTTP_?${status}\\b`, 'i').test(detail)) {
              detail += ` HTTP_${status}`;
            }
            if (
              typeof err?.code === 'string' &&
              /^[A-Z][A-Z0-9_]{2,}$/.test(err.code) &&
              !detail.includes(err.code)
            ) {
              detail += ` | ${err.code}`;
            }
            const code = failureCode(detail);
            const failureClass = classifyFailure(code, detail);
            const disposition = retryDisposition(code, detail);
            // auth/quota/config/ambiguous 立即停止；rate_limit/transient/unreachable 在既有上限内重试。
            if (
              failureClass === 'auth' ||
              failureClass === 'quota' ||
              failureClass === 'config' ||
              failureClass === 'ambiguous' ||
              !disposition.retrySameCandidate
            ) {
              cloudFailure = ['engine_error'];
              break;
            }
            // 本次云端失败，允许在 maxAttempts 内重试；重试仍失败则保留本地结果
            cloudFailure = ['engine_error'];
          } finally {
            budgetTimer.cancel();
            externalSignal?.removeEventListener('abort', onExternalAbort);
          }
        }
      }
    }

    /** 需要用户确认的项：缺失信息、模型给的默认假设、新增场景词 */
    function reviewOf(guard: GuardReport): string[] {
      const items = [
        ...draft.placeholders.map((item) => `待补充：${item.prompt}`),
        ...draft.changes.filter((item) => item.kind === 'assumption').map((item) => `默认假设：${item.after}`),
        ...guard.softFindings.map((term) => `新增场景词：${term}`),
      ];
      return [...new Set(items)].slice(0, 6);
    }

    function finishWithGuard(): EnhanceResult {
      if (isCancelledSignal()) return cancelledResult();
      // 6. 守卫（预算 50ms）
      const guardStarted = clock.now();
      const guard = guardFn({
        original: pre.text,
        enhanced: draft.text,
        skeleton: draft.skeleton,
        tier: classification.tier,
        language: classification.language,
        maxOutputChars: deps.config.values.maxOutputChars,
        requirements: pre.requirements,
        lengthLimits: pre.lengthLimits,
        ...(draft.source === 'cloud' ? cloudGuardInput(draft) : {}),
      });
      if (isCancelledSignal()) return cancelledResult();
      if (clock.now() - guardStarted > budgets.guardMs) {
        return result('degraded', classification.tier, elapsed(), guard, {
          reasonCode: 'timeout',
          changes: draft.changes,
          placeholders: draft.placeholders,
          source: draft.source,
          cloudAttempts,
          cloudFailure,
          route,
          review: reviewOf(guard),
        });
      }
      if (!guard.passed) {
        return result('degraded', classification.tier, elapsed(), guard, {
          reasonCode: 'guard_rejected',
          source: draft.source,
          cloudAttempts,
          cloudFailure,
          route,
        });
      }

      // 7. 总预算硬截断
      if (elapsed() > budgets.totalMs) {
        return result('degraded', classification.tier, elapsed(), guard, {
          reasonCode: 'timeout',
          cloudAttempts,
          cloudFailure,
          route,
        });
      }

      const review = reviewOf(guard);
      if (isCancelledSignal()) return cancelledResult();
      return result('success', classification.tier, elapsed(), guard, {
        enhancedText: draft.text,
        changes: draft.changes as ChangeItem[],
        placeholders: draft.placeholders as Placeholder[],
        source: draft.source,
        cloudAttempts,
        cloudFailure,
        route,
        review,
        needsReview: review.length > 0,
      });
    }

    if (isCancelledSignal()) return cancelledResult();
    return finishWithGuard();
  } catch (error) {
    // D09：外层 catch 必须先判断取消，禁止取消转成 internal_error 或继续降级成功。
    if (isCancelledSignal() || isCancellationLikeError(error)) return cancelledResult();
    return result('failed', request.tier, elapsed(), EMPTY_GUARD, { reasonCode: 'internal_error' });
  }
}

export function policyDeniedResult(request: EnhanceRequest, reason: ReasonCode = 'policy_denied'): EnhanceResult {
  return attachPipelineOutcome(
    baseResult('skipped', request.tier, 0, EMPTY_GUARD, { reasonCode: reason }),
    request,
    { policyDenied: true },
  );
}
