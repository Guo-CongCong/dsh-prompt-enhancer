import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { resolveConfig } from '../src/config.js';
import { computeAccessPolicy } from '../src/core/access-policy.js';
import { runPipeline } from '../src/core/pipeline.js';
import {
  RETENTION_LAYERS,
  diagnosticErrorCategory,
  projectIdForCwd,
  sanitizeDiagnosticText,
} from '../src/core/retention.js';
import { mountPreviewRoute, PREVIEW_ROUTE_PREFIX } from '../src/host/preview-route.js';
import { mountRealHost } from '../src/host/real-host.js';
import {
  appendResult,
  queryResultSummaries,
  readResultRecords,
  RESULT_TEXT_LIMIT,
} from '../src/host/results-store.js';
import { createPromptEnhancer } from '../src/plugin.js';
import { createHarness, SAMPLE_DEBUG, SAMPLE_WRITING } from './helpers.js';

const STATS = {
  steps: 0,
  injected: 0,
  skipped: 0,
  repeats: 0,
  injectSkips: {},
  lastReason: '',
  updatedAt: '',
};
const SECRET = 'sk-c07sentinel123456789';
const SENTINEL_PREVIEW = 'SENTINEL_C07_PREVIEW_正文';
const SENTINEL_REWRITE = 'SENTINEL_C07_REWRITE_正文';
const SENTINEL_HOST = 'SENTINEL_C07_HOST_正文';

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
  const pathname = new URL(url, 'http://127.0.0.1').pathname;
  const handler = server.routes.get(pathname);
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

function streamEvents(raw: string): Array<Record<string, any>> {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && line.startsWith('{'))
    .map((line) => JSON.parse(line) as Record<string, any>);
}

function mockJson(content: string) {
  const payload = { choices: [{ message: { content } }] };
  const sse = `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`;
  return {
    ok: true,
    status: 200,
    body: Readable.toWeb(Readable.from([Buffer.from(sse, 'utf8')])),
    headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'application/json' : null) },
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

function listFiles(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}

function scanDirFor(dir: string, needles: string[]): string[] {
  const hits: string[] = [];
  for (const name of listFiles(dir)) {
    let raw = '';
    try {
      raw = readFileSync(join(dir, name), 'utf8');
    } catch {
      continue;
    }
    for (const needle of needles) {
      if (needle.length > 0 && raw.includes(needle)) hits.push(`${name}:${needle}`);
    }
  }
  return hits;
}

interface RouteEnv {
  server: ReturnType<typeof makeWebServer>;
  config: ReturnType<typeof resolveConfig>;
  dir: string;
  allow: { value: boolean };
  trace: ReturnType<typeof createPromptEnhancer>['traceRegistry'];
  state: { hostSessionId: string | null };
  cleanup: () => void;
}

function mountRoute(options: {
  profile?: Record<string, unknown>;
  trace?: ReturnType<typeof createPromptEnhancer>['traceRegistry'];
  allowValue?: boolean;
  stateDir?: string;
  invalidateCaches?: (reason: string, scope?: { sessionId?: string; projectId?: string }) => void;
} = {}): RouteEnv {
  const dir = options.stateDir ?? mkdtempSync(join(tmpdir(), 'pe-c07-route-'));
  const owned = !options.stateDir;
  const previousState = process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const config = resolveConfig({
    profile: (options.profile ?? {
      cloud: { enabled: true },
      channel: { hostModel: true, ownKey: true },
      telemetry: { enabled: true },
    }) as never,
  });
  const server = makeWebServer();
  const allow = { value: options.allowValue ?? true };
  const trace = options.trace ?? createPromptEnhancer({
    ctx: { get: () => undefined } as never,
    cwd: process.cwd(),
    stateDir: dir,
    bindAbstractHost: false,
    layers: { profile: { cloud: { enabled: true }, channel: { hostModel: true } } },
  }).traceRegistry;
  const state = { hostSessionId: null as string | null };
  const report = mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config,
    stateDir: dir,
    snapshot: () => STATS,
    trace,
    hostSessionId: () => state.hostSessionId,
    fallbackHostSessionId: () => 'fallback-host',
    invalidateCaches: options.invalidateCaches,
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
  });
  assert.equal(report.mounted, true);
  return {
    server,
    config,
    dir,
    allow,
    trace,
    state,
    cleanup: () => {
      report.dispose?.();
      trace.clearAll();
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

function userMessage(id: string, text: string) {
  return { id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] };
}

function messageText(message: any): string {
  const content = Array.isArray(message?.content) ? message.content : [];
  return content.map((part: any) => String(part?.text ?? '')).join('');
}

test('C07 /retention 清单与首次使用说明：拒绝态仍只读放行，0 模型/0 外连/0 写盘', async () => {
  const env = mountRoute({ allowValue: false });
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error('retention 不得外连');
  }) as unknown as typeof fetch;
  try {
    const retention = await call(env.server, 'GET', '/retention');
    assert.equal(retention.status, 200);
    assert.equal(retention.body.ok, true);
    assert.equal(Array.isArray(retention.body.layers), true);
    assert.equal(retention.body.layers.length, 10);
    assert.equal(retention.body.layers.length, RETENTION_LAYERS.length);
    const ids = retention.body.layers.map((layer: any) => layer.id).sort();
    assert.deepEqual(ids, [
      'audit',
      'client.versions',
      'cloudCache',
      'diagnostics',
      'feedback',
      'history',
      'idempotency',
      'results',
      'serviceConfig',
      'session',
    ]);
    for (const layer of retention.body.layers) {
      assert.equal(typeof layer.name, 'string');
      assert.equal(typeof layer.location, 'string');
      assert.equal(typeof layer.scope, 'string');
      assert.equal(typeof layer.textBearing, 'boolean');
      assert.equal(typeof layer.limit, 'string');
      assert.equal(typeof layer.control, 'string');
      assert.equal(typeof layer.controlKey, 'string');
      assert.equal(typeof layer.clearVia, 'string');
      assert.equal(typeof layer.clearOwner, 'string');
    }
    assert.ok(String(retention.body.firstUseNotice).includes('首次使用说明'));
    assert.ok(String(retention.body.notice).length > 20);
    assert.ok(Array.isArray(retention.body.clearSummary));
    assert.equal(retention.body.persistenceEnabled, true);

    // 拒绝态 /session/trace 仍放行，只做参数校验与内存登记
    const bad = await call(env.server, 'POST', '/session/trace', { sessionId: 'win-bad', trace: 'yes' });
    assert.equal(bad.body.ok, false);
    assert.equal(bad.body.code, 'invalid_field');
    assert.equal(bad.body.field, 'trace');
    const empty = await call(env.server, 'POST', '/session/trace', { sessionId: '  ', trace: true });
    assert.equal(empty.body.field, 'sessionId');
    const unbound = await call(env.server, 'POST', '/session/trace', { sessionId: 'win-unbound', trace: true });
    assert.equal(unbound.body.ok, true);
    assert.equal(unbound.body.trace, true);
    assert.equal(unbound.body.hostBound, false, '未知宿主时不得虚报已绑定');
    assert.equal(unbound.body.hostSessionId, null);
    const stateUnbound = await call(env.server, 'GET', '/state?sessionId=win-unbound');
    assert.equal(stateUnbound.body.trace.enabled, true);
    assert.equal(stateUnbound.body.trace.hostBound, false);
    assert.equal(fetchCalls, 0);
    assert.deepEqual(listFiles(env.dir), [], '只读入口不得写盘');
  } finally {
    globalThis.fetch = originalFetch;
    env.cleanup();
  }
});

