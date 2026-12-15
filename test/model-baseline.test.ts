import test from 'node:test';
import assert from 'node:assert/strict';
import { baselineFor, baselineMatch, exactBaselineFor, latencyTargetP50, MODEL_BASELINES } from '../src/core/model-baseline.js';

test('模型基线：active 是 Ark 时读 Ark，切回 Kimi 仍读 Kimi', () => {
  const ark = baselineFor('doubao-seed-2-1-pro-260915');
  assert.equal(ark?.model, 'doubao-seed-2-1-pro-260915');
  assert.equal(ark?.at, '2026-12-01');
  assert.equal(ark?.previous?.model, 'kimi-k3');
  const kimi = baselineFor('kimi-k3');
  assert.equal(kimi?.model, 'kimi-k3');
  assert.notEqual(kimi?.model, MODEL_BASELINES[0]?.model);
});

test('模型基线：选中当前模型后 match，未知模型保持 untested', () => {
  assert.equal(baselineMatch('doubao-seed-2-1-pro-260915', exactBaselineFor('doubao-seed-2-1-pro-260915')?.model), 'match');
  assert.equal(baselineMatch('kimi-k3', exactBaselineFor('kimi-k3')?.model), 'match');
  assert.equal(baselineMatch('unknown-model', exactBaselineFor('unknown-model')?.model), 'untested');
  assert.equal(baselineMatch(null, exactBaselineFor(null)?.model), 'untested');
});

test('模型基线：DeepSeek Pro / Flash 各有 90 条基线，诊断不再回退到 Ark 误报 mismatch', () => {
  const deepseek = exactBaselineFor('deepseek-v4-pro-ga-260813');
  assert.equal(deepseek?.samples, 90);
  assert.equal(deepseek?.p50Ms, 5_614);
  assert.equal(baselineMatch('deepseek-v4-pro-ga-260813', deepseek?.model), 'match');
  const flash = exactBaselineFor('deepseek-v4-1-flash-261017');
  assert.equal(flash?.samples, 90);
  assert.equal(flash?.p50Ms, 3_957);
  assert.equal(baselineMatch('deepseek-v4-1-flash-261017', flash?.model), 'match');
  assert.equal(baselineMatch('unknown-model', exactBaselineFor('unknown-model')?.model), 'untested');
});

test('模型基线：GLM-5.2 的 0.49 90 条基线三态（match / untested / mismatch）', () => {
  const glm = exactBaselineFor('glm-5-2-260617');
  assert.equal(glm?.samples, 90);
  assert.equal(glm?.p50Ms, 5_991);
  assert.equal(baselineMatch('glm-5-2-260617', glm?.model), 'match');
  // 无基线不回退到别的模型：未知 / 未测模型一律 untested，不是 mismatch
  assert.equal(exactBaselineFor('doubao-seed-2-0-lite-260428'), null);
  assert.equal(baselineMatch('doubao-seed-2-0-lite-260428', null), 'untested');
  assert.equal(baselineMatch('glm-5-2-260617', 'deepseek-v4-pro-ga-260813'), 'mismatch');
  assert.equal(latencyTargetP50('glm-5-2-260617'), 8_000);
});

test('延迟目标按模型拆分：turbo 9.3s 在 turbo 目标内、在 pro 目标外', () => {
  assert.equal(latencyTargetP50('doubao-seed-2-1-pro-260915'), 8_200);
  assert.equal(latencyTargetP50('doubao-seed-2-1-turbo-260628'), 10_000);
  assert.equal(latencyTargetP50('kimi-k3'), 12_000);
  assert.equal(latencyTargetP50('deepseek-v4-pro-ga-260813'), 10_000);
  assert.equal(latencyTargetP50('deepseek-v4-1-flash-261017'), 8_000);
  assert.equal(latencyTargetP50('glm-5-2-260617'), 8_000);
  assert.equal(latencyTargetP50('unknown-model'), null);
  assert.equal(9_332 <= latencyTargetP50('doubao-seed-2-1-turbo-260628')!, true);
  assert.equal(9_332 <= latencyTargetP50('doubao-seed-2-1-pro-260915')!, false);
});
