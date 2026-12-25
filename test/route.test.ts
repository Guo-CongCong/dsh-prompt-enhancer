import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveConfig } from '../src/config.js';
import { modelForRoute, resolveRoute } from '../src/core/route.js';
import type { IntentKind, RouteMode } from '../src/types.js';
import { SAMPLE_DEBUG, SAMPLE_WRITING, createHarness } from './helpers.js';

function routeOf(intent: IntentKind, profile = {}, tier: 'light' | 'standard' | 'deep' = 'standard') {
  const config = resolveConfig({ profile });
  return resolveRoute(intent, config, tier);
}

test('路由：默认表按评测结论分流', () => {
  // 评测里 code_debug 是 rewrite 唯一 5:0 完胜的领域
  assert.deepEqual(routeOf('code_debug'), { intent: 'code_debug', mode: 'rewrite', reason: 'intent_table' });
  assert.equal(routeOf('code_change').mode, 'slots');
  assert.equal(routeOf('writing').mode, 'slots');
  assert.equal(routeOf('analysis').mode, 'slots');
  assert.equal(routeOf('research').mode, 'slots');
  assert.equal(routeOf('translation').mode, 'slots');
  // 通用问答盲评全部平局，不值得付云延迟
  assert.equal(routeOf('general_qa').mode, 'local');
  assert.equal(routeOf('chat').mode, 'local');
});

test('路由：轻改档一律本地，不进云', () => {
  const routed = routeOf('code_debug', {}, 'light');
  assert.equal(routed.mode, 'local');
  assert.equal(routed.reason, 'tier_light');
});

test('路由：sections 风格强制全文改写', () => {
  const routed = routeOf('writing', { style: 'sections' });
  assert.equal(routed.mode, 'rewrite');
  assert.equal(routed.reason, 'style_sections');
});

test('路由：显式 cloud.mode 覆盖自动表', () => {
  assert.equal(routeOf('writing', { cloud: { mode: 'rewrite' } }).mode, 'rewrite');
  assert.equal(routeOf('code_debug', { cloud: { mode: 'slots' } }).mode, 'slots');
  const explicit = routeOf('writing', { cloud: { mode: 'rewrite' } });
  assert.equal(explicit.reason, 'explicit_config');
});

test('路由：配置可按意图覆盖，非法意图被忽略', () => {
  const config = resolveConfig({
    project: {
      cloud: {
        routing: { general_qa: 'slots', code_debug: 'local', unknown_intent: 'rewrite' } as never,
      },
    },
  });
  assert.equal(config.values.cloudRouting.general_qa, 'slots');
  assert.equal(config.values.cloudRouting.code_debug, 'local');
  assert.ok(!('unknown_intent' in config.values.cloudRouting));
  assert.equal(resolveRoute('general_qa', config, 'standard').mode, 'slots');
  assert.equal(resolveRoute('code_debug', config, 'standard').mode, 'local');
  assert.equal(config.sources.cloudRouting, 'project');
});

test('路由：非法路由值被丢弃，保留默认', () => {
  const config = resolveConfig({ project: { cloud: { routing: { writing: 'cloud' as never } } } });
  assert.equal(config.values.cloudRouting.writing, 'slots');
});

test('路由：模型按模式分工，未配置回落 cloud.model', () => {
  const plain = resolveConfig({ profile: { cloud: { model: 'base' } } });
  assert.equal(modelForRoute('slots', plain), 'base');
  assert.equal(modelForRoute('rewrite', plain), 'base');

  const split = resolveConfig({
    profile: { cloud: { model: 'base', slotsModel: 'fast', rewriteModel: 'strong' } },
  });
  assert.equal(modelForRoute('slots', split), 'fast');
  assert.equal(modelForRoute('rewrite', split), 'strong');
  assert.equal(modelForRoute('local', split), 'base');
});

const jsonSlots = JSON.stringify({
  role: '资深后端工程师',
  requirements: ['先给结论，再说明根因与修复方案', '给出最小复现路径与验证方式'],
  assumptions: ['运行环境按当前项目配置处理'],
  missing: ['完整报错'],
});

test('路由：写作类走 slots，真实请求走槽位 JSON 通道', async () => {
  const seen: string[] = [];
  const harness = createHarness({
    profile: { defaultTier: 'standard', cloud: { enabled: true }, channel: { hostModel: true } },
    llm: {
      complete: async ({ system }) => {
        seen.push(system);
        return { text: jsonSlots };
      },
    },
  });
  try {
    const message = await harness.host.submit(SAMPLE_WRITING, { turnId: 't1' });
    assert.equal(harness.runtime.lastResult?.route?.mode, 'slots');
    assert.equal(harness.runtime.lastResult?.source, 'cloud');
    assert.ok(seen[0]?.includes('语义槽位填充器'), '写作类应命中槽位提示词');
    assert.ok(message.text.includes('请按以下要求完成'));
  } finally {
    harness.cleanup();
  }
});

