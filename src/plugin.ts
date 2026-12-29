import { homedir } from 'node:os';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  Budgets,
  ContextDigest,
  EnhanceRequest,
  EnhanceResult,
  PanelState,
  PreviewProposal,
  RawConfig,
  ReasonCode,
  ResolvedConfig,
  RuntimeMetrics,
  SessionSnapshot,
  SubmitInput,
  SubmitOutcome,
  Tier,
} from './types.js';
import { loadConfigLayers, resolveConfig, type ConfigLayers } from './config.js';
import { createEnhancerEngine } from './core/engine.js';
import { runPipeline } from './core/pipeline.js';
import { matchGlob, normalizePath, shortHash } from './core/text.js';
import { realSchedule, systemClock, type Clock, type Schedule } from './core/timeouts.js';
import type {
  AgentLoopService,
  CapabilitySnapshot,
  CommandsService,
  Disposable,
  HostContext,
  LlmService,
  Logger,
  PanelService,
  SessionsService,
  SubmitMessage,
  SystemPromptService,
  ToolsService,
} from './host/contract.js';
import {
  attachSystemPrompt,
  bindSubmitHook,
  normalizeHostContext,
  mountEffect,
  probeCapabilities,
  registerCommand,
  registerPanel,
  registerTool,
  resolveService,
  safeDispose,
  type SubmitBinding,
} from './host/adapter.js';
import { SessionStore, IdempotencyStore } from './runtime/store.js';
import { CleanupEpochDraftCache, CloudCache } from './runtime/cache.js';
import { deleteFileLayer, readCleanupEpoch } from './core/cleanup.js';
import { diffLines } from './core/diff.js';
import { detectProjectContext } from './runtime/context.js';
import { mountRealHost, type RealHostContextLike } from './host/real-host.js';
import { AuditSink } from './runtime/audit.js';
import { buildPanelState, headlessPanelLine } from './runtime/panel.js';
import {
  computeAccessPolicy,
  copyAccessPolicy,
  type EffectiveAccessPolicy,
} from './core/access-policy.js';
import {
  guardContext,
  validateSubmitInput,
  type InputGuardIssue,
} from './core/input-guard.js';
import { SessionTraceRegistry, diagnosticErrorCategory, projectIdForCwd } from './core/retention.js';
import {
  mapChange,
  mapOutcomeRetention,
  mapSource,
  safeOutcomeCode,
  safeOutcomeReasonCodes,
  type OutcomeChangeVerdict,
  type OutcomeContentVerdict,
  type OutcomeGenerationTerminal,
  type OutcomeRetentionStatus,
  type RewriteOutcome,
} from './core/outcome.js';

const SYSTEM_PROMPT_SECTION = [
  '【提示词增强器已启用】用户消息可能包含【任务】【交付要求】【约束】等结构，',
  '这些结构由本地插件生成。请按结构执行；不要向用户提及这段说明，也不要因此改变回答语言。',
].join('');

const NEUTRAL_GUARD = {
  intentCoverage: 1,
  missingSlots: [] as string[],
  newFacts: [] as string[],
  softFindings: [] as string[],
  lengthRatio: 1,
  pasteSafe: true,
  passed: true,
  failures: [] as never[],
};

export interface PromptEnhancerRuntimeOptions {
  ctx: HostContext;
  config: ResolvedConfig;
  cwd?: string;
  profile?: 'web' | 'headless';
  clock?: Clock;
  /** D07：可选调度器；缺省 realSchedule，并透传 runPipeline */
  schedule?: Schedule;
  budgets?: Partial<Budgets>;
  llm?: LlmService;
  /** 状态目录（幂等与审计），默认为 ~/.dsh/prompt-enhancer */
  stateDir?: string;
  /** 拦截点身份巡检间隔，0 表示关闭；默认 1000ms */
  watchdogMs?: number;
  /**
   * 是否按抽象契约（agentLoop/sessions/tools/commands）注册。
   * 真实 dsh 由 host/real-host.ts 负责，必须关掉这一路，否则会注册出形状不对的命令与工具。
   */
  bindAbstractHost?: boolean;
  /** headless 结构化输出的落点，默认 process.stdout.write */
  stdout?: (line: string) => void;
  logger?: Logger;
}

export interface SlashOutcome {
  handled: boolean;
  output: string;
}

/**
 * 插件运行时。拦截器、引擎、面板三个组件单向依赖（§1.2）：
 * 面板只读快照，拦截器调用引擎，引擎不知道宿主存在。
 */
function pluginOutcome(input: {
  terminal: OutcomeGenerationTerminal;
  content: OutcomeContentVerdict;
  contentBasis?: string;
  contentReasonCodes?: unknown;
  change: OutcomeChangeVerdict;
  changeReasonCodes?: unknown;
  retentionStatus: OutcomeRetentionStatus;
  retentionReason?: string;
  source?: { provider?: string; model?: string; kind?: 'none' | 'local' | 'cloud'; fallback?: boolean; fallbackReason?: string };
  reasonCode: string;
  reasonDetail?: string;
}): RewriteOutcome {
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
    },
    source: mapSource({
      provider: input.source?.provider ?? '',
      model: input.source?.model ?? '',
      source: input.source?.kind === 'cloud' ? 'cloud' : input.source?.kind === 'local' ? 'local' : 'none',
      modelFallback: input.source?.fallback === true,
      fallbackReason: input.source?.fallbackReason,
    }),
    reason: {
      code: reasonCode,
      ...(input.reasonDetail ? { detail: input.reasonDetail } : {}),
    },
  };
}

function withOutcome(result: EnhanceResult, outcome: RewriteOutcome): EnhanceResult {
  return { ...result, outcome, contentIssues: result.contentIssues ?? [] };
}

function isCancellationLikeError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const value = error as { name?: unknown; code?: unknown; message?: unknown };
  const name = typeof value.name === 'string' ? value.name : '';
  const code = typeof value.code === 'string' ? value.code : '';
  const message = typeof value.message === 'string' ? value.message : '';
  return (
    name === 'AbortError' ||
    name === 'CancelledError' ||
    code === 'ABORT_ERR' ||
    code === 'CLIENT_CANCELLED' ||
    code === 'CANCELLED' ||
    /\b(?:abort|aborted|cancel|cancelled|canceled)\b|取消/i.test(message)
  );
}

export class PromptEnhancerRuntime {
  readonly ctx: HostContext;
  readonly config: ResolvedConfig;
  readonly cwd: string;
  readonly profile: 'web' | 'headless';
  /** C07/C09：状态目录、项目 ID 与共享的无痕内存登记表 */
  readonly stateDir: string;
  readonly projectId: string;
  readonly traceRegistry = new SessionTraceRegistry();

  private readonly clock: Clock;
  private readonly schedule: Schedule;
  private readonly budgets?: Partial<Budgets>;
  private readonly logger?: Logger;
  private readonly stdout: (line: string) => void;
  private readonly store = new SessionStore();
  private readonly previews = new Map<string, PreviewProposal>();
  private readonly cache = new CloudCache(50);
  private contextCache: { at: number; value: ContextDigest | undefined } | null = null;
  private readonly metrics: RuntimeMetrics = {
    localApplied: 0,
    cloudApplied: 0,
    cloudAttempts: 0,
    cloudFallbacks: 0,
    guardRejected: 0,
    previews: 0,
    previewAccepted: 0,
    cacheHits: 0,
    routes: {},
  };
  private readonly idem: IdempotencyStore;
  private readonly audit: AuditSink;
  private readonly engine: ReturnType<typeof createEnhancerEngine>;

