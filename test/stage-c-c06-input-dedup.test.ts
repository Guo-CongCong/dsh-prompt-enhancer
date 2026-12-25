import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveConfig } from '../src/config.js';
import { computeAccessPolicy } from '../src/core/access-policy.js';
import { mountPreviewRoute, PREVIEW_ROUTE_PREFIX } from '../src/host/preview-route.js';
import { mountRealHost } from '../src/host/real-host.js';
import { createPromptEnhancer } from '../src/plugin.js';
import { SessionStore } from '../src/runtime/store.js';
import { createHarness, SAMPLE_DEBUG, SAMPLE_WRITING } from './helpers.js';

const STATS = { steps: 0, injected: 0, skipped: 0, repeats: 0, injectSkips: {}, lastReason: '', updatedAt: '' };
const SECRET = 'sk-abcdefghijklmnop123456';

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
): Promise<{ status: number; raw: string; body: any; res: ReturnType<typeof makeRes> }> {
  const url = `${PREVIEW_ROUTE_PREFIX}${path}`;
  const handler = server.routes.get(url);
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
  return { status: res.out.status, raw, body, res };
}

function mockJson(content: string) {
  const payload = { choices: [{ message: { content } }] };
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
  allow: { value: boolean };
  closed: string[];
  cleanup: () => void;
}

function mountRoute(options: {
  profile?: Record<string, unknown>;
  closeSession?: (sessionId: string) => Record<string, number>;
} = {}): RouteEnv {
  const dir = mkdtempSync(join(tmpdir(), 'pe-c06-route-'));
  const previousState = process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const config = resolveConfig({
    profile: (options.profile ?? { cloud: { enabled: true }, channel: { ownKey: true } }) as never,
  });
  const server = makeWebServer();
  const allow = { value: true };
  const closed: string[] = [];
  const report = mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config,
    snapshot: () => STATS,
    policy: () =>
      computeAccessPolicy({
        disposed: false,
        configuredEnabled: config.values.enabled,
        runtimeEnabled: allow.value,
        managedLocked: false,
        pathDisabled: false,
        cloudEnabled: config.values.cloudEnabled,
        channelHostModel: config.values.channelHostModel,
        channelOwnKey: config.values.channelOwnKey,
        channelAllowedProviders: config.values.channelAllowedProviders,
      }),
    closeSession: (sessionId) => {
      closed.push(sessionId);
      return options.closeSession ? options.closeSession(sessionId) : {};
    },
  });
  assert.equal(report.mounted, true);
  return {
    server,
    config,
    dir,
    allow,
    closed,
    cleanup: () => {
      report.dispose?.();
      if (previousState === undefined) delete process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
      else process.env.DSH_PROMPT_ENHANCER_STATE_DIR = previousState;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function userMessage(id: string, text: string) {
  return { id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] };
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

function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (condition()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error('waitFor timeout'));
      setTimeout(tick, 5);
    };
    tick();
  });
}

