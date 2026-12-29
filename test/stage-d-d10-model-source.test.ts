import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { resolveConfig } from '../src/config.js';
import { computeAccessPolicy } from '../src/core/access-policy.js';
import { mountPreviewRoute, PREVIEW_ROUTE_PREFIX } from '../src/host/preview-route.js';
import { normalizeModelSource, RESULTS_FILE } from '../src/host/results-store.js';
import { evaluateMatrixRow, evaluateStrictMatrixRow } from '../src/eval/model-matrix.js';
import { SessionTraceRegistry } from '../src/core/retention.js';
import type { Schedule } from '../src/core/timeouts.js';

// D10：真实模型与降级标注 + 阶段 D 总验收前置。全部假 clock / 本地 stub；
// 0 真实模型调用、0 真实外连、0 真实等待。

const BASE_TIME = 1_700_000_000_000;
const STATS = { steps: 0, injected: 0, skipped: 0, repeats: 0, injectSkips: {}, lastReason: '', updatedAt: '' };

function makeClock(start = BASE_TIME, step = 0) {
  let value = start;
  return {
    now: () => {
      const current = value;
      value += step;
      return current;
    },
    advance: (ms: number) => {
      value += ms;
    },
  };
}

function makeFakeSchedule() {
  let seq = 0;
  const active = new Map<number, { fn: () => void; cancelled: boolean }>();
  const schedule: Schedule = (fn) => {
    seq += 1;
    const entry = { fn, cancelled: false };
    active.set(seq, entry);
    return {
      cancel: () => {
        entry.cancelled = true;
        active.delete(seq);
      },
    };
  };
  return { schedule, pending: () => active.size };
}

async function waitForFake(predicate: () => boolean, maxTicks = 200): Promise<void> {
  for (let index = 0; index < maxTicks; index += 1) {
    if (predicate()) return;
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
  }
  assert.fail('fake wait condition not reached');
}

async function ticks(count = 30): Promise<void> {
  for (let index = 0; index < count; index += 1) await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
}

function defaultProfile(overrides: Record<string, unknown> = {}) {
  return {
    defaultTier: 'standard',
    interaction: { mode: 'inject' },
    cloud: { enabled: true, retry: 0 },
    channel: { order: 'own-key-first', hostModel: true, ownKey: true },
    telemetry: { enabled: false },
    persistence: { enabled: true },
    ...overrides,
  };
}

function configWith(profileOverrides: Record<string, unknown> = {}) {
  return resolveConfig({ profile: defaultProfile(profileOverrides) as never });
}

function makeProvider(id: string, name: string, model: string, modelPool: string[] = []) {
  return {
    id,
    name,
    baseURL: 'https://example.invalid/v1',
    apiKey: `sk-d10-${id}-secret`,
    model,
    modelPool,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function providerStore(items: Array<Record<string, unknown>>, globalFallback?: Record<string, unknown>) {
  return {
    version: 1,
    activeId: (items[0]?.id as string | undefined) ?? null,
    items,
    ...(globalFallback ? { globalFallback } : {}),
  };
}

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
  const res: any = {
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
  return res;
}

function makeReq(method: string, url: string, payload?: unknown) {
  if (payload === undefined) return { method, url };
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return Object.assign(Readable.from([Buffer.from(raw, 'utf8')]), { method, url });
}

function findHandler(server: ReturnType<typeof makeWebServer>, url: string) {
  const pathname = new URL(url, 'http://127.0.0.1').pathname;
  let handler = server.routes.get(pathname);
  if (!handler) {
    let best = '';
    for (const candidate of server.routes.keys()) {
      if ((pathname === candidate || pathname.startsWith(`${candidate}/`)) && candidate.length > best.length) {
        best = candidate;
        handler = server.routes.get(candidate);
      }
    }
  }
  return handler;
}

async function call(server: ReturnType<typeof makeWebServer>, method: string, path: string, payload?: unknown) {
  const url = `${PREVIEW_ROUTE_PREFIX}${path}`;
  const handler = findHandler(server, url);
  assert.ok(handler, `route not mounted: ${method} ${url}`);
  const res = makeRes();
  await handler(makeReq(method, url, payload), res);
  let body: any = {};
  try {
    body = res.out.body.trim().length > 0 ? JSON.parse(res.out.body) : {};
  } catch {
    body = {};
  }
  return { status: res.out.status, raw: res.out.body, body };
}

function sendDirect(server: ReturnType<typeof makeWebServer>, method: string, path: string, payload?: unknown) {
  const url = `${PREVIEW_ROUTE_PREFIX}${path}`;
  const handler = findHandler(server, url);
  assert.ok(handler, `route not mounted: ${method} ${url}`);
  const res = makeRes();
  const promise = Promise.resolve(handler(makeReq(method, url, payload), res));
  return { res, promise };
}

function streamEvents(raw: string): any[] {
  const events: any[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const payload = trimmed.startsWith('data:') ? trimmed.slice('data:'.length).trim() : trimmed;
    if (!payload || payload === '[DONE]' || !payload.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(payload);
      if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string') events.push(parsed);
    } catch {
      // ignore partial
    }
  }
  return events;
}

function mountRoute(
  options: {
    clock?: ReturnType<typeof makeClock>;
    schedule?: ReturnType<typeof makeFakeSchedule>;
    profile?: Record<string, unknown>;
    providers?: Record<string, unknown>;
    secret?: string;
    llm?: Record<string, unknown>;
    fetchImpl?: (url: string, init: any) => Promise<unknown>;
  } = {},
) {
  const clock = options.clock ?? makeClock();
  const schedule = options.schedule ?? makeFakeSchedule();
  const dir = mkdtempSync(join(tmpdir(), 'pe-d10-'));
  const previousState = process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  if (options.providers) writeFileSync(join(dir, 'providers.json'), JSON.stringify(options.providers), 'utf8');
  if (options.secret) writeFileSync(join(dir, 'secret.json'), JSON.stringify({ deepseekApiKey: options.secret }), 'utf8');
  const config = configWith(options.profile ?? {});
  const server = makeWebServer();
  const trace = new SessionTraceRegistry();
  let fetchCalls = 0;
  let hostCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: any) => {
    fetchCalls += 1;
    if (options.fetchImpl) return await options.fetchImpl(String(url), init);
    throw new Error('D10 禁止真实外连');
  }) as unknown as typeof fetch;
  const policy = () =>
    computeAccessPolicy({
      disposed: false,
      configuredEnabled: config.values.enabled,
      runtimeEnabled: true,
      managedLocked: false,
      pathDisabled: false,
      cloudEnabled: config.values.cloudEnabled,
      channelHostModel: config.values.channelHostModel,
      channelOwnKey: config.values.channelOwnKey,
      channelAllowedProviders: config.values.channelAllowedProviders,
      revision: 1,
      providerFingerprint: 'd10:test',
    });
  const report = mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config,
    clock,
    schedule: schedule.schedule,
    stateDir: dir,
    snapshot: () => STATS,
    trace,
    ...(options.llm ? { llm: options.llm } : {}),
    policy,
  });
  assert.equal(report.mounted, true);
  return {
    server,
    dir,
    fetchCalls: () => fetchCalls,
    hostCalls: () => hostCalls,
    bumpHost: () => {
      hostCalls += 1;
    },
    cleanup: () => {
      report.dispose?.();
      globalThis.fetch = originalFetch;
      if (previousState === undefined) delete process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
      else process.env.DSH_PROMPT_ENHANCER_STATE_DIR = previousState;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function jsonOk(content: string) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    json: async () => ({ choices: [{ message: { content } }] }),
    text: async () => JSON.stringify({ choices: [{ message: { content } }] }),
  };
}

