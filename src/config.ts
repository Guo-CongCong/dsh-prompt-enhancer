import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type {
  ChannelOrder,
  CloudMode,
  ConfigDiagnosticRef,
  ConfigDiagnostics,
  ConfigLayerName,
  EffectiveConfig,
  InjectCoverage,
  IntentKind,
  InteractionMode,
  RawConfig,
  RenderStyle,
  ResolvedConfig,
  RouteMode,
  Tier,
} from './types.js';
import { CONFIG_SCHEMA_VERSION } from './types.js';
import { matchGlob, normalizePath } from './core/text.js';
import { DEFAULT_ROUTING, isIntentKind, isRouteMode } from './core/route.js';

export { CONFIG_SCHEMA_VERSION } from './types.js';

export const DEFAULTS: EffectiveConfig = {
  enabled: true,
  defaultTier: 'standard',
  style: 'natural',
  // 默认注入：不改写用户原话，只多一条 notice 约束（V3 两轮盲评 90% / 80%，跑偏 0）
  interactionMode: 'inject',
  injectCoverage: 'standard',
  cloudEnabled: false,
  cloudModel: 'default',
  cloudTimeoutMs: 2500,
  cloudMode: 'auto',
  cloudRouting: { ...DEFAULT_ROUTING },
  cloudSlotsModel: '',
  cloudRewriteModel: '',
  // 0.29 双通道对照：direct 12/12、P50 3.4s；host 10/12、P50 18.6s。
  // 默认让自带 key 直连先行；需要旧顺序时设 channel.order=host-first。
  channelOrder: 'own-key-first',
  // 0.53 A3：默认仍给模板；只有显式 channel.fallback=error 才在已有配置全失败时硬失败
  fallbackPolicy: 'template',
  // C04：总联网开关之外还必须显式授予宿主模型/自配许可；旧配置缺键保持只本地
  channelHostModel: false,
  channelOwnKey: false,
  channelAllowedProviders: [],
  // 0.34 运行时限流退避：撞 429 / 5xx 在同一通道内等待重试；关闭即回到 0.33 的立刻降级
  retryEnabled: true,
  cloudRetry: 1,
  cloudCache: true,
  contextEnabled: false,
  includeWorkdirTags: false,
  detectDependencies: true,
  subagentEnhance: false,
  telemetryEnabled: true,
  persistenceEnabled: true,
  persistencePath: null,
  auditPath: null,
  maxInputChars: 8000,
  maxOutputChars: 12000,
  slashEnabled: true,
  slashCommand: 'enhance',
  systemPromptEnabled: false,
  disablePaths: [],
};

export const LAYER_ORDER: ConfigLayerName[] = ['defaults', 'profile', 'user', 'project', 'managed'];

/** 配置文件的点号键 -> 生效配置字段 */
const KEY_MAP: Record<string, keyof EffectiveConfig> = {
  enabled: 'enabled',
  defaultTier: 'defaultTier',
  style: 'style',
  'interaction.mode': 'interactionMode',
  'inject.coverage': 'injectCoverage',
  'cloud.enabled': 'cloudEnabled',
  'cloud.model': 'cloudModel',
  'cloud.timeoutMs': 'cloudTimeoutMs',
  'cloud.mode': 'cloudMode',
  'cloud.slotsModel': 'cloudSlotsModel',
  'cloud.rewriteModel': 'cloudRewriteModel',
  'channel.order': 'channelOrder',
  'channel.fallback': 'fallbackPolicy',
  'channel.hostModel': 'channelHostModel',
  'channel.ownKey': 'channelOwnKey',
  'channel.allowedProviders': 'channelAllowedProviders',
  'retry.enabled': 'retryEnabled',
  'cloud.retry': 'cloudRetry',
  'cloud.cache': 'cloudCache',
  'context.enabled': 'contextEnabled',
  'context.includeWorkdirTags': 'includeWorkdirTags',
  'context.detectDependencies': 'detectDependencies',
  'subagent.enhance': 'subagentEnhance',
  'telemetry.enabled': 'telemetryEnabled',
  'persistence.enabled': 'persistenceEnabled',
  'persistence.path': 'persistencePath',
  'audit.path': 'auditPath',
  'limits.maxInputChars': 'maxInputChars',
  'limits.maxOutputChars': 'maxOutputChars',
  'slash.enabled': 'slashEnabled',
  'slash.command': 'slashCommand',
  'systemPrompt.enabled': 'systemPromptEnabled',
  disablePaths: 'disablePaths',
};

