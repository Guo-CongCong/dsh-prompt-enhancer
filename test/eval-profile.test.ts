import test from 'node:test';
import assert from 'node:assert/strict';
import { selectProfile, describeProfile, summarizeModels } from '../src/eval/profile.js';
import { baselineMatch, latencyStats } from '../src/core/model-baseline.js';

const STORE = {
  version: 1,
  activeId: 'p2',
  items: [
    {
      id: 'p1',
      name: 'DeepSeek',
      baseURL: 'https://api.deepseek.com',
      apiKey: 'sk-deepseek-secret-0001',
      model: 'deepseek-chat',
      createdAt: '2026-11-20T08:00:00.000Z',
      updatedAt: '2026-11-20T08:00:00.000Z',
    },
    {
      id: 'p2',
      name: 'Kimi',
      baseURL: 'https://api.moonshot.cn/v1',
      apiKey: 'sk-kimi-secret-0002',
      model: 'kimi-k3',
      createdAt: '2026-11-18T08:00:00.000Z',
      updatedAt: '2026-11-18T08:00:00.000Z',
    },
  ],
};

test('profile 通道按 activeId / 指定 id 选取，且对外描述不含 key', () => {
  const active = selectProfile(STORE);
  assert.equal(active.ok, true);
  assert.equal(active.ok && active.profile.id, 'p2');
  assert.equal(active.ok && active.profile.model, 'kimi-k3');
  assert.equal(active.ok && active.profile.host, 'api.moonshot.cn');
  const described = active.ok ? JSON.stringify(describeProfile(active.profile)) : '';
  assert.ok(described.includes('kimi-k3'));
  assert.ok(!described.includes('sk-kimi-secret-0002'));
  assert.ok(!/apiKey|secret/i.test(described));

  const picked = selectProfile(STORE, { id: 'p1' });
  assert.equal(picked.ok && picked.profile.model, 'deepseek-chat');
  // 显式 id 找不到时不能悄悄退回 activeId
  assert.equal(selectProfile(STORE, { id: 'p9' }).ok, false);
  assert.equal(selectProfile({ version: 1, activeId: null, items: STORE.items }).ok, false);
  assert.equal(selectProfile({ version: 1, activeId: 'p2', items: [] }).ok, false);
});

test('报告 summary 的模型字段取众数，多模型标 mixed，空模型不算匹配', () => {
  const same = summarizeModels(
    [
      { provider: 'profile', model: 'kimi-k3' },
      { provider: 'profile', model: 'kimi-k3' },
      { provider: 'profile', model: 'kimi-k3' },
    ],
    'api.moonshot.cn',
  );
  assert.deepEqual(
    { provider: same.provider, model: same.model, host: same.host, mixed: same.mixed },
    { provider: 'profile', model: 'kimi-k3', host: 'api.moonshot.cn', mixed: false },
  );

  const mixed = summarizeModels(
    [
      { provider: 'profile', model: 'kimi-k3' },
      { provider: 'profile', model: 'kimi-k3.1-pro' },
    ],
    'api.moonshot.cn',
  );
  assert.equal(mixed.model, 'mixed');
  assert.equal(mixed.mixed, true);
  assert.deepEqual(mixed.models.sort(), ['kimi-k3', 'kimi-k3.1-pro']);

  const unknown = summarizeModels([{ provider: null, model: '' }], null);
  assert.equal(unknown.model, null);
  assert.equal(unknown.provider, null);
  assert.equal(baselineMatch(null, 'kimi-k3'), 'untested');
  assert.equal(baselineMatch('kimi-k3', 'kimi-k3.1-pro'), 'mismatch');
  assert.equal(baselineMatch('Kimi-K3', 'kimi-k3'), 'match');

  // 少于 5 条不报 P50/P90，避免一条记录算出「P50 45s」；最近一次仍保留
  assert.deepEqual(latencyStats([1200, 2400, 3600]), { sample: 3, p50: null, p90: null, last: 3600, minSample: 5 });
  const enough = latencyStats([1000, 2000, 3000, 4000, 5000]);
  assert.equal(enough.sample, 5);
  assert.equal(enough.p50, 3000);
  assert.equal(enough.p90, 5000);

  // 0.39 T5：诊断页的「最近一次」按输入顺序取最后一条有效值
  assert.equal(latencyStats([1200, 2400, 3600]).last, 3600);
  assert.equal(latencyStats([0, Number.NaN, 1800, -1]).last, 1800);
  assert.equal(latencyStats([1000, 2000, 3000, 4000, 5000]).last, 5000);
  assert.deepEqual(latencyStats([]), { sample: 0, p50: null, p90: null, last: null, minSample: 5 });
});

test('诊断耗时：样本不足时仍保留最近一次', () => {
  const stats = latencyStats([1200, 2400, 3600]);
  assert.equal(stats.sample, 3);
  assert.equal(stats.p50, null);
  assert.equal(stats.last, 3600);
});

test('诊断耗时：最近一次过滤 0、负数和非有限值', () => {
  assert.equal(latencyStats([0, Number.NaN, 1800, -1]).last, 1800);
  assert.equal(latencyStats([0, Number.NaN]).last, null);
});

test('诊断耗时：样本足够时最近一次与 P50/P90 同时给出', () => {
  const stats = latencyStats([1000, 2000, 3000, 4000, 5000]);
  assert.equal(stats.last, 5000);
  assert.equal(stats.p50, 3000);
  assert.equal(stats.p90, 5000);
});

test('诊断耗时：minSample 可调且 last 不受阈值影响', () => {
  const stats = latencyStats([900, 1800], 2);
  assert.equal(stats.sample, 2);
  assert.equal(stats.p50, 900);
  assert.equal(stats.last, 1800);
  assert.equal(stats.minSample, 2);
});