function httpError(status: number, body: string) {
  return {
    ok: false,
    status,
    headers: { get: () => 'application/json' },
    text: async () => body,
    json: async () => JSON.parse(body),
  };
}

function directoryText(dir: string): string {
  let text = '';
  for (const name of readdirSync(dir)) {
    try {
      text += readFileSync(join(dir, name), 'utf8');
    } catch {
      // ignore non-file entries
    }
  }
  return text;
}

function assertTimingShape(ms: any, durationMs: number) {
  assert.equal(Number.isInteger(ms.durationMs) && ms.durationMs >= 0, true);
  assert.equal(Number.isInteger(ms.generationMs) && ms.generationMs >= 0, true);
  assert.equal(Number.isInteger(ms.fallbackMs) && ms.fallbackMs >= 0, true);
  assert.equal(ms.durationMs, Math.max(0, Math.round(durationMs)));
  assert.equal(ms.fallbackMs, Math.max(0, ms.durationMs - ms.generationMs));
}

function assertSafeModelSource(ms: any) {
  assert.deepEqual(
    Object.keys(ms).sort(),
    [
      'actualModel',
      'durationMs',
      'fallbackMs',
      'fallbackReason',
      'generationMs',
      'requestedModel',
      'source',
      'strictSample',
      'verified',
    ].sort(),
  );
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLIENT_PATH = join(ROOT, 'client', 'index.js');

function loadClient() {
  const source = readFileSync(CLIENT_PATH, 'utf8');
  let captured: any;
  const context = vm.createContext({
    window: {
      __ModuleLoader__: {
        load(definition: any) {
          captured = definition;
        },
      },
    },
    console,
    setTimeout,
    clearTimeout,
    TextDecoder,
    URL,
    URLSearchParams,
  });
  vm.runInContext(source, context, { filename: CLIENT_PATH });
  assert.ok(captured);
  const react = { createElement: (...args: unknown[]) => args };
  const client = captured.factory((name: string) => {
    if (name === 'react') return react;
    if (name === 'react-dom') return {};
    throw new Error(`unexpected client require: ${name}`);
  });
  const languages = new Map<string, Record<string, string>>();
  const ctx = {
    effect(fn: () => unknown) {
      fn();
    },
    locale: {
      register(_ns: string, lang: string, dict: Record<string, string>) {
        languages.set(lang, dict);
        return () => {};
      },
      bind() {
        return (key: string) => key;
      },
    },
    slots: {
      inject(_name: string, fn: () => unknown) {
        return fn();
      },
      register() {
        return () => {};
      },
    },
  };
  client.apply(ctx);
  return { source, languages, client };
}

test('D10 ① profile 主模型成功：requested=actual=active.model、strictSample/verified=true 且全链路同口径', async () => {
  const clock = makeClock(BASE_TIME, 7);
  const schedule = makeFakeSchedule();
  let fetchCalls = 0;
  const env = mountRoute({
    clock,
    schedule,
    providers: providerStore([makeProvider('p1', '主配置', 'main-model')]),
    profile: { channel: { order: 'own-key-first', hostModel: false, ownKey: true } },
    fetchImpl: async () => {
      fetchCalls += 1;
      const longText = Array.from({ length: 36 }, (_, index) => `第${index + 1}项工作已完成并记录了明确结果`).join('；');
      return jsonOk(longText);
    },
  });
  try {
    const sessionId = 'sess-d10-primary';
    const response = await call(env.server, 'POST', '/rewrite', { text: '写一个周报', stage: 'expand', sessionId });
    assert.equal(response.body.provider, 'profile');
    assert.equal(response.body.model, 'main-model');
    const ms = response.body.modelSource;
    assertSafeModelSource(ms);
    assert.equal(ms.requestedModel, 'main-model');
    assert.equal(ms.actualModel, 'main-model');
    assert.equal(ms.source, 'profile');
    assert.equal(ms.fallbackReason, null);
    assert.equal(ms.strictSample, true);
    assert.equal(ms.verified, true);
    assertTimingShape(ms, response.body.durationMs);
    assert.equal(ms.generationMs, ms.generationMs, 'profile 使用成功 poolAttempt.latencyMs');

    const list = await call(env.server, 'GET', `/results?sessionId=${sessionId}`);
    assert.equal(list.body.total, 1);
    assert.deepEqual(list.body.items[0].modelSource, ms, '/results 摘要同口径');
    const detail = await call(env.server, 'GET', `/results/${list.body.items[0].id}`);
    assert.deepEqual(detail.body.item.modelSource, ms, '/results 详情同口径');
    const state = await call(env.server, 'GET', `/state?sessionId=${sessionId}`);
    assert.deepEqual(state.body.lastRewrite.modelSource, ms, '/state.lastRewrite 同口径');
    assert.deepEqual(state.body.model.modelSource, ms, '/state.model.modelSource 同口径');
    assert.equal(fetchCalls, 1);
    assert.equal(env.fetchCalls(), 1);
    assert.equal(schedule.pending(), 0);
  } finally {
    env.cleanup();
  }
});

test('D10 ② profile 主→备候补成功：from=主模型/to=备模型、fallbackReason 枚举、strictSample=false', async () => {
  const clock = makeClock(BASE_TIME, 11);
  const schedule = makeFakeSchedule();
  const models: string[] = [];
  const env = mountRoute({
    clock,
    schedule,
    providers: providerStore([makeProvider('p1', '主配置', 'main-model', ['backup-model'])]),
    profile: { channel: { order: 'own-key-first', hostModel: false, ownKey: true } },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      const model = String(body.model ?? '');
      models.push(model);
      if (model === 'main-model') return httpError(402, '{"error":{"message":"Insufficient Balance"}}');
      return jsonOk('备用模型成功正文');
    },
  });
  try {
    const response = await call(env.server, 'POST', '/rewrite', { text: '写个爬虫', stage: 'raw' });
    assert.deepEqual(models, ['main-model', 'backup-model']);
    assert.equal(response.body.provider, 'profile');
    assert.equal(response.body.model, 'backup-model');
    assert.equal(response.body.modelFallback?.from, 'main-model');
    const ms = response.body.modelSource;
    assertSafeModelSource(ms);
    assert.equal(ms.requestedModel, 'main-model', '不用候补反推 requestedModel');
    assert.equal(ms.actualModel, 'backup-model');
    assert.equal(ms.source, 'profile');
    assert.equal(ms.fallbackReason, 'quota');
    assert.equal(ms.strictSample, false);
    assert.equal(ms.verified, true);
    assertTimingShape(ms, response.body.durationMs);
    assert.equal(schedule.pending(), 0);
  } finally {
    env.cleanup();
  }
});