test('路由：调试类走 rewrite，命中全文改写提示词', async () => {
  const seen: string[] = [];
  const harness = createHarness({
    profile: { defaultTier: 'standard', cloud: { enabled: true }, channel: { hostModel: true } },
    llm: {
      complete: async ({ system }) => {
        seen.push(system);
        return { text: `你是一名资深工程师。\n\n${SAMPLE_DEBUG}\n\n先给结论。` };
      },
    },
  });
  try {
    await harness.host.submit(SAMPLE_DEBUG, { turnId: 't1' });
    assert.equal(harness.runtime.lastResult?.route?.mode, 'rewrite');
    assert.ok(seen[0]?.includes('提示词改写器'), '调试类应命中改写提示词');
  } finally {
    harness.cleanup();
  }
});

test('路由：通用问答走本地，不产生模型调用', async () => {
  let calls = 0;
  const harness = createHarness({
    profile: { defaultTier: 'standard', cloud: { enabled: true } },
    llm: {
      complete: async () => {
        calls += 1;
        return { text: jsonSlots };
      },
    },
  });
  try {
    const message = await harness.host.submit('解释一下 CAP 定理，以及它和 BASE 的区别', { turnId: 't1' });
    assert.equal(calls, 0);
    assert.equal(harness.runtime.lastResult?.route?.mode, 'local');
    assert.equal(harness.runtime.lastResult?.source, 'local');
    assert.ok(message.text.includes('CAP'));
  } finally {
    harness.cleanup();
  }
});

test('路由：指标按路由计数，可用于验证线上分流', async () => {
  const harness = createHarness({
    profile: { defaultTier: 'standard', cloud: { enabled: true } },
    llm: { complete: async () => ({ text: jsonSlots }) },
  });
  try {
    await harness.host.submit(SAMPLE_DEBUG, { sessionId: 's1', turnId: 't1' });
    await harness.host.submit(SAMPLE_WRITING, { sessionId: 's1', turnId: 't2' });
    await harness.host.submit('解释一下 CAP 定理', { sessionId: 's1', turnId: 't3' });
    const metrics = harness.runtime.panelState().metrics;
    assert.equal(metrics.routes.rewrite, 1);
    assert.equal(metrics.routes.slots, 1);
    assert.equal(metrics.routes.local, 1);
  } finally {
    harness.cleanup();
  }
});

test('路由：切换路由后缓存不串用', async () => {
  let calls = 0;
  const harness = createHarness({
    profile: { defaultTier: 'standard', cloud: { enabled: true, cache: true }, channel: { hostModel: true } },
    llm: {
      complete: async () => {
        calls += 1;
        return { text: jsonSlots };
      },
    },
  });
  try {
    await harness.host.submit(SAMPLE_WRITING, { sessionId: 's1', turnId: 't1' });
    assert.equal(calls, 1);
    // 同一原文第二次命中缓存，不再调模型
    await harness.host.submit(SAMPLE_WRITING, { sessionId: 's1', turnId: 't2' });
    assert.equal(calls, 1);
    assert.ok(harness.runtime.panelState().metrics.cacheHits >= 1);
  } finally {
    harness.cleanup();
  }
});

test('锁模：A/B 基线配置的三个模型键指向同一 DeepSeek ID，且所有路由解析到它', async () => {
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const raw = JSON.parse(readFileSync(join(process.cwd(), 'test', 'fixtures', 'ab-config.example.json'), 'utf8'));
  const resolved = resolveConfig({ project: raw });
  const pinned = 'deepseek-v4.1-flash';
  assert.equal(resolved.values.cloudModel, pinned);
  assert.equal(resolved.values.cloudSlotsModel, pinned);
  assert.equal(resolved.values.cloudRewriteModel, pinned);
  for (const mode of ['rewrite', 'slots', 'local'] as RouteMode[]) {
    assert.equal(modelForRoute(mode, resolved), pinned, `路由 ${mode} 未指向锁定模型`);
  }
});

test('锁模：A/B 基线配置关闭缓存与重试，避免两臂不可比', async () => {
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const raw = JSON.parse(readFileSync(join(process.cwd(), 'test', 'fixtures', 'ab-config.example.json'), 'utf8'));
  const resolved = resolveConfig({ project: raw });
  assert.equal(resolved.values.cloudCache, false);
  assert.equal(resolved.values.cloudRetry, 0);
  assert.equal(resolved.values.cloudMode, 'auto');
});