test('C07 A-67 宿主桥接：真实 /state.hostSessionId 驱动 submit/pre-step/inject trace、未绑定/自动延伸/多窗口/显式重绑/close', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-c07-host-'));
  const projectCwd = mkdtempSync(join(tmpdir(), 'pe-c07-cwd-'));
  const server = makeWebServer();
  const host = makeEventHost({ webServer: server });
  const logs: string[] = [];
  let llmCalls = 0;
  const runtime = createPromptEnhancer({
    ctx: host.ctx as never,
    cwd: projectCwd,
    stateDir: dir,
    bindAbstractHost: false,
    logger: { info: (line: string) => logs.push(line) } as never,
    llm: {
      complete: async () => {
        llmCalls += 1;
        return { text: `你是一名资深工程师。\n\n${SAMPLE_WRITING}\n\n先给结论。` };
      },
    },
    layers: {
      profile: {
        interaction: { mode: 'auto' },
        cloud: { enabled: true },
        channel: { hostModel: true },
      },
    },
  });
  const report = mountRealHost({
    ctx: host.ctx as never,
    runtime,
    config: runtime.resolvedConfig,
    stateDir: dir,
    probeDir: dir,
    log: (line: string) => logs.push(line),
  });
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error('trace 不授予外连');
  }) as unknown as typeof fetch;
  try {
    assert.equal(report.preStep, true);
    const state0 = await call(server, 'GET', '/state');
    assert.equal(state0.body.ok, true);
    assert.match(String(state0.body.projectId), /^[0-9a-f]{16}$/);
    assert.notEqual(state0.body.projectId, projectCwd.replace(/\\/g, '/'));
    assert.equal(state0.body.hostSessionId, null, '未观测到宿主前 hostSessionId 为 null');

    // 未绑定窗口：只绑窗口 id，hostBound:false
    const winA = 'window-c07-AAA';
    const traceA = await call(server, 'POST', '/session/trace', { sessionId: winA, trace: true });
    assert.equal(traceA.body.ok, true);
    assert.equal(traceA.body.hostBound, false);
    assert.equal(traceA.body.hostSessionId, null);

    const preStep = host.listeners.get('agent/pre-step');
    const inbox = host.listeners.get('agent/inbox/inserted');
    assert.ok(preStep);
    assert.ok(inbox);
    const runStep = async (payload: any, messages: any[]) => {
      const next = async () => ({ kind: 'enter', messages });
      return (await preStep(payload, next)) as { kind?: string; messages: any[] };
    };

    // 真实宿主 pre-step 观测到 host-2a：唯一 trace 窗口绑定为空 → 自动延伸，/state.hostSessionId 更新
    const stepA = await runStep(
      { turn: 1, step: 1, sessionId: 'host-2a', messages: [userMessage('u-1', SAMPLE_WRITING)] },
      [userMessage('u-1', SAMPLE_WRITING)],
    );
    assert.equal(stepA.kind, 'enter');
    assert.equal(llmCalls, 1, 'trace 不改变授权，已授权路径正常增强');
    const stateA = await call(server, 'GET', '/state');
    assert.equal(stateA.body.hostSessionId, 'host-2a');
    assert.notEqual(stateA.body.hostSessionId, winA, '窗口 id 与宿主 session 不得人工相同');
    assert.equal(runtime.traceRegistry.isTraced('host-2a'), true);
    assert.equal(runtime.traceRegistry.isTraced(winA), true);
    const stateWinA = await call(server, 'GET', `/state?sessionId=${encodeURIComponent(winA)}`);
    assert.equal(stateWinA.body.trace.enabled, true);
    assert.equal(stateWinA.body.trace.hostBound, true);
    assert.equal(stateWinA.body.trace.hostSessionId, 'host-2a');

    // host submit：使用 /state.hostSessionId 的宿主 sessionId 提交，不写 SessionStore/audit/idempotency
    const out = await runtime.submit({
      text: `${SENTINEL_HOST} ${SAMPLE_WRITING}`,
      sessionId: stateA.body.hostSessionId,
      turnId: 'trace-submit-1',
      apply: true,
    });
    assert.equal(out.applied, true);
    assert.equal(llmCalls, 2);
    assert.equal(runtime.lastSnapshot(), undefined, 'trace 宿主提交不写 SessionStore');
    assert.equal(existsSync(join(dir, 'audit.jsonl')), false);
    assert.equal(existsSync(join(dir, 'idempotency.json')), false);

    // pre-step trace：使用宿主 sessionId，不写正文/快照
    const stepB = await runStep(
      {
        turn: 2,
        step: 1,
        sessionId: 'host-2a',
        messages: [userMessage('u-2', `${SENTINEL_HOST} ${SECRET}`)],
      },
      [userMessage('u-2', `${SENTINEL_HOST} ${SECRET}`)],
    );
    assert.equal(stepB.kind, 'enter');
    assert.equal(runtime.lastSnapshot(), undefined);

    // inject trace：使用宿主 sessionId，仍注入 notice，但不消费消息/内容去重
    runtime.resolvedConfig.values.interactionMode = 'inject';
    const injected: unknown[] = [];
    const agent = { inject: (notice: unknown) => injected.push(notice) };
    const msg = userMessage('inject-1', SAMPLE_WRITING);
    inbox.call(host.ctx, { sessionId: 'host-2a', agent, message: msg });
    inbox.call(host.ctx, { sessionId: 'host-2a', agent, message: msg });
    assert.equal(injected.length, 2, 'trace 注入不消费去重，同消息再次仍注入');
    runtime.resolvedConfig.values.interactionMode = 'auto';

    // 宿主 session 变化：单窗口已显式/自动绑定旧非 fallback → 不自动扩展
    await runStep({ turn: 3, step: 1, sessionId: 'host-2b', messages: [] }, []);
    const stateB = await call(server, 'GET', '/state');
    assert.equal(stateB.body.hostSessionId, 'host-2b');
    assert.equal(runtime.traceRegistry.isTraced('host-2b'), false, '旧绑定不是 fallback，不自动扩围');
    assert.equal(runtime.traceRegistry.isTraced('host-2a'), true);

    // 客户端按 /state.hostSessionId 显式重绑：新宿主生效，旧宿主释放
    const rebound = await call(server, 'POST', '/session/trace', {
      sessionId: winA,
      trace: true,
      hostSessionId: stateB.body.hostSessionId,
    });
    assert.equal(rebound.body.ok, true);
    assert.equal(rebound.body.hostBound, true);
    assert.equal(rebound.body.hostSessionId, 'host-2b');
    assert.equal(runtime.traceRegistry.isTraced('host-2b'), true);
    assert.equal(runtime.traceRegistry.isTraced('host-2a'), false);

    // trace 期间读取 /state?source=client 不写 client-probe
    await call(server, 'GET', `/state?source=client&sessionId=${encodeURIComponent(winA)}`);
    assert.equal(existsSync(join(dir, 'client-probe.json')), false);
    const hist = await call(server, 'GET', `/history?sessionId=${encodeURIComponent(winA)}`);
    assert.equal(hist.body.trace, true);

    // 关闭窗口一并清理窗口/宿主 trace 与映射
    const closed = await call(server, 'POST', '/session/close', { sessionId: winA });
    assert.equal(closed.body.ok, true);
    assert.equal(closed.body.cleared.trace, 1);
    assert.equal(runtime.traceRegistry.isTraced('host-2b'), false);
    assert.equal(runtime.traceRegistry.isTraced(winA), false);
    const stateClosed = await call(server, 'GET', `/state?sessionId=${encodeURIComponent(winA)}`);
    assert.equal(stateClosed.body.trace.enabled, false);

    // fallback 绑定 → 新宿主观测自动延伸
    await runStep({ turn: 4, step: 1, messages: [] }, []);
    const stateFallback = await call(server, 'GET', '/state');
    assert.match(String(stateFallback.body.hostSessionId), /^session-/);
    const winFallback = 'window-c07-fallback';
    const traceFallback = await call(server, 'POST', '/session/trace', { sessionId: winFallback, trace: true });
    assert.equal(traceFallback.body.hostBound, true, '绑定当前 fallback');
    assert.equal(traceFallback.body.hostSessionId, stateFallback.body.hostSessionId);
    await runStep(
      { turn: 5, step: 1, sessionId: 'host-3', messages: [userMessage('u-5', SAMPLE_WRITING)] },
      [userMessage('u-5', SAMPLE_WRITING)],
    );
    assert.equal(runtime.traceRegistry.isTraced('host-3'), true, '绑定等于旧 fallback 时自动延伸到新宿主');
    assert.equal((await call(server, 'GET', '/state')).body.hostSessionId, 'host-3');
    await call(server, 'POST', '/session/close', { sessionId: winFallback });

    // 多窗口 trace：不自动扩展
    await call(server, 'POST', '/session/trace', { sessionId: 'win-m1', trace: true, hostSessionId: 'host-m1' });
    await call(server, 'POST', '/session/trace', { sessionId: 'win-m2', trace: true, hostSessionId: 'host-m2' });
    await runStep(
      { turn: 6, step: 1, sessionId: 'host-new', messages: [] },
      [],
    );
    assert.equal(runtime.traceRegistry.isTraced('host-new'), false, '多 trace 窗口不自动扩展');
    const closedM1 = await call(server, 'POST', '/session/close', { sessionId: 'win-m1' });
    assert.ok((closedM1.body.cleared.trace ?? 0) >= 1);
    assert.equal(runtime.traceRegistry.isTraced('host-m1'), false);
    assert.equal(runtime.traceRegistry.isTraced('host-m2'), true);
    await call(server, 'POST', '/session/close', { sessionId: 'win-m2' });
    assert.equal(runtime.traceRegistry.isTraced('host-m2'), false);

    // 全目录扫描：诊断仅计数分类，不含哨兵/sk-/项目绝对路径
    const hits = scanDirFor(dir, [SENTINEL_HOST, SENTINEL_REWRITE, SECRET, projectCwd, projectCwd.replace(/\\/g, '/')]);
    assert.deepEqual(hits, [], `诊断/状态目录不得出现正文、密钥或真实路径: ${hits.join(',')}`);
    assert.equal(existsSync(join(dir, 'results.jsonl')), false);
    assert.equal(existsSync(join(dir, 'feedback.jsonl')), false);
    assert.equal(existsSync(join(dir, 'audit.jsonl')), false);
    assert.equal(existsSync(join(dir, 'idempotency.json')), false);
    assert.equal(fetchCalls, 0, 'trace 不授予外连');
  } finally {
    globalThis.fetch = originalFetch;
    runtime.dispose();
    rmSync(dir, { recursive: true, force: true });
    rmSync(projectCwd, { recursive: true, force: true });
  }
});

