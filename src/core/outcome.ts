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

export type OutcomeContentVerdict = 'pass' | 'fail' | 'manual_review' | 'unverified' | 'not_applicable';

/** D02：细分内容失败/裁剪原因短码（仅类型登记，不新增判定算法）。 */
export type OutcomeContentIssueCode =
  | 'length_overflow'
  | 'trim_complete_failed'
  | 'required_sections_missing'
  | 'recommended_sections_missing';

/** D03：再次修改证明落实的安全原因短码（仅类型登记，不新增判定算法）。 */
export type OutcomeRefineReasonCode =
  | 'local_format_only'
  | 'unproven_preservation'
  | 'ambiguous_target'
  | 'target_not_found'
  | 'unsupported_format'
  | 'unverifiable_requirement'
  | 'not_in_final'
  | 'pending_model';

export type OutcomeChangeVerdict = 'changed' | 'unchanged' | 'not_applicable' | 'format_only' | 'unverified';

export type OutcomeRetentionStatus = 'saved' | 'skipped' | 'failed' | 'not_attempted';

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
  /** 可选的细分安全短码，仅透传，不新增判定算法 */
  reasonCodes?: string[];
}

export interface RewriteOutcomeChange {
  verdict: OutcomeChangeVerdict;
  /** 可选的细分安全短码，仅透传，不新增判定算法 */
  reasonCodes?: string[];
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
  reason?: RewriteOutcomeReason;
}

const CODE_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;
const POLICY_SKIP_REASONS = new Set(['trace', 'persistence_disabled', 'cleanup_stale', 'preview']);

/** 只保留稳定的短代码；任何自由文本/正文/密钥都不进入 outcome。 */
export function safeOutcomeCode(value: unknown, fallback = 'unknown'): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (raw.length > 0 && CODE_PATTERN.test(raw)) return raw;
  const token = raw.match(/[A-Za-z][A-Za-z0-9_.:-]{0,63}/);
  return token ? token[0] : fallback;
}

/** 校验值本身是否为安全短码（不抽取、不修正）。 */
export function isSafeOutcomeCode(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && CODE_PATTERN.test(value);
}

