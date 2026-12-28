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
import {
  RESULTS_FILE,
  appendResult,
  queryResultSummaries,
  readResultRecords,
} from '../src/host/results-store.js';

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

function streamEvents(raw: string): Array<Record<string, any>> {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && line.startsWith('{'))
    .map((line) => JSON.parse(line) as Record<string, any>);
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
  const dir = options.stateDir ?? mkdtempSync(join(tmpdir(), 'pe-d05-route-'));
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
    throw new Error('D05 禁止真实外连');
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
      providerFingerprint: 'd05:test',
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
    trace,
    llmCalls: () => llmCalls,
    fetchCalls: () => fetchCalls,
    allow,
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
  const languages = new Map<string, Record<string, string>>();
  client.apply({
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
  });
  return { source, languages, client };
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

function expandBody(overrides: Record<string, unknown> = {}) {
  return {
    stage: 'expand',
    text: SOURCE_TEXT,
    baseText: SOURCE_TEXT,
    sourceText: SOURCE_TEXT,
    constraintText: '',
    tier: 'standard',
    sessionId: 'sess-d05',
    requestId: 'req-d05-expand',
    draftVersionId: 'dv-1-expand',
    baseDraftHash: contentHash(SOURCE_TEXT),
    projectId: PROJECT_A,
    ...overrides,
  };
}

function refineBody(overrides: Record<string, unknown> = {}) {
  return {
    stage: 'refine',
    sourceText: SOURCE_TEXT,
    constraintText: BASE_DRAFT,
    text: '把“目标”改为二级标题',
    tier: 'standard',
    sessionId: 'sess-d05-refine',
    requestId: 'req-d05-refine',
    draftVersionId: 'dv-2-refine',
    baseDraftHash: contentHash(BASE_DRAFT),
    projectId: PROJECT_A,
    ...overrides,
  };
}

function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => !name.startsWith('.')).sort();
}

