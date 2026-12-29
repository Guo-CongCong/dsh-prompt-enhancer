import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { resolveConfig } from '../src/config.js';
import { computeAccessPolicy, type EffectiveAccessPolicy } from '../src/core/access-policy.js';
import { SessionTraceRegistry } from '../src/core/retention.js';
import { contentHash } from '../src/core/rewrite.js';
import { mountPreviewRoute, PREVIEW_ROUTE_PREFIX } from '../src/host/preview-route.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLIENT_PATH = join(ROOT, 'client', 'index.js');
const PROJECT_A = 'aaaaaaaaaaaaaaaa';
const STATS = { steps: 0, injected: 0, skipped: 0, repeats: 0, injectSkips: {}, lastReason: '', updatedAt: '' };

const BASE_DRAFT = '目标\n保留 50 条记录，编号 A-100。\n\n功能\n支持导出。';
const SOURCE_TEXT = '原始需求：做一个订单管理工具，保留 50 条记录，编号 A-100。';
const GOOD_FINAL = '目标\n保留 50 条记录，编号 A-100。\n上线审批：需要负责人签字。\n\n功能\n支持导出。';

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

/** 专用：res 不支持 write（非流式宿主），用于验证 capabilities.streaming=false。 */
async function callCapabilitiesWithoutWrite(server: ReturnType<typeof makeWebServer>) {
  const url = `${PREVIEW_ROUTE_PREFIX}/rewrite/capabilities`;
  const handler = findHandler(server, url);
  assert.ok(handler, `route not mounted: GET ${url}`);
  const out = { status: 0, body: '' };
  const res: any = {
    writableEnded: false,
    writeHead(status: number) {
      out.status = status;
    },
    flushHeaders() {},
    end(body?: string) {
      if (typeof body === 'string') out.body += body;
      this.writableEnded = true;
    },
    on() {},
    off() {},
  };
  await handler(makeReq('GET', url), res);
  return { status: out.status, raw: out.body, body: JSON.parse(out.body) };
}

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

function mountRoute(options: {
  stateDir?: string;
  profile?: Record<string, unknown>;
  llm?: { complete: (input: Record<string, unknown>) => Promise<unknown> };
} = {}) {
  const dir = options.stateDir ?? mkdtempSync(join(tmpdir(), 'pe-d06-route-'));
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
    throw new Error('D06 禁止真实外连');
  }) as unknown as typeof fetch;
  const llm = options.llm
    ? {
        complete: async (input: Record<string, unknown>) => {
          llmCalls += 1;
          return options.llm!.complete(input);
        },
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
      providerFingerprint: 'd06:test',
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

function refineBody(overrides: Record<string, unknown> = {}) {
  return {
    stage: 'refine',
    sourceText: SOURCE_TEXT,
    constraintText: BASE_DRAFT,
    text: '补充“上线审批”',
    tier: 'standard',
    sessionId: 'sess-d06-refine',
    requestId: 'req-d06-refine',
    draftVersionId: 'dv-1-d06',
    baseDraftHash: contentHash(BASE_DRAFT),
    projectId: PROJECT_A,
    ...overrides,
  };
}

function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => !name.startsWith('.')).sort();
}

function opUrl(operationId: string, sessionId: string): string {
  return `/rewrite/operation?operationId=${encodeURIComponent(operationId)}&sessionId=${encodeURIComponent(sessionId)}`;
}

test('D06 ① capabilities 能力接口返回 streaming/endpoints/operationStatus，0 模型 0 外连 0 写入 无正文', async () => {
  const env = mountRoute({ llm: { complete: async () => ({ text: GOOD_FINAL }) } });
  try {
    const filesBefore = listFiles(env.dir);
    const res = await call(env.server, 'GET', '/rewrite/capabilities');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, {
      ok: true,
      streaming: true,
      endpoints: { rewrite: true, stream: true },
      operationStatus: true,
    });
    assert.equal('text' in res.body, false);
    assert.equal(env.llmCalls(), 0);
    assert.equal(env.fetchCalls(), 0);
    assert.deepEqual(listFiles(env.dir), filesBefore);
    const wrongMethod = await call(env.server, 'POST', '/rewrite/capabilities', {});
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.body.ok, false);
    assert.equal(env.llmCalls(), 0);
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('D06 ② capabilities 在非流式宿主返回 streaming=false / endpoints.stream=false', async () => {
  const env = mountRoute();
  try {
    const filesBefore = listFiles(env.dir);
    const res = await callCapabilitiesWithoutWrite(env.server);
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.streaming, false);
    assert.deepEqual(res.body.endpoints, { rewrite: true, stream: false });
    assert.equal(res.body.operationStatus, true);
    assert.equal('text' in res.body, false);
    assert.equal(env.llmCalls(), 0);
    assert.equal(env.fetchCalls(), 0);
    assert.deepEqual(listFiles(env.dir), filesBefore);
  } finally {
    env.cleanup();
  }
});

