/**
 * C08：清除全部插件文本的标记与逐层回执编排。
 *
 * 约束：
 * - 先原子写 stateDir/cleanup.json（version/cleanupEpoch/cleanedAt），写失败不清理任何层；
 * - cleanupEpoch = max(Date.now(), prev + 1)；
 * - 逐层独立执行，单层失败不阻断其余层；失败仅返回错误分类码，不含路径/正文；
 * - serviceConfig 与 host 永远 skipped（保留），client.versions 由客户端清理后合并回执。
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CLEANUP_LAYERS, type CleanupLayerMeta } from './retention.js';

export const CLEANUP_FILE = 'cleanup.json';
export const CLEANUP_MARKER_VERSION = 1;
export const CLEANUP_SCOPE = 'all_text' as const;
export const CLEANUP_PRESERVED = ['serviceConfig', 'host'] as const;

export type CleanupLayerStatus = 'cleared' | 'failed' | 'skipped';

export interface CleanupFault {
  layer: string;
  code: string;
}

export interface CleanupLayerReceipt {
  id: string;
  label: string;
  owner: CleanupLayerMeta['owner'];
  status: CleanupLayerStatus;
  removed?: number;
  errorCode?: string;
  retryable: boolean;
  reason?: string;
}

export interface CleanupReceipt {
  ok: boolean;
  partial: boolean;
  scope: typeof CLEANUP_SCOPE;
  cleanupEpoch: number;
  cleanedAt: string;
  layers: CleanupLayerReceipt[];
  summary: { cleared: number; failed: number; skipped: number; kept: number };
  preserved: string[];
  retryable: boolean;
  error?: string;
  code?: string;
}

export interface CleanupPreviewLayer {
  id: string;
  label: string;
  owner: CleanupLayerMeta['owner'];
  willClear: boolean;
  reason?: string;
}

export interface CleanupPreview {
  ok: true;
  scope: typeof CLEANUP_SCOPE;
  cleanupEpoch: number;
  layers: CleanupPreviewLayer[];
  preserved: string[];
  notice: string;
}

export interface CleanupMarker {
  version: 1;
  cleanupEpoch: number;
  cleanedAt: string;
}

export type CleanupAction = () => number | void | { removed?: number };

export interface CleanupActions {
  [layer: string]: CleanupAction | undefined;
}

const RETRYABLE_CODES = new Set(['EACCES', 'EPERM', 'EBUSY', 'EAGAIN', 'ENOTEMPTY', 'EMFILE', 'ENFILE']);

/** EACCES/EPERM/EBUSY/EAGAIN/ENOTEMPTY/EMFILE/ENFILE 可重试；EINVAL 不可重试。 */
export function isRetryableCleanupCode(code: string | undefined): boolean {
  if (!code) return true;
  if (code === 'EINVAL') return false;
  if (RETRYABLE_CODES.has(code)) return true;
  // 未登记的失败默认标记可重试；EINVAL 等明确不可重试的码保持 false。
  return !/^EINVAL$/.test(code);
}

export function errorCodeOf(error: unknown, fallback = 'cleanup_failed'): string {
  const code = error && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code : undefined;
  if (typeof code === 'string' && code.trim().length > 0) return code.trim().slice(0, 32);
  return fallback;
}

export function readCleanupMarker(stateDir: string): CleanupMarker | null {
  try {
    const file = join(stateDir, CLEANUP_FILE);
    if (!existsSync(file)) return null;
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || parsed.version !== CLEANUP_MARKER_VERSION) return null;
    const epoch = Number(parsed.cleanupEpoch);
    if (!Number.isFinite(epoch) || epoch < 0) return null;
    return {
      version: CLEANUP_MARKER_VERSION,
      cleanupEpoch: Math.floor(epoch),
      cleanedAt: typeof parsed.cleanedAt === 'string' ? parsed.cleanedAt : new Date(0).toISOString(),
    };
  } catch {
    return null;
  }
}

export function readCleanupEpoch(stateDir: string): number {
  return readCleanupMarker(stateDir)?.cleanupEpoch ?? 0;
}

