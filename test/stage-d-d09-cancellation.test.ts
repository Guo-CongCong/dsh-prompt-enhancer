import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { withTimeout } from '../src/core/timeouts.js';
import { runPipeline, type EnhanceEngine } from '../src/core/pipeline.js';
import { testConfig } from '../src/testing/mock-host.js';
import { createHarness, SAMPLE_DEBUG } from './helpers.js';
import { MockHost } from '../src/testing/mock-host.js';
import { resolveConfig } from '../src/config.js';
import { computeAccessPolicy, type EffectiveAccessPolicy } from '../src/core/access-policy.js';
import { SessionTraceRegistry } from '../src/core/retention.js';
import { mountPreviewRoute, PREVIEW_ROUTE_PREFIX } from '../src/host/preview-route.js';
import { contentHash } from '../src/core/rewrite.js';
import type { EnhanceRequest } from '../src/types.js';

// D09：取消信号贯穿与半成品草稿验证。全部使用本地替身/桩，不发起真实外连。

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLIENT_PATH = join(ROOT, 'client', 'index.js');
const PROJECT_A = 'aaaaaaaaaaaaaaaa';
const STATS = { steps: 0, injected: 0, skipped: 0, repeats: 0, injectSkips: {}, lastReason: '', updatedAt: '' };
const FATAL_SIGNAL = 'D09 禁止真实外连';

const BASE_DRAFT = '目标\n保留 50 条记录，编号 A-100。\n\n功能\n支持导出。';
const SOURCE_TEXT = '原始需求：做一个订单管理工具，保留 50 条记录，编号 A-100。';
const GOOD_FINAL = '目标\n保留 50 条记录，编号 A-100。\n上线审批：需要负责人签字。\n\n功能\n支持导出。';

function defaultProfile(overrides: Record<string, unknown> = {}) {
  return {
    interaction: { mode: 'auto' },
    cloud: { enabled: true, retry: 0 },
    channel: { hostModel: true, ownKey: true },
    telemetry: { enabled: true },
    persistence: { enabled: true },
    ...overrides,
  };
}

function refineBody(overrides: Record<string, unknown> = {}) {
  return {
    stage: 'refine',
    sourceText: SOURCE_TEXT,
    constraintText: BASE_DRAFT,
    text: '补充“上线审批”',
    tier: 'standard',
    sessionId: 'sess-d09-refine',
    requestId: 'req-d09-refine',
    draftVersionId: 'dv-1-d09',
    baseDraftHash: contentHash(BASE_DRAFT),
    projectId: PROJECT_A,
    ...overrides,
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
  const raw = res.out.body;
  let body: any = {};
  try {
    body = raw.trim().length > 0 ? JSON.parse(raw) : {};
  } catch {
    body = {};
  }
  return { status: res.out.status, raw, body };
}

function sendDirect(server: ReturnType<typeof makeWebServer>, method: string, path: string, payload?: unknown) {
  const url = `${PREVIEW_ROUTE_PREFIX}${path}`;
  const handler = findHandler(server, url);
  assert.ok(handler, `route not mounted: ${method} ${url}`);
  const res = makeRes();
  const promise = Promise.resolve(handler(makeReq(method, url, payload), res));
  return { promise, res };
}

function mountRoute(options: {
  stateDir?: string;
  profile?: Record<string, unknown>;
  llm?: { complete?: (input: Record<string, unknown>) => Promise<unknown>; [key: string]: unknown };
} = {}) {
  const dir = options.stateDir ?? mkdtempSync(join(tmpdir(), 'pe-d09-route-'));
  const owned = !options.stateDir;
  const previousState = process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const config = resolveConfig({ profile: (options.profile ?? defaultProfile()) as never });
  const server = makeWebServer();
  const allow = { value: true };
  const trace = new SessionTraceRegistry();
  let llmCalls = 0;
  let fetchCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error(FATAL_SIGNAL);
  }) as unknown as typeof fetch;
  const rawLlm = options.llm;
  const llm = rawLlm
    ? {
        ...rawLlm,
        ...(typeof rawLlm.complete === 'function'
          ? {
              complete: async (input: Record<string, unknown>) => {
                llmCalls += 1;
                return rawLlm.complete!(input);
              },
            }
          : {}),
      }
    : undefined;
  const policyOf = (runtimeEnabled: boolean, revision = 1): EffectiveAccessPolicy =>
    computeAccessPolicy({
      disposed: false,
      configuredEnabled: config.values.enabled,
      runtimeEnabled,
      managedLocked: false,
      pathDisabled: false,
      cloudEnabled: config.values.cloudEnabled,
      channelHostModel: config.values.channelHostModel,
      channelOwnKey: config.values.channelOwnKey,
      channelAllowedProviders: config.values.channelAllowedProviders,
      revision,
      providerFingerprint: 'd09:test',
    });
  const report = mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config,
    stateDir: dir,
    snapshot: () => STATS,
    trace,
    ...(llm ? { llm } : {}),
    policy: () => policyOf(allow.value, 1),
  } as never);
  assert.equal(report.mounted, true);
  return {
    server,
    dir,
    llmCalls: () => llmCalls,
    fetchCalls: () => fetchCalls,
    cleanup: () => {
      report.dispose?.();
      globalThis.fetch = originalFetch;
      if (previousState === undefined) delete process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
      else process.env.DSH_PROMPT_ENHANCER_STATE_DIR = previousState;
      if (owned) rmSync(dir, { recursive: true, force: true });
    },
  };
}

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
  assert.ok(captured, 'client bundle 应注册');
  const react = { createElement: (...args: unknown[]) => args };
  const client = captured.factory((name: string) => {
    if (name === 'react') return react;
    if (name === 'react-dom') return {};
    throw new Error(`unexpected client require: ${name}`);
  });
  client.apply({
    effect(fn: () => unknown) {
      fn();
    },
    locale: {
      register() {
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
  });
  return { source, client };
}

function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => !name.startsWith('.')).sort();
}

