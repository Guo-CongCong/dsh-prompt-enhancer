/**
 * 模型服务配置：类型、校验、脱敏。
 *
 * 为什么单独一层：校验规则要能单测，而且 client 需要拿到**脱敏后的** key——
 * 完整 key 只在 host 侧内存与配置文件里出现，接口一律不回传。
 */

export interface ProviderProfile {
  id: string;
  /** 展示名，如「DeepSeek 官方」 */
  name: string;
  /** OpenAI 兼容的 base URL，不带结尾斜杠 */
  baseURL: string;
  apiKey: string;
  model: string;
  /** 主模型额度上限时，按顺序尝试的同 provider 模型池；旧 fallbackModel 会迁移到这里 */
  modelPool?: string[];
  /** 0.43 兼容字段：只用于展示/旧客户端，保存时由 modelPool 首项同步 */
  fallbackModel?: string;
  /** 0.47：备用候选超时（毫秒）；未设置按 20s，范围 5–90s */
  backupTimeoutMs?: number;
  /** 0.47 P1：按模型覆盖备用超时（毫秒），优先于 backupTimeoutMs */
  modelTimeouts?: Record<string, number>;
  createdAt: string;
  updatedAt: string;
}

export interface GlobalFallbackConfig {
  /** 默认关闭；开启后提示词可能发送到第三方配置 */
  enabled: boolean;
  /** 跨 provider 尝试顺序；只存 profileId，最多 3 个 */
  order: string[];
}

export interface ProviderStore {
  version: 1;
  /** 当前使用的配置；null 表示不用配置（回退宿主通道或本地模板） */
  activeId: string | null;
  items: ProviderProfile[];
  /** 0.45：跨 provider 兜底；旧 store 没有该字段时按默认关闭读取 */
  globalFallback?: GlobalFallbackConfig;
}

/** 对外展示用：key 只露尾部 4 位 */
export interface PublicProviderProfile {
  id: string;
  name: string;
  baseURL: string;
  model: string;
  /** 完整备用池，按尝试顺序；为空数组表示没有备用模型 */
  modelPool: string[];
  /** 兼容旧客户端：等于 modelPool 首项，没有备用时不出现 */
  fallbackModel?: string;
  /** 0.47：备用候选超时（毫秒）；未设置按默认 20s */
  backupTimeoutMs?: number;
  modelTimeouts?: Record<string, number>;
  apiKeyMasked: string;
  hasApiKey: boolean;
  createdAt: string;
  updatedAt: string;
}

export const DEFAULT_BASE_URL = 'https://api.deepseek.com';
export const DEFAULT_MODEL = 'deepseek-chat';
export const MAX_NAME = 40;
export const MAX_MODEL = 64;
export const MAX_MODEL_POOL = 40;
export const MAX_GLOBAL_FALLBACK = 3;
export const MIN_KEY = 8;
/** 0.47：备用候选默认超时与可配范围 */
export const DEFAULT_BACKUP_TIMEOUT_MS = 20_000;
export const MIN_BACKUP_TIMEOUT_MS = 5_000;
export const MAX_BACKUP_TIMEOUT_MS = 90_000;
export const MAX_MODEL_TIMEOUTS = 40;

/** 5–90s 夹紧；非数字返回 null（表示按默认/清除） */
export function normalizeTimeoutMs(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  const rounded = Math.round(num / 1_000) * 1_000;
  return Math.min(MAX_BACKUP_TIMEOUT_MS, Math.max(MIN_BACKUP_TIMEOUT_MS, rounded));
}

export function defaultGlobalFallback(): GlobalFallbackConfig {
  return { enabled: false, order: [] };
}

