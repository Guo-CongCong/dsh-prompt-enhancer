/**
 * Data contracts for the dsh prompt-enhancer plugin.
 *
 * Field set is a direct implementation of §5 of the design document:
 *  - EnhanceRequest  (增强请求对象)
 *  - EnhanceResult   (增强结果对象)
 *  - ResolvedConfig  (策略对象)
 *  - AuditRecord     (审计记录对象)
 *
 * Naming is English in code, with the document term kept in the doc comment so
 * that reviewers can map code to spec without a translation table.
 */

import type { EffectiveAccessPolicy } from './core/access-policy.js';
import type { AdReview, AdReviewTemplate } from './core/ad-review.js';
import type { ListingFactCheck, ListingFactCheckTemplate } from './core/listing-fact-check.js';
import type { BuyerReplyBoundary, BuyerReplyBoundaryTemplate } from './core/buyer-reply-boundary.js';
import type { RewriteOutcome } from './core/outcome.js';

/** 档位：轻改 / 标准 / 深度 */
export type Tier = 'light' | 'standard' | 'deep';

/** 结果状态：成功 / 跳过 / 降级 / 失败 */
export type ResultStatus = 'success' | 'preview' | 'skipped' | 'degraded' | 'failed';

/** 渲染风格：natural 面向开发者自然语言；sections 为显式标签模板 */
export type RenderStyle = 'natural' | 'sections';

/** 云增强方式：rewrite 直接改写全文；slots 只填语义槽位；auto 按意图路由 */
export type CloudMode = 'rewrite' | 'slots' | 'auto';
/** 深度改写的通道优先级：自带 key 直连优先，或宿主模型优先 */
export type ChannelOrder = 'own-key-first' | 'host-first';

/** 单次提交实际走的路由：rewrite / slots 走云，local 不调模型 */
export type RouteMode = 'rewrite' | 'slots' | 'local';

/** 路由决策，用于面板与评测复现；不含正文 */
export interface RouteDecision {
  intent: IntentKind;
  mode: RouteMode;
  /** intent_table / explicit_config / style_sections / tier_light / fallback_slots */
  reason: string;
}

/**
 * 提交路径的交互模式：
 * - preview：不改写，只登记提案（默认，最安全）
 * - auto：替换本轮用户消息（会被宿主落盘，等于改写对话记录）
 * - inject：保留原话，额外注入一条 notice 形式的约束上下文（实验）
 */
export type InteractionMode = 'auto' | 'preview' | 'inject';

/** 引擎来源 */
export type EngineSource = 'local' | 'cloud' | 'none';

/** 原因码，见设计文档 §6.2 错误码约定 */
export type ReasonCode =
  | 'disabled'
  | 'empty_input'
  | 'too_long'
  | 'guard_rejected'
  | 'timeout'
  | 'engine_unavailable'
  | 'policy_denied'
  | 'duplicate'
  | 'chat_passthrough'
  | 'subagent_passthrough'
  | 'no_submit_hook'
  | 'unsupported_host'
  | 'internal_error'
  | 'reverted'
  | 'sensitive_blocked'
  | 'invalid_field'
  | 'field_too_long'
  | 'composed_too_long'
  | 'cancelled';

/** 意图类型 */
export type IntentKind =
  | 'chat'
  | 'code_debug'
  | 'code_change'
  | 'writing'
  | 'analysis'
  | 'translation'
  | 'research'
  | 'general_qa';

export type Language = 'zh' | 'en' | 'mixed';

/** 改动条目，用于面板对照 */
export interface ChangeItem {
  kind:
    | 'task_frame'
    | 'role'
    | 'context_slot'
    | 'constraint'
    | 'format'
    | 'placeholder'
    | 'structure'
    | 'assumption';
  hint: string;
  before: string;
  after: string;
}

/** 占位符：提示用户补充，不代替用户编造 */
export interface Placeholder {
  slot: string;
  prompt: string;
  reason?: string;
}

/** 守卫报告，结果对象必填字段 */
export interface GuardReport {
  /** 原文锚点覆盖率 0..1 */
  intentCoverage: number;
  missingSlots: string[];
  /** 增强文本中新出现、原文与模板都没有的事实型 token */
  newFacts: string[];
  lengthRatio: number;
  pasteSafe: boolean;
  passed: boolean;
  failures: GuardFailure[];
  /**
   * 软信号：模型引入的、原文没有的“场景词”（线上、灰度、消息队列……）。
   * 不参与判定——它是提示而非拦截，因为这类词既可能是合理补全，也可能是编造前提。
   */
  softFindings: string[];
}