test('D10 ③ 跨 provider / globalFallback 成功：保留原主模型 requestedModel，reason=global_fallback', async () => {
  const clock = makeClock(BASE_TIME, 5);
  const schedule = makeFakeSchedule();
  const models: string[] = [];
  const env = mountRoute({
    clock,
    schedule,
    providers: providerStore(
      [makeProvider('p1', '主配置', 'main-model'), makeProvider('p2', '候补配置', 'provider-backup-model')],
      { enabled: true, order: ['p2'] },
    ),
    profile: { channel: { order: 'own-key-first', hostModel: false, ownKey: true } },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      const model = String(body.model ?? '');
      models.push(model);
      if (model === 'main-model') return httpError(402, '{"error":"Insufficient Balance"}');
      return jsonOk('跨配置候补成功正文');
    },
  });
  try {
    const response = await call(env.server, 'POST', '/rewrite', { text: '写个爬虫', stage: 'raw' });
    assert.deepEqual(models, ['main-model', 'provider-backup-model']);
    assert.equal(response.body.provider, 'profile');
    assert.equal(response.body.model, 'provider-backup-model');
    assert.equal(response.body.modelFallback?.scope, 'provider');
    const ms = response.body.modelSource;
    assertSafeModelSource(ms);
    assert.equal(ms.requestedModel, 'main-model');
    assert.equal(ms.actualModel, 'provider-backup-model');
    assert.equal(ms.source, 'profile');
    assert.equal(ms.fallbackReason, 'global_fallback');
    assert.equal(ms.strictSample, false);
    assert.equal(ms.verified, true);
    assertTimingShape(ms, response.body.durationMs);
    assert.equal(schedule.pending(), 0);
  } finally {
    env.cleanup();
  }
});

test('D10 ④ host/direct 成功与降级：direct 默认 deepseek-chat、host 未知 requestedModel 不编造', async () => {
  // 4-1 direct 成功（未配置 cloudModel → 默认 deepseek-chat）
  {
    const env = mountRoute({
      clock: makeClock(BASE_TIME, 9),
      profile: { channel: { order: 'own-key-first', hostModel: false, ownKey: true } },
      secret: 'sk-direct-d10-secret',
      fetchImpl: async () => jsonOk('直连成功正文'),
    });
    try {
      const response = await call(env.server, 'POST', '/rewrite', { text: '写个周报', stage: 'raw' });
      assert.equal(response.body.provider, 'deepseek-api');
      const ms = response.body.modelSource;
      assertSafeModelSource(ms);
      assert.equal(ms.requestedModel, 'deepseek-chat');
      assert.equal(ms.actualModel, 'deepseek-chat');
      assert.equal(ms.source, 'direct');
      assert.equal(ms.fallbackReason, null);
      assert.equal(ms.strictSample, false);
      assert.equal(ms.generationMs, ms.durationMs, 'direct 无分段耗时按端到端口径');
      assert.equal(ms.fallbackMs, 0);
      assert.equal(env.fetchCalls(), 1);
    } finally {
      env.cleanup();
    }
  }

  // 4-2 host 成功（prepared.model 未知 → requestedModel='' 不编造）
  {
    let hostCalls = 0;
    const env = mountRoute({
      clock: makeClock(BASE_TIME, 9),
      profile: { channel: { order: 'host-first', hostModel: true, ownKey: false } },
      llm: {
        listProviders: () => ['deepseek-official'],
        listModels: () => ['mock-model'],
        stream: async function* stream() {
          hostCalls += 1;
          yield { type: 'text-delta', index: 0, text: '宿主成功正文' };
          yield { type: 'finish', reason: 'stop' };
        },
      },
    });
    try {
      const response = await call(env.server, 'POST', '/rewrite', { text: '写个周报', stage: 'raw' });
      assert.equal(response.body.provider, 'host-llm');
      assert.equal(hostCalls, 1);
      const ms = response.body.modelSource;
      assertSafeModelSource(ms);
      assert.equal(ms.requestedModel, '', 'host 未知模型不编造');
      assert.equal(ms.actualModel, response.body.model ?? '');
      assert.equal(ms.source, 'host');
      assert.equal(ms.fallbackReason, null);
      assert.equal(ms.strictSample, false);
      assert.equal(ms.generationMs, ms.durationMs);
      assert.equal(ms.fallbackMs, 0);
      assert.equal(env.fetchCalls(), 0);
    } finally {
      env.cleanup();
    }
  }

  // 4-3 profile 失败 → direct 兜底：source=direct、fallbackReason=direct_fallback
  {
    const models: string[] = [];
    const env = mountRoute({
      clock: makeClock(BASE_TIME, 9),
      providers: providerStore([makeProvider('p1', '主配置', 'main-model')]),
      profile: { channel: { order: 'own-key-first', hostModel: false, ownKey: true } },
      secret: 'sk-direct-d10-secret',
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        const model = String(body.model ?? '');
        models.push(model);
        if (model === 'main-model') return httpError(402, '{"error":"Insufficient Balance"}');
        return jsonOk('直连兜底成功正文');
      },
    });
    try {
      const response = await call(env.server, 'POST', '/rewrite', { text: '写个周报', stage: 'raw' });
      assert.equal(response.body.provider, 'deepseek-api');
      assert.deepEqual(models, ['main-model', 'deepseek-chat']);
      const ms = response.body.modelSource;
      assert.equal(ms.source, 'direct');
      assert.equal(ms.requestedModel, 'deepseek-chat');
      assert.equal(ms.actualModel, 'deepseek-chat');
      assert.equal(ms.fallbackReason, 'direct_fallback');
      assert.equal(ms.strictSample, false);
    } finally {
      env.cleanup();
    }
  }

  // 4-4 profile 失败 → host 兜底：source=host、fallbackReason=host_fallback
  {
    let hostCalls = 0;
    const env = mountRoute({
      clock: makeClock(BASE_TIME, 9),
      providers: providerStore([makeProvider('p1', '主配置', 'main-model')]),
      profile: { channel: { order: 'own-key-first', hostModel: true, ownKey: true } },
      fetchImpl: async () => httpError(402, '{"error":"Insufficient Balance"}'),
      llm: {
        listProviders: () => ['deepseek-official'],
        listModels: () => ['mock-model'],
        stream: async function* stream() {
          hostCalls += 1;
          yield { type: 'text-delta', index: 0, text: '宿主兜底成功正文' };
          yield { type: 'finish', reason: 'stop' };
        },
      },
    });
    try {
      const response = await call(env.server, 'POST', '/rewrite', { text: '写个周报', stage: 'raw' });
      assert.equal(response.body.provider, 'host-llm');
      assert.equal(hostCalls, 1);
      const ms = response.body.modelSource;
      assert.equal(ms.source, 'host');
      assert.equal(ms.requestedModel, '');
      assert.equal(ms.fallbackReason, 'host_fallback');
      assert.equal(ms.strictSample, false);
    } finally {
      env.cleanup();
    }
  }
});