test('D06 ③ operation 状态接口：非法参数 400、未找到 not_found，0 模型 0 外连 0 写入 无正文', async () => {
  const env = mountRoute();
  try {
    const filesBefore = listFiles(env.dir);
    const missingOp = await call(env.server, 'GET', `/rewrite/operation?sessionId=sess-d06-x`);
    assert.equal(missingOp.status, 400);
    assert.equal(missingOp.body.ok, false);
    assert.equal(missingOp.body.field, 'operationId');
    const unsafeOp = await call(env.server, 'GET', `/rewrite/operation?operationId=${encodeURIComponent('bad id!')}&sessionId=sess-d06-x`);
    assert.equal(unsafeOp.status, 400);
    assert.equal(unsafeOp.body.field, 'operationId');
    const missingSession = await call(env.server, 'GET', `/rewrite/operation?operationId=req-d06-x`);
    assert.equal(missingSession.status, 400);
    assert.equal(missingSession.body.field, 'sessionId');
    const wrongMethod = await call(env.server, 'POST', '/rewrite/operation?operationId=req-d06-x&sessionId=sess-d06-x', {});
    assert.equal(wrongMethod.status, 405);

    const notFound = await call(env.server, 'GET', opUrl('req-d06-none', 'sess-d06-none'));
    assert.equal(notFound.status, 200);
    assert.equal(notFound.body.ok, true);
    assert.equal(notFound.body.found, false);
    assert.equal(notFound.body.status, 'not_found');
    assert.equal(notFound.body.modelCalls, 0);
    assert.equal(notFound.body.resultAvailable, false);
    assert.equal('text' in notFound.body, false);
    assert.equal(env.llmCalls(), 0);
    assert.equal(env.fetchCalls(), 0);
    assert.deepEqual(listFiles(env.dir), filesBefore);
  } finally {
    env.cleanup();
  }
});

