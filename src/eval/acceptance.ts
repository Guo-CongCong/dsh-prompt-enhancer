import type { IntentKind, Tier } from '../types.js';

export type GateStatus = 'pass' | 'fail' | 'not_run' | 'blocked' | 'stale';
export type GateKind = 'offline' | 'live';

export interface AcceptanceGateResult {
  id: string;
  kind: GateKind;
  required: boolean;
  status: GateStatus;
  detail?: string;
}

export interface AcceptanceDecision {
  decision: 'go' | 'conditional' | 'no_go';
  unverified: string[];
  reasons: string[];
}

/**
 * 发版裁决只认四件事：离线必需 gate 是否全过、live 是否有产品失败、
 * 证据是否 stale、未验证项是否非空。模型额度不是代码缺陷，不能写 NOT_READY；
 * 也不能把 blocked 说成 pass。
 */
export function decideAcceptance(gates: AcceptanceGateResult[]): AcceptanceDecision {
  const reasons: string[] = [];
  const stale = gates.filter((gate) => gate.status === 'stale');
  if (stale.length > 0) {
    reasons.push(`证据 stale：${stale.map((gate) => gate.id).join('、')}`);
    return { decision: 'no_go', unverified: gates.filter((gate) => gate.status !== 'pass').map((gate) => gate.id), reasons };
  }

  const offline = gates.filter((gate) => gate.kind === 'offline');
  const live = gates.filter((gate) => gate.kind === 'live');
  const offlineFail = offline.filter((gate) => gate.required && gate.status !== 'pass');
  if (offlineFail.length > 0) {
    reasons.push(`离线必需 gate 未过：${offlineFail.map((gate) => `${gate.id}=${gate.status}`).join('、')}`);
    return { decision: 'no_go', unverified: gates.filter((gate) => gate.status !== 'pass').map((gate) => gate.id), reasons };
  }

  const liveFail = live.filter((gate) => gate.status === 'fail');
  if (liveFail.length > 0) {
    reasons.push(`live 产品失败：${liveFail.map((gate) => gate.id).join('、')}`);
    return { decision: 'no_go', unverified: gates.filter((gate) => gate.status !== 'pass').map((gate) => gate.id), reasons };
  }

  const unverified = gates.filter((gate) => gate.status !== 'pass').map((gate) => gate.id);
  if (unverified.length === 0) {
    return { decision: 'go', unverified: [], reasons: ['全部 gate 通过'] };
  }

  const onlyExternalBlocked = live.every((gate) => gate.status === 'pass' || gate.status === 'blocked' || gate.status === 'not_run');
  if (onlyExternalBlocked && unverified.length > 0) {
    reasons.push(`离线 gate 全过；外部阻断 ${unverified.length} 项：${unverified.join('、')}`);
    return { decision: 'conditional', unverified, reasons };
  }

  reasons.push(`未验证项不能归为外部阻断：${unverified.join('、')}`);
  return { decision: 'no_go', unverified, reasons };
}

export interface PreflightInput {
  reachable: boolean;
  stateOk: boolean;
  activeProvider: string | null;
  hasApiKey: boolean;
  testOk?: boolean | null;
  testError?: string | null;
}

export interface PreflightResult {
  status: 'model_ok' | 'model_unavailable' | 'no_model' | 'no_host';
  detail: string;
}

/** 模型额度探测的纯归口：不进 live 采样，只决定是否需要跑真机。 */
export function classifyPreflight(input: PreflightInput): PreflightResult {
  if (!input.reachable || !input.stateOk) {
    return { status: 'no_host', detail: input.reachable ? 'state 不可读' : '宿主不可达' };
  }
  if (!input.activeProvider || !input.hasApiKey) {
    return {
      status: 'no_model',
      detail: input.activeProvider ? '当前配置没有 API key' : '没有 active provider',
    };
  }
  if (input.testOk === true) {
    return { status: 'model_ok', detail: `${input.activeProvider} 探测成功` };
  }
  return {
    status: 'model_unavailable',
    detail: input.testError || (input.testOk === false ? 'provider 探测失败' : 'provider 未探测'),
  };
}

/** 时间戳比较：证据必须不早于最新源码/清单，否则就是换了代码还在用旧结论。 */
export function isEvidenceFresh(evidenceMtimeMs: number, newestSourceMtimeMs: number): boolean {
  return Number.isFinite(evidenceMtimeMs) && evidenceMtimeMs >= newestSourceMtimeMs;
}

export interface DistributionCounts {
  [key: string]: number;
}

/** intent×tier×route 的 key 只含枚举，便于验收和诊断稳定断言。 */
export function distributionKey(intent: IntentKind | string, tier: Tier | string, route: string): string {
  return `${intent || 'unknown'}|${tier || 'unknown'}|${route || 'none'}`;
}