test('D05 ① 跨 stage：expand 挂起，refine（更高版本）完成后 expand 迟到 stale，不覆盖 lastRewrite/不追加 results', async () => {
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
    const sessionId = 'sess-d05-cross';
    const pendingExpand = call(env.server, 'POST', '/rewrite', expandBody({ sessionId }));
    await waitFor(() => enteredCount === 1);
    const refine = await call(env.server, 'POST', '/rewrite', refineBody({ sessionId }));
    assert.equal(refine.body.ok, true, JSON.stringify(refine.body).slice(0, 400));
    assert.equal(refine.body.persisted, true);
    assert.match(String(refine.body.text), /^## 目标/m);
    const stateAfterRefine = await call(env.server, 'GET', `/state?sessionId=${encodeURIComponent(sessionId)}`);
    const lastRewriteAfterRefine = stateAfterRefine.body.lastRewrite;
    assert.ok(lastRewriteAfterRefine, 'refine 应先写入 lastRewrite');
    const resultsAfterRefine = (await call(env.server, 'GET', '/results')).body.total;
    assert.equal(resultsAfterRefine, 1);

    release({ text: '迟到的扩写结果不应覆盖 refine' });
    const lateExpand = await pendingExpand;
    assert.equal(lateExpand.body.ok, false, JSON.stringify(lateExpand.body).slice(0, 400));
    assert.equal(lateExpand.body.stale, true);
    assert.equal(lateExpand.body.error, 'stale');
    assert.equal(lateExpand.body.outcome.generation.terminal, 'stale');
    assert.equal(lateExpand.body.text, undefined, 'stale 响应不得带正文');
    assert.equal(lateExpand.body.requestId, 'req-d05-expand');
    assert.equal(lateExpand.body.draftVersionId, 'dv-1-expand');
    assert.equal(env.llmCalls(), 1, '仅 expand 调用 stub 一次；refine 本地格式 0 模型');

    const stateAfterLate = await call(env.server, 'GET', `/state?sessionId=${encodeURIComponent(sessionId)}`);
    assert.deepEqual(stateAfterLate.body.lastRewrite, lastRewriteAfterRefine, '迟到 expand 不得覆盖 lastRewrite');
    assert.equal((await call(env.server, 'GET', '/results')).body.total, resultsAfterRefine, '不得追加 results');
    const records = readResultRecords(env.dir);
    assert.equal(records.length, 1);
    assert.equal(String(records[0]?.text).includes('迟到的扩写结果'), false);
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('D05 ② 手改公告后旧请求 stale、0 新 results；客户端手改后旧响应被丢弃且不改当前稿/delta', async () => {
  let release!: (value: unknown) => void;
  const gate = new Promise<unknown>((resolvePromise) => {
    release = resolvePromise;
  });
  let entered = false;
  const env = mountRoute({
    llm: {
      complete: async () => {
        entered = true;
        return await gate;
      },
    },
  });
  try {
    const sessionId = 'sess-d05-edit';
    const pending = call(env.server, 'POST', '/rewrite', expandBody({ sessionId, draftVersionId: 'dv-1-old', requestId: 'req-d05-old' }));
    await waitFor(() => entered);
    const edited = `${BASE_DRAFT}\n用户手改内容`;
    const announce = await call(env.server, 'POST', '/draft/version', {
      sessionId,
      draftVersionId: 'dv-2-edit',
      draftHash: contentHash(edited),
    });
    assert.equal(announce.status, 200);
    assert.equal(announce.body.ok, true);
    assert.equal(announce.body.promoted, true);
    assert.equal(announce.body.activeSeq, 2);
    assert.equal(announce.body.activeDraftVersionId, 'dv-2-edit');

    release({ text: '旧请求迟到结果' });
    const late = await pending;
    assert.equal(late.body.stale, true);
    assert.equal(late.body.outcome.generation.terminal, 'stale');
    assert.equal(existsSync(join(env.dir, RESULTS_FILE)), false, '手改公告后旧请求不得落盘');
    assert.equal((await call(env.server, 'GET', '/results')).body.total, 0);
    assert.equal(env.llmCalls(), 1);
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }

  const { source, languages, client } = loadClient();
  const helpers = client.__test;
  const zh = languages.get('zh') as Record<string, string>;
  const en = languages.get('en') as Record<string, string>;
  assert.equal(zh.outcomeStaleResult, '结果已过期/未采用');
  assert.match(en.outcomeStaleResult, /expired|not adopted/i);
  const active = { sessionId: 'pe-x', requestId: 'rq-new', draftVersionId: 'dv-2-edit' };
  const oldPayload = {
    ok: true,
    text: '旧响应正文',
    sessionId: 'pe-x',
    requestId: 'rq-old',
    draftVersionId: 'dv-1-old',
    outcome: { schemaVersion: 1 },
    delta: { schemaVersion: 1, stale: undefined, items: [{ id: '1', status: 'applied' }] },
  };
  assert.equal(helpers.rewriteResponseMatches(active, oldPayload), false, '旧响应三元组不匹配必须拒收');
  assert.equal(helpers.rewriteResponseMatches(active, { ...oldPayload, requestId: 'rq-new', draftVersionId: 'dv-2-edit' }), true);
  const normalizedOld = helpers.normalizeRewritePayload(oldPayload);
  assert.equal(normalizedOld.text, '旧响应正文', '旧响应归一仍兼容旧包');
  assert.equal(typeof helpers.buildRestoredRewrite(oldPayload, 'result'), 'object');
  assert.match(source, /invalidateRewriteForDraftChange\(next\)/, 'saveRewriteEdit 必须使旧请求失效');
  assert.match(source, /\/draft\/version/);
  assert.match(source, /rewriteResponseMatches\(activeRewriteRequestRef\.current, payload\)/);
  assert.match(
    source,
    /if \(!rewriteResponseMatches[\s\S]{0,900}setRewriteError\(t\('outcomeStaleResult'\)\)[\s\S]{0,80}return false;/,
    '三元组不匹配必须早退，不改当前稿/版本/delta',
  );
});

test('D05 ③ closeSession、恢复历史版本（/draft/version）与客户端取消/恢复/切会话使旧响应 stale 且不落盘', async () => {
  let release!: (value: unknown) => void;
  let gate = new Promise<unknown>((resolvePromise) => {
    release = resolvePromise;
  });
  let calls = 0;
  const env = mountRoute({
    llm: {
      complete: async () => {
        calls += 1;
        return await gate;
      },
    },
  });
  try {
    // closeSession
    const sessionA = 'sess-d05-close';
    const pendingA = call(env.server, 'POST', '/rewrite', expandBody({ sessionId: sessionA, draftVersionId: 'dv-1-close', requestId: 'req-close' }));
    await waitFor(() => calls === 1);
    const closed = await call(env.server, 'POST', '/session/close', { sessionId: sessionA });
    assert.equal(closed.body.ok, true);
    release({ text: '关闭会话后迟到结果' });
    const lateA = await pendingA;
    assert.equal(lateA.body.stale, true);
    assert.equal(lateA.body.outcome.generation.terminal, 'stale');
    assert.equal(existsSync(join(env.dir, RESULTS_FILE)), false);

    // 恢复历史版本公告（更高 dv）
    let releaseB!: (value: unknown) => void;
    gate = new Promise<unknown>((resolvePromise) => {
      releaseB = resolvePromise;
    });
    const sessionB = 'sess-d05-restore';
    const pendingB = call(env.server, 'POST', '/rewrite', expandBody({ sessionId: sessionB, draftVersionId: 'dv-1-restore', requestId: 'req-restore' }));
    await waitFor(() => calls === 2);
    const historical = '恢复的历史版本正文';
    const restored = await call(env.server, 'POST', '/draft/version', {
      sessionId: sessionB,
      draftVersionId: 'dv-2-history',
      draftHash: contentHash(historical),
    });
    assert.equal(restored.body.ok, true);
    assert.equal(restored.body.activeDraftVersionId, 'dv-2-history');
    releaseB({ text: '恢复历史版本后迟到结果' });
    const lateB = await pendingB;
    assert.equal(lateB.body.stale, true);
    assert.equal(lateB.body.outcome.generation.terminal, 'stale');
    assert.equal(existsSync(join(env.dir, RESULTS_FILE)), false);
    assert.equal(calls, 2, '两条请求各进入 stub 一次，不二次调用');
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }

  const { source } = loadClient();
  assert.match(source, /function cancelRewrite\(\)[\s\S]{0,700}nextDraftVersionId\(\)[\s\S]{0,300}announceDraftVersion/);
  assert.match(source, /function useRewriteVersion\(item\)[\s\S]{0,260}invalidateRewriteForDraftChange\(item\.text\)/);
  assert.match(source, /if \(projectSwitched \|\| hostSessionSwitched\)[\s\S]{0,220}invalidateRewriteForDraftChange/);
});

test('D05 ④ persistAllowed requestId 幂等：同 session+requestId 同 body 并发/重复只调用 1 次、results 1 条同 id；同键不同 body 409 冲突 0 模型 0 写入', async () => {
  let release!: (value: unknown) => void;
  const gate = new Promise<unknown>((resolvePromise) => {
    release = resolvePromise;
  });
  let entered = 0;
  const env = mountRoute({
    llm: {
      complete: async (input: Record<string, unknown>) => {
        entered += 1;
        const body = JSON.stringify(input);
        if (body.includes('补充“上线审批”')) return await gate;
        return { text: GOOD_FINAL };
      },
    },
  });
  try {
    const base = refineBody({
      sessionId: 'sess-d05-idem',
      requestId: 'req-idem-1',
      draftVersionId: 'dv-5-idem',
      baseDraftHash: contentHash(BASE_DRAFT),
      text: '补充“上线审批”',
    });
    const p1 = call(env.server, 'POST', '/rewrite', base);
    const p2 = call(env.server, 'POST', '/rewrite', base);
    await waitFor(() => entered === 1);
    release({ text: GOOD_FINAL });
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.body.ok, true, JSON.stringify(r1.body).slice(0, 400));
    assert.equal(r2.body.ok, true);
    assert.equal(r2.body.deduplicated, true, '同键同 body 在途重复必须复用同一结果');
    assert.equal(r1.body.id, r2.body.id);
    assert.equal(entered, 1, '同键同 body 只调用模型一次');
    const results1 = await call(env.server, 'GET', '/results');
    assert.equal(results1.body.total, 1, '每个 requestId 至多一条 results');
    assert.equal(results1.body.items[0]?.id, r1.body.id);
    assert.equal(results1.body.items[0]?.requestId, 'req-idem-1');
    assert.equal(results1.body.items[0]?.draftVersionId, 'dv-5-idem');
    assert.equal(results1.body.items[0]?.baseDraftHash, contentHash(BASE_DRAFT));

    const repeat = await call(env.server, 'POST', '/rewrite', base);
    assert.equal(repeat.body.ok, true);
    assert.equal(repeat.body.deduplicated, true);
    assert.equal(repeat.body.id, r1.body.id);
    assert.equal(entered, 1, '已完成重复不再调用模型');
    assert.equal((await call(env.server, 'GET', '/results')).body.total, 1);

    const stateBeforeConflict = await call(env.server, 'GET', `/state?sessionId=sess-d05-idem`);
    const conflict = await call(env.server, 'POST', '/rewrite', {
      ...base,
      text: '把“目标”改为二级标题',
    });
    assert.equal(conflict.status, 409, JSON.stringify(conflict.body).slice(0, 300));
    assert.equal(conflict.body.ok, false);
    assert.equal(conflict.body.error, 'request_conflict');
    assert.equal(conflict.body.conflict, true);
    assert.equal(entered, 1, '同键不同 body 不得调用模型');
    assert.equal((await call(env.server, 'GET', '/results')).body.total, 1, '同键不同 body 不得写入 results');
    const stateAfterConflict = await call(env.server, 'GET', `/state?sessionId=sess-d05-idem`);
    assert.deepEqual(stateAfterConflict.body.lastRewrite, stateBeforeConflict.body.lastRewrite);
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('D05 ⑤ /draft/version 规则：高 seq 提升、低 seq ignored 不回退、同 seq 同 hash 幂等、同 seq 异 hash 409、非法 400，全程仅内存', async () => {
  const env = mountRoute({ llm: { complete: async () => ({ text: '不应调用' }) } });
  try {
    const beforeFiles = listFiles(env.dir);
    const sessionId = 'sess-d05-version';
    const h1 = contentHash('第一版');
    const h2 = contentHash('第二版');
    const h3 = contentHash('第三版');
    const up1 = await call(env.server, 'POST', '/draft/version', {
      sessionId,
      draftVersionId: 'dv-1-first',
      draftHash: h1,
    });
    assert.equal(up1.status, 200);
    assert.equal(up1.body.ok, true);
    assert.equal(up1.body.promoted, true);
    assert.equal(up1.body.activeSeq, 1);
    assert.equal(up1.body.activeDraftVersionId, 'dv-1-first');
    assert.equal(up1.body.activeDraftHash, h1);
    const gen1 = up1.body.generation;

    const up3 = await call(env.server, 'POST', '/draft/version', {
      sessionId,
      draftVersionId: 'dv-3-third',
      draftHash: h3,
    });
    assert.equal(up3.body.ok, true);
    assert.equal(up3.body.activeSeq, 3);
    assert.equal(up3.body.activeDraftVersionId, 'dv-3-third');
    assert.equal(up3.body.activeDraftHash, h3);
    assert.ok(up3.body.generation > gen1, '更高版本公告必须递增 generation');

    const lower = await call(env.server, 'POST', '/draft/version', {
      sessionId,
      draftVersionId: 'dv-2-late',
      draftHash: h2,
    });
    assert.equal(lower.status, 200);
    assert.equal(lower.body.ok, true);
    assert.equal(lower.body.ignored, true);
    assert.equal(lower.body.activeSeq, 3, '低 seq 不得回退');
    assert.equal(lower.body.activeDraftVersionId, 'dv-3-third');
    assert.equal(lower.body.activeDraftHash, h3);
    assert.equal(lower.body.generation, up3.body.generation, '被忽略公告不得递增 generation');

    const same = await call(env.server, 'POST', '/draft/version', {
      sessionId,
      draftVersionId: 'dv-3-third',
      draftHash: h3,
    });
    assert.equal(same.status, 200);
    assert.equal(same.body.ok, true);
    assert.equal(same.body.idempotent, true);
    assert.equal(same.body.activeSeq, 3);
    assert.equal(same.body.activeDraftVersionId, 'dv-3-third');
    assert.equal(same.body.generation, up3.body.generation);

    const sameSeqDiffHash = await call(env.server, 'POST', '/draft/version', {
      sessionId,
      draftVersionId: 'dv-3-third',
      draftHash: h1,
    });
    assert.equal(sameSeqDiffHash.status, 409);
    assert.equal(sameSeqDiffHash.body.ok, false);
    assert.equal(sameSeqDiffHash.body.error, 'draft_version_conflict');
    assert.equal(sameSeqDiffHash.body.activeSeq, 3);
    assert.equal(sameSeqDiffHash.body.activeDraftHash, h3);
    assert.equal(sameSeqDiffHash.body.generation, up3.body.generation, '冲突不得改动活跃值/generation');

    const sameSeqDiffId = await call(env.server, 'POST', '/draft/version', {
      sessionId,
      draftVersionId: 'dv-3-other',
      draftHash: h3,
    });
    assert.equal(sameSeqDiffId.status, 409);

    const invalidBodies: Array<Record<string, unknown>> = [
      { sessionId: '', draftVersionId: 'dv-4-ok', draftHash: h1 },
      { sessionId: 'bad id!', draftVersionId: 'dv-4-ok', draftHash: h1 },
      { sessionId, draftVersionId: 'v4-bad', draftHash: h1 },
      { sessionId, draftVersionId: 'dv-0-zero', draftHash: h1 },
      { sessionId, draftVersionId: 'dv-4-ok', draftHash: 'ABCDEF0123456789' },
      { sessionId, draftVersionId: 'dv-4-ok', draftHash: '0123456789abcde' },
      { sessionId, draftVersionId: 'dv-4-ok' },
    ];
    for (const payload of invalidBodies) {
      const invalid = await call(env.server, 'POST', '/draft/version', payload);
      assert.equal(invalid.status, 400, JSON.stringify(payload));
      assert.equal(invalid.body.ok, false);
      assert.equal(invalid.body.error, 'invalid_field');
    }
    const badJson = await call(env.server, 'POST', '/draft/version', '{not-json');
    assert.equal(badJson.status, 400);

    assert.equal(env.llmCalls(), 0, '/draft/version 必须 0 模型');
    assert.equal(env.fetchCalls(), 0, '/draft/version 必须 0 外连');
    assert.deepEqual(listFiles(env.dir), beforeFiles, '/draft/version 不得新增任何文件/留存层');
    for (const forbidden of ['results.jsonl', 'history.jsonl', 'audit.jsonl', 'diagnostics.jsonl', 'idempotency.json']) {
      assert.equal(existsSync(join(env.dir, forbidden)), false, `${forbidden} 不得生成`);
    }
    assert.equal((await call(env.server, 'GET', '/results')).body.total, 0);
    const state = await call(env.server, 'GET', `/state?sessionId=${sessionId}`);
    assert.equal(state.body.lastRewrite, null);
  } finally {
    env.cleanup();
  }
});

test('D05 ⑥ A-77 公告失败/滞后/乱序：新 /rewrite 带更高 dv 进站即提升；旧请求与旧公告不能覆盖/回退', async () => {
  let release!: (value: unknown) => void;
  const gate = new Promise<unknown>((resolvePromise) => {
    release = resolvePromise;
  });
  let calls = 0;
  const env = mountRoute({
    llm: {
      complete: async () => {
        calls += 1;
        return await gate;
      },
    },
  });
  try {
    const sessionId = 'sess-d05-a77';
    const oldPending = call(
      env.server,
      'POST',
      '/rewrite',
      expandBody({ sessionId, draftVersionId: 'dv-1-old', requestId: 'req-a77-old' }),
    );
    await waitFor(() => calls === 1);
    // 没有调用过 /draft/version 公告 dv-2；新 /rewrite 携带更高 dv 直接进站，仍必须被接受并原子提升。
    const newer = await call(
      env.server,
      'POST',
      '/rewrite',
      refineBody({
        sessionId,
        draftVersionId: 'dv-2-new',
        requestId: 'req-a77-new',
        baseDraftHash: contentHash(BASE_DRAFT),
      }),
    );
    assert.equal(newer.body.ok, true, JSON.stringify(newer.body).slice(0, 500));
    assert.equal(newer.body.persisted, true);
    assert.equal(newer.body.draftVersionId, 'dv-2-new');
    assert.equal(newer.body.requestId, 'req-a77-new');
    assert.equal(newer.body.sessionId, sessionId);
    assert.equal(newer.body.baseDraftHash, contentHash(BASE_DRAFT));
    const lastAfterNewer = (await call(env.server, 'GET', `/state?sessionId=${sessionId}`)).body.lastRewrite;
    assert.ok(lastAfterNewer);

    // 同 seq 同 hash 公告确认进站已提升（幂等）
    const confirm = await call(env.server, 'POST', '/draft/version', {
      sessionId,
      draftVersionId: 'dv-2-new',
      draftHash: contentHash(BASE_DRAFT),
    });
    assert.equal(confirm.body.idempotent, true);
    assert.equal(confirm.body.activeSeq, 2);
    assert.equal(confirm.body.activeDraftVersionId, 'dv-2-new');
    const generationAfterNewer = confirm.body.generation;

    // 旧公告乱序到达：忽略且不回退
    const oldAnnounce = await call(env.server, 'POST', '/draft/version', {
      sessionId,
      draftVersionId: 'dv-1-old',
      draftHash: contentHash(SOURCE_TEXT),
    });
    assert.equal(oldAnnounce.body.ok, true);
    assert.equal(oldAnnounce.body.ignored, true);
    assert.equal(oldAnnounce.body.activeSeq, 2);
    assert.equal(oldAnnounce.body.activeDraftVersionId, 'dv-2-new');
    assert.equal(oldAnnounce.body.generation, generationAfterNewer);

    // 旧请求迟到：stale，不覆盖不追加
    release({ text: '乱序场景下迟到的旧 expand 结果' });
    const oldLate = await oldPending;
    assert.equal(oldLate.body.stale, true);
    assert.equal(oldLate.body.outcome.generation.terminal, 'stale');
    const lastAfterOld = (await call(env.server, 'GET', `/state?sessionId=${sessionId}`)).body.lastRewrite;
    assert.deepEqual(lastAfterOld, lastAfterNewer);
    assert.equal((await call(env.server, 'GET', '/results')).body.total, 1);

    // 旧 seq 的新请求早退 stale：0 模型/0 落盘
    const callsBefore = calls;
    const rejectedOld = await call(
      env.server,
      'POST',
      '/rewrite',
      expandBody({ sessionId, draftVersionId: 'dv-1-old', requestId: 'req-a77-late-old' }),
    );
    assert.equal(rejectedOld.body.ok, false);
    assert.equal(rejectedOld.body.stale, true);
    assert.equal(rejectedOld.body.outcome.generation.terminal, 'stale');
    assert.equal(calls, callsBefore, '旧 seq 请求不得调用模型');
    assert.equal((await call(env.server, 'GET', '/results')).body.total, 1, '旧 seq 请求不得落盘');
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('D05 ⑦ A-77 trace / 关闭持久化 / cleanupStale：不生成 idempotency.json、无内存去重，重复同 requestId 可再次调用 stub；旧代际仍 stale；/draft/version 仅内存', async () => {
  // trace
  {
    let deferNext = false;
    let release!: (value: unknown) => void;
    let gate = new Promise<unknown>((resolvePromise) => {
      release = resolvePromise;
    });
    const env = mountRoute({
      llm: {
        complete: async () => {
          if (deferNext) {
            deferNext = false;
            return await gate;
          }
          return { text: GOOD_FINAL };
        },
      },
    });
    try {
      const sessionId = 'sess-d05-trace';
      const traced = await call(env.server, 'POST', '/session/trace', { sessionId, trace: true });
      assert.equal(traced.body.ok, true);
      const initialFiles = listFiles(env.dir);
      const announce = await call(env.server, 'POST', '/draft/version', {
        sessionId,
        draftVersionId: 'dv-1-trace',
        draftHash: contentHash(BASE_DRAFT),
      });
      assert.equal(announce.body.ok, true);
      assert.equal(announce.body.promoted, true);
      assert.deepEqual(listFiles(env.dir), initialFiles, '/draft/version 只写内存，不生成文件');
      const body = refineBody({
        sessionId,
        requestId: 'req-trace-same',
        draftVersionId: 'dv-1-trace',
        baseDraftHash: contentHash(BASE_DRAFT),
        text: '补充“上线审批”',
      });
      const r1 = await call(env.server, 'POST', '/rewrite', body);
      assert.equal(r1.body.ok, true, JSON.stringify(r1.body).slice(0, 400));
      assert.equal(r1.body.persisted, false);
      assert.equal(r1.body.persistError, 'trace');
      const callsAfter1 = env.llmCalls();
      assert.equal(callsAfter1, 1);
      const r2 = await call(env.server, 'POST', '/rewrite', body);
      assert.equal(r2.body.ok, true);
      assert.equal(r2.body.persisted, false);
      assert.equal(r2.body.persistError, 'trace');
      assert.equal(r2.body.deduplicated, undefined, 'trace 下不消费内存幂等去重');
      assert.equal(env.llmCalls(), callsAfter1 + 1, 'trace 下重复同 requestId 可再次调用 stub');

      // 旧代际仍 stale：dv-2 在途时公告 dv-3，迟到响应 stale，不落盘
      deferNext = true;
      const pending = call(
        env.server,
        'POST',
        '/rewrite',
        refineBody({
          sessionId,
          requestId: 'req-trace-late',
          draftVersionId: 'dv-2-trace',
          baseDraftHash: contentHash(BASE_DRAFT),
          text: '补充“上线审批”',
        }),
      );
      await waitFor(() => env.llmCalls() === callsAfter1 + 2);
      const newer = await call(env.server, 'POST', '/draft/version', {
        sessionId,
        draftVersionId: 'dv-3-trace',
        draftHash: contentHash(`${BASE_DRAFT}\n手改`),
      });
      assert.equal(newer.body.promoted, true);
      release({ text: GOOD_FINAL });
      const late = await pending;
      assert.equal(late.body.stale, true);
      assert.equal(late.body.outcome.generation.terminal, 'stale');
      for (const forbidden of ['results.jsonl', 'idempotency.json', 'audit.jsonl', 'history.jsonl']) {
        assert.equal(existsSync(join(env.dir, forbidden)), false, `trace 下不得生成 ${forbidden}`);
      }
      assert.equal((await call(env.server, 'GET', `/results?sessionId=${sessionId}`)).body.items.length, 0);
      assert.equal(env.fetchCalls(), 0);
    } finally {
      env.cleanup();
    }
  }

  // persistence.enabled=false
  {
    const env = mountRoute({
      profile: defaultProfile({ persistence: { enabled: false } }),
      llm: { complete: async () => ({ text: GOOD_FINAL }) },
    });
    try {
      const sessionId = 'sess-d05-persist-off';
      const body = refineBody({
        sessionId,
        requestId: 'req-persist-off-same',
        draftVersionId: 'dv-1-off',
        baseDraftHash: contentHash(BASE_DRAFT),
        text: '补充“上线审批”',
      });
      const r1 = await call(env.server, 'POST', '/rewrite', body);
      const r2 = await call(env.server, 'POST', '/rewrite', body);
      assert.equal(r1.body.ok, true, JSON.stringify(r1.body).slice(0, 400));
      assert.equal(r2.body.ok, true);
      assert.equal(r1.body.persisted, false);
      assert.equal(r1.body.persistError, 'persistence_disabled');
      assert.equal(r2.body.deduplicated, undefined);
      assert.equal(env.llmCalls(), 2, '关闭持久化下重复同 requestId 可再次调用 stub');
      for (const forbidden of ['results.jsonl', 'idempotency.json', 'history.jsonl']) {
        assert.equal(existsSync(join(env.dir, forbidden)), false, `关闭持久化下不得生成 ${forbidden}`);
      }
      assert.equal((await call(env.server, 'GET', `/results?sessionId=${sessionId}`)).body.items.length, 0);
      assert.equal(env.fetchCalls(), 0);
    } finally {
      env.cleanup();
    }
  }

  // cleanupStaleAtStart：请求体延迟到达，期间执行 cleanup，导致进站时 cleanupEpoch 失配
  {
    const env = mountRoute({ llm: { complete: async () => ({ text: GOOD_FINAL }) } });
    try {
      const sessionId = 'sess-d05-cleanup';
      const body = refineBody({
        sessionId,
        requestId: 'req-cleanup-stale',
        draftVersionId: 'dv-1-cleanup',
        baseDraftHash: contentHash(BASE_DRAFT),
      });
      const url = `${PREVIEW_ROUTE_PREFIX}/rewrite`;
      const handler = env.server.routes.get(url);
      assert.ok(handler);
      let releaseBody!: () => void;
      const bodyGate = new Promise<void>((resolvePromise) => {
        releaseBody = resolvePromise;
      });
      let pushed = false;
      const req: any = new Readable({
        read() {
          if (pushed) return;
          pushed = true;
          void bodyGate.then(() => {
            this.push(Buffer.from(JSON.stringify(body), 'utf8'));
            this.push(null);
          });
        },
      });
      req.method = 'POST';
      req.url = url;
      const res = makeRes();
      const pending = handler(req, res);
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
      const cleanup = await call(env.server, 'POST', '/cleanup', { scope: 'all_text', confirm: true });
      assert.equal(cleanup.body.ok, true);
      releaseBody();
      await pending;
      const raw = res.out.body;
      const parsed = raw.trim().length > 0 ? JSON.parse(raw) : {};
      assert.equal(parsed.persisted, false);
      assert.equal(parsed.persistSkipped, 'cleanup_stale');
      assert.equal(parsed.persistError, 'cleanup_stale');
      assert.equal(existsSync(join(env.dir, RESULTS_FILE)), false);
      assert.equal(existsSync(join(env.dir, 'idempotency.json')), false, 'cleanupStale 不得生成 idempotency.json');
      assert.equal((await call(env.server, 'GET', '/results')).body.total, 0);
      assert.equal(env.fetchCalls(), 0);
    } finally {
      env.cleanup();
    }
  }
});

test('D05 ⑧ 旧客户端 fallback：refine→constraintText、expand→baseText||sourceText、raw/缺省→text 的 contentHash，版本 hash:<hex>；C06 旧幂等路径回归', async () => {
  const env = mountRoute({ llm: { complete: async () => ({ text: GOOD_FINAL }) } });
  try {
    const refineOld = refineBody({ sessionId: 'sess-d05-fb-refine' });
    delete (refineOld as Record<string, unknown>).requestId;
    delete (refineOld as Record<string, unknown>).draftVersionId;
    delete (refineOld as Record<string, unknown>).baseDraftHash;
    const r1 = await call(env.server, 'POST', '/rewrite', refineOld);
    assert.equal(r1.body.ok, true, JSON.stringify(r1.body).slice(0, 400));
    assert.equal(r1.body.baseDraftHash, contentHash(BASE_DRAFT));
    assert.equal(r1.body.draftVersionId, `hash:${contentHash(BASE_DRAFT)}`);
    assert.equal(r1.body.requestId, undefined);
    assert.equal(r1.body.sessionId, 'sess-d05-fb-refine');
    assert.equal(env.llmCalls(), 0);
    const r1Again = await call(env.server, 'POST', '/rewrite', refineOld);
    assert.equal(r1Again.body.ok, true);
    assert.equal(r1Again.body.deduplicated, true, '无 requestId 仍走 C06 scope+contentHash 幂等路径');
    assert.equal(r1Again.body.id, r1.body.id);
    assert.equal(env.llmCalls(), 0);
    assert.equal((await call(env.server, 'GET', '/results')).body.total, 1);

    const expandBase = {
      stage: 'expand',
      text: SOURCE_TEXT,
      baseText: SOURCE_TEXT,
      sourceText: '另一个来源文本 B',
      tier: 'standard',
      sessionId: 'sess-d05-fb-expand-base',
    };
    const r2 = await call(env.server, 'POST', '/rewrite', expandBase);
    assert.equal(r2.body.ok, true, JSON.stringify(r2.body).slice(0, 400));
    assert.equal(r2.body.baseDraftHash, contentHash(SOURCE_TEXT), 'expand 优先 baseText');
    assert.equal(r2.body.draftVersionId, `hash:${contentHash(SOURCE_TEXT)}`);
    assert.equal(env.llmCalls(), 1);

    const sourceOnly = '另一个来源文本 C';
    const expandSource = {
      stage: 'expand',
      text: SOURCE_TEXT,
      sourceText: sourceOnly,
      tier: 'standard',
      sessionId: 'sess-d05-fb-expand-src',
    };
    const r3 = await call(env.server, 'POST', '/rewrite', expandSource);
    assert.equal(r3.body.ok, true, JSON.stringify(r3.body).slice(0, 400));
    assert.equal(r3.body.baseDraftHash, contentHash(sourceOnly), 'expand 无 baseText 时用 sourceText');
    assert.equal(env.llmCalls(), 2);

    const rawText = '未给 stage 的原始文本';
    const r4 = await call(env.server, 'POST', '/rewrite', { text: rawText, sessionId: 'sess-d05-fb-raw' });
    assert.equal(r4.body.ok, true, JSON.stringify(r4.body).slice(0, 400));
    assert.equal(r4.body.baseDraftHash, contentHash(rawText), '缺省 stage 按 raw text 计算');
    assert.equal(r4.body.draftVersionId, `hash:${contentHash(rawText)}`);
    assert.equal(env.llmCalls(), 3);

    const explicitRawText = '显式 raw 原始文本';
    const r5 = await call(env.server, 'POST', '/rewrite', {
      stage: 'raw',
      text: explicitRawText,
      sessionId: 'sess-d05-fb-raw-explicit',
    });
    assert.equal(r5.body.ok, true, JSON.stringify(r5.body).slice(0, 400));
    assert.equal(r5.body.baseDraftHash, contentHash(explicitRawText));
    assert.equal(env.llmCalls(), 4);
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('D05 ⑨ 结果记录/摘要绑定字段齐全且旧记录缺字段不冒配；客户端三元组匹配接受/丢弃；0 真实模型/0 外连', async () => {
  const env = mountRoute({ llm: { complete: async () => ({ text: '不应调用' }) } });
  try {
    const sessionId = 'sess-d05-bind';
    const body = refineBody({
      sessionId,
      requestId: 'req-d05-bind',
      draftVersionId: 'dv-6-bind',
      baseDraftHash: contentHash(BASE_DRAFT),
    });
    const res = await call(env.server, 'POST', '/rewrite', body);
    assert.equal(res.body.ok, true, JSON.stringify(res.body).slice(0, 400));
    assert.equal(res.body.sessionId, sessionId);
    assert.equal(res.body.requestId, 'req-d05-bind');
    assert.equal(res.body.draftVersionId, 'dv-6-bind');
    assert.equal(res.body.baseDraftHash, contentHash(BASE_DRAFT));
    const list = await call(env.server, 'GET', `/results?sessionId=${sessionId}`);
    assert.equal(list.body.items.length, 1);
    const summary = list.body.items[0];
    assert.equal(summary.sessionId, sessionId);
    assert.equal(summary.requestId, 'req-d05-bind');
    assert.equal(summary.draftVersionId, 'dv-6-bind');
    assert.equal(summary.baseDraftHash, contentHash(BASE_DRAFT));
    const detail = await call(env.server, 'GET', `/results/${encodeURIComponent(String(res.body.id))}`);
    assert.equal(detail.body.item.requestId, 'req-d05-bind');
    assert.equal(detail.body.item.draftVersionId, 'dv-6-bind');
    assert.equal(detail.body.item.baseDraftHash, contentHash(BASE_DRAFT));
    assert.equal(env.llmCalls(), 0);
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }

  const dir = mkdtempSync(join(tmpdir(), 'pe-d05-store-'));
  const prev = process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  try {
    const oldInput = {
      id: 'rw-d05-old',
      at: '2026-12-01T00:00:00.000Z',
      stage: 'expand',
      provider: 'profile',
      model: 'old-model',
      durationMs: 10,
      text: '旧记录正文',
      intent: 'generic',
    };
    const oldSaved = appendResult(dir, oldInput as never);
    assert.equal(oldSaved.ok, true, JSON.stringify(oldSaved));
    const newInput = {
      id: 'rw-d05-new',
      at: '2026-12-28T00:00:00.000Z',
      stage: 'expand',
      provider: 'local-template',
      model: '',
      durationMs: 5,
      text: '新记录正文',
      intent: 'generic',
      sessionId: 'sess-new',
      requestId: 'req-new-bind',
      draftVersionId: 'dv-9-new',
      baseDraftHash: contentHash(BASE_DRAFT),
    };
    const newSaved = appendResult(dir, newInput as never);
    assert.equal(newSaved.ok, true, JSON.stringify(newSaved));
    const records = readResultRecords(dir);
    assert.equal(records.length, 2);
    const oldRecord = records.find((record) => record.id === 'rw-d05-old');
    const newRecord = records.find((record) => record.id === 'rw-d05-new');
    assert.ok(oldRecord && newRecord);
    assert.equal('requestId' in (oldRecord as object), false, '旧记录缺字段保持缺失');
    assert.equal('draftVersionId' in (oldRecord as object), false);
    assert.equal('baseDraftHash' in (oldRecord as object), false);
    assert.equal('sessionId' in (oldRecord as object), false);
    assert.equal(newRecord.requestId, 'req-new-bind');
    assert.equal(newRecord.sessionId, 'sess-new');
    assert.equal(newRecord.draftVersionId, 'dv-9-new');
    assert.equal(newRecord.baseDraftHash, contentHash(BASE_DRAFT));

    const summaries = queryResultSummaries(dir).items;
    const oldSummary = summaries.find((item) => item.id === 'rw-d05-old');
    const newSummary = summaries.find((item) => item.id === 'rw-d05-new');
    assert.ok(oldSummary && newSummary);
    assert.equal(oldSummary.requestId, undefined, '旧摘要不默认绑定当前活跃版本');
    assert.equal(oldSummary.draftVersionId, undefined);
    assert.equal(oldSummary.baseDraftHash, undefined);
    assert.equal(oldSummary.sessionId, undefined);
    assert.equal(newSummary.sessionId, 'sess-new');
    assert.equal(newSummary.requestId, 'req-new-bind');
    assert.equal(newSummary.draftVersionId, 'dv-9-new');
    assert.equal(newSummary.baseDraftHash, contentHash(BASE_DRAFT));
  } finally {
    if (prev === undefined) delete process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
    else process.env.DSH_PROMPT_ENHANCER_STATE_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  }

  const { client } = loadClient();
  const helpers = client.__test;
  const active = { sessionId: 'pe-s', requestId: 'rq-1', draftVersionId: 'dv-7-a' };
  const matching = {
    sessionId: 'pe-s',
    requestId: 'rq-1',
    draftVersionId: 'dv-7-a',
    baseDraftHash: contentHash(BASE_DRAFT),
    outcome: { schemaVersion: 1 },
  };
  assert.equal(helpers.rewriteResponseMatches(active, matching), true);
  assert.equal(helpers.rewriteResponseMatches(active, { ...matching, sessionId: 'pe-other' }), false);
  assert.equal(helpers.rewriteResponseMatches(active, { ...matching, requestId: 'rq-old' }), false);
  assert.equal(helpers.rewriteResponseMatches(active, { ...matching, draftVersionId: 'dv-8-a' }), false);
  assert.equal(helpers.rewriteResponseMatches(active, { ...matching, requestId: undefined }), false);
  assert.equal(helpers.rewriteResponseMatches(null, matching), false);
  const oldNormalized = helpers.normalizeRewritePayload({ ok: true, text: '旧响应' });
  assert.equal(oldNormalized.text, '旧响应');
  assert.equal(oldNormalized.requestId, undefined, '旧响应归一不补造绑定字段');
  const newNormalized = helpers.normalizeRewritePayload(matching);
  assert.equal(newNormalized.requestId, 'rq-1');
  assert.equal(newNormalized.draftVersionId, 'dv-7-a');
  assert.equal(newNormalized.baseDraftHash, contentHash(BASE_DRAFT));
  const oldRestored = helpers.buildRestoredRewrite({ id: 'old', text: '旧结果', stage: 'expand' }, 'result');
  assert.equal(oldRestored.requestId, undefined);
  const newRestored = helpers.buildRestoredRewrite(
    { id: 'new', text: '新结果', stage: 'refine', ...matching },
    'result',
  );
  assert.equal(newRestored.requestId, 'rq-1');
  assert.equal(newRestored.draftVersionId, 'dv-7-a');
  const v1 = helpers.nextDraftVersionId();
  const v2 = helpers.nextDraftVersionId();
  assert.match(v1, /^dv-[1-9]\d*-[A-Za-z0-9_-]{1,32}$/);
  assert.ok(helpers.draftVersionSeqOf(v2) > helpers.draftVersionSeqOf(v1));
  assert.match(helpers.nextClientRequestId(), /^rq-[a-z0-9]+-[1-9]\d*-[a-z0-9]+$/);
  assert.equal(helpers.makeDraftVersionAnnouncement('dv-1-x', '0123456789abcdef').sessionId.length > 0, true);
});