/** 原子写 marker：同目录临时文件 + rename；失败抛出带 code 的错误，由调用方转为 cleanup_epoch_failed。 */
export function writeCleanupMarkerAtomic(stateDir: string, marker: CleanupMarker): void {
  mkdirSync(stateDir, { recursive: true });
  const file = join(stateDir, CLEANUP_FILE);
  const temp = `${file}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  const body = `${JSON.stringify(marker, null, 2)}\n`;
  try {
    writeFileSync(temp, body, { encoding: 'utf8', mode: 0o600 });
    try {
      renameSync(temp, file);
    } catch (error) {
      const code = errorCodeOf(error, '');
      // Windows 上目标存在时 rename 可能报 EPERM；仅在明确的覆盖限制下退一步。
      if (code !== 'EPERM' && code !== 'EEXIST' && code !== 'EACCES') throw error;
      try {
        unlinkSync(file);
      } catch {
        // 目标原本不存在时忽略
      }
      renameSync(temp, file);
    }
  } finally {
    try {
      if (existsSync(temp)) unlinkSync(temp);
    } catch {
      // 清理临时文件失败不掩盖主结果
    }
  }
}

/** 删除单文件并返回 removed（ENOENT = 成功且 removed:0）。失败抛出带 code 的错误。 */
export function deleteFileLayer(path: string): number {
  try {
    unlinkSync(path);
    return 1;
  } catch (error) {
    if (errorCodeOf(error, '') === 'ENOENT') return 0;
    throw error;
  }
}

export function buildCleanupPreview(cleanupEpoch: number): CleanupPreview {
  return {
    ok: true,
    scope: CLEANUP_SCOPE,
    cleanupEpoch,
    layers: CLEANUP_LAYERS.map((layer) => ({
      id: layer.id,
      label: layer.label,
      owner: layer.owner,
      willClear: !layer.preserved,
      ...(layer.reason ? { reason: layer.reason } : {}),
    })),
    preserved: [...CLEANUP_PRESERVED],
    notice: '仅清除本插件保存的文本与派生记录；服务配置（providers.json/密钥）与宿主数据保留不动。',
  };
}

function skippedReceipt(layer: CleanupLayerMeta): CleanupLayerReceipt {
  return {
    id: layer.id,
    label: layer.label,
    owner: layer.owner,
    status: 'skipped',
    retryable: false,
    reason: layer.reason ?? (layer.owner === 'client' ? 'client_side_clear_required' : 'preserved'),
  };
}

function findFault(faults: CleanupFault[] | undefined, layer: string): CleanupFault | undefined {
  return (faults ?? []).find((fault) => fault && fault.layer === layer);
}

/**
 * 执行「清除全部插件文本」：先写 epoch marker，再逐层执行 actions 并汇总回执。
 * marker 写失败直接返回 cleanup_epoch_failed，不触碰任何层。
 */
export function runCleanup(options: {
  stateDir: string;
  currentEpoch: number;
  faults?: CleanupFault[];
  actions?: CleanupActions;
  applyEpoch?: (epoch: number) => void;
}): CleanupReceipt {
  const now = Date.now();
  const epoch = Math.max(now, Math.floor(options.currentEpoch || 0) + 1);
  const cleanedAt = new Date().toISOString();

  const markerFault = findFault(options.faults, 'cleanupEpoch');
  if (markerFault) {
    return {
      ok: false,
      partial: false,
      scope: CLEANUP_SCOPE,
      cleanupEpoch: Math.floor(options.currentEpoch || 0),
      cleanedAt,
      layers: [
        {
          id: 'cleanupEpoch',
          label: '清理代际标记',
          owner: 'server',
          status: 'failed',
          errorCode: markerFault.code || 'cleanup_epoch_failed',
          retryable: true,
        },
      ],
      summary: { cleared: 0, failed: 1, skipped: 0, kept: 0 },
      preserved: [...CLEANUP_PRESERVED],
      retryable: true,
      error: 'cleanup_epoch_failed',
      code: 'cleanup_epoch_failed',
    };
  }

  try {
    writeCleanupMarkerAtomic(options.stateDir, { version: CLEANUP_MARKER_VERSION, cleanupEpoch: epoch, cleanedAt });
  } catch (error) {
    const code = errorCodeOf(error, 'cleanup_epoch_failed');
    return {
      ok: false,
      partial: false,
      scope: CLEANUP_SCOPE,
      cleanupEpoch: Math.floor(options.currentEpoch || 0),
      cleanedAt,
      layers: [
        {
          id: 'cleanupEpoch',
          label: '清理代际标记',
          owner: 'server',
          status: 'failed',
          errorCode: code,
          retryable: true,
        },
      ],
      summary: { cleared: 0, failed: 1, skipped: 0, kept: 0 },
      preserved: [...CLEANUP_PRESERVED],
      retryable: true,
      error: 'cleanup_epoch_failed',
      code: 'cleanup_epoch_failed',
    };
  }

  options.applyEpoch?.(epoch);

  const layers: CleanupLayerReceipt[] = [];
  for (const meta of CLEANUP_LAYERS) {
    if (meta.preserved || meta.owner === 'client') {
      layers.push(skippedReceipt(meta));
      continue;
    }
    const fault = findFault(options.faults, meta.id);
    if (fault) {
      const code = fault.code || 'cleanup_failed';
      layers.push({
        id: meta.id,
        label: meta.label,
        owner: meta.owner,
        status: 'failed',
        errorCode: code,
        retryable: isRetryableCleanupCode(code),
      });
      continue;
    }
    const action = options.actions?.[meta.id];
    if (!action) {
      layers.push({ id: meta.id, label: meta.label, owner: meta.owner, status: 'cleared', removed: 0, retryable: false });
      continue;
    }
    try {
      const outcome = action();
      const removed =
        typeof outcome === 'number'
          ? outcome
          : outcome && typeof outcome === 'object' && typeof outcome.removed === 'number'
            ? outcome.removed
            : undefined;
      layers.push({
        id: meta.id,
        label: meta.label,
        owner: meta.owner,
        status: 'cleared',
        ...(removed !== undefined ? { removed } : {}),
        retryable: false,
      });
    } catch (error) {
      const code = errorCodeOf(error, 'cleanup_failed');
      layers.push({
        id: meta.id,
        label: meta.label,
        owner: meta.owner,
        status: 'failed',
        errorCode: code,
        retryable: isRetryableCleanupCode(code),
      });
    }
  }

  const cleared = layers.filter((layer) => layer.status === 'cleared').length;
  const failed = layers.filter((layer) => layer.status === 'failed').length;
  const skipped = layers.filter((layer) => layer.status === 'skipped').length;
  const kept = CLEANUP_PRESERVED.length;
  const retryable = layers.some((layer) => layer.status === 'failed' && layer.retryable);
  return {
    ok: failed === 0,
    partial: failed > 0,
    scope: CLEANUP_SCOPE,
    cleanupEpoch: epoch,
    cleanedAt,
    layers,
    summary: { cleared, failed, skipped, kept },
    preserved: [...CLEANUP_PRESERVED],
    retryable,
  };
}

/** 服务端回执 + 客户端清理结果合并（客户端只报 client.versions 一层）。 */
export function mergeClientCleanupReceipt(
  serverReceipt: CleanupReceipt,
  clientResult: { status: 'cleared' | 'failed' | 'skipped'; removed?: number; errorCode?: string } | null,
): CleanupReceipt {
  if (!clientResult) return serverReceipt;
  const layers = serverReceipt.layers.map((layer) => {
    if (layer.id !== 'client.versions') return layer;
    if (clientResult.status === 'failed') {
      return {
        ...layer,
        status: 'failed' as const,
        errorCode: clientResult.errorCode ?? 'cleanup_failed',
        retryable: isRetryableCleanupCode(clientResult.errorCode),
        reason: undefined,
      };
    }
    if (clientResult.status === 'skipped') {
      return { ...layer, status: 'skipped' as const, retryable: false };
    }
    return {
      id: layer.id,
      label: layer.label,
      owner: layer.owner,
      status: 'cleared' as const,
      ...(typeof clientResult.removed === 'number' ? { removed: clientResult.removed } : {}),
      retryable: false,
    };
  });
  const cleared = layers.filter((layer) => layer.status === 'cleared').length;
  const failed = layers.filter((layer) => layer.status === 'failed').length;
  const skipped = layers.filter((layer) => layer.status === 'skipped').length;
  const retryable = layers.some((layer) => layer.status === 'failed' && layer.retryable);
  return {
    ...serverReceipt,
    ok: failed === 0,
    partial: failed > 0,
    layers,
    summary: { cleared, failed, skipped, kept: CLEANUP_PRESERVED.length },
    retryable,
  };
}

/** 供诊断/测试：判断 dir 是否位于 stateDir（避免写入任意路径）。 */
export function isCleanupMarkerPath(stateDir: string, candidate: string): boolean {
  return dirname(candidate) === stateDir || candidate === join(stateDir, CLEANUP_FILE);
}