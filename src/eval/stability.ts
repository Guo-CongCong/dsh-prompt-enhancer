/**
 * 0.49：30×N 稳定性汇总的真值。
 *
 * 0.48 的汇总直接读每轮 `data.pass`，而 refine-cap 的 `pass` 只判字数/锚点，
 * 不判 provider 与模型；额度耗尽后 local-template 的 6ms/292 字被算成 30/30 全绿。
 * 这里把 `evaluateMatrixRow` 作为唯一入口：只有 provider=profile 且 model 与
 * 请求 ID 完全一致的行才计入 validSamples，local-template / 空模型 / 额度 / 超时
 * 一律 invalid，并按 blockedReasons 计数。
 *
 * hitRate / judgeRate / anchorMin / 字数分位只基于 validSamples 计算，分母固定为
 * 本轮样本数：invalid 样本不会因为被剔除而抬高通过率。
 */

import { evaluateMatrixRow } from './model-matrix.js';

export interface StabilitySampleRow {
  provider?: string | null;
  model?: string | null;
  code?: string | null;
  error?: string | null;
  pass?: boolean;
  hit?: boolean;
  capRespected?: boolean | null;
  anchorCoverage?: number;
  criticalAnchorCoverage?: number;
  measuredChars?: number;
  durationMs?: number;
}

export interface StabilityRunInput {
  samples: number;
  capChars?: number;
  requestedModel?: string | null;
  rows: StabilitySampleRow[];
}

export interface StabilityGateOptions {
  /** 被请求的模型 ID；必须与行内 model 完全一致才计入 */
  requestedModel: string;
  /** 每轮应有的样本数（默认取该轮 samples） */
  samples?: number;
  /** 字数硬上限；P90 与 max 都必须压在该值内 */
  capChars?: number;
  /** 命中率门槛，默认 0.9 */
  minHitRate?: number;
  /** 锚点覆盖下限，默认 0.8 */
  minAnchor?: number;
}

export interface StabilityRunSummary {
  samples: number;
  validSamples: number;
  invalidSamples: number;
  blockedReasons: Record<string, number>;
  hits: number;
  hitRate: number;
  judgeHits: number;
  judgeRate: number;
  anchorMin: number | null;
  criticalAnchorMin: number | null;
  measuredP50: number | null;
  measuredP90: number | null;
  measuredMax: number | null;
  models: string[];
  pass: boolean;
}

const DEFAULT_MIN_HIT_RATE = 0.9;
const DEFAULT_MIN_ANCHOR = 0.8;

function percentile(values: number[], ratio: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(ratio * sorted.length) - 1));
  return sorted[index];
}

/**
 * 判定一轮 30 条。
 *
 * `pass` 是「这一轮能不能当证据」：样本必须满额且全部 valid，命中率/锚点/字数
 * 全部门槛通过。任何一条 local-template 都会让 validSamples < samples，直接 false。
 */
export function summarizeStabilityRun(
  run: StabilityRunInput,
  options: StabilityGateOptions,
): StabilityRunSummary {
  const requested = String(options.requestedModel ?? '').trim();
  const capChars = Number.isFinite(options.capChars) ? Number(options.capChars) : Number(run.capChars ?? 0);
  const samples = Math.max(0, Math.floor(options.samples ?? run.samples ?? run.rows.length));
  const minHitRate = Number.isFinite(options.minHitRate) ? Number(options.minHitRate) : DEFAULT_MIN_HIT_RATE;
  const minAnchor = Number.isFinite(options.minAnchor) ? Number(options.minAnchor) : DEFAULT_MIN_ANCHOR;

  const blockedReasons: Record<string, number> = {};
  const validRows: StabilitySampleRow[] = [];
  for (const row of run.rows) {
    // 0.49 修正：这里只判「这一行是不是请求模型真的产出的」，不掺质量。
    // evaluateMatrixRow 的 modelPass 默认还要求 row.pass !== false；若照搬，
    // 判分失败的行会被当成 invalid 从分母里消失，anchorMin 只剩通过行，
    // 又是 0.48 假绿的另一种写法。质量由 judgeRate 单独统计。
    const verdict = evaluateMatrixRow({
      requestedModel: requested,
      provider: row.provider,
      model: row.model,
      code: row.code,
      error: row.error,
      pass: true,
    });
    if (verdict.modelPass) {
      validRows.push(row);
      continue;
    }
    const reason = verdict.blockedReason ?? 'invalid';
    blockedReasons[reason] = (blockedReasons[reason] ?? 0) + 1;
  }

  const validSamples = validRows.length;
  const invalidSamples = Math.max(0, run.rows.length - validSamples);
  const hits = validRows.filter((row) => row.hit === true).length;
  const judgeHits = validRows.filter((row) => row.pass === true).length;
  const anchors = validRows
    .map((row) => row.anchorCoverage)
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
  const critical = validRows
    .map((row) => row.criticalAnchorCoverage)
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
  const lengths = validRows
    .map((row) => row.measuredChars)
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));

  const denominator = samples > 0 ? samples : 0;
  const hitRate = denominator > 0 ? hits / denominator : 0;
  const judgeRate = denominator > 0 ? judgeHits / denominator : 0;
  const anchorMin = anchors.length > 0 ? Math.min(...anchors) : null;
  const criticalAnchorMin = critical.length > 0 ? Math.min(...critical) : null;
  const measuredP90 = percentile(lengths, 0.9);
  const measuredMax = lengths.length > 0 ? Math.max(...lengths) : null;
  const models = [...new Set(validRows.map((row) => String(row.model ?? '').trim()).filter((model) => model.length > 0))];

  const capOk =
    capChars > 0 &&
    measuredP90 !== null &&
    measuredMax !== null &&
    measuredP90 <= capChars &&
    measuredMax <= capChars;
  const pass =
    samples > 0 &&
    validSamples === samples &&
    hitRate >= minHitRate &&
    judgeRate >= 1 &&
    anchorMin !== null &&
    anchorMin >= minAnchor &&
    capOk;

  return {
    samples,
    validSamples,
    invalidSamples,
    blockedReasons,
    hits,
    hitRate,
    judgeHits,
    judgeRate,
    anchorMin,
    criticalAnchorMin,
    measuredP50: percentile(lengths, 0.5),
    measuredP90,
    measuredMax,
    models,
    pass,
  };
}

