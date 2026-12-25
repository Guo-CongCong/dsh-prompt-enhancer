import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveConfig } from '../src/config.js';
import { computeAccessPolicy } from '../src/core/access-policy.js';
import {
  clearModelListCache,
  modelListCacheSize,
  MODEL_LIST_CACHE_LIMIT,
  mountPreviewRoute,
  PREVIEW_ROUTE_PREFIX,
} from '../src/host/preview-route.js';
import type { RawConfig } from '../src/types.js';

const STATS = { steps: 0, injected: 0, skipped: 0, repeats: 0, injectSkips: {}, lastReason: '', updatedAt: '' };
const CLIENT_SOURCE = readFileSync(join(process.cwd(), 'client', 'index.js'), 'utf8');

function makeWebServer() {
  const routes = new Map<string, (req: any, res: any) => unknown>();
  return {
    routes,
    register(route: { path: string; handler: (req: any, res: any) => unknown }) {
      routes.set(route.path, route.handler);
      return () => routes.delete(route.path);
    },
  };
}

function makeRes() {
  const emitter = new EventEmitter();
  const out = { status: 0, body: '' };
  return {
    out,
    writableEnded: false,
    writeHead(status: number) {
      out.status = status;
    },
    flushHeaders() {},
    write(chunk: string) {
      out.body += chunk;
      return true;
    },
    end(body?: string) {
      if (typeof body === 'string') out.body += body;
      this.writableEnded = true;
    },
    on(event: 'close', listener: () => void) {
      emitter.on(event, listener);
    },
    off(event: 'close', listener: () => void) {
      emitter.off(event, listener);
    },
  };
}

function makeReq(method: string, url: string, payload?: unknown) {
  if (payload === undefined) return { method, url };
  return Object.assign(Readable.from([Buffer.from(JSON.stringify(payload), 'utf8')]), { method, url });
}

async function call(
  server: ReturnType<typeof makeWebServer>,
  method: string,
  path: string,
  payload?: unknown,
): Promise<any> {
  const url = `${PREVIEW_ROUTE_PREFIX}${path}`;
  const handler = server.routes.get(url.split('?')[0]);
  assert.ok(handler, `route not mounted: ${method} ${url}`);
  const res = makeRes();
  await handler(makeReq(method, url, payload), res);
  return res.out.body.trim().length > 0 ? JSON.parse(res.out.body) : {};
}

function jsonResponse(payload: unknown) {
  return {
    ok: true,
    status: 200,
    headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'application/json' : null) },
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

interface MountOptions {
  raw?: RawConfig;
  allowed?: string[];
  policyHolder?: { cloudEnabled?: boolean; ownKey?: boolean; allowed: string[] };
  onAccessDenied?: (entry: string, policy: unknown) => void;
}

function mount(server: ReturnType<typeof makeWebServer>, options: MountOptions = {}) {
  const raw = options.raw ?? { cloud: { enabled: true }, channel: { ownKey: true } };
  const config = resolveConfig({ profile: raw });
  const holder = options.policyHolder;
  return mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config,
    version: '0.53.39',
    snapshot: () => STATS,
    ...(options.onAccessDenied ? { onAccessDenied: options.onAccessDenied } : {}),
    ...(holder || options.allowed
      ? {
          policy: () =>
            computeAccessPolicy({
              disposed: false,
              configuredEnabled: config.values.enabled,
              runtimeEnabled: true,
              managedLocked: false,
              pathDisabled: false,
              cloudEnabled: holder?.cloudEnabled ?? config.values.cloudEnabled,
              channelHostModel: config.values.channelHostModel,
              channelOwnKey: holder?.ownKey ?? config.values.channelOwnKey,
              channelAllowedProviders: holder ? holder.allowed : (options.allowed ?? []),
            }),
        }
      : {}),
  });
}

function withStateDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const previous = process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  clearModelListCache();
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      clearModelListCache();
      if (previous === undefined) delete process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
      else process.env.DSH_PROMPT_ENHANCER_STATE_DIR = previous;
      rmSync(dir, { recursive: true, force: true });
    });
}

async function saveProfile(
  server: ReturnType<typeof makeWebServer>,
  payload: Record<string, unknown>,
): Promise<any> {
  const res = await call(server, 'POST', '/providers', payload);
  assert.equal(res.ok, true, `save failed: ${JSON.stringify(res).slice(0, 200)}`);
  return res;
}