function snapshotFiles(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of listFiles(dir)) {
    const full = join(dir, name);
    if (statSync(full).isFile()) out[name] = readFileSync(full, 'utf8');
  }
  return out;
}

function opUrl(operationId: string, sessionId: string): string {
  return `/rewrite/operation?operationId=${encodeURIComponent(operationId)}&sessionId=${encodeURIComponent(sessionId)}`;
}

function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  return new Promise((resolvePromise, reject) => {
    const tick = () => {
      if (predicate()) {
        resolvePromise();
        return;
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error('waitFor timeout'));
        return;
      }
      setTimeout(tick, 10);
    };
    tick();
  });
}

function pipelineRequest(overrides: Partial<EnhanceRequest> = {}): EnhanceRequest {
  return {
    requestId: 'req-d09-pipeline',
    sessionId: 'sess-d09-pipeline',
    turnId: 'turn-d09-pipeline',
    rawText: '帮我写个周报，这周做了登录重构和修了3个 bug',
    tier: 'standard',
    policy: { cloudAllowed: true, projectDisabled: false, sensitiveHit: false, subagent: false },
    ...overrides,
  };
}

function localDraft(source: 'local' | 'cloud' = 'local') {
  const text = '【任务】\n帮我写个周报\n\n【约束】\n- 不编造事实。';
  return { text, skeleton: text, changes: [], placeholders: [], source };
}

function assertCancelledResult(result: any, expected: { source?: string; cloudAttempts?: number } = {}) {
  assert.equal(result.status, 'failed');
  assert.equal(result.cancelled, true);
  assert.equal(result.reasonCode, 'cancelled');
  assert.equal(result.enhancedText, undefined, '取消结果不得携带可应用正文');
  if (expected.source !== undefined) assert.equal(result.source, expected.source);
  if (expected.cloudAttempts !== undefined) assert.equal(result.cloudAttempts, expected.cloudAttempts);
  assert.equal(result.outcome.generation.terminal, 'cancelled');
  assert.equal(result.outcome.generation.reasonCode, 'cancelled');
  assert.equal(result.outcome.content.verdict, 'fail');
  assert.equal(result.outcome.change.verdict, 'unverified');
  assert.equal(result.outcome.retention.status, 'not_attempted');
  assert.equal(result.outcome.reason.code, 'cancelled');
}

test('D09 ① withTimeout：外部 signal 取消立即结束、标记 aborted 并清理，缺省旧超时行为不变', async () => {
  // 缺省（不传 signal）：旧的成功与超时行为保持不变
  const resolved = await withTimeout(Promise.resolve('ok'), 1000, () => 'fallback');
  assert.equal(resolved.value, 'ok');
  assert.equal(resolved.timedOut, false);
  assert.equal(resolved.aborted, undefined);

  const timedOut = await withTimeout(new Promise<string>(() => {}), 15, () => 'fallback');
  assert.equal(timedOut.value, 'fallback');
  assert.equal(timedOut.timedOut, true);
  assert.equal(timedOut.aborted, undefined);

  // 已取消：立即结束，不进入计时器
  const pre = new AbortController();
  pre.abort(new Error('already cancelled'));
  let preFallback = 0;
  const preStarted = Date.now();
  const preResult = await withTimeout(new Promise<string>(() => {}), 5000, () => {
    preFallback += 1;
    return 'pre-fallback';
  }, pre.signal);
  assert.equal(preResult.aborted, true);
  assert.equal(preResult.timedOut, false);
  assert.equal(preResult.value, 'pre-fallback');
  assert.equal(preFallback, 1);
  assert.ok(Date.now() - preStarted < 500, '已取消应立即结束，不等待 5s');

  // 等待中取消：立即结束并清理 timer / abort listener
  const mid = new AbortController();
  let midFallback = 0;
  const midStarted = Date.now();
  const waiting = withTimeout(new Promise<string>(() => {}), 5000, () => {
    midFallback += 1;
    return 'mid-fallback';
  }, mid.signal);
  setTimeout(() => mid.abort(new Error('cancel while waiting')), 15);
  const midResult = await waiting;
  assert.equal(midResult.aborted, true);
  assert.equal(midResult.timedOut, false);
  assert.equal(midResult.value, 'mid-fallback');
  assert.equal(midFallback, 1);
  assert.ok(Date.now() - midStarted < 1000, '等待中取消应立即结束，不伪装成 5s 超时');
  mid.abort(new Error('again'));
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
  assert.equal(midFallback, 1, '监听器已清理，不再重复触发兜底');
});