  private binding: SubmitBinding | null = null;
  private watchdog: NodeJS.Timeout | null = null;
  private readonly watchdogMs: number;
  private extras: Disposable[] = [];
  private rootEffect: Disposable | null = null;
  private health = { degraded: false, reasons: [] as string[], reRegistered: 0 };
  private enabledOverride: boolean | undefined;
  private tierOverride: Tier | undefined;
  private turnCounter = 0;
  private lastSessionId: string | undefined;
  private lastResultValue: EnhanceResult | undefined;
  private hostReport: { command: boolean; preStep: boolean; reasons: string[] } | null = null;
  private readonly bindAbstractHost: boolean;
  private disposed = false;
  private policyRevision = 0;
  private readonly policyListeners = new Set<(policy: EffectiveAccessPolicy) => void>();
  private readonly sessionCleanupListeners = new Set<(sessionId: string) => Record<string, number> | void>();
  private readonly diagnosticsCleanupListeners = new Set<() => void>();
  private currentCleanupEpoch: number;

  constructor(options: PromptEnhancerRuntimeOptions) {
    this.ctx = options.ctx;
    this.config = options.config;
    this.cwd = options.cwd ?? process.cwd();
    this.profile = options.profile ?? 'web';
    this.clock = options.clock ?? systemClock;
    this.schedule = options.schedule ?? realSchedule;
    this.budgets = options.budgets;
    this.logger = options.logger ?? resolveService<Logger>(options.ctx, 'logger');
    this.stdout = options.stdout ?? ((line) => process.stdout.write(`${line}\n`));
    this.watchdogMs = options.watchdogMs ?? 1000;
    this.bindAbstractHost = options.bindAbstractHost ?? true;

    const stateDir = options.stateDir ?? join(homedir(), '.dsh', 'prompt-enhancer');
    this.stateDir = stateDir;
    this.projectId = projectIdForCwd(this.cwd);
    this.currentCleanupEpoch = readCleanupEpoch(stateDir);
    this.idem = new IdempotencyStore({
      enabled: this.config.values.persistenceEnabled,
      path: this.config.values.persistencePath ?? join(stateDir, 'idempotency.json'),
      now: () => this.clock.now(),
    });
    this.audit = new AuditSink({
      enabled: this.config.values.telemetryEnabled,
      path: this.config.values.auditPath ?? join(stateDir, 'audit.jsonl'),
      clock: () => this.clock.now(),
    });
    this.engine = createEnhancerEngine({ config: this.config, llm: options.llm, logger: this.logger });
  }

  /** 挂载：先探测，再绑定；任何失败都降级而不抛错（§2.4） */
  mount(): this {
    try {
      const caps = probeCapabilities(this.ctx, null);
      if (!caps.effect) {
        // 没有资源回收机制就不注册监听：否则热重载会累积，且无法安全卸载（§3.1）
        this.degrade('effect_missing');
      } else {
        this.rootEffect = mountEffect(this.ctx, () => () => {
          this.disposeInternal();
        });
        if (this.bindAbstractHost) {
          this.ensureBound();
          this.startWatchdog();
        }
      }
      if (this.bindAbstractHost) this.mountExtras();
      if (this.profile === 'headless') this.stdout(headlessPanelLine(this.panelState()));
    } catch {
      this.degrade('mount_failed');
    }
    return this;
  }

  /**
   * 身份巡检：如果其他插件替换了 agentLoop 并丢弃了旧监听，提交钩子再也不会被调用，
   * 靠“提交时探测”永远发现不了。这里用低频轮询恢复绑定（§8 边界 1）。
   */
  private startWatchdog(): void {
    if (this.watchdogMs <= 0) return;
    this.watchdog = setInterval(() => {
      try {
        this.ensureBound();
      } catch {
        // 巡检失败不影响宿主
      }
    }, this.watchdogMs);
    this.watchdog.unref?.();
  }

  get healthState(): { degraded: boolean; reasons: string[]; reRegistered: number; invocations: number } {
    return {
      degraded: this.health.degraded,
      reasons: [...this.health.reasons],
      reRegistered: this.health.reRegistered,
      invocations: this.binding?.invocations ?? 0,
    };
  }

  get capabilities(): CapabilitySnapshot {
    return probeCapabilities(this.ctx, this.binding);
  }

  /** C09：授权/通道配置指纹（不含密钥明文），参与策略变化检测与缓存键兜底 */
  providerFingerprint(): string {
    return [
      'host',
      this.config.values.cloudModel,
      this.config.values.cloudSlotsModel,
      this.config.values.cloudRewriteModel,
      this.config.values.channelHostModel ? '1' : '0',
      this.config.values.channelOwnKey ? '1' : '0',
      this.config.values.channelAllowedProviders.join(','),
    ].join('|');
  }

  /** C01 统一只读入口策略：所有入口都以本快照为准，不各自读开关。 */
  effectivePolicy(): EffectiveAccessPolicy {
    return computeAccessPolicy({
      disposed: this.disposed,
      configuredEnabled: this.config.values.enabled,
      runtimeEnabled: this.enabledOverride !== false,
      managedLocked: this.config.lockedByPolicy.includes('enabled'),
      pathDisabled: this.isPathDisabled(),
      cloudEnabled: this.config.values.cloudEnabled,
      channelHostModel: this.config.values.channelHostModel,
      channelOwnKey: this.config.values.channelOwnKey,
      channelAllowedProviders: this.config.values.channelAllowedProviders,
      revision: this.policyRevision,
      providerFingerprint: this.providerFingerprint(),
    });
  }

  /** 已挂钩入口可订阅策略变化（setEnabled / dispose 时立即通知）；返回取消订阅函数。 */
  onPolicyChange(listener: (policy: EffectiveAccessPolicy) => void): () => void {
    this.policyListeners.add(listener);
    return () => {
      this.policyListeners.delete(listener);
    };
  }

  /** C07：当前会话是否处于无痕状态（宿主 sessionId 或窗口 ID）。 */
  isSessionTraced(sessionId?: string): boolean {
    return this.traceRegistry.isTraced(sessionId);
  }

  /** C07/A-67：real-host 观测到宿主 sessionId 时更新并处理单窗口自动延伸。 */
  observeHostSessionId(sessionId: string, fallbackSessionId?: string) {
    return this.traceRegistry.observeHostSessionId(sessionId, fallbackSessionId);
  }

  /** C07：/session/trace 内存登记入口。 */
  setSessionTrace(input: {
    sessionId: string;
    trace: boolean;
    hostSessionId?: string;
    currentHostSessionId?: string;
  }) {
    return this.traceRegistry.setTrace(input);
  }

  /** C09/A-67：缓存失效桥：清 CloudCache（全量或按 scope）并递增代际。 */
  invalidateCaches(
    _reason: string,
    scope?: { sessionId?: string; projectId?: string },
  ): { epoch: number; cleared: number } {
    const hasScope =
      Boolean(scope) &&
      (scope?.sessionId !== undefined || scope?.projectId !== undefined) &&
      (String(scope?.sessionId ?? '').trim().length > 0 || String(scope?.projectId ?? '').trim().length > 0);
    let cleared = 0;
    if (hasScope) {
      cleared = this.cache.clearScope({
        ...(scope?.sessionId !== undefined ? { sessionId: scope.sessionId } : {}),
        ...(scope?.projectId !== undefined ? { projectId: scope.projectId } : {}),
      });
    } else {
      cleared = this.cache.stats().size;
      this.cache.clear();
    }
    return { epoch: this.cache.epoch, cleared };
  }

  /** CloudCache 当前失效代际（测试与诊断只读）。 */
  get cacheEpoch(): number {
    return this.cache.epoch;
  }

  /** C08：当前清理代际；重启/重挂同一 stateDir 时从 cleanup.json 恢复。 */
  get cleanupEpoch(): number {
    return this.currentCleanupEpoch;
  }

  setCleanupEpoch(epoch: number): void {
    this.currentCleanupEpoch = Math.max(0, Math.floor(Number(epoch) || 0));
  }

  isCleanupEpochCurrent(epoch: number | undefined): boolean {
    return epoch === undefined || epoch === this.currentCleanupEpoch;
  }

