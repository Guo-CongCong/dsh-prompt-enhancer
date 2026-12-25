/**
 * 同一 provider 内的模型健康状态。
 *
 * 只记录“这个模型最近一次调用怎么样”，不记录请求正文、key、结果或响应体；
 * quota 冷却 30 分钟、普通限流 60 秒、其它确定性错误 30 分钟，成功会清除冷却。
 * 写入采用同目录临时文件 + rename，避免进程中途退出留下半截 JSON。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type ModelHealthStatus = 'ok' | 'quota' | 'rate' | 'error';

export interface ModelHealthEntry {
  profileId: string;
  model: string;
  /** C09：项目作用域；旧条目可缺省（兼容两参 healthKey） */
  projectId?: string;
  status: ModelHealthStatus;
  /** 最近一次状态时间 */
  checkedAt: string;
  /** 冷却截止时间；ok 为 null */
  until: string | null;
  latencyMs?: number;
  errorCode?: string;
}

export interface ModelHealthStore {
  version: 1;
  entries: Record<string, ModelHealthEntry>;
}

export const HEALTH_FILE = 'model-health.json';
export const HEALTH_TTL_MS: Record<Exclude<ModelHealthStatus, 'ok'>, number> = {
  quota: 30 * 60_000,
  rate: 60_000,
  error: 30 * 60_000,
};

/** 允许诊断/测试覆盖 TTL；非法值回退默认，避免把冷却关掉 */
export function healthTtlMs(status: Exclude<ModelHealthStatus, 'ok'>): number {
  const key = `DSH_PROMPT_ENHANCER_HEALTH_${status.toUpperCase()}_MS`;
  const raw = Number(process.env[key]);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : HEALTH_TTL_MS[status];
}

const STATUS_RANK: Record<ModelHealthStatus, number> = {
  ok: 0,
  rate: 1,
  error: 2,
  quota: 3,
};

const STATUSES = new Set<ModelHealthStatus>(['ok', 'quota', 'rate', 'error']);
const MAX_ERROR_CODE = 64;

export function emptyModelHealth(): ModelHealthStore {
  return { version: 1, entries: {} };
}

export function healthKey(profileId: string, model: string, projectId?: string): string {
  const project = String(projectId ?? '').trim();
  return project.length > 0 ? `${project}::${profileId}::${model}` : `${profileId}::${model}`;
}

/** 读取某项目/模型的健康条目；项目键优先，旧两参全局条目作为兼容回退。 */
export function findModelHealth(
  store: ModelHealthStore,
  profileId: string,
  model: string,
  projectId?: string,
): ModelHealthEntry | undefined {
  const project = String(projectId ?? '').trim();
  if (project.length > 0) {
    const scoped = store.entries[healthKey(profileId, model, project)];
    if (scoped) return scoped;
  }
  return store.entries[healthKey(profileId, model)];
}