test('D09 ② pipeline：外部 signal 取消云端调用，不重试/不下一候选/不写 cache，口径固定且保留实际调用计数', async () => {
  const controller = new AbortController();
  let cloudCalls = 0;
  let cloudSignalAborted = false;
  let cacheSets = 0;
  let candidateAfterCancel = 0;
  const engine: EnhanceEngine = {
    local: () => localDraft('local'),
    cloud: async (_input, _local, signal) => {
      cloudCalls += 1;
      signal.addEventListener(
        'abort',
        () => {
          cloudSignalAborted = true;
        },
        { once: true },
      );
      controller.abort(new Error('user cancel'));
      // 即使底层引擎没有立刻抛错，pipeline 也不得继续重试/下一 attempt 或写 cache
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
      return localDraft('cloud');
    },
  };
  const config = testConfig({ cloud: { enabled: true, mode: 'rewrite', retry: 3 } });
  const cache = {
    gets: 0,
    sets: 0,
    get() {
      this.gets += 1;
      return undefined;
    },
    set() {
      cacheSets += 1;
    },
  };
  const result = await runPipeline(pipelineRequest(), {
    config,
    engine,
    cache,
    signal: controller.signal,
  });
  assertCancelledResult(result, { source: 'local', cloudAttempts: 1 });
  assert.equal(cloudCalls, 1, '取消后不得重试/进入下一 attempt');
  assert.equal(cloudSignalAborted, true, '外层取消必须 abort 当前 cloud 调用信号');
  assert.equal(cacheSets, 0, '取消后不得写 cache');
  assert.equal(candidateAfterCancel, 0);
});

test('D09 ③ pipeline：cloud 前已取消 0 模型 0 cache；本地后取消保留 local 来源且 0 模型 0 cache', async () => {
  // 预处理/本地前已取消
  {
    const controller = new AbortController();
    controller.abort(new Error('pre-cancel'));
    let localCalls = 0;
    let cloudCalls = 0;
    let cacheGets = 0;
    let cacheSets = 0;
    const engine: EnhanceEngine = {
      local: () => {
        localCalls += 1;
        return localDraft('local');
      },
      cloud: async () => {
        cloudCalls += 1;
        return localDraft('cloud');
      },
    };
    const result = await runPipeline(pipelineRequest(), {
      config: testConfig({ cloud: { enabled: true, mode: 'rewrite', retry: 2 } }),
      engine,
      cache: {
        get() {
          cacheGets += 1;
          return undefined;
        },
        set() {
          cacheSets += 1;
        },
      },
      signal: controller.signal,
    });
    assertCancelledResult(result, { source: 'none', cloudAttempts: 0 });
    assert.equal(localCalls, 0, '取消发生在本地处理前，不调用本地引擎');
    assert.equal(cloudCalls, 0, '取消发生在 cloud 前，0 模型调用');
    assert.equal(cacheGets, 0);
    assert.equal(cacheSets, 0);
  }
  // 本地处理返回后取消（cloud 前）
  {
    const controller = new AbortController();
    let localCalls = 0;
    let cloudCalls = 0;
    let cacheGets = 0;
    let cacheSets = 0;
    const engine: EnhanceEngine = {
      local: () => {
        localCalls += 1;
        controller.abort(new Error('cancel after local'));
        return localDraft('local');
      },
      cloud: async () => {
        cloudCalls += 1;
        return localDraft('cloud');
      },
    };
    const result = await runPipeline(pipelineRequest(), {
      config: testConfig({ cloud: { enabled: true, mode: 'rewrite', retry: 2 } }),
      engine,
      cache: {
        get() {
          cacheGets += 1;
          return undefined;
        },
        set() {
          cacheSets += 1;
        },
      },
      signal: controller.signal,
    });
    assertCancelledResult(result, { source: 'local', cloudAttempts: 0 });
    assert.equal(localCalls, 1);
    assert.equal(cloudCalls, 0, '本地后取消不得进入云端尝试');
    assert.equal(cacheGets, 0, '取消后不得查询/写入 cache');
    assert.equal(cacheSets, 0);
  }
});

test('D09 ④ pipeline：云端失败且已取消时不重试，实际 cloudAttempts/stub 计数如实保留', async () => {
  const controller = new AbortController();
  let cloudCalls = 0;
  const engine: EnhanceEngine = {
    local: () => localDraft('local'),
    cloud: async () => {
      cloudCalls += 1;
      controller.abort(new Error('cancel during failure'));
      throw new Error('HTTP 500');
    },
  };
  let cacheSets = 0;
  const result = await runPipeline(pipelineRequest(), {
    config: testConfig({ cloud: { enabled: true, mode: 'rewrite', retry: 3 } }),
    engine,
    cache: {
      get() {
        return undefined;
      },
      set() {
        cacheSets += 1;
      },
    },
    signal: controller.signal,
  });
  assertCancelledResult(result, { source: 'local', cloudAttempts: 1 });
  assert.equal(cloudCalls, 1, '取消后禁止重试，已发生调用数保留');
  assert.equal(cacheSets, 0);

  // 非外部取消：本次云端预算超时触发 attemptController.abort，不得误判为 cancelled
  {
    let timeoutCloudCalls = 0;
    const timeoutEngine: EnhanceEngine = {
      local: () => localDraft('local'),
      cloud: async (_input, _local, signal) => {
        timeoutCloudCalls += 1;
        return await new Promise((_resolvePromise, reject) => {
          signal.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('cloud budget timeout'), { name: 'AbortError' })),
            { once: true },
          );
        });
      },
    };
    const timeoutResult = await runPipeline(pipelineRequest({ requestId: 'req-d09-timeout' }), {
      config: testConfig({ cloud: { enabled: true, mode: 'rewrite', retry: 2 } }),
      engine: timeoutEngine,
      budgets: { cloudMs: 60, totalMs: 1000 },
    });
    assert.equal(timeoutResult.cancelled, undefined, '预算超时不是外部取消');
    assert.notEqual(timeoutResult.outcome?.generation.terminal, 'cancelled');
    assert.notEqual(timeoutResult.reasonCode, 'cancelled');
    assert.equal(timeoutCloudCalls, 1, '预算超时按 timeout 结束，不误入取消重试路径');
    assert.equal(timeoutResult.cloudAttempts, 1);
  }
});

