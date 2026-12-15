import test from 'node:test';
import assert from 'node:assert/strict';
import { runPipeline, type EnhanceEngine } from '../src/core/pipeline.js';
import { testConfig, FakeClock } from '../src/testing/mock-host.js';
import type { EnhanceRequest, ResolvedConfig } from '../src/types.js';

function request(overrides: Partial<EnhanceRequest> = {}): EnhanceRequest {
  return {
    requestId: 'req-1',
    sessionId: 's1',
    turnId: 't1',
    rawText: '帮我写个周报，这周做了登录重构和修了3个bug',
    tier: 'standard',
    policy: { cloudAllowed: false, projectDisabled: false, sensitiveHit: false, subagent: false },
    ...overrides,
  };
}

const engine: EnhanceEngine = {
  local: () => ({
    text: '【任务】\n帮我写个周报\n\n【约束】\n- 不编造事实。',
    skeleton: '【任务】\n\n【约束】\n- 不编造事实。',
    changes: [],
    placeholders: [],
    source: 'local',
  }),
};

test('管线：空输入跳过', async () => {
  const result = await runPipeline(request({ rawText: '   ' }), { config: testConfig(), engine });
  assert.equal(result.status, 'skipped');
  assert.equal(result.reasonCode, 'empty_input');
});

test('管线：闲聊跳过，不进入引擎', async () => {
  let called = 0;
  const counting: EnhanceEngine = { local: (input) => { called += 1; return engine.local(input); } };
  const result = await runPipeline(request({ rawText: '在吗' }), { config: testConfig(), engine: counting });
  assert.equal(result.status, 'skipped');
  assert.equal(result.reasonCode, 'chat_passthrough');
  assert.equal(called, 0);
});

test('管线：超过长度阈值时跳过并放行原文', async () => {
  const result = await runPipeline(request({ rawText: 'x'.repeat(9000) }), { config: testConfig(), engine });
  assert.equal(result.status, 'skipped');
  assert.equal(result.reasonCode, 'too_long');
  assert.equal(result.enhancedText, undefined);
});

test('管线：总开关关闭时跳过', async () => {
  const config: ResolvedConfig = testConfig({ enabled: false });
  const result = await runPipeline(request(), { config, engine });
  assert.equal(result.status, 'skipped');
  assert.equal(result.reasonCode, 'disabled');
});

test('管线：守卫拒绝时回滚，不返回增强文本', async () => {
  const bad: EnhanceEngine = {
    local: () => ({
      text: '【任务】\n帮我写个周报\n\n【目标】提升到 30%',
      skeleton: '【任务】\n\n【目标】提升到 ',
      changes: [],
      placeholders: [],
      source: 'local',
    }),
  };
  const result = await runPipeline(request(), { config: testConfig(), engine: bad });
  assert.equal(result.status, 'degraded');
  assert.equal(result.reasonCode, 'guard_rejected');
  assert.equal(result.enhancedText, undefined);
  assert.ok(result.guard.newFacts.length > 0);
});

test('管线：预算超时放行原文', async () => {
  const clock = new FakeClock(0, 40);
  const result = await runPipeline(request(), { config: testConfig(), engine, clock });
  assert.equal(result.status, 'degraded');
  assert.equal(result.reasonCode, 'timeout');
  assert.equal(result.enhancedText, undefined);
});

test('管线：引擎抛错时降级放行', async () => {
  const broken: EnhanceEngine = {
    local: () => {
      throw new Error('boom');
    },
  };
  const result = await runPipeline(request(), { config: testConfig(), engine: broken });
  assert.equal(result.status, 'degraded');
  assert.equal(result.reasonCode, 'engine_unavailable');
  assert.equal(result.enhancedText, undefined);
});

test('管线：云端结果通过守卫时采用 cloud 来源', async () => {
  const original = '订单接口 500 了，日志里是 Cannot read properties of undefined，帮我看看怎么修';
  const cloudEngine: EnhanceEngine = {
    local: () => ({ text: original, skeleton: original, changes: [], placeholders: [], source: 'local' }),
    cloud: async () => ({
      text: `${original}\n\n【约束】\n- 不编造事实。`,
      skeleton: '',
      changes: [],
      placeholders: [],
      source: 'cloud',
    }),
  };
  const config = testConfig({ cloud: { enabled: true } });
  const result = await runPipeline(
    request({ rawText: original, policy: { cloudAllowed: true, projectDisabled: false, sensitiveHit: false, subagent: false } }),
    { config, engine: cloudEngine },
  );
  assert.equal(result.status, 'success');
  assert.equal(result.source, 'cloud');
});

test('管线：云端编造数字时回退本地结果', async () => {
  const original = '订单接口 500 了，日志里是 Cannot read properties of undefined，帮我看看怎么修';
  const cloudEngine: EnhanceEngine = {
    local: () => ({ text: original, skeleton: original, changes: [], placeholders: [], source: 'local' }),
    cloud: async () => ({
      text: `${original}\n\n【目标】错误率降到 0.5%`,
      skeleton: '',
      changes: [],
      placeholders: [],
      source: 'cloud',
    }),
  };
  const config = testConfig({ cloud: { enabled: true } });
  const result = await runPipeline(
    request({ rawText: original, policy: { cloudAllowed: true, projectDisabled: false, sensitiveHit: false, subagent: false } }),
    { config, engine: cloudEngine },
  );
  assert.equal(result.status, 'success');
  assert.equal(result.source, 'local');
  assert.ok(!result.enhancedText?.includes('0.5%'));
});

test('管线：敏感信息命中时不发起云调用', async () => {
  let cloudCalls = 0;
  const cloudEngine: EnhanceEngine = {
    local: () => ({ text: 'x', skeleton: 'x', changes: [], placeholders: [], source: 'local' }),
    cloud: async () => {
      cloudCalls += 1;
      return { text: 'x', skeleton: 'x', changes: [], placeholders: [], source: 'cloud' };
    },
  };
  const config = testConfig({ cloud: { enabled: true } });
  const result = await runPipeline(
    request({ rawText: '用这个 key 调接口：sk-abcdefghijklmnop123456' }),
    { config, engine: cloudEngine },
  );
  assert.equal(cloudCalls, 0);
  assert.equal(result.source, 'local');
});
