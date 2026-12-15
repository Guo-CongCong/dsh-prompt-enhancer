import type { IntentKind, ResolvedConfig, RouteDecision, RouteMode, Tier } from '../types.js';

/**
 * 默认意图路由，来自真实模型评测（eval/analysis.md）的成对盲评结果：
 * - code_debug：rewrite 对 slots 5:0 完胜，是唯一明确适合全文改写的领域；
 * - 其余领域 slots 均胜出或持平，且回退率更低、事实保真更好；
 * - general_qa / chat：盲评全部平局，不值得付 7 秒延迟与调用成本，直接本地。
 *
 * 注意这不等于“2 成 rewrite 3 成 slots”的固定比例——比例是评测的副产品，
 * 意图映射才是可解释、可回归的策略。
 */
export const DEFAULT_ROUTING: Record<IntentKind, RouteMode> = {
  code_debug: 'rewrite',
  code_change: 'slots',
  writing: 'slots',
  analysis: 'slots',
  research: 'slots',
  translation: 'slots',
  general_qa: 'local',
  chat: 'local',
};

export const ROUTE_MODES: RouteMode[] = ['rewrite', 'slots', 'local'];

export const INTENT_KINDS: IntentKind[] = [
  'chat',
  'code_debug',
  'code_change',
  'writing',
  'analysis',
  'translation',
  'research',
  'general_qa',
];

export function isRouteMode(value: unknown): value is RouteMode {
  return value === 'rewrite' || value === 'slots' || value === 'local';
}

export function isIntentKind(value: string): value is IntentKind {
  return (INTENT_KINDS as string[]).includes(value);
}

/**
 * 解析一条提交该走哪条云路径。顺序即优先级：
 * 1. sections 风格必须全文改写（槽位装配会破坏四段结构）；
 * 2. 轻改档一律本地（评测未覆盖，且用户明确要求“只改一点”）；
 * 3. 显式配置的 cloud.mode 覆盖自动路由（rewrite / slots 为旧行为，保持兼容）；
 * 4. 自动模式按意图查表。
 */
export function resolveRoute(intent: IntentKind, config: ResolvedConfig, tier: Tier): RouteDecision {
  const values = config.values;

  if (values.style === 'sections') {
    return { intent, mode: 'rewrite', reason: 'style_sections' };
  }
  if (tier === 'light') {
    return { intent, mode: 'local', reason: 'tier_light' };
  }
  if (values.cloudMode === 'rewrite' || values.cloudMode === 'slots') {
    return { intent, mode: values.cloudMode, reason: 'explicit_config' };
  }

  const mapped = values.cloudRouting[intent];
  if (isRouteMode(mapped)) {
    return { intent, mode: mapped, reason: 'intent_table' };
  }
  // 表里没配的意图走 slots：它的事实保真与回退率更稳，是更安全的默认
  return { intent, mode: 'slots', reason: 'fallback_slots' };
}

/** 路由对应的模型：slots 只需填槽位，允许用更快的模型压延迟 */
export function modelForRoute(mode: RouteMode, config: ResolvedConfig): string {
  const values = config.values;
  if (mode === 'slots' && values.cloudSlotsModel) return values.cloudSlotsModel;
  if (mode === 'rewrite' && values.cloudRewriteModel) return values.cloudRewriteModel;
  return values.cloudModel;
}