test('D09 ⑤ route：重复 requestId 等待在途项时 waiter 取消立即结束且不写响应，原调用方继续完成且 stub 仅 1 次', async () => {
  let release!: (value: unknown) => void;
  const gate = new Promise<unknown>((resolvePromise) => {
    release = resolvePromise;
  });
  let enteredCount = 0;
  const env = mountRoute({
    llm: {
      complete: async () => {
        enteredCount += 1;
        return await gate;
      },
    },
  });
  try {
    const sessionId = 'sess-d09-waiter';
    const body = refineBody({
      sessionId,
      requestId: 'req-d09-waiter',
      draftVersionId: 'dv-1-d09waiter',
    });
    const first = sendDirect(env.server, 'POST', '/rewrite', body);
    await waitFor(() => enteredCount === 1);

    const second = sendDirect(env.server, 'POST', '/rewrite', body);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 40));
    assert.equal(env.llmCalls(), 1, '等待在途幂等项不得新增模型调用');
    assert.equal(second.res.out.body, '');

    second.res.emit('close');
    const settled = await Promise.race([
      second.promise.then(() => 'resolved'),
      new Promise((resolvePromise) => setTimeout(() => resolvePromise('hung'), 800)),
    ]);
    assert.equal(settled, 'resolved', 'waiter 取消后应立即结束，不挂起');
    assert.equal(second.res.out.body, '', '被取消 waiter 不得写响应');
    assert.equal(second.res.writableEnded, false);

    release({ text: GOOD_FINAL });
    await first.promise;
    const firstBody = JSON.parse(first.res.out.body);
    assert.equal(firstBody.ok, true, JSON.stringify(firstBody).slice(0, 400));
    assert.equal(env.llmCalls(), 1, '原调用方继续完成且整个流程 stub 仅 1 次');
    assert.equal(env.fetchCalls(), 0);
    assert.equal((await call(env.server, 'GET', `/results?sessionId=${sessionId}`)).body.total, 1, '只产生 1 次结果');
  } finally {
    env.cleanup();
  }
});