test('C06 边界事件分类与 pre-step 去重：空白/非用户/拒绝/敏感/超长不消费键；跨会话与挂载隔离', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-c06-prestep-'));
  const host = makeEventHost();
  const runtime = createPromptEnhancer({
    ctx: host.ctx as never,
    cwd: process.cwd(),
    stateDir: dir,
    bindAbstractHost: false,
    layers: { profile: { interaction: { mode: 'auto' } } },
  });
  let submitCalls = 0;
  const originalSubmit = runtime.submit.bind(runtime);
  runtime.submit = (async (input: any) => {
    submitCalls += 1;
    return originalSubmit(input);
  }) as typeof runtime.submit;
  const report = mountRealHost({ ctx: host.ctx as never, runtime, config: runtime.resolvedConfig, log: () => {} });
  assert.equal(report.preStep, true);
  try {
    const listener = host.listeners.get('agent/pre-step');
    assert.ok(listener);
    const runStep = async (sessionId: string | undefined, messages: any[], extra: Record<string, unknown> = {}) => {
      const payload = {
        messages,
        turn: 1,
        step: 1,
        ...(sessionId ? { sessionId } : {}),
        ...extra,
      };
      const next = async () => ({ kind: 'enter', messages });
      return (await listener(payload, next)) as { kind?: string; messages: any[] };
    };
    const textOf = (decision: { messages: any[] }) =>
      decision.messages[0]?.content?.[0]?.text as string | undefined;

    // 空白：不生成、不落记录、不消费键
    const beforeBlank = submitCalls;
    const blank = await runStep('sess-1', [userMessage('blank-id', '   \n\t ')]);
    assert.equal(textOf(blank), '   \n\t ');
    assert.equal(submitCalls, beforeBlank, '空白不进入生成');
    const afterBlankValid = await runStep('sess-1', [userMessage('blank-id', SAMPLE_DEBUG)]);
    assert.notEqual(textOf(afterBlankValid), SAMPLE_DEBUG, '空白未消费同 ID，后续有效文本应被处理');

    // 非用户事件：role/source.kind/无文本块全部忽略且不消费键
    const beforeNonUser = submitCalls;
    const assistant = await runStep('sess-1', [
      { id: 'nu-id', role: 'assistant', source: { kind: 'user' }, content: [{ type: 'text', text: SAMPLE_DEBUG }] },
    ]);
    assert.equal(textOf(assistant), SAMPLE_DEBUG);
    const systemSource = await runStep('sess-1', [
      { id: 'nu-id', role: 'user', source: { kind: 'system' }, content: [{ type: 'text', text: SAMPLE_DEBUG }] },
    ]);
    assert.equal(textOf(systemSource), SAMPLE_DEBUG);
    const noTextBlock = await runStep('sess-1', [
      { id: 'nu-id', role: 'user', source: { kind: 'user' }, content: [{ type: 'image', url: 'x' }] },
    ]);
    assert.deepEqual(noTextBlock.messages[0].content, [{ type: 'image', url: 'x' }], '无文本块事件原样保留');
    assert.equal(submitCalls, beforeNonUser, '非用户事件不进入生成');
    const afterNonUser = await runStep('sess-1', [userMessage('nu-id', SAMPLE_DEBUG)]);
    assert.notEqual(textOf(afterNonUser), SAMPLE_DEBUG, '非用户事件不消费消息 ID 去重键');

    // 结构异常（缺文本/非数组 content）忽略且不抛错
    const badStructure = await runStep('sess-1', [
      { id: 'bad-struct', role: 'user', source: { kind: 'user' }, content: null },
    ]);
    assert.equal(badStructure.messages[0].content, null, '结构异常消息原样保留');
    const missingNext = await listener({ messages: [userMessage('x', SAMPLE_DEBUG)] });
    assert.equal(missingNext, undefined, '缺 next 回调 fail-open 返回 undefined');

    // 关闭态不消费键
    runtime.setEnabled(false);
    const denied = await runStep('sess-1', [userMessage('deny-key', SAMPLE_DEBUG)]);
    assert.equal(textOf(denied), SAMPLE_DEBUG, '关闭态不改写');
    runtime.setEnabled(true);
    const afterDeny = await runStep('sess-1', [userMessage('deny-key', SAMPLE_DEBUG)]);
    assert.notEqual(textOf(afterDeny), SAMPLE_DEBUG, '关闭态不消费键，恢复后同一消息可处理');

    // 敏感/超长不消费键
    const sensitive = await runStep('sess-1', [userMessage('sens-key', `订单报错 ${SECRET}`)]);
    assert.ok(String(textOf(sensitive)).includes(SECRET), '敏感消息原文不动');
    const afterSensitive = await runStep('sess-1', [userMessage('sens-key', SAMPLE_DEBUG)]);
    assert.notEqual(textOf(afterSensitive), SAMPLE_DEBUG, '敏感拦截不消费键');
    const longText = `帮我排查${'内容'.repeat(runtime.resolvedConfig.values.maxInputChars)}`;
    const overlong = await runStep('sess-1', [userMessage('long-key', longText)]);
    assert.equal(textOf(overlong), longText, '超长消息原文不动');
    const afterLong = await runStep('sess-1', [userMessage('long-key', SAMPLE_DEBUG)]);
    assert.notEqual(textOf(afterLong), SAMPLE_DEBUG, '超长拦截不消费键');

    // 同会话同消息只处理一次；不同会话同文案互不污染
    const firstDup = await runStep('sess-dup-a', [userMessage('dup-key', SAMPLE_WRITING)]);
    assert.notEqual(textOf(firstDup), SAMPLE_WRITING);
    const callsAfterFirst = submitCalls;
    const secondDup = await runStep('sess-dup-a', [userMessage('dup-key', SAMPLE_WRITING)]);
    assert.equal(textOf(secondDup), SAMPLE_WRITING, '同会话同消息第二次不再改写');
    assert.equal(submitCalls, callsAfterFirst, 'pre-step 去重应在 runtime.submit 之前短路');
    const otherSession = await runStep('sess-dup-b', [userMessage('dup-key', SAMPLE_WRITING)]);
    assert.notEqual(textOf(otherSession), SAMPLE_WRITING, '不同会话同文案互不污染');

    // closeSession 清理 pre-step 去重与幂等：同会话同消息可再次处理
    const closed = runtime.closeSession('sess-dup-a');
    assert.ok((closed.preStepDedup ?? 0) >= 1, 'closeSession 应清理并统计 preStepDedup');
    const afterClose = await runStep('sess-dup-a', [userMessage('dup-key', SAMPLE_WRITING)]);
    assert.notEqual(textOf(afterClose), SAMPLE_WRITING, '会话关闭后同消息可再次处理');

    // 无会话标识时使用实例回退键，不与其他挂载实例共享
    const fallbackA = await runStep(undefined, [userMessage('fallback-same', SAMPLE_DEBUG)]);
    assert.notEqual(textOf(fallbackA), SAMPLE_DEBUG);
  } finally {
    runtime.dispose();
    rmSync(dir, { recursive: true, force: true });
  }

  // 第二个挂载实例：同文案同消息 ID 必须可处理（禁止全进程固定 pre-step 键）
  const dir2 = mkdtempSync(join(tmpdir(), 'pe-c06-prestep2-'));
  const host2 = makeEventHost();
  const runtime2 = createPromptEnhancer({
    ctx: host2.ctx as never,
    cwd: process.cwd(),
    stateDir: dir2,
    bindAbstractHost: false,
    layers: { profile: { interaction: { mode: 'auto' } } },
  });
  const report2 = mountRealHost({ ctx: host2.ctx as never, runtime: runtime2, config: runtime2.resolvedConfig, log: () => {} });
  try {
    const listener2 = host2.listeners.get('agent/pre-step');
    assert.ok(listener2);
    const msg = userMessage('fallback-same', SAMPLE_DEBUG);
    const decision = (await listener2(
      { messages: [msg], turn: 1, step: 1 },
      async () => ({ kind: 'enter', messages: [msg] }),
    )) as { messages: any[] };
    assert.notEqual(decision.messages[0].content[0].text, SAMPLE_DEBUG, '第二个挂载实例不得被前一实例的去重键污染');
  } finally {
    runtime2.dispose();
    rmSync(dir2, { recursive: true, force: true });
  }
});

