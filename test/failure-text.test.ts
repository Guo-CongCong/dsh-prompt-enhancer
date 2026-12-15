import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFailureReport, explainFailure, failureCode, isRetryableFailureCode } from '../src/core/failure-text.js';

test('方舟 ModelNotOpen：HTTP_404 不能吃掉模型未开通业务码', () => {
  const message = 'HTTP_404:{"error":{"code":"ModelNotOpen","message":"model is not open"}}';
  assert.equal(failureCode(message), 'MODEL_NOT_OPEN');
  assert.deepEqual(explainFailure('MODEL_NOT_OPEN', message), {
    primary: 'model_not_open',
    label: '模型未开通',
    action: '确认模型已开通；Ark 用户去方舟控制台',
  });
});

test('方舟 InvalidEndpointOrModel：映射为模型或接入点不存在', () => {
  const message = 'HTTP_429:{"error":{"code":"InvalidEndpointOrModel.NotFound"},"message":"rate limit"}';
  assert.equal(failureCode(message), 'MODEL_NOT_FOUND');
  assert.deepEqual(explainFailure('MODEL_NOT_FOUND', message), {
    primary: 'model_not_found',
    label: '模型或接入点不存在',
    action: '检查模型名或接入点',
  });
});

test('普通 HTTP_404 没有业务码时仍是 unknown，不误报模型未开通', () => {
  assert.equal(failureCode('HTTP_404'), 'HTTP_404');
  assert.deepEqual(explainFailure('HTTP_404'), {
    primary: 'unknown',
    label: '调用失败',
    action: '重试或换通道',
  });
});

test('模型未开通英文文案可直接展示', () => {
  assert.deepEqual(explainFailure('MODEL_NOT_OPEN', '', 'en'), {
    primary: 'model_not_open',
    label: 'Model not activated',
    action: 'Check model activation; Ark users open it in the Ark console',
  });
});

test('池内失败归因：有额度上限时优先报额度，不被前一个余额错误盖掉', () => {
  const report = buildFailureReport(
    [
      { name: '主模型', code: 'HTTP_402', hint: '余额不足', detail: 'insufficient balance' },
      { name: '备用模型', code: 'QUOTA_EXCEEDED', hint: '额度上限', detail: 'SetLimitExceeded' },
    ],
    'zh',
    { poolExhausted: true, retryAt: '2026-12-01T10:30:00.000Z' },
  );
  assert.equal(report?.primary, 'quota');
  assert.equal(report?.poolExhausted, true);
  assert.equal(report?.retryAt, '2026-12-01T10:30:00.000Z');
});

test('方舟 SetLimitExceeded：HTTP_429 归额度上限，不冒充普通限流', () => {
  const message =
    'HTTP_429:{"error":{"code":"SetLimitExceeded","message":"Safe Experience Mode usage limit reached"}}';
  assert.equal(failureCode(message), 'QUOTA_EXCEEDED');
  assert.deepEqual(explainFailure('QUOTA_EXCEEDED', message), {
    primary: 'quota',
    label: '额度上限',
    action: '切换模型或额度恢复后重试',
  });
  assert.deepEqual(explainFailure('QUOTA_EXCEEDED', message, 'en'), {
    primary: 'quota',
    label: 'Quota exceeded',
    action: 'Switch models or retry after quota resets',
  });
});

test('额度错误不重试，普通 429 与 5xx 仍按原策略重试', () => {
  assert.equal(isRetryableFailureCode('QUOTA_EXCEEDED', 'SetLimitExceeded'), false);
  assert.equal(isRetryableFailureCode('HTTP_429', 'rate limit'), true);
  assert.equal(isRetryableFailureCode('HTTP_503', 'upstream unavailable'), true);
  assert.equal(isRetryableFailureCode('HTTP_401', 'unauthorized'), false);
});