test('D09 ⑥ route：写盘前取消 0 新增 results/history/audit/idempotency/cache/lastRewrite，原完整稿不变，D06 操作状态 cancelled', async () => {
  let mode: 'seed' | 'hang' = 'seed';
  let releaseHang: ((value: unknown) => void) | undefined;
  let hangEntered = 0;
  let stubCalls = 0;
  const env = mountRoute({
    llm: {
      complete: async () => {
        stubCalls += 1;
        if (mode === 'seed') return { text: GOOD_FINAL };
        hangEntered += 1;
        return await new Promise((resolvePromise) => {
          releaseHang = resolvePromise;
        });
      },
    },
  });
  try {
    const sessionId = 'sess-d09-write';
    const seed = await call(
      env.server,
      'POST',
      '/rewrite',
      refineBody({ sessionId, requestId: 'req-d09-seed', draftVersionId: 'dv-1-d09seed' }),
    );
    assert.equal(seed.body.ok, true, JSON.stringify(seed.body).slice(0, 400));
    assert.equal(seed.body.persisted, true);
    assert.equal(stubCalls, 1);
    const preview = await call(env.server, 'POST', '/preview', { text: BASE_DRAFT, sessionId, view: 'full' });
    assert.equal(preview.body.ok, true, JSON.stringify(preview.body).slice(0, 400));
    const filesBefore = snapshotFiles(env.dir);
    const auditBefore = filesBefore['audit.jsonl'] ?? '';
    const historyBefore = (await call(env.server, 'GET', `/history?sessionId=${sessionId}`)).body;
    const resultsBefore = (await call(env.server, 'GET', `/results?sessionId=${sessionId}`)).body;
    const stateBefore = (await call(env.server, 'GET', `/state?sessionId=${sessionId}`)).body;
    assert.equal(historyBefore.items.length, 1);
    assert.equal(resultsBefore.total, 1);
    assert.ok(stateBefore.lastRewrite, 'seed 应留下完整稿 lastRewrite');

    mode = 'hang';
    const cancel = sendDirect(
      env.server,
      'POST',
      '/rewrite',
      refineBody({ sessionId, requestId: 'req-d09-cancel-write', draftVersionId: 'dv-2-d09cancel' }),
    );
    await waitFor(() => hangEntered === 1);
    cancel.res.emit('close');
    // 即使云端在取消之后仍返回完整结果，写盘前 finalize 的取消检查也必须拦住，不得落盘。
    releaseHang?.({ text: GOOD_FINAL });
    const settled = await Promise.race([
      cancel.promise.then(() => 'resolved'),
      new Promise((resolvePromise) => setTimeout(() => resolvePromise('hung'), 800)),
    ]);
    assert.equal(settled, 'resolved', '取消后路由应结束，不等待/写出结果');
    assert.equal(cancel.res.out.body, '', '取消不得写响应');
    assert.equal(cancel.res.writableEnded, false);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 30));

    const filesAfter = snapshotFiles(env.dir);
    assert.deepEqual(filesAfter, filesBefore, '取消后 results/idempotency/audit 等磁盘文件必须 0 新增/变更');
    assert.equal(filesAfter['audit.jsonl'] ?? '', auditBefore, 'audit 行数/内容不变');
    const historyAfter = (await call(env.server, 'GET', `/history?sessionId=${sessionId}`)).body;
    const resultsAfter = (await call(env.server, 'GET', `/results?sessionId=${sessionId}`)).body;
    const stateAfter = (await call(env.server, 'GET', `/state?sessionId=${sessionId}`)).body;
    assert.equal(historyAfter.items.length, historyBefore.items.length, 'history 0 新增');
    assert.equal(resultsAfter.total, resultsBefore.total, 'results 0 新增');
    assert.deepEqual(stateAfter.lastRewrite, stateBefore.lastRewrite, '原完整稿 lastRewrite 不变');
    assert.equal(stubCalls, 2, '取消请求仅进入 stub 1 次，未重试');
    assert.equal(env.fetchCalls(), 0);

    const status = await call(env.server, 'GET', opUrl('req-d09-cancel-write', sessionId));
    assert.equal(status.body.status, 'cancelled');
    assert.equal(status.body.modelCalls, 1, 'modelCalls 保留实际已发生计数');
    assert.equal(status.body.resultAvailable, false);
  } finally {
    env.cleanup();
  }
});

test('D09 ⑦ route：失败后取消不进入下一候选/重试且不挂起，已发生候选调用计数如实保留', async () => {
  let providerCalls = 0;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolvePromise) => {
    releaseFirst = resolvePromise;
  });
  const llm = {
    listProviders: () => ['deepseek-account', 'deepseek-official'],
    listModels: () => ['deepseek-chat'],
    stream: (options: { signal?: AbortSignal }) => {
      providerCalls += 1;
      if (providerCalls === 1) {
        return (async function* () {
          await firstGate;
          if (options.signal?.aborted) {
            throw Object.assign(new Error('aborted'), { name: 'AbortError' });
          }
          throw new Error('HTTP 500');
        })();
      }
      return (async function* () {
        yield { type: 'text-delta', text: GOOD_FINAL };
        yield { type: 'finish', reason: 'stop' };
      })();
    },
  };
  const env = mountRoute({ llm: llm as never });
  try {
    const sessionId = 'sess-d09-nextcandidate';
    const pending = sendDirect(
      env.server,
      'POST',
      '/rewrite',
      refineBody({ sessionId, requestId: 'req-d09-nextcandidate', draftVersionId: 'dv-1-d09next' }),
    );
    await waitFor(() => providerCalls === 1);
    // 在首个候选失败/进入下一候选前取消（模拟客户端断开）
    pending.res.emit('close');
    releaseFirst();
    const settled = await Promise.race([
      pending.promise.then(() => 'resolved'),
      new Promise((resolvePromise) => setTimeout(() => resolvePromise('hung'), 800)),
    ]);
    assert.equal(settled, 'resolved', '取消后应立即结束，不挂起');
    assert.equal(providerCalls, 1, '取消后不得调用下一候选/重试，已发生 stub 计数保留为 1');
    assert.equal(env.llmCalls(), 0);
    assert.equal(pending.res.out.body, '', '取消不得写响应');
    assert.equal(pending.res.writableEnded, false);
    assert.equal(env.fetchCalls(), 0);
    assert.equal((await call(env.server, 'GET', `/history?sessionId=${sessionId}`)).body.items.length, 0);
    assert.equal((await call(env.server, 'GET', `/results?sessionId=${sessionId}`)).body.total, 0);
    // 取消后操作状态 cancelled，不自动二次生成
    const status = await call(env.server, 'GET', opUrl('req-d09-nextcandidate', sessionId));
    assert.equal(status.body.status, 'cancelled');
    assert.equal(status.body.modelCalls, 1);
    assert.equal(status.body.resultAvailable, false);
  } finally {
    env.cleanup();
  }
});