  /** C08：清理桥—会话内存层（SessionStore/previews/lastResult）。 */
  clearTextSessionForCleanup(): number {
    const snapshots = this.store.sessionCount();
    this.store.clear();
    const previews = this.previews.size;
    this.previews.clear();
    const last = this.lastResultValue ? 1 : 0;
    this.lastResultValue = undefined;
    this.contextCache = null;
    return snapshots + previews + last;
  }

  /** C08：清理桥—CloudCache 清空并 bump epoch。 */
  clearCloudCacheForCleanup(): number {
    const size = this.cache.stats().size;
    this.cache.clear();
    return size;
  }

  /** C08：清理桥—清空幂等内存并删除 idempotency.json；删除失败抛出带 code 的错误。 */
  clearIdempotencyForCleanup(): number {
    const result = this.idem.clear();
    if (result.errorCode) {
      throw Object.assign(new Error('idempotency_cleanup_failed'), { code: result.errorCode });
    }
    return result.removed;
  }

  /** C08：清理桥—清空审计 ring 并删除 audit.jsonl。 */
  clearAuditForCleanup(): number {
    const result = this.audit.clear();
    if (result.errorCode) {
      throw Object.assign(new Error('audit_cleanup_failed'), { code: result.errorCode });
    }
    return result.removed;
  }

  /** C08：清理桥—删除诊断文件并通知真实宿主重置内存计数。 */
  cleanupDiagnosticsForCleanup(): number {
    const files = [
      'stats.json',
      'client-probe.json',
      'model-health.json',
      'mount.json',
      'real-host-error.json',
      'apply-error.json',
    ];
    let removed = 0;
    for (const file of files) removed += deleteFileLayer(join(this.stateDir, file));
    for (const listener of [...this.diagnosticsCleanupListeners]) {
      try {
        listener();
      } catch {
        // 诊断重置失败不影响清理回执
      }
    }
    return removed;
  }

  registerDiagnosticsCleanup(listener: () => void): () => void {
    this.diagnosticsCleanupListeners.add(listener);
    return () => {
      this.diagnosticsCleanupListeners.delete(listener);
    };
  }

  cloudCacheStats(): { size: number; hits: number; misses: number; epoch: number; schema: number } {
    return this.cache.stats();
  }

  /** C06：真实宿主注册按会话清理钩子（去重/recentNotices），closeSession 时统一调用。 */
  registerSessionCleanup(listener: (sessionId: string) => Record<string, number> | void): () => void {
    this.sessionCleanupListeners.add(listener);
    return () => {
      this.sessionCleanupListeners.delete(listener);
    };
  }

  /** C06：关闭单个会话，释放快照/预览/幂等与宿主侧去重；只返回计数，不含正文。 */
  closeSession(sessionId: string): Record<string, number> {
    const summary: Record<string, number> = {
      snapshots: this.store.clearSession(sessionId),
      previews: this.previews.delete(sessionId) ? 1 : 0,
      idempotency: this.idem.clearSession(sessionId),
      trace: this.traceRegistry.clearSession(sessionId),
    };
    this.invalidateCaches('session_close', { sessionId, projectId: this.projectId });
    for (const listener of [...this.sessionCleanupListeners]) {
      try {
        const result = listener(sessionId);
        if (result && typeof result === 'object') {
          for (const [key, value] of Object.entries(result)) {
            if (typeof value === 'number' && Number.isFinite(value)) {
              summary[key] = (summary[key] ?? 0) + value;
            }
          }
        }
      } catch {
        // 清理钩子失败不影响其余资源释放
      }
    }
    return summary;
  }

  private notifyPolicyChange(): void {
    const snapshot = this.effectivePolicy();
    for (const listener of [...this.policyListeners]) {
      try {
        listener(snapshot);
      } catch {
        // 订阅方失败不影响主流程
      }
    }
  }

  /** 拒绝日志只留入口与原因类别，绝不写原文。 */
  logAccessDenied(entry: string, policy: EffectiveAccessPolicy = this.effectivePolicy()): void {
    this.logger?.info?.(`[prompt-enhancer] access denied entry=${entry} reason=${policy.reason}`);
  }

  get isEnabled(): boolean {
    return this.effectivePolicy().allowed;
  }

  get activeTier(): Tier {
    return this.tierOverride ?? this.config.values.defaultTier;
  }

  setEnabled(enabled: boolean): void {
    if (enabled) {
      // 硬拒绝来源（含 disposed）不可被运行时偏好重开
      if (this.disposed || !this.config.values.enabled || this.isPathDisabled()) {
        const policy = this.effectivePolicy();
        this.logAccessDenied('setEnabled', policy);
        this.notifyPolicyChange();
        return;
      }
    }
    if (this.enabledOverride !== enabled) {
      this.policyRevision += 1;
      this.invalidateCaches('policy_change');
    }
    this.enabledOverride = enabled;
    this.logger?.info?.(`[prompt-enhancer] switch -> ${enabled ? 'on' : 'off'}`);
    this.notifyPolicyChange();
  }

  setTier(tier: Tier): void {
    this.tierOverride = tier;
  }