export interface ConfigLayers {
  profile?: RawConfig;
  user?: RawConfig;
  project?: RawConfig;
  managed?: RawConfig;
  /** 项目根目录，用于 disablePaths 匹配 */
  cwd?: string;
  /** C10：磁盘层坏 JSON 的脱敏解析诊断（仅层名与 parse_error，不含路径/原文） */
  parseErrors?: Array<{ layer: ConfigLayerName; code: 'parse_error' }>;
}

/** 旧版平面键：任何层根出现都不生效，只记键名与层名（不含值） */
const LEGACY_FLAT_KEYS = new Set(['mode', 'maxInputChars', 'maxOutputChars']);

function safeDiagnosticKey(key: string): string {
  return String(key).replace(/[^\x20-\x7e]/g, '?').slice(0, 80);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 展平成点号键，数组整体替换而不是合并 */
export function flattenConfig(raw: RawConfig | undefined, prefix = ''): Record<string, unknown> {
  if (!raw) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined || value === null) continue;
    const path = prefix ? `${prefix}.${key}` : key;
    if (isRecord(value)) {
      Object.assign(out, flattenConfig(value as RawConfig, path));
    } else {
      out[path] = value;
    }
  }
  return out;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asTier(value: unknown): Tier | undefined {
  return value === 'light' || value === 'standard' || value === 'deep' ? value : undefined;
}

function asStyle(value: unknown): RenderStyle | undefined {
  return value === 'natural' || value === 'sections' ? value : undefined;
}

function asInteractionMode(value: unknown): InteractionMode | undefined {
  return value === 'auto' || value === 'preview' || value === 'inject' ? value : undefined;
}

function asCloudMode(value: unknown): CloudMode | undefined {
  return value === 'rewrite' || value === 'slots' || value === 'auto' ? value : undefined;
}

function asChannelOrder(value: unknown): ChannelOrder | undefined {
  return value === 'own-key-first' || value === 'host-first' ? value : undefined;
}

function asFallbackPolicy(value: unknown): 'template' | 'error' | undefined {
  return value === 'template' || value === 'error' ? value : undefined;
}

function asInjectCoverage(value: unknown): InjectCoverage | undefined {
  return value === 'standard' || value === 'all' ? value : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === 'string');
}

/**
 * 读取层：profile 由宿主注入，user / project / managed 从磁盘读取。
 * 所有读取失败都静默降级到下一层，配置文件损坏不应导致插件不加载。
 */
export function loadConfigLayers(options: {
  cwd: string;
  homeDir?: string;
  profile?: RawConfig;
  env?: NodeJS.ProcessEnv;
  readFile?: (path: string) => string | null;
}): ConfigLayers {
  const home = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  const read = options.readFile ?? ((path: string) => {
    try {
      return existsSync(path) ? readFileSync(path, 'utf8') : null;
    } catch {
      return null;
    }
  });
  const parseErrors: Array<{ layer: ConfigLayerName; code: 'parse_error' }> = [];
  const parse = (layer: ConfigLayerName, path: string | null): RawConfig | undefined => {
    if (!path) return undefined;
    let content: string | null;
    try {
      content = read(path);
    } catch {
      parseErrors.push({ layer, code: 'parse_error' });
      return undefined;
    }
    if (content === null || content === undefined) return undefined;
    try {
      const parsed: unknown = JSON.parse(content);
      if (isRecord(parsed)) return parsed as RawConfig;
      parseErrors.push({ layer, code: 'parse_error' });
      return undefined;
    } catch {
      parseErrors.push({ layer, code: 'parse_error' });
      return undefined;
    }
  };

  const userPath = env.DSH_PROMPT_ENHANCER_USER_CONFIG ?? join(home, '.dsh', 'prompt-enhancer.json');
  const managedPath = env.DSH_PROMPT_ENHANCER_MANAGED_CONFIG ?? join(home, '.dsh', 'prompt-enhancer.managed.json');
  const projectPath = findProjectConfig(options.cwd, read);

  return {
    profile: options.profile,
    user: parse('user', userPath),
    project: parse('project', projectPath),
    managed: parse('managed', managedPath),
    cwd: options.cwd,
    ...(parseErrors.length > 0 ? { parseErrors } : {}),
  };
}