test('D09 ⑧ host SubmitInput.signal：透传/中途取消 0 留痕，不传 signal 的旧 host hook 行为不变', async () => {
  const host = new MockHost({ hookStyle: 'registerPreSubmit' });
  const sessions = host.services.get('sessions') as any;
  let setRefCalls = 0;
  const originalSetRef = sessions.setRef;
  sessions.setRef = (...args: unknown[]) => {
    setRefCalls += 1;
    return originalSetRef(...args);
  };
  let llmCalls = 0;
  let mode: 'normal' | 'hang' = 'normal';
  let enteredMid = 0;
  let capturedSignal: AbortSignal | undefined;
  let signalAborted = false;
  const llm = {
    complete: async (input: Record<string, unknown>) => {
      llmCalls += 1;
      capturedSignal = input.signal as AbortSignal | undefined;
      if (mode === 'normal') return { text: `${SAMPLE_DEBUG}\n\n先给结论，再说明根因与修复方案。` };
      enteredMid += 1;
      return await new Promise((_resolvePromise, reject) => {
        const signal = input.signal as AbortSignal | undefined;
        signal?.addEventListener(
          'abort',
          () => {
            signalAborted = true;
            reject(Object.assign(new Error('cancelled'), { name: 'AbortError' }));
          },
          { once: true },
        );
      });
    },
  };
  const harness = createHarness({
    host,
    profile: defaultProfile() as never,
    llm: llm as never,
  });
  try {
    // 不传 signal 的旧 host hook / runtime.submit 行为不变
    const seeded = await host.submit(SAMPLE_DEBUG, { sessionId: 'session-d09-old', turnId: 'turn-d09-old' });
    assert.notEqual(seeded.text, SAMPLE_DEBUG);
    assert.ok(seeded.text.includes('先给结论'), seeded.text);
    assert.equal(llmCalls, 1);
    assert.equal(harness.runtime.lastResult?.status, 'success');

    const filesBefore = snapshotFiles(harness.stateDir);
    const lastResultBefore = JSON.stringify(harness.runtime.lastResult);
    const lastSnapshotBefore = JSON.stringify(harness.runtime.lastSnapshot());
    const setRefBefore = setRefCalls;
    const llmBefore = llmCalls;
    const auditFile = join(harness.stateDir, 'audit.jsonl');
    const auditBefore = existsSync(auditFile) ? (filesBefore['audit.jsonl'] ?? '') : '';

    // 已取消的 signal：直接 early-return，0 模型 0 留痕
    const pre = new AbortController();
    pre.abort(new Error('pre-cancelled'));
    const preOut = await harness.runtime.submit({
      text: '已取消原文',
      sessionId: 'session-d09-pre',
      turnId: 'turn-d09-pre',
      signal: pre.signal,
    });
    assert.equal(preOut.applied, false);
    assert.equal(preOut.text, '已取消原文');
    assert.equal(preOut.result.cancelled, true);
    assert.equal(preOut.result.outcome?.generation.terminal, 'cancelled');
    assert.equal(preOut.result.outcome?.content.verdict, 'fail');
    assert.equal(preOut.result.outcome?.change.verdict, 'unverified');
    assert.equal(preOut.result.outcome?.retention.status, 'not_attempted');
    assert.equal(preOut.result.cloudAttempts, 0);
    assert.equal(llmCalls, llmBefore, '预取消不得调用模型');

    // 中途取消：runPipeline 返回后 early-return，原 text 不变，audit/SessionStore/历史/lastResult/lastSnapshot/idempotency 不变
    mode = 'hang';
    const controller = new AbortController();
    const midPromise = harness.runtime.submit({
      text: SAMPLE_DEBUG,
      sessionId: 'session-d09-mid',
      turnId: 'turn-d09-mid',
      signal: controller.signal,
    });
    await waitFor(() => enteredMid === 1);
    controller.abort(new Error('mid-cancel'));
    const midOut = await midPromise;
    assert.equal(midOut.applied, false);
    assert.equal(midOut.text, SAMPLE_DEBUG);
    assert.equal(midOut.result.cancelled, true);
    assert.equal(midOut.result.reasonCode, 'cancelled');
    assert.equal(midOut.result.enhancedText, undefined);
    assert.equal(midOut.result.outcome?.generation.terminal, 'cancelled');
    assert.equal(midOut.result.outcome?.content.verdict, 'fail');
    assert.equal(midOut.result.outcome?.change.verdict, 'unverified');
    assert.equal(midOut.result.outcome?.retention.status, 'not_attempted');
    assert.equal(midOut.result.cloudAttempts, 1, '已发生 cloudAttempts 如实保留');
    assert.equal(capturedSignal?.aborted, true, '取消信号应透传到 engine.cloud / llm');
    assert.equal(signalAborted, true);
    assert.equal(llmCalls, llmBefore + 1, '预取消 0 调用，中途取消恰好 1 次且不重试');

    assert.deepEqual(snapshotFiles(harness.stateDir), filesBefore, '取消后 audit/SessionStore 等磁盘文件 0 新增/变更');
    assert.equal(existsSync(auditFile) ? readFileSync(auditFile, 'utf8') : '', auditBefore, 'audit.jsonl 行数不变');
    assert.equal(JSON.stringify(harness.runtime.lastResult), lastResultBefore, 'lastResult 不变');
    assert.equal(JSON.stringify(harness.runtime.lastSnapshot()), lastSnapshotBefore, 'lastSnapshot 不变');
    assert.equal(setRefCalls, setRefBefore, 'SessionStore/sessions setRef 0 新增');
    assert.equal(harness.runtime.lastSnapshot()?.originalText, JSON.parse(lastSnapshotBefore)?.originalText);
  } finally {
    harness.cleanup();
  }
});