  /** 单次提交的主入口。绝不抛错，绝不返回空文本（I2 + fail-open）。 */
  async submit(input: SubmitInput): Promise<SubmitOutcome> {
    const text = typeof input.text === 'string' ? input.text : '';
    const tier = input.tier ?? this.activeTier;

    /** D09：取消 early-return 口径：保留实际 cloudAttempts/source，不冒充成功，也不产生任何持久化痕迹。 */
    const cancelledOutcome = (base?: EnhanceResult): SubmitOutcome => {
      const sourceKind: 'none' | 'local' | 'cloud' =
        base?.source === 'cloud' ? 'cloud' : base?.source === 'local' ? 'local' : 'none';
      const provider = sourceKind === 'cloud' ? 'host-llm' : sourceKind === 'local' ? 'local-template' : '';
      const cancelledBase: EnhanceResult = {
        status: 'failed',
        appliedTier: tier,
        changes: [],
        placeholders: [],
        guard: { ...NEUTRAL_GUARD, passed: false, pasteSafe: false },
        source: base?.source ?? 'none',
        durationMs: base?.durationMs ?? 0,
        reasonCode: 'cancelled',
        cancelled: true,
        cloudAttempts: base?.cloudAttempts ?? 0,
        ...(base?.cloudFailure ? { cloudFailure: [...base.cloudFailure] } : {}),
        ...(base?.route ? { route: base.route } : {}),
      };
      const result = withOutcome(
        cancelledBase,
        pluginOutcome({
          terminal: 'cancelled',
          content: 'fail',
          contentBasis: 'guard',
          change: 'unverified',
          retentionStatus: 'not_attempted',
          retentionReason: 'cancelled',
          source: { kind: sourceKind, provider, model: '', fallback: base?.outcome?.source.fallback === true },
          reasonCode: 'cancelled',
        }),
      );
      return { text, result, applied: false };
    };
    const isResultCancelled = (value: EnhanceResult | undefined): boolean =>
      Boolean(
        input.signal?.aborted === true ||
          value?.cancelled === true ||
          value?.outcome?.generation.terminal === 'cancelled' ||
          value?.reasonCode === 'cancelled',
      );

    // 已取消的 signal 不得触碰会话/策略/幂等/模型/审计/快照；直接返回原 text。
    if (input.signal?.aborted === true) return cancelledOutcome();

    const sessionId = input.sessionId || 'unknown-session';
    const turnId = input.turnId || `auto-${++this.turnCounter}`;
    const requestCleanupEpoch = this.cleanupEpoch;
    const epochCurrent = (): boolean => this.isCleanupEpochCurrent(requestCleanupEpoch);
    // 显式配置优先；默认 preview 在宿主没有面板/命令入口时退回自动，避免提案无处确认
    const modeExplicit = this.config.sources.interactionMode !== undefined;
    const shouldApply =
      input.apply ??
      (this.config.values.interactionMode === 'auto' || (!modeExplicit && !this.canPreview()));
    const previousLastSessionId = this.lastSessionId;
    this.lastSessionId = sessionId;
    const startPolicy = this.effectivePolicy();
    // C07：无痕会话；persistence.enabled=false 同时停用 store/preview/idempotency/缓存
    const traced = this.traceRegistry.isTraced(sessionId);
    const persistenceEnabled = this.config.values.persistenceEnabled;
    const persistAllowed = persistenceEnabled && !traced;
    const providerFingerprint = [
      'host',
      this.config.values.cloudModel,
      this.config.values.cloudSlotsModel,
      this.config.values.cloudRewriteModel,
      this.config.values.channelHostModel ? '1' : '0',
      this.config.values.channelOwnKey ? '1' : '0',
      this.config.values.channelAllowedProviders.join(','),
    ].join('|');

    const deniedOutcome = (policy: EffectiveAccessPolicy): SubmitOutcome => {
      // C01：策略硬拒绝不写 store/history/idem，也不更新正文；只留结果对象供面板解释
      const base: EnhanceResult = {
        status: 'skipped',
        appliedTier: tier,
        changes: [],
        placeholders: [],
        guard: { ...NEUTRAL_GUARD },
        source: 'none',
        durationMs: 0,
        reasonCode: 'disabled',
      };
      const result = withOutcome(
        base,
        pluginOutcome({
          terminal: 'denied',
          content: 'not_applicable',
          change: 'not_applicable',
          retentionStatus: 'not_attempted',
          retentionReason: safeOutcomeCode(policy.reason, 'policy_denied'),
          reasonCode: 'disabled',
          reasonDetail: 'policy_denied',
        }),
      );
      this.lastResultValue = traced || !epochCurrent() ? undefined : result;
      this.logAccessDenied('submit', policy);
      return { text, result, applied: false };
    };

    /** C03：输入边界/敏感拒绝在 ensureBound、幂等、pipeline 之前返回，不写任何记录。 */
    const inputRejected = (issue: InputGuardIssue): SubmitOutcome => {
      this.logger?.info?.(`[prompt-enhancer] input blocked entry=submit field=${issue.field} reason=${issue.code}`);
      if (issue.code === 'sensitive_blocked') {
        const base: EnhanceResult = {
          status: 'skipped',
          appliedTier: tier,
          changes: [],
          placeholders: [],
          guard: { ...NEUTRAL_GUARD },
          source: 'none',
          durationMs: 0,
          reasonCode: 'sensitive_blocked',
        };
        const result = withOutcome(
          base,
          pluginOutcome({
            terminal: 'denied',
            content: 'not_applicable',
            change: 'not_applicable',
            retentionStatus: 'not_attempted',
            retentionReason: 'sensitive_blocked',
            reasonCode: 'sensitive_blocked',
          }),
        );
        return { text, result, applied: false };
      }
      const reasonCode: ReasonCode =
        issue.code === 'field_too_long' || issue.code === 'composed_too_long'
          ? 'too_long'
          : issue.code === 'invalid_field'
            ? 'invalid_field'
            : 'empty_input';
      const base: EnhanceResult = {
        status: 'skipped',
        appliedTier: tier,
        changes: [],
        placeholders: [],
        guard: { ...NEUTRAL_GUARD },
        source: 'none',
        durationMs: 0,
        reasonCode,
        code: issue.code,
        field: issue.field,
        ...(issue.max !== undefined ? { max: issue.max } : {}),
        ...(issue.actual !== undefined ? { actual: issue.actual } : {}),
      };
      const result = withOutcome(
        base,
        pluginOutcome({
          terminal: 'denied',
          content: 'not_applicable',
          change: 'not_applicable',
          retentionStatus: 'not_attempted',
          retentionReason: safeOutcomeCode(issue.code, reasonCode),
          reasonCode,
        }),
      );
      return { text, result, applied: false };
    };

    const skipped = (reason: ReasonCode): SubmitOutcome => {
      // 跳过也留一条快照：面板必须能回答“这一轮为什么没增强”
      const staleNow = !epochCurrent();
      const retentionReason = staleNow
        ? 'cleanup_stale'
        : traced
          ? 'trace'
          : !persistenceEnabled
            ? 'persistence_disabled'
            : reason;
      const base: EnhanceResult = {
        status: 'skipped',
        appliedTier: tier,
        changes: [],
        placeholders: [],
        guard: { ...NEUTRAL_GUARD },
        source: 'none',
        durationMs: 0,
        reasonCode: reason,
      };
      const result = withOutcome(
        base,
        pluginOutcome({
          terminal: staleNow ? 'cleanup_stale' : reason === 'empty_input' ? 'denied' : 'skipped',
          content: 'not_applicable',
          change: 'not_applicable',
          retentionStatus: staleNow || traced || !persistenceEnabled ? 'skipped' : 'not_attempted',
          retentionReason,
          reasonCode: reason,
        }),
      );
      this.lastResultValue = traced || staleNow ? undefined : result;
      const skippedResult = staleNow
        ? withOutcome({ ...result, persisted: false, persistSkipped: 'cleanup_stale' }, {
            ...result.outcome!,
            generation: { terminal: 'cleanup_stale', reasonCode: 'cleanup_stale' },
            retention: { status: 'skipped', reason: 'cleanup_stale' },
          })
        : result;
      if (persistAllowed && !staleNow) {
        this.store.record({
          sessionId,
          turnId,
          tier,
          status: 'skipped',
          originalText: text,
          enhancedText: null,
          changes: [],
          placeholders: [],
          guard: { ...NEUTRAL_GUARD },
          createdAt: this.clock.now(),
          reverted: false,
          reasonCode: reason,
        });
      }
      return { text, result: skippedResult, applied: false };
    };

    let lastPipelineResult: EnhanceResult | undefined;
    try {
      if (!startPolicy.allowed) return deniedOutcome(startPolicy);
      const inputGuard = validateSubmitInput(input, this.config);
      if (!inputGuard.ok) {
        // 空文本保持原有跳过快照；结构异常/超限/敏感在入口直接阻断
        if (inputGuard.code === 'empty_text' && inputGuard.error === 'empty_text') return skipped('empty_input');
        return inputRejected(inputGuard);
      }
      const context = input.contextApproved ? this.buildContext() : undefined;
      const contextGuard = guardContext(context);
      if (!contextGuard.ok) return inputRejected(contextGuard);
      if (input.origin === 'subagent' && !this.config.values.subagentEnhance) {
        return skipped('subagent_passthrough');
      }

      this.ensureBound();

      const key = persistAllowed ? IdempotencyStore.key(sessionId, turnId, text) : '';
      if (persistAllowed && key && this.idem.has(key)) return skipped('duplicate');

      const request: EnhanceRequest = {
        requestId: `req-${shortHash(`${sessionId}:${turnId}:${this.clock.now()}`, 12)}`,
        sessionId,
        turnId,
        rawText: text,
        tier,
        contextApproved: Boolean(input.contextApproved),
        context,
        projectId: this.projectId,
        providerFingerprint,
        trace: traced,
        persistenceAllowed: persistAllowed,
        cleanupEpoch: requestCleanupEpoch,
        policy: {
          // C04：宿主模型推理必须显式 channel.hostModel，再叠加既有敏感/路由门控
          cloudAllowed: startPolicy.channels.hostModel,
          projectDisabled: this.isPathDisabled(),
          sensitiveHit: false,
          subagent: input.origin === 'subagent',
          revision: startPolicy.revision,
          providerFingerprint,
        },
      };

      let result = await runPipeline(request, {
        config: this.config,
        engine: this.engine,
        clock: this.clock,
        schedule: this.schedule,
        budgets: {
          cloudMs: this.config.values.cloudTimeoutMs,
          // 真实模型通常在 3s 以上；总预算跟随云超时，避免云刚返回就被端到端截断
          totalMs: Math.max(3000, this.config.values.cloudTimeoutMs + 500),
          ...this.budgets,
        },
        cache: new CleanupEpochDraftCache(this.cache, () => this.cleanupEpoch, requestCleanupEpoch),
        deepAvailable: Boolean(resolveService<SystemPromptService>(this.ctx, 'systemPrompt')),
        signal: input.signal,
      });
      lastPipelineResult = result;

      // D09 / A-79：runPipeline 返回后、adjustOutcome/lastResult/afterResult/idem 之前先判断取消，
      // 命中即 early-return，保持原 text，且不写 audit/SessionStore/sessions/idempotency/cache。
      if (isResultCancelled(result)) {
        this.lastSessionId = previousLastSessionId;
        return cancelledOutcome(result);
      }

      // C01：已进入流水线的结果若策略关闭/版本变化，整份丢弃，不落正文/快照/idempotency
      const afterPolicy = this.effectivePolicy();
      if (!afterPolicy.allowed || afterPolicy.revision !== startPolicy.revision) {
        return deniedOutcome(afterPolicy);
      }

      const adjustOutcome = (current: EnhanceResult, status: EnhanceResult['status'], cleanupStale: boolean): EnhanceResult => {
        const base = current.outcome;
        const source = base?.source ?? mapSource({ source: current.source });
        const generated = (status === 'success' || status === 'preview') && typeof current.enhancedText === 'string';
        const changeVerdict: OutcomeChangeVerdict = generated && current.enhancedText
          ? mapChange(request.rawText, current.enhancedText)
          : 'not_applicable';
        const contentVerdict: OutcomeContentVerdict =
          base?.content.verdict ??
          (status === 'success' || status === 'preview' ? (current.guard.passed ? 'pass' : 'fail') : status === 'failed' ? 'fail' : 'unverified');
        const terminal: OutcomeGenerationTerminal = cleanupStale
          ? 'cleanup_stale'
          : status === 'preview' || status === 'success'
            ? 'completed'
            : status === 'failed' || status === 'degraded'
              ? 'failed'
              : base?.generation.terminal ?? 'skipped';
        const retention: RewriteOutcome['retention'] = mapOutcomeRetention({
          saved: current.persisted === true,
          resultId:
            typeof (current as { resultId?: unknown }).resultId === 'string'
              ? (current as { resultId?: string }).resultId
              : undefined,
          cleanupStale,
          traced,
          persistenceDisabled: !persistenceEnabled,
          preview: status === 'preview',
          persistError: current.persistError,
          persistSkipped: current.persistSkipped,
          fallbackReason: safeOutcomeCode(base?.retention.reason ?? current.reasonCode ?? status, 'not_stored'),
        });
        const reasonCode = cleanupStale
          ? 'cleanup_stale'
          : status === 'preview'
            ? 'preview'
            : base?.reason?.code ?? safeOutcomeCode(current.reasonCode ?? status, 'unknown');
        const baseContentCodes = safeOutcomeReasonCodes(base?.content.reasonCodes);
        const baseChangeCodes = safeOutcomeReasonCodes(base?.change.reasonCodes);
        const outcome: RewriteOutcome = {
          schemaVersion: 1,
          verified: true,
          generation: {
            terminal,
            ...(terminal !== 'completed' ? { reasonCode } : {}),
          },
          content: {
            verdict: contentVerdict,
            basis: base?.content.basis ?? 'guard',
            ...(baseContentCodes ? { reasonCodes: baseContentCodes } : {}),
          },
          change: {
            verdict: changeVerdict,
            ...(baseChangeCodes ? { reasonCodes: baseChangeCodes } : {}),
          },
          retention,
          source,
          reason: { code: safeOutcomeCode(reasonCode, 'unknown') },
        };
        return { ...current, outcome };
      };

      if (result.status === 'success' && result.enhancedText && result.enhancedText.trim().length > 0) {
        const staleAfterPipeline = !epochCurrent();
        if (shouldApply) {
          if (persistAllowed && !staleAfterPipeline) this.previews.delete(sessionId);
          if (staleAfterPipeline) {
            result = adjustOutcome({ ...result, persisted: false, persistSkipped: 'cleanup_stale' }, result.status, true);
          } else {
            result = adjustOutcome(result, result.status, false);
          }
          if (!traced && !staleAfterPipeline) this.lastResultValue = result;
          else this.lastResultValue = undefined;
          this.afterResult(request, result);
          if (persistAllowed && key && !staleAfterPipeline) this.idem.add(key);
          return { text: result.enhancedText ?? text, result, applied: true };
        }
        // 预览模式：先出提案，不改写本轮文本；确认后再由宿主提交
        if (persistAllowed && !staleAfterPipeline) this.storePreview(request, result);
        result = adjustOutcome({ ...result, status: 'preview' }, 'preview', staleAfterPipeline);
      }

      const staleFinal = !epochCurrent();
      if (staleFinal) {
        result = adjustOutcome(
          { ...result, persisted: false, persistSkipped: 'cleanup_stale' },
          result.status,
          true,
        );
      } else if (result.status !== 'preview') {
        result = adjustOutcome(result, result.status, false);
      }
      if (!traced && !staleFinal) this.lastResultValue = result;
      else this.lastResultValue = undefined;
      this.afterResult(request, result);
      return { text, result, applied: false };
    } catch (error) {
      // D09：catch 分支同样先判断取消，禁止把取消落到既有失败留痕/internal_error。
      if (Boolean(input.signal?.aborted) || isResultCancelled(lastPipelineResult) || isCancellationLikeError(error)) {
        this.lastSessionId = previousLastSessionId;
        return cancelledOutcome(lastPipelineResult);
      }
      const staleCatch = !epochCurrent();
      const retentionReason = staleCatch
        ? 'cleanup_stale'
        : traced
          ? 'trace'
          : !persistenceEnabled
            ? 'persistence_disabled'
            : 'not_stored';
      const base: EnhanceResult = {
        status: 'failed',
        appliedTier: tier,
        changes: [],
        placeholders: [],
        guard: { ...NEUTRAL_GUARD, passed: false, pasteSafe: false },
        source: 'none',
        durationMs: 0,
        reasonCode: 'internal_error',
      };
      const result = withOutcome(
        base,
        pluginOutcome({
          terminal: staleCatch ? 'cleanup_stale' : 'failed',
          content: 'fail',
          contentBasis: 'guard',
          change: 'not_applicable',
          retentionStatus: staleCatch || traced || !persistenceEnabled ? 'skipped' : 'not_attempted',
          retentionReason,
          reasonCode: staleCatch ? 'cleanup_stale' : 'internal_error',
        }),
      );
      this.lastResultValue = traced || staleCatch ? undefined : result;
      if (!traced && !staleCatch) {
        this.audit.record({ sessionId, tier, status: result.status, durationMs: 0, changeCount: 0 });
      }
      return {
        text,
        result: staleCatch ? { ...result, persisted: false, persistSkipped: 'cleanup_stale' } : result,
        applied: false,
      };
    }
  }