test('C06 SessionStore 保留 20×64 上限且 clearSession 只清目标会话', () => {
  const store = new SessionStore();
  const snapshot = (sessionId: string, turnId: string) => ({
    sessionId,
    turnId,
    tier: 'standard' as const,
    status: 'success' as const,
    originalText: '原文',
    enhancedText: '增强',
    changes: [],
    placeholders: [],
    guard: { passed: true, missingSlots: [], newFacts: [], failures: [] },
    at: new Date().toISOString(),
  });
  for (let i = 0; i < 25; i += 1) store.record(snapshot('s-cap', `t-${i}`) as any);
  assert.equal(store.history('s-cap').length, 20, '单会话快照上限 20');
  assert.equal(store.history('s-cap')[0]!.turnId, 't-5', '超出 20 淘汰最早');

  for (let i = 0; i < 70; i += 1) store.record(snapshot(`s-${i}`, 't-0') as any);
  assert.equal(store.sessionCount(), 64, '会话上限 64');
  assert.equal(store.latest('s-0'), undefined, '最早会话被淘汰');
  assert.ok(store.latest('s-69'), '最新会话保留');

  const removed = store.clearSession('s-69');
  assert.equal(removed, 1, 'clearSession 返回清理条数');
  assert.equal(store.latest('s-69'), undefined);
  assert.ok(store.latest('s-68'), '其他会话不受影响');
  // 清理后继续遵守 20×64 上限
  for (let i = 0; i < 3; i += 1) store.record(snapshot('s-after', `t-${i}`) as any);
  assert.equal(store.history('s-after').length, 3);
  assert.ok(store.sessionCount() <= 64);
});