test('BYOK 402：Insufficient Balance 归余额不足，不重试', () => {
  const message = 'HTTP_402:{"error":{"message":"Insufficient Balance","type":"insufficient_quota"}}';
  assert.equal(failureCode(message), 'HTTP_402');
  assert.deepEqual(explainFailure('HTTP_402', message), {
    primary: 'balance',
    label: '模型余额不足',
    action: '充值或切换到其他配置',
  });
  assert.equal(isRetryableFailureCode('HTTP_402', message), false);
});

test('BYOK 401：invalid_api_key 归 key 无效，不重试', () => {
  const message = 'HTTP_401:{"error":{"message":"Invalid API key","code":"invalid_api_key"}}';
  assert.equal(failureCode(message), 'HTTP_401');
  assert.deepEqual(explainFailure('HTTP_401', message), {
    primary: 'auth',
    label: 'API key 无效',
    action: '检查或更换 key',
  });
  assert.equal(isRetryableFailureCode('HTTP_401', message), false);
});

test('BYOK 429：普通 rate_limit 归限流，可重试', () => {
  const message = 'HTTP_429:{"error":{"message":"Rate limit reached","code":"rate_limit"}}';
  assert.equal(failureCode(message), 'HTTP_429');
  assert.deepEqual(explainFailure('HTTP_429', message), {
    primary: 'rate_limit',
    label: '触发限流',
    action: '稍后重试',
  });
  assert.equal(isRetryableFailureCode('HTTP_429', message), true);
});

test('BYOK 404：model_not_found / Model Not Exist 归模型不存在，不再落 unknown', () => {
  for (const message of [
    'HTTP_404:{"error":{"message":"model_not_found","code":"model_not_found"}}',
    'HTTP_404:{"error":{"message":"Model Not Exist","type":"invalid_request_error"}}',
  ]) {
    assert.equal(failureCode(message), 'MODEL_NOT_FOUND', message);
    assert.equal(explainFailure('MODEL_NOT_FOUND', message).primary, 'model_not_found', message);
  }
});

test('BYOK HTML 404：官网/控制台网页归 not_api_endpoint，不冒充模型不存在', () => {
  const message = 'HTTP_404:<!DOCTYPE html><html lang="zh"><body>DeepSeek 控制台</body></html>';
  assert.equal(failureCode(message), 'NOT_API_ENDPOINT');
  assert.deepEqual(explainFailure('NOT_API_ENDPOINT', message), {
    primary: 'not_api_endpoint',
    label: '这不是 API 端点',
    action: '检查 baseURL，通常以 /v1 结尾',
  });
  assert.equal(isRetryableFailureCode('NOT_API_ENDPOINT', message), false);
});

test('额度上限优先于普通 429：SetLimitExceeded 不带 SafeExperienceMode 也归 quota', () => {
  const message = 'HTTP_429:{"error":{"code":"SetLimitExceeded","message":"usage limit reached"}}';
  assert.equal(failureCode(message), 'QUOTA_EXCEEDED');
  assert.equal(explainFailure('QUOTA_EXCEEDED', message).primary, 'quota');
  assert.equal(isRetryableFailureCode('QUOTA_EXCEEDED', message), false);
});

test('undici terminated：TypeError 的 terminated 归 NETWORK', () => {
  assert.equal(failureCode('TypeError: terminated'), 'NETWORK');
  assert.equal(explainFailure('NETWORK', 'TypeError: terminated').primary, 'network');
});

test('undici 连接中断：other side closed 归 NETWORK', () => {
  assert.equal(failureCode('other side closed'), 'NETWORK');
  assert.equal(explainFailure('NETWORK', 'other side closed').primary, 'network');
});

test('网络与未知错误可重试，HTTP_404/HTTP_400 不可重试', () => {
  assert.equal(isRetryableFailureCode('NETWORK', 'other side closed'), true);
  assert.equal(isRetryableFailureCode('UNKNOWN', 'unexpected failure'), true);
  assert.equal(isRetryableFailureCode('HTTP_404', 'not found'), false);
  assert.equal(isRetryableFailureCode('HTTP_400', 'bad request'), false);
});
