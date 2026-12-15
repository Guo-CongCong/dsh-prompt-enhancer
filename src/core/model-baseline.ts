/**
 * 模型基线登记：告诉诊断页「最近一次跑的基线是哪个模型」。
 *
 * 只放静态事实，不做 IO。每次真正跑完一轮质量/执行评测后再追加一条，
 * 新的在前；旧条目保留，方便对照「换模型后差异在哪」。
 */

export interface ModelBaseline {
  /** 评测通道：profile / direct / host */
  provider: string;
  /** 模型名，必须与报告 summary.model 一致 */
  model: string;
  /** 基线完成日期（YYYY-MM-DD） */
  at: string;
  /** 证据文件，相对仓库根 */
  source: string;
  /** 0.48：样本量与基线 P50（毫秒），仅用于诊断文案 */
  samples?: number;
  p50Ms?: number;
  /** 上一版基线；切换模型后仍可回退读取 */
  previous?: {
    provider: string;
    model: string;
    at: string;
    source: string;
  };
}

/** 新→旧。诊断页按当前 active 模型选第一条匹配项；没有匹配才取第一条。 */
export const MODEL_BASELINES: ModelBaseline[] = [
  {
    provider: 'profile',
    model: 'deepseek-v4-1-flash-261017',
    at: '2026-12-02',
    source:
      'qa/refine-30x-0.49-post-t3-deepseek.json + qa/refine-30x-0.49-post-t3-deepseek-run2.json + qa/refine-30x-0.49-post-t3-deepseek-run3.json',
    samples: 90,
    // T3 后 300 字 3×30 实测 P50 3,957ms、P90 4,497ms、max 5,072ms；
    // 这 90 条 judge 88/90（两条只差原始字符降幅 18.2%/19.8%），
    // 基线只登记延迟，不把 judge 结果包装成通过。
    p50Ms: 3_957,
  },
  {
    provider: 'profile',
    model: 'glm-5-2-260617',
    at: '2026-12-02',
    source: 'qa/refine-30x-0.49-stability.json + qa/refine-30x-0.49*.json',
    samples: 90,
    // 90 条实测 P50 5,991ms、P90 9,839ms；两条 25–27s 长尾把 P90 拉高，
    // 门禁只对 P50 设 8,000ms，长尾留给 per-model 超时 UI。
    p50Ms: 5_991,
  },
  {
    provider: 'profile',
    model: 'deepseek-v4-pro-ga-260813',
    at: '2026-12-02',
    source: 'qa/refine-30x-0.47-stability.json + qa/refine-30x-0.47*.json',
    samples: 90,
    p50Ms: 5_614,
  },
  {
    provider: 'profile',
    model: 'doubao-seed-2-1-pro-260915',
    at: '2026-12-01',
    source: 'qa/baseline-ark-0.42.md + eval/baseline-ark-0.42.json',
    previous: {
      provider: 'profile',
      model: 'kimi-k3',
      at: '2026-11-30',
      source: 'qa/spec-quality-profile-kimi-k3-0.33.0.json + qa/spec-exec-profile-kimi-k3-0.33.0.json',
    },
  },
  {
    provider: 'profile',
    model: 'doubao-seed-2-1-turbo-260628',
    at: '2026-12-01',
    source: 'qa/spec-quality-ark-turbo-0.42.json + qa/spec-exec-ark-turbo-0.42.json',
    previous: {
      provider: 'profile',
      model: 'doubao-seed-2-1-pro-260915',
      at: '2026-11-30',
      source: 'qa/spec-quality-ark-expand-0.41.json + qa/spec-exec-ark-0.41.json',
    },
  },
  {
    provider: 'profile',
    model: 'kimi-k3',
    at: '2026-11-30',
    source: 'qa/spec-quality-profile-kimi-k3-0.33.0.json + qa/spec-exec-profile-kimi-k3-0.33.0.json',
  },
  {
    provider: 'direct',
    model: 'kimi-k3.1-pro',
    at: '2026-11-27',
    source: 'qa/spec-quality-kimi31-0.30.0.json + qa/spec-exec-0.30.0-kimi31-t2.json',
  },
];

