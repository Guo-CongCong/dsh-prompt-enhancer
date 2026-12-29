/** 0.48：矩阵真值判定。只有 provider=profile 且 model 与请求 ID 完全一致才算模型通过。 */
export type MatrixBlockReason =
  | 'local-template'
  | 'empty-model'
  | 'model-not-found'
  | 'quota'
  | 'timeout'
  | 'provider-mismatch'
  | 'model-mismatch'
  | 'unverified-model-source'
  | null;

export type MatrixModelSourceKind = 'profile' | 'host' | 'direct' | 'local' | 'none';
export type MatrixModelFallbackReason =
  | 'quota'
  | 'rate'
  | 'error'
  | 'auth'
  | 'global_fallback'
  | 'host_fallback'
  | 'direct_fallback'
  | 'local_fallback'
  | null;

/** D10：与响应/结果记录同结构的 modelSource；旧矩阵行可以没有该属性。 */
export interface MatrixModelSourceLike {
  requestedModel?: unknown;
  actualModel?: unknown;
  source?: unknown;
  fallbackReason?: unknown;
  durationMs?: unknown;
  generationMs?: unknown;
  fallbackMs?: unknown;
  strictSample?: unknown;
  verified?: unknown;
}

export interface MatrixRowLike {
  requestedModel: string;
  provider?: string | null;
  model?: string | null;
  code?: string | null;
  error?: string | null;
  pass?: boolean;
  /** A-83：按属性存在性分层；没有该属性的旧调用完全走旧逻辑 */
  modelSource?: MatrixModelSourceLike | null;
}

export interface MatrixVerdict {
  modelPass: boolean;
  blockedReason: MatrixBlockReason;
}

function legacyPrecondition(row: MatrixRowLike): MatrixVerdict | null {
  const provider = String(row.provider ?? '').trim();
  const model = String(row.model ?? '').trim();
  const detail = `${row.code ?? ''} ${row.error ?? ''}`;
  if (provider === 'local-template') return { modelPass: false, blockedReason: 'local-template' };
  if (model.length === 0) return { modelPass: false, blockedReason: 'empty-model' };
  if (/MODEL_NOT_FOUND|model_not_found|modelNotFound/i.test(detail)) {
    return { modelPass: false, blockedReason: 'model-not-found' };
  }
  if (/QUOTA|HTTP_429|insufficient|SetLimitExceeded/i.test(detail)) {
    return { modelPass: false, blockedReason: 'quota' };
  }
  // 0.51 T1：短规格压缩阶段回到 provider 通道失败（无模型/通道切换/额度）时，
  // 正文虽由 profile 模型产出，也不是可测的压缩样本；按 quota 单独统计，
  // 不混进模型质量分母。
  if (/compress_no_model|compress_channel_unavailable|compress_channel_mismatch|COMPRESS_CHANNEL_UNAVAILABLE/i.test(detail)) {
    return { modelPass: false, blockedReason: 'quota' };
  }
  if (/TIMEOUT|ETIMEDOUT|timeout/i.test(detail)) {
    return { modelPass: false, blockedReason: 'timeout' };
  }
  return null;
}

function strictModelSourceVerdict(row: MatrixRowLike): MatrixVerdict {
  const requested = String(row.requestedModel ?? '').trim();
  const provider = String(row.provider ?? '').trim();
  const model = String(row.model ?? '').trim();
  if (provider !== 'profile') return { modelPass: false, blockedReason: 'provider-mismatch' };
  if (requested.length === 0 || model !== requested) return { modelPass: false, blockedReason: 'model-mismatch' };
  if (!('modelSource' in row)) {
    return { modelPass: false, blockedReason: 'unverified-model-source' };
  }
  const source = row.modelSource;
  if (source === null || typeof source !== 'object' || Array.isArray(source)) {
    return { modelPass: false, blockedReason: 'unverified-model-source' };
  }
  const sourceModel = typeof source.requestedModel === 'string' ? source.requestedModel.trim() : '';
  const actualModel = typeof source.actualModel === 'string' ? source.actualModel.trim() : '';
  if (source.source !== 'profile' || source.verified !== true || source.strictSample !== true) {
    return { modelPass: false, blockedReason: 'unverified-model-source' };
  }
  if (sourceModel !== requested || actualModel !== requested) {
    return { modelPass: false, blockedReason: 'model-mismatch' };
  }
  return { modelPass: row.pass !== false, blockedReason: null };
}

/**
 * 旧兼容矩阵判定（A-83 分层）：
 * - row 没有 modelSource 属性：完全沿用旧逻辑，不因缺新字段拒绝旧记录；
 * - row 存在 modelSource 属性：先保留旧前置判断，再要求 strict/verified/actual 与
 *   provider/model/requestedModel 同口径，才允许 modelPass。
 */
export function evaluateMatrixRow(row: MatrixRowLike): MatrixVerdict {
  const pre = legacyPrecondition(row);
  if (pre) return pre;
  if (!('modelSource' in row)) {
    const requested = String(row.requestedModel ?? '').trim();
    const provider = String(row.provider ?? '').trim();
    const model = String(row.model ?? '').trim();
    if (provider === 'profile' && requested.length > 0 && model === requested) {
      return { modelPass: row.pass !== false, blockedReason: null };
    }
    if (provider !== 'profile') return { modelPass: false, blockedReason: 'provider-mismatch' };
    return { modelPass: false, blockedReason: 'model-mismatch' };
  }
  return strictModelSourceVerdict(row);
}

/**
 * D10 严格评测入口：仅接受带有效、已验证、严格样本且 provider/model 同口径的
 * modelSource。旧记录缺属性或字段不一致一律不通过。
 */
export function evaluateStrictMatrixRow(row: MatrixRowLike): MatrixVerdict {
  const pre = legacyPrecondition(row);
  if (pre) return pre;
  return strictModelSourceVerdict(row);
}