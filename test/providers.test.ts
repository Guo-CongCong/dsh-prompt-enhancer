import test from 'node:test';
import assert from 'node:assert/strict';
import {
  activeProfile,
  emptyStore,
  maskKey,
  modelCandidates,
  normalizeTimeoutMs,
  removeProfile,
  sanitizeStore,
  setActive,
  setGlobalFallback,
  toPublic,
  upsertProfile,
  validateDraft,
  type ProviderStore,
} from '../src/core/providers.js';

const NOW = '2026-11-18T00:00:00.000Z';
let seq = 0;
const nextId = () => `pv-${++seq}`;

function draft(over: Record<string, unknown> = {}) {
  return { name: 'DeepSeek 官方', baseURL: 'https://api.deepseek.com', apiKey: 'sk-1234567890', model: 'deepseek-chat', ...over };
}

test('校验：缺字段时给出可照着改的中文提示', () => {
  assert.equal((validateDraft({}) as { error: string }).error, '请填写配置名称');
  assert.match((validateDraft(draft({ name: '  ' })) as { error: string }).error, /配置名称/);
  assert.match((validateDraft(draft({ baseURL: '' })) as { error: string }).error, /API 地址/);
  assert.match((validateDraft(draft({ model: '' })) as { error: string }).error, /模型名称/);
  assert.match((validateDraft(draft({ apiKey: 'short' })) as { error: string }).error, /至少 8 个字符/);
});

test('校验：地址必须 http(s)，去掉结尾斜杠', () => {
  assert.match((validateDraft(draft({ baseURL: 'ftp://x.com' })) as { error: string }).error, /http/);
  assert.match((validateDraft(draft({ baseURL: 'api.deepseek.com' })) as { error: string }).error, /http/);
  const ok = validateDraft(draft({ baseURL: 'https://api.deepseek.com/v1/' }));
  assert.equal(ok.ok, true);
  assert.equal((ok as { value: { baseURL: string } }).value.baseURL, 'https://api.deepseek.com/v1');
});

test('脱敏：只露尾部 4 位', () => {
  assert.equal(maskKey('sk-1234567890abcd'), '************abcd');
  assert.equal(maskKey('short'), '*****');
  assert.equal(maskKey(''), '');
});

test('新增：第一条自动成为当前配置', () => {
  const r = upsertProfile(emptyStore(), validateDraft(draft()).ok ? (validateDraft(draft()) as any).value : ({} as never), NOW, nextId);
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.store.items.length, 1);
  assert.equal(r.store.activeId, r.item.id);
});

test('更新：apiKey 留空表示保持原 key，不用重新粘贴', () => {
  const created = upsertProfile(emptyStore(), (validateDraft(draft()) as any).value, NOW, nextId);
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const updated = upsertProfile(
    created.store,
    (validateDraft(draft({ id: created.item.id, name: '改名', apiKey: '' })) as any).value,
    NOW,
    nextId,
  );
  assert.equal(updated.ok, true);
  if (!updated.ok) return;
  assert.equal(updated.item.name, '改名');
  assert.equal(updated.item.apiKey, 'sk-1234567890', '原 key 必须保留');
});

test('新增：缺 key 时直接拒绝，不依赖前端拦截', () => {
  const r = upsertProfile(emptyStore(), (validateDraft(draft({ apiKey: '' })) as any).value, NOW, nextId);
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.match(r.error, /API key/);
});

test('删除：删掉当前配置后自动回退到剩余的第一条', () => {
  let store: ProviderStore = emptyStore();
  const a = upsertProfile(store, (validateDraft(draft({ name: 'A' })) as any).value, NOW, nextId);
  if (!a.ok) return;
  store = a.store;
  const b = upsertProfile(store, (validateDraft(draft({ name: 'B' })) as any).value, NOW, nextId);
  if (!b.ok) return;
  store = b.store;
  // 当前是 A（第一条），删掉 A 后应回退到 B
  store = setActive(store, store.items[0].id);
  const after = removeProfile(store, store.items[0].id);
  assert.equal(after.items.length, 1);
  assert.equal(after.activeId, after.items[0].id);
});

test('切换：指向不存在的 id 时保持原状，不写坏文件', () => {
  const created = upsertProfile(emptyStore(), (validateDraft(draft()) as any).value, NOW, nextId);
  if (!created.ok) return;
  const next = setActive(created.store, 'not-exist');
  assert.equal(next.activeId, created.store.activeId);
});

