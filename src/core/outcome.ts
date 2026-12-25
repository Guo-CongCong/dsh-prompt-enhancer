/**
 * D01：把一次改写请求的「生成终态 / 内容结论 / 变化结论 / 留存结果 / 来源与原因」
 * 拆成独立的、只读可观测的 outcome 元数据。
 *
 * 设计边界：
 * - 本模块只做映射与枚举收敛，不新增内容判定算法（内容结论取自现有
 *   deliveryCheck / guard / status 字段）；
 * - 所有文本字段只允许错误码/跳过码与脱敏短说明，绝不保存正文、prompt、
 *   上游响应体、密钥或 providerKey；
 * - 旧响应/旧记录缺少 outcome 时由 legacyOutcome() 只读合成，不表示已验证。
 */

export type OutcomeGenerationTerminal =
  | 'completed'
  | 'partial'
  | 'cancelled'
  | 'failed'
  | 'denied'
  | 'skipped'
  | 'stale'
  | 'cleanup_stale';

export type OutcomeContentVerdict = 'pass' | 'fail' | 'manual' | 'unverified' | 'not_applicable';

export type OutcomeChangeVerdict = 'changed' | 'unchanged' | 'not_applicable' | 'format_only' | 'unverified';

export type OutcomeRetentionStatus = 'saved' | 'skipped' | 'failed';

export type OutcomeSourceKind = 'none' | 'local' | 'cloud';

export interface RewriteOutcomeGeneration {
  terminal: OutcomeGenerationTerminal;
  /** 可选的细分原因码（仅枚举/短码） */
  reasonCode?: string;
  partial?: boolean;
}

export interface RewriteOutcomeContent {
  verdict: OutcomeContentVerdict;
  /** 结论来源/依据类别，例如 delivery_check / guard / status / legacy */
  basis?: string;
  blocked?: boolean;
  manualReview?: boolean;
}

export interface RewriteOutcomeChange {
  verdict: OutcomeChangeVerdict;
}

export interface RewriteOutcomeRetention {
  status: OutcomeRetentionStatus;
  reason?: string;
  resultId?: string;
}

export interface RewriteOutcomeSource {
  kind: OutcomeSourceKind;
  provider: string;
  model: string;
  fallback: boolean;
  fallbackReason?: string;
}

export interface RewriteOutcomeReason {
  code: string;
  detail?: string;
}

/** 顶层响应/记录中的统一 outcome（新增可选字段，不改变旧字段语义）。 */
export interface RewriteOutcome {
  schemaVersion: 1;
  verified: boolean;
  /** verified=false 时列出未被当前版本证实/合成的字段 */
  unverifiedFields?: string[];
  generation: RewriteOutcomeGeneration;
  content: RewriteOutcomeContent;
  change: RewriteOutcomeChange;
  retention: RewriteOutcomeRetention;
  source: RewriteOutcomeSource;
  reason: RewriteOutcomeReason;
}

const CODE_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;

/** 只保留稳定的短代码；任何自由文本/正文/密钥都不进入 outcome。 */
export function safeOutcomeCode(value: unknown, fallback = 'unknown'): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (raw.length > 0 && CODE_PATTERN.test(raw)) return raw;
  const token = raw.match(/[A-Za-z][A-Za-z0-9_.:-]{0,63}/);
  return token ? token[0] : fallback;
}

/** 把上游/本地兜底原因折叠成安全类别，不透传响应体或自由文本。 */
export function safeFallbackReason(value: unknown): string | undefined {
  if (value && typeof value === 'object') {
    const reason = (value as { reason?: unknown }).reason;
    if (typeof reason === 'string' && (reason === 'quota' || reason === 'rate' || reason === 'error')) {
      return reason;
    }
    return undefined;
  }
  const text = typeof value === 'string' ? value : '';
  if (text.length === 0) return undefined;
  if (/HTTP_429|\b429\b|rate.?limit|too many requests/i.test(text)) return 'rate_limit';
  if (/HTTP_401|HTTP_403|\b401\b|\b403\b|unauthor|invalid.*key|api.?key/i.test(text)) return 'auth';
  if (/quota|balance|insufficient|额度|余额/i.test(text)) return 'quota';
  if (/timeout|TIMEOUT|超时/i.test(text)) return 'timeout';
  if (/network|ECONN|ENOTFOUND|fetch failed|网络/i.test(text)) return 'network';
  if (/no_config|no.?key|未配置/i.test(text)) return 'no_config';
  return 'fallback';
}