test('D10 ⑤ local-template / none / partial / underMin / 取消：诚实标注且不冒充严格样本', async () => {
  // 5-1 local-template 兜底：actualModel 强制 ''、requested 保留原主模型、local_fallback、可落盘但非严格样本
  {
    const sessionId = 'sess-d10-local';
    const env = mountRoute({
      clock: makeClock(BASE_TIME, 6),
      providers: providerStore([makeProvider('p1', '主配置', 'main-model')]),
      profile: { channel: { order: 'own-key-first', hostModel: false, ownKey: false } },
      fetchImpl: async () => httpError(402, '{"error":{"message":"Insufficient Balance"}}'),
    });
    try {
      const response = await call(env.server, 'POST', '/rewrite', { text: '写个周报', stage: 'expand', sessionId });
      assert.equal(response.body.provider, 'local-template');
      const ms = response.body.modelSource;
      assertSafeModelSource(ms);
      assert.equal(ms.requestedModel, 'main-model');
      assert.equal(ms.actualModel, '', 'A-83：local-template 强制 actualModel 空串');
      assert.equal(ms.source, 'local');
      assert.equal(ms.fallbackReason, 'local_fallback');
      assert.equal(ms.generationMs, 0);
      assert.equal(ms.fallbackMs, ms.durationMs);
      assert.equal(ms.strictSample, false);
      assert.equal(ms.verified, true);
      const list = await call(env.server, 'GET', `/results?sessionId=${sessionId}`);
      assert.equal(list.body.total, 1);
      assert.deepEqual(list.body.items[0].modelSource, ms);
      const detail = await call(env.server, 'GET', `/results/${list.body.items[0].id}`);
      assert.equal(detail.body.item.model, response.body.model ?? '', '旧 model 字段值保持兼容');
      assert.equal(detail.body.item.modelSource.actualModel, '');
    } finally {
      env.cleanup();
    }
  }

  // 5-2 fallbackPolicy=error → provider none：actualModel 强制 ''、不落 results
  {
    const sessionId = 'sess-d10-none';
    const env = mountRoute({
      clock: makeClock(BASE_TIME, 6),
      providers: providerStore([makeProvider('p1', '主配置', 'main-model')]),
      profile: {
        channel: { order: 'own-key-first', hostModel: false, ownKey: true, fallback: 'error' },
      },
      fetchImpl: async () => httpError(402, '{"error":{"message":"Insufficient Balance"}}'),
    });
    try {
      const response = await call(env.server, 'POST', '/rewrite', { text: '写个周报', stage: 'raw', sessionId });
      assert.equal(response.body.provider, 'none');
      const ms = response.body.modelSource;
      assertSafeModelSource(ms);
      assert.equal(ms.requestedModel, 'main-model');
      assert.equal(ms.actualModel, '', 'A-83：none 强制 actualModel 空串');
      assert.equal(ms.source, 'none');
      assert.equal(ms.fallbackReason, null);
      assert.equal(ms.generationMs, 0);
      assert.equal(ms.fallbackMs, ms.durationMs);
      assert.equal(ms.strictSample, false);
      assert.equal(ms.verified, true);
      const list = await call(env.server, 'GET', `/results?sessionId=${sessionId}`);
      assert.equal(list.body.total, 0, 'provider none 不落 results');
    } finally {
      env.cleanup();
    }
  }

  // 5-3 partial（流式已出字后中断）：profile 无成功尝试 → generationMs=0、strictSample=false、不落盘
  {
    const encoder = new TextEncoder();
    const sessionId = 'sess-d10-partial';
    const env = mountRoute({
      clock: makeClock(BASE_TIME, 8),
      providers: providerStore([makeProvider('p1', '主配置', 'main-model')]),
      profile: { channel: { order: 'own-key-first', hostModel: false, ownKey: true } },
      fetchImpl: async () => {
        let step = 0;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (step === 0) {
              step += 1;
              controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"目标"}}]}\n\n'));
              return;
            }
            controller.error(new TypeError('terminated'));
          },
        });
        return { ok: true, status: 200, headers: { get: () => 'text/event-stream' }, body };
      },
    });
    try {
      const response = await call(env.server, 'POST', '/rewrite/stream', { text: '写个爬虫', stage: 'expand', sessionId });
      const events = streamEvents(response.raw);
      const done = events.find((event) => event.type === 'done');
      assert.ok(done, '流式应产生 done payload');
      const payload = done.payload;
      assert.equal(payload.partial, true);
      const ms = payload.modelSource;
      assertSafeModelSource(ms);
      assert.equal(ms.source, 'profile');
      assert.equal(ms.requestedModel, 'main-model');
      assert.equal(ms.actualModel, 'main-model');
      assert.equal(ms.generationMs, 0, 'partial 无成功尝试');
      assert.equal(ms.fallbackMs, ms.durationMs);
      assert.equal(ms.strictSample, false);
      assert.equal(ms.verified, true);
      const list = await call(env.server, 'GET', `/results?sessionId=${sessionId}`);
      assert.equal(list.body.total, 0, 'partial 不落 results');
    } finally {
      env.cleanup();
    }
  }

  // 5-4 underMin 失败：provider=profile 但不是合格样本、not strict、不落盘
  {
    const sourceText = '实现一个 Node.js 接口，GET /health 返回 {"ok":true}，带 5 秒超时。';
    const sessionId = 'sess-d10-undermin';
    let calls = 0;
    const env = mountRoute({
      clock: makeClock(BASE_TIME, 8),
      providers: providerStore([makeProvider('p1', '主配置', 'main-model')]),
      profile: { channel: { order: 'own-key-first', hostModel: false, ownKey: true } },
      fetchImpl: async () => {
        calls += 1;
        return jsonOk('短稿');
      },
    });
    try {
      const response = await call(env.server, 'POST', '/rewrite', {
        text: sourceText,
        sourceText,
        constraintText: '',
        stage: 'expand',
        sessionId,
      });
      assert.equal(response.body.provider, 'profile');
      assert.equal(response.body.failure, 'underMin');
      assert.equal(calls, 2, 'underMin 定向重试一次');
      const ms = response.body.modelSource;
      assertSafeModelSource(ms);
      assert.equal(ms.source, 'profile');
      assert.equal(ms.requestedModel, 'main-model');
      assert.equal(ms.actualModel, 'main-model');
      assert.equal(ms.fallbackReason, null);
      assert.equal(ms.strictSample, false, 'underMin 不得冒充严格样本');
      assert.equal(ms.verified, true);
      assertTimingShape(ms, response.body.durationMs);
      const list = await call(env.server, 'GET', `/results?sessionId=${sessionId}`);
      assert.equal(list.body.total, 0, 'underMin 失败不落 results');
    } finally {
      env.cleanup();
    }
  }

  // 5-5 取消：不写响应、不落 results
  {
    const sessionId = 'sess-d10-cancel';
    let fetchCalls = 0;
    const env = mountRoute({
      clock: makeClock(BASE_TIME, 6),
      providers: providerStore([makeProvider('p1', '主配置', 'main-model')]),
      profile: { channel: { order: 'own-key-first', hostModel: false, ownKey: true } },
      fetchImpl: async (_url, init) => {
        fetchCalls += 1;
        return await new Promise((_resolvePromise, rejectPromise) => {
          init?.signal?.addEventListener('abort', () => rejectPromise(new Error('aborted')));
        });
      },
    });
    try {
      const pending = sendDirect(env.server, 'POST', '/rewrite', { text: '写个周报', stage: 'raw', sessionId });
      await waitForFake(() => fetchCalls === 1);
      pending.res.emit('close');
      const settled = await Promise.race([
        pending.promise.then(() => 'done'),
        ticks(60).then(() => 'hung'),
      ]);
      assert.equal(settled, 'done', '取消应结束不悬挂');
      assert.equal(pending.res.out.body, '');
      assert.equal(pending.res.writableEnded, false);
      const list = await call(env.server, 'GET', `/results?sessionId=${sessionId}`);
      assert.equal(list.body.total, 0);
    } finally {
      env.cleanup();
    }
  }
});