export type BaselineMatch = 'match' | 'mismatch' | 'untested';

export interface LatencyStats {
  sample: number;
  p50: number | null;
  p90: number | null;
  /** 最近一次有效耗时；样本不足时仍可给诊断页显示，避免“样本不足”把最近值也吞掉 */
  last: number | null;
  /** 低于该样本量不报 P50/P90，避免一条记录算出「P50 45s」 */
  minSample: number;
}

export const LATENCY_MIN_SAMPLE = 5;

/**
 * 诊断页的 P50 目标按模型分档：拿 turbo 的 9.3s 去对 pro 的 8.2s 会误判。
 * 未知模型不设目标，避免用统一阈值制造假红/假绿。
 */
export function latencyTargetP50(model: string | null | undefined): number | null {
  const name = normalizeModel(model);
  if (name.includes('doubao-seed-2-1-pro')) return 8_200;
  if (name.includes('doubao-seed-2-1-turbo')) return 10_000;
  if (name.includes('deepseek-v4-pro')) return 10_000;
  if (name.includes('deepseek-v4-1-flash')) return 8_000;
  if (name.includes('glm-5-2')) return 8_000;
  if (name.includes('kimi')) return 12_000;
  return null;
}


export function latestBaseline(baselines: ModelBaseline[] = MODEL_BASELINES): ModelBaseline | null {
  return baselines.length > 0 ? baselines[0] : null;
}

/** 0.48：只按模型精确匹配；未知模型返回 null，让诊断显示 untested 而不是拿最新基线误报 mismatch。 */
export function exactBaselineFor(
  currentModel: string | null | undefined,
  baselines: ModelBaseline[] = MODEL_BASELINES,
): ModelBaseline | null {
  const model = normalizeModel(currentModel);
  if (model.length === 0) return null;
  return baselines.find((baseline) => normalizeModel(baseline.model) === model) ?? null;
}

/** 当前模型优先匹配自己的基线；找不到再回退最新一条，绝不把 Kimi 基线冒充 Ark。 */
export function baselineFor(
  currentModel: string | null | undefined,
  baselines: ModelBaseline[] = MODEL_BASELINES,
): ModelBaseline | null {
  const model = normalizeModel(currentModel);
  if (model.length > 0) {
    const matched = baselines.find((baseline) => normalizeModel(baseline.model) === model);
    if (matched) return matched;
  }
  return latestBaseline(baselines);
}

function normalizeModel(value: string | null | undefined): string {
  return String(value ?? '').trim().toLowerCase();
}

/**
 * 当前模型与基线模型是否同一个。
 * 任一侧缺失都算「未测」，不能把空字符串当成匹配。
 */
export function baselineMatch(
  currentModel: string | null | undefined,
  baselineModel: string | null | undefined,
): BaselineMatch {
  const current = normalizeModel(currentModel);
  const baseline = normalizeModel(baselineModel);
  if (current.length === 0 || baseline.length === 0) return 'untested';
  return current === baseline ? 'match' : 'mismatch';
}

/** 与 quality 脚本同一套百分位口径：升序后取 ceil(p*n)-1。 */
function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index];
}

export function latencyStats(durations: number[], minSample = LATENCY_MIN_SAMPLE): LatencyStats {
  const values = durations.filter((value) => Number.isFinite(value) && value > 0);
  const last = values.length > 0 ? values[values.length - 1] : null;
  if (values.length < Math.max(1, minSample)) {
    return { sample: values.length, p50: null, p90: null, last, minSample };
  }
  return {
    sample: values.length,
    p50: percentile(values, 0.5),
    p90: percentile(values, 0.9),
    last,
    minSample,
  };
}
