import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveConfig } from '../src/config.js';
import { computeAccessPolicy } from '../src/core/access-policy.js';
import { mountPreviewRoute, PREVIEW_ROUTE_PREFIX } from '../src/host/preview-route.js';
import { createHarness, SAMPLE_DEBUG, SAMPLE_WRITING } from './helpers.js';
import type { ResolvedConfig, RawConfig } from '../src/types.js';

const STATS = { steps: 0, injected: 0, skipped: 0, repeats: 0, injectSkips: {}, lastReason: '', updatedAt: '' };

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
    emit(event: 'close') {
      emitter.emit(event);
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
): Promise<{ body: any; res: ReturnType<typeof makeRes> }> {
  const url = `${PREVIEW_ROUTE_PREFIX}${path}`;
  const handler = server.routes.get(url);
  assert.ok(handler, `route not mounted: ${method} ${url}`);
  const res = makeRes();
  await handler(makeReq(method, url, payload), res);
  let body: any = {};
  try {
    body = res.out.body.trim().length > 0 ? JSON.parse(res.out.body) : {};
  } catch {
    body = {};
  }
  return { body, res };
}

function streamEvents(raw: string): Array<Record<string, any>> {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && line.startsWith('{'))
    .map((line) => JSON.parse(line) as Record<string, any>);
}

function mockJson(text: string) {
  return {
    ok: true,
    status: 200,
    headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'application/json' : null) },
    json: async () => ({ choices: [{ message: { content: text } }] }),
    text: async () => JSON.stringify({ choices: [{ message: { content: text } }] }),
  };
}

function mockSse(text: string) {
  const encoder = new TextEncoder();
  return {
    ok: true,
    status: 200,
    headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'text/event-stream' : null) },
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    }),
  };
}

function mockFail() {
  const payload = { error: { message: 'Invalid API key', type: 'invalid_request_error', code: 'invalid_api_key' } };
  return {
    ok: false,
    status: 401,
    headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'application/json' : null) },
    text: async () => JSON.stringify(payload),
    json: async () => payload,
  };
}

interface ChannelCase {
  name: string;
  raw: RawConfig;
  failA?: boolean;
  hostFailsFirst?: boolean;
  expected: {
    rewriteProvider: string;
    streamProvider: string;
    hostCalls: number;
    aCalls: number;
    bCalls: number;
    directCalls: number;
  };
}

async function saveProvider(
  server: ReturnType<typeof makeWebServer>,
  name: string,
  baseURL: string,
  apiKey: string,
  model: string,
): Promise<string> {
  const saved = await call(server, 'POST', '/providers', { name, baseURL, apiKey, model });
  assert.equal(saved.body.ok, true, `save provider failed: ${name}`);
  return String(saved.body.item.id);
}