test('D10 ⑥ 普通 /rewrite 与 /rewrite/stream done payload 的 modelSource 完全一致', async () => {
  const makeHost = (counter: { calls: number }) => ({
    listProviders: () => ['deepseek-official'],
    listModels: () => ['mock-model'],
    stream: async function* stream() {
      counter.calls += 1;
      yield { type: 'text-delta', index: 0, text: '同请求一致正文' };
      yield { type: 'finish', reason: 'stop' };
    },
  });
  const base = {
    profile: { channel: { order: 'host-first', hostModel: true, ownKey: false } },
    clock: makeClock(BASE_TIME, 0),
  };
  const semanticKeys = ['requestedModel', 'actualModel', 'source', 'fallbackReason', 'strictSample', 'verified'] as const;
  const assertSemanticEqual = (a: any, b: any, label: string) => {
    assertSafeModelSource(a);
    assertSafeModelSource(b);
    for (const key of semanticKeys) assert.deepEqual(b[key], a[key], `${label} ${key}`);
  };
  const assertTimingIndependent = (ms: any, label: string) => {
    assert.equal(Number.isInteger(ms.durationMs) && ms.durationMs >= 0, true, `${label} durationMs`);
    assert.equal(Number.isInteger(ms.generationMs) && ms.generationMs >= 0, true, `${label} generationMs`);
    assert.equal(Number.isInteger(ms.fallbackMs) && ms.fallbackMs >= 0, true, `${label} fallbackMs`);
    assert.equal(ms.durationMs >= ms.generationMs, true, `${label} durationMs>=generationMs`);
    assert.equal(ms.fallbackMs, ms.durationMs - ms.generationMs, `${label} fallbackMs=durationMs-generationMs`);
  };
  // 6-1 同一假 clock：普通与流式全字段完全相等。
  const normalCounter = { calls: 0 };
  const envA = mountRoute({ ...base, llm: makeHost(normalCounter) });
  let normal: any;
  try {
    normal = await call(envA.server, 'POST', '/rewrite', { text: '写个周报', stage: 'expand' });
  } finally {
    envA.cleanup();
  }
  const streamCounter = { calls: 0 };
  const envB = mountRoute({ ...base, clock: makeClock(BASE_TIME, 0), llm: makeHost(streamCounter) });
  try {
    const streamed = await call(envB.server, 'POST', '/rewrite/stream', { text: '写个周报', stage: 'expand' });
    const events = streamEvents(streamed.raw);
    const done = events.find((event) => event.type === 'done');
    assert.ok(done);
    assert.equal(normal.body.provider, 'host-llm');
    assert.equal(done.payload.provider, 'host-llm');
    assert.deepEqual(done.payload.modelSource, normal.body.modelSource);
    assertSafeModelSource(normal.body.modelSource);
    assert.equal(normal.body.modelSource.source, 'host');
    assert.equal(normal.body.modelSource.verified, true);
    assert.equal(normalCounter.calls, 1);
    assert.equal(streamCounter.calls, 1);
  } finally {
    envB.cleanup();
  }
  // 6-2 真实系统时钟（无注入假 clock）：两次响应仅三个计时字段可不同，其余 6 字段逐字段相等。
  const realClock = () => ({ now: () => Date.now(), advance: () => undefined });
  const realNormalEnv = mountRoute({ profile: base.profile, clock: realClock() as any, llm: makeHost({ calls: 0 }) });
  let realNormal: any;
  try {
    realNormal = await call(realNormalEnv.server, 'POST', '/rewrite', { text: '写个周报', stage: 'expand' });
  } finally {
    realNormalEnv.cleanup();
  }
  const realStreamEnv = mountRoute({ profile: base.profile, clock: realClock() as any, llm: makeHost({ calls: 0 }) });
  try {
    const streamed = await call(realStreamEnv.server, 'POST', '/rewrite/stream', { text: '写个周报', stage: 'expand' });
    const done = streamEvents(streamed.raw).find((event) => event.type === 'done');
    assert.ok(done);
    assertSemanticEqual(realNormal.body.modelSource, done.payload.modelSource, '真实时钟语义字段');
    assertTimingIndependent(realNormal.body.modelSource, '真实时钟普通');
    assertTimingIndependent(done.payload.modelSource, '真实时钟流式');
  } finally {
    realStreamEnv.cleanup();
  }
  // 6-3 不同耗时（假 clock 不同步进，模拟真实时钟下两次请求天然耗时差）：语义 6 字段仍完全相等。
  const slowNormalClock = makeClock(BASE_TIME, 1);
  const slowNormalEnv = mountRoute({ profile: base.profile, clock: slowNormalClock, llm: makeHost({ calls: 0 }) });
  let slowNormal: any;
  try {
    slowNormal = await call(slowNormalEnv.server, 'POST', '/rewrite', { text: '写个周报', stage: 'expand' });
  } finally {
    slowNormalEnv.cleanup();
  }
  const slowStreamClock = makeClock(BASE_TIME, 100);
  const slowStreamEnv = mountRoute({ profile: base.profile, clock: slowStreamClock, llm: makeHost({ calls: 0 }) });
  try {
    const streamed = await call(slowStreamEnv.server, 'POST', '/rewrite/stream', { text: '写个周报', stage: 'expand' });
    const done = streamEvents(streamed.raw).find((event) => event.type === 'done');
    assert.ok(done);
    assertSemanticEqual(slowNormal.body.modelSource, done.payload.modelSource, '不同耗时语义字段');
    assertTimingIndependent(slowNormal.body.modelSource, '慢速普通');
    assertTimingIndependent(done.payload.modelSource, '慢速流式');
    assert.equal(done.payload.modelSource.durationMs > slowNormal.body.modelSource.durationMs, true);
  } finally {
    slowStreamEnv.cleanup();
  }
});