/** 校验并去重可选的 reasonCodes；非法数组/非法项返回 undefined。 */
export function safeOutcomeReasonCodes(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  for (const item of value) {
    if (!isSafeOutcomeCode(item)) return undefined;
    seen.add(item);
  }
  return seen.size > 0 ? [...seen] : undefined;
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
 * A-75 固定 retention 映射表（preview-route / pipeline / plugin 共用）：
 * - saved：仅实际写入 results.jsonl（并尽量带 resultId）；
 * - skipped：仅 trace / persistence_disabled / cleanup_stale / preview 策略性不落盘；
 * - failed：尝试落盘失败（result_too_large/persistError 等，带安全短码）；
 * - not_attempted：未尝试或无可留存完整结果（partial/provider_none/under_min/
 *   not_stored/拒绝失败早退，以及其余非策略 persistSkipped）。
 */
export function mapOutcomeRetention(input: {
  saved?: boolean;
  resultId?: string;
  cleanupStale?: boolean;
  traced?: boolean;
  persistenceDisabled?: boolean;
  preview?: boolean;
  persistError?: unknown;
  partial?: boolean;
  partialReason?: unknown;
  providerNone?: boolean;
  underMin?: boolean;
  persistSkipped?: unknown;
  fallbackReason?: string;
}): RewriteOutcomeRetention {
  if (input.saved === true) {
    return { status: 'saved', ...(input.resultId ? { resultId: input.resultId } : {}) };
  }
  if (input.cleanupStale === true) return { status: 'skipped', reason: 'cleanup_stale' };
  if (input.traced === true) return { status: 'skipped', reason: 'trace' };
  if (input.persistenceDisabled === true) return { status: 'skipped', reason: 'persistence_disabled' };
  const persistError = typeof input.persistError === 'string' ? input.persistError.trim() : '';
  if (persistError.length > 0) return { status: 'failed', reason: safeOutcomeCode(persistError, 'persist_failed') };
  if (input.preview === true) return { status: 'skipped', reason: 'preview' };
  if (input.partial === true) {
    return { status: 'not_attempted', reason: safeOutcomeCode(input.partialReason ?? 'partial', 'partial') };
  }
  if (input.providerNone === true) return { status: 'not_attempted', reason: 'provider_none' };
  if (input.underMin === true) return { status: 'not_attempted', reason: 'under_min' };
  const skipped = typeof input.persistSkipped === 'string' ? safeOutcomeCode(input.persistSkipped, '') : '';
  if (skipped.length > 0) {
    return { status: POLICY_SKIP_REASONS.has(skipped) ? 'skipped' : 'not_attempted', reason: skipped };
  }
  return {
    status: 'not_attempted',
    reason: safeOutcomeCode(input.fallbackReason ?? 'not_stored', 'not_stored'),
  };
}

/**
 * 旧结果记录/旧快照的只读合成 outcome：
 * - content/change/source 一律标未验证（旧记录没有这些结构化证据）；
 * - 旧记录已在 results.jsonl 中且带正文→saved，无正文→not_attempted；
 * - 旧响应按 persisted / 已知策略性 persistSkipped / persistError / 其余映射；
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
  persisted?: unknown;
  persistSkipped?: unknown;
  persistError?: unknown;
  retention?: OutcomeRetentionStatus;
  retentionReason?: string;
  resultId?: string;
}): RewriteOutcome {
  const text = typeof input.text === 'string' ? input.text : '';
  const hasText = text.trim().length > 0;
  const failed = input.status === 'failed' || input.status === 'degraded' || input.status === 'skipped' || !hasText;
  let retention: RewriteOutcomeRetention;
  if (input.retention !== undefined) {
    if (input.retention === 'saved') {
      retention = hasText
        ? { status: 'saved', ...(input.resultId ? { resultId: input.resultId } : {}) }
        : { status: 'not_attempted', reason: safeOutcomeCode(input.retentionReason ?? 'no_text', 'no_text') };
    } else if (input.retention === 'skipped') {
      retention = { status: 'skipped', reason: safeOutcomeCode(input.retentionReason ?? 'legacy', 'legacy') };
    } else if (input.retention === 'failed') {
      retention = {
        status: 'failed',
        reason: safeOutcomeCode(input.retentionReason ?? input.persistError ?? 'persist_failed', 'persist_failed'),
      };
    } else {
      retention = {
        status: 'not_attempted',
        reason: safeOutcomeCode(input.retentionReason ?? 'not_attempted', 'not_attempted'),
      };
    }
  } else if (input.persisted === true) {
    retention = { status: 'saved', ...(input.resultId ? { resultId: input.resultId } : {}) };
  } else {
    const skipRaw = typeof input.persistSkipped === 'string' ? input.persistSkipped.trim() : '';
    const skipReason = skipRaw.length > 0 ? safeOutcomeCode(skipRaw, '') : '';
    const errorRaw = typeof input.persistError === 'string' ? input.persistError.trim() : '';
    if (skipReason.length > 0 && POLICY_SKIP_REASONS.has(skipReason)) {
      retention = { status: 'skipped', reason: skipReason };
    } else if (errorRaw.length > 0) {
      retention = { status: 'failed', reason: safeOutcomeCode(errorRaw, 'persist_failed') };
    } else if (skipReason.length > 0) {
      retention = { status: 'not_attempted', reason: skipReason };
    } else {
      retention = {
        status: 'not_attempted',
        reason: safeOutcomeCode(input.retentionReason ?? 'not_attempted', 'not_attempted'),
      };
    }
  }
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
    retention,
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
const CONTENT_VERDICTS = new Set<OutcomeContentVerdict>(['pass', 'fail', 'manual_review', 'unverified', 'not_applicable']);
const CHANGE_VERDICTS = new Set<OutcomeChangeVerdict>(['changed', 'unchanged', 'not_applicable', 'format_only', 'unverified']);
const RETENTION_STATUSES = new Set<OutcomeRetentionStatus>(['saved', 'skipped', 'failed', 'not_attempted']);
const SOURCE_KINDS = new Set<OutcomeSourceKind>(['none', 'local', 'cloud']);

/** 轻量结构校验：只用于读取旧记录/旧包时判断 outcome 是否可信地完整。 */
export function isRewriteOutcome(value: unknown): value is RewriteOutcome {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Record<string, any>;
  if (item.schemaVersion !== 1 || typeof item.verified !== 'boolean') return false;
  if (!item.generation || !TERMINALS.has(item.generation.terminal)) return false;
  if (!item.content || !CONTENT_VERDICTS.has(item.content.verdict)) return false;
  if (item.content.reasonCodes !== undefined) {
    if (!Array.isArray(item.content.reasonCodes) || !item.content.reasonCodes.every(isSafeOutcomeCode)) return false;
  }
  if (!item.change || !CHANGE_VERDICTS.has(item.change.verdict)) return false;
  if (item.change.reasonCodes !== undefined) {
    if (!Array.isArray(item.change.reasonCodes) || !item.change.reasonCodes.every(isSafeOutcomeCode)) return false;
  }
  if (!item.retention || !RETENTION_STATUSES.has(item.retention.status)) return false;
  if (!item.source || !SOURCE_KINDS.has(item.source.kind)) return false;
  if (item.reason !== undefined) {
    if (item.reason === null || typeof item.reason !== 'object' || Array.isArray(item.reason)) return false;
    if (!isSafeOutcomeCode(item.reason.code)) return false;
  }
  return true;
}