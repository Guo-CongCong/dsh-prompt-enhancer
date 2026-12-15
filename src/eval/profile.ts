/**
 * 评测用的「用户配置」通道：读 providers.json，取一条配置直连 /chat/completions。
 *
 * 三条硬约束：
 * 1. 只读：本模块不写 providers.json，调用方在跑前跑后自比对哈希；
 * 2. key 只在内存里传给 fetch，绝不进报告、不进日志——对外描述只给 host 与 model；
 * 3. 没有可用配置就明确报错，不静默回落到 direct/host。
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ProviderProfile, ProviderStore } from '../core/providers.js';
import { emptyStore, sanitizeStore } from '../core/providers.js';

export const MIN_PROFILE_KEY = 8;

export interface ProfileSelection {
  id: string;
  name: string;
  baseURL: string;
  model: string;
  /** 只在内存里用于 Authorization；任何报告/日志都不得包含它 */
  apiKey: string;
  /** baseURL 的 host[:port]，用于报告 */
  host: string;
  /** 原始条目，供评测把同一条配置写进临时 state（不修改真实文件） */
  item: ProviderProfile;
}

export type ProfileLoadResult =
  | { ok: true; store: ProviderStore; file: string }
  | { ok: false; error: string };

export type ProfileSelectResult = { ok: true; profile: ProfileSelection } | { ok: false; error: string };

export function defaultProvidersFile(): string {
  return join(homedir(), '.dsh', 'prompt-enhancer', 'providers.json');
}

export function readProvidersFile(file: string = defaultProvidersFile()): ProfileLoadResult {
  let raw = '';
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code ?? 'unknown';
    return { ok: false, error: `没有可用配置：读不到 ${file}（${code}）` };
  }
  try {
    return { ok: true, store: sanitizeStore(JSON.parse(raw)), file };
  } catch {
    return { ok: false, error: `没有可用配置：${file} 不是合法 JSON` };
  }
}

function hostOf(baseURL: string): string | null {
  try {
    return new URL(baseURL).host;
  } catch {
    return null;
  }
}

/**
 * 按 --profile-id 或 activeId 选一条配置。
 * 显式 id 找不到时直接失败，不退回 activeId——否则报告会悄悄测错模型。
 */
export function selectProfile(store: unknown, options: { id?: string } = {}): ProfileSelectResult {
  const safe = sanitizeStore(store);
  if (safe.items.length === 0) return { ok: false, error: '没有可用配置：providers.json 里没有任何配置' };

  let item: ProviderProfile | undefined;
  const wanted = String(options.id ?? '').trim();
  if (wanted.length > 0) {
    item = safe.items.find((entry) => entry.id === wanted);
    if (!item) return { ok: false, error: `没有可用配置：找不到 id=${wanted}` };
  } else {
    if (safe.activeId === null) return { ok: false, error: '没有可用配置：当前没有启用的配置（activeId 为空）' };
    item = safe.items.find((entry) => entry.id === safe.activeId);
    if (!item) return { ok: false, error: `没有可用配置：activeId=${safe.activeId} 指向的配置不存在` };
  }

  if (item.apiKey.trim().length < MIN_PROFILE_KEY) {
    return { ok: false, error: `没有可用配置：配置「${item.name}」的 API key 缺失或过短` };
  }
  const host = hostOf(item.baseURL);
  if (host === null) return { ok: false, error: `没有可用配置：配置「${item.name}」的 API 地址不合法` };

  return {
    ok: true,
    profile: {
      id: item.id,
      name: item.name,
      baseURL: item.baseURL.replace(/\/+$/, ''),
      model: item.model,
      apiKey: item.apiKey,
      host,
      item,
    },
  };
}

/** 对外描述：不含 key，可直接写进报告或日志。 */
export function describeProfile(profile: ProfileSelection): {
  provider: 'profile';
  profileId: string;
  profileName: string;
  model: string;
  host: string;
} {
  return {
    provider: 'profile',
    profileId: profile.id,
    profileName: profile.name,
    model: profile.model,
    host: profile.host,
  };
}

export interface ModelSummary {
  provider: string | null;
  model: string | null;
  host: string | null;
  /** 同一批用例出现多个模型时置 true，model 归为 'mixed' */
  mixed: boolean;
  models: string[];
}

function modeOf(values: string[]): string | null {
  if (values.length === 0) return null;
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  let best: string | null = null;
  let bestCount = 0;
  for (const [value, count] of counts) {
    if (count > bestCount) {
      best = value;
      bestCount = count;
    }
  }
  return best;
}

/**
 * 报告级模型聚合：provider / model 取众数，模型不止一种时标 mixed。
 * 空字符串视为「未知」，不参与众数，也不得当成匹配。
 */
export function summarizeModels(
  rows: Array<{ provider?: string | null; model?: string | null }>,
  host: string | null,
): ModelSummary {
  const providers = rows.map((row) => String(row.provider ?? '').trim()).filter((value) => value.length > 0);
  const models = Array.from(
    new Set(rows.map((row) => String(row.model ?? '').trim()).filter((value) => value.length > 0)),
  );
  const mixed = models.length > 1;
  return {
    provider: modeOf(providers),
    model: mixed ? 'mixed' : (models[0] ?? null),
    host,
    mixed,
    models,
  };
}

/** 建一个只含所选配置的临时 store，写进评测临时目录，不碰用户真实文件。 */
export function isolatedStore(profile: ProfileSelection): ProviderStore {
  const store = emptyStore();
  return {
    ...store,
    activeId: profile.id,
    items: [{ ...profile.item }],
  };
}