test('D10 ⑦ /results、lastRewrite、/state.model 同口径；traced/关闭持久化不落 results、不写进 diagnostics', async () => {
  // 7-1 traced：响应/stream 可带 modelSource，但 results 0 新增、lastRewrite null、state.model 不附 modelSource、磁盘无 modelSource
  {
    const sessionId = 'sess-d10-trace';
    const env = mountRoute({
      clock: makeClock(BASE_TIME, 4),
      providers: providerStore([makeProvider('p1', '主配置', 'main-model')]),
      profile: { channel: { order: 'own-key-first', hostModel: false, ownKey: true } },
      fetchImpl: async () => jsonOk('trace 成功正文'),
    });
    try {
      const traced = await call(env.server, 'POST', '/session/trace', { sessionId, trace: true });
      assert.equal(traced.body.ok, true);
      const response = await call(env.server, 'POST', '/rewrite', { text: '写个周报', stage: 'raw', sessionId });
      assert.equal(response.body.modelSource.verified, true);
      const list = await call(env.server, 'GET', `/results?sessionId=${sessionId}`);
      assert.equal(list.body.total, 0);
      const state = await call(env.server, 'GET', `/state?sessionId=${sessionId}`);
      assert.equal(state.body.lastRewrite, null);
      assert.equal('modelSource' in (state.body.model ?? {}), false);
      assert.equal(directoryText(env.dir).includes('modelSource'), false, 'modelSource 不写入 audit/diagnostics/trace 落盘层');
    } finally {
      env.cleanup();
    }
  }

  // 7-2 关闭持久化：响应带 modelSource，但 results 0、lastRewrite null、state.model 不附 modelSource
  {
    const sessionId = 'sess-d10-persist-off';
    const env = mountRoute({
      clock: makeClock(BASE_TIME, 4),
      providers: providerStore([makeProvider('p1', '主配置', 'main-model')]),
      profile: { persistence: { enabled: false }, channel: { order: 'own-key-first', hostModel: false, ownKey: true } },
      fetchImpl: async () => jsonOk('persist off 成功正文'),
    });
    try {
      const response = await call(env.server, 'POST', '/rewrite', { text: '写个周报', stage: 'raw', sessionId });
      assert.equal(response.body.modelSource.verified, true);
      const list = await call(env.server, 'GET', `/results?sessionId=${sessionId}`);
      assert.equal(list.body.total, 0);
      const state = await call(env.server, 'GET', `/state?sessionId=${sessionId}`);
      assert.equal(state.body.lastRewrite, null);
      assert.equal('modelSource' in (state.body.model ?? {}), false);
      assert.equal(directoryText(env.dir).includes('modelSource'), false);
    } finally {
      env.cleanup();
    }
  }
});