async function runChannelCase(c: ChannelCase, withStream: boolean): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), `pe-c04-${c.name}-`));
  const previousState = process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
  const previousDirect = process.env.DEEPSEEK_API_KEY;
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  delete process.env.DEEPSEEK_API_KEY;
  writeFileSync(join(dir, 'secret.json'), JSON.stringify({ deepseekApiKey: 'sk-direct-abcdefgh1234' }), 'utf8');
  const server = makeWebServer();
  const config = resolveConfig({ profile: c.raw });
  let effectiveAllowed: string[] = Array.isArray(c.raw.channel?.allowedProviders)
    ? [...(c.raw.channel?.allowedProviders ?? [])]
    : [];
  const originalFetch = globalThis.fetch;
  const fetchCalls: Array<{ url: string; stream: boolean }> = [];
  let hostCalls = 0;
  globalThis.fetch = (async (url: string, init?: { body?: string }) => {
    const target = String(url);
    const stream = String(init?.body ?? '').includes('"stream":true');
    fetchCalls.push({ url: target, stream });
    if (target.includes('a.example')) {
      if (c.failA) return mockFail();
      return stream ? mockSse('A 通道改写结果，保留原始问题并给出处理建议。') : mockJson('A 通道改写结果，保留原始问题并给出处理建议。');
    }
    if (target.includes('b.example')) {
      return stream ? mockSse('B 通道改写结果，不应被未授权调用。') : mockJson('B 通道改写结果，不应被未授权调用。');
    }
    if (target.includes('api.deepseek.com')) {
      return stream ? mockSse('直连改写结果，保留原始问题。') : mockJson('直连改写结果，保留原始问题。');
    }
    throw new Error(`unexpected fetch ${target}`);
  }) as unknown as typeof fetch;

  try {
    const mounted = mountPreviewRoute({
      ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
      config,
      version: '0.53.39',
      snapshot: () => STATS,
      policy: () =>
        computeAccessPolicy({
          disposed: false,
          configuredEnabled: config.values.enabled,
          runtimeEnabled: true,
          managedLocked: false,
          pathDisabled: false,
          cloudEnabled: config.values.cloudEnabled,
          channelHostModel: config.values.channelHostModel,
          channelOwnKey: config.values.channelOwnKey,
          channelAllowedProviders: effectiveAllowed,
        }),
      llm: {
        listProviders: () => ['host-provider'],
        complete: async () => {
          hostCalls += 1;
          if (c.hostFailsFirst && hostCalls === 1) throw new Error('HTTP_429: rate limited');
          return { text: '宿主改写结果，保留原始问题并给出处理建议。' };
        },
        stream: async function* () {
          hostCalls += 1;
          if (c.hostFailsFirst && hostCalls === 1) throw new Error('HTTP_429: rate limited');
          yield { type: 'text-delta', text: '宿主改写结果，保留原始问题并给出处理建议。' };
        },
      },
    });
    assert.equal(mounted.mounted, true);

    const aId = await saveProvider(server, 'A', 'https://a.example/v1', 'sk-aaaa-12345678', 'model-a');
    const bId = await saveProvider(server, 'B', 'https://b.example/v1', 'sk-bbbb-12345678', 'model-b');
    effectiveAllowed = effectiveAllowed.map((item) => (item === 'A' ? aId : item === 'B' ? bId : item));
    await call(server, 'POST', '/providers/active', { id: aId });

    const rewrite = await call(server, 'POST', '/rewrite', { text: SAMPLE_DEBUG });
    assert.equal(rewrite.body.provider, c.expected.rewriteProvider, `${c.name} /rewrite provider: ${JSON.stringify(rewrite.body).slice(0, 600)}`);

    let streamProvider = '';
    if (withStream) {
      const stream = await call(server, 'POST', '/rewrite/stream', { text: SAMPLE_DEBUG });
      const events = streamEvents(stream.res.out.body);
      const done = events.find((event) => event.type === 'done');
      assert.ok(done, `${c.name} 流式应有 done`);
      streamProvider = String(done?.payload?.provider ?? '');
      assert.equal(streamProvider, c.expected.streamProvider, `${c.name} 流式 provider`);
      assert.equal(events.some((event) => event.type === 'error'), false, `${c.name} 流式不应报错`);
    }

    const aCalls = fetchCalls.filter((item) => item.url.includes('a.example')).length;
    const bCalls = fetchCalls.filter((item) => item.url.includes('b.example')).length;
    const directCalls = fetchCalls.filter((item) => item.url.includes('api.deepseek.com')).length;
    assert.equal(aCalls, c.expected.aCalls, `${c.name} A 通道调用次数`);
    assert.equal(bCalls, c.expected.bCalls, `${c.name} B 通道未被授权调用次数`);
    assert.equal(directCalls, c.expected.directCalls, `${c.name} direct 调用次数`);
    assert.equal(hostCalls, c.expected.hostCalls, `${c.name} 宿主调用次数`);
    assert.ok(bId.length > 0);
  } finally {
    globalThis.fetch = originalFetch;
    if (previousState === undefined) delete process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
    else process.env.DSH_PROMPT_ENHANCER_STATE_DIR = previousState;
    if (previousDirect === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = previousDirect;
    rmSync(dir, { recursive: true, force: true });
  }
}

