/**
 * 小样本命中率的 Wilson 95% 下限。
 *
 * 10/10 的点估计是 100%，但 95% 下限只有约 72%，不能拿来支撑「确定性」。
 * 30 次全中时下限约 88.6%，才够 80% 的验收线。只用纯函数，评测报告与单测共用。
 */
export interface WilsonInterval {
  lower: number;
  upper: number;
  center: number;
}

const Z_95 = 1.959963984540054;

export function wilsonInterval(hits: number, samples: number, z = Z_95): WilsonInterval {
  const n = Math.max(0, Math.floor(samples));
  const k = Math.min(n, Math.max(0, Math.floor(hits)));
  if (n === 0) return { lower: 0, upper: 1, center: 0 };
  const p = k / n;
  const z2 = z * z;
  const denominator = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denominator;
  const margin = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denominator;
  return {
    lower: Math.max(0, Math.min(1, center - margin)),
    upper: Math.max(0, Math.min(1, center + margin)),
    center,
  };
}

export function wilsonLowerBound(hits: number, samples: number, z = Z_95): number {
  return wilsonInterval(hits, samples, z).lower;
}

/** 意图×档位×路由的只增计数；key 固定三段，面板与验收脚本都可直接读。 */
export function bumpIntentDistribution(
  current: Record<string, number> | undefined,
  intent: string,
  tier: string,
  route: string,
  delta = 1,
): Record<string, number> {
  const next = { ...(current ?? {}) };
  const key = `${intent || 'unknown'}|${tier || 'unknown'}|${route || 'none'}`;
  next[key] = (next[key] ?? 0) + Math.max(0, Math.floor(delta));
  return next;
}