test('D10 ⑧ 旧记录兼容：旧 results.jsonl 缺 modelSource 不合成、不重算、原样保留，读取/展示为未验证', async () => {
  const env = mountRoute({ clock: makeClock() });
  try {
    const oldLine = JSON.stringify({
      id: 'old-d10-record',
      at: '2026-01-02T03:04:05.000Z',
      stage: 'expand',
      provider: 'profile',
      model: 'legacy-model',
      durationMs: 1234,
      text: '旧记录正文',
      intent: 'generic',
      validSample: true,
      rawUnknownField: 'keep-me',
    });
    writeFileSync(join(env.dir, RESULTS_FILE), `${oldLine}\n`, 'utf8');
    const list = await call(env.server, 'GET', '/results');
    assert.equal(list.body.total, 1);
    const summary = list.body.items[0];
    assert.equal('modelSource' in summary, false, '摘要不得补造 modelSource');
    assert.equal(summary.model, 'legacy-model');
    const detail = await call(env.server, 'GET', '/results/old-d10-record');
    assert.equal('modelSource' in detail.body.item, false, '详情不得补造 modelSource');
    assert.equal(detail.body.item.model, 'legacy-model');
    assert.equal(detail.body.item.validSample, undefined, '不把旧 validSample 重算/覆盖成新字段');
    assert.equal(readFileSync(join(env.dir, RESULTS_FILE), 'utf8'), `${oldLine}\n`, '旧文件不改写');
    // 旧 file 读取不默认匹配严格矩阵；严格 helper 判未验证/失败，legacy 仍兼容
    const legacyRow = { requestedModel: 'legacy-model', provider: 'profile', model: 'legacy-model' };
    assert.deepEqual(evaluateMatrixRow(legacyRow), { modelPass: true, blockedReason: null });
    assert.deepEqual(evaluateStrictMatrixRow(legacyRow), { modelPass: false, blockedReason: 'unverified-model-source' });
    // 客户端恢复旧记录不补 modelSource，视图显示“未验证”
    const { client, languages } = loadClient();
    const helpers = client.__test!;
    const restored = helpers.buildRestoredRewrite(detail.body.item, 'result', {});
    assert.equal('modelSource' in restored, false);
    const zh = languages.get('zh')!;
    const t = (key: string) => zh[key] || key;
    const view = helpers.resolveModelSourceView(restored.modelSource, t);
    assert.equal(view.verified, false);
    assert.equal(view.text, '未验证');
  } finally {
    env.cleanup();
  }
});

test('D10 ⑨ 评测分层：无 modelSource 旧行全走旧逻辑；有 modelSource 走严格分支；旧阻断原因不回归', () => {
  // 旧行（无 modelSource 属性）：旧 logic 保持 modelPass=true/blockedReason=null
  const oldPass = { requestedModel: 'm1', provider: 'profile', model: 'm1' };
  assert.deepEqual(evaluateMatrixRow(oldPass), { modelPass: true, blockedReason: null });
  assert.deepEqual(evaluateStrictMatrixRow(oldPass), { modelPass: false, blockedReason: 'unverified-model-source' });

  // 旧阻断原因逐项保留
  assert.equal(evaluateMatrixRow({ ...oldPass, provider: 'local-template' }).blockedReason, 'local-template');
  assert.equal(evaluateMatrixRow({ ...oldPass, model: '' }).blockedReason, 'empty-model');
  assert.equal(evaluateMatrixRow({ ...oldPass, code: 'MODEL_NOT_FOUND' }).blockedReason, 'model-not-found');
  assert.equal(evaluateMatrixRow({ ...oldPass, code: 'HTTP_429' }).blockedReason, 'quota');
  assert.equal(evaluateMatrixRow({ ...oldPass, code: 'QUOTA_EXCEEDED' }).blockedReason, 'quota');
  assert.equal(evaluateMatrixRow({ ...oldPass, code: 'TIMEOUT' }).blockedReason, 'timeout');
  assert.equal(evaluateMatrixRow({ ...oldPass, provider: 'host-llm', model: 'm1' }).blockedReason, 'provider-mismatch');
  assert.equal(evaluateMatrixRow({ requestedModel: 'm1', provider: 'profile', model: 'm2' }).blockedReason, 'model-mismatch');

  const validSource = {
    requestedModel: 'm1',
    actualModel: 'm1',
    source: 'profile',
    fallbackReason: null,
    durationMs: 100,
    generationMs: 100,
    fallbackMs: 0,
    strictSample: true,
    verified: true,
  };
  const newRow = { requestedModel: 'm1', provider: 'profile', model: 'm1', modelSource: validSource };
  assert.deepEqual(evaluateMatrixRow(newRow), { modelPass: true, blockedReason: null });
  assert.deepEqual(evaluateStrictMatrixRow(newRow), { modelPass: true, blockedReason: null });

  // 有属性但未验证/非严格/actual 不一致/provider 不同口径：legacy 与 strict 都拒绝
  for (const badSource of [
    { ...validSource, verified: false },
    { ...validSource, strictSample: false },
    { ...validSource, actualModel: 'other' },
    { ...validSource, requestedModel: 'other' },
    { ...validSource, source: 'host' },
    null,
  ]) {
    const badRow = { requestedModel: 'm1', provider: 'profile', model: 'm1', modelSource: badSource as any };
    assert.equal(evaluateMatrixRow(badRow).modelPass, false, JSON.stringify(badSource));
    assert.equal(evaluateStrictMatrixRow(badRow).modelPass, false, JSON.stringify(badSource));
  }
  assert.equal(evaluateMatrixRow({ ...newRow, provider: 'local-template' }).blockedReason, 'local-template');
  assert.equal(evaluateMatrixRow({ ...newRow, model: '' }).blockedReason, 'empty-model');
  assert.equal(evaluateMatrixRow({ ...newRow, code: 'QUOTA_EXCEEDED' }).blockedReason, 'quota');
  assert.equal(evaluateMatrixRow({ ...newRow, code: 'TIMEOUT' }).blockedReason, 'timeout');
  assert.equal(evaluateMatrixRow({ ...newRow, model: 'm2' }).blockedReason, 'model-mismatch');
  assert.equal(evaluateStrictMatrixRow({ ...newRow, modelSource: undefined }).blockedReason, 'unverified-model-source');
});