export interface StabilityReportInput {
  runs: Array<{ file: string; run: StabilityRunInput }>;
  /** 期望跑满的轮数；缺轮直接判不稳定 */
  expectedRuns?: number;
  options: StabilityGateOptions;
}

export interface StabilityReport {
  requestedModel: string;
  capChars: number;
  samples: number;
  runs: Array<{ file: string } & StabilityRunSummary>;
  validSamples: number;
  invalidSamples: number;
  blockedReasons: Record<string, number>;
  hitRate: number;
  judgeRate: number;
  anchorMin: number | null;
  measuredP90: number | null;
  measuredMax: number | null;
  models: string[];
  stable: boolean;
}

/** 跨轮汇总：stable 要求轮数齐、每轮满额且通过，任何一轮出现 invalid 都是 false。 */
export function summarizeStabilityReport(input: StabilityReportInput): StabilityReport {
  const expectedRuns = Math.max(1, Math.floor(input.expectedRuns ?? input.runs.length));
  const summaries = input.runs.map(({ file, run }) => ({
    file,
    ...summarizeStabilityRun(run, input.options),
  }));
  const capChars = Number(input.options.capChars ?? input.runs[0]?.run.capChars ?? 0);
  const samples = Math.max(0, Math.floor(input.options.samples ?? input.runs[0]?.run.samples ?? 0));

  const blockedReasons: Record<string, number> = {};
  for (const summary of summaries) {
    for (const [reason, count] of Object.entries(summary.blockedReasons)) {
      blockedReasons[reason] = (blockedReasons[reason] ?? 0) + count;
    }
  }
  const totalValid = summaries.reduce((sum, item) => sum + item.validSamples, 0);
  const totalInvalid = summaries.reduce((sum, item) => sum + item.invalidSamples, 0);
  const totalHits = summaries.reduce((sum, item) => sum + item.hits, 0);
  const totalJudge = summaries.reduce((sum, item) => sum + item.judgeHits, 0);
  const totalSamples = samples * expectedRuns;
  const anchors = summaries
    .map((item) => item.anchorMin)
    .filter((value): value is number => typeof value === 'number');
  const p90s = summaries
    .map((item) => item.measuredP90)
    .filter((value): value is number => typeof value === 'number');
  const maxes = summaries
    .map((item) => item.measuredMax)
    .filter((value): value is number => typeof value === 'number');

  return {
    requestedModel: input.options.requestedModel,
    capChars,
    samples: totalSamples,
    runs: summaries,
    validSamples: totalValid,
    invalidSamples: totalInvalid,
    blockedReasons,
    hitRate: totalSamples > 0 ? totalHits / totalSamples : 0,
    judgeRate: totalSamples > 0 ? totalJudge / totalSamples : 0,
    anchorMin: anchors.length > 0 ? Math.min(...anchors) : null,
    measuredP90: p90s.length > 0 ? Math.max(...p90s) : null,
    measuredMax: maxes.length > 0 ? Math.max(...maxes) : null,
    models: [...new Set(summaries.flatMap((item) => item.models))],
    stable: summaries.length === expectedRuns && summaries.every((item) => item.pass),
  };
}