export type GuardFailure =
  | 'intent_slot_lost'
  | 'fact_added'
  | 'length_exceeded'
  | 'paste_unsafe';

/** 上下文摘要：只放结构化标签，禁止文件内容与历史原文（§5.1） */
export interface ContextDigest {
  workdirKind?: 'repo' | 'dir' | 'none';
  stackTags?: string[];
  toolNames?: string[];
  recentIntentTags?: string[];
}

/** 策略标记 */
export interface PolicyFlags {
  cloudAllowed: boolean;
  projectDisabled: boolean;
  sensitiveHit: boolean;
  subagent: boolean;
  /** C09：访问策略 revision 与当前 provider/授权指纹，用于缓存失效兜底 */
  revision?: number;
  providerFingerprint?: string;
}

/** 增强请求对象 */
export interface EnhanceRequest {
  requestId: string;
  sessionId: string;
  turnId: string;
  rawText: string;
  language?: Language;
  context?: ContextDigest;
  tier: Tier;
  /** 用户是否确认把上下文标签用于本次增强 */
  contextApproved?: boolean;
  policy: PolicyFlags;
  /** C09：项目作用域（规范化 cwd 的 sha256 前 16 位） */
  projectId?: string;
  /** C09：当前 provider 激活态/回退链/授权指纹（已脱敏摘要） */
  providerFingerprint?: string;
  /** C07：无痕会话不读不写缓存，也不做幂等去重 */
  trace?: boolean;
  /** C07：persistence.enabled；false 时不读写 CloudCache 与幂等表 */
  persistenceAllowed?: boolean;
  /** C08：请求开始时捕获的 cleanupEpoch；写入前失配则跳过 */
  cleanupEpoch?: number;
  /** E5a/E5b/E5c：试点模板（三选一互斥），仅主动传入对应字符串时启用 */
  template?: AdReviewTemplate | ListingFactCheckTemplate | BuyerReplyBoundaryTemplate;
}

/** D02：内容失败/裁剪报告（只放类型码、计数、章节标题与安全短码，不含正文） */
export type ContentIssueCode =
  | 'length_overflow'
  | 'trim_complete_failed'
  | 'required_sections_missing'
  | 'recommended_sections_missing';
export type ContentIssueSeverity = 'error' | 'warning';

export interface ContentIssueDetails {
  kind?: string;
  cap?: number;
  actual?: number;
  missing?: string[];
  coverage?: number;
}

export interface ContentIssue {
  code: ContentIssueCode;
  severity: ContentIssueSeverity;
  details?: ContentIssueDetails;
}

/** 裁剪/去重后逐项复验保留项的轻量报告（仅安全标签，不放正文） */
export interface RetainedProof {
  kept: string[];
  lost: string[];
}

/** D03：再次修改的逐条落实证明 */
export type RefineDeltaKind = 'format' | 'content' | 'unverifiable';
export type RefineDeltaStatus = 'applied' | 'not_applied' | 'unverifiable';

export interface RefineDeltaItem {
  id: string;
  kind: RefineDeltaKind;
  snippet: string;
  status: RefineDeltaStatus;
  reasonCode?: string;
}

export interface RefineDelta {
  schemaVersion: 1;
  sourceHash: string;
  baseDraftHash: string;
  incrementHash: string;
  finalHash: string;
  stale?: boolean;
  items: RefineDeltaItem[];
  supplement?: string;
}