test('C07 四入口 trace + 反馈 + 失败：逐层 0 新增，客户端探针/幂等/结果/历史均不落地，close 清理', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  let failMode = false;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    if (failMode) throw new Error(`upstream failed ${SECRET}`);
    return mockJson('你是一名资深工程师。\n\n这是按补充要求输出的完整规格说明，包含目标、约束、验收标准与交付步骤。');
  }) as unknown as typeof fetch;
  const env = mountRoute({
    profile: {
      cloud: { enabled: true },
      channel: { hostModel: true, ownKey: true, fallback: 'error' },
      telemetry: { enabled: true },
      persistence: { enabled: true },
    },
  });
  try {
    const saved = await call(env.server, 'POST', '/providers', {
      name: 'P',
      baseURL: 'https://p-c07.example/v1',
      apiKey: 'sk-provider-c07-four-12345678',
      model: 'model-p',
    });
    assert.equal(saved.body.ok, true);
    await call(env.server, 'POST', '/providers/active', { id: saved.body.item.id });
    const baselineFiles = listFiles(env.dir);
    assert.deepEqual(baselineFiles, ['providers.json']);

    const W = 'window-c07-four';
    const H = 'host-c07-four';
    const traced = await call(env.server, 'POST', '/session/trace', { sessionId: W, trace: true, hostSessionId: H });
    assert.equal(traced.body.hostBound, true);

    // /preview：成功路径 + 含 sk- 的敏感输入路径
    const preview = await call(env.server, 'POST', '/preview', {
      text: `${SENTINEL_PREVIEW} ${SAMPLE_DEBUG}`,
      sessionId: W,
    });
    assert.equal(preview.body.ok, true);
    assert.equal(preview.body.trace, true);
    const previewSecret = await call(env.server, 'POST', '/preview', {
      text: `${SENTINEL_PREVIEW} ${SECRET}`,
      sessionId: W,
    });
    assert.equal(previewSecret.body.ok, false);

    // /constraints
    const constraints = await call(env.server, 'POST', '/constraints', {
      text: `${SENTINEL_PREVIEW} 需要保留登录态与审计日志`,
      sessionId: W,
    });
    assert.equal(constraints.body.ok, true);
    assert.equal(constraints.body.persisted, false);
    assert.equal(constraints.body.persistError, 'trace');

    // /feedback 与 /state?source=client 均不落盘
    const feedback = await call(env.server, 'POST', '/feedback', { verdict: 'up', sessionId: W, id: 'pv-x' });
    assert.equal(feedback.body.ok, true);
    assert.equal(feedback.body.skipped, true);
    const probeState = await call(env.server, 'GET', `/state?source=client&sessionId=${encodeURIComponent(W)}`);
    assert.equal(probeState.body.trace.enabled, true);

    const refineBody = (sessionId: string, text: string) => ({
      stage: 'refine',
      sourceText: '原始需求：实现订单导出功能',
      constraintText: `补充约束：保留分页与权限检查 ${SENTINEL_REWRITE}`,
      text,
      sessionId,
      requestId: `req-${sessionId}-${text.length}`,
    });

    // /rewrite（窗口 sessionId）：生成成功但 persisted:false，不写 results/idem
    const rw = await call(env.server, 'POST', '/rewrite', refineBody(W, `${SENTINEL_REWRITE} 当前规格：分页`));
    assert.equal(rw.body.ok, true, JSON.stringify(rw.body).slice(0, 400));
    assert.equal(rw.body.persisted, false);
    assert.equal(rw.body.persistError, 'trace');
    assert.ok(String(rw.body.text ?? '').length > 0, 'trace 仍返回本次生成文本');

    // /rewrite/stream（宿主 sessionId）：仍走 done 事件，顶层不带落盘
    const stream = await call(
      env.server,
      'POST',
      '/rewrite/stream',
      refineBody(H, `${SENTINEL_REWRITE} 当前规格：审计`),
    );
    const events = streamEvents(stream.raw);
    const done = events.find((event) => event.type === 'done');
    assert.ok(done, '流式应发出 done');
    assert.equal(done!.payload.persisted, false);
    assert.equal(done!.payload.persistError, 'trace', JSON.stringify(done!.payload).slice(0, 500));
    assert.ok(String(done!.payload.text ?? '').length > 0);

    // 失败路径：trace 同样不落结果
    failMode = true;
    const failed = await call(env.server, 'POST', '/rewrite', refineBody(W, `${SENTINEL_REWRITE} 当前规格：失败`));
    assert.equal(failed.body.ok, false);
    failMode = false;

    // 逐层 0 新增（允许 model-health 等只含分类计数的诊断文件）
    assert.ok(listFiles(env.dir).includes('providers.json'));
    for (const forbidden of ['results.jsonl', 'feedback.jsonl', 'audit.jsonl', 'idempotency.json', 'client-probe.json']) {
      assert.equal(existsSync(join(env.dir, forbidden)), false, `${forbidden} 不得生成`);
    }
    const results = await call(env.server, 'GET', `/results?sessionId=${encodeURIComponent(W)}`);
    assert.equal(results.body.items.length, 0);
    assert.equal(results.body.trace, true);
    const history = await call(env.server, 'GET', `/history?sessionId=${encodeURIComponent(W)}`);
    assert.equal(history.body.items.length, 0);
    const hits = scanDirFor(env.dir, [SENTINEL_PREVIEW, SENTINEL_REWRITE, SECRET, env.dir]);
    assert.deepEqual(hits, []);

    // 取消：abort 后同样无结果；close 清理 trace
    const closed = await call(env.server, 'POST', '/session/close', { sessionId: W });
    assert.equal(closed.body.ok, true);
    assert.ok((closed.body.cleared.trace ?? 0) >= 1);
    assert.equal(env.trace.isTraced(H), false);
    assert.equal(env.trace.isTraced(W), false);
    assert.equal(listFiles(env.dir).includes('results.jsonl'), false);
    // 成功/流式及失败重试均走本地 stub，无真实外连
    assert.ok(fetchCalls >= 3, `expected >=3 stub fetches, got ${fetchCalls}`);
  } finally {
    globalThis.fetch = originalFetch;
    env.cleanup();
  }
});