/** 从 cwd 向上查找项目配置，止于文件系统根 */
export function findProjectConfig(cwd: string, read: (path: string) => string | null): string | null {
  let current = resolve(cwd);
  for (let depth = 0; depth < 32; depth += 1) {
    const candidate = join(current, '.dsh', 'prompt-enhancer.json');
    if (read(candidate) !== null) return candidate;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function setValue(
  values: EffectiveConfig,
  sources: Record<string, ConfigLayerName>,
  key: keyof EffectiveConfig,
  value: unknown,
  layer: ConfigLayerName,
): boolean {
  if (value === undefined) return false;
  switch (key) {
    case 'defaultTier': {
      const tier = asTier(value);
      if (!tier) return false;
      values.defaultTier = tier;
      break;
    }
    case 'disablePaths': {
      const list = asStringArray(value);
      if (!list) return false;
      values.disablePaths = list.map(normalizePath);
      break;
    }
    case 'channelAllowedProviders': {
      const list = asStringArray(value);
      if (!list) return false;
      values.channelAllowedProviders = [...new Set(list.map((item) => item.trim()).filter((item) => item.length > 0))];
      break;
    }
    case 'persistencePath':
    case 'auditPath': {
      const str = asString(value);
      if (str === undefined) return false;
      values[key] = str;
      break;
    }
    case 'style': {
      const style = asStyle(value);
      if (!style) return false;
      values.style = style;
      break;
    }
    case 'interactionMode': {
      const mode = asInteractionMode(value);
      if (!mode) return false;
      values.interactionMode = mode;
      break;
    }
    case 'cloudMode': {
      const mode = asCloudMode(value);
      if (!mode) return false;
      values.cloudMode = mode;
      break;
    }
    case 'channelOrder': {
      const order = asChannelOrder(value);
      if (!order) return false;
      values.channelOrder = order;
      break;
    }
    case 'fallbackPolicy': {
      const policy = asFallbackPolicy(value);
      if (!policy) return false;
      values.fallbackPolicy = policy;
      break;
    }
    case 'injectCoverage': {
      const coverage = asInjectCoverage(value);
      if (!coverage) return false;
      values.injectCoverage = coverage;
      break;
    }
    case 'cloudRetry': {
      const num = asNumber(value);
      if (num === undefined || num < 0 || num > 3) return false;
      values.cloudRetry = Math.round(num);
      break;
    }
    case 'cloudModel':
    case 'cloudSlotsModel':
    case 'cloudRewriteModel':
    case 'slashCommand': {
      const str = asString(value);
      if (!str) return false;
      values[key] = str;
      break;
    }
    case 'maxInputChars':
    case 'maxOutputChars':
    case 'cloudTimeoutMs': {
      const num = asNumber(value);
      if (num === undefined || num <= 0) return false;
      values[key] = Math.round(num);
      break;
    }
    default: {
      const bool = asBoolean(value);
      if (bool === undefined) return false;
      (values as unknown as Record<string, unknown>)[key] = bool;
      break;
    }
  }
  sources[key] = layer;
  return true;
}

function canonicalValue(value: unknown): string {
  if (Array.isArray(value)) return JSON.stringify(value);
  if (value && typeof value === 'object') return JSON.stringify(value);
  return JSON.stringify(value);
}

/** 合并顺序：defaults < profile < user < project < managed（C10：版本/迁移/冲突/未知键诊断） */
export function resolveConfig(layers: ConfigLayers): ResolvedConfig {
  const values: EffectiveConfig = {
    ...DEFAULTS,
    disablePaths: [...DEFAULTS.disablePaths],
    cloudRouting: { ...DEFAULTS.cloudRouting },
    channelAllowedProviders: [...DEFAULTS.channelAllowedProviders],
  };
  const sources: Record<string, ConfigLayerName> = {};
  const lockedByPolicy: string[] = [];
  const diagnostics: ConfigDiagnostics = {
    schemaVersion: CONFIG_SCHEMA_VERSION,
    observedVersions: {},
    migratedLayers: [],
    lockedByPolicy,
    conflicts: [],
    ignoredLegacyKeys: [],
    unknownKeys: [],
    unsupportedLayers: [],
    unsupportedPolicy: false,
    parseErrors: (layers.parseErrors ?? []).map((item) => ({ layer: item.layer, code: 'parse_error' as const })),
  };
  const unsupported = new Set<ConfigLayerName>();
  const managedUnsupported = { value: false };
  // 记录每个有效键在非 managed 层实际生效过的值与来源层，managed 覆盖时逐层对照冲突
  const appliedByKey = new Map<string, Array<{ layer: ConfigLayerName; value: string }>>();
  const conflictSeen = new Set<string>();
  const pushConflict = (layer: ConfigLayerName, dotted: string): void => {
    if (layer === 'managed') return;
    const safeKey = safeDiagnosticKey(dotted);
    const marker = `${layer}:${safeKey}`;
    if (conflictSeen.has(marker)) return;
    conflictSeen.add(marker);
    diagnostics.conflicts.push({ layer, key: safeKey });
  };
  const recordApplied = (slot: string, layer: ConfigLayerName, value: string): void => {
    if (layer === 'managed') return;
    const list = appliedByKey.get(slot);
    if (list) list.push({ layer, value });
    else appliedByKey.set(slot, [{ layer, value }]);
  };

  for (const layer of LAYER_ORDER) {
    if (layer === 'defaults') continue;
    const raw = layers[layer] as (RawConfig & Record<string, unknown>) | undefined;
    if (raw === undefined) {
      diagnostics.observedVersions[layer] = null;
      continue;
    }
    const rawVersion = (raw as Record<string, unknown>).configVersion;
    let observed: number | null = null;
    let invalidVersion = false;
    if (rawVersion === undefined) {
      observed = null;
    } else if (typeof rawVersion === 'number' && Number.isInteger(rawVersion) && rawVersion >= 0) {
      observed = rawVersion;
      if (rawVersion > CONFIG_SCHEMA_VERSION) invalidVersion = true;
    } else {
      invalidVersion = true;
      observed = typeof rawVersion === 'number' && Number.isFinite(rawVersion) ? rawVersion : null;
    }
    diagnostics.observedVersions[layer] = observed;
    if (invalidVersion) {
      unsupported.add(layer);
      diagnostics.unsupportedLayers.push(layer);
      if (layer === 'managed') {
        managedUnsupported.value = true;
        diagnostics.unsupportedPolicy = true;
      }
      // 整层忽略：不解析键、不迁移、不应用任何值
      continue;
    }
    if (observed === null || observed === 0 || observed === 1) {
      diagnostics.migratedLayers.push(layer);
    }

    const flat = flattenConfig(raw);
    for (const [dotted, value] of Object.entries(flat)) {
      if (dotted === 'configVersion') continue;
      if (LEGACY_FLAT_KEYS.has(dotted)) {
        diagnostics.ignoredLegacyKeys.push({ layer, key: safeDiagnosticKey(dotted) });
        continue;
      }
      if (dotted.startsWith('cloud.routing.')) {
        const intent = dotted.slice('cloud.routing.'.length);
        if (!isIntentKind(intent) || !isRouteMode(value)) {
          diagnostics.unknownKeys.push({ layer, key: safeDiagnosticKey(dotted) });
          continue;
        }
        const routingSlot = `routing:${intent}`;
        values.cloudRouting[intent as IntentKind] = value as RouteMode;
        sources.cloudRouting = layer;
        if (layer === 'managed') {
          for (const previous of appliedByKey.get(routingSlot) ?? []) {
            if (previous.value !== canonicalValue(value)) pushConflict(previous.layer, dotted);
          }
          lockedByPolicy.push(safeDiagnosticKey(dotted));
        } else {
          recordApplied(routingSlot, layer, canonicalValue(value));
        }
        continue;
      }
      const key = KEY_MAP[dotted];
      if (!key) {
        diagnostics.unknownKeys.push({ layer, key: safeDiagnosticKey(dotted) });
        continue;
      }
      const slot = `key:${key}`;
      const applied = setValue(values, sources, key, value, layer);
      if (!applied) continue;
      const after = canonicalValue((values as unknown as Record<string, unknown>)[key]);
      if (layer === 'managed') {
        for (const previous of appliedByKey.get(slot) ?? []) {
          if (previous.value !== after) pushConflict(previous.layer, dotted);
        }
        lockedByPolicy.push(safeDiagnosticKey(dotted));
      } else {
        recordApplied(slot, layer, after);
      }
    }
  }

  if (managedUnsupported.value) {
    // A-69：managed 未来/非法版本全局 fail-closed（不依赖 access-policy）
    values.enabled = false;
    values.cloudEnabled = false;
    values.channelHostModel = false;
    values.channelOwnKey = false;
    values.channelAllowedProviders = [];
    sources.enabled = 'managed';
    sources.cloudEnabled = 'managed';
    sources.channelHostModel = 'managed';
    sources.channelOwnKey = 'managed';
    sources.channelAllowedProviders = 'managed';
  }

  return { values, sources, lockedByPolicy, diagnostics };
}

/** 项目级禁用：既支持 enabled=false，也支持 disablePaths 命中 */
export function isDisabledInProject(config: ResolvedConfig, cwd: string): boolean {
  if (!config.values.enabled) return true;
  const path = normalizePath(resolve(cwd));
  return config.values.disablePaths.some((pattern) => matchGlob(path, pattern) || matchGlob(`${path}/`, pattern));
}

export function tierFromString(value: string | undefined): Tier | undefined {
  return value === 'light' || value === 'standard' || value === 'deep' ? value : undefined;
}
