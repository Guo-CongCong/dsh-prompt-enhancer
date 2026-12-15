import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeStabilityReport, summarizeStabilityRun } from '../src/eval/stability.js';

const MODEL = 'glm-5-2-260617';

function row(overrides: Record<string, unknown> = {}) {
  return {
    provider: 'profile',
    model: MODEL,
    pass: true,
    hit: true,
    capRespected: true,
    anchorCoverage: 0.95,
    criticalAnchorCoverage: 0.95,
    measuredChars: 292,
    ...overrides,
  };
}

function localTemplate() {
  return {
    provider: 'local-template',
    model: null,
    pass: true,
    hit: true,
    capRespected: true,
    anchorCoverage: 1,
    criticalAnchorCoverage: 1,
    measuredChars: 292,
  };
}

test('30×3 门禁：30 条全 local-template → validSamples=0、stable=false', () => {
  const rows = Array.from({ length: 30 }, () => localTemplate());
  const summary = summarizeStabilityRun(
    { samples: 30, capChars: 300, rows },
    { requestedModel: MODEL, samples: 30, capChars: 300 },
  );
  assert.equal(summary.validSamples, 0);
  assert.equal(summary.invalidSamples, 30);
  assert.equal(summary.blockedReasons['local-template'], 30);
  assert.equal(summary.hitRate, 0);
  assert.equal(summary.anchorMin, null);
  assert.equal(summary.pass, false);

  const report = summarizeStabilityReport({
    runs: [1, 2, 3].map((index) => ({
      file: `run${index}.json`,
      run: { samples: 30, capChars: 300, rows: Array.from({ length: 30 }, () => localTemplate()) },
    })),
    expectedRuns: 3,
    options: { requestedModel: MODEL, samples: 30, capChars: 300 },
  });
  assert.equal(report.validSamples, 0);
  assert.equal(report.invalidSamples, 90);
  assert.equal(report.blockedReasons['local-template'], 90);
  assert.equal(report.stable, false);
  assert.deepEqual(report.models, []);
});

test('30×3 门禁：30 条全 profile + 模型匹配 + pass → validSamples=30、stable=true', () => {
  const rows = Array.from({ length: 30 }, () => row());
  const summary = summarizeStabilityRun(
    { samples: 30, capChars: 300, rows },
    { requestedModel: MODEL, samples: 30, capChars: 300 },
  );
  assert.equal(summary.validSamples, 30);
  assert.equal(summary.invalidSamples, 0);
  assert.equal(summary.hitRate, 1);
  assert.equal(summary.judgeRate, 1);
  assert.equal(summary.anchorMin, 0.95);
  assert.equal(summary.pass, true);

  const report = summarizeStabilityReport({
    runs: [1, 2, 3].map((index) => ({
      file: `run${index}.json`,
      run: { samples: 30, capChars: 300, rows: Array.from({ length: 30 }, () => row()) },
    })),
    expectedRuns: 3,
    options: { requestedModel: MODEL, samples: 30, capChars: 300 },
  });
  assert.equal(report.validSamples, 90);
  assert.equal(report.invalidSamples, 0);
  assert.equal(report.stable, true);
  assert.deepEqual(report.models, [MODEL]);
});

test('30×3 门禁：15 真 15 local-template → validSamples=15、stable=false', () => {
  const rows = [
    ...Array.from({ length: 15 }, () => row()),
    ...Array.from({ length: 15 }, () => localTemplate()),
  ];
  const summary = summarizeStabilityRun(
    { samples: 30, capChars: 300, rows },
    { requestedModel: MODEL, samples: 30, capChars: 300 },
  );
  assert.equal(summary.validSamples, 15);
  assert.equal(summary.invalidSamples, 15);
  assert.equal(summary.blockedReasons['local-template'], 15);
  // 分母固定 30：剔掉 15 条 invalid 不能把命中率算成 100%
  assert.equal(summary.hitRate, 0.5);
  assert.equal(summary.pass, false);
});

test('30×3 门禁：profile 但 model 不匹配 → model-mismatch，不计 valid', () => {
  const summary = summarizeStabilityRun(
    { samples: 2, capChars: 300, rows: [row({ model: 'glm-5-2' }), row()] },
    { requestedModel: MODEL, samples: 2, capChars: 300 },
  );
  assert.equal(summary.validSamples, 1);
  assert.equal(summary.invalidSamples, 1);
  assert.equal(summary.blockedReasons['model-mismatch'], 1);
  assert.equal(summary.pass, false);
  assert.deepEqual(summary.models, [MODEL]);
});

test('30×3 门禁：valid 样本超字数上限也算不过', () => {
  const rows = Array.from({ length: 30 }, () => row({ measuredChars: 301 }));
  const summary = summarizeStabilityRun(
    { samples: 30, capChars: 300, rows },
    { requestedModel: MODEL, samples: 30, capChars: 300 },
  );
  assert.equal(summary.validSamples, 30);
  assert.equal(summary.measuredMax, 301);
  assert.equal(summary.pass, false);
});

test('30×3 门禁：判分失败但由请求模型产出的行仍计入 valid，不能靠剔除抬高 anchorMin', () => {
  const rows = [
    ...Array.from({ length: 29 }, () => row()),
    row({ pass: false, anchorCoverage: 0.68, criticalAnchorCoverage: 0.68, measuredChars: 80 }),
  ];
  const summary = summarizeStabilityRun(
    { samples: 30, capChars: 300, rows },
    { requestedModel: MODEL, samples: 30, capChars: 300 },
  );
  assert.equal(summary.validSamples, 30);
  assert.equal(summary.invalidSamples, 0);
  assert.equal(summary.judgeHits, 29);
  assert.equal(summary.anchorMin, 0.68);
  assert.equal(summary.pass, false);
});