export function outcomeSourceKind(provider: unknown, source?: unknown): OutcomeSourceKind {
  const value = String(provider ?? '').trim().toLowerCase();
  const legacySource = String(source ?? '').trim().toLowerCase();
  if (value.length === 0 || value === 'none') {
    if (legacySource === 'local') return 'local';
    if (legacySource === 'cloud') return 'cloud';
    return 'none';
  }
  if (value === 'local-template' || value === 'local') return 'local';
  return 'cloud';
}

export function mapSource(input: {
  provider?: unknown;
  model?: unknown;
  source?: unknown;
  modelFallback?: unknown;
  fallbackReason?: unknown;
}): RewriteOutcomeSource {
  const provider = typeof input.provider === 'string' ? input.provider : '';
  const model = typeof input.model === 'string' ? input.model : '';
  const fallback = Boolean(input.modelFallback);
  const fallbackReason = fallback
    ? safeFallbackReason(input.modelFallback) ?? safeFallbackReason(input.fallbackReason)
    : safeFallbackReason(input.fallbackReason);
  return {
    kind: outcomeSourceKind(provider, input.source),
    provider,
    model,
    fallback,
    ...(fallbackReason ? { fallbackReason } : {}),
  };
}

export function mapChange(original: unknown, finalText: unknown): OutcomeChangeVerdict {
  if (typeof original !== 'string' || typeof finalText !== 'string') return 'not_applicable';
  return original === finalText ? 'unchanged' : 'changed';
}

/**
 * 旧结果记录/旧快照的只读合成 outcome：
 * - content/change/source 一律标未验证（旧记录没有这些结构化证据）；
 * - retention 默认 saved（记录本身已存在于 results.jsonl 时）；
 * - verified=false 且 unverifiedFields 至少包含 content/change/source。
 */
export function legacyOutcome(input: {
  text?: unknown;
  status?: unknown;
  provider?: unknown;
  model?: unknown;
  source?: unknown;
  modelFallback?: unknown;
  sourceFallback?: unknown;
  retention?: OutcomeRetentionStatus;
  retentionReason?: string;
  resultId?: string;
}): RewriteOutcome {
  const text = typeof input.text === 'string' ? input.text : '';
  const failed = input.status === 'failed' || input.status === 'degraded' || input.status === 'skipped' || text.length === 0;
  const retentionStatus = input.retention ?? (text.length > 0 ? 'saved' : 'skipped');
  const source = mapSource({
    provider: input.provider,
    model: input.model,
    source: input.source,
    modelFallback: input.modelFallback ?? false,
    fallbackReason: input.sourceFallback,
  });
  return {
    schemaVersion: 1,
    verified: false,
    unverifiedFields: ['content', 'change', 'source'],
    generation: {
      terminal: failed ? 'failed' : 'completed',
    },
    content: { verdict: 'unverified', basis: 'legacy' },
    change: { verdict: 'unverified' },
    retention: {
      status: retentionStatus,
      ...(retentionStatus !== 'saved' ? { reason: input.retentionReason ?? 'legacy' } : {}),
      ...(input.resultId ? { resultId: input.resultId } : {}),
    },
    source,
    reason: { code: 'legacy_unverified' },
  };
}

const TERMINALS = new Set<OutcomeGenerationTerminal>([
  'completed',
  'partial',
  'cancelled',
  'failed',
  'denied',
  'skipped',
  'stale',
  'cleanup_stale',
]);
const CONTENT_VERDICTS = new Set<OutcomeContentVerdict>(['pass', 'fail', 'manual', 'unverified', 'not_applicable']);
const CHANGE_VERDICTS = new Set<OutcomeChangeVerdict>(['changed', 'unchanged', 'not_applicable', 'format_only', 'unverified']);
const RETENTION_STATUSES = new Set<OutcomeRetentionStatus>(['saved', 'skipped', 'failed']);
const SOURCE_KINDS = new Set<OutcomeSourceKind>(['none', 'local', 'cloud']);

/** 轻量结构校验：只用于读取旧记录/旧包时判断 outcome 是否可信地完整。 */
export function isRewriteOutcome(value: unknown): value is RewriteOutcome {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Record<string, any>;
  if (item.schemaVersion !== 1 || typeof item.verified !== 'boolean') return false;
  if (!item.generation || !TERMINALS.has(item.generation.terminal)) return false;
  if (!item.content || !CONTENT_VERDICTS.has(item.content.verdict)) return false;
  if (!item.change || !CHANGE_VERDICTS.has(item.change.verdict)) return false;
  if (!item.retention || !RETENTION_STATUSES.has(item.retention.status)) return false;
  if (!item.source || !SOURCE_KINDS.has(item.source.kind)) return false;
  if (!item.reason || typeof item.reason.code !== 'string' || item.reason.code.length === 0) return false;
  return true;
}