test('C04 配置默认：cloud.enabled/hostModel/ownKey=false、allowedProviders=[]，旧 cloud.enabled=true 不自动扩权', () => {
  const defaults = resolveConfig({});
  assert.equal(defaults.values.cloudEnabled, false);
  assert.equal(defaults.values.channelHostModel, false);
  assert.equal(defaults.values.channelOwnKey, false);
  assert.deepEqual(defaults.values.channelAllowedProviders, []);

  const legacy = resolveConfig({ profile: { cloud: { enabled: true } } });
  assert.equal(legacy.values.cloudEnabled, true);
  assert.equal(legacy.values.channelHostModel, false);
  assert.equal(legacy.values.channelOwnKey, false);
  assert.deepEqual(legacy.values.channelAllowedProviders, []);
  const policy = computeAccessPolicy({
    disposed: false,
    configuredEnabled: legacy.values.enabled,
    runtimeEnabled: true,
    managedLocked: false,
    pathDisabled: false,
    cloudEnabled: legacy.values.cloudEnabled,
    channelHostModel: legacy.values.channelHostModel,
    channelOwnKey: legacy.values.channelOwnKey,
    channelAllowedProviders: legacy.values.channelAllowedProviders,
  });
  assert.equal(policy.allowed, true);
  assert.equal(policy.channels.localTemplate, true);
  assert.equal(policy.channels.cloudEnabled, true);
  assert.equal(policy.channels.hostModel, false);
  assert.equal(policy.channels.ownKey, false);
  assert.equal(policy.channels.direct, false);
  assert.deepEqual(policy.channels.profiles, []);

  const managed = resolveConfig({
    profile: { channel: { hostModel: false, ownKey: false } },
    managed: { channel: { hostModel: true, ownKey: true, allowedProviders: ['A'] } },
  });
  assert.ok(managed.lockedByPolicy.includes('channel.hostModel'));
  assert.ok(managed.lockedByPolicy.includes('channel.ownKey'));
  assert.ok(managed.lockedByPolicy.includes('channel.allowedProviders'));
  assert.equal(managed.values.channelHostModel, true);
  assert.equal(managed.values.channelOwnKey, true);
  assert.deepEqual(managed.values.channelAllowedProviders, ['A']);
});

test('C04 host 提交流水线：request.policy.cloudAllowed 必须为 cloud.enabled && channel.hostModel', async () => {
  const cases: Array<{ name: string; raw: RawConfig; expectCalls: number; expectSource: string }> = [
    { name: 'legacy-cloud-without-new-keys', raw: { cloud: { enabled: true } }, expectCalls: 0, expectSource: 'local' },
    {
      name: 'cloud-off-even-host-granted',
      raw: { cloud: { enabled: false }, channel: { hostModel: true } },
      expectCalls: 0,
      expectSource: 'local',
    },
    {
      name: 'ownKey-only-does-not-grant-host-pipeline',
      raw: { cloud: { enabled: true }, channel: { ownKey: true } },
      expectCalls: 0,
      expectSource: 'local',
    },
    {
      name: 'host-only',
      raw: { cloud: { enabled: true }, channel: { hostModel: true } },
      expectCalls: 1,
      expectSource: 'cloud',
    },
  ];
  for (const item of cases) {
    let calls = 0;
    const harness = createHarness({
      profile: { ...item.raw, interaction: { mode: 'auto' } },
      llm: {
        complete: async () => {
          calls += 1;
          return { text: `你是一名资深工程师。\n\n${SAMPLE_DEBUG}\n\n先给结论，再说明根因与修复方案。` };
        },
      },
    });
    try {
      const out = await harness.runtime.submit({ text: SAMPLE_DEBUG, sessionId: 's1', turnId: 't1', apply: true });
      assert.equal(calls, item.expectCalls, `${item.name} 模型调用次数`);
      assert.equal(out.result.source, item.expectSource, `${item.name} source`);
      assert.equal(out.applied, true, `${item.name} 本地增强仍应用`);
    } finally {
      harness.cleanup();
    }
  }
});