test('C07 persistence.enabled=false：服务端全部正文层停写，audit 仍由 telemetry.enabled 控制', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => mockJson('你是一名资深工程师。\n\n这是按补充要求输出的完整规格说明，包含目标、约束与验收标准。')) as unknown as typeof fetch;
  const env = mountRoute({
    profile: {
      persistence: { enabled: false },
      telemetry: { enabled: true },
      cloud: { enabled: true },
      channel: { hostModel: true, ownKey: true },
    },
  });
  try {
    const saved = await call(env.server, 'POST', '/providers', {
      name: 'P',
      baseURL: 'https://p-c07-persist.example/v1',
      apiKey: 'sk-test-provider-c07-persist-12345678',
      model: 'model-p',
    });
    await call(env.server, 'POST', '/providers/active', { id: saved.body.item.id });
    const W = 'window-persist-off';
    const prev = await call(env.server, 'POST', '/preview', { text: `${SENTINEL_PREVIEW} 正常输入`, sessionId: W });
    assert.equal(prev.body.ok, true);
    assert.equal(prev.body.persisted, false);
    assert.equal(prev.body.persistError, 'persistence_disabled');
    const cons = await call(env.server, 'POST', '/constraints', {
      text: `${SENTINEL_PREVIEW} 需要保留登录态与审计日志`,
      sessionId: W,
    });
    assert.equal(cons.body.ok, true);
    assert.equal(cons.body.persisted, false);
    assert.equal(cons.body.persistError, 'persistence_disabled');
    const rw = await call(env.server, 'POST', '/rewrite', {
      stage: 'refine',
      sourceText: '原始需求：实现订单导出功能',
      constraintText: `补充约束：保留分页与权限检查 ${SENTINEL_REWRITE}`,
      text: `${SENTINEL_REWRITE} 当前规格：分页`,
      sessionId: W,
      requestId: 'req-persist-off',
    });
    assert.equal(rw.body.ok, true);
    assert.equal(rw.body.persisted, false);
    assert.equal(rw.body.persistError, 'persistence_disabled');
    const fb = await call(env.server, 'POST', '/feedback', { verdict: 'up', sessionId: W });
    assert.equal(fb.body.skipped, true);
    await call(env.server, 'GET', `/state?source=client&sessionId=${encodeURIComponent(W)}`);
    const hist = await call(env.server, 'GET', `/history?sessionId=${encodeURIComponent(W)}`);
    assert.equal(hist.body.items.length, 0);
    assert.ok(listFiles(env.dir).includes('providers.json'));
    for (const forbidden of ['results.jsonl', 'feedback.jsonl', 'audit.jsonl', 'idempotency.json', 'client-probe.json']) {
      assert.equal(existsSync(join(env.dir, forbidden)), false, `${forbidden} 不得生成`);
    }
    const hits = scanDirFor(env.dir, [SENTINEL_PREVIEW, SENTINEL_REWRITE, SECRET]);
    assert.deepEqual(hits, []);
  } finally {
    globalThis.fetch = originalFetch;
    env.cleanup();
  }

  // 宿主 submit 路径：persistence=false 不写 SessionStore/idempotency，但 audit 仍按 telemetry.enabled 写
  let llmCalls = 0;
  const harness = createHarness({
    profile: {
      persistence: { enabled: false },
      telemetry: { enabled: true },
      cloud: { enabled: true, retry: 0 },
      channel: { hostModel: true },
      interaction: { mode: 'auto' },
    },
    llm: {
      complete: async () => {
        llmCalls += 1;
        return { text: `你是一名资深工程师。\n\n${SAMPLE_WRITING}\n\n先给结论。` };
      },
    },
  });
  try {
    const out = await harness.runtime.submit({
      text: `${SENTINEL_HOST} ${SAMPLE_WRITING}`,
      sessionId: 'persist-off-host',
      turnId: 't-off',
      apply: true,
    });
    assert.equal(out.applied, true);
    assert.equal(llmCalls, 1);
    assert.equal(harness.runtime.lastSnapshot(), undefined);
    assert.equal(existsSync(join(harness.stateDir, 'audit.jsonl')), true, 'audit 仍由 telemetry.enabled 控制');
    const audit = readFileSync(join(harness.stateDir, 'audit.jsonl'), 'utf8');
    assert.equal(audit.includes(SENTINEL_HOST), false);
    assert.equal(audit.includes(SECRET), false);
    assert.equal(existsSync(join(harness.stateDir, 'idempotency.json')), false);
  } finally {
    harness.cleanup();
  }
});