/** 增强结果对象 */
export interface EnhanceResult {
  status: ResultStatus;
  enhancedText?: string;
  appliedTier: Tier;
  changes: ChangeItem[];
  placeholders: Placeholder[];
  guard: GuardReport;
  source: EngineSource;
  durationMs: number;
  reasonCode?: ReasonCode;
  /** D09：本次请求被取消（不得冒充成功/预览，也不得落盘） */
  cancelled?: boolean;
  /** 本轮尝试云增强的次数；0 表示未走云 */
  cloudAttempts?: number;
  /** 云候选未通过的原因（仅内部诊断，不进审计） */
  cloudFailure?: string[];
  /** 本轮实际走的路由，用于验证“按意图分流”是否真的生效 */
  route?: RouteDecision;
  /** 需要用户确认的项（默认假设、缺失信息、新增场景词）；auto 模式也会置位 */
  review?: string[];
  needsReview?: boolean;
  /** C03：输入边界拒绝时附加的字段/上限/实际长度；不含原文 */
  code?: string;
  field?: string;
  max?: number;
  actual?: number;
  /** C07：结果落盘状态与失败类别（不截断、不伪装成功） */
  persisted?: boolean;
  persistError?: string;
  /** E5a（E06）：仅 template:'ad_review' 成功响应附带的广告复盘元数据 */
  template?: AdReviewTemplate | ListingFactCheckTemplate | BuyerReplyBoundaryTemplate;
  adReview?: AdReview;
  /** E5b（E07）：仅 template:'listing_fact_check' 成功响应附带的 Listing 事实核对元数据 */
  listingFactCheck?: ListingFactCheck;
  /** E5c（E08）：仅 template:'buyer_reply_boundary' 成功响应附带的买家回复边界元数据 */
  buyerReplyBoundary?: BuyerReplyBoundary;
  /** C08：清理代际变化导致本次写入被跳过 */
  persistSkipped?: string;
  /**
   * D01：拆分后的生成/内容/变化/留存/来源/原因（新增可选字段，不改变旧字段语义）。
   * A-75：content 使用 manual_review，retention 含 not_attempted，reason 可选并支持 reasonCodes。
   */
  outcome?: RewriteOutcome;
  /** D02：细分内容失败/裁剪问题（固定顺序；旧字段语义保持不变） */
  contentIssues?: ContentIssue[];
  /** D02：裁剪后保留项复验（安全标签） */
  retained?: RetainedProof;
  /** D03：再次修改逐条落实证明（只进 results/响应，不写审计诊断） */
  delta?: RefineDelta;
  /** D05：请求与草稿版本绑定（只存 id/hash，不存正文） */
  sessionId?: string;
  requestId?: string;
  draftVersionId?: string;
  baseDraftHash?: string;
}

/** 混合策略的运行指标，面板可读、审计不落 */
export interface RuntimeMetrics {
  localApplied: number;
  cloudApplied: number;
  cloudAttempts: number;
  cloudFallbacks: number;
  guardRejected: number;
  previews: number;
  previewAccepted: number;
  cacheHits: number;
  /** 各路由的命中次数：local / rewrite / slots */
  routes: Record<string, number>;
}

/** 审计记录对象：六个字段，无正文、无明文可逆哈希（§5.4） */
export interface AuditRecord {
  ts: string;
  sessionHash: string;
  tier: Tier;
  status: ResultStatus;
  durationMs: number;
  changeCount: number;
}

/** inject 模式的覆盖口径 */
export type InjectCoverage = 'standard' | 'all';

/** C10：配置 schema 版本；缺省/0/1 视为旧版并在内存规范化迁移 */
export const CONFIG_SCHEMA_VERSION = 2;

/** C10：配置诊断引用（仅键名与层名，不含值/路径/正文） */
export interface ConfigDiagnosticRef {
  layer: ConfigLayerName;
  key: string;
}

export interface ConfigDiagnostics {
  schemaVersion: number;
  observedVersions: Partial<Record<ConfigLayerName, number | null>>;
  migratedLayers: ConfigLayerName[];
  lockedByPolicy: string[];
  /** managed 覆盖了低层不同值时记录被覆盖的低层与键；同值不记 */
  conflicts: ConfigDiagnosticRef[];
  ignoredLegacyKeys: ConfigDiagnosticRef[];
  unknownKeys: ConfigDiagnosticRef[];
  unsupportedLayers: ConfigLayerName[];
  unsupportedPolicy: boolean;
  parseErrors: Array<{ layer: ConfigLayerName; code: 'parse_error' }>;
}