/** 只保留仍存在的配置，顺序去重，最多 3 个；看不到 active 也允许，路由会跳过 active */
export function normalizeGlobalFallback(value: unknown, items: ProviderProfile[]): GlobalFallbackConfig {
  if (!value || typeof value !== 'object') return defaultGlobalFallback();
  const raw = value as Record<string, unknown>;
  const known = new Set(items.map((item) => item.id));
  const order: string[] = [];
  if (Array.isArray(raw.order)) {
    for (const entry of raw.order) {
      if (typeof entry !== 'string') continue;
      const id = entry.trim();
      if (id.length === 0 || !known.has(id) || order.includes(id)) continue;
      order.push(id);
      if (order.length >= MAX_GLOBAL_FALLBACK) break;
    }
  }
  return { enabled: raw.enabled === true, order };
}

/** 设置跨 provider 兜底；enabled 但 order 为空时视为无效，不写入开启态 */
export function setGlobalFallback(
  store: ProviderStore,
  input: { enabled?: unknown; order?: unknown },
): { ok: true; store: ProviderStore; globalFallback: GlobalFallbackConfig } | { ok: false; error: string } {
  const next = normalizeGlobalFallback(input, store.items);
  if (input.enabled === true && next.order.length === 0) {
    return { ok: false, error: '开启跨配置兜底时至少要选一个配置' };
  }
  return { ok: true, store: { ...store, globalFallback: next }, globalFallback: next };
}

export function emptyStore(): ProviderStore {
  return { version: 1, activeId: null, items: [], globalFallback: defaultGlobalFallback() };
}

/** 只保留尾部 4 位；短 key 全遮 */
export function maskKey(key: string): string {
  const value = String(key ?? '');
  if (value.length === 0) return '';
  if (value.length <= 8) return '*'.repeat(value.length);
  return `${'*'.repeat(Math.min(12, value.length - 4))}${value.slice(-4)}`;
}

/** 统一池格式：去空、去重、保序；不在这里截断，校验需要先看到 oversized 输入 */
function normalizePoolValues(values: unknown[]): { pool: string[]; tooLong: boolean } {
  const pool: string[] = [];
  let tooLong = false;
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const model = value.trim();
    if (model.length === 0) continue;
    if (model.length > MAX_MODEL) {
      tooLong = true;
      continue;
    }
    if (!pool.includes(model)) pool.push(model);
  }
  return { pool, tooLong };
}

/** 候选顺序固定为主模型在前、池内按顺序；主模型重复出现只保留一次 */
export function modelCandidates(profile: Pick<ProviderProfile, 'model' | 'modelPool'>): string[] {
  const ordered = [profile.model, ...(Array.isArray(profile.modelPool) ? profile.modelPool : [])];
  const out: string[] = [];
  for (const value of ordered) {
    const model = String(value ?? '').trim();
    if (model.length === 0 || out.includes(model)) continue;
    out.push(model);
    if (out.length >= MAX_MODEL_POOL) break;
  }
  return out;
}

/** 保存时让旧字段始终镜像池首项，0.43 客户端仍能显示“额度兜底模型” */
function poolFields(pool: string[]): { modelPool?: string[]; fallbackModel?: string } {
  if (pool.length === 0) return {};
  return { modelPool: pool, fallbackModel: pool[0] };
}