test('C07 16KiB 结果边界、旧 truncated 兼容与 50 条上限', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-c07-results-'));
  try {
    assert.equal(RESULT_TEXT_LIMIT, 16384);
    const base = {
      at: new Date().toISOString(),
      stage: 'expand' as const,
      provider: 'profile',
      model: 'm',
      durationMs: 1,
    };
    const exact = appendResult(dir, { ...base, id: 'r-16384', text: 'a'.repeat(16384) });
    assert.equal(exact.ok, true);
    assert.equal(exact.record?.text.length, 16384);
    const over = appendResult(dir, { ...base, id: 'r-16385', text: 'a'.repeat(16385) });
    assert.equal(over.ok, false);
    assert.equal(over.error, 'result_too_large');
    assert.equal(over.code, 'result_too_large');
    assert.equal(over.max, 16384);
    assert.equal(over.actual, 16385);
    assert.equal(readResultRecords(dir).length, 1, '超限不追加、不截断');

    // UTF-8 多字节：16383+1=16384 可存；+1 字节即拒绝且不截断
    const multi = '你'.repeat(5461) + 'a';
    assert.equal(Buffer.byteLength(multi, 'utf8'), 16384);
    const multiOk = appendResult(dir, { ...base, id: 'r-multi-ok', text: multi, sessionId: 's1', projectId: 'proj0000000000001' });
    assert.equal(multiOk.ok, true);
    const multiOver = appendResult(dir, { ...base, id: 'r-multi-over', text: `${multi}b` });
    assert.equal(multiOver.ok, false);
    assert.equal(multiOver.code, 'result_too_large');
    assert.equal(multiOver.actual, 16385);
    assert.equal(readResultRecords(dir).length, 2);

    // 50 条上限：继续写 60 条，只保留最新 50
    for (let i = 0; i < 60; i += 1) {
      const written = appendResult(dir, {
        ...base,
        id: `cap-${i}`,
        text: `结果 ${i}`,
        projectId: 'proj0000000000001',
        sessionId: 's1',
      });
      assert.equal(written.ok, true);
    }
    const records = readResultRecords(dir);
    assert.equal(records.length, 50);
    assert.equal(records.some((item) => item.id === 'cap-59'), true);
    assert.equal(records.some((item) => item.id === 'cap-0'), false);
    const scoped = queryResultSummaries(dir, { projectId: 'proj0000000000001', sessionId: 's1', limit: 50 });
    assert.equal(scoped.items.length, 50);
    const other = queryResultSummaries(dir, { projectId: 'proj-other' });
    assert.equal(other.items.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 旧记录 truncated:true 仍可读并给出提示标记
  const legacyDir = mkdtempSync(join(tmpdir(), 'pe-c07-legacy-'));
  try {
    const legacy = {
      id: 'legacy-truncated',
      at: new Date().toISOString(),
      stage: 'expand',
      provider: 'profile',
      model: 'm',
      durationMs: 1,
      chars: 20000,
      text: '旧记录被截断后的正文',
      applied: false,
      truncated: true,
    };
    writeFileSync(join(legacyDir, 'results.jsonl'), `${JSON.stringify(legacy)}\n`, 'utf8');
    const records = readResultRecords(legacyDir);
    assert.equal(records.length, 1);
    assert.equal(records[0]!.truncated, true);
    const page = queryResultSummaries(legacyDir, {});
    assert.equal(page.items[0]!.truncated, true);
  } finally {
    rmSync(legacyDir, { recursive: true, force: true });
  }
});

test('C07 诊断脱敏、projectId 与客户端留存/trace 静态契约', async () => {
  assert.match(projectIdForCwd('C:\\Work\\Demo\\'), /^[0-9a-f]{16}$/);
  assert.equal(projectIdForCwd('C:\\Work\\Demo'), projectIdForCwd('C:/Work/Demo/'));
  const noisy = `失败 https://api.example.com/v1/chat?api_key=${SECRET}&x=1 C:\\Users\\alice\\proj\\a.ts Bearer abcdef123456 apiKey=topsecret`;
  const safe = sanitizeDiagnosticText(noisy, { homeDir: 'C:\\Users\\alice' });
  assert.equal(safe.includes(SECRET), false);
  assert.equal(safe.includes('abcdef123456'), false);
  assert.equal(safe.includes('topsecret'), false);
  assert.equal(safe.includes('C:\\Users\\alice'), false);
  assert.equal(safe.includes('?api_key'), false);
  assert.ok(safe.length <= 240);
  assert.equal(diagnosticErrorCategory(new TypeError('with secret path')), 'TypeError');
  assert.equal(diagnosticErrorCategory('not-an-error'), 'error');

  // 客户端静态契约：仅内存 WINDOW_TRACE、首次使用布尔标记、trace 路由、项目命名空间版本
  const source = readFileSync(join(process.cwd(), 'client', 'index.js'), 'utf8');
  assert.match(source, /const WINDOW_TRACE = \{ enabled: false \};/);
  const traceConstBlock = source.slice(source.indexOf('const WINDOW_TRACE'), source.indexOf('const RETENTION_NOTICE_KEY'));
  assert.equal(traceConstBlock.includes('localStorage'), false, 'WINDOW_TRACE 仅内存');
  assert.match(source, /const RETENTION_NOTICE_KEY = 'pe\.retentionNoticeSeen';/);
  assert.match(source, /fetch\(`\$\{API\}\/retention`/);
  assert.match(source, /`\$\{API\}\/session\/trace`/);
  assert.match(source, /'data-pe-action': 'toggle-trace'/);
  assert.match(source, /const REWRITE_VERSION_PREFIX = 'pe\.rewriteVersions\.';/);
  assert.match(source, /\$\{REWRITE_VERSION_PREFIX\}\$\{id\}/);
  assert.equal(source.includes("localStorage.setItem('pe.rewriteVersions'"), false);
  assert.match(source, /resultTooLargeUnsaved: '结果超过 16KB，未保存（未截断）'/);
});

// 防止未使用导入被误删的轻量哨兵：pipeline 请求仍按 trace/persistence 门控（C09 正向用例在另一文件覆盖）
test('C07 trace/persistenceAllowed=false 时 pipeline 不读不写缓存', async () => {
  const { testConfig } = await import('../src/testing/mock-host.js');
  const { CloudCache } = await import('../src/runtime/cache.js');
  let calls = 0;
  const cache = new CloudCache(10);
  const engine = {
    local: () => ({ text: SAMPLE_DEBUG, skeleton: SAMPLE_DEBUG, changes: [], placeholders: [], source: 'local' as const }),
    cloud: async () => {
      calls += 1;
      return {
        text: `你是一名资深工程师。\n\n${SAMPLE_DEBUG}\n\n先给结论。`,
        skeleton: '',
        changes: [],
        placeholders: [],
        source: 'cloud' as const,
      };
    },
  };
  const config = testConfig({ cloud: { enabled: true, mode: 'rewrite', retry: 0 } });
  try {
    const base = {
      requestId: 'r1',
      sessionId: 's1',
      turnId: 't1',
      rawText: SAMPLE_DEBUG,
      tier: 'standard' as const,
      projectId: 'proj0000000000001',
      policy: { cloudAllowed: true, projectDisabled: false, sensitiveHit: false, subagent: false },
    };
    const traced = await runPipeline({ ...base, trace: true }, { config, engine, cache });
    assert.equal(traced.source, 'cloud');
    assert.equal(cache.stats().size, 0, 'trace 不写缓存');
    assert.equal(cache.stats().misses, 0, 'trace 不读缓存');
    const persistOff = await runPipeline({ ...base, turnId: 't2', persistenceAllowed: false }, { config, engine, cache });
    assert.equal(persistOff.source, 'cloud');
    assert.equal(cache.stats().size, 0, 'persistence=false 不写缓存');
    assert.equal(cache.stats().misses, 0, 'persistence=false 不读缓存');
    assert.equal(calls, 2);
    // 拒绝对照：trace 不改变授权，cloud.enabled=false 时 0 模型/0 外连/0 缓存读
    const deniedConfig = testConfig({ cloud: { enabled: false, mode: 'rewrite', retry: 0 } });
    const denied = await runPipeline({ ...base, turnId: 't3', trace: true }, { config: deniedConfig, engine, cache });
    assert.equal(denied.source, 'local', 'cloud.enabled=false 时 trace 不授予云端调用');
    assert.equal(calls, 2, '拒绝路径 0 模型调用');
    assert.equal(cache.stats().size, 0);
    assert.equal(cache.stats().misses, 0);
  } finally {
    cache.clear();
  }
});

interface ClientModuleDefinition {
  id?: string;
  factory(require: (name: string) => unknown): {
    apply(ctx: unknown): void;
    __test?: Record<string, (...args: any[]) => any>;
  };
}

function loadClientHelpers(): {
  source: string;
  helpers: Record<string, (...args: any[]) => any>;
} {
  const source = readFileSync(join(process.cwd(), 'client', 'index.js'), 'utf8');
  let captured: ClientModuleDefinition | undefined;
  const context = vm.createContext({
    window: {
      __ModuleLoader__: {
        load(definition: ClientModuleDefinition) {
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
  vm.runInContext(source, context, { filename: 'client/index.js' });
  assert.ok(captured, 'client bundle 应通过 __ModuleLoader__.load 注册');
  const definition = captured as ClientModuleDefinition;
  const react = { createElement: (...args: unknown[]) => args };
  const client = definition.factory((name: string) => {
    if (name === 'react') return react;
    if (name === 'react-dom') return {};
    throw new Error(`unexpected client require: ${name}`);
  });
  return { source, helpers: client.__test ?? {} };
}

test('C07 C3-fix-1 D1 /state hostStale 与显式重绑：旧宿主释放、多窗口旧宿主边界、trace 0 留存', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-c07-fix1-host-'));
  const projectCwd = mkdtempSync(join(tmpdir(), 'pe-c07-fix1-cwd-'));
  const sentinel = 'SENTINEL_C07_FIX1_HOST_正文';
  const server = makeWebServer();
  const host = makeEventHost({ webServer: server });
  const logs: string[] = [];
  let llmCalls = 0;
  const runtime = createPromptEnhancer({
    ctx: host.ctx as never,
    cwd: projectCwd,
    stateDir: dir,
    bindAbstractHost: false,
    logger: { info: (line: string) => logs.push(line) } as never,
    llm: {
      complete: async () => {
        llmCalls += 1;
        return { text: `你是一名资深工程师。\n\n${SAMPLE_WRITING}\n\n先给结论。` };
      },
    },
    layers: {
      profile: {
        interaction: { mode: 'auto' },
        cloud: { enabled: true },
        channel: { hostModel: true },
      },
    },
  });
  const report = mountRealHost({
    ctx: host.ctx as never,
    runtime,
    config: runtime.resolvedConfig,
    stateDir: dir,
    probeDir: dir,
    log: (line: string) => logs.push(line),
  });
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error('trace 不授予外连');
  }) as unknown as typeof fetch;
  try {
    assert.equal(report.preStep, true);
    const preStep = host.listeners.get('agent/pre-step');
    const inbox = host.listeners.get('agent/inbox/inserted');
    assert.ok(preStep);
    assert.ok(inbox);
    const runStep = async (payload: any, messages: any[]) => {
      const next = async () => ({ kind: 'enter', messages });
      return (await preStep(payload, next)) as { kind?: string; messages: any[] };
    };

    // 观测 host-2a 并显式绑定窗口 winA 到 host-2a
    await runStep({ turn: 1, step: 1, sessionId: 'host-2a', messages: [] }, []);
    const winA = 'window-fix1-A';
    const bindA = await call(server, 'POST', '/session/trace', {
      sessionId: winA,
      trace: true,
      hostSessionId: 'host-2a',
    });
    assert.equal(bindA.body.hostBound, true);
    assert.equal(bindA.body.hostSessionId, 'host-2a');
    assert.equal(runtime.traceRegistry.isTraced('host-2a'), true);

    // 宿主切到 host-2b：entry 仍为 host-2a，但当前宿主已变，/state 必须暴露 stale，不得回落到新宿主
    await runStep({ turn: 2, step: 1, sessionId: 'host-2b', messages: [] }, []);
    const stateStale = await call(server, 'GET', `/state?sessionId=${encodeURIComponent(winA)}`);
    assert.equal(stateStale.body.hostSessionId, 'host-2b');
    assert.equal(stateStale.body.trace.enabled, true);
    assert.equal(stateStale.body.trace.hostBound, false, '宿主切换后不得继续宣称已绑定');
    assert.equal(stateStale.body.trace.hostStale, true);
    assert.equal(stateStale.body.trace.hostSessionId, 'host-2a', 'hostSessionId 必须是窗口旧绑定，不是当前 host-2b');
    assert.equal(stateStale.body.trace.windowSessionId, winA);
    assert.equal(stateStale.body.trace.hostSessionId === stateStale.body.hostSessionId, false);
    const stateNoQuery = await call(server, 'GET', '/state');
    assert.equal(stateNoQuery.body.trace.enabled, false, '无 query 时 trace.enabled=false');
    assert.equal(stateNoQuery.body.trace.hostSessionId, null, '无 query 时 trace.hostSessionId=null');
    assert.equal(runtime.traceRegistry.isTraced('host-2a'), true);
    assert.equal(runtime.traceRegistry.isTraced('host-2b'), false);

    // 显式重绑到 host-2b：新宿主绑定，旧宿主释放
    const rebound = await call(server, 'POST', '/session/trace', {
      sessionId: winA,
      trace: true,
      hostSessionId: stateStale.body.hostSessionId,
    });
    assert.equal(rebound.body.ok, true);
    assert.equal(rebound.body.trace, true);
    assert.equal(rebound.body.hostBound, true);
    assert.equal(rebound.body.hostSessionId, 'host-2b');
    assert.equal(runtime.traceRegistry.isTraced('host-2b'), true);
    assert.equal(runtime.traceRegistry.isTraced('host-2a'), false, '显式重绑释放旧宿主');
    const stateBound = await call(server, 'GET', `/state?sessionId=${encodeURIComponent(winA)}`);
    assert.equal(stateBound.body.trace.enabled, true);
    assert.equal(stateBound.body.trace.hostBound, true);
    assert.equal(stateBound.body.trace.hostStale, false);
    assert.equal(stateBound.body.trace.hostSessionId, 'host-2b');

    // 重绑后的 host pre-step/submit/inject 全部 0 留存
    const step = await runStep(
      {
        turn: 3,
        step: 1,
        sessionId: 'host-2b',
        messages: [userMessage('fix-u1', `${sentinel} ${SECRET}`)],
      },
      [userMessage('fix-u1', `${sentinel} ${SECRET}`)],
    );
    assert.equal(step.kind, 'enter');
    assert.equal(runtime.lastSnapshot(), undefined);
    const submitted = await runtime.submit({
      text: `${sentinel} ${SAMPLE_WRITING}`,
      sessionId: 'host-2b',
      turnId: 'fix1-trace-submit',
      apply: true,
    });
    assert.equal(submitted.applied, true);
    assert.equal(runtime.lastSnapshot(), undefined, 'trace 宿主 submit 不写 SessionStore');
    runtime.resolvedConfig.values.interactionMode = 'inject';
    const injected: unknown[] = [];
    const agent = { inject: (notice: unknown) => injected.push(notice) };
    const msg = userMessage('fix-inject-1', `${sentinel} ${SAMPLE_WRITING}`);
    inbox.call(host.ctx, { sessionId: 'host-2b', agent, message: msg });
    inbox.call(host.ctx, { sessionId: 'host-2b', agent, message: msg });
    assert.equal(injected.length, 2, 'trace 注入不消费去重');
    runtime.resolvedConfig.values.interactionMode = 'auto';
    assert.equal(existsSync(join(dir, 'results.jsonl')), false);
    assert.equal(existsSync(join(dir, 'feedback.jsonl')), false);
    assert.equal(existsSync(join(dir, 'audit.jsonl')), false);
    assert.equal(existsSync(join(dir, 'idempotency.json')), false);
    assert.deepEqual(
      scanDirFor(dir, [sentinel, SENTINEL_HOST, SECRET, projectCwd, projectCwd.replace(/\\/g, '/')]),
      [],
      '重绑后 trace 仍不得在 stateDir 留下正文/密钥/真实路径',
    );
    assert.ok(llmCalls >= 1, 'stub 授权路径正常生成，未调用真实模型');

    // 多窗口共用旧宿主：A 重绑到新宿主不得释放 B 仍绑定的旧宿主，直到 B 关闭
    const closedA = await call(server, 'POST', '/session/close', { sessionId: winA });
    assert.equal(closedA.body.ok, true);
    assert.equal(runtime.traceRegistry.isTraced('host-2b'), false);
    await call(server, 'POST', '/session/trace', {
      sessionId: 'win-B1',
      trace: true,
      hostSessionId: 'host-shared-old',
    });
    await call(server, 'POST', '/session/trace', {
      sessionId: 'win-B2',
      trace: true,
      hostSessionId: 'host-shared-old',
    });
    assert.equal(runtime.traceRegistry.isTraced('host-shared-old'), true);
    const rebindB1 = await call(server, 'POST', '/session/trace', {
      sessionId: 'win-B1',
      trace: true,
      hostSessionId: 'host-shared-new',
    });
    assert.equal(rebindB1.body.hostBound, true);
    assert.equal(runtime.traceRegistry.isTraced('host-shared-new'), true);
    assert.equal(
      runtime.traceRegistry.isTraced('host-shared-old'),
      true,
      'window B 仍绑定旧宿主时，A 重绑不得释放旧宿主',
    );
    const closeB2 = await call(server, 'POST', '/session/close', { sessionId: 'win-B2' });
    assert.equal(closeB2.body.ok, true);
    assert.equal(
      runtime.traceRegistry.isTraced('host-shared-old'),
      false,
      'B 关闭后旧宿主才释放',
    );
    assert.equal(runtime.traceRegistry.isTraced('host-shared-new'), true);
    await call(server, 'POST', '/session/close', { sessionId: 'win-B1' });
    assert.equal(runtime.traceRegistry.isTraced('host-shared-new'), false);
    assert.equal(fetchCalls, 0, '0 真实外连');
  } finally {
    globalThis.fetch = originalFetch;
    runtime.dispose();
    rmSync(dir, { recursive: true, force: true });
    rmSync(projectCwd, { recursive: true, force: true });
  }
});

test('C07 C3-fix-1 D1 客户端 loadState trace 重绑与失败不虚报（VM + 静态契约）', () => {
  const { source, helpers } = loadClientHelpers();
  const planFn = helpers.traceRebindPlan;
  const outcomeFn = helpers.traceRebindOutcome;
  assert.equal(typeof planFn, 'function');
  assert.equal(typeof outcomeFn, 'function');
  const request = (value: unknown) => planFn!(value);

  // 三类触发条件：hostSessionId 不一致 / hostBound=false / hostStale=true
  const mismatch = request({
    ok: true,
    hostSessionId: 'host-2b',
    trace: { enabled: true, hostBound: true, hostSessionId: 'host-2a', hostStale: false },
  });
  assert.equal(mismatch.needed, true);
  assert.equal(mismatch.observedHost, 'host-2b');
  const unbound = request({
    ok: true,
    hostSessionId: 'host-2b',
    trace: { enabled: true, hostBound: false, hostSessionId: 'host-2b', hostStale: false },
  });
  assert.equal(unbound.needed, true);
  const stale = request({
    ok: true,
    hostSessionId: 'host-2b',
    trace: { enabled: true, hostBound: true, hostSessionId: 'host-2b', hostStale: true },
  });
  assert.equal(stale.needed, true);
  const consistent = request({
    ok: true,
    hostSessionId: 'host-2b',
    trace: { enabled: true, hostBound: true, hostSessionId: 'host-2b', hostStale: false },
  });
  assert.equal(consistent.needed, false, '绑定一致不重复重绑');
  assert.equal(
    request({ ok: true, hostSessionId: 'host-2b', trace: { enabled: false, hostBound: false, hostSessionId: null } })
      .needed,
    false,
    'trace 关闭不触发重绑',
  );
  assert.equal(
    request({ ok: true, hostSessionId: '', trace: { enabled: true, hostBound: false, hostSessionId: null } }).needed,
    false,
    '无宿主观测值不触发重绑',
  );

  // 重绑响应失败不得宣称已绑定
  const failed = outcomeFn!('host-2b', true, { ok: false });
  assert.equal(failed.accepted, false);
  assert.equal(failed.hostBound, false);
  assert.equal(failed.errorKey, 'traceToggleFailed');
  const httpFailed = outcomeFn!('host-2b', false, { ok: true, trace: true, hostBound: true, hostSessionId: 'host-2b' });
  assert.equal(httpFailed.accepted, false);
  assert.equal(httpFailed.hostBound, false);
  const reboundOk = outcomeFn!('host-2b', true, {
    ok: true,
    trace: true,
    hostBound: true,
    hostSessionId: 'host-2b',
  });
  assert.equal(reboundOk.accepted, true);
  assert.equal(reboundOk.hostBound, true);
  assert.equal(reboundOk.hostSessionId, 'host-2b');
  assert.equal(reboundOk.errorKey, '');

  // loadState 静态接线：使用 traceRebindPlan，经 runTraceRebind 单飞 POST /session/trace，并更新 state
  const rebindBlock = source.slice(
    source.indexOf('const runTraceRebind = React.useCallback'),
    source.indexOf('const loadState = React.useCallback'),
  );
  const loadStateBlock = source.slice(
    source.indexOf('const loadState = React.useCallback'),
    source.indexOf('/** 手动重挂只尝试一次'),
  );
  assert.match(loadStateBlock, /traceRebindPlan\(value\)/);
  assert.match(loadStateBlock, /runTraceRebind\(rebindPlan\.observedHost\)/);
  assert.match(rebindBlock, /if \(traceRebindInFlightRef\.current\) return traceRebindInFlightRef\.current;/);
  assert.match(rebindBlock, /fetch\(`\$\{API\}\/session\/trace`/);
  assert.match(rebindBlock, /sessionId: WINDOW_SESSION_ID/);
  assert.match(rebindBlock, /trace: true/);
  assert.match(rebindBlock, /hostSessionId: host/);
  assert.match(rebindBlock, /if \(!outcome\.accepted\) \{[\s\S]{0,160}setTraceHostBound\(false\)/);
  assert.match(rebindBlock, /setTraceHostBound\(true\)/);
  assert.match(rebindBlock, /setRuntime\(\(prev\) =>/);
  assert.match(source, /const traceWatch = setInterval\(\(\) => \{[\s\S]{0,120}if \(windowTraceRef\.current\) void loadState\(\);[\s\S]{0,40}\}, 5000\)/);
  const traceConstBlock = source.slice(source.indexOf('const WINDOW_TRACE'), source.indexOf('const RETENTION_NOTICE_KEY'));
  assert.equal(traceConstBlock.includes('localStorage'), false, '重绑状态不写 localStorage');
});

test('C07 C3-fix-1 D2 toggleWindowTrace 失败保持切换前状态（VM + 静态契约）', () => {
  const { source, helpers } = loadClientHelpers();
  const outcomeFn = helpers.traceToggleOutcome;
  assert.equal(typeof outcomeFn, 'function');

  const toggleBlock = source.slice(
    source.indexOf('async function toggleWindowTrace'),
    source.indexOf('function confirmRetentionNotice'),
  );
  assert.match(toggleBlock, /traceToggleOutcome\(desired, response\.ok === true, payload, previous\)/);
  assert.match(toggleBlock, /if \(!outcome\.accepted\) \{[\s\S]{0,160}setRewriteError\(t\(outcome\.errorKey \|\| 'traceToggleFailed'\)\);[\s\S]{0,80}return null;/);
  assert.equal(toggleBlock.includes('? payload.trace === true : desired'), false, '不得对非法响应回落 desired');
  const rejectedIdx = toggleBlock.indexOf('if (!outcome.accepted)');
  const clearIdx = toggleBlock.indexOf('setVersions([])');
  assert.ok(rejectedIdx >= 0 && clearIdx > rejectedIdx, '失败必须在清空版本/history 之前返回');

  // 失败分支：{ok:false}、HTTP 500/非 JSON、trace 缺失/不符均保持原状态并提示错误
  const failureCases: Array<[string, boolean, unknown, unknown]> = [
    ['ok:false', true, { ok: false }, { ok: false }],
    ['http500', false, { ok: true, trace: true, hostBound: true }, { ok: true, trace: false, hostBound: false }],
    ['non-json', true, null, null],
    ['trace-missing', true, { ok: true }, { ok: true }],
    ['trace-mismatch', true, { ok: true, trace: false, hostBound: false }, { ok: true, trace: true, hostBound: true }],
  ];
  for (const [label, responseOk, onPayload, offPayload] of failureCases) {
    const offToOn = outcomeFn!(true, responseOk, onPayload, false);
    assert.equal(offToOn.accepted, false, `${label}: desired on 失败`);
    assert.equal(offToOn.changed, false, `${label}: 状态不变`);
    assert.equal(offToOn.enabled, false, `${label}: 目标开失败仍保持关`);
    assert.equal(offToOn.errorKey, 'traceToggleFailed', `${label}: 失败提示`);
    const onToOff = outcomeFn!(false, responseOk, offPayload, true);
    assert.equal(onToOff.accepted, false, `${label}: desired off 失败`);
    assert.equal(onToOff.changed, false, `${label}: 状态不变`);
    assert.equal(onToOff.enabled, true, `${label}: 目标关失败仍保持开`);
    assert.equal(onToOff.errorKey, 'traceToggleFailed', `${label}: 失败提示`);
  }

  // 成功路径与未绑定不虚报
  const onOk = outcomeFn!(true, true, {
    ok: true,
    trace: true,
    hostBound: true,
    hostSessionId: 'host-2b',
  }, false);
  assert.equal(onOk.accepted, true);
  assert.equal(onOk.changed, true);
  assert.equal(onOk.enabled, true);
  assert.equal(onOk.hostBound, true);
  assert.equal(onOk.hostSessionId, 'host-2b');
  assert.equal(onOk.errorKey, '');
  const offOk = outcomeFn!(false, true, { ok: true, trace: false, hostBound: false }, true);
  assert.equal(offOk.accepted, true);
  assert.equal(offOk.enabled, false);
  assert.equal(offOk.hostBound, false);
  const onUnbound = outcomeFn!(true, true, { ok: true, trace: true, hostBound: false }, false);
  assert.equal(onUnbound.accepted, true);
  assert.equal(onUnbound.enabled, true);
  assert.equal(onUnbound.hostBound, false, 'trace 开启但未绑定不得宣称已绑定');
  assert.equal(onUnbound.errorKey, 'traceHostUnbound');
});