/** 0.48：矩阵真值判定。只有 provider=profile 且 model 与请求 ID 完全一致才算模型通过。 */
export type MatrixBlockReason =
  | 'local-template'
  | 'empty-model'
  | 'model-not-found'
  | 'quota'
  | 'timeout'
  | 'provider-mismatch'
  | 'model-mismatch'
  | null;

export interface MatrixRowLike {
  requestedModel: string;
  provider?: string | null;
  model?: string | null;
  code?: string | null;
  error?: string | null;
  pass?: boolean;
}

export interface MatrixVerdict {
  modelPass: boolean;
  blockedReason: MatrixBlockReason;
}

export function evaluateMatrixRow(row: MatrixRowLike): MatrixVerdict {
  const requested = String(row.requestedModel ?? '').trim();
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
  if (provider === 'profile' && requested.length > 0 && model === requested) {
    return { modelPass: row.pass !== false, blockedReason: null };
  }
  if (provider !== 'profile') return { modelPass: false, blockedReason: 'provider-mismatch' };
  return { modelPass: false, blockedReason: 'model-mismatch' };
}