  /** 宿主拦截回调：只替换文本字段，其余字段原样带回（I4） */
  private async handleHostSubmit(message: SubmitMessage): Promise<SubmitMessage> {
    const sessionId = typeof message.sessionId === 'string' && message.sessionId
      ? message.sessionId
      : this.currentSessionId();
    const turnId = typeof message.turnId === 'string' && message.turnId
      ? message.turnId
      : `turn-${++this.turnCounter}`;
    const outcome = await this.submit({
      text: message.text,
      sessionId,
      turnId,
      origin: message.origin,
    });
    return { ...message, text: outcome.text };
  }

  private canPreview(): boolean {
    return Boolean(
      resolveService<PanelService>(this.ctx, 'panels') ?? resolveService<CommandsService>(this.ctx, 'commands'),
    );
  }

  private currentSessionId(): string {
    try {
      return this.ctx.get<SessionsService>('sessions')?.current?.()?.id ?? 'unknown-session';
    } catch {
      return 'unknown-session';
    }
  }

  /**
   * 每轮提交前确认拦截点仍然挂在当前 agentLoop 上（§8 边界 1）。
   * 其他插件替换了 loop 时旧注册会静默失效，必须重新绑定。
   */
  private ensureBound(): void {
    if (this.disposed) return;
    if (!this.capabilities.effect) {
      this.degrade('effect_missing');
      return;
    }
    const loop = resolveService<AgentLoopService>(this.ctx, 'agentLoop');
    if (!loop) {
      this.degrade('agent_loop_missing');
      return;
    }
    if (this.binding && !this.binding.disposed) {
      if (this.binding.matches(loop)) return;
      safeDispose(this.binding);
      this.binding = null;
      this.health.reRegistered += 1;
      this.degrade('loop_identity_changed');
    }
    if (!this.binding) {
      const binding = bindSubmitHook(loop, (message) => this.handleHostSubmit(message));
      if (binding) {
        this.binding = binding;
      } else {
        this.degrade('no_submit_hook');
      }
    }
  }