test('C06 runtime.closeSession 释放快照/previews/幂等且不误伤其他会话', async () => {
  const harness = createHarness({
    profile: { defaultTier: 'standard', interaction: { mode: 'preview' } },
  });
  try {
    const first = await harness.runtime.submit({ text: SAMPLE_DEBUG, sessionId: 'close-a', turnId: 't1' });
    assert.equal(first.result.status, 'preview');
    await harness.runtime.submit({ text: SAMPLE_WRITING, sessionId: 'close-b', turnId: 't1' });
    assert.ok(harness.runtime.latestPreview('close-a'), 'close-a 应有 preview');
    assert.ok(harness.runtime.latestPreview('close-b'), 'close-b 应有 preview');
    assert.ok(harness.runtime.acceptPreview('close-a'), 'accept 后写入幂等键');
    const summary = harness.runtime.closeSession('close-a');
    assert.ok((summary.snapshots ?? 0) >= 1, '应清理快照');
    assert.equal(summary.previews, 1, '应清理 preview');
    assert.equal(summary.idempotency, 1, '应清理幂等键');
    assert.equal(harness.runtime.latestPreview('close-a'), undefined);
    assert.equal(harness.runtime.revert('close-a'), undefined, '关闭后无快照可回退');
    assert.equal(harness.runtime.latestPreview('close-b')?.sessionId, 'close-b', '不得误伤其他会话 preview');
    const internals = harness.runtime as unknown as { store: { history: (id: string) => readonly unknown[] } };
    assert.equal(internals.store.history('close-a').length, 0);
    assert.equal(internals.store.history('close-b').length, 1, '不得误伤其他会话快照');
    const serialized = JSON.stringify(summary);
    assert.equal(serialized.includes(SAMPLE_DEBUG), false, '关闭摘要不含正文');
  } finally {
    harness.cleanup();
  }
});

test('C06 POST /session/close：策略拒绝态仍可 cleanup、0 外连、清 history 与宿主计数且不含正文', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error('不应联网');
  }) as unknown as typeof fetch;
  const env = mountRoute({
    closeSession: () => ({ snapshots: 2, injectDedup: 1 }),
  });
  try {
    const preview = await call(env.server, 'POST', '/preview', {
      text: SAMPLE_DEBUG,
      sessionId: 'route-close-sess',
    });
    assert.equal(preview.body.ok, true);
    const history = await call(env.server, 'GET', '/history');
    const item = history.body.items.find((entry: any) => entry.sessionId === 'route-close-sess');
    assert.ok(item, 'preview 历史条目应带 sessionId');
    assert.ok(item.id);

    // 结构异常统一 invalid_field（路由入口，0 外连/0 生成）
    const badPreviewBody = await call(env.server, 'POST', '/preview', []);
    assert.equal(badPreviewBody.body.ok, false);
    assert.equal(badPreviewBody.body.code, 'invalid_field');
    assert.equal(badPreviewBody.body.field, 'body');
    const badRewriteText = await call(env.server, 'POST', '/rewrite', { text: { bad: true } });
    assert.equal(badRewriteText.body.code, 'invalid_field');
    assert.equal(badRewriteText.body.field, 'text');
    const badStream = await call(env.server, 'POST', '/rewrite/stream', { text: '正常文本', stage: 'oops' });
    const streamErrs = badStream.raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line))
      .filter((event) => event.type === 'error');
    assert.equal(streamErrs.length, 1);
    assert.equal(streamErrs[0].code, 'invalid_field');
    assert.equal(streamErrs[0].field, 'stage');
    assert.equal(badStream.res.writableEnded, true);

    // 策略拒绝态也要允许关闭会话
    env.allow.value = false;
    const deniedPreview = await call(env.server, 'POST', '/preview', { text: SAMPLE_DEBUG });
    assert.equal(deniedPreview.body.ok, false);
    assert.equal(deniedPreview.body.error, 'access_denied');

    const closed = await call(env.server, 'POST', '/session/close', { sessionId: 'route-close-sess' });
    assert.equal(closed.body.ok, true);
    assert.equal(closed.body.closed, true);
    assert.equal(closed.body.sessionId, 'route-close-sess');
    assert.ok((closed.body.cleared.history ?? 0) >= 1, '应清 history 条目');
    assert.equal(closed.body.cleared.snapshots, 2, '应合并宿主清理计数');
    assert.equal(closed.body.cleared.injectDedup, 1);
    const expectedTotal = Object.values(closed.body.cleared as Record<string, number>).reduce((sum, value) => sum + value, 0);
    assert.equal(closed.body.total, expectedTotal, 'total 必须与 cleared 明细同口径');
    assert.equal(closed.raw.includes(SAMPLE_DEBUG), false, '关闭摘要不得含正文');
    assert.deepEqual(env.closed, ['route-close-sess']);

    const historyAfter = await call(env.server, 'GET', '/history');
    assert.equal(
      historyAfter.body.items.some((entry: any) => entry.sessionId === 'route-close-sess'),
      false,
      '关闭后对应 history 条目应清除',
    );
    assert.equal(fetchCalls, 0, '关闭会话 0 外连');

    const badMethod = await call(env.server, 'GET', '/session/close');
    assert.equal(badMethod.status, 405);
    const badBody = await call(env.server, 'POST', '/session/close', []);
    assert.equal(badBody.body.ok, false);
    assert.equal(badBody.body.field, 'body');
    const missingId = await call(env.server, 'POST', '/session/close', { sessionId: '   ' });
    assert.equal(missingId.body.ok, false);
    assert.equal(missingId.body.field, 'sessionId');
  } finally {
    globalThis.fetch = originalFetch;
    env.cleanup();
  }
});

