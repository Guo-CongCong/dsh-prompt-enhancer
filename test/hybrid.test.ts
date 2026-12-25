import test from 'node:test';
import assert from 'node:assert/strict';
import { runPipeline, type EnhanceEngine, type LocalDraft } from '../src/core/pipeline.js';
import { renderFromSlots, type RenderInput } from '../src/core/render.js';
import { guardPrompt } from '../src/core/guard.js';
import { CloudCache } from '../src/runtime/cache.js';
import { testConfig } from '../src/testing/mock-host.js';
import { createHarness, SAMPLE_DEBUG, SAMPLE_WRITING } from './helpers.js';
import type { EnhanceRequest } from '../src/types.js';

function request(overrides: Partial<EnhanceRequest> = {}): EnhanceRequest {
  return {
    requestId: 'req-hybrid',
    sessionId: 's1',
    turnId: 't1',
    rawText: SAMPLE_DEBUG,
    tier: 'standard',
    policy: { cloudAllowed: true, projectDisabled: false, sensitiveHit: false, subagent: false },
    ...overrides,
  };
}

function input(overrides: Partial<RenderInput> = {}): RenderInput {
  return {
    rawText: SAMPLE_WRITING,
    intent: 'writing',
    tier: 'standard',
    language: 'zh',
    longMode: false,
    structured: false,
    style: 'natural',
    contextApproved: false,
    ...overrides,
  };
}

const localDraft = (raw: string): LocalDraft => ({
  text: raw,
  skeleton: raw,
  changes: [],
  placeholders: [],
  source: 'local',
});

test('槽位装配：角色、约束、假设与缺失项由本地拼装', () => {
  const output = renderFromSlots(input(), {
    role: '资深后端工程师',
    requirements: ['先给结论，再给依据', '给出最小复现路径与验证方式'],
    assumptions: ['目标读者按技术团队处理'],
    missing: ['完整报错'],
  });
  assert.ok(output.text.startsWith('你是一名资深后端工程师。'));
  assert.ok(output.text.includes('先给结论，再给依据'));
  assert.ok(output.text.includes('目标读者按技术团队处理'));
  assert.ok(output.text.includes('如果缺少完整报错'));
  assert.equal(output.placeholders.length, 1);
  assert.ok(!output.skeleton.includes('先给结论'));
});

test('槽位装配：非法角色回落到本地开发者角色', () => {
  const output = renderFromSlots(input({ intent: 'code_debug' }), {
    role: '字节跳动 P7 工程师',
    requirements: ['先给结论'],
  });
  assert.ok(output.text.startsWith('你是一名资深软件工程师。'));
});

test('槽位装配：模型塞入新数字会被 strict 守卫拦截', () => {
  const output = renderFromSlots(input(), {
    role: '资深工程师',
    requirements: ['把错误率降到 0.5%'],
  });
  const report = guardPrompt({
    original: SAMPLE_WRITING,
    enhanced: output.text,
    skeleton: output.skeleton,
    tier: 'standard',
    language: 'zh',
    maxOutputChars: 12000,
    factMode: 'strict',
    minIntentCoverage: 0.95,
    requireKeyAnchors: true,
  });
  assert.equal(report.passed, false);
  assert.ok(report.newFacts.some((item) => item.includes('0.5')));
});

test('管线：槽位模式走云端并由本地装配', async () => {
  let calls = 0;
  const engine: EnhanceEngine = {
    local: () => localDraft(SAMPLE_DEBUG),
    cloud: async () => {
      calls += 1;
      return {
        ...renderFromSlots(input({ rawText: SAMPLE_DEBUG, intent: 'code_debug' }), {
          role: '资深后端工程师',
          requirements: ['先给结论，再说明根因与修复方案', '给出最小复现路径与验证方式'],
          assumptions: ['运行环境按当前项目配置处理'],
          missing: ['完整报错'],
        }),
        source: 'cloud',
      };
    },
  };
  const result = await runPipeline(request(), {
    config: testConfig({ cloud: { enabled: true, mode: 'slots', retry: 0 } }),
    engine,
  });
  assert.equal(result.status, 'success');
  assert.equal(result.source, 'cloud');
  assert.equal(result.cloudAttempts, 1);
  assert.ok(result.enhancedText?.startsWith('你是一名资深后端工程师。'));
  assert.equal(calls, 1);
});

test('管线：槽位模式编造数字时回退本地', async () => {
  let calls = 0;
  const engine: EnhanceEngine = {
    local: () => localDraft(SAMPLE_DEBUG),
    cloud: async () => {
      calls += 1;
      return {
        ...renderFromSlots(input({ rawText: SAMPLE_DEBUG, intent: 'code_debug' }), {
          role: '资深工程师',
          requirements: ['把错误率降到 0.5%'],
        }),
        source: 'cloud',
      };
    },
  };
  const result = await runPipeline(request(), {
    config: testConfig({ cloud: { enabled: true, mode: 'slots', retry: 0 } }),
    engine,
  });
  assert.equal(result.source, 'local');
  assert.equal(result.cloudAttempts, 1);
  assert.equal(result.enhancedText, SAMPLE_DEBUG);
  assert.equal(calls, 1);
});