test('D09 ⑨ route：trace / 关闭持久化下取消仍 0 落盘，D06 操作 cancelled、modelCalls 保留且不自动二次生成', async () => {
  const runCancelEnv = async (opts: { trace: boolean; persistence: boolean }) => {
    let entered = 0;
    let stubCalls = 0;
    const env = mountRoute({
      profile: defaultProfile({ persistence: { enabled: opts.persistence } }),
      llm: {
        complete: async (input: Record<string, unknown>) => {
          stubCalls += 1;
          entered += 1;
          return await new Promise((_resolvePromise, reject) => {
            const signal = input.signal as AbortSignal | undefined;
            signal?.addEventListener(
              'abort',
              () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
              { once: true },
            );
          });
        },
      },
    });
    try {
      const sessionId = opts.trace ? 'sess-d09-trace' : 'sess-d09-off';
      if (opts.trace) {
        const traced = await call(env.server, 'POST', '/session/trace', { sessionId, trace: true });
        assert.equal(traced.body.ok, true);
      }
      const filesBefore = listFiles(env.dir);
      const pending = sendDirect(
        env.server,
        'POST',
        '/rewrite',
        refineBody({ sessionId, requestId: `req-d09-${opts.trace ? 'trace' : 'off'}`, draftVersionId: opts.trace ? 'dv-1-d09trace' : 'dv-1-d09off' }),
      );
      await waitFor(() => entered === 1);
      pending.res.emit('close');
      const settled = await Promise.race([
        pending.promise.then(() => 'resolved'),
        new Promise((resolvePromise) => setTimeout(() => resolvePromise('hung'), 800)),
      ]);
      assert.equal(settled, 'resolved');
      assert.equal(pending.res.out.body, '');
      assert.equal(stubCalls, 1, '取消后不得自动二次生成/重试');
      assert.equal(env.fetchCalls(), 0);
      assert.deepEqual(listFiles(env.dir), filesBefore, 'trace/关闭持久化取消后 0 新增落盘');
      for (const forbidden of ['idempotency.json', 'results.jsonl', 'history.jsonl', 'audit.jsonl']) {
        assert.equal(existsSync(join(env.dir, forbidden)), false, `不得生成 ${forbidden}`);
      }
      assert.equal((await call(env.server, 'GET', `/results?sessionId=${sessionId}`)).body.total, 0);
      assert.equal((await call(env.server, 'GET', `/history?sessionId=${sessionId}`)).body.items.length, 0);
      const status = await call(env.server, 'GET', opUrl(`req-d09-${opts.trace ? 'trace' : 'off'}`, sessionId));
      assert.equal(status.body.status, 'cancelled');
      assert.equal(status.body.modelCalls, 1);
      assert.equal(status.body.resultAvailable, false);
      // 取消后不自动二次生成：再次等待也不产生新调用
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 30));
      assert.equal(stubCalls, 1);
    } finally {
      env.cleanup();
    }
  };

  await runCancelEnv({ trace: true, persistence: true });
  await runCancelEnv({ trace: false, persistence: false });
});