test('C04 /rewrite 与 /rewrite/stream 通道矩阵：cloud off / host only / ownKey only / host+ownKey / 白名单', async () => {
  await runChannelCase(
    {
      name: 'cloud-off',
      raw: { cloud: { enabled: false }, channel: { hostModel: true, ownKey: true } },
      expected: {
        rewriteProvider: 'local-template',
        streamProvider: 'local-template',
        hostCalls: 0,
        aCalls: 0,
        bCalls: 0,
        directCalls: 0,
      },
    },
    true,
  );
  await runChannelCase(
    {
      name: 'host-only',
      raw: { cloud: { enabled: true }, channel: { hostModel: true } },
      expected: {
        rewriteProvider: 'host-llm',
        streamProvider: 'host-llm',
        hostCalls: 2,
        aCalls: 0,
        bCalls: 0,
        directCalls: 0,
      },
    },
    true,
  );
  await runChannelCase(
    {
      name: 'ownkey-only',
      raw: { cloud: { enabled: true }, channel: { ownKey: true } },
      expected: {
        rewriteProvider: 'profile',
        streamProvider: 'profile',
        hostCalls: 0,
        aCalls: 2,
        bCalls: 0,
        directCalls: 0,
      },
    },
    true,
  );
  await runChannelCase(
    {
      name: 'host-plus-ownkey',
      raw: { cloud: { enabled: true }, channel: { hostModel: true, ownKey: true } },
      expected: {
        rewriteProvider: 'profile',
        streamProvider: 'profile',
        hostCalls: 0,
        aCalls: 2,
        bCalls: 0,
        directCalls: 0,
      },
    },
    true,
  );
  await runChannelCase(
    {
      name: 'allowed-a',
      raw: { cloud: { enabled: true }, channel: { ownKey: true, allowedProviders: ['A'] } },
      expected: {
        rewriteProvider: 'profile',
        streamProvider: 'profile',
        hostCalls: 0,
        aCalls: 2,
        bCalls: 0,
        directCalls: 0,
      },
    },
    true,
  );
  await runChannelCase(
    {
      name: 'allowed-a-direct-fails-to-direct',
      raw: { cloud: { enabled: true }, channel: { ownKey: true, allowedProviders: ['A', 'direct'] } },
      failA: true,
      expected: {
        rewriteProvider: 'deepseek-api',
        streamProvider: 'deepseek-api',
        hostCalls: 0,
        aCalls: 1,
        bCalls: 0,
        directCalls: 2,
      },
    },
    true,
  );
});