test('读取：文件被手改坏时退化为空配置，不抛错', () => {
  assert.deepEqual(sanitizeStore(null), emptyStore());
  assert.deepEqual(sanitizeStore({ items: 'oops' }), emptyStore());
  const partial = sanitizeStore({ activeId: 'x', items: [{ id: 'a', name: 'A', baseURL: 'https://a', model: 'm', apiKey: 'k' }] });
  assert.equal(partial.items.length, 1);
  assert.equal(partial.activeId, 'a', 'activeId 失效时回退第一条');
  const cleared = sanitizeStore({ activeId: null, items: [{ id: 'a', name: 'A', baseURL: 'https://a', model: 'm', apiKey: 'k' }] });
  assert.equal(cleared.activeId, null, '显式 null 表示不使用配置，不能被第一条覆盖');
  const missing = sanitizeStore({ items: [{ id: 'b', name: 'B', baseURL: 'https://b', model: 'm', apiKey: 'k' }] });
  assert.equal(missing.activeId, 'b', '缺字段仍回退第一条');
});

test('modelCandidates：主模型去重并最多 40 个，保持池顺序', () => {
  const pool = ['main', ...Array.from({ length: 45 }, (_, index) => `m-${index}`)];
  const candidates = modelCandidates({ model: 'main', modelPool: pool });
  assert.equal(candidates.length, 40);
  assert.equal(candidates[0], 'main');
  assert.equal(candidates.filter((item) => item === 'main').length, 1);
  assert.equal(candidates[1], 'm-0');
  assert.equal(candidates[39], 'm-38');
});

test('activeProfile：没有 activeId 时返回 null，调用方才能回退其它通道', () => {
  const store = emptyStore();
  assert.equal(activeProfile(store), null);
});

test('modelPool：去空、去重、保序并最多保留 40 个', () => {
  const many = Array.from({ length: 45 }, (_, index) => `model-${index}`);
  const result = validateDraft(draft({ modelPool: ['  fallback-a  ', '', 'fallback-a', 'fallback-b', ...many] }));
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.modelPool?.length, 40);
  assert.deepEqual(result.value.modelPool?.slice(0, 2), ['fallback-a', 'fallback-b']);
});

test('modelPool：单个模型名超过 64 字符时给出可操作错误', () => {
  const result = validateDraft(draft({ modelPool: ['x'.repeat(65)] }));
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.error, /64/);
});

test('旧 fallbackModel：读取时迁移为 modelPool，候选顺序为 [主模型, 兜底]', () => {
  const store = sanitizeStore({
    items: [{ id: 'a', name: 'A', baseURL: 'https://a', model: 'main', fallbackModel: 'old-fallback', apiKey: 'k' }],
  });
  const item = store.items[0];
  assert.deepEqual(item.modelPool, ['old-fallback']);
  assert.deepEqual(modelCandidates(item), ['main', 'old-fallback']);
  assert.deepEqual(toPublic(item).modelPool, ['old-fallback']);
  assert.equal(toPublic(item).fallbackModel, 'old-fallback');
});

test('globalFallback：默认关闭，最多 3 个且只保留现存配置；删除配置同步移除', () => {
  const a = upsertProfile(emptyStore(), (validateDraft(draft({ name: 'A' })) as any).value, NOW, nextId);
  assert.equal(a.ok, true);
  if (!a.ok) return;
  const b = upsertProfile(a.store, (validateDraft(draft({ name: 'B' })) as any).value, NOW, nextId);
  assert.equal(b.ok, true);
  if (!b.ok) return;
  const c = upsertProfile(b.store, (validateDraft(draft({ name: 'C' })) as any).value, NOW, nextId);
  assert.equal(c.ok, true);
  if (!c.ok) return;
  const d = upsertProfile(c.store, (validateDraft(draft({ name: 'D' })) as any).value, NOW, nextId);
  assert.equal(d.ok, true);
  if (!d.ok) return;
  assert.deepEqual(d.store.globalFallback, { enabled: false, order: [] });
  const invalid = setGlobalFallback(d.store, { enabled: true, order: [] });
  assert.equal(invalid.ok, false);
  const set = setGlobalFallback(d.store, {
    enabled: true,
    order: [d.store.items[1].id, d.store.items[0].id, d.store.items[1].id, 'not-exist', d.store.items[2].id, d.store.items[3].id],
  });
  assert.equal(set.ok, true);
  if (!set.ok) return;
  assert.deepEqual(set.globalFallback.order, [d.store.items[1].id, d.store.items[0].id, d.store.items[2].id]);
  const removed = removeProfile(set.store, set.globalFallback.order[1]);
  assert.equal(removed.globalFallback?.order.includes(set.globalFallback.order[1]), false);
  const migrated = sanitizeStore({ items: d.store.items, globalFallback: { enabled: true, order: ['bad', d.store.items[0].id] } });
  assert.deepEqual(migrated.globalFallback, { enabled: true, order: [d.store.items[0].id] });
});