/** 配置文件形状（任意层） */
export interface RawConfig {
  /** C10：各层根版本；不进入 EffectiveConfig */
  configVersion?: number;
  enabled?: boolean;
  defaultTier?: Tier;
  style?: RenderStyle;
  interaction?: {
    mode?: InteractionMode;
  };
  inject?: {
    /**
     * standard = 只注入 standard/deep 档（默认，与 0.2.x 行为一致）；
     * all = 轻改档也补一句最小约束，覆盖口径连续，代价是每轮多一条短消息。
     */
    coverage?: InjectCoverage;
  };
  cloud?: {
    enabled?: boolean;
    model?: string;
    timeoutMs?: number;
    /** rewrite = 模型写全文；slots = 模型只填槽位；auto = 按意图路由（默认） */
    mode?: CloudMode;
    /** 意图 -> 路由，覆盖默认表；如需调整优先级在这里改，不必改代码 */
    routing?: Partial<Record<IntentKind, RouteMode>>;
    /** slots 专用模型，未配置回落 cloud.model */
    slotsModel?: string;
    /** rewrite 专用模型，未配置回落 cloud.model */
    rewriteModel?: string;
    /** 云端守卫失败后的重试次数，默认 1 */
    retry?: number;
    /** 相同提示词命中缓存，默认 true */
    cache?: boolean;
  };
  channel?: {
    /** own-key-first（默认，直连优先）| host-first（0.28 旧顺序） */
    order?: ChannelOrder;
    /**
     * 配置失败后的兜底：template（默认，回本地模板）| error（不回模板，直接显式失败）。
     * 只在已有 active 配置时生效；首次使用没有配置仍然走模板。
     */
    fallback?: 'template' | 'error';
    /** C04：是否允许宿主模型推理（默认 false）；旧配置缺少本键不得自动扩权 */
    hostModel?: boolean;
    /** C04：是否允许自配服务（providers.json profile 与直连 key，默认 false） */
    ownKey?: boolean;
    /** C04：ownKey=true 且为空允许全部；非空仅列出 profile id 与保留字 direct */
    allowedProviders?: string[];
  };
  context?: {
    enabled?: boolean;
    includeWorkdirTags?: boolean;
    /** 是否读 package.json 的依赖名（只读 key，不读版本与脚本） */
    detectDependencies?: boolean;
  };
  subagent?: {
    enhance?: boolean;
  };
  telemetry?: {
    enabled?: boolean;
  };
  persistence?: {
    enabled?: boolean;
    path?: string;
  };
  audit?: {
    path?: string;
  };
  limits?: {
    maxInputChars?: number;
    maxOutputChars?: number;
  };
  slash?: {
    enabled?: boolean;
    command?: string;
  };
  systemPrompt?: {
    enabled?: boolean;
  };
  disablePaths?: string[];
}

export type ConfigLayerName = 'defaults' | 'profile' | 'user' | 'project' | 'managed';

/** 展平后的生效配置 + 每项来源 */
export interface ResolvedConfig {
  values: EffectiveConfig;
  sources: Record<string, ConfigLayerName>;
  /** 被管理员策略锁定的键，面板需显示“由管理员策略关闭” */
  lockedByPolicy: string[];
  /** C10：只读脱敏配置诊断；不进入 EffectiveConfig */
  diagnostics: ConfigDiagnostics;
}

export interface EffectiveConfig {
  enabled: boolean;
  defaultTier: Tier;
  style: RenderStyle;
  interactionMode: InteractionMode;
  injectCoverage: InjectCoverage;
  cloudEnabled: boolean;
  cloudModel: string;
  cloudTimeoutMs: number;
  cloudMode: CloudMode;
  cloudRouting: Record<IntentKind, RouteMode>;
  cloudSlotsModel: string;
  cloudRewriteModel: string;
  /** 默认 own-key-first；设 host-first 可回到 0.28 的宿主优先顺序 */
  channelOrder: ChannelOrder;
  /** 默认 template：失败仍给本地模板；error：已有配置但全失败时返回空结果 + failure */
  fallbackPolicy: 'template' | 'error';
  /** C04 显式通道许可：默认全部 false/[]，旧配置不自动扩权 */
  channelHostModel: boolean;
  channelOwnKey: boolean;
  channelAllowedProviders: string[];
  /** 运行时限流退避；false 即 0.33 行为（失败立刻降级） */
  retryEnabled: boolean;
  cloudRetry: number;
  cloudCache: boolean;
  contextEnabled: boolean;
  includeWorkdirTags: boolean;
  detectDependencies: boolean;
  subagentEnhance: boolean;
  telemetryEnabled: boolean;
  persistenceEnabled: boolean;
  persistencePath: string | null;
  auditPath: string | null;
  maxInputChars: number;
  maxOutputChars: number;
  slashEnabled: boolean;
  slashCommand: string;
  systemPromptEnabled: boolean;
  disablePaths: string[];
}

/** 时间预算（§4.1），毫秒 */
export interface Budgets {
  interceptMs: number;
  localMs: number;
  cloudMs: number;
  guardMs: number;
  totalMs: number;
}

export const DEFAULT_BUDGETS: Budgets = {
  interceptMs: 30,
  localMs: 300,
  cloudMs: 2500,
  guardMs: 50,
  totalMs: 3000,
};

/** 单次提交输入 */
export interface SubmitInput {
  text: string;
  sessionId: string;
  turnId: string;
  origin?: 'user' | 'subagent' | 'system';
  /** false = 只生成提案，不替换本轮文本；缺省由 interaction.mode 决定 */
  apply?: boolean;
  /** 用户是否已确认把结构化上下文标签用于增强（P3 的确认机制） */
  contextApproved?: boolean;
  tier?: Tier;
  /** D09：可选外部取消信号；缺省行为与旧调用完全一致 */
  signal?: AbortSignal;
}