test('C04 白名单仅 A：A 失败不转 B/host/direct；active/fallback 返回授权范围且不联网', async () => {
  await runChannelCase(
    {
      name: 'allowed-a-fail',
      raw: { cloud: { enabled: true }, channel: { ownKey: true, allowedProviders: ['A'] } },
      failA: true,
      expected: {
        rewriteProvider: 'local-template',
        streamProvider: 'local-template',
        hostCalls: 0,
        aCalls: 1,
        bCalls: 0,
        directCalls: 0,
      },
    },
    true,
  );

  const dir = mkdtempSync(join(tmpdir(), 'pe-c04-active-'));
  const previous = process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error('local config operations must not fetch');
  }) as unknown as typeof fetch;
  const server = makeWebServer();
  let effectiveAllowed: string[] = ['A', 'direct'];
  try {
    mountPreviewRoute({
      ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
      config: resolveConfig({
        profile: { cloud: { enabled: true }, channel: { ownKey: true, allowedProviders: ['A', 'direct'] } },
      }),
      policy: () =>
        computeAccessPolicy({
          disposed: false,
          configuredEnabled: true,
          runtimeEnabled: true,
          managedLocked: false,
          pathDisabled: false,
          cloudEnabled: true,
          channelHostModel: false,
          channelOwnKey: true,
          channelAllowedProviders: effectiveAllowed,
        }),
      version: '0.53.39',
      snapshot: () => STATS,
    });
    const aId = await saveProvider(server, 'A', 'https://a.example/v1', 'sk-aaaa-12345678', 'model-a');
    const bId = await saveProvider(server, 'B', 'https://b.example/v1', 'sk-bbbb-12345678', 'model-b');
    effectiveAllowed = [aId, 'direct'];
    const activeB = await call(server, 'POST', '/providers/active', { id: bId });
    assert.equal(activeB.body.ok, true);
    assert.equal(activeB.body.authorized, false);
    assert.match(String(activeB.body.notice), /不在授权范围/);
    assert.deepEqual(activeB.body.policy.channels.profiles, [aId]);
    assert.equal(activeB.body.policy.channels.direct, true);

    const activeA = await call(server, 'POST', '/providers/active', { id: aId });
    assert.equal(activeA.body.authorized, true);
    assert.match(String(activeA.body.notice), /当前授权范围/);

    const fallback = await call(server, 'POST', '/providers/fallback', { enabled: true, order: [bId] });
    assert.equal(fallback.body.ok, true);
    assert.match(String(fallback.body.notice), /当前授权范围/);
    assert.deepEqual(fallback.body.policy.channels.profiles, [aId]);
    assert.equal(fetchCalls, 0, 'active/fallback 本地配置操作不得联网');
  } finally {
    globalThis.fetch = originalFetch;
    if (previous === undefined) delete process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
    else process.env.DSH_PROMPT_ENHANCER_STATE_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C04 仅本地授权：模板可用并保留既有 failure，不发网络也不调用宿主', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-c04-local-'));
  const previous = process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  let hostCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error('must not fetch');
  }) as unknown as typeof fetch;
  const server = makeWebServer();
  try {
    mountPreviewRoute({
      ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
      config: resolveConfig({
        profile: { cloud: { enabled: true }, channel: { hostModel: false, ownKey: false } },
      }),
      version: '0.53.39',
      snapshot: () => STATS,
      llm: { complete: async () => { hostCalls += 1; return { text: '不该调用宿主' }; } },
    });
    const res = await call(server, 'POST', '/rewrite', { text: SAMPLE_DEBUG });
    assert.equal(res.body.ok, true);
    assert.equal(res.body.provider, 'local-template');
    assert.ok(res.body.text.length > 0);
    assert.ok(res.body.failure, '本地模板仍保留既有 failure 说明');
    assert.equal(fetchCalls, 0);
    assert.equal(hostCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
    if (previous === undefined) delete process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
    else process.env.DSH_PROMPT_ENHANCER_STATE_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C04 fallbackPolicy=error 仅在授权通道实际尝试失败且已有配置时生效；无授权通道仍本地模板', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-c04-fberr-'));
  const previous = process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    return mockFail();
  }) as unknown as typeof fetch;
  try {
    // 有 active 配置但没有任何授权通道（ownKey=false, hostModel=false）→ 本地模板
    const serverLocal = makeWebServer();
    mountPreviewRoute({
      ctx: { get: (name: string) => (name === 'webServer' ? serverLocal : undefined) },
      config: resolveConfig({
        profile: {
          cloud: { enabled: true },
          channel: { fallback: 'error', hostModel: false, ownKey: false },
        },
      }),
      version: '0.53.39',
      snapshot: () => STATS,
    });
    await saveProvider(serverLocal, 'A', 'https://a.example/v1', 'sk-aaaa-12345678', 'model-a');
    const local = await call(serverLocal, 'POST', '/rewrite', { text: SAMPLE_DEBUG });
    assert.equal(local.body.provider, 'local-template');
    assert.equal(local.body.ok, true);
    assert.equal(fetchCalls, 0, '无授权通道不得调用 A');

    // 授权 ownKey，A 失败 → 硬失败（provider none / ok=false / 空文本）
    const serverOwn = makeWebServer();
    mountPreviewRoute({
      ctx: { get: (name: string) => (name === 'webServer' ? serverOwn : undefined) },
      config: resolveConfig({
        profile: { cloud: { enabled: true }, channel: { fallback: 'error', ownKey: true } },
      }),
      version: '0.53.39',
      snapshot: () => STATS,
    });
    await saveProvider(serverOwn, 'A', 'https://a.example/v1', 'sk-aaaa-12345678', 'model-a');
    const hard = await call(serverOwn, 'POST', '/rewrite', { text: SAMPLE_DEBUG });
    assert.equal(hard.body.provider, 'none');
    assert.equal(hard.body.ok, false);
    assert.equal(hard.body.text, '');
    assert.equal(fetchCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
    if (previous === undefined) delete process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
    else process.env.DSH_PROMPT_ENHANCER_STATE_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C04 retryEnabled/cloudRetry 不越授权：重试只留在授权的 A，不转未授权 B/direct/host', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-c04-retry-'));
  const previous = process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
  const previousBackoff = process.env.DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS;
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  process.env.DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS = '0';
  const originalFetch = globalThis.fetch;
  const fetchCalls: string[] = [];
  let hostCalls = 0;
  let aAttempt = 0;
  globalThis.fetch = (async (url: string) => {
    const target = String(url);
    fetchCalls.push(target);
    if (target.includes('a.example')) {
      aAttempt += 1;
      if (aAttempt < 3) {
        const payload = { error: { message: 'upstream overloaded' } };
        return {
          ok: false,
          status: 503,
          headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'application/json' : null) },
          text: async () => JSON.stringify(payload),
          json: async () => payload,
        };
      }
      return mockJson('A 重试后成功，保留原始问题并给出建议。');
    }
    throw new Error(`unauthorized fetch ${target}`);
  }) as unknown as typeof fetch;
  const server = makeWebServer();
  let effectiveAllowed: string[] = [];
  try {
    const mounted = mountPreviewRoute({
      ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
      config: resolveConfig({
        profile: {
          cloud: { enabled: true, retry: 2 },
          channel: { ownKey: true, hostModel: false, fallback: 'template' },
        },
      }),
      policy: () =>
        computeAccessPolicy({
          disposed: false,
          configuredEnabled: true,
          runtimeEnabled: true,
          managedLocked: false,
          pathDisabled: false,
          cloudEnabled: true,
          channelHostModel: false,
          channelOwnKey: true,
          channelAllowedProviders: effectiveAllowed,
        }),
      version: '0.53.39',
      snapshot: () => STATS,
      llm: {
        listProviders: () => ['host-provider'],
        complete: async () => {
          hostCalls += 1;
          return { text: '未授权宿主不应被调用' };
        },
      },
    });
    assert.equal(mounted.mounted, true);
    const aId = await saveProvider(server, 'A', 'https://a.example/v1', 'sk-aaaa-12345678', 'model-a');
    await saveProvider(server, 'B', 'https://b.example/v1', 'sk-bbbb-12345678', 'model-b');
    effectiveAllowed = [aId];
    await call(server, 'POST', '/providers/active', { id: aId });
    const res = await call(server, 'POST', '/rewrite', { text: SAMPLE_DEBUG });
    assert.equal(res.body.provider, 'profile');
    assert.equal(aAttempt, 3, '云重试最多 3 次尝试且只在授权的 A 上');
    assert.equal(fetchCalls.filter((url) => url.includes('a.example')).length, 3);
    assert.equal(fetchCalls.filter((url) => url.includes('b.example')).length, 0);
    assert.equal(fetchCalls.filter((url) => url.includes('api.deepseek.com')).length, 0);
    assert.equal(fetchCalls.length, 3);
    assert.equal(hostCalls, 0, '未授权宿主 0 次');
  } finally {
    globalThis.fetch = originalFetch;
    if (previous === undefined) delete process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
    else process.env.DSH_PROMPT_ENHANCER_STATE_DIR = previous;
    if (previousBackoff === undefined) delete process.env.DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS;
    else process.env.DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS = previousBackoff;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C04 retryEnabled=true 时未授权通道仍不得被重试或降级调用', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-c04-retry-unauth-'));
  const previous = process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  let hostCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error('unauthorized profile must not be fetched');
  }) as unknown as typeof fetch;
  const server = makeWebServer();
  try {
    mountPreviewRoute({
      ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
      config: resolveConfig({
        profile: {
          cloud: { enabled: true, retry: 3 },
          channel: { hostModel: true, ownKey: false, fallback: 'template' },
        },
      }),
      version: '0.53.39',
      snapshot: () => STATS,
      llm: {
        listProviders: () => ['host-provider'],
        complete: async () => {
          hostCalls += 1;
          throw new Error('HTTP_500: host failed');
        },
      },
    });
    await saveProvider(server, 'A', 'https://a.example/v1', 'sk-aaaa-12345678', 'model-a');
    const res = await call(server, 'POST', '/rewrite', { text: SAMPLE_DEBUG });
    assert.equal(res.body.provider, 'local-template');
    assert.equal(hostCalls, 1);
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
    if (previous === undefined) delete process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
    else process.env.DSH_PROMPT_ENHANCER_STATE_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});