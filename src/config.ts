import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type {
  ChannelOrder,
  CloudMode,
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
import { matchGlob, normalizePath } from './core/text.js';
import { DEFAULT_ROUTING, isIntentKind, isRouteMode } from './core/route.js';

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
  const parse = (path: string | null): RawConfig | undefined => {
    if (!path) return undefined;
    const content = read(path);
    if (!content) return undefined;
    try {
      const parsed: unknown = JSON.parse(content);
      return isRecord(parsed) ? (parsed as RawConfig) : undefined;
    } catch {
      return undefined;
    }
  };

  const userPath = env.DSH_PROMPT_ENHANCER_USER_CONFIG ?? join(home, '.dsh', 'prompt-enhancer.json');
  const managedPath = env.DSH_PROMPT_ENHANCER_MANAGED_CONFIG ?? join(home, '.dsh', 'prompt-enhancer.managed.json');
  const projectPath = findProjectConfig(options.cwd, read);

  return {
    profile: options.profile,
    user: parse(userPath),
    project: parse(projectPath),
    managed: parse(managedPath),
    cwd: options.cwd,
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
): void {
  if (value === undefined) return;
  switch (key) {
    case 'defaultTier': {
      const tier = asTier(value);
      if (!tier) return;
      values.defaultTier = tier;
      break;
    }
    case 'disablePaths': {
      const list = asStringArray(value);
      if (!list) return;
      values.disablePaths = list.map(normalizePath);
      break;
    }
    case 'channelAllowedProviders': {
      const list = asStringArray(value);
      if (!list) return;
      values.channelAllowedProviders = [...new Set(list.map((item) => item.trim()).filter((item) => item.length > 0))];
      break;
    }
    case 'persistencePath':
    case 'auditPath': {
      const str = asString(value);
      if (str === undefined) return;
      values[key] = str;
      break;
    }
    case 'style': {
      const style = asStyle(value);
      if (!style) return;
      values.style = style;
      break;
    }
    case 'interactionMode': {
      const mode = asInteractionMode(value);
      if (!mode) return;
      values.interactionMode = mode;
      break;
    }
    case 'cloudMode': {
      const mode = asCloudMode(value);
      if (!mode) return;
      values.cloudMode = mode;
      break;
    }
    case 'channelOrder': {
      const order = asChannelOrder(value);
      if (!order) return;
      values.channelOrder = order;
      break;
    }
    case 'fallbackPolicy': {
      const policy = asFallbackPolicy(value);
      if (!policy) return;
      values.fallbackPolicy = policy;
      break;
    }
    case 'injectCoverage': {
      const coverage = asInjectCoverage(value);
      if (!coverage) return;
      values.injectCoverage = coverage;
      break;
    }
    case 'cloudRetry': {
      const num = asNumber(value);
      if (num === undefined || num < 0 || num > 3) return;
      values.cloudRetry = Math.round(num);
      break;
    }
    case 'cloudModel':
    case 'cloudSlotsModel':
    case 'cloudRewriteModel':
    case 'slashCommand': {
      const str = asString(value);
      if (!str) return;
      values[key] = str;
      break;
    }
    case 'maxInputChars':
    case 'maxOutputChars':
    case 'cloudTimeoutMs': {
      const num = asNumber(value);
      if (num === undefined || num <= 0) return;
      values[key] = Math.round(num);
      break;
    }
    default: {
      const bool = asBoolean(value);
      if (bool === undefined) return;
      (values as unknown as Record<string, unknown>)[key] = bool;
    }
  }
  sources[key] = layer;
}

/** 合并顺序：defaults < profile < user < project < managed */
export function resolveConfig(layers: ConfigLayers): ResolvedConfig {
  const values: EffectiveConfig = {
    ...DEFAULTS,
    disablePaths: [...DEFAULTS.disablePaths],
    cloudRouting: { ...DEFAULTS.cloudRouting },
    channelAllowedProviders: [...DEFAULTS.channelAllowedProviders],
  };
  const sources: Record<string, ConfigLayerName> = {};
  const lockedByPolicy: string[] = [];

  for (const layer of LAYER_ORDER) {
    if (layer === 'defaults') continue;
    const flat = flattenConfig(layers[layer]);
    for (const [dotted, value] of Object.entries(flat)) {
      // cloud.routing.<intent> 是动态键，按前缀解析而不是查静态表
      if (dotted.startsWith('cloud.routing.')) {
        const intent = dotted.slice('cloud.routing.'.length);
        if (!isIntentKind(intent) || !isRouteMode(value)) continue;
        values.cloudRouting[intent as IntentKind] = value as RouteMode;
        sources.cloudRouting = layer;
        if (layer === 'managed') lockedByPolicy.push(dotted);
        continue;
      }
      const key = KEY_MAP[dotted];
      if (!key) continue;
      setValue(values, sources, key, value, layer);
      if (layer === 'managed') lockedByPolicy.push(dotted);
    }
  }

  return { values, sources, lockedByPolicy };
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