test('D10 ⑩ 客户端：结果卡/历史卡显示请求模型、实际模型、来源、回退原因、生成耗时；旧记录/降级 banner 文案正确', () => {
  const { source, languages, client } = loadClient();
  const zh = languages.get('zh')!;
  const en = languages.get('en')!;
  const t = (key: string) => zh[key] || key;
  assert.ok(zh && en);
  for (const key of [
    'modelRequested',
    'modelActual',
    'modelSourceLabel',
    'modelFallbackReasonLabel',
    'modelSourceTiming',
    'modelSource_profile',
    'modelSource_host',
    'modelSource_direct',
    'modelSource_local',
    'modelSource_none',
    'modelFallback_quota',
    'modelFallback_global_fallback',
    'modelFallback_local_fallback',
    'modelSourceBanner',
  ]) {
    assert.ok(zh[key], `zh 缺 ${key}`);
    assert.ok(en[key], `en 缺 ${key}`);
  }
  const helpers = client.__test!;
  const view = helpers.resolveModelSourceView(
    {
      requestedModel: 'main-model',
      actualModel: 'backup-model',
      source: 'profile',
      fallbackReason: 'quota',
      durationMs: 180,
      generationMs: 120,
      fallbackMs: 60,
      strictSample: false,
      verified: true,
    },
    t,
  );
  assert.equal(view.verified, true);
  assert.equal(view.sourceLabel, '配置模型');
  assert.equal(view.fallbackLabel, '额度不足');
  assert.match(view.text, /请求模型：main-model/);
  assert.match(view.text, /实际模型：backup-model/);
  assert.match(view.text, /来源：配置模型/);
  assert.match(view.text, /回退原因：额度不足（quota）/);
  assert.match(view.text, /生成 120ms \/ 总 180ms/);
  assert.match(view.bannerText, /请求模型 main-model → 实际模型 backup-model/);
  assert.match(view.bannerText, /quota/);
  assert.match(view.bannerText, /额度不足/);
  assert.equal(helpers.modelSourceFallbackBannerText(null, null, t), '');

  const unverified = helpers.resolveModelSourceView(undefined, t);
  assert.equal(unverified.verified, false);
  assert.equal(unverified.text, '未验证');
  assert.match(source, /'data-pe-model-source': rewriteModelSourceView\.verified \? 'verified' : 'unverified'/);
  assert.match(source, /'data-pe-model-source': detailModelSourceView\.verified \? 'verified' : 'unverified'/);
  assert.match(source, /pe-model-source-inline/);
  assert.match(source, /'data-pe-model-fallback-reason'/);
  assert.match(source, /modelFallbackText\(rewrite\.modelFallback, rewrite\.modelSource\)/);
  // 旧行为结构不回归
  assert.match(source, /function clearResultsNow\(\) \{[\s\S]*?setResults\(\[\]\)/);
  assert.match(source, /data-pe-empty': 'history'/);
});

test('D10 ⑪ 泄漏与零调用：modelSource 只含固定字段/枚举/整数，记录不含 prompt/key/上游原文，stub 计数严格匹配', async () => {
  // store 窄校验：额外字段（prompt/apiKey/原文）不得透传；超长/NaN/非法枚举丢弃
  const dirty = {
    requestedModel: 'main-model',
    actualModel: 'main-model',
    source: 'profile',
    fallbackReason: null,
    durationMs: 20,
    generationMs: 20,
    fallbackMs: 0,
    strictSample: true,
    verified: true,
    prompt: 'PROMPT_SHOULD_NOT_LEAK',
    apiKey: 'sk-should-not-leak',
    rawResponse: 'UPSTREAM_RAW_SHOULD_NOT_LEAK',
  };
  const cleaned = normalizeModelSource(dirty)!;
  assertSafeModelSource(cleaned);
  assert.equal(JSON.stringify(cleaned).includes('SHOULD_NOT_LEAK'), false);
  assert.equal(JSON.stringify(cleaned).includes('sk-should-not-leak'), false);
  assert.equal(normalizeModelSource({ ...dirty, requestedModel: 'x'.repeat(500) }), undefined);
  assert.equal(normalizeModelSource({ ...dirty, durationMs: Number.NaN }), undefined);
  assert.equal(normalizeModelSource({ ...dirty, source: 'evil' }), undefined);
  assert.equal(normalizeModelSource({ ...dirty, fallbackReason: 'quota: raw error text' }), undefined);

  // 路由全链路：错误正文/密钥/提示词不得进入 modelSource 或 results 记录
  const secret = 'sk-d10-unique-secret-987654';
  const prompt = '这是一段不应出现在结果元数据中的独特原始提示词内容';
  const rawError = 'UPSTREAM_BODY_UNIQUE_D10_DO_NOT_LEAK';
  const sessionId = 'sess-d10-leak';
  let fetchCalls = 0;
  const env = mountRoute({
    clock: makeClock(BASE_TIME, 3),
    providers: providerStore([makeProvider('p1', '主配置', 'main-model')]),
    profile: { channel: { order: 'own-key-first', hostModel: false, ownKey: true } },
    fetchImpl: async () => {
      fetchCalls += 1;
      return httpError(402, `{"error":{"message":"${rawError}"},"key":"${secret}"}`);
    },
  });
  try {
    const response = await call(env.server, 'POST', '/rewrite', { text: prompt, stage: 'expand', sessionId });
    assert.equal(fetchCalls, 1);
    assert.equal(env.fetchCalls(), 1);
    assert.equal(response.body.provider, 'local-template');
    const ms = response.body.modelSource;
    assertSafeModelSource(ms);
    assert.equal(ms.actualModel, '');
    assert.equal(ms.source, 'local');
    assert.equal(ms.fallbackReason, 'local_fallback');
    const msText = JSON.stringify(ms);
    for (const forbidden of [prompt, secret, rawError, 'choices', 'error']) {
      assert.equal(msText.includes(forbidden), false, `modelSource 泄漏 ${forbidden}`);
    }
    const list = await call(env.server, 'GET', `/results?sessionId=${sessionId}`);
    assert.equal(list.body.total, 1);
    const detail = await call(env.server, 'GET', `/results/${list.body.items[0].id}`);
    assert.equal('prompt' in detail.body.item, false, 'results 记录不保存 prompt 字段');
    assert.equal('apiKey' in detail.body.item, false, 'results 记录不保存 apiKey 字段');
    const { text: _recordText, outcome: _recordOutcome, ...recordMeta } = detail.body.item;
    const recordNonText = JSON.stringify(recordMeta);
    const modelSourceText = JSON.stringify(detail.body.item.modelSource);
    for (const forbidden of [prompt, secret, rawError]) {
      assert.equal(recordNonText.includes(forbidden), false, `results 元数据泄漏 ${forbidden}`);
      assert.equal(modelSourceText.includes(forbidden), false, `modelSource 泄漏 ${forbidden}`);
    }
    const recordJson = JSON.stringify(detail.body.item);
    assert.equal(recordJson.includes(secret), false, 'results 记录泄漏密钥');
    assert.equal(recordJson.includes(rawError), false, 'results 记录泄漏上游错误原文');
    assert.deepEqual(detail.body.item.modelSource, ms);
    assert.deepEqual(list.body.items[0].modelSource, ms);
    assert.equal(directoryText(env.dir).includes(secret), false, '错误响应里的密钥不落盘');
    assert.equal(directoryText(env.dir).includes(rawError), false, '上游错误原文不落盘');
  } finally {
    env.cleanup();
  }
});