test('D09 ⑩ 客户端：仅流式收到 delta 后取消/断流保留半成品于独立内存区，UI 明确区分且不落盘；D05 版本围栏保留', () => {
  const { source, client } = loadClient();
  const t = client.__test;
  assert.ok(t && typeof t.buildIncompleteDraft === 'function', 'client.__test.buildIncompleteDraft 应暴露');

  const userCancel = t.buildIncompleteDraft({
    at: 1000,
    durationMs: 120,
    text: '半成品正文片段',
    requestId: 'req-d09-client',
    draftVersionId: 'dv-7-d09client',
    reason: 'user_cancel',
  });
  assert.equal(userCancel.incomplete, true);
  assert.equal(userCancel.partial, true);
  assert.equal(userCancel.text, '半成品正文片段');
  assert.equal(userCancel.requestId, 'req-d09-client');
  assert.equal(userCancel.draftVersionId, 'dv-7-d09client');
  assert.equal(userCancel.reason, 'user_cancel');
  assert.equal(userCancel.outcome.generation.terminal, 'cancelled');
  assert.equal(userCancel.outcome.generation.reasonCode, 'cancelled');
  assert.equal(userCancel.outcome.content.verdict, 'fail');
  assert.equal(userCancel.outcome.change.verdict, 'unverified');
  assert.equal(userCancel.outcome.retention.status, 'not_attempted');
  assert.equal(userCancel.outcome.source.kind, 'none');
  assert.equal(t.isValidClientOutcome(userCancel.outcome), true);

  const interrupted = t.buildIncompleteDraft({
    at: 2000,
    durationMs: 80,
    text: '断流半成品',
    requestId: 'req-d09-lost',
    draftVersionId: 'dv-8-d09lost',
    reason: 'connection_lost',
  });
  assert.equal(interrupted.incomplete, true);
  assert.equal(interrupted.partial, true);
  assert.equal(interrupted.reason, 'connection_lost');
  assert.equal(interrupted.outcome.generation.terminal, 'failed', '连接中断按实际失败但仍为 partial/incomplete');
  assert.equal(interrupted.outcome.generation.reasonCode, 'stream_interrupted');
  assert.notEqual(interrupted.outcome.content.verdict, 'pass');
  assert.notEqual(interrupted.outcome.content.verdict, 'manual_review');
  assert.equal(interrupted.outcome.change.verdict, 'unverified');
  assert.equal(interrupted.outcome.retention.status, 'not_attempted');
  assert.equal(t.isValidClientOutcome(interrupted.outcome), true);

  // 半成品构建与展示不落盘
  const buildStart = source.indexOf('function buildIncompleteDraft');
  const buildEnd = source.indexOf('const CONTENT_ISSUE_CODES');
  assert.ok(buildStart >= 0 && buildEnd > buildStart);
  const buildSlice = source.slice(buildStart, buildEnd);
  assert.match(buildSlice, /incomplete: true/);
  assert.match(buildSlice, /partial: true/);
  assert.doesNotMatch(buildSlice, /localStorage|writeRewriteVersions|setVersions|results\.jsonl|history\.jsonl|audit/);

  // 流式首段后取消/断流分支与非流式取消分支
  const reqStart = source.indexOf('async function requestRewrite');
  const reqEnd = source.indexOf('async function resolveConstraintConflict');
  assert.ok(reqStart >= 0 && reqEnd > reqStart);
  const reqSlice = source.slice(reqStart, reqEnd);
  assert.match(reqSlice, /if \(useStreaming && partial\.length > 0\)[\s\S]{0,500}buildIncompleteDraft\([\s\S]{0,220}reason: 'user_cancel'/);
  assert.match(reqSlice, /partialInterrupted[\s\S]{0,700}buildIncompleteDraft\([\s\S]{0,220}reason: 'connection_lost'/);
  assert.match(reqSlice, /cause\.partialReceived === true/);
  assert.match(reqSlice, /else \{[\s\S]{0,180}\/\/ 非流式取消或首段前取消[\s\S]{0,180}setRewriteCancel\(\{ at: Date\.now\(\), durationMs \}\);/);
  assert.match(reqSlice, /setStreamCancel\(null\)/, '新成功响应/失败清理应丢弃旧半成品');
  const plainStart = source.indexOf('async function runPlainRewrite');
  const plainEnd = source.indexOf('async function requestRewrite');
  assert.ok(plainStart >= 0 && plainEnd > plainStart);
  assert.doesNotMatch(source.slice(plainStart, plainEnd), /streamTextRef|buildIncompleteDraft/, '非流式 /rewrite 取消不得伪造半成品草稿');
  const commitStart = source.indexOf('function commitClose');
  assert.ok(commitStart >= 0);
  assert.match(source.slice(commitStart, commitStart + 500), /setStreamCancel\(null\)/, '关闭面板丢弃半成品');

  // UI 明确提示未完成草稿与完整稿/历史区分，并保留旧文案/字段
  assert.match(source, /未完成草稿（不可作为合格新稿）/);
  assert.match(source, /t\('incompleteDraft'\)/);
  assert.match(source, /data-pe-incomplete/);
  assert.match(source, /data-pe-action': 'discard-incomplete'/);
  assert.match(source, /incompleteDraftConnection/);
  assert.match(source, /t\('cancelledPartial'\)/);
  assert.match(source, /t\('cancelPartialKept'\)/);
  assert.match(source, /cancelNotice\(true\)/);

  // D05 版本围栏：cancelRewrite 顺序/公告/活跃引用清理/旧三元组拒收
  const cancelStart = source.indexOf('function cancelRewrite()');
  const cancelEnd = source.indexOf('function cancelNotice(', cancelStart);
  assert.ok(cancelStart >= 0 && cancelEnd > cancelStart);
  const cancelSlice = source.slice(cancelStart, cancelEnd);
  const abortAt = cancelSlice.indexOf('controller.abort()');
  const bumpAt = cancelSlice.indexOf('nextDraftVersionId()');
  const announceAt = cancelSlice.indexOf('announceDraftVersion(');
  assert.ok(abortAt >= 0 && bumpAt > abortAt && announceAt > bumpAt, 'cancelRewrite 保留 abort→draftVersionId 提升→announce 顺序');
  assert.match(cancelSlice, /activeRewriteRequestRef\.current = null/);
  assert.doesNotMatch(cancelSlice, /setVersions\(|localStorage/, '取消不写 versions/localStorage');
  const dv1 = t.nextDraftVersionId();
  const dv2 = t.nextDraftVersionId();
  assert.ok(t.draftVersionSeqOf(dv2) > t.draftVersionSeqOf(dv1), '取消后 draftVersionId 递增');
  const active = {
    sessionId: 'sess-d09-client',
    requestId: 'req-d09-client',
    draftVersionId: 'dv-9-current',
    baseDraftHash: t.clientContentHash('base'),
  };
  const oldPayload = {
    sessionId: 'sess-d09-client',
    requestId: 'req-d09-client',
    draftVersionId: 'dv-8-old',
    baseDraftHash: t.clientContentHash('base'),
  };
  assert.equal(t.rewriteResponseMatches(active, oldPayload), false, '旧三元组响应必须被拒收');
  assert.equal(t.rewriteResponseMatches(active, { ...active }), true);
  assert.equal(t.resolveOperationFollowup('cancelled', true, false), 'failed_no_retry', 'D06 取消后不自动二次生成');
});