test('D06 ④ 操作状态 queued/running→done：仅元数据无正文，完成后同 operationId 幂等复用不二次模型调用', async () => {
  let release!: (value: unknown) => void;
  const gate = new Promise<unknown>((resolvePromise) => {
    release = resolvePromise;
  });
  let entered = 0;
  const env = mountRoute({
    llm: {
      complete: async () => {
        entered += 1;
        return await gate;
      },
    },
  });
  try {
    const sessionId = 'sess-d06-life';
    const body = refineBody({
      sessionId,
      requestId: 'req-d06-life',
      draftVersionId: 'dv-1-d06life',
    });
    const pending = call(env.server, 'POST', '/rewrite', body);
    await waitFor(() => entered === 1);
    const filesBefore = listFiles(env.dir);
    const running = await call(env.server, 'GET', opUrl('req-d06-life', sessionId));
    assert.equal(running.body.ok, true);
    assert.equal(running.body.found, true);
    assert.ok(running.body.status === 'queued' || running.body.status === 'running', JSON.stringify(running.body));
    assert.equal(running.body.modelCalls, 1);
    assert.equal(running.body.resultAvailable, false);
    assert.equal(typeof running.body.startedAt, 'string');
    assert.equal(typeof running.body.updatedAt, 'string');
    assert.equal('text' in running.body, false);
    assert.equal(running.raw.includes('上线审批'), false, '状态接口不得包含正文');
    assert.deepEqual(listFiles(env.dir), filesBefore, '状态查询不得写入文件');

    release({ text: GOOD_FINAL });
    const response = await pending;
    assert.equal(response.body.ok, true, JSON.stringify(response.body).slice(0, 400));
    assert.equal(response.body.persisted, true);
    const done = await call(env.server, 'GET', opUrl('req-d06-life', sessionId));
    assert.equal(done.body.status, 'done');
    assert.equal(done.body.modelCalls, 1);
    assert.equal(done.body.resultAvailable, true);
    assert.equal(typeof done.body.resultId, 'string');
    assert.equal(done.raw.includes('上线审批'), false);
    assert.equal((await call(env.server, 'GET', `/results?sessionId=${sessionId}`)).body.total, 1);

    const repeat = await call(env.server, 'POST', '/rewrite', body);
    assert.equal(repeat.body.ok, true, JSON.stringify(repeat.body).slice(0, 400));
    assert.equal(env.llmCalls(), 1, '同 operationId 完成后幂等复用，不二次模型调用');
    assert.equal((await call(env.server, 'GET', `/results?sessionId=${sessionId}`)).body.total, 1, '不二次 append');
    const doneAfterRepeat = await call(env.server, 'GET', opUrl('req-d06-life', sessionId));
    assert.equal(doneAfterRepeat.body.status, 'done');
    assert.equal(doneAfterRepeat.body.modelCalls, 1);
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('D06 ⑤ 关闭持久化下同 operationId 在途附挂：stub 计数=1、resultAvailable=false、无 idempotency/结果落盘', async () => {
  let release!: (value: unknown) => void;
  const gate = new Promise<unknown>((resolvePromise) => {
    release = resolvePromise;
  });
  let entered = 0;
  const env = mountRoute({
    profile: defaultProfile({ persistence: { enabled: false } }),
    llm: {
      complete: async () => {
        entered += 1;
        return await gate;
      },
    },
  });
  try {
    const sessionId = 'sess-d06-attach';
    const body = refineBody({
      sessionId,
      requestId: 'req-d06-attach',
      draftVersionId: 'dv-1-d06attach',
    });
    const first = call(env.server, 'POST', '/rewrite', body);
    await waitFor(() => entered === 1);
    const second = call(env.server, 'POST', '/rewrite', body);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 30));
    release({ text: GOOD_FINAL });
    const [firstRes, secondRes] = await Promise.all([first, second]);
    assert.equal(firstRes.body.ok, true, JSON.stringify(firstRes.body).slice(0, 400));
    assert.equal(secondRes.body.ok, true, JSON.stringify(secondRes.body).slice(0, 400));
    assert.equal(secondRes.body.attached, true, '在途同 operationId 应附挂同一在途操作');
    assert.equal(firstRes.body.persisted, false);
    assert.equal(env.llmCalls(), 1, '在途附挂不得触发第二次 stub 调用');
    assert.equal(env.fetchCalls(), 0);
    const status = await call(env.server, 'GET', opUrl('req-d06-attach', sessionId));
    assert.equal(status.body.status, 'done');
    assert.equal(status.body.modelCalls, 1);
    assert.equal(status.body.resultAvailable, false);
    for (const forbidden of ['idempotency.json', 'results.jsonl', 'history.jsonl', 'audit.jsonl']) {
      assert.equal(existsSync(join(env.dir, forbidden)), false, `关闭持久化不得生成 ${forbidden}`);
    }
    assert.equal((await call(env.server, 'GET', `/results?sessionId=${sessionId}`)).body.total, 0);
  } finally {
    env.cleanup();
  }
});

test('D06 ⑥ trace/关闭持久化：顺序重复提交不消费完成去重、各调用 stub，仅内存元数据无落盘', async () => {
  // persistence.enabled=false
  {
    const env = mountRoute({
      profile: defaultProfile({ persistence: { enabled: false } }),
      llm: { complete: async () => ({ text: GOOD_FINAL }) },
    });
    try {
      const sessionId = 'sess-d06-off';
      const body = refineBody({
        sessionId,
        requestId: 'req-d06-seq-off',
        draftVersionId: 'dv-1-d06off',
      });
      const first = await call(env.server, 'POST', '/rewrite', body);
      const second = await call(env.server, 'POST', '/rewrite', body);
      assert.equal(first.body.ok, true, JSON.stringify(first.body).slice(0, 400));
      assert.equal(second.body.ok, true, JSON.stringify(second.body).slice(0, 400));
      assert.equal(env.llmCalls(), 2, '关闭持久化下顺序重复提交仍各调用一次 stub');
      const status = await call(env.server, 'GET', opUrl('req-d06-seq-off', sessionId));
      assert.equal(status.body.status, 'done');
      assert.equal(status.body.modelCalls, 1);
      assert.equal(status.body.resultAvailable, false);
      for (const forbidden of ['idempotency.json', 'results.jsonl', 'history.jsonl', 'audit.jsonl']) {
        assert.equal(existsSync(join(env.dir, forbidden)), false, `关闭持久化不得生成 ${forbidden}`);
      }
      assert.equal((await call(env.server, 'GET', `/results?sessionId=${sessionId}`)).body.total, 0);
      assert.equal(env.fetchCalls(), 0);
    } finally {
      env.cleanup();
    }
  }
  // trace 开启
  {
    const env = mountRoute({ llm: { complete: async () => ({ text: GOOD_FINAL }) } });
    try {
      const sessionId = 'sess-d06-trace';
      const traced = await call(env.server, 'POST', '/session/trace', { sessionId, trace: true });
      assert.equal(traced.body.ok, true);
      const filesBefore = listFiles(env.dir);
      const body = refineBody({
        sessionId,
        requestId: 'req-d06-seq-trace',
        draftVersionId: 'dv-1-d06trace',
      });
      const first = await call(env.server, 'POST', '/rewrite', body);
      const second = await call(env.server, 'POST', '/rewrite', body);
      assert.equal(first.body.ok, true, JSON.stringify(first.body).slice(0, 400));
      assert.equal(second.body.ok, true, JSON.stringify(second.body).slice(0, 400));
      assert.equal(first.body.persisted, false);
      assert.equal(first.body.persistError, 'trace');
      assert.equal(env.llmCalls(), 2, 'trace 下顺序重复提交不消费完成去重');
      const status = await call(env.server, 'GET', opUrl('req-d06-seq-trace', sessionId));
      assert.equal(status.body.status, 'done');
      assert.equal(status.body.modelCalls, 1);
      assert.equal(status.body.resultAvailable, false);
      assert.deepEqual(listFiles(env.dir), filesBefore, 'trace 下操作状态仅内存，不落盘');
      for (const forbidden of ['idempotency.json', 'results.jsonl', 'history.jsonl', 'audit.jsonl']) {
        assert.equal(existsSync(join(env.dir, forbidden)), false, `trace 不得生成 ${forbidden}`);
      }
      assert.equal((await call(env.server, 'GET', `/results?sessionId=${sessionId}`)).body.total, 0);
      assert.equal(env.fetchCalls(), 0);
    } finally {
      env.cleanup();
    }
  }
});

test('D06 ⑦ closeSession 与 cleanup 清理进程内 operationRegistry', async () => {
  const env = mountRoute({ llm: { complete: async () => ({ text: GOOD_FINAL }) } });
  try {
    const sessionA = 'sess-d06-close';
    const bodyA = refineBody({ sessionId: sessionA, requestId: 'req-d06-close', draftVersionId: 'dv-1-close' });
    assert.equal((await call(env.server, 'POST', '/rewrite', bodyA)).body.ok, true);
    assert.equal((await call(env.server, 'GET', opUrl('req-d06-close', sessionA))).body.found, true);
    const closed = await call(env.server, 'POST', '/session/close', { sessionId: sessionA });
    assert.equal(closed.body.ok, true);
    const afterClose = await call(env.server, 'GET', opUrl('req-d06-close', sessionA));
    assert.equal(afterClose.body.status, 'not_found');

    const sessionB = 'sess-d06-cleanup';
    const bodyB = refineBody({ sessionId: sessionB, requestId: 'req-d06-cleanup', draftVersionId: 'dv-1-cleanup' });
    assert.equal((await call(env.server, 'POST', '/rewrite', bodyB)).body.ok, true);
    assert.equal((await call(env.server, 'GET', opUrl('req-d06-cleanup', sessionB))).body.found, true);
    const cleanup = await call(env.server, 'POST', '/cleanup', { scope: 'all_text', confirm: true });
    assert.equal(cleanup.body.ok, true, JSON.stringify(cleanup.body).slice(0, 400));
    const afterCleanup = await call(env.server, 'GET', opUrl('req-d06-cleanup', sessionB));
    assert.equal(afterCleanup.body.status, 'not_found');
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('D06 ⑧ 客户端能力预查纯函数与 source：先查 capabilities 再生成，streaming=false 直接普通 /rewrite，无旧流式探测回退', () => {
  const { source, client } = loadClient();
  const t = client.__test;
  assert.equal(t.canUseRewriteCapabilities({ ok: true, streaming: true, endpoints: { rewrite: true, stream: true } }), true);
  assert.equal(t.canUseRewriteCapabilities({ ok: true, streaming: false, endpoints: { rewrite: true, stream: false } }), false);
  assert.equal(t.canUseRewriteCapabilities({ ok: true, streaming: true, endpoints: { rewrite: true, stream: false } }), false);
  assert.equal(t.canUseRewriteCapabilities({ ok: false, streaming: true, endpoints: { stream: true } }), false);
  assert.equal(t.canUseRewriteCapabilities(null), false);
  assert.equal(t.canUseRewriteCapabilities({ ok: true, streaming: true }), false);

  const capStart = source.indexOf('async function fetchRewriteCapabilities');
  const capEnd = source.indexOf('async function fetchRewriteOperationStatus', capStart);
  const requestStart = source.indexOf('async function requestRewrite');
  const requestEnd = source.indexOf('async function resolveConstraintConflict', requestStart);
  const resolveStart = source.indexOf('async function resolveUncertainOperation');
  assert.ok(capStart > 0 && capEnd > capStart && requestStart > capEnd && requestEnd > requestStart);
  assert.ok(resolveStart > 0 && resolveStart < requestStart);
  const capSlice = source.slice(capStart, capEnd);
  assert.match(capSlice, /\/rewrite\/capabilities/);
  assert.match(capSlice, /if \(!response \|\| !response\.ok\) return null/);
  assert.doesNotMatch(capSlice, /\/rewrite\/stream|\/rewrite`/);

  const requestSlice = source.slice(requestStart, requestEnd);
  const capCall = requestSlice.indexOf('const capabilities = await fetchRewriteCapabilities();');
  const useStreaming = requestSlice.indexOf('const useStreaming = canUseRewriteCapabilities(capabilities);');
  const streamCall = requestSlice.indexOf('runStreamRewrite(controller, requestBody, operationState)');
  const plainCall = requestSlice.indexOf('runPlainRewrite(controller, requestBody, operationState)');
  assert.ok(capCall > 0 && useStreaming > capCall && streamCall > useStreaming && plainCall > streamCall);
  assert.match(requestSlice, /if \(useStreaming\) \{\s*payload = await runStreamRewrite\(controller, requestBody, operationState\);\s*\} else \{\s*payload = await runPlainRewrite\(controller, requestBody, operationState\);/);
  assert.doesNotMatch(requestSlice, /probeFailed|streamProbe|abortProbe/);
  const afterCap = requestSlice.slice(capCall);
  assert.equal(afterCap.includes('controller.abort()'), false, '能力预查后的生成路径不 abort 重试');
  assert.match(requestSlice, /cause\.name === 'StreamProbeTimeout' \|\|[\s\S]{0,120}cause\.name === 'StreamUnavailable' \|\|[\s\S]{0,120}cause\.name === 'StreamConnectionError' \|\|[\s\S]{0,120}cause\.name === 'PlainConnectionError'/);
  assert.match(requestSlice, /resolveUncertainOperation\(/);
  assert.doesNotMatch(
    requestSlice.slice(requestSlice.indexOf('const uncertain ='), requestSlice.indexOf('if (!acceptPayload(payload))')),
    /runPlainRewrite\(/,
    '超时/断线分支不得直接回退普通生成',
  );
});

test('D06 ⑨ 客户端 500ms 无 open 不 abort 不自动回退；状态分支/operationId/generationSent 防二次生成', () => {
  const { source, client } = loadClient();
  const t = client.__test;
  const streamStart = source.indexOf('async function runStreamRewrite');
  const plainStart = source.indexOf('async function runPlainRewrite');
  const capStart = source.indexOf('async function fetchRewriteCapabilities');
  assert.ok(streamStart > 0 && plainStart > streamStart && capStart > plainStart);
  const streamSlice = source.slice(streamStart, plainStart);
  const plainSlice = source.slice(plainStart, capStart);

  const markAtStream = streamSlice.indexOf('markOperationGenerationSent(operationState)');
  const fetchAtStream = streamSlice.indexOf('fetch(`${API}/rewrite/stream`');
  assert.ok(markAtStream > 0 && fetchAtStream > markAtStream, '流式 fetch 前必须保守置 generationSent');
  const markAtPlain = plainSlice.indexOf('markOperationGenerationSent(operationState)');
  const fetchAtPlain = plainSlice.indexOf('fetch(`${API}/rewrite`');
  assert.ok(markAtPlain > 0 && fetchAtPlain > markAtPlain, '普通 fetch 前必须保守置 generationSent');

  const next500 = streamSlice.indexOf('first = await reader.next(500)');
  const timeoutThrow = streamSlice.indexOf("throw Object.assign(new Error('stream_probe_timeout')");
  assert.ok(next500 > 0 && timeoutThrow > next500);
  const timeoutSegment = streamSlice.slice(next500, timeoutThrow);
  assert.equal(/reader\.cancel\(\)|controller\.abort\(\)/.test(timeoutSegment), false, '500ms 无 open 不得 cancel/abort');
  assert.match(streamSlice, /name: 'StreamProbeTimeout'/);
  assert.match(streamSlice, /name: 'StreamUnavailable'/);
  assert.match(streamSlice, /name: 'StreamConnectionError'/);
  assert.match(plainSlice, /name: 'PlainConnectionError'/);
  assert.match(source, /async function fetchRewriteOperationStatus[\s\S]{0,700}\/rewrite\/operation\?operationId=/);

  assert.equal(t.resolveOperationFollowup('queued', true, false), 'poll');
  assert.equal(t.resolveOperationFollowup('running', true, false), 'poll');
  assert.equal(t.resolveOperationFollowup('done', true, false), 'reuse_done');
  assert.equal(t.resolveOperationFollowup('failed', true, false), 'failed_no_retry');
  assert.equal(t.resolveOperationFollowup('cancelled', true, false), 'failed_no_retry');
  assert.equal(t.resolveOperationFollowup('not_found', true, false), 'unknown_no_retry', '已发出且注册表被清须禁止自动补发');
  assert.equal(t.resolveOperationFollowup('not_found', false, false), 'retry_plain_once', '未发出时允许一次普通请求');
  assert.equal(t.resolveOperationFollowup('not_found', true, true), 'retry_plain_once', '明确未送达时允许一次普通请求');
  assert.equal(t.resolveOperationFollowup('unknown', true, false), 'unknown_no_retry');
  assert.equal(t.resolveOperationFollowup('not_found', undefined, false), 'retry_plain_once');

  const op = t.createRewriteOperationState('op-123');
  assert.equal(op.operationId, 'op-123');
  assert.equal(op.generationSent, false);
  t.markOperationGenerationSent(op);
  assert.equal(op.generationSent, true);

  const resolveSlice = source.slice(source.indexOf('async function resolveUncertainOperation'), source.indexOf('async function requestRewrite'));
  assert.match(resolveSlice, /for \(let polls = 0; decision === 'poll' && polls < 4; polls \+= 1\)/);
  assert.match(resolveSlice, /if \(decision === 'reuse_done'\)/);
  assert.match(resolveSlice, /last\.resultAvailable === true/);
  assert.match(resolveSlice, /persistenceAllowedRef\.current !== false/);
  assert.match(resolveSlice, /!windowTraceRef\.current/);
  assert.match(resolveSlice, /errorKey: 'operationDoneNotRetained'/);
  assert.match(resolveSlice, /decision === 'retry_plain_once'/);
  assert.match(resolveSlice, /operationState\.generationSent === true && connectionUndelivered !== true/);
  assert.match(resolveSlice, /errorKey: 'operationFailedNoRetry'/);
  assert.match(resolveSlice, /errorKey: 'operationStatusUnknown'/);
  assert.match(resolveSlice, /errorKey: 'operationStillRunning'/);
});