test('C05 POST /providers：有效/更新/无效均 0 fetch，返回 formatOnly:true 与 probed:false', async () => {
  await withStateDir('pe-c05-save-', async () => {
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error('save must not fetch');
    }) as unknown as typeof fetch;
    try {
      const server = makeWebServer();
      mount(server);
      const created = await call(server, 'POST', '/providers', {
        name: '有效配置',
        baseURL: 'https://api.example.com/v1',
        apiKey: 'sk-valid-12345678',
        model: 'model-a',
      });
      assert.equal(created.ok, true);
      assert.equal(created.formatOnly, true);
      assert.equal(created.probed, false);
      assert.equal(created.item.apiKey, undefined, '响应不得回传明文 key');
      assert.equal(fetchCalls, 0, '保存有效配置 0 fetch');

      const updated = await call(server, 'POST', '/providers', {
        id: created.item.id,
        name: '有效配置改名',
        baseURL: 'https://api.example.com/v1',
        apiKey: '',
        model: 'model-b',
      });
      assert.equal(updated.ok, true);
      assert.equal(updated.item.id, created.item.id);
      assert.equal(updated.item.model, 'model-b');
      assert.equal(updated.formatOnly, true);
      assert.equal(updated.probed, false);
      assert.equal(fetchCalls, 0, '更新配置 0 fetch');

      const invalid = await call(server, 'POST', '/providers', {
        name: '坏地址',
        baseURL: 'not-a-url',
        apiKey: 'sk-valid-12345678',
        model: 'model-a',
      });
      assert.equal(invalid.ok, false);
      assert.equal(typeof invalid.error, 'string');
      assert.equal(invalid.formatOnly, undefined);
      assert.equal(fetchCalls, 0, '无效配置 0 fetch');

      const listed = await call(server, 'GET', '/providers', undefined);
      assert.equal(listed.ok, true);
      assert.equal(listed.items.length, 1, '无效保存不得落盘');
      assert.equal(listed.items[0].model, 'model-b');
      assert.equal(listed.policy.channels.ownKey, true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test('C05 /providers/models 与 /providers/test：策略/通道门禁、已保存 id 白名单、无 id 草稿 ownKey 规则', async () => {
  await withStateDir('pe-c05-gate-', async () => {
    const originalFetch = globalThis.fetch;
    let fetchCalls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      const target = String(url);
      fetchCalls.push(target);
      if (target.endsWith('/models')) {
        return jsonResponse({ data: [{ id: 'model-a' }, { id: 'model-b' }] });
      }
      if (target.endsWith('/chat/completions')) {
        return jsonResponse({ choices: [{ message: { content: 'ok' } }] });
      }
      throw new Error(`unexpected fetch ${target}`);
    }) as unknown as typeof fetch;
    try {
      // 策略/通道拒绝
      const deniedCases: Array<{ name: string; raw: RawConfig; error: string }> = [
        {
          name: 'master-off',
          raw: { enabled: false, cloud: { enabled: true }, channel: { ownKey: true } },
          error: 'access_denied',
        },
        {
          name: 'cloud-off',
          raw: { cloud: { enabled: false }, channel: { ownKey: true } },
          error: 'channel_not_allowed',
        },
        {
          name: 'ownkey-off',
          raw: { cloud: { enabled: true }, channel: { ownKey: false } },
          error: 'channel_not_allowed',
        },
      ];
      const deniedEntries: string[] = [];
      for (const item of deniedCases) {
        const server = makeWebServer();
        mount(server, { raw: item.raw, onAccessDenied: (entry) => deniedEntries.push(`${item.name}:${entry}`) });
        const models = await call(server, 'POST', '/providers/models', {
          baseURL: 'https://draft.example/v1',
          apiKey: 'sk-draft-12345678',
        });
        assert.equal(models.ok, false, `${item.name} models`);
        assert.equal(models.error, item.error, `${item.name} models error`);
        assert.ok(models.purpose, `${item.name} models purpose`);
        assert.ok(models.policy, `${item.name} models policy`);
        const probe = await call(server, 'POST', '/providers/test', {
          name: '草稿',
          baseURL: 'https://draft.example/v1',
          apiKey: 'sk-draft-12345678',
          model: 'model-a',
        });
        assert.equal(probe.ok, false, `${item.name} test`);
        assert.equal(probe.error, item.error, `${item.name} test error`);
        assert.ok(probe.purpose, `${item.name} test purpose`);
        assert.equal(fetchCalls.length, 0, `${item.name} 0 fetch`);
      }

      // 有限白名单：已保存 B 被拦截，已保存 A 允许；无 id 草稿按 ownKey 语义允许并保留授权范围
      const server = makeWebServer();
      const holder = { allowed: [] as string[] };
      mount(server, { policyHolder: holder });
      const savedA = await saveProfile(server, {
        name: 'A',
        baseURL: 'https://a.example/v1',
        apiKey: 'sk-aaaa-12345678',
        model: 'model-a',
      });
      const savedB = await saveProfile(server, {
        name: 'B',
        baseURL: 'https://b.example/v1',
        apiKey: 'sk-bbbb-12345678',
        model: 'model-b',
      });
      holder.allowed = [savedA.item.id];

      const blockedModels = await call(server, 'POST', '/providers/models', { id: savedB.item.id });
      assert.equal(blockedModels.ok, false);
      assert.equal(blockedModels.error, 'provider_not_allowed');
      assert.equal(blockedModels.profileId, savedB.item.id);
      assert.equal(fetchCalls.length, 0);

      const blockedTest = await call(server, 'POST', '/providers/test', { id: savedB.item.id });
      assert.equal(blockedTest.ok, false);
      assert.equal(blockedTest.error, 'provider_not_allowed');
      assert.equal(blockedTest.profileId, savedB.item.id);
      assert.ok(blockedTest.purpose);
      assert.equal(fetchCalls.length, 0);

      const allowedModels = await call(server, 'POST', '/providers/models', { id: savedA.item.id });
      assert.equal(allowedModels.ok, true);
      assert.equal(allowedModels.count, 2);
      assert.equal(fetchCalls.length, 1);
      assert.ok(fetchCalls[0].startsWith('https://a.example/v1'));
      assert.deepEqual(allowedModels.policy.channels.profiles, [savedA.item.id]);
      assert.match(String(allowedModels.authorizationHint), new RegExp(savedA.item.id));
      assert.equal(String(allowedModels.authorizationHint).includes(savedB.item.id), false);
      assert.ok(allowedModels.purpose);

      const allowedTest = await call(server, 'POST', '/providers/test', { id: savedA.item.id });
      assert.equal(allowedTest.ok, true);
      assert.equal(typeof allowedTest.latencyMs, 'number');
      assert.equal(allowedTest.modelExists, true);
      assert.equal(allowedTest.modelCount, 2);
      assert.ok(allowedTest.purpose);
      assert.ok(allowedTest.policy);
      assert.equal(fetchCalls.length, 3, 'test 发起 models + 一次最小对话请求');

      // 无 id 草稿在 ownKey 授权但 allowedProviders 受限时允许，响应仍保留受限授权范围
      const draftModels = await call(server, 'POST', '/providers/models', {
        baseURL: 'https://draft.example/v1',
        apiKey: 'sk-draft-12345678',
      });
      assert.equal(draftModels.ok, true);
      assert.deepEqual(draftModels.policy.channels.profiles, [savedA.item.id]);
      assert.ok(draftModels.authorizationHint);
      assert.ok(fetchCalls.some((url) => url.startsWith('https://draft.example/v1')));

      const draftTest = await call(server, 'POST', '/providers/test', {
        name: '草稿',
        baseURL: 'https://draft.example/v1',
        apiKey: 'sk-draft-12345678',
        model: 'model-b',
      });
      assert.equal(draftTest.ok, true);
      assert.deepEqual(draftTest.policy.channels.profiles, [savedA.item.id]);
      assert.ok(draftTest.purpose);
      assert.ok(deniedEntries.includes('master-off:providers/models'));
      assert.ok(deniedEntries.includes('cloud-off:providers/test'));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test('C05 /providers/auto：先策略/通道/非受限白名单，未 confirm:true 时 confirmation_required 且 0 探测 0 保存', async () => {
  await withStateDir('pe-c05-auto-', async () => {
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    const urls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      fetchCalls += 1;
      urls.push(String(url));
      return jsonResponse({ data: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }] });
    }) as unknown as typeof fetch;
    try {
      const deniedCases: Array<{
        name: string;
        raw: RawConfig;
        holder?: { allowed: string[] };
        error: string;
      }> = [
        {
          name: 'master-off',
          raw: { enabled: false, cloud: { enabled: true }, channel: { ownKey: true } },
          error: 'access_denied',
        },
        {
          name: 'cloud-off',
          raw: { cloud: { enabled: false }, channel: { ownKey: true } },
          error: 'channel_not_allowed',
        },
        {
          name: 'ownkey-off',
          raw: { cloud: { enabled: true }, channel: { ownKey: false } },
          error: 'channel_not_allowed',
        },
        {
          name: 'restricted-allowed-providers',
          raw: { cloud: { enabled: true }, channel: { ownKey: true, allowedProviders: ['direct'] } },
          error: 'provider_not_allowed',
        },
      ];
      for (const item of deniedCases) {
        const server = makeWebServer();
        mount(server, { raw: item.raw });
        const res = await call(server, 'POST', '/providers/auto', {
          apiKey: 'sk-deep-12345678',
          confirm: true,
        });
        assert.equal(res.ok, false, item.name);
        assert.equal(res.error, item.error, item.name);
        assert.equal(res.probed, false, `${item.name} probed false`);
        assert.equal(res.saved, false, `${item.name} saved false`);
        assert.ok(res.purpose, `${item.name} purpose`);
        assert.equal(fetchCalls, 0, `${item.name} 0 fetch`);
        const listed = await call(server, 'GET', '/providers', undefined);
        assert.equal(listed.items.length, 0, `${item.name} 0 saved`);
      }

      const server = makeWebServer();
      mount(server);
      for (const body of [
        { apiKey: 'sk-deep-12345678' },
        { apiKey: 'sk-deep-12345678', confirm: false },
        { apiKey: 'sk-deep-12345678', confirm: 'true' },
      ]) {
        const res = await call(server, 'POST', '/providers/auto', body);
        assert.equal(res.ok, false);
        assert.equal(res.error, 'confirmation_required');
        assert.equal(res.reason, 'confirmation_required');
        assert.equal(res.probed, false);
        assert.equal(res.saved, false);
        assert.ok(res.purpose);
        assert.equal(fetchCalls, 0, '未确认前 0 探测');
      }
      const beforeConfirm = await call(server, 'GET', '/providers', undefined);
      assert.equal(beforeConfirm.items.length, 0, '未确认前 0 保存');

      const confirmed = await call(server, 'POST', '/providers/auto', {
        apiKey: 'sk-deep-12345678',
        confirm: true,
      });
      assert.equal(confirmed.ok, true);
      assert.equal(confirmed.probed, true);
      assert.equal(confirmed.saved, true);
      assert.ok(confirmed.vendor);
      assert.equal(confirmed.item.baseURL.includes('api.deepseek.com'), true);
      assert.equal(confirmed.item.apiKey, undefined, '响应不得回传明文 key');
      assert.ok(confirmed.purpose);
      assert.ok(confirmed.policy);
      assert.ok(urls.length >= 1);
      const afterConfirm = await call(server, 'GET', '/providers', undefined);
      assert.equal(afterConfirm.items.length, 1);
      assert.equal(afterConfirm.policy.channels.ownKey, true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test('C05 modelListCache：容量 ≤32；保存/更新/删除/撤销许可后立即失效', async () => {
  await withStateDir('pe-c05-cache-', async () => {
    assert.ok(MODEL_LIST_CACHE_LIMIT <= 32, '缓存上限必须 ≤32');
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async (url: string) => {
      fetchCalls += 1;
      if (String(url).endsWith('/models')) return jsonResponse({ data: [{ id: 'model-a' }] });
      return jsonResponse({ choices: [{ message: { content: 'ok' } }] });
    }) as unknown as typeof fetch;
    try {
      const server = makeWebServer();
      const holder = { allowed: [] as string[] };
      mount(server, { policyHolder: holder });
      for (let index = 0; index < 40; index += 1) {
        const res = await call(server, 'POST', '/providers/models', {
          baseURL: `https://m${index}.example/v1`,
          apiKey: `sk-cache-${index}-12345678`,
        });
        assert.equal(res.ok, true);
      }
      assert.equal(fetchCalls, 40);
      assert.ok(modelListCacheSize() <= 32, `缓存容量必须 ≤32，实际 ${modelListCacheSize()}`);
      assert.ok(modelListCacheSize() > 0);

      const saved = await saveProfile(server, {
        name: 'A',
        baseURL: 'https://a.example/v1',
        apiKey: 'sk-aaaa-12345678',
        model: 'model-a',
      });
      assert.equal(modelListCacheSize(), 0, '保存后缓存失效');
      holder.allowed = [saved.item.id];

      const first = await call(server, 'POST', '/providers/models', { id: saved.item.id });
      assert.equal(first.ok, true);
      assert.equal(modelListCacheSize(), 1, '成功拉取后写入缓存');

      const updated = await call(server, 'POST', '/providers', {
        id: saved.item.id,
        name: 'A 更新',
        baseURL: 'https://a.example/v1',
        apiKey: '',
        model: 'model-a2',
      });
      assert.equal(updated.ok, true);
      assert.equal(updated.formatOnly, true);
      assert.equal(updated.probed, false);
      assert.equal(modelListCacheSize(), 0, '更新后缓存失效');

      const second = await call(server, 'POST', '/providers/models', { id: saved.item.id });
      assert.equal(second.ok, true);
      assert.equal(modelListCacheSize(), 1);

      const removed = await call(server, 'DELETE', `/providers?id=${encodeURIComponent(saved.item.id)}`);
      assert.equal(removed.ok, true);
      assert.equal(removed.policy.channels.ownKey, true);
      assert.ok(removed.authorizationHint);
      assert.equal(modelListCacheSize(), 0, '删除后缓存失效');

      // 重新保存并缓存，再撤销白名单许可（通道集合变化）→ 缓存失效
      const savedAgain = await saveProfile(server, {
        name: 'A2',
        baseURL: 'https://a2.example/v1',
        apiKey: 'sk-aaaa-87654321',
        model: 'model-a',
      });
      holder.allowed = [savedAgain.item.id];
      const third = await call(server, 'POST', '/providers/models', { id: savedAgain.item.id });
      assert.equal(third.ok, true);
      assert.equal(modelListCacheSize(), 1);
      holder.allowed = ['revoked-other-profile'];
      const revoked = await call(server, 'POST', '/providers/models', { id: savedAgain.item.id });
      assert.equal(revoked.ok, false);
      assert.equal(revoked.error, 'provider_not_allowed');
      assert.equal(modelListCacheSize(), 0, '撤销/变更通道许可后缓存失效');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test('C05 /state 的 enabled+policy 与客户端读取路径/禁用入口/提示文案/auto 确认一致', async () => {
  const server = makeWebServer();
  mount(server, {
    raw: { enabled: false, cloud: { enabled: true }, channel: { hostModel: true, ownKey: true } },
  });
  const state = await call(server, 'GET', '/state', undefined);
  assert.equal(state.ok, true);
  assert.equal(state.enabled, false);
  assert.ok(state.policy);
  assert.equal(state.policy.allowed, false);
  assert.equal(state.policy.reason, 'master_off');
  assert.equal(state.policy.channels.cloudEnabled, true);
  assert.equal(state.policy.channels.localTemplate, false);
  assert.equal(state.policy.channels.hostModel, false);
  assert.equal(state.policy.channels.ownKey, false);
  assert.deepEqual(state.policy.channels.profiles, []);

  // 客户端读取 /state 响应并保存到 runtime，再从 runtime.policy 派生入口策略
  const loadStateBlock = CLIENT_SOURCE.slice(
    CLIENT_SOURCE.indexOf('const loadState = React.useCallback'),
    CLIENT_SOURCE.indexOf('const retryMount = React.useCallback'),
  );
  assert.match(loadStateBlock, /fetch\(`\$\{API\}\/state\?source=client/);
  assert.match(loadStateBlock, /setRuntime\(value\)/);
  assert.match(CLIENT_SOURCE, /const policy = runtime && runtime\.policy && typeof runtime\.policy === 'object' \? runtime\.policy : null;/);
  assert.match(CLIENT_SOURCE, /const policyAllowed = !policy \|\| policy\.allowed !== false;/);

  // 只读原因 + 授权通道展示
  assert.match(CLIENT_SOURCE, /'data-pe-policy': policy\.allowed === false \? 'denied' : 'allowed'/);
  assert.match(CLIENT_SOURCE, /'data-pe-policy-reason': policy\.allowed === false \? String\(policy\.reason \|\| ''\) : ''/);
  assert.match(CLIENT_SOURCE, /policyReason_master_off/);
  assert.match(CLIENT_SOURCE, /policyReason_runtime_off/);
  assert.match(CLIENT_SOURCE, /policyReason_path_disabled/);
  assert.match(CLIENT_SOURCE, /policyReason_disposed/);
  assert.match(CLIENT_SOURCE, /policyChannelSummary/);
  assert.match(CLIENT_SOURCE, /policyBannerDenied/);
  assert.match(CLIENT_SOURCE, /policyBannerAllowed/);
  assert.match(CLIENT_SOURCE, /policyHostModel/);
  assert.match(CLIENT_SOURCE, /policyOwnKeyAll/);
  assert.match(CLIENT_SOURCE, /policyOwnKeyProfiles/);
  assert.match(CLIENT_SOURCE, /policyDirect/);

  // 被拒绝时禁用生成入口及请求短路
  const disabledSites = CLIENT_SOURCE.match(/disabled:[^\n]*!policyAllowed/g) ?? [];
  assert.ok(disabledSites.length >= 6, `生成入口禁用点应 ≥6，实际 ${disabledSites.length}`);
  assert.match(CLIENT_SOURCE, /if \(!policyAllowed\) \{\s*setRewriteError/);
  assert.match(CLIENT_SOURCE, /if \(!policyAllowed\) \{\s*setError/);

  // 保存仅校验格式提示（单配置/模型池/保存提示）
  assert.match(CLIENT_SOURCE, /providerSavedFormatOnly: '已保存（仅校验格式，未联网）'/);
  assert.match(CLIENT_SOURCE, /providerPoolSavedFormatOnly: '已填入并保存 \{count\} 个模型（仅校验格式，未联网）/);
  assert.match(CLIENT_SOURCE, /value\.formatOnly === true[\s\S]{0,120}t\('providerSavedFormatOnly'\)/);
  assert.match(CLIENT_SOURCE, /value\.formatOnly === true[\s\S]{0,120}t\('providerPoolSavedFormatOnly'\)/);
  assert.match(CLIENT_SOURCE, /providerSaveHint: '保存只校验格式，不会联网；拉取模型与测试连接才会联网，并受通道许可限制。'/);

  // models/test 目的说明 + 权限拒绝处理
  assert.match(CLIENT_SOURCE, /'data-pe-purpose': 'models'/);
  assert.match(CLIENT_SOURCE, /'data-pe-purpose': 'save'/);
  assert.match(CLIENT_SOURCE, /'data-pe-purpose': 'test'/);
  assert.match(CLIENT_SOURCE, /providerModelsPurpose: '拉取模型会向该地址发送 GET \/models 请求，需自配 API 许可。'/);
  assert.match(CLIENT_SOURCE, /providerTestPurpose: '测试连接会向该地址发送最小对话请求，需自配 API 许可。'/);
  assert.match(CLIENT_SOURCE, /value\.error === 'access_denied' \|\| value\.error === 'channel_not_allowed' \|\| value\.error === 'provider_not_allowed'/);
  assert.match(CLIENT_SOURCE, /setModelListError\(denied \? policyDeniedForResponse\(value\)/);
  assert.match(CLIENT_SOURCE, /const denied = value && \(value\.error === 'access_denied' \|\| value\.error === 'channel_not_allowed' \|\| value\.error === 'provider_not_allowed'\);/);

  // auto 必须显式确认后才发送 confirm:true
  assert.match(CLIENT_SOURCE, /onClick: \(\) => autoDetect\(false\)/);
  assert.match(CLIENT_SOURCE, /if \(confirmed !== true\) \{[\s\S]{0,120}setAutoConfirmOpen\(true\);/);
  assert.match(CLIENT_SOURCE, /'data-pe-auto-confirm': 'open'/);
  assert.match(CLIENT_SOURCE, /body: JSON\.stringify\(\{ apiKey: key, confirm: true \}\)/);
  const confirmedCheckIndex = CLIENT_SOURCE.indexOf('if (confirmed !== true)');
  const autoFetchIndex = CLIENT_SOURCE.indexOf('fetch(`${API}/providers/auto`');
  assert.ok(confirmedCheckIndex > 0 && autoFetchIndex > confirmedCheckIndex, '发送 confirm:true 必须位于确认检查之后');
  assert.match(CLIENT_SOURCE, /policyAutoNeedsAll: '自动识别会创建或改写任意服务商配置，需要全部自配 API 授权（当前受 allowedProviders 限制）'/);
  assert.match(CLIENT_SOURCE, /value\.error === 'confirmation_required' \? t\('providerAutoConfirm'\)/);

  // 保留清空结果功能，不新增 C07/C08 无痕清理 UI
  assert.match(CLIENT_SOURCE, /function clearResultsNow\(\)/);
  assert.match(CLIENT_SOURCE, /onClick: clearResultsNow/);
  assert.equal(/无痕|incognito|ephemeral|privateMode|wipeAll|stealth/i.test(CLIENT_SOURCE), false);
});