export interface SubmitOutcome {
  /** 真正交给宿主循环的文本；失败/跳过/预览时等于原文 */
  text: string;
  result: EnhanceResult;
  /** 是否已经把改写结果交给宿主 */
  applied: boolean;
}

/** 预览提案：显式增强或 preview 模式下的待确认结果 */
export interface PreviewProposal {
  sessionId: string;
  turnId: string;
  tier: Tier;
  originalText: string;
  enhancedText: string;
  changes: ChangeItem[];
  placeholders: Placeholder[];
  guard: GuardReport;
  /** 行级差异，供面板渲染；不落盘、不进审计 */
  diff: DiffLine[];
  /** 与原文字数相比的增量，面板用它提示“变长了多少” */
  addedChars: number;
  review: string[];
  createdAt: number;
  status: 'pending' | 'accepted' | 'rejected';
}

/** 行级差异的一行 */
export interface DiffLine {
  op: 'equal' | 'add' | 'remove';
  text: string;
}

/** 会话快照：只读，面板与拦截器之间唯一允许的通信载体（§4.2） */
export interface SessionSnapshot {
  readonly sessionId: string;
  readonly turnId: string;
  readonly tier: Tier;
  readonly status: ResultStatus;
  readonly originalText: string;
  readonly enhancedText: string | null;
  readonly changes: readonly ChangeItem[];
  readonly placeholders: readonly Placeholder[];
  readonly guard: GuardReport;
  readonly createdAt: number;
  readonly reverted: boolean;
  readonly reasonCode?: ReasonCode;
}

export interface PanelState {
  version: string;
  enabled: boolean;
  /** C01 统一入口策略（只读快照）；由运行时 panelState() 同步注入 */
  policy?: EffectiveAccessPolicy;
  tier: Tier;
  /** 当前生效值来自哪一层，用户自查用（§5.3） */
  configSources: Record<string, ConfigLayerName>;
  lockedByPolicy: string[];
  /** C10：配置迁移/版本/冲突/解析诊断的只读脱敏副本 */
  configDiagnostics: ConfigDiagnostics;
  capabilities: {
    agentLoop: boolean;
    sessions: boolean;
    systemPrompt: boolean;
    llm: boolean;
    tools: boolean;
    effect: boolean;
    /** 真实宿主是否成功注册斜杠命令（dsh commands 服务） */
    commands: boolean;
    submitHook: 'none' | 'armed' | 'alive' | 'missing' | 'changed';
    missingRequired: string[];
  };
  health: {
    degraded: boolean;
    reasons: string[];
    reRegistered: number;
    invocations: number;
  };
  session: {
    sessionId: string;
    turnId: string;
    tier: Tier;
    status: ResultStatus;
    changeCount: number;
    placeholderCount: number;
    createdAt: number;
    reverted: boolean;
    reasonCode: ReasonCode | null;
    originalText: string;
    enhancedText: string | null;
    changes: ChangeItem[];
  } | null;
  policyLocks: string[];
  /** 待确认的预览提案；没有则为 null */
  preview: PreviewProposal | null;
  metrics: RuntimeMetrics;
}

/** D04：多轮约束台账（仅随请求/响应传递，不写入 results/history/audit/localStorage）。 */
export type ConstraintLedgerReplaceMode = 'add' | 'replace' | 'withdraw';
export type ConstraintLedgerTurnStatus = 'active' | 'superseded' | 'withdrawn' | 'pending_conflict';
export type ConstraintConflictStatus = 'pending' | 'resolved_keep_old' | 'resolved_use_new';
export type ConstraintConflictChoice = 'keep_old' | 'use_new';

export interface ConstraintLedgerTurn {
  turnId: string;
  seq: number;
  source: 'user_explicit';
  replaceMode: ConstraintLedgerReplaceMode;
  constraintId: string;
  text: string;
  status: ConstraintLedgerTurnStatus;
  replaces?: string[];
  replacedBy?: string;
  originRequestId: string;
  draftVersionId: string;
}

export interface ConstraintConflict {
  conflictId: string;
  oldId: string;
  newId: string;
  oldText: string;
  newText: string;
  status: ConstraintConflictStatus;
  /** 并列展示用：约束条 id（与 oldId/newId 同值，便于客户端直接读取） */
  oldConstraintId?: string;
  newConstraintId?: string;
}

export interface ConstraintLedger {
  schemaVersion: 1;
  sessionId: string;
  turns: ConstraintLedgerTurn[];
  conflicts: ConstraintConflict[];
}

export interface ConstraintResolutionInput {
  conflictId: string;
  choice: ConstraintConflictChoice;
}