test('C06 /rewrite* 幂等键：同会话 requestId/内容 hash 在途与已完成不二次调用/落库；跨会话独立；128 上限淘汰', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  let handler: (body: any) => Promise<any> = async () => mockJson('这是按补充要求输出的完整规格说明，包含目标、约束、验收标准与交付步骤。');
  globalThis.fetch = (async (_url: string, init?: { body?: string }) => {
    calls += 1;
    const body = JSON.parse(String(init?.body ?? '{}'));
    return handler(body);
  }) as unknown as typeof fetch;
  const env = mountRoute({ profile: { cloud: { enabled: true }, channel: { ownKey: true } } });
  try {
    const saved = await call(env.server, 'POST', '/providers', {
      name: 'P',
      baseURL: 'https://p.example/v1',
      apiKey: 'sk-pppp-12345678',
      model: 'model-p',
    });
    assert.equal(saved.body.ok, true);
    await call(env.server, 'POST', '/providers/active', { id: saved.body.item.id });

    const refineBody = (sessionId: string, requestId?: string, suffix = '') => ({
      stage: 'refine',
      sourceText: '原始需求：实现订单导出功能',
      constraintText: `补充约束：保留分页与权限检查${suffix}`,
      text: '当前规格：订单导出需要分页、权限与审计记录',
      sessionId,
      ...(requestId ? { requestId } : {}),
    });

    // requestId 已完成幂等：第二次不调用模型、不重复落库
    const first = await call(env.server, 'POST', '/rewrite', refineBody('idem-sess', 'req-1'));
    assert.equal(first.body.ok, true, JSON.stringify(first.body).slice(0, 400));
    assert.equal(first.body.persisted, true);
    assert.equal(calls, 1);
    const resultsAfterFirst = await call(env.server, 'GET', '/results');
    assert.equal(resultsAfterFirst.body.total, 1);
    const second = await call(env.server, 'POST', '/rewrite', refineBody('idem-sess', 'req-1'));
    assert.equal(calls, 1, '同会话同 requestId 已完成不得二次调用模型');
    assert.equal(second.body.deduplicated, true);
    assert.equal(second.body.id, first.body.id, '复用原结果');
    const resultsAfterSecond = await call(env.server, 'GET', '/results');
    assert.equal(resultsAfterSecond.body.total, 1, '不得重复落库');

    // 同会话内容 hash 幂等（无 requestId）
    const hash1 = await call(env.server, 'POST', '/rewrite', refineBody('idem-hash-sess'));
    assert.equal(hash1.body.ok, true);
    const callsAfterHash1 = calls;
    const resultsAfterHash1 = (await call(env.server, 'GET', '/results')).body.total;
    const hash2 = await call(env.server, 'POST', '/rewrite', refineBody('idem-hash-sess'));
    assert.equal(calls, callsAfterHash1, '同会话同内容 hash 已完成不得二次调用');
    assert.equal(hash2.body.deduplicated, true);
    assert.equal((await call(env.server, 'GET', '/results')).body.total, resultsAfterHash1, '不得重复落库');
    const otherSession = await call(env.server, 'POST', '/rewrite', refineBody('idem-hash-other'));
    assert.equal(otherSession.body.ok, true);
    assert.equal(calls, callsAfterHash1 + 1, '不同会话同内容互不命中幂等');

    // 在途重复：两个并发同 requestId 只调用一次模型
    let release!: (value: any) => void;
    const gate = new Promise<any>((resolve) => {
      release = resolve;
    });
    handler = async () => gate;
    const callsBeforeInflight = calls;
    const p1 = call(env.server, 'POST', '/rewrite', refineBody('inflight-sess', 'inflight-1'));
    const p2 = call(env.server, 'POST', '/rewrite', refineBody('inflight-sess', 'inflight-1'));
    await waitFor(() => calls === callsBeforeInflight + 1);
    release(mockJson('这是按补充要求输出的完整规格说明，包含目标、约束、验收标准与交付步骤。'));
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(calls, callsBeforeInflight + 1, '同会话同 requestId 在途不得二次调用模型');
    assert.equal(r1.body.ok, true);
    assert.equal(r2.body.deduplicated, true);
    assert.equal(r1.body.id, r2.body.id);
    const resultsAfterInflight = (await call(env.server, 'GET', '/results')).body.total;
    assert.equal(resultsAfterInflight, resultsAfterHash1 + 2, '在途合并只落库一次（另含异会话那条）');

    // 128 条完成后淘汰最早条目
    handler = async () => mockJson('短');
    const callsBeforeEviction = calls;
    for (let i = 0; i < 129; i += 1) {
      const res = await call(env.server, 'POST', '/rewrite', {
        stage: 'raw',
        text: `第 ${i} 条独立请求内容`,
        sessionId: 'evict-sess',
        requestId: `evict-${i}`,
      });
      assert.equal(res.body.ok, true, `evict ${i}`);
    }
    assert.equal(calls, callsBeforeEviction + 129);
    const evicted = await call(env.server, 'POST', '/rewrite', {
      stage: 'raw',
      text: '第 0 条独立请求内容',
      sessionId: 'evict-sess',
      requestId: 'evict-0',
    });
    assert.equal(evicted.body.ok, true);
    assert.equal(evicted.body.deduplicated, undefined, '最早条目被淘汰后应重新执行而不是命中缓存');
    assert.equal(calls, callsBeforeEviction + 130, '128 上限淘汰最早的已完成幂等条目');
  } finally {
    globalThis.fetch = originalFetch;
    env.cleanup();
  }
});

