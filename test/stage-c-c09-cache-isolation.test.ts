import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveConfig } from '../src/config.js';
import { computeAccessPolicy } from '../src/core/access-policy.js';
import {
  emptyModelHealth,
  findModelHealth,
  healthKey,
  loadModelHealth,
  markModelHealth,
  resetModelHealth,
  resetModelHealthFile,
  saveModelHealth,
} from '../src/core/model-health.js';
import { runPipeline, type EnhanceEngine, type LocalDraft } from '../src/core/pipeline.js';
import { mountPreviewRoute, PREVIEW_ROUTE_PREFIX, modelListCacheSize, clearModelListCache } from '../src/host/preview-route.js';
import { mountRealHost } from '../src/host/real-host.js';
import { appendResult } from '../src/host/results-store.js';
import { createPromptEnhancer } from '../src/plugin.js';
import { CLOUD_CACHE_SCHEMA, CloudCache } from '../src/runtime/cache.js';
import { testConfig } from '../src/testing/mock-host.js';
import { SAMPLE_DEBUG, SAMPLE_WRITING } from './helpers.js';
import type { EnhanceRequest } from '../src/types.js';

const STATS = { steps: 0, injected: 0, skipped: 0, repeats: 0, injectSkips: {}, lastReason: '', updatedAt: '' };
const SECRET = 'sk-c09sentinel123456789';
const PROJECT_A = 'aaaaaaaaaaaaaaaa';
const PROJECT_B = 'bbbbbbbbbbbbbbbb';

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
  const out = { status: 0, body: '', ops: [] as string[] };
  return {
    out,
    writableEnded: false,
    writeHead(status: number) {
      out.status = status;
    },
    flushHeaders() {},
    write(chunk: string) {
      out.ops.push('write');
      out.body += chunk;
      return true;
    },
    end(body?: string) {
      out.ops.push('end');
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
): Promise<{ status: number; raw: string; body: any }> {
  const url = `${PREVIEW_ROUTE_PREFIX}${path}`;
  const pathname = new URL(url, 'http://127.0.0.1').pathname;
  let handler = server.routes.get(pathname);
  if (!handler) {
    // prefix 路由（如 /results/:id）在测试替身中按最长前缀匹配
    let best = '';
    for (const candidate of server.routes.keys()) {
      if ((pathname === candidate || pathname.startsWith(`${candidate}/`)) && candidate.length > best.length) {
        best = candidate;
        handler = server.routes.get(candidate);
      }
    }
  }
  assert.ok(handler, `route not mounted: ${method} ${url}`);
  const res = makeRes();
  await handler(makeReq(method, url, payload), res);
  const raw = res.out.body;
  let body: any = {};
  try {
    body = raw.trim().length > 0 ? JSON.parse(raw) : {};
  } catch {
    body = {};
  }
  return { status: res.out.status, raw, body };
}

function mockJsonContent(content: string) {
  const payload = { choices: [{ message: { content } }] };
  return {
    ok: true,
    status: 200,
    headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'application/json' : null) },
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

function mockModelsJson() {
  const payload = { data: [{ id: 'model-a' }, { id: 'model-b' }] };
  return {
    ok: true,
    status: 200,
    headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'application/json' : null) },
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

interface RouteEnv {
  server: ReturnType<typeof makeWebServer>;
  config: ReturnType<typeof resolveConfig>;
  dir: string;
  deps: Record<string, any>;
  invalidations: Array<{ reason: string; scope?: unknown }>;
  cleanup: () => void;
}

function mountRoute(options: {
  profile?: Record<string, unknown>;
  projectIdRef?: { value: string };
  stateDir?: string;
} = {}): RouteEnv {
  const dir = options.stateDir ?? mkdtempSync(join(tmpdir(), 'pe-c09-route-'));
  const owned = !options.stateDir;
  const previousState = process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const config = resolveConfig({
    profile: (options.profile ?? {
      cloud: { enabled: true },
      channel: { ownKey: true, hostModel: true },
      telemetry: { enabled: true },
      persistence: { enabled: true },
    }) as never,
  });
  const server = makeWebServer();
  const invalidations: Array<{ reason: string; scope?: unknown }> = [];
  const projectRef = options.projectIdRef ?? { value: PROJECT_A };
  const deps: Record<string, any> = {
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config,
    stateDir: dir,
    snapshot: () => STATS,
    invalidateCaches: (reason: string, scope?: unknown) => {
      invalidations.push({ reason, scope });
    },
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
        channelAllowedProviders: config.values.channelAllowedProviders,
        revision: 1,
        providerFingerprint: 'host:false|own:true',
      }),
  };
  Object.defineProperty(deps, 'projectId', {
    enumerable: true,
    configurable: true,
    get: () => projectRef.value,
  });
  const report = mountPreviewRoute(deps as never);
  assert.equal(report.mounted, true);
  return {
    server,
    config,
    dir,
    deps,
    invalidations,
    cleanup: () => {
      report.dispose?.();
      if (previousState === undefined) delete process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
      else process.env.DSH_PROMPT_ENHANCER_STATE_DIR = previousState;
      if (owned) rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeEventHost(options: { webServer?: unknown } = {}) {
  const listeners = new Map<string, (...args: any[]) => any>();
  const commands = new Map<string, unknown>();
  const ctx = {
    get(name: string) {
      if (name === 'webServer') return options.webServer;
      if (name === 'commands') {
        return {
          register(definition: { name: string }) {
            commands.set(definition.name, definition);
            return () => commands.delete(definition.name);
          },
        };
      }
      return undefined;
    },
    on(event: string, fn: (...args: any[]) => any) {
      listeners.set(event, fn);
      return () => listeners.delete(event);
    },
  };
  return { ctx, listeners, commands };
}

function localDraft(raw: string): LocalDraft {
  return { text: raw, skeleton: raw, changes: [], placeholders: [], source: 'local' };
}

function pipelineRequest(overrides: Partial<EnhanceRequest> = {}): EnhanceRequest {
  return {
    requestId: 'req-c09',
    sessionId: 'session-a',
    turnId: 'turn-1',
    rawText: SAMPLE_DEBUG,
    language: 'zh',
    tier: 'standard',
    projectId: PROJECT_A,
    providerFingerprint: 'fp-1',
    policy: {
      cloudAllowed: true,
      projectDisabled: false,
      sensitiveHit: false,
      subagent: false,
      revision: 1,
      providerFingerprint: 'fp-1',
    },
    ...overrides,
  };
}

test('C09 pipeline/CloudCache：项目/会话/规则/语言/模型/来源/授权变化不命中旧缓存，同 scope 命中；拒绝/trace/persistence=false 0 读 0 写', async () => {
  let calls = 0;
  const cache = new CloudCache(50);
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
  const baseConfig = testConfig({ cloud: { enabled: true, mode: 'rewrite', retry: 0 } });
  const run = async (
    config: ReturnType<typeof testConfig>,
    request: EnhanceRequest = pipelineRequest({ turnId: `turn-${calls}-${cache.stats().size}` }),
  ) => runPipeline(request, { config, engine, cache });

  const first = await run(baseConfig, pipelineRequest({ turnId: 't1' }));
  assert.equal(first.source, 'cloud');
  assert.equal(calls, 1);
  const hit = await run(baseConfig, pipelineRequest({ turnId: 't2', requestId: 'req-same-2' }));
  assert.equal(hit.source, 'cloud');
  assert.equal(hit.cloudAttempts, 0, '同 scope 命中缓存');
  assert.equal(calls, 1);
  assert.equal(cache.stats().hits, 1);

  const missCases: Array<{ name: string; config?: ReturnType<typeof testConfig>; request: Partial<EnhanceRequest> }> = [
    { name: 'projectId', request: { projectId: PROJECT_B } },
    { name: 'sessionId', request: { sessionId: 'session-b' } },
    { name: 'tier', request: { tier: 'deep' } },
    { name: 'language detection', request: { rawText: 'Please fix the login bug and explain the root cause in English' } },
    { name: 'contextApproved', request: { contextApproved: true, context: { workdirKind: 'repo', stackTags: ['ts'] } } },
    { name: 'providerFingerprint(request)', request: { providerFingerprint: 'fp-2' } },
    { name: 'policy.providerFingerprint', request: { providerFingerprint: undefined, policy: { ...pipelineRequest().policy, providerFingerprint: 'fp-3' } } },
    { name: 'policy.revision', request: { policy: { ...pipelineRequest().policy, revision: 2 } } },
    { name: 'style', config: testConfig({ cloud: { enabled: true, mode: 'rewrite', retry: 0 }, style: 'sections' }), request: {} },
    { name: 'maxOutputChars', config: testConfig({ cloud: { enabled: true, mode: 'rewrite', retry: 0 }, limits: { maxOutputChars: 7000 } }), request: {} },
    { name: 'route.mode', config: testConfig({ cloud: { enabled: true, mode: 'slots', retry: 0 } }), request: {} },
    { name: 'route.model', config: testConfig({ cloud: { enabled: true, mode: 'rewrite', model: 'model-2', retry: 0 } }), request: {} },
    { name: 'channel hostModel', config: testConfig({ cloud: { enabled: true, mode: 'rewrite', retry: 0 }, channel: { hostModel: true } }), request: {} },
  ];
  for (const item of missCases) {
    const before: number = calls;
    const result = await run(item.config ?? baseConfig, pipelineRequest({ turnId: `miss-${item.name}`, ...item.request }));
    assert.ok(calls === before + 1, `${item.name} 变化应未命中旧缓存并重新调用模型`);
    assert.notEqual(result.status, 'skipped', `${item.name} 应进入生成路径`);
  }
  assert.ok(cache.stats().size > 1);

  // 拒绝路径：cloudAllowed=false 时 cache.get 0 次、模型 0 次
  const denyBefore = cache.stats();
  const denyCalls = calls;
  const denied = await run(
    baseConfig,
    pipelineRequest({
      turnId: 'denied',
      requestId: 'req-denied',
      policy: { cloudAllowed: false, projectDisabled: false, sensitiveHit: false, subagent: false, revision: 1 },
    }),
  );
  assert.equal(denied.source, 'local');
  assert.equal(calls, denyCalls, '拒绝路径 0 模型');
  const denyAfter = cache.stats();
  assert.equal(denyAfter.misses, denyBefore.misses, '拒绝路径 cache.get 0 次');
  assert.equal(denyAfter.hits, denyBefore.hits);
  assert.equal(denyAfter.size, denyBefore.size);

  // trace / persistence=false：不读不写缓存
  const offBefore = cache.stats();
  const offCalls = calls;
  await run(baseConfig, pipelineRequest({ turnId: 'trace-off', trace: true }));
  await run(baseConfig, pipelineRequest({ turnId: 'persist-off', persistenceAllowed: false }));
  assert.equal(calls, offCalls + 2);
  const offAfter = cache.stats();
  assert.equal(offAfter.misses, offBefore.misses, 'trace/persistence=false 0 读缓存');
  assert.equal(offAfter.hits, offBefore.hits);
  assert.equal(offAfter.size, offBefore.size, 'trace/persistence=false 0 写缓存');

  // cloudCache=false：不读不写
  const nocacheConfig = testConfig({ cloud: { enabled: true, mode: 'rewrite', retry: 0, cache: false } });
  const noBefore = cache.stats();
  await run(nocacheConfig, pipelineRequest({ turnId: 'nocache-1' }));
  await run(nocacheConfig, pipelineRequest({ turnId: 'nocache-2' }));
  const noAfter = cache.stats();
  assert.equal(noAfter.misses, noBefore.misses);
  assert.equal(noAfter.size, noBefore.size);
});

test('C09 CloudCache 结构：schema 不兼容丢弃、按 scope 清理并 bump epoch、上限 50', () => {
  const cache = new CloudCache(50);
  const draft = localDraft('cached');
  cache.set('k-a', draft, { projectId: PROJECT_A, sessionId: 'sa' });
  cache.set('k-b', draft, { projectId: PROJECT_A, sessionId: 'sb' });
  cache.set('k-c', draft, { projectId: PROJECT_B, sessionId: 'sa' });
  assert.equal(cache.stats().schema, CLOUD_CACHE_SCHEMA);
  assert.equal(cache.stats().size, 3);
  assert.equal(cache.get('k-a')?.text, 'cached');

  // 旧结构条目直接丢弃，不跨升级复用
  const internal = cache as unknown as { entries: Map<string, unknown> };
  internal.entries.set('legacy-entry', { schema: 1, draft, projectId: PROJECT_A, sessionId: 'sa' });
  const beforeMisses = cache.stats().misses;
  assert.equal(cache.get('legacy-entry'), undefined);
  assert.equal(cache.stats().misses, beforeMisses + 1);
  assert.equal(cache.stats().size, 3);

  // clearScope(projectId) 只删该项目；epoch 递增
  const epoch0 = cache.stats().epoch;
  const removedProject = cache.clearScope({ projectId: PROJECT_A });
  assert.equal(removedProject, 2);
  assert.equal(cache.stats().size, 1);
  assert.equal(cache.get('k-c')?.text, 'cached');
  assert.equal(cache.get('k-a'), undefined);
  assert.equal(cache.stats().epoch, epoch0 + 1);

  // clearScope(sessionId) 只删该会话
  cache.set('k-d', draft, { projectId: PROJECT_B, sessionId: 'sb' });
  const removedSession = cache.clearScope({ sessionId: 'sb' });
  assert.equal(removedSession, 1);
  assert.equal(cache.stats().size, 1);
  assert.equal(cache.stats().epoch, epoch0 + 2);

  // 容量上限 50（LRU 淘汰最旧）
  for (let i = 0; i < 70; i += 1) {
    cache.set(`fill-${i}`, { ...draft, text: `v${i}` }, { projectId: PROJECT_A, sessionId: 'sa' });
  }
  assert.equal(cache.stats().size, 50);
  assert.equal(cache.get('fill-0'), undefined);
  assert.equal(cache.get('fill-69')?.text, 'v69');
  const epochBeforeClear = cache.stats().epoch;
  clearModelListCache();
  cache.clear();
  assert.equal(cache.stats().size, 0);
  assert.equal(cache.stats().epoch, epochBeforeClear + 1);
});

test('C09 A-67 provider 路由 → invalidateCaches 桥 → runtime CloudCache 清空并 bump epoch；重新允许不命中旧项', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-c09-bridge-'));
  const cwd = mkdtempSync(join(tmpdir(), 'pe-c09-cwd-'));
  const server = makeWebServer();
  const host = makeEventHost({ webServer: server });
  let llmCalls = 0;
  const runtime = createPromptEnhancer({
    ctx: host.ctx as never,
    cwd,
    stateDir: dir,
    bindAbstractHost: false,
    llm: {
      complete: async () => {
        llmCalls += 1;
        return { text: `你是一名资深工程师。\n\n${SAMPLE_DEBUG}\n\n先给结论。` };
      },
    },
    layers: {
      profile: {
        interaction: { mode: 'auto' },
        cloud: { enabled: true, retry: 0 },
        channel: { hostModel: true, ownKey: true },
        telemetry: { enabled: true },
        persistence: { enabled: true },
      },
    },
  });
  const report = mountRealHost({
    ctx: host.ctx as never,
    runtime,
    config: runtime.resolvedConfig,
    stateDir: dir,
    probeDir: dir,
    log: () => {},
  });
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async (url: string) => {
    fetchCalls += 1;
    if (String(url).includes('/models')) return mockModelsJson();
    return mockJsonContent('ok');
  }) as unknown as typeof fetch;
  try {
    assert.equal(report.preStep, true);
    const epoch = () => Number((runtime as unknown as { cacheEpoch: number }).cacheEpoch ?? 0);
    const submit = async (turnId: string) => runtime.submit({
      text: SAMPLE_DEBUG,
      sessionId: 's-bridge',
      turnId,
      apply: false,
    });
    const e0 = epoch();
    await submit('t1');
    assert.equal(llmCalls, 1);
    await submit('t2');
    assert.equal(llmCalls, 1, '同 scope 应命中缓存');
    assert.ok(runtime.panelState().metrics.cacheHits >= 1);

    // provider 保存 → invalidateCaches：清缓存并 bump epoch；再提交不命中旧项
    const saved = await call(server, 'POST', '/providers', {
      name: 'P1',
      baseURL: 'https://p1-c09.example/v1',
      apiKey: SECRET,
      model: 'model-p1',
    });
    assert.equal(saved.body.ok, true);
    assert.ok(epoch() > e0, 'provider 保存后 cacheEpoch 应递增');
    const e1 = epoch();
    await submit('t3');
    assert.equal(llmCalls, 2, '保存后重新生成，不命中旧缓存');

    // /providers/active → invalidateCaches
    const active = await call(server, 'POST', '/providers/active', { id: saved.body.item.id });
    assert.equal(active.body.ok, true);
    assert.ok(epoch() > e1);
    const e2 = epoch();
    await submit('t4');
    assert.equal(llmCalls, 3);

    // /providers/fallback → invalidateCaches
    const fallback = await call(server, 'POST', '/providers/fallback', {
      enabled: true,
      order: [saved.body.item.id],
    });
    assert.equal(fallback.body.ok, true, JSON.stringify(fallback.body));
    assert.ok(epoch() > e2);
    const e3 = epoch();
    await submit('t5');
    assert.equal(llmCalls, 4);

    // /providers DELETE → invalidateCaches（同时 reset 对应 provider 健康 scope）
    const deleted = await call(server, 'DELETE', `/providers?id=${encodeURIComponent(saved.body.item.id)}`);
    assert.equal(deleted.body.ok, true);
    assert.ok(epoch() > e3);
    const e4 = epoch();
    await submit('t6');
    assert.equal(llmCalls, 5);

    // 重新保存 + /providers/models 刷新 → invalidateCaches（models_refresh）
    const saved2 = await call(server, 'POST', '/providers', {
      name: 'P2',
      baseURL: 'https://p2-c09.example/v1',
      apiKey: 'sk-c09-second-12345678',
      model: 'model-p2',
    });
    assert.equal(saved2.body.ok, true);
    const e5 = epoch();
    const models = await call(server, 'POST', '/providers/models', { id: saved2.body.item.id });
    assert.equal(models.body.ok, true, JSON.stringify(models.body));
    assert.ok(epoch() > e5, 'models 刷新后 cacheEpoch 应递增');
    const e6 = epoch();
    await submit('t7');
    assert.equal(llmCalls, 6);

    // 权限/授权变化：runtime.setEnabled 调用 invalidateCaches
    await submit('t8');
    assert.equal(llmCalls, 6, 't8 命中缓存');
    runtime.setEnabled(false);
    assert.ok(epoch() > e6, 'setEnabled(false) 递增 epoch');
    const e7 = epoch();
    runtime.setEnabled(true);
    assert.ok(epoch() > e7, 'setEnabled(true) 递增 epoch');
    const e8 = epoch();
    await submit('t9');
    assert.equal(llmCalls, 7, '权限变化后不命中旧缓存');

    // /session/close → invalidateCaches(scope)
    const e9 = epoch();
    const closed = await call(server, 'POST', '/session/close', { sessionId: 's-bridge' });
    assert.equal(closed.body.ok, true);
    assert.ok(epoch() > e9, '/session/close 递增 epoch');
    await submit('t10');
    assert.equal(llmCalls, 8);

    // 全程只使用 stub fetch（/models 1 次），无真实外连
    assert.equal(fetchCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
    runtime.dispose();
    rmSync(dir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('C09 模型列表缓存 ≤32 且带项目/授权指纹；项目切换/保存清空；model-health 项目隔离与 scope 重置', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    return mockModelsJson();
  }) as unknown as typeof fetch;
  const projectRef = { value: PROJECT_A };
  const env = mountRoute({ projectIdRef: projectRef });
  try {
    clearModelListCache();
    for (let i = 0; i < 35; i += 1) {
      const res = await call(env.server, 'POST', '/providers/models', {
        baseURL: `https://m${i}.example/v1`,
        apiKey: `sk-model-${i}-12345678`,
      });
      assert.equal(res.body.ok, true, JSON.stringify(res.body));
    }
    assert.equal(modelListCacheSize(), 32, '模型列表缓存上限 32');
    assert.equal(fetchCalls, 35);
    assert.ok(env.invalidations.some((item) => item.reason === 'models_refresh'));

    // 项目切换：currentPolicy 检测到 projectId 变化，清空模型列表缓存，不跨项目复用
    projectRef.value = PROJECT_B;
    const next = await call(env.server, 'POST', '/providers/models', {
      baseURL: 'https://project-b.example/v1',
      apiKey: 'sk-model-b-12345678',
    });
    assert.equal(next.body.ok, true);
    assert.equal(modelListCacheSize(), 1, '项目切换后旧项目条目被清空，只保留当前项目一条');
    assert.ok(env.invalidations.some((item) => item.reason === 'project_change'));

    // provider 保存即清模型列表缓存
    const saved = await call(env.server, 'POST', '/providers', {
      name: 'P',
      baseURL: 'https://p-c09-model.example/v1',
      apiKey: SECRET,
      model: 'm1',
    });
    assert.equal(saved.body.ok, true);
    assert.equal(modelListCacheSize(), 0);
    assert.ok(env.invalidations.some((item) => item.reason === 'provider_save'));
  } finally {
    globalThis.fetch = originalFetch;
    clearModelListCache();
    env.cleanup();
  }

  // healthKey：两参兼容旧格式，三参包含 projectId
  assert.equal(healthKey('p1', 'm1'), 'p1::m1');
  assert.equal(healthKey('p1', 'm1', PROJECT_A), `${PROJECT_A}::p1::m1`);
  let store = emptyModelHealth();
  store = markModelHealth(store, { profileId: 'p1', model: 'm1', projectId: PROJECT_A, status: 'quota', errorCode: 'quota' });
  store = markModelHealth(store, { profileId: 'p1', model: 'm1', projectId: PROJECT_B, status: 'rate', errorCode: 'rate' });
  store = markModelHealth(store, { profileId: 'p1', model: 'm1', status: 'error', errorCode: 'legacy' });
  store = markModelHealth(store, { profileId: 'p2', model: 'm2', projectId: PROJECT_A, status: 'quota' });
  assert.equal(findModelHealth(store, 'p1', 'm1', PROJECT_A)?.status, 'quota');
  assert.equal(findModelHealth(store, 'p1', 'm1', PROJECT_B)?.status, 'rate');
  assert.equal(findModelHealth(store, 'p1', 'm1')?.status, 'error', '两参读取旧全局条目兼容');
  assert.equal(findModelHealth(store, 'p1', 'm1', 'cccccccccccccccc')?.status, 'error', '项目无条目回落旧全局');

  // reset by project：只删目标项目，其它项目与旧全局保留
  const afterResetA = resetModelHealth(store, undefined, undefined, PROJECT_A);
  assert.equal(Object.keys(afterResetA.entries).length, 2);
  assert.equal(findModelHealth(afterResetA, 'p1', 'm1', PROJECT_A)?.status, 'error', 'A 条目删除后回落旧全局');
  assert.equal(afterResetA.entries[healthKey('p1', 'm1', PROJECT_B)]?.status, 'rate');
  assert.equal(afterResetA.entries[healthKey('p4', 'm4')], undefined);
  assert.equal(Object.keys(resetModelHealth(store).entries).length, 0, '无参数重置整表');

  // resetModelHealthFile：按 profileId/model/projectId 精确落盘
  const file = join(mkdtempSync(join(tmpdir(), 'pe-c09-health-')), 'model-health.json');
  try {
    saveModelHealth(file, store);
    const afterProfileReset = resetModelHealthFile(file, { profileId: 'p1', projectId: PROJECT_B });
    assert.equal(findModelHealth(afterProfileReset, 'p1', 'm1', PROJECT_B)?.status, 'error', 'B 条目清除后回落旧全局');
    assert.equal(afterProfileReset.entries[healthKey('p1', 'm1', PROJECT_A)]?.status, 'quota');
    const persisted = loadModelHealth(file);
    assert.equal(persisted.entries[healthKey('p1', 'm1', PROJECT_B)], undefined);
    assert.equal(Object.keys(persisted.entries).length, 3);
  } finally {
    rmSync(join(file, '..'), { recursive: true, force: true });
  }
});

test('C09 history/state 按 sessionId/projectId 过滤、无 query 兼容旧全局；close 清 scoped 历史与 last；客户端版本按项目隔离', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => mockJsonContent('你是一名资深工程师。\n\n这是按补充要求输出的完整规格说明，包含目标、约束、验收标准与交付步骤。')) as unknown as typeof fetch;
  const projectRef = { value: PROJECT_A };
  const env = mountRoute({ projectIdRef: projectRef });
  try {
    const saved = await call(env.server, 'POST', '/providers', {
      name: 'P',
      baseURL: 'https://p-c09-history.example/v1',
      apiKey: SECRET,
      model: 'model-p',
    });
    assert.equal(saved.body.ok, true);
    await call(env.server, 'POST', '/providers/active', { id: saved.body.item.id });

    // history 条目由 /preview 写入（带 sessionId/projectId）；lastRewrite 由 /rewrite 写入
    const preview = (sessionId: string, marker: string) =>
      call(env.server, 'POST', '/preview', { text: `${SAMPLE_WRITING} ${marker}`, sessionId });
    const pA = await preview('sess-a', 'hist-a');
    assert.equal(pA.body.ok, true);
    const pB = await preview('sess-b', 'hist-b');
    assert.equal(pB.body.ok, true);
    projectRef.value = PROJECT_B;
    const pC = await preview('sess-c', 'hist-c');
    assert.equal(pC.body.ok, true);

    const rewrite = (sessionId: string, requestId: string) =>
      call(env.server, 'POST', '/rewrite', {
        stage: 'refine',
        sourceText: '原始需求：实现订单导出功能',
        constraintText: `补充约束：保留分页与权限检查 ${requestId}`,
        text: `当前规格 ${requestId}：分页与权限`,
        sessionId,
        requestId,
        projectId: projectRef.value,
      });

    const scopedA = await call(env.server, 'GET', `/history?projectId=${PROJECT_A}&sessionId=sess-a`);
    assert.equal(scopedA.body.items.length, 1);
    assert.equal(scopedA.body.items[0].sessionId, 'sess-a');
    assert.equal(scopedA.body.items[0].projectId, PROJECT_A);
    assert.equal(scopedA.body.items[0].id, pA.body.id);
    const scopedP1 = await call(env.server, 'GET', `/history?projectId=${PROJECT_A}`);
    assert.equal(scopedP1.body.items.length, 2);
    assert.equal(scopedP1.body.items.every((item: any) => item.projectId === PROJECT_A), true);
    const scopedP2 = await call(env.server, 'GET', `/history?projectId=${PROJECT_B}&sessionId=sess-c`);
    assert.equal(scopedP2.body.items.length, 1);
    const scopedWrong = await call(env.server, 'GET', `/history?projectId=${PROJECT_A}&sessionId=sess-c`);
    assert.equal(scopedWrong.body.items.length, 0, '项目与会话不匹配不得返回');
    const allHistory = await call(env.server, 'GET', '/history');
    for (const id of [pA.body.id, pB.body.id, pC.body.id]) {
      assert.ok(allHistory.body.items.some((item: any) => item.id === id), '无 query 保持旧全局读兼容');
    }

    projectRef.value = PROJECT_A;
    const rA = await rewrite('sess-a', 'req-a');
    assert.equal(rA.body.ok, true, JSON.stringify(rA.body).slice(0, 300));
    assert.equal(rA.body.persisted, true);
    const rB = await rewrite('sess-b', 'req-b');
    assert.equal(rB.body.ok, true);
    projectRef.value = PROJECT_B;
    const rC = await rewrite('sess-c', 'req-c');
    assert.equal(rC.body.ok, true);

    const stateC = await call(env.server, 'GET', `/state?sessionId=sess-c&projectId=${PROJECT_B}`);
    assert.equal(stateC.body.projectId, PROJECT_B);
    assert.equal(stateC.body.lastRewrite?.sessionId, 'sess-c');
    assert.equal(stateC.body.lastRewrite?.projectId, PROJECT_B);
    const stateWrong = await call(env.server, 'GET', `/state?sessionId=sess-a&projectId=${PROJECT_B}`);
    assert.equal(stateWrong.body.lastRewrite, null, '不匹配的 scoped 查询不返回其它会话 lastRewrite');
    const stateAll = await call(env.server, 'GET', '/state');
    assert.equal(stateAll.body.lastRewrite?.sessionId, 'sess-c', '无 query 保持旧全局 lastRewrite');
    assert.equal(stateAll.body.lastRewrite?.projectId, PROJECT_B);

    // /session/close 清对应 scoped history 与 last 记录
    const closeC = await call(env.server, 'POST', '/session/close', { sessionId: 'sess-c' });
    assert.equal(closeC.body.ok, true);
    const historyC = await call(env.server, 'GET', `/history?projectId=${PROJECT_B}&sessionId=sess-c`);
    assert.equal(historyC.body.items.length, 0, 'close 后 scoped history 清空');
    const globalAfterC = await call(env.server, 'GET', '/history');
    assert.equal(globalAfterC.body.items.some((item: any) => item.id === pC.body.id), false);
    assert.equal(globalAfterC.body.items.some((item: any) => item.id === pA.body.id), true);
    assert.equal((await call(env.server, 'GET', '/state')).body.lastRewrite, null);
    const closeA = await call(env.server, 'POST', '/session/close', { sessionId: 'sess-a' });
    assert.equal(closeA.body.ok, true);
    const historyA = await call(env.server, 'GET', `/history?projectId=${PROJECT_A}&sessionId=sess-a`);
    assert.equal(historyA.body.items.length, 0);
    const historyB = await call(env.server, 'GET', `/history?projectId=${PROJECT_A}&sessionId=sess-b`);
    assert.equal(historyB.body.items.length, 1);
    assert.equal(historyB.body.items[0].id, pB.body.id);

    // 客户端版本按 projectId 命名空间隔离，上限 5，trace/关闭持久化不读写
    const source = readFileSync(join(process.cwd(), 'client', 'index.js'), 'utf8');
    assert.match(source, /const REWRITE_VERSION_PREFIX = 'pe\.rewriteVersions\.';/);
    assert.match(source, /function rewriteVersionKey\(projectId\)[\s\S]{0,220}\$\{REWRITE_VERSION_PREFIX\}\$\{id\}/);
    assert.match(source, /function readRewriteVersions\(projectId, trace, persistenceAllowed\) \{[\s\S]{0,180}trace === true \|\| persistenceAllowed === false\) return \[\]/);
    assert.match(source, /function writeRewriteVersions\(projectId, list, trace, persistenceAllowed\) \{[\s\S]{0,220}trace === true \|\| persistenceAllowed === false\) return;[\s\S]{0,500}list\.slice\(0, 5\)/);
    assert.match(source, /window\.localStorage\.getItem\(key\)/);
    // C08 A-69：新写入为 {v:2,savedAt,items}（仍保留 list.slice(0,5) 上限），并带 clearedAt 标记键
    assert.match(
      source,
      /window\.localStorage\.setItem\(key, JSON\.stringify\(\{ v: 2, savedAt, items: list\.slice\(0, 5\) \}\)\)/,
    );
    assert.match(source, /const REWRITE_VERSIONS_CLEARED_KEY = 'pe\.rewriteVersionsClearedAt';/);
    assert.equal(source.includes("localStorage.getItem('pe.rewriteVersions')"), false, '不读旧全局版本键');
    assert.match(source, /\/history\?sessionId=/);
    const loadResultsBlock = source.slice(
      source.indexOf('const loadResults = React.useCallback'),
      source.indexOf('// 搜索防抖'),
    );
    assert.equal(
      loadResultsBlock.includes("params.set('sessionId'"),
      false,
      'C3-fix-1：/results 不再发送瞬时 sessionId，跨窗口按 projectId 可见',
    );
    assert.match(loadResultsBlock, /const projectId = projectIdRef\.current;/);
    assert.match(
      loadResultsBlock,
      /if \(!projectId\) \{[\s\S]{0,180}setResults\(\[\]\);[\s\S]{0,180}return Promise\.resolve\(\);/,
      'projectId 为空 fail-closed，不发 /results 请求',
    );
    assert.match(loadResultsBlock, /params\.set\('projectId', projectId\);/);
    assert.match(loadResultsBlock, /params\.set\('viewerSessionId', WINDOW_SESSION_ID\);/);
    assert.match(loadResultsBlock, /if \(current\.since\) params\.set\('since', String\(current\.since\)\);/);
    assert.match(loadResultsBlock, /\/results\?\$\{params\.toString\(\)\}/);
  } finally {
    globalThis.fetch = originalFetch;
    env.cleanup();
  }
});

test('C09 C3-fix-1 D3 /results 跨窗口按项目可见、projectB 隔离、trace viewer 阻断；客户端不传 sessionId 且 projectId 为空 fail-closed', async () => {
  const env = mountRoute({ projectIdRef: { value: PROJECT_A } });
  try {
    const recordId = 'res-fix1-project-a';
    const written = appendResult(env.dir, {
      id: recordId,
      stage: 'expand',
      provider: 'local',
      model: 'template',
      durationMs: 1,
      text: `跨窗口结果 ${SAMPLE_WRITING}`,
      applied: false,
      projectId: PROJECT_A,
      sessionId: 'session-A',
    });
    assert.equal(written.ok, true, JSON.stringify(written));

    // 不同 sessionId、同 projectA：结果页跨窗口可见（viewerSessionId 不参与过滤）
    const crossWindow = await call(
      env.server,
      'GET',
      `/results?projectId=${PROJECT_A}&viewerSessionId=session-B`,
    );
    assert.equal(crossWindow.status, 200);
    assert.equal(crossWindow.body.ok, true);
    assert.equal(crossWindow.body.items.length, 1);
    assert.equal(crossWindow.body.items[0].id, recordId);
    assert.equal(crossWindow.body.trace, undefined);
    assert.equal(crossWindow.body.matched, 1);
    assert.equal(crossWindow.body.total, 1);

    // 显式 sessionId 仍保持 API scoped 过滤（旧能力不放宽）
    const scopedWrong = await call(
      env.server,
      'GET',
      `/results?projectId=${PROJECT_A}&sessionId=session-B`,
    );
    assert.equal(scopedWrong.body.items.length, 0);
    const scopedRight = await call(
      env.server,
      'GET',
      `/results?projectId=${PROJECT_A}&sessionId=session-A`,
    );
    assert.equal(scopedRight.body.items.length, 1);
    assert.equal(scopedRight.body.items[0].id, recordId);

    // 其它项目不可见
    const otherProject = await call(
      env.server,
      'GET',
      `/results?projectId=${PROJECT_B}&viewerSessionId=session-B`,
    );
    assert.equal(otherProject.body.items.length, 0);

    // trace viewer：列表、详情、applied 标记均阻断，且不修改旧记录
    const viewer = 'viewer-traced-fix1';
    const bound = await call(env.server, 'POST', '/session/trace', { sessionId: viewer, trace: true });
    assert.equal(bound.body.ok, true);
    assert.equal(bound.body.trace, true);
    const blockedList = await call(
      env.server,
      'GET',
      `/results?projectId=${PROJECT_A}&viewerSessionId=${viewer}`,
    );
    assert.equal(blockedList.status, 200);
    assert.equal(blockedList.body.ok, true);
    assert.deepEqual(blockedList.body.items, []);
    assert.equal(blockedList.body.matched, 0);
    assert.equal(blockedList.body.total, 0);
    assert.equal(blockedList.body.trace, true);
    const blockedListBySession = await call(
      env.server,
      'GET',
      `/results?projectId=${PROJECT_A}&sessionId=${viewer}`,
    );
    assert.deepEqual(blockedListBySession.body.items, []);
    assert.equal(blockedListBySession.body.trace, true);
    const blockedDetail = await call(
      env.server,
      'GET',
      `/results/${recordId}?viewerSessionId=${viewer}`,
    );
    assert.equal(blockedDetail.status, 404);
    assert.equal(blockedDetail.body.ok, false);
    assert.equal(blockedDetail.body.trace, true);
    const blockedDetailBySession = await call(
      env.server,
      'GET',
      `/results/${recordId}?sessionId=${viewer}`,
    );
    assert.equal(blockedDetailBySession.status, 404);
    assert.equal(blockedDetailBySession.body.trace, true);
    const blockedApplied = await call(
      env.server,
      'POST',
      `/results/${recordId}/applied?viewerSessionId=${viewer}`,
      { applied: true },
    );
    assert.equal(blockedApplied.status, 404);
    assert.equal(blockedApplied.body.trace, true);
    const unchanged = await call(env.server, 'GET', `/results/${recordId}?sessionId=session-A`);
    assert.equal(unchanged.status, 200);
    assert.equal(unchanged.body.item.applied, false, 'trace viewer 不得改写旧记录 applied 标记');

    // trace 关闭后同项目恢复可见
    await call(env.server, 'POST', '/session/close', { sessionId: viewer });
    const afterClose = await call(
      env.server,
      'GET',
      `/results?projectId=${PROJECT_A}&viewerSessionId=${viewer}`,
    );
    assert.equal(afterClose.body.items.length, 1);
    assert.equal(afterClose.body.items[0].id, recordId);

    // 客户端静态契约：不设置 sessionId；projectId 缺失 fail-closed；设置 projectId/viewerSessionId/since
    const source = readFileSync(join(process.cwd(), 'client', 'index.js'), 'utf8');
    const loadResultsBlock = source.slice(
      source.indexOf('const loadResults = React.useCallback'),
      source.indexOf('// 搜索防抖'),
    );
    assert.equal(loadResultsBlock.includes("params.set('sessionId'"), false, '/results 不发送瞬时 sessionId');
    assert.match(loadResultsBlock, /const projectId = projectIdRef\.current;/);
    assert.match(
      loadResultsBlock,
      /if \(!projectId\) \{[\s\S]{0,180}setResults\(\[\]\);[\s\S]{0,180}return Promise\.resolve\(\);/,
      'projectId 为空 fail-closed，不发请求',
    );
    assert.match(loadResultsBlock, /params\.set\('projectId', projectId\);/);
    assert.match(loadResultsBlock, /params\.set\('viewerSessionId', WINDOW_SESSION_ID\);/);
    assert.match(loadResultsBlock, /if \(current\.since\) params\.set\('since', String\(current\.since\)\);/);
    assert.match(
      source,
      /function openResultDetail\(item\) \{[\s\S]{0,330}if \(windowTraceRef\.current\) \{[\s\S]{0,130}setResultDetailLoading\(false\);[\s\S]{0,50}return;/,
      'trace 下详情早退不发请求',
    );
    assert.match(
      source,
      /function openResultDetail\(item\) \{[\s\S]{0,950}\?viewerSessionId=\$\{encodeURIComponent\(WINDOW_SESSION_ID\)\}/,
    );
    assert.match(
      source,
      /if \(appliedRecordId\.length > 0 && !windowTraceRef\.current\) \{[\s\S]{0,420}applied\?viewerSessionId=\$\{encodeURIComponent\(WINDOW_SESSION_ID\)\}/,
      'trace 下 applied 标记早退不发请求',
    );
    assert.match(
      source,
      /if \(recordId\.length > 0 && !windowTraceRef\.current\) \{[\s\S]{0,430}applied\?viewerSessionId=\$\{encodeURIComponent\(WINDOW_SESSION_ID\)\}/,
      'trace 下撤销 applied 标记早退不发请求',
    );
  } finally {
    env.cleanup();
  }
});