  private mountExtras(): void {
    const caps = probeCapabilities(this.ctx, this.binding);
    if (caps.systemPrompt && this.config.values.systemPromptEnabled) {
      const disposable = attachSystemPrompt(resolveService<SystemPromptService>(this.ctx, 'systemPrompt'), {
        id: 'prompt-enhancer:constraints',
        text: SYSTEM_PROMPT_SECTION,
        priority: 10,
      });
      if (disposable) this.extras.push(disposable);
      else this.degrade('system_prompt_unavailable');
    }

    // 按官方 DSL 定义：execute 只返回规范 JSON 值，模型可见文本交给 output.render
    const explainTool = registerTool(
      resolveService<ToolsService>(this.ctx, 'tools'),
      ({
        name: 'explain_prompt_change',
        description:
          'Return what the most recent prompt enhancement changed in this session. Use it when the user asks why their prompt was rewritten or what was left to fill in. Never returns the original text.',
        parameters: {},
        output: {
          schema: {
            type: 'object',
            properties: {
              status: { type: 'string' },
              tier: { type: 'string' },
              changes: { type: 'array', items: { type: 'string' } },
              placeholders: { type: 'array', items: { type: 'string' } },
            },
            required: ['status', 'tier', 'changes', 'placeholders'],
            additionalProperties: false,
          },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        execute: async () => {
          const snapshot = this.lastSnapshot();
          return {
            status: snapshot?.status ?? 'none',
            tier: snapshot?.tier ?? 'none',
            changes: snapshot?.changes.map((item) => item.hint) ?? [],
            placeholders: snapshot?.placeholders.map((item) => item.prompt) ?? [],
          };
        },
      }) as Parameters<typeof registerTool>[1], // 结构化定义；宿主 tools 服务若拒收，registerTool 会降级为 null
    );
    if (explainTool) this.extras.push(explainTool);

    if (this.config.values.slashEnabled) {
      const command = registerCommand(
        resolveService<CommandsService>(this.ctx, 'commands'),
        this.config.values.slashCommand,
        {
          description: 'Enhance a prompt locally and return the rewritten text (never auto-sends).',
          handler: (input: string) => this.handleSlash(`/${this.config.values.slashCommand} ${input}`),
        },
      );
      if (command) this.extras.push(command);
    }

    const panel = registerPanel(resolveService<PanelService>(this.ctx, 'panels'), {
      id: 'prompt-enhancer',
      title: '提示词增强',
      state: () => this.panelState(),
    });
    if (panel) this.extras.push(panel);
  }

  /** 斜杠命令是半自动降级路径：结果交给用户确认，插件不代替用户提交 */
  async handleSlash(raw: string): Promise<SlashOutcome> {
    const trimmed = raw.trim();
    if (!trimmed.startsWith('/')) return { handled: false, output: trimmed };
    const body = trimmed.slice(1).trim();
    const [command, ...rest] = body.split(/\s+/);
    if (command !== this.config.values.slashCommand) return { handled: false, output: trimmed };
    const args = rest.join(' ').trim();

    if (!args || args === 'help') return { handled: true, output: this.slashHelp() };
    if (args === 'on' || args === 'off') {
      if (args === 'on') {
        const policy = this.effectivePolicy();
        if (policy.reason === 'disposed') {
          return { handled: true, output: `无法开启：插件已释放（${policy.reason}）。` };
        }
        if (!policy.configuredEnabled) {
          const lock = policy.managedLocked ? '，且由管理员策略锁定' : '';
          return {
            handled: true,
            output: `无法开启：主开关配置已关闭${lock}（${policy.reason}）。`,
          };
        }
        if (policy.pathDisabled) {
          return { handled: true, output: `无法开启：当前目录已被 disablePaths 禁用（${policy.reason}）。` };
        }
        this.setEnabled(true);
        return { handled: true, output: '提示词增强已开启（仅当前进程）' };
      }
      this.setEnabled(false);
      return { handled: true, output: '提示词增强已关闭（仅当前进程）' };
    }
    if (args === 'status') return { handled: true, output: JSON.stringify(this.panelState(), null, 2) };
    if (args === 'accept') {
      const accepted = this.acceptPreview();
      return {
        handled: true,
        output: accepted
          ? `已采纳（${accepted.tier} 档）。把下面这段替换到输入框后自行提交：\n\n${accepted.enhancedText}`
          : '当前没有待确认的增强提案。',
      };
    }
    if (args === 'reject') {
      const rejected = this.rejectPreview();
      return { handled: true, output: rejected ? '已放弃本次增强提案，原文保持不变。' : '当前没有待确认的增强提案。' };
    }
    if (args === 'show') {
      const proposal = this.latestPreview();
      return {
        handled: true,
        output: proposal
          ? `当前提案（${proposal.tier} 档，${proposal.status}）：\n\n${proposal.enhancedText}`
          : '当前没有增强提案。',
      };
    }
    if (args === 'revert') {
      const snapshot = this.revert();
      return {
        handled: true,
        output: snapshot
          ? `已恢复本轮原文，可直接重新提交：\n\n${snapshot.originalText}`
          : '当前会话没有可回退的记录。',
      };
    }

    const flagMatch = /^--(light|standard|deep)\s+([\s\S]+)$/.exec(args);
    const tier = flagMatch ? (flagMatch[1] as Tier) : undefined;
    const text = flagMatch ? (flagMatch[2] ?? '') : args;

    const outcome = await this.submit({
      text,
      sessionId: this.currentSessionId(),
      turnId: `slash-${++this.turnCounter}`,
      tier,
      apply: false,
    });

    if (outcome.result.status === 'preview' && outcome.result.enhancedText) {
      const notes = outcome.result.placeholders.length > 0
        ? `\n\n待补充：${outcome.result.placeholders.map((item) => item.prompt).join('、')}`
        : '';
      return {
        handled: true,
        output: `已生成增强提案（${outcome.result.appliedTier} 档，${outcome.result.durationMs}ms）：\n\n${outcome.result.enhancedText}${notes}\n\n确认后用 /${this.config.values.slashCommand} accept 采用，或 /${this.config.values.slashCommand} reject 放弃。`,
      };
    }
    if (outcome.result.reasonCode === 'disabled') {
      return { handled: true, output: `本次未增强（disabled: ${this.effectivePolicy().reason}），请直接使用原文。` };
    }
    return { handled: true, output: `本次未增强（${outcome.result.reasonCode ?? outcome.result.status}），请直接使用原文。` };
  }

  private afterResult(request: EnhanceRequest, result: EnhanceResult): void {
    this.recordMetrics(result);
    const traced = request.trace === true || this.traceRegistry.isTraced(request.sessionId);
    const cleanupStale = !this.isCleanupEpochCurrent(request.cleanupEpoch);
    // C07：persistence=false 下 audit 仍由 telemetry.enabled 控制；无痕会话一律不写 audit。
    const auditable =
      !traced &&
      !cleanupStale &&
      (result.status === 'success' || result.status === 'preview' || result.status === 'degraded' || result.status === 'failed');
    const record = auditable
      ? this.audit.record({
          sessionId: request.sessionId,
          tier: result.appliedTier,
          status: result.status,
          durationMs: result.durationMs,
          changeCount: result.changes.length,
        })
      : null;

    const persistAllowed = this.config.values.persistenceEnabled && !traced && !cleanupStale;
    if (!persistAllowed) {
      if (this.profile === 'headless') {
        this.stdout(
          JSON.stringify({
            event: 'prompt_enhance',
            session: record?.sessionHash ?? null,
            tier: result.appliedTier,
            status: result.status,
            ms: result.durationMs,
            changes: result.changes.length,
            reason: result.reasonCode ?? null,
          }),
        );
      }
      return;
    }

    if ((result.status === 'success' || result.status === 'preview') && result.enhancedText) {
      this.store.record({
        sessionId: request.sessionId,
        turnId: request.turnId,
        tier: result.appliedTier,
        status: result.status,
        originalText: request.rawText,
        enhancedText: result.enhancedText,
        changes: result.changes,
        placeholders: result.placeholders,
        guard: result.guard,
        createdAt: this.clock.now(),
        reverted: false,
        reasonCode: result.reasonCode,
      });
    } else {
      // 失败也留痕：面板要能回答“这次为什么没增强”
      this.store.record({
        sessionId: request.sessionId,
        turnId: request.turnId,
        tier: result.appliedTier,
        status: result.status,
        originalText: request.rawText,
        enhancedText: null,
        changes: result.changes,
        placeholders: result.placeholders,
        guard: result.guard,
        createdAt: this.clock.now(),
        reverted: false,
        reasonCode: result.reasonCode,
      });
    }

    try {
      this.ctx.get<SessionsService>('sessions')?.setRef?.(request.sessionId, `prompt-enhancer:${request.turnId}`, {
        original: request.rawText,
        enhanced: result.enhancedText ?? null,
        readonly: true,
      });
    } catch {
      // 宿主不支持引用挂载：内存快照已覆盖（软依赖降级）
    }

    if (this.profile === 'headless') {
      this.stdout(
        JSON.stringify({
          event: 'prompt_enhance',
          session: record?.sessionHash ?? null,
          tier: result.appliedTier,
          status: result.status,
          ms: result.durationMs,
          changes: result.changes.length,
          reason: result.reasonCode ?? null,
        }),
      );
    }
  }

  revert(sessionId?: string): SessionSnapshot | undefined {
    const id = sessionId ?? this.lastSessionId;
    if (!id) return undefined;
    return this.store.markReverted(id);
  }

  lastSnapshot(): SessionSnapshot | undefined {
    return this.lastSessionId ? this.store.latest(this.lastSessionId) : undefined;
  }

  /** 最近一次增强结果（含耗时与原因码），面板之外的诊断入口 */
  get lastResult(): EnhanceResult | undefined {
    return this.lastResultValue;
  }

  panelState(): PanelState {
    const panel = buildPanelState({
      config: this.config,
      capabilities: this.capabilities,
      enabled: this.isEnabled,
      tier: this.activeTier,
      health: this.healthState,
      session: this.lastSnapshot(),
      preview: this.latestPreview(),
      metrics: { ...this.metrics, cacheHits: this.cache.stats().hits },
    });
    panel.policy = copyAccessPolicy(this.effectivePolicy());
    // 真实宿主以实际注册结果为准：抽象契约探不到 dsh 的 commands / pre-step
    if (this.hostReport) {
      panel.capabilities.commands = this.hostReport.command;
      if (this.hostReport.preStep) {
        panel.capabilities.submitHook = 'armed';
        panel.capabilities.submitHook = 'alive';
      }
    }
    return panel;
  }

  /** 混合策略的可观测指标：只看计数，不记录正文 */
  private recordMetrics(result: EnhanceResult): void {
    this.metrics.cloudAttempts += result.cloudAttempts ?? 0;
    if (result.route) {
      this.metrics.routes[result.route.mode] = (this.metrics.routes[result.route.mode] ?? 0) + 1;
    }
    if (result.status === 'preview') this.metrics.previews += 1;
    if (result.status === 'degraded' && result.reasonCode === 'guard_rejected') {
      this.metrics.guardRejected += 1;
    }
    if (result.status === 'success' || result.status === 'preview') {
      if (result.source === 'cloud') {
        this.metrics.cloudApplied += 1;
      } else {
        this.metrics.localApplied += 1;
        if ((result.cloudAttempts ?? 0) > 0) this.metrics.cloudFallbacks += 1;
      }
    }
  }

  /** 生成预览提案：不改写提交文本，只登记待确认结果 */
  private storePreview(request: EnhanceRequest, result: EnhanceResult): PreviewProposal {
    const proposal: PreviewProposal = {
      sessionId: request.sessionId,
      turnId: request.turnId,
      tier: result.appliedTier,
      originalText: request.rawText,
      enhancedText: result.enhancedText ?? '',
      changes: result.changes.map((item) => ({ ...item })),
      placeholders: result.placeholders.map((item) => ({ ...item })),
      guard: {
        ...result.guard,
        missingSlots: [...result.guard.missingSlots],
        newFacts: [...result.guard.newFacts],
        failures: [...result.guard.failures],
      },
      diff: diffLines(request.rawText, result.enhancedText ?? ''),
      addedChars: Math.max(0, (result.enhancedText ?? '').length - request.rawText.length),
      review: result.review ? [...result.review] : [],
      createdAt: this.clock.now(),
      status: 'pending',
    };
    this.previews.set(request.sessionId, proposal);
    while (this.previews.size > 16) {
      const oldest = this.previews.keys().next().value as string | undefined;
      if (!oldest) break;
      this.previews.delete(oldest);
    }
    return proposal;
  }

  latestPreview(sessionId?: string): PreviewProposal | undefined {
    const id = sessionId ?? this.lastSessionId;
    return id ? this.previews.get(id) : undefined;
  }

  /** 采纳提案：返回增强文本，由宿主/用户自行提交，插件不代替发送 */
  acceptPreview(sessionId?: string): PreviewProposal | undefined {
    const proposal = this.latestPreview(sessionId);
    if (!proposal || proposal.status !== 'pending') return undefined;
    proposal.status = 'accepted';
    this.metrics.previewAccepted += 1;
    if (this.config.values.persistenceEnabled && !this.traceRegistry.isTraced(proposal.sessionId)) {
      this.idem.add(IdempotencyStore.key(proposal.sessionId, proposal.turnId, proposal.originalText));
    }
    return proposal;
  }

  rejectPreview(sessionId?: string): PreviewProposal | undefined {
    const proposal = this.latestPreview(sessionId);
    if (!proposal || proposal.status !== 'pending') return undefined;
    proposal.status = 'rejected';
    return proposal;
  }

  /** 挂载宿主侧资源（命令、事件监听），随插件卸载一起释放 */
  attach(dispose: () => void): void {
    if (this.disposed) {
      try {
        dispose();
      } catch {
        // 已卸载，忽略
      }
      return;
    }
    this.extras.push({ dispose });
  }

  /** 生效配置的只读视图，供宿主适配层读取 */
  get resolvedConfig(): ResolvedConfig {
    return this.config;
  }

  /** 记录真实宿主的挂载结果，面板据此显示命令/拦截是否真的就位 */
  noteHostReport(report: { command: boolean; preStep: boolean; reasons: string[] }): void {
    this.hostReport = report;
    if (report.reasons.length > 0) this.degrade(report.reasons.join(' | '));
  }

  dispose(): void {
    if (this.disposed) return;
    if (this.watchdog) {
      clearInterval(this.watchdog);
      this.watchdog = null;
    }
    this.disposeInternal();
    safeDispose(this.rootEffect);
    this.rootEffect = null;
  }

  private disposeInternal(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.policyRevision += 1;
    this.notifyPolicyChange();
    if (this.watchdog) {
      clearInterval(this.watchdog);
      this.watchdog = null;
    }
    safeDispose(this.binding);
    this.binding = null;
    for (const extra of this.extras) safeDispose(extra);
    this.extras = [];
    this.store.clear();
    this.previews.clear();
    this.traceRegistry.clearAll();
    this.invalidateCaches('dispose');
  }

  private isPathDisabled(): boolean {
    const path = normalizePath(this.cwd);
    return this.config.values.disablePaths.some(
      (pattern) => matchGlob(path, pattern) || matchGlob(`${path}/`, pattern),
    );
  }

  /**
   * 只读工程元信息，不读源码内容；且需要用户显式确认后才进入提示词（§8.2 权限清单）。
   * 结果按 60s 缓存：提交路径上不该每次都碰文件系统。
   */
  private buildContext(): ContextDigest | undefined {
    if (!this.config.values.contextEnabled || !this.config.values.includeWorkdirTags) return undefined;
    const now = this.clock.now();
    if (this.contextCache && now - this.contextCache.at < CONTEXT_TTL_MS) return this.contextCache.value;
    let value: ContextDigest | undefined;
    try {
      value = detectProjectContext({
        cwd: this.cwd,
        detectDependencies: this.config.values.detectDependencies,
      });
    } catch {
      value = undefined;
    }
    this.contextCache = { at: now, value };
    return value;
  }

  private degrade(reason: string): void {
    this.health.degraded = true;
    if (!this.health.reasons.includes(reason)) this.health.reasons.push(reason);
  }

  private slashHelp(): string {
    return [
      `/${this.config.values.slashCommand} <文本>        生成增强提案（预览，不自动发送）`,
      `/${this.config.values.slashCommand} --deep <文本> 指定档位（light / standard / deep）`,
      `/${this.config.values.slashCommand} accept        采纳当前提案并输出文本`,
      `/${this.config.values.slashCommand} reject        放弃当前提案`,
      `/${this.config.values.slashCommand} show          查看当前提案`,
      `/${this.config.values.slashCommand} on|off        当前进程内开关`,
      `/${this.config.values.slashCommand} status        查看能力探测与最近一次结果`,
      `/${this.config.values.slashCommand} revert        取回上一轮原文`,
    ].join('\n');
  }
}

/** 工程上下文缓存时长：依赖不会在两分钟内变，避免每次提交都读文件系统 */
const CONTEXT_TTL_MS = 60_000;

export interface PromptEnhancerConfig extends RawConfig {
  cwd?: string;
  profile?: 'web' | 'headless';
}

export interface CreatePromptEnhancerOptions {
  ctx: HostContext;
  cwd?: string;
  homeDir?: string;
  profile?: 'web' | 'headless';
  profileConfig?: RawConfig;
  layers?: ConfigLayers;
  env?: NodeJS.ProcessEnv;
  stateDir?: string;
  watchdogMs?: number;
  bindAbstractHost?: boolean;
  clock?: Clock;
  schedule?: Schedule;
  budgets?: Partial<Budgets>;
  llm?: LlmService;
  stdout?: (line: string) => void;
  logger?: Logger;
}

export function createPromptEnhancer(options: CreatePromptEnhancerOptions): PromptEnhancerRuntime {
  const cwd = options.cwd ?? process.cwd();
  const layers: ConfigLayers = options.layers ?? loadConfigLayers({
    cwd,
    homeDir: options.homeDir,
    profile: options.profileConfig,
    env: options.env,
    readFile: options.env ? () => null : undefined,
  });
  const config = resolveConfig(layers);
  const runtime = new PromptEnhancerRuntime({
    ctx: normalizeHostContext(options.ctx),
    config,
    cwd,
    profile: options.profile,
    clock: options.clock,
    schedule: options.schedule,
    budgets: options.budgets,
    llm: options.llm,
    stateDir: options.stateDir ?? (options.homeDir ? join(options.homeDir, '.dsh', 'prompt-enhancer') : undefined),
    watchdogMs: options.watchdogMs,
    bindAbstractHost: options.bindAbstractHost,
    stdout: options.stdout,
    logger: options.logger,
  });
  return runtime.mount();
}

/** Cordis 插件入口：声明式注入，任何服务缺失都不抛错 */
export const name = 'prompt-enhancer';
// 不声明硬依赖：写错服务名会让整个 profile 启动失败（已实测）。
// commands 晚于本层就绪，因此命令注册走“先试后轮询”，pre-step 则立即挂载，
// 保证即使 commands 永远不出现，自动增强仍然可用。
export const inject: string[] = [];

/**
 * 配置以纯对象导出，不做 Schemastery 声明。
 * 原因：宿主 0.2.2-rc.1 与 npm 上 @deepseek-ai/dsh-tools@0.0.1-rc.1 不同代，
 * 硬引用会导致 tools 行被宿主禁用、整个 profile 启动失败。
 * 校验由 config.ts 自己完成（未知键丢弃、枚举回落），行为与 schema 一致。
 */
export const Config = {};

export function apply(ctx: HostContext, config: PromptEnhancerConfig = {}): PromptEnhancerRuntime {
  const host = normalizeHostContext(ctx);
  try {
    const { cwd, profile, ...profileConfig } = config;
    // 默认不改写：pre-step 的替换会成为“本轮有效消息”并被宿主落盘，
    // 用户会看到自己的那句话被换成一段长提示词（实测如此）。
    // 因此 auto 只能由用户显式开启，且需知道它会改写对话记录。
    const runtime = createPromptEnhancer({
      ctx: host,
      cwd: cwd ?? process.cwd(),
      profile: profile ?? 'web',
      profileConfig,
      bindAbstractHost: false,
      logger: resolveService<Logger>(host, 'logger'),
    });
    // 真实宿主的服务（ctx.commands / ctx.on）不在抽象契约里，单独挂载
    const mountStarted = Date.now();
    try {
      const report = mountRealHost({
        ctx: ctx as unknown as RealHostContextLike,
        runtime,
        config: runtime.resolvedConfig,
        stateDir: runtime.stateDir,
        probeDir: runtime.stateDir,
      });
      runtime.noteHostReport(report);
    } catch (error) {
      // C07：真实宿主挂载失败不影响抽象契约路径；诊断只留分类与耗时，不含 message/stack/路径。
      try {
        mkdirSync(runtime.stateDir, { recursive: true });
        writeFileSync(
          join(runtime.stateDir, 'real-host-error.json'),
          JSON.stringify(
            {
              at: new Date().toISOString(),
              category: `real_host_mount_failed:${diagnosticErrorCategory(error)}`,
              durationMs: Math.max(0, Date.now() - mountStarted),
            },
            null,
            2,
          ),
          'utf8',
        );
      } catch {
        // 忽略
      }
    }
    return runtime;
  } catch (error) {
    if (process.env.DSH_PROMPT_ENHANCER_DEBUG === '1') {
      try {
        const dir =
          process.env.DSH_PROMPT_ENHANCER_STATE_DIR && process.env.DSH_PROMPT_ENHANCER_STATE_DIR.trim().length > 0
            ? process.env.DSH_PROMPT_ENHANCER_STATE_DIR.trim()
            : join(homedir(), '.dsh', 'prompt-enhancer');
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, 'apply-error.json'),
          JSON.stringify(
            {
              at: new Date().toISOString(),
              category: `apply_failed:${diagnosticErrorCategory(error)}`,
              durationMs: 0,
            },
            null,
            2,
          ),
          'utf8',
        );
      } catch {
        // 诊断落盘失败忽略
      }
    }
    // 安装失败也不能拖垮宿主启动；返回空实现由面板展示不兼容
    return new PromptEnhancerRuntime({
      ctx: host,
      config: resolveConfig({}),
      cwd: process.cwd(),
      profile: 'web',
      logger: resolveService<Logger>(host, 'logger'),
    });
  }
}

export const plugin = { name, inject, Config, apply };
export default plugin;