test('管线：云端守卫失败后重试一次并采用第二次结果', async () => {
  let calls = 0;
  const engine: EnhanceEngine = {
    local: () => localDraft(SAMPLE_DEBUG),
    cloud: async (_input, _local, _signal, attempt = 0) => {
      calls += 1;
      const text = attempt === 0
        ? `${SAMPLE_DEBUG}\n\n目标：把错误率降到 30%`
        : `你是一名资深工程师。\n\n${SAMPLE_DEBUG}\n\n先给结论，再给修复方案。`;
      return { text, skeleton: '', changes: [], placeholders: [], source: 'cloud' };
    },
  };
  const result = await runPipeline(request(), {
    config: testConfig({ cloud: { enabled: true, mode: 'rewrite', retry: 1 } }),
    engine,
  });
  assert.equal(result.status, 'success');
  assert.equal(result.source, 'cloud');
  assert.equal(result.cloudAttempts, 2);
  assert.equal(calls, 2);
  assert.ok(!result.enhancedText?.includes('30%'));
});

test('管线：相同提示词命中缓存，不再调用云端', async () => {
  let calls = 0;
  const cache = new CloudCache(10);
  const engine: EnhanceEngine = {
    local: () => localDraft(SAMPLE_DEBUG),
    cloud: async () => {
      calls += 1;
      return {
        text: `你是一名资深工程师。\n\n${SAMPLE_DEBUG}\n\n先给结论。`,
        skeleton: '',
        changes: [],
        placeholders: [],
        source: 'cloud',
      };
    },
  };
  const config = testConfig({ cloud: { enabled: true, mode: 'rewrite', retry: 0 } });
  const first = await runPipeline(request({ turnId: 't1' }), { config, engine, cache });
  const second = await runPipeline(request({ turnId: 't2' }), { config, engine, cache });
  assert.equal(first.source, 'cloud');
  assert.equal(second.source, 'cloud');
  assert.equal(second.cloudAttempts, 0);
  assert.equal(calls, 1);
  assert.equal(cache.stats().hits, 1);
});

test('管线：关闭缓存后每次都调用云端', async () => {
  let calls = 0;
  const cache = new CloudCache(10);
  const engine: EnhanceEngine = {
    local: () => localDraft(SAMPLE_DEBUG),
    cloud: async () => {
      calls += 1;
      return {
        text: `你是一名资深工程师。\n\n${SAMPLE_DEBUG}\n\n先给结论。`,
        skeleton: '',
        changes: [],
        placeholders: [],
        source: 'cloud',
      };
    },
  };
  const config = testConfig({ cloud: { enabled: true, mode: 'rewrite', retry: 0, cache: false } });
  await runPipeline(request({ turnId: 't1' }), { config, engine, cache });
  await runPipeline(request({ turnId: 't2' }), { config, engine, cache });
  assert.equal(calls, 2);
  assert.equal(cache.stats().hits, 0);
});

test('运行时：云端成功与缓存命中写入指标', async () => {
  let calls = 0;
  const harness = createHarness({
    profile: { cloud: { enabled: true, retry: 0 }, channel: { hostModel: true } },
    llm: {
      complete: async () => {
        calls += 1;
        return { text: `你是一名资深工程师。\n\n${SAMPLE_DEBUG}\n\n先给结论。` };
      },
    },
  });
  try {
    await harness.host.submit(SAMPLE_DEBUG, { sessionId: 's1', turnId: 't1' });
    await harness.host.submit(SAMPLE_DEBUG, { sessionId: 's1', turnId: 't2' });
    const metrics = harness.runtime.panelState().metrics;
    assert.equal(metrics.cloudApplied, 2);
    assert.equal(metrics.cacheHits, 1);
    assert.equal(metrics.cloudFallbacks, 0);
    assert.equal(calls, 1);
  } finally {
    harness.cleanup();
  }
});

test('运行时：云端编造数字回退本地并记录 fallback', async () => {
  const harness = createHarness({
    profile: { cloud: { enabled: true, retry: 1 }, channel: { hostModel: true } },
    llm: {
      complete: async () => ({ text: `${SAMPLE_DEBUG}\n\n目标：把错误率降到 30%` }),
    },
  });
  try {
    const message = await harness.host.submit(SAMPLE_DEBUG, { sessionId: 's1', turnId: 't1' });
    const metrics = harness.runtime.panelState().metrics;
    assert.ok(message.text.includes(SAMPLE_DEBUG));
    assert.ok(message.text.startsWith('你是一名'));
    assert.equal(harness.runtime.lastResult?.source, 'local');
    assert.equal(metrics.cloudAttempts, 2);
    assert.equal(metrics.cloudFallbacks, 1);
  } finally {
    harness.cleanup();
  }
});
