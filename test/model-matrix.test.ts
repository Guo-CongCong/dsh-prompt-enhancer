import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateMatrixRow } from '../src/eval/model-matrix.js';

test('矩阵真值：local-template 不算模型通过', () => {
  const verdict = evaluateMatrixRow({ requestedModel: 'glm-5-2-260617', provider: 'local-template', model: null, pass: true });
  assert.equal(verdict.modelPass, false);
  assert.equal(verdict.blockedReason, 'local-template');
});

test('矩阵真值：provider=profile 但 model 为空不算通过', () => {
  const verdict = evaluateMatrixRow({ requestedModel: 'm', provider: 'profile', model: '', pass: true });
  assert.equal(verdict.modelPass, false);
  assert.equal(verdict.blockedReason, 'empty-model');
});

test('矩阵真值：model_not_found 标 blocked', () => {
  const verdict = evaluateMatrixRow({ requestedModel: 'glm-5-2', provider: 'profile', model: 'glm-5-2', code: 'MODEL_NOT_FOUND' });
  assert.equal(verdict.modelPass, false);
  assert.equal(verdict.blockedReason, 'model-not-found');
});

test('矩阵真值：正确完整 ID 且 provider=profile 才算通过', () => {
  const verdict = evaluateMatrixRow({ requestedModel: 'glm-5-2-260617', provider: 'profile', model: 'glm-5-2-260617', pass: true });
  assert.equal(verdict.modelPass, true);
  assert.equal(verdict.blockedReason, null);
});

test('0.51 矩阵真值：压缩阶段 quota 失败不算模型样本，单独记 quota', () => {
  const verdict = evaluateMatrixRow({
    requestedModel: 'glm-5-3-flash-260828',
    provider: 'profile',
    model: 'glm-5-3-flash-260828',
    code: 'QUOTA_EXCEEDED',
  });
  assert.equal(verdict.modelPass, false);
  assert.equal(verdict.blockedReason, 'quota');
});

test('0.51 矩阵真值：压缩通道不可用同样不算模型质量样本', () => {
  const verdict = evaluateMatrixRow({
    requestedModel: 'glm-5-3-flash-260828',
    provider: 'profile',
    model: 'glm-5-3-flash-260828',
    code: 'COMPRESS_CHANNEL_UNAVAILABLE',
  });
  assert.equal(verdict.modelPass, false);
  assert.equal(verdict.blockedReason, 'quota');
});