export function toPublic(item: ProviderProfile): PublicProviderProfile {
  const pool = modelCandidates(item).slice(1);
  return {
    id: item.id,
    name: item.name,
    baseURL: item.baseURL,
    model: item.model,
    modelPool: pool,
    ...(pool.length > 0 ? { fallbackModel: pool[0] } : {}),
    ...(typeof item.backupTimeoutMs === 'number' && Number.isFinite(item.backupTimeoutMs)
      ? { backupTimeoutMs: item.backupTimeoutMs }
      : {}),
    ...(item.modelTimeouts && Object.keys(item.modelTimeouts).length > 0 ? { modelTimeouts: item.modelTimeouts } : {}),
    apiKeyMasked: maskKey(item.apiKey),
    hasApiKey: item.apiKey.length > 0,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

export interface DraftProfile {
  id?: unknown;
  name?: unknown;
  baseURL?: unknown;
  apiKey?: unknown;
  model?: unknown;
  modelPool?: unknown;
  fallbackModel?: unknown;
  backupTimeoutMs?: unknown;
  modelTimeouts?: unknown;
}

export interface ValidatedDraft {
  id?: string;
  name: string;
  baseURL: string;
  /** 空字符串表示「保持原 key 不变」（仅更新时允许） */
  apiKey: string;
  model: string;
  /** undefined 表示旧客户端没提交池，更新时保留已存值；[] 表示用户明确清空 */
  modelPool?: string[];
  /** 0.43 兼容展示；实际保存以 modelPool 为准 */
  fallbackModel?: string;
  /** undefined=旧客户端未提交（保持原值）；null=明确恢复默认 */
  backupTimeoutMs?: number | null;
  /** undefined=未提交；null=明确清空 */
  modelTimeouts?: Record<string, number> | null;
}

export type ValidationResult = { ok: true; value: ValidatedDraft } | { ok: false; error: string };

/** 去掉结尾斜杠并校验协议；不接受其它 schema */
function normalizeBaseURL(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (trimmed.length === 0) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.search.length > 0 || parsed.hash.length > 0) return null;
  return trimmed;
}

/**
 * 校验一条配置。
 *
 * 错误文案直接面向用户，说清「哪个字段、错在哪、怎么改」，不写内部术语。
 */
export function validateDraft(input: DraftProfile): ValidationResult {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (name.length === 0) return { ok: false, error: '请填写配置名称' };
  if (name.length > MAX_NAME) return { ok: false, error: `配置名称最多 ${MAX_NAME} 个字符` };

  const rawBase = typeof input.baseURL === 'string' ? input.baseURL : '';
  if (rawBase.trim().length === 0) return { ok: false, error: '请填写 API 地址，例如 https://api.deepseek.com' };
  const baseURL = normalizeBaseURL(rawBase);
  if (baseURL === null) {
    return { ok: false, error: 'API 地址格式不对：需要以 http:// 或 https:// 开头，且不含查询参数' };
  }

  const model = typeof input.model === 'string' ? input.model.trim() : '';
  if (model.length === 0) return { ok: false, error: '请填写模型名称，例如 deepseek-chat' };
  if (model.length > MAX_MODEL) return { ok: false, error: `模型名称最多 ${MAX_MODEL} 个字符` };

  const rawPool = Array.isArray(input.modelPool) ? input.modelPool : null;
  const fallbackModel = typeof input.fallbackModel === 'string' ? input.fallbackModel.trim() : '';
  if (fallbackModel.length > MAX_MODEL) return { ok: false, error: `备用模型最多 ${MAX_MODEL} 个字符` };
  const { pool, tooLong } = normalizePoolValues(rawPool ?? (fallbackModel.length > 0 ? [fallbackModel] : []));
  if (tooLong) return { ok: false, error: `备用模型名最多 ${MAX_MODEL} 个字符` };
  const modelPool = rawPool !== null || fallbackModel.length > 0 ? pool.slice(0, MAX_MODEL_POOL) : undefined;

  const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
  if (apiKey.length > 0 && apiKey.length < MIN_KEY) {
    return { ok: false, error: `API key 太短，至少 ${MIN_KEY} 个字符` };
  }

  const id = typeof input.id === 'string' && input.id.trim().length > 0 ? input.id.trim() : undefined;
  const backupTimeoutMs = input.backupTimeoutMs === undefined ? undefined : normalizeTimeoutMs(input.backupTimeoutMs);
  let modelTimeouts: Record<string, number> | null | undefined;
  if (input.modelTimeouts !== undefined) {
    const rawTimeouts = input.modelTimeouts;
    if (rawTimeouts && typeof rawTimeouts === 'object' && !Array.isArray(rawTimeouts)) {
      const out: Record<string, number> = {};
      for (const [key, value] of Object.entries(rawTimeouts as Record<string, unknown>).slice(0, MAX_MODEL_TIMEOUTS)) {
        const model = key.trim();
        if (model.length === 0 || model.length > MAX_MODEL) continue;
        const timeout = normalizeTimeoutMs(value);
        if (timeout !== null) out[model] = timeout;
      }
      modelTimeouts = Object.keys(out).length > 0 ? out : null;
    } else {
      modelTimeouts = null;
    }
  }
  return {
    ok: true,
    value: {
      id,
      name,
      baseURL,
      apiKey,
      model,
      ...(modelPool !== undefined ? { modelPool } : {}),
      ...(modelPool && modelPool.length > 0 ? { fallbackModel: modelPool[0] } : {}),
      ...(backupTimeoutMs !== undefined ? { backupTimeoutMs } : {}),
      ...(modelTimeouts !== undefined ? { modelTimeouts } : {}),
    },
  };
}

/**
 * 合并一条草稿到已有列表。
 *
 * 更新时 apiKey 为空表示「不改」——避免用户为了改名字被迫重新粘贴 key。
 * 新增时 apiKey 必须非空，这一点在这里兜住，而不是只靠前端。
 */
export function upsertProfile(
  store: ProviderStore,
  draft: ValidatedDraft,
  now: string,
  newId: () => string,
): { ok: true; store: ProviderStore; item: ProviderProfile } | { ok: false; error: string } {
  const items = [...store.items];

  if (draft.id) {
    const index = items.findIndex((item) => item.id === draft.id);
    if (index < 0) return { ok: false, error: '找不到这条配置，可能已被删除' };
    const previous = items[index];
    const apiKey = draft.apiKey.length > 0 ? draft.apiKey : previous.apiKey;
    if (apiKey.length === 0) return { ok: false, error: '请填写 API key' };
    const previousPool = modelCandidates(previous).slice(1);
    const nextPool = draft.modelPool !== undefined ? draft.modelPool : previousPool;
    const next: ProviderProfile = {
      ...previous,
      name: draft.name,
      baseURL: draft.baseURL,
      apiKey,
      model: draft.model,
      ...poolFields(nextPool.map((model) => model.trim()).filter((model) => model.length > 0 && model.length <= MAX_MODEL)),
      updatedAt: now,
    };
    if (draft.backupTimeoutMs !== undefined) {
      if (draft.backupTimeoutMs === null) delete next.backupTimeoutMs;
      else next.backupTimeoutMs = draft.backupTimeoutMs;
    }
    if (draft.modelTimeouts !== undefined) {
      if (draft.modelTimeouts === null || Object.keys(draft.modelTimeouts).length === 0) delete next.modelTimeouts;
      else next.modelTimeouts = draft.modelTimeouts;
    }
    if (nextPool.length === 0) {
      delete next.modelPool;
      delete next.fallbackModel;
    }
    items[index] = next;
    return { ok: true, store: { ...store, items }, item: next };
  }

  if (draft.apiKey.length === 0) return { ok: false, error: '请填写 API key' };
  const created: ProviderProfile = {
    id: newId(),
    name: draft.name,
    baseURL: draft.baseURL,
    apiKey: draft.apiKey,
    model: draft.model,
    ...poolFields((draft.modelPool ?? []).slice(0, MAX_MODEL_POOL)),
    ...(typeof draft.backupTimeoutMs === 'number' ? { backupTimeoutMs: draft.backupTimeoutMs } : {}),
    ...(draft.modelTimeouts && Object.keys(draft.modelTimeouts).length > 0 ? { modelTimeouts: draft.modelTimeouts } : {}),
    createdAt: now,
    updatedAt: now,
  };
  items.push(created);
  // 第一条自动设为当前，省得用户再点一次
  const activeId = store.activeId ?? created.id;
  return { ok: true, store: { ...store, items, activeId }, item: created };
}

export function removeProfile(store: ProviderStore, id: string): ProviderStore {
  const items = store.items.filter((item) => item.id !== id);
  const activeId = store.activeId === id ? (items[0]?.id ?? null) : store.activeId;
  const globalFallback = store.globalFallback
    ? { ...store.globalFallback, order: store.globalFallback.order.filter((item) => item !== id) }
    : defaultGlobalFallback();
  return { ...store, items, activeId, globalFallback };
}

export function setActive(store: ProviderStore, id: string | null): ProviderStore {
  if (id === null) return { ...store, activeId: null };
  if (!store.items.some((item) => item.id === id)) return store;
  return { ...store, activeId: id };
}

/** 读取当前生效的配置；没有则返回 null（调用方回退宿主通道或本地模板） */
export function activeProfile(store: ProviderStore): ProviderProfile | null {
  if (store.activeId === null) return null;
  return store.items.find((item) => item.id === store.activeId) ?? null;
}

/** 防御性读取：文件被手改坏时不要让整条链路炸掉 */
export function sanitizeStore(value: unknown): ProviderStore {
  if (!value || typeof value !== 'object') return emptyStore();
  const raw = value as Record<string, unknown>;
  const items: ProviderProfile[] = [];
  if (Array.isArray(raw.items)) {
    for (const entry of raw.items) {
      if (!entry || typeof entry !== 'object') continue;
      const item = entry as Record<string, unknown>;
      const name = typeof item.name === 'string' ? item.name : '';
      const baseURL = typeof item.baseURL === 'string' ? item.baseURL : '';
      const model = typeof item.model === 'string' ? item.model : '';
      const id = typeof item.id === 'string' ? item.id : '';
      if (id.length === 0 || name.length === 0 || baseURL.length === 0 || model.length === 0) continue;
      const legacyFallback = typeof item.fallbackModel === 'string' ? item.fallbackModel.trim() : '';
      const rawPool = Array.isArray(item.modelPool)
        ? item.modelPool
        : legacyFallback.length > 0 && legacyFallback.length <= MAX_MODEL
          ? [legacyFallback]
          : [];
      const { pool } = normalizePoolValues(rawPool);
      const modelPool = pool.slice(0, MAX_MODEL_POOL);
      const timeout = normalizeTimeoutMs(item.backupTimeoutMs);
      let modelTimeouts: Record<string, number> | undefined;
      if (item.modelTimeouts && typeof item.modelTimeouts === 'object' && !Array.isArray(item.modelTimeouts)) {
        const out: Record<string, number> = {};
        for (const [key, value] of Object.entries(item.modelTimeouts as Record<string, unknown>).slice(0, MAX_MODEL_TIMEOUTS)) {
          const timeoutValue = normalizeTimeoutMs(value);
          if (key.trim().length > 0 && timeoutValue !== null) out[key.trim()] = timeoutValue;
        }
        if (Object.keys(out).length > 0) modelTimeouts = out;
      }
      items.push({
        id,
        name,
        baseURL,
        model,
        apiKey: typeof item.apiKey === 'string' ? item.apiKey : '',
        ...poolFields(modelPool),
        ...(timeout !== null ? { backupTimeoutMs: timeout } : {}),
        ...(modelTimeouts ? { modelTimeouts } : {}),
        createdAt: typeof item.createdAt === 'string' ? item.createdAt : '',
        updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : '',
      });
    }
  }
  // 显式 null 表示「不使用配置」；只有缺字段/坏值才回退第一条。
  // 旧实现把 null 也当成坏值，导致「不使用配置」保存后下次读取又被第一条覆盖。
  const activeId = raw.activeId === null
    ? null
    : typeof raw.activeId === 'string' && items.some((item) => item.id === raw.activeId)
      ? (raw.activeId as string)
      : (items[0]?.id ?? null);
  return {
    version: 1,
    activeId,
    items,
    globalFallback: normalizeGlobalFallback(raw.globalFallback, items),
  };
}