function safeString(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function parseTime(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function sanitizeEntry(value: unknown): ModelHealthEntry | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const profileId = safeString(raw.profileId, 80);
  const model = safeString(raw.model, 64);
  const status = typeof raw.status === 'string' ? (raw.status as ModelHealthStatus) : null;
  if (profileId.length === 0 || model.length === 0 || status === null || !STATUSES.has(status)) return null;
  const checkedAt = parseTime(raw.checkedAt);
  if (checkedAt === null) return null;
  const until = status === 'ok' ? null : parseTime(raw.until);
  if (status !== 'ok' && until === null) return null;
  const latency = Number(raw.latencyMs);
  const projectId = safeString(raw.projectId, 32);
  return {
    profileId,
    model,
    ...(projectId.length > 0 ? { projectId } : {}),
    status,
    checkedAt: new Date(checkedAt).toISOString(),
    until: until === null ? null : new Date(until).toISOString(),
    ...(Number.isFinite(latency) && latency >= 0 ? { latencyMs: Math.round(latency) } : {}),
    ...(safeString(raw.errorCode, MAX_ERROR_CODE).length > 0
      ? { errorCode: safeString(raw.errorCode, MAX_ERROR_CODE) }
      : {}),
  };
}

/** 防御性读取；坏条目单独丢弃，不影响其它模型 */
export function loadModelHealth(file: string): ModelHealthStore {
  try {
    if (!existsSync(file)) return emptyModelHealth();
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    const entries: Record<string, ModelHealthEntry> = {};
    if (parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object') {
      for (const value of Object.values(parsed.entries as Record<string, unknown>)) {
        const entry = sanitizeEntry(value);
        if (entry) entries[healthKey(entry.profileId, entry.model, entry.projectId)] = entry;
      }
    }
    return { version: 1, entries };
  } catch {
    return emptyModelHealth();
  }
}

function writeAtomic(file: string, store: ModelHealthStore): void {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  const body = `${JSON.stringify(store, null, 2)}\n`;
  try {
    writeFileSync(temp, body, { encoding: 'utf8', mode: 0o600 });
    try {
      renameSync(temp, file);
    } catch (error) {
      // Windows 上目标存在时 rename 可能报 EPERM；仅在明确的覆盖限制下退一步。
      const code = (error as NodeJS.ErrnoException)?.code;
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
      // 清理失败不能掩盖真正的写入结果
    }
  }
}

export function saveModelHealth(file: string, store: ModelHealthStore): void {
  writeAtomic(file, { version: 1, entries: store.entries });
}

/**
 * 串行化「读-合并-写」：同一文件的所有并发更新排队，后一次读到前一次结果。
 * 返回的 Promise 在本条更新落盘后解析，调用方可以 await 后再进入下一个模型。
 */
const healthQueues = new Map<string, Promise<void>>();

export function updateModelHealth(
  file: string,
  mutate: (store: ModelHealthStore) => ModelHealthStore,
): Promise<ModelHealthStore> {
  const previous = healthQueues.get(file) ?? Promise.resolve();
  const run = previous.catch(() => {}).then(() => {
    const current = loadModelHealth(file);
    const next = mutate(current);
    saveModelHealth(file, next);
    return next;
  });
  healthQueues.set(
    file,
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  return run;
}

/** 标一次调用结果；ok 会清掉同模型之前的冷却，但仍保留最近成功时间供界面展示 */
export function markModelHealth(
  store: ModelHealthStore,
  input: {
    profileId: string;
    model: string;
    projectId?: string;
    status: ModelHealthStatus;
    now?: number;
    latencyMs?: number;
    errorCode?: string;
  },
): ModelHealthStore {
  const profileId = String(input.profileId ?? '').trim();
  const model = String(input.model ?? '').trim();
  const projectId = String(input.projectId ?? '').trim();
  if (profileId.length === 0 || model.length === 0) return store;
  const now = Number.isFinite(input.now) ? Number(input.now) : Date.now();
  const key = healthKey(profileId, model, projectId);
  const existing = store.entries[key];
  const existingCooling = existing !== undefined && isModelCooling(existing, now);

  // 并发写入的合并规则：冷却中的强状态不能被后到的弱状态/成功清掉。
  // 过期后允许成功清除；同状态取更晚的 until；不同状态保留更强的一条。
  if (existing && existingCooling) {
    if (input.status === 'ok') return store;
    const existingRank = STATUS_RANK[existing.status];
    const nextRank = STATUS_RANK[input.status];
    if (existingRank > nextRank) return store;
    if (existingRank === nextRank && existing.until !== null) {
      const currentUntil = Date.parse(existing.until);
      const nextUntil = now + healthTtlMs(input.status as Exclude<ModelHealthStatus, 'ok'>);
      if (Number.isFinite(currentUntil) && currentUntil >= nextUntil) return store;
    }
  }

  const ttl = input.status === 'ok' ? 0 : healthTtlMs(input.status);
  const latency = Number(input.latencyMs);
  const errorCode = safeString(input.errorCode, MAX_ERROR_CODE);
  const entry: ModelHealthEntry = {
    profileId,
    model,
    ...(projectId.length > 0 ? { projectId } : {}),
    status: input.status,
    checkedAt: new Date(now).toISOString(),
    until: ttl > 0 ? new Date(now + ttl).toISOString() : null,
    ...(Number.isFinite(latency) && latency >= 0 ? { latencyMs: Math.round(latency) } : {}),
    ...(errorCode.length > 0 ? { errorCode } : {}),
  };
  return { version: 1, entries: { ...store.entries, [key]: entry } };
}

export function isModelCooling(entry: ModelHealthEntry | undefined, now = Date.now()): boolean {
  if (!entry || entry.status === 'ok' || entry.until === null) return false;
  const until = Date.parse(entry.until);
  return Number.isFinite(until) && until > now;
}

/** 重置整表，或只清一条配置/一个模型/一个项目；返回新对象，方便调用方继续原子写 */
export function resetModelHealth(
  store: ModelHealthStore,
  profileId?: string,
  model?: string,
  projectId?: string,
): ModelHealthStore {
  const targetProfile = String(profileId ?? '').trim();
  const targetModel = String(model ?? '').trim();
  const targetProject = projectId === undefined ? undefined : String(projectId ?? '').trim();
  if (targetProfile.length === 0 && targetProject === undefined) return emptyModelHealth();
  const entries = { ...store.entries };
  for (const [key, entry] of Object.entries(entries)) {
    if (targetProfile.length > 0 && entry.profileId !== targetProfile) continue;
    if (targetModel.length > 0 && entry.model !== targetModel) continue;
    if (targetProject !== undefined && String(entry.projectId ?? '').trim() !== targetProject) continue;
    delete entries[key];
  }
  return { version: 1, entries };
}

/** 同步重置指定 scope 的健康条目；仅在确实删除条目时落盘（供缓存失效桥调用）。 */
export function resetModelHealthFile(
  file: string,
  scope: { profileId?: string; model?: string; projectId?: string } = {},
): ModelHealthStore {
  if (!existsSync(file)) return emptyModelHealth();
  const current = loadModelHealth(file);
  const next = resetModelHealth(current, scope.profileId, scope.model, scope.projectId);
  const changed =
    Object.keys(next.entries).length !== Object.keys(current.entries).length;
  if (changed) {
    try {
      saveModelHealth(file, next);
    } catch {
      // 诊断性重置失败不得阻断主流程
    }
  }
  return next;
}