test('C06 迟到响应不落库：被同会话新请求替代与 closeSession 后的旧响应均为 stale', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  const pending: Array<(value: any) => void> = [];
  let mode: 'defer' | 'immediate' = 'defer';
  const immediateText = '这是按补充要求输出的完整规格说明，包含目标、约束、验收标准与交付步骤。';
  globalThis.fetch = (async (_url: string, init?: { body?: string }) => {
    calls += 1;
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (mode === 'immediate') return mockJson(immediateText);
    return await new Promise<any>((resolve) => {
      pending.push((text: string) => resolve(mockJson(text)));
    });
  }) as unknown as typeof fetch;
  const env = mountRoute({ profile: { cloud: { enabled: true }, channel: { ownKey: true } } });
  try {
    const saved = await call(env.server, 'POST', '/providers', {
      name: 'P',
      baseURL: 'https://p.example/v1',
      apiKey: 'sk-pppp-12345678',
      model: 'model-p',
    });
    assert.equal(saved.body.ok, true);
    await call(env.server, 'POST', '/providers/active', { id: saved.body.item.id });

    const bodyFor = (sessionId: string, requestId: string, suffix: string) => ({
      stage: 'refine',
      sourceText: '原始需求：实现订单导出功能',
      constraintText: `补充约束：保留分页与权限检查 ${suffix}`,
      text: '当前规格：订单导出需要分页、权限与审计记录',
      sessionId,
      requestId,
    });

    // 场景 A：同会话新请求替代旧请求，旧响应迟到返回 stale 且不落库
    mode = 'defer';
    calls = 0;
    const pOld = call(env.server, 'POST', '/rewrite', bodyFor('late-replace', 'old-1', 'OLD'));
    await waitFor(() => calls === 1);
    mode = 'immediate';
    const pNew = await call(env.server, 'POST', '/rewrite', bodyFor('late-replace', 'new-1', 'NEW'));
    assert.equal(pNew.body.ok, true);
    assert.equal(pNew.body.persisted, true);
    const resultsAfterNew = await call(env.server, 'GET', '/results');
    assert.equal(resultsAfterNew.body.total, 1);
    const stateBeforeOld = await call(env.server, 'GET', '/state');

    pending.shift()!('迟到的旧响应内容 OLD_MARKER');
    const oldRes = await pOld;
    assert.equal(oldRes.body.stale, true, '被替代的旧请求应标记 stale');
    assert.equal(oldRes.body.ok, false);
    const resultsAfterOld = await call(env.server, 'GET', '/results');
    assert.equal(resultsAfterOld.body.total, 1, '迟到响应不得落库');
    assert.equal(
      resultsAfterOld.body.items.some((item: any) => String(item.text ?? '').includes('OLD_MARKER')),
      false,
    );
    const stateAfterOld = await call(env.server, 'GET', '/state');
    assert.deepEqual(stateAfterOld.body.lastRewrite, stateBeforeOld.body.lastRewrite, '迟到响应不得更新 lastRewrite');
    assert.deepEqual(stateAfterOld.body.lastFailure, stateBeforeOld.body.lastFailure, '迟到响应不得更新 lastFailure');

    // 场景 B：closeSession 后旧请求迟到，同样 stale 且不落库
    mode = 'defer';
    const callsBeforeClose = calls;
    const pClosing = call(env.server, 'POST', '/rewrite', bodyFor('late-close', 'closing-1', 'CLOSE'));
    await waitFor(() => calls === callsBeforeClose + 1);
    const closed = await call(env.server, 'POST', '/session/close', { sessionId: 'late-close' });
    assert.equal(closed.body.ok, true);
    assert.ok((closed.body.cleared.rewriteRequests ?? 0) >= 1, '关闭时应统计在途请求');
    assert.ok((closed.body.cleared.rewriteIdempotency ?? 0) >= 1, '关闭时应统计幂等条目');
    const stateBeforeCloseResolve = await call(env.server, 'GET', '/state');
    pending.shift()!('关闭后迟到响应 CLOSE_MARKER');
    const closingRes = await pClosing;
    assert.equal(closingRes.body.stale, true, 'closeSession 后迟到的旧响应应标记 stale');
    const resultsAfterClose = await call(env.server, 'GET', '/results');
    assert.equal(resultsAfterClose.body.total, 1, '关闭后迟到响应不得落库');
    assert.equal(
      resultsAfterClose.body.items.some((item: any) => String(item.text ?? '').includes('CLOSE_MARKER')),
      false,
    );
    const stateAfterClose = await call(env.server, 'GET', '/state');
    assert.deepEqual(stateAfterClose.body.lastRewrite, stateBeforeCloseResolve.body.lastRewrite);
    assert.deepEqual(stateAfterClose.body.lastFailure, stateBeforeCloseResolve.body.lastFailure);
  } finally {
    globalThis.fetch = originalFetch;
    env.cleanup();
  }
});

test('C06 client 源码：窗口内存 sessionId、请求携带、pagehide keepalive 关闭、不写 localStorage', () => {
  const source = readFileSync(join(process.cwd(), 'client', 'index.js'), 'utf8');
  assert.match(source, /const WINDOW_SESSION_ID = `pe-\$\{Date\.now\(\)/);
  const sessionBlock = source.slice(source.indexOf('const WINDOW_SESSION_ID'), source.indexOf('const MIN_W'));
  assert.equal(sessionBlock.includes('localStorage'), false, 'sessionId 只存内存，不写 localStorage');
  assert.match(source, /body: JSON\.stringify\(\{ text: value, sessionId: WINDOW_SESSION_ID \}\)/);
  assert.match(source, /sessionId: WINDOW_SESSION_ID,\r?\n\s+\};/);
  assert.match(source, /fetch\(`\$\{API\}\/preview`[\s\S]{0,600}sessionId: WINDOW_SESSION_ID/);
  assert.match(source, /window\.addEventListener\('pagehide', onPageHide\)/);
  assert.match(source, /fetch\(`\$\{API\}\/session\/close`[\s\S]{0,400}keepalive: true/);
  assert.equal(source.includes("localStorage.setItem('pe-session"), false);
});