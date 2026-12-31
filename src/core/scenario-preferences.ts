/**
 * E6a（E09）：场景包项目级偏好与纠错反馈的纯函数边界。
 *
 * 设计约束：
 * - 纯函数、确定性、无网络 / 磁盘 / 当前日期 / 全局状态；
 * - 项目偏好键使用 `pe.scenarioPrefs.<projectId>`，projectId 必须 trim 后非空；
 * - 解析失败一律 fail-closed 返回 null，不猜测默认值、不抛错；
 * - 反馈原因只接受固定安全枚举 code，不保留任何自由文本 / 备注 / 原文；
 * - 只有严格布尔 `shareOriginal === true` 且文本非空、长度 ≤ 20000 字符（JS string.length，
 *   UTF-16 code units 口径）时才保留逐字原文，否则返回 null（不截断、不半写）。
 */

export const SCENARIO_PACK_IDS = ['ad_review', 'listing_fact_check', 'buyer_reply_boundary'] as const;

export type ScenarioPackId = (typeof SCENARIO_PACK_IDS)[number];

/** 项目级偏好模板值：三个场景包之一，或用户显式保存的全关闭态 `none` */
export type ScenarioPreferenceTemplate = ScenarioPackId | 'none';

export const SCENARIO_PREFERENCE_PREFIX = 'pe.scenarioPrefs.';

export const SCENARIO_PREFERENCE_VERSION = 1 as const;

/** 无注入时钟时的确定性默认时间戳（Unix epoch），绝不读取当前日期 */
export const SCENARIO_PREFERENCE_EPOCH = '1970-01-01T00:00:00.000Z';

export interface ProjectScenarioPreference {
  v: 1;
  template: ScenarioPreferenceTemplate;
  savedAt: string;
}

export const FEEDBACK_REASON_CODES = [
  'inaccurate',
  'missing_requirement',
  'unsupported_fact',
  'wrong_language',
  'wrong_length',
  'wrong_format',
  'too_verbose',
  'not_useful',
  'other',
] as const;

export type FeedbackReasonCode = (typeof FEEDBACK_REASON_CODES)[number];

/** 显式分享原文的最大长度：按 JS string.length（UTF-16 code units）计 */
export const FEEDBACK_SHARED_ORIGINAL_MAX_LENGTH = 20000;

function normalizeProjectId(projectId: unknown): string {
  if (typeof projectId !== 'string') return '';
  return projectId.trim();
}

function isScenarioPackId(value: unknown): value is ScenarioPackId {
  return typeof value === 'string' && (SCENARIO_PACK_IDS as readonly string[]).includes(value);
}

function isScenarioPreferenceTemplate(value: unknown): value is ScenarioPreferenceTemplate {
  return value === 'none' || isScenarioPackId(value);
}

function normalizeSavedAt(now: unknown): string | null {
  if (now === undefined) return SCENARIO_PREFERENCE_EPOCH;
  if (typeof now === 'string') {
    const text = now.trim();
    return text.length > 0 ? now : null;
  }
  if (typeof now === 'number') {
    if (!Number.isFinite(now)) return null;
    try {
      return new Date(now).toISOString();
    } catch {
      return null;
    }
  }
  if (now instanceof Date) {
    if (Number.isNaN(now.getTime())) return null;
    try {
      return now.toISOString();
    } catch {
      return null;
    }
  }
  return null;
}

/** 返回项目偏好存储键；projectId 无效（非字符串或 trim 后为空）时返回 null */
export function scenarioPreferenceStorageKey(projectId: unknown): string | null {
  const id = normalizeProjectId(projectId);
  if (id.length === 0) return null;
  return `${SCENARIO_PREFERENCE_PREFIX}${id}`;
}

/**
 * 序列化项目级场景偏好；无效 projectId / 模板 / 时钟返回 null，不写存储。
 * 未传 now 时使用固定 epoch 常量，保证纯函数确定性；调用方可传入固定时钟或 new Date(...).toISOString()。
 */
export function serializeProjectScenarioPreference(
  projectId: unknown,
  template: unknown,
  now?: string | number | Date,
): string | null {
  if (scenarioPreferenceStorageKey(projectId) === null) return null;
  if (!isScenarioPreferenceTemplate(template)) return null;
  const savedAt = normalizeSavedAt(now);
  if (savedAt === null) return null;
  const value: ProjectScenarioPreference = { v: 1, template, savedAt };
  return JSON.stringify(value);
}

/**
 * 解析项目级场景偏好；坏 JSON、非对象、数组、未知 v/template、关键字段缺失一律返回 null。
 * 绝不抛错、不猜默认。
 */
export function parseProjectScenarioPreference(raw: unknown): ProjectScenarioPreference | null {
  if (typeof raw !== 'string' || raw.trim().length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.v !== SCENARIO_PREFERENCE_VERSION) return null;
  if (typeof record.template !== 'string') return null;
  if (!isScenarioPreferenceTemplate(record.template)) return null;
  if (typeof record.savedAt !== 'string' || record.savedAt.trim().length === 0) return null;
  return { v: 1, template: record.template, savedAt: record.savedAt };
}

/**
 * 从三个互斥复选状态解析当前单一选择：
 * - 至多一个 true 时返回对应场景包 id；
 * - 全 false 返回 null（表示无选择，不猜测默认）；
 * - 多于一个 true（违反互斥的不一致状态）fail-closed 返回 null。
 */
export function resolveScenarioSelection(active: unknown): ScenarioPackId | null {
  if (active === null || typeof active !== 'object' || Array.isArray(active)) return null;
  const record = active as Record<string, unknown>;
  const selected = SCENARIO_PACK_IDS.filter((id) => {
    if (id === 'ad_review') return record.adReviewEnabled === true;
    if (id === 'listing_fact_check') return record.listingFactEnabled === true;
    return record.buyerReplyEnabled === true;
  });
  return selected.length === 1 ? selected[0]! : null;
}

/**
 * 归一化反馈原因：
 * - 仅接受数组；非数组/null/数字/对象等返回 []；
 * - 仅保留 FEEDBACK_REASON_CODES 内的字符串 code；
 * - 去重、保持首次出现顺序、上限为枚举长度（9）；
 * - 幂等且不修改入参，不保留任何自由文本 / 备注 / 原文。
 */
export function sanitizeFeedbackReasons(input: unknown): FeedbackReasonCode[] {
  if (!Array.isArray(input)) return [];
  const out: FeedbackReasonCode[] = [];
  for (const item of input) {
    if (typeof item !== 'string') continue;
    if (!(FEEDBACK_REASON_CODES as readonly string[]).includes(item)) continue;
    const code = item as FeedbackReasonCode;
    if (!out.includes(code)) out.push(code);
    if (out.length >= FEEDBACK_REASON_CODES.length) break;
  }
  return out;
}

/**
 * 严格处理显式分享原文：
 * - 仅当 shareOriginal === true（严格布尔 true）且 sharedText 为字符串、trim 后非空、
 *   string.length ≤ 20000（UTF-16 code units，测试固定此口径）时返回 `{ sharedOriginal: 原文逐字 }`；
 * - 否则返回 null（不截断、不半写、不 trim 后存储）。
 */
export function sanitizeFeedbackShare(shareOriginal: unknown, sharedText: unknown): { sharedOriginal: string } | null {
  if (shareOriginal !== true) return null;
  if (typeof sharedText !== 'string') return null;
  if (sharedText.trim().length === 0) return null;
  if (sharedText.length > FEEDBACK_SHARED_ORIGINAL_MAX_LENGTH) return null;
  return { sharedOriginal: sharedText };
}