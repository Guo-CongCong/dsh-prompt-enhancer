import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  emptyModelHealth,
  healthKey,
  isModelCooling,
  loadModelHealth,
  markModelHealth,
  resetModelHealth,
  saveModelHealth,
  updateModelHealth,
} from '../src/core/model-health.js';

const NOW = Date.parse('2026-12-01T10:00:00.000Z');
const fileIn = (name: string) => join(mkdtempSync(join(tmpdir(), `pe-health-${name}-`)), 'model-health.json');

test('健康状态：quota 冷却 30 分钟，mark 不写 key/正文', () => {
  const file = fileIn('quota');
  let store = emptyModelHealth();
  store = markModelHealth(store, {
    profileId: 'p1',
    model: 'doubao-seed-2-1-pro-260915',
    status: 'quota',
    now: NOW,
    latencyMs: 447,
    errorCode: 'QUOTA_EXCEEDED',
  });
  saveModelHealth(file, store);
  const raw = readFileSync(file, 'utf8');
  assert.equal(raw.includes('sk-'), false);
  assert.equal(raw.includes('prompt'), false);
  assert.equal(raw.includes('result'), false);
  const loaded = loadModelHealth(file);
  const entry = loaded.entries[healthKey('p1', 'doubao-seed-2-1-pro-260915')];
  assert.equal(entry?.status, 'quota');
  assert.equal(entry?.latencyMs, 447);
  assert.equal(isModelCooling(entry, NOW + 1), true);
  assert.equal(Date.parse(String(entry?.until)) - NOW, 30 * 60_000);
});

test('健康状态：rate 60 秒、error 30 分钟，冷却中的成功不能清掉强状态', () => {
  let store = emptyModelHealth();
  store = markModelHealth(store, { profileId: 'p1', model: 'a', status: 'rate', now: NOW });
  store = markModelHealth(store, { profileId: 'p1', model: 'b', status: 'error', now: NOW, errorCode: 'HTTP_400' });
  assert.equal(isModelCooling(store.entries[healthKey('p1', 'a')], NOW + 30_000), true);
  assert.equal(isModelCooling(store.entries[healthKey('p1', 'a')], NOW + 60_001), false);
  assert.equal(isModelCooling(store.entries[healthKey('p1', 'b')], NOW + 29 * 60_000), true);
  store = markModelHealth(store, { profileId: 'p1', model: 'a', status: 'ok', now: NOW + 1000 });
  assert.equal(store.entries[healthKey('p1', 'a')]?.status, 'rate', '并发成功晚到不能覆盖 rate 冷却');
  store = markModelHealth(store, { profileId: 'p1', model: 'a', status: 'ok', now: NOW + 60_001 });
  assert.equal(store.entries[healthKey('p1', 'a')]?.status, 'ok', '冷却过期后允许成功清除');
  assert.equal(isModelCooling(store.entries[healthKey('p1', 'a')], NOW + 60_002), false);
});

test('健康状态：过期条目不再冷却，坏 JSON 退化为空表', () => {
  const file = fileIn('expired');
  let store = emptyModelHealth();
  store = markModelHealth(store, { profileId: 'p1', model: 'a', status: 'quota', now: NOW });
  saveModelHealth(file, store);
  const loaded = loadModelHealth(file);
  assert.equal(isModelCooling(loaded.entries[healthKey('p1', 'a')], NOW + 30 * 60_000), false);
  writeFileSync(file, '{bad json', 'utf8');
  assert.deepEqual(loadModelHealth(file).entries, {});
});

test('健康状态：10 次并发 mark 后文件仍可解析且条目完整', async () => {
  const file = fileIn('concurrent');
  await Promise.all(
    Array.from({ length: 10 }, async (_, index) => {
      const store = loadModelHealth(file);
      const next = markModelHealth(store, {
        profileId: 'p1',
        model: `model-${index}`,
        status: index % 2 === 0 ? 'quota' : 'rate',
        now: NOW + index,
      });
      saveModelHealth(file, next);
    }),
  );
  const loaded = loadModelHealth(file);
  assert.equal(Object.keys(loaded.entries).length, 10);
  assert.equal(existsSync(file), true);
});

test('健康状态：updateModelHealth 串行读合并写，100 个并发不丢条目', async () => {
  const file = fileIn('queue');
  await Promise.all(
    Array.from({ length: 100 }, async (_, index) =>
      updateModelHealth(file, (store) =>
        markModelHealth(store, {
          profileId: 'p1',
          model: `queued-${index}`,
          status: index % 2 === 0 ? 'quota' : 'rate',
          now: NOW + index,
        }),
      ),
    ),
  );
  const loaded = loadModelHealth(file);
  assert.equal(Object.keys(loaded.entries).length, 100);
});

test('健康状态：同状态并发取更晚 until，quota 压过 rate/ok，TTL 可覆盖', async () => {
  const file = fileIn('merge');
  const originalQuota = process.env.DSH_PROMPT_ENHANCER_HEALTH_QUOTA_MS;
  process.env.DSH_PROMPT_ENHANCER_HEALTH_QUOTA_MS = '120000';
  try {
    await updateModelHealth(file, (store) =>
      markModelHealth(store, { profileId: 'p1', model: 'm', status: 'quota', now: NOW }),
    );
    await updateModelHealth(file, (store) =>
      markModelHealth(store, { profileId: 'p1', model: 'm', status: 'rate', now: NOW + 1 }),
    );
    await updateModelHealth(file, (store) =>
      markModelHealth(store, { profileId: 'p1', model: 'm', status: 'ok', now: NOW + 2 }),
    );
    let entry = loadModelHealth(file).entries[healthKey('p1', 'm')];
    assert.equal(entry?.status, 'quota');
    assert.equal(Date.parse(String(entry?.until)) - NOW, 120000);
    await updateModelHealth(file, (store) =>
      markModelHealth(store, { profileId: 'p1', model: 'm', status: 'quota', now: NOW + 3000 }),
    );
    entry = loadModelHealth(file).entries[healthKey('p1', 'm')];
    assert.equal(Date.parse(String(entry?.until)) - NOW, 123000, '同状态取更晚 until');
  } finally {
    if (originalQuota === undefined) delete process.env.DSH_PROMPT_ENHANCER_HEALTH_QUOTA_MS;
    else process.env.DSH_PROMPT_ENHANCER_HEALTH_QUOTA_MS = originalQuota;
  }
});

test('健康状态：reset 支持整表、按配置和按模型清理', () => {
  let store = emptyModelHealth();
  store = markModelHealth(store, { profileId: 'p1', model: 'a', status: 'quota', now: NOW });
  store = markModelHealth(store, { profileId: 'p1', model: 'b', status: 'rate', now: NOW });
  store = markModelHealth(store, { profileId: 'p2', model: 'a', status: 'error', now: NOW });
  const one = resetModelHealth(store, 'p1', 'a');
  assert.equal(Object.keys(one.entries).length, 2);
  assert.equal(Boolean(one.entries[healthKey('p1', 'a')]), false);
  assert.equal(Boolean(one.entries[healthKey('p1', 'b')]), true);
  const profile = resetModelHealth(store, 'p1');
  assert.deepEqual(Object.keys(profile.entries), [healthKey('p2', 'a')]);
  assert.deepEqual(resetModelHealth(store).entries, {});
});