test('保存：写 modelPool 并保留旧 fallbackModel 镜像首项', () => {
  const created = upsertProfile(
    emptyStore(),
    (validateDraft(draft({ modelPool: ['fallback-a', 'fallback-b'] })) as any).value,
    NOW,
    nextId,
  );
  assert.equal(created.ok, true);
  if (!created.ok) return;
  assert.deepEqual(created.item.modelPool, ['fallback-a', 'fallback-b']);
  assert.equal(created.item.fallbackModel, 'fallback-a');
  const publicItem = toPublic(created.item);
  assert.deepEqual(publicItem.modelPool, ['fallback-a', 'fallback-b']);
  assert.equal(publicItem.fallbackModel, 'fallback-a');
});

test('编辑：显式提交空 modelPool 时清空旧兜底字段', () => {
  const created = upsertProfile(
    emptyStore(),
    (validateDraft(draft({ fallbackModel: 'fallback-a' })) as any).value,
    NOW,
    nextId,
  );
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const updated = upsertProfile(
    created.store,
    (validateDraft(draft({ id: created.item.id, modelPool: [], apiKey: '' })) as any).value,
    NOW,
    nextId,
  );
  assert.equal(updated.ok, true);
  if (!updated.ok) return;
  assert.equal(updated.item.modelPool, undefined);
  assert.equal(updated.item.fallbackModel, undefined);
});

test('备用超时：默认、上下限夹紧与非法值回退', () => {
  assert.equal(normalizeTimeoutMs(undefined), null);
  assert.equal(normalizeTimeoutMs(0), 5_000);
  assert.equal(normalizeTimeoutMs(4_200), 5_000);
  assert.equal(normalizeTimeoutMs(45_000), 45_000);
  assert.equal(normalizeTimeoutMs(120_000), 90_000);
  assert.equal(normalizeTimeoutMs('abc'), null);
  const created = upsertProfile(
    emptyStore(),
    (validateDraft(draft({ backupTimeoutMs: 45_000 })) as any).value,
    NOW,
    nextId,
  );
  assert.equal(created.ok, true);
  if (!created.ok) return;
  assert.equal(created.item.backupTimeoutMs, 45_000);
  assert.equal(toPublic(created.item).backupTimeoutMs, 45_000);
});

test('备用超时：编辑时 null 清除回默认，未提交时保持原值', () => {
  const created = upsertProfile(
    emptyStore(),
    (validateDraft(draft({ backupTimeoutMs: 60_000 })) as any).value,
    NOW,
    nextId,
  );
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const kept = upsertProfile(
    created.store,
    (validateDraft(draft({ id: created.item.id, apiKey: '' })) as any).value,
    NOW,
    nextId,
  );
  assert.equal(kept.ok, true);
  if (!kept.ok) return;
  assert.equal(kept.item.backupTimeoutMs, 60_000);
  const cleared = upsertProfile(
    kept.store,
    (validateDraft(draft({ id: created.item.id, apiKey: '', backupTimeoutMs: null })) as any).value,
    NOW,
    nextId,
  );
  assert.equal(cleared.ok, true);
  if (!cleared.ok) return;
  assert.equal(cleared.item.backupTimeoutMs, undefined);
});

test('备用超时：modelTimeouts 逐模型保留，坏条目丢弃', () => {
  const created = upsertProfile(
    emptyStore(),
    (validateDraft(draft({ modelTimeouts: { 'slow-model': 70_000, bad: 'x' } })) as any).value,
    NOW,
    nextId,
  );
  assert.equal(created.ok, true);
  if (!created.ok) return;
  assert.deepEqual(created.item.modelTimeouts, { 'slow-model': 70_000 });
  assert.deepEqual(toPublic(created.item).modelTimeouts, { 'slow-model': 70_000 });
  const sanitized = sanitizeStore({ items: [{ ...created.item, backupTimeoutMs: 999_999, modelTimeouts: { m: 1 } }] });
  assert.equal(sanitized.items[0].backupTimeoutMs, 90_000);
  assert.deepEqual(sanitized.items[0].modelTimeouts, { m: 5_000 });
});
