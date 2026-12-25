import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeAccessPolicy, type EffectiveAccessPolicy } from '../src/core/access-policy.js';
import { resolveConfig } from '../src/config.js';
import { createPromptEnhancer } from '../src/plugin.js';
import { mountPreviewRoute, PREVIEW_ROUTE_PREFIX } from '../src/host/preview-route.js';
import { mountRealHost } from '../src/host/real-host.js';
import { createHarness, SAMPLE_DEBUG, SAMPLE_WRITING } from './helpers.js';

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
): Promise<{ status: number; raw: string; body: any; res: ReturnType<typeof makeRes> }> {
  const url = `${PREVIEW_ROUTE_PREFIX}${path}`;
  let handler = server.routes.get(url);
  if (!handler) {
    for (const [routePath, candidate] of server.routes.entries()) {
      if (routePath !== `${PREVIEW_ROUTE_PREFIX}/state` && url.startsWith(`${routePath}/`)) {
        handler = candidate;
        break;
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
  return { status: res.out.status, raw, body, res };
}

function streamEvents(raw: string): Array<Record<string, any>> {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && line.startsWith('{'))
    .map((line) => JSON.parse(line) as Record<string, any>);
}

test('C01 策略优先级：disposed → master_off（含 managed 锁）→ runtime_off → path_disabled，并返回只读字段', () => {
  const base = {
    disposed: false,
    configuredEnabled: true,
    runtimeEnabled: true,
    managedLocked: false,
    pathDisabled: false,
    cloudEnabled: true,
    channelHostModel: true,
    channelOwnKey: true,
    channelAllowedProviders: ['A', 'direct'],
    revision: 3,
  };
  const disposed = computeAccessPolicy({ ...base, disposed: true, configuredEnabled: false, runtimeEnabled: false, pathDisabled: true });
  assert.equal(disposed.allowed, false);
  assert.equal(disposed.reason, 'disposed');
  assert.equal(disposed.configuredEnabled, false);
  assert.equal(disposed.runtimeEnabled, false);
  assert.equal(disposed.pathDisabled, true);
  assert.equal(disposed.channels.localTemplate, false);
  assert.equal(disposed.channels.hostModel, false);
  assert.equal(disposed.channels.ownKey, false);
  assert.equal(disposed.revision, 3);

  const master = computeAccessPolicy({ ...base, configuredEnabled: false, managedLocked: true, runtimeEnabled: false, pathDisabled: true });
  assert.equal(master.reason, 'master_off');
  assert.equal(master.managedLocked, true);
  assert.equal(master.runtimeEnabled, false);
  assert.equal(master.channels.cloudEnabled, true);
  assert.equal(master.channels.localTemplate, false);

  const runtime = computeAccessPolicy({ ...base, runtimeEnabled: false, pathDisabled: true });
  assert.equal(runtime.reason, 'runtime_off');
  assert.equal(runtime.channels.localTemplate, false);
  assert.equal(runtime.channels.hostModel, false);

  const path = computeAccessPolicy({ ...base, pathDisabled: true });
  assert.equal(path.reason, 'path_disabled');
  assert.equal(path.channels.localTemplate, false);

  const allowed = computeAccessPolicy(base);
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.reason, 'allowed');
  assert.equal(allowed.channels.localTemplate, true);
  assert.equal(allowed.channels.hostModel, true);
  assert.equal(allowed.channels.ownKey, true);
  assert.equal(allowed.channels.direct, true);
  assert.deepEqual(allowed.channels.profiles, ['A']);

  const frozen = computeAccessPolicy(base);
  assert.equal(Object.isFrozen(frozen), true);
  assert.equal(Object.isFrozen(frozen.channels), true);
});

test('C01 submit 拒绝矩阵：总开关/managed/运行时/目录禁止都 0 模型、0 快照、0 去重消费；硬拒绝不可重开、运行时关可恢复', async () => {
  // 总开关关闭
  {
    let calls = 0;
    const harness = createHarness({
      profile: { enabled: false, cloud: { enabled: true }, channel: { hostModel: true }, interaction: { mode: 'auto' } },
      llm: { complete: async () => { calls += 1; return { text: '不该被调用的增强结果' }; } },
    });
    try {
      const out = await harness.runtime.submit({ text: SAMPLE_WRITING, sessionId: 's1', turnId: 't1', apply: true });
      assert.equal(out.applied, false);
      assert.equal(out.text, SAMPLE_WRITING);
      assert.equal(out.result.reasonCode, 'disabled');
      assert.equal(calls, 0);
      assert.equal(harness.runtime.lastSnapshot(), undefined);
      const slash = await harness.runtime.handleSlash('/enhance on');
      assert.match(slash.output, /无法开启/);
      assert.match(slash.output, /master_off/);
      harness.runtime.setEnabled(true);
      assert.equal(harness.runtime.effectivePolicy().reason, 'master_off');
      assert.equal(harness.runtime.effectivePolicy().allowed, false);
    } finally {
      harness.cleanup();
    }
  }

  // 运行时关闭：不得重开硬拒绝，但 /enhance on 可恢复；拒绝不消费去重
  {
    let calls = 0;
    const harness = createHarness({
      profile: { cloud: { enabled: true }, channel: { hostModel: true }, interaction: { mode: 'auto' } },
      llm: { complete: async () => { calls += 1; return { text: `你是一名资深工程师。\n\n${SAMPLE_DEBUG}\n\n先给结论。` }; } },
    });
    try {
      harness.runtime.setEnabled(false);
      assert.equal(harness.runtime.effectivePolicy().reason, 'runtime_off');
      const denied = await harness.runtime.submit({ text: SAMPLE_DEBUG, sessionId: 's1', turnId: 'same-turn', apply: true });
      assert.equal(denied.applied, false);
      assert.equal(denied.result.reasonCode, 'disabled');
      assert.equal(calls, 0);
      assert.equal(harness.runtime.lastSnapshot(), undefined);

      const on = await harness.runtime.handleSlash('/enhance on');
      assert.match(on.output, /已开启/);
      assert.equal(harness.runtime.effectivePolicy().allowed, true);

      const allowed = await harness.runtime.submit({ text: SAMPLE_DEBUG, sessionId: 's1', turnId: 'same-turn', apply: true });
      assert.equal(allowed.applied, true);
      assert.equal(calls, 1, '拒绝路径不得消费去重，恢复后同一 turn 仍可执行');
      assert.ok(harness.runtime.lastSnapshot(), '恢复后恢复正常写快照');
    } finally {
      harness.cleanup();
    }
  }

  // disablePaths 命中：硬拒绝，不可重开
  {
    let calls = 0;
    const harness = createHarness({
      profile: { disablePaths: ['**'], cloud: { enabled: true }, channel: { hostModel: true }, interaction: { mode: 'auto' } },
      llm: { complete: async () => { calls += 1; return { text: '不该被调用' }; } },
    });
    try {
      assert.equal(harness.runtime.effectivePolicy().reason, 'path_disabled');
      const out = await harness.runtime.submit({ text: SAMPLE_DEBUG, sessionId: 's1', turnId: 't1', apply: true });
      assert.equal(out.result.reasonCode, 'disabled');
      assert.equal(calls, 0);
      const on = await harness.runtime.handleSlash('/enhance on');
      assert.match(on.output, /disablePaths/);
      assert.match(on.output, /path_disabled/);
      assert.equal(harness.runtime.effectivePolicy().allowed, false);
    } finally {
      harness.cleanup();
    }
  }

  // disposed：硬拒绝，不可重开
  {
    let calls = 0;
    const harness = createHarness({
      profile: { cloud: { enabled: true }, channel: { hostModel: true }, interaction: { mode: 'auto' } },
      llm: { complete: async () => { calls += 1; return { text: '不该被调用' }; } },
    });
    harness.runtime.dispose();
    try {
      assert.equal(harness.runtime.effectivePolicy().reason, 'disposed');
      const out = await harness.runtime.submit({ text: SAMPLE_DEBUG, sessionId: 's1', turnId: 't1', apply: true });
      assert.equal(out.result.reasonCode, 'disabled');
      assert.equal(calls, 0);
      const on = await harness.runtime.handleSlash('/enhance on');
      assert.match(on.output, /disposed/);
      harness.runtime.setEnabled(true);
      assert.equal(harness.runtime.effectivePolicy().reason, 'disposed');
    } finally {
      rmSync(harness.stateDir, { recursive: true, force: true });
    }
  }
});

test('C01 运行中关闭：在途流水线结果不应用、不落正文、不更新 lastRewrite/快照', async () => {
  let harness!: ReturnType<typeof createHarness>;
  harness = createHarness({
    profile: { cloud: { enabled: true }, channel: { hostModel: true }, interaction: { mode: 'auto' } },
    llm: {
      complete: async () => {
        harness.runtime.setEnabled(false);
        return { text: `你是一名资深工程师。\n\n${SAMPLE_DEBUG}\n\n先给结论，再定位根因。` };
      },
    },
  });
  try {
    const out = await harness.runtime.submit({
      text: SAMPLE_DEBUG,
      sessionId: 's1',
      turnId: 'inflight',
      apply: true,
    });
    assert.equal(out.applied, false);
    assert.equal(out.text, SAMPLE_DEBUG);
    assert.equal(out.result.reasonCode, 'disabled');
    assert.equal(harness.runtime.lastSnapshot(), undefined);
    assert.equal(harness.runtime.lastResult?.source, 'none');
  } finally {
    harness.cleanup();
  }
});

test('C01 HTTP 入口矩阵：拒绝在模型/网络/落盘前返回；只读与本地配置入口保持放行；流式先 error 再 end', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-c01-http-'));
  const previousState = process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const server = makeWebServer();
  const baseConfig = resolveConfig({
    profile: { defaultTier: 'standard', cloud: { enabled: true }, channel: { hostModel: true, ownKey: true } },
  });
  const input = {
    disposed: false,
    configuredEnabled: true,
    runtimeEnabled: true,
    managedLocked: false,
    pathDisabled: false,
    cloudEnabled: true,
    channelHostModel: true,
    channelOwnKey: true,
    channelAllowedProviders: [],
    revision: 1,
  };
  let policy: EffectiveAccessPolicy = computeAccessPolicy(input);
  const deniedEntries: string[] = [];
  let llmCalls = 0;
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error('denied paths must not fetch');
  }) as unknown as typeof fetch;
  try {
    const mounted = mountPreviewRoute({
      ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
      config: baseConfig,
      policy: () => policy,
      onAccessDenied: (entry: string) => deniedEntries.push(entry),
      version: '0.53.39',
      snapshot: () => STATS,
      llm: { complete: async () => { llmCalls += 1; return { text: '不该调用' }; } },
    });
    assert.equal(mounted.mounted, true);

    const cases: Array<{ name: string; input: Partial<typeof input>; reason: string; managedLocked?: boolean }> = [
      { name: 'disposed', input: { disposed: true }, reason: 'disposed' },
      { name: 'master_off', input: { configuredEnabled: false }, reason: 'master_off' },
      {
        name: 'master_off_managed',
        input: { configuredEnabled: false, managedLocked: true },
        reason: 'master_off',
        managedLocked: true,
      },
      { name: 'runtime_off', input: { runtimeEnabled: false }, reason: 'runtime_off' },
      { name: 'path_disabled', input: { pathDisabled: true }, reason: 'path_disabled' },
    ];

    for (const item of cases) {
      policy = computeAccessPolicy({ ...input, ...item.input });
      deniedEntries.length = 0;
      const beforeFetch = fetchCalls;
      const beforeLlm = llmCalls;

      for (const [path, payload] of [
        ['/preview', { text: SAMPLE_WRITING }],
        ['/constraints', { text: SAMPLE_WRITING }],
        ['/rewrite', { text: SAMPLE_WRITING }],
      ] as const) {
        const res = await call(server, 'POST', path, payload);
        assert.equal(res.body.ok, false, `${item.name} ${path}`);
        assert.equal(res.body.error, 'access_denied', `${item.name} ${path}`);
        assert.equal(res.body.reason, item.reason, `${item.name} ${path}`);
        assert.equal(res.body.allowed, false, `${item.name} ${path}`);
      }

      const stream = await call(server, 'POST', '/rewrite/stream', { text: SAMPLE_WRITING });
      const events = streamEvents(stream.raw);
      assert.equal(events.length, 1, `${item.name} 流式拒绝只发 error`);
      assert.equal(events[0].type, 'error');
      assert.equal(events[0].code, 'access_denied');
      assert.equal(events[0].reason, item.reason);
      assert.equal(stream.res.writableEnded, true, `${item.name} 流式先 error 再 end`);
      assert.equal(stream.raw.includes('"type":"delta"'), false);
      assert.equal(stream.raw.includes('"type":"done"'), false);

      for (const [path, payload] of [
        ['/providers/models', { baseURL: 'https://example.com/v1', apiKey: 'sk-abcdefgh' }],
        ['/providers/test', { baseURL: 'https://example.com/v1', apiKey: 'sk-abcdefgh', model: 'm' }],
        ['/providers/auto', { apiKey: 'sk-abcdefgh', confirm: true }],
      ] as const) {
        const res = await call(server, 'POST', path, payload);
        assert.equal(res.body.ok, false, `${item.name} ${path}`);
        assert.equal(res.body.error, 'access_denied', `${item.name} ${path}`);
        assert.equal(res.body.reason, item.reason, `${item.name} ${path}`);
      }

      assert.equal(fetchCalls, beforeFetch, `${item.name} 拒绝路径 0 外连`);
      assert.equal(llmCalls, beforeLlm, `${item.name} 拒绝路径 0 模型`);

      // GET /state 放行，并带 enabled + policy
      const state = await call(server, 'GET', '/state');
      assert.equal(state.body.ok, true);
      assert.equal(state.body.enabled, false);
      assert.equal(state.body.policy.reason, item.reason);
      assert.equal(state.body.policy.allowed, false);
      assert.equal(state.body.policy.managedLocked, item.managedLocked === true);
      assert.equal(state.body.lastRewrite, null, `${item.name} 拒绝后无 lastRewrite`);
      assert.equal(state.body.historySize, 0, `${item.name} 拒绝不写 history`);

      // 只读/清理/本地配置操作放行
      const history = await call(server, 'GET', '/history');
      assert.equal(history.body.ok, true);
      const results = await call(server, 'GET', '/results');
      assert.equal(results.body.ok, true);
      const cleared = await call(server, 'DELETE', '/results');
      assert.equal(cleared.body.ok, true);
      assert.equal(cleared.body.cleared, true);
      const providers = await call(server, 'GET', '/providers');
      assert.equal(providers.body.ok, true);
      assert.equal(providers.body.policy.reason, item.reason);
      const saved = await call(server, 'POST', '/providers', {
        name: `local-${item.name}`,
        baseURL: 'https://example.com/v1',
        apiKey: 'sk-abcdefgh1234',
        model: 'mock-model',
      });
      assert.equal(saved.body.ok, true, `${item.name} 本地 provider 保存应放行`);
      assert.equal(saved.body.formatOnly, true);
      assert.equal(saved.body.probed, false);
      const active = await call(server, 'POST', '/providers/active', { id: saved.body.item.id });
      assert.equal(active.body.ok, true);
      const fallback = await call(server, 'POST', '/providers/fallback', { enabled: false });
      assert.equal(fallback.body.ok, true);
      const healthReset = await call(server, 'POST', '/providers/health/reset', {});
      assert.equal(healthReset.body.ok, true);

      assert.equal(fetchCalls, beforeFetch, `${item.name} 放行入口也不得联网`);
      for (const entry of ['preview', 'constraints', 'rewrite', 'rewrite/stream', 'providers/models', 'providers/test', 'providers/auto']) {
        assert.ok(deniedEntries.includes(entry), `${item.name} 应记录拒绝入口 ${entry}`);
      }
    }
  } finally {
    globalThis.fetch = originalFetch;
    if (previousState === undefined) delete process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
    else process.env.DSH_PROMPT_ENHANCER_STATE_DIR = previousState;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C01 /state.policy 与 panelState 同步，explain_prompt_change 在拒绝态仍只读放行', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-c01-panel-'));
  const prev = process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const server = makeWebServer();
  const harness = createHarness({
    hostOptions: { withTools: true },
    profile: { cloud: { enabled: true }, channel: { hostModel: true } },
  });
  try {
    const mounted = mountPreviewRoute({
      ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
      config: harness.runtime.resolvedConfig,
      policy: () => harness.runtime.effectivePolicy(),
      version: '0.53.39',
      snapshot: () => STATS,
    });
    assert.equal(mounted.mounted, true);
    const stateOn = await call(server, 'GET', '/state');
    assert.equal(stateOn.body.enabled, true);
    assert.deepEqual(stateOn.body.policy, harness.runtime.panelState().policy);
    assert.equal(stateOn.body.policy.channels.hostModel, true);

    harness.runtime.setEnabled(false);
    const stateOff = await call(server, 'GET', '/state');
    assert.equal(stateOff.body.enabled, false);
    assert.equal(stateOff.body.policy.reason, 'runtime_off');
    assert.deepEqual(stateOff.body.policy, harness.runtime.panelState().policy);
    assert.equal(harness.runtime.panelState().enabled, false);

    const tool = harness.host.tools.get('explain_prompt_change');
    assert.ok(tool, 'explain_prompt_change 应已注册');
    const summary = (await tool!.execute({} as never, {} as never)) as { status: string };
    assert.equal(summary.status, 'none');
  } finally {
    harness.cleanup();
    if (prev === undefined) delete process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
    else process.env.DSH_PROMPT_ENHANCER_STATE_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeEventHost() {
  const listeners = new Map<string, (...args: any[]) => unknown>();
  const commands = new Map<string, unknown>();
  const ctx = {
    get(name: string) {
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
    on(event: string, fn: (...args: any[]) => unknown) {
      listeners.set(event, fn);
      return () => listeners.delete(event);
    },
  };
  return { ctx, listeners };
}

test('C01 inject 拒绝不注入、不写已注入集合、不生成 notice；恢复后同一消息可注入', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-c01-inject-'));
  const logs: string[] = [];
  const host = makeEventHost();
  const runtime = createPromptEnhancer({
    ctx: host.ctx as never,
    cwd: process.cwd(),
    stateDir: dir,
    bindAbstractHost: false,
    layers: { profile: { interaction: { mode: 'inject' }, cloud: { enabled: true }, channel: { hostModel: true } } },
    logger: { info: (m: string) => logs.push(m), warn: () => {}, error: () => {} },
  } as never);
  try {
    mountRealHost({ ctx: host.ctx as never, runtime, config: runtime.resolvedConfig, log: () => {} });
    const listener = host.listeners.get('agent/inbox/inserted');
    assert.ok(listener, 'inject 监听应已挂载');
    const injected: unknown[] = [];
    const agent = { inject: (message: unknown) => injected.push(message) };
    const push = () => listener!({
      agent,
      message: { id: 'same-msg', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: SAMPLE_WRITING }] },
    });

    runtime.setEnabled(false);
    push();
    assert.equal(injected.length, 0, '拒绝时不得 agent.inject');
    assert.ok(logs.some((line) => line.includes('access denied entry=inject reason=runtime_off')));
    assert.equal(logs.some((line) => line.includes(SAMPLE_WRITING)), false, '拒绝日志不得写原文');

    runtime.setEnabled(true);
    push();
    assert.equal(injected.length, 1, '拒绝不得写 injectedIds，恢复后同一消息应可注入');
  } finally {
    runtime.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C01 pre-step 拒绝不消费 rememberOnce；恢复后同一消息可被改写', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-c01-prestep-'));
  const host = makeEventHost();
  const runtime = createPromptEnhancer({
    ctx: host.ctx as never,
    cwd: process.cwd(),
    stateDir: dir,
    bindAbstractHost: false,
    layers: {
      profile: {
        defaultTier: 'standard',
        interaction: { mode: 'auto' },
        cloud: { enabled: true },
        channel: { hostModel: true },
      },
    },
  } as never);
  try {
    mountRealHost({ ctx: host.ctx as never, runtime, config: runtime.resolvedConfig, log: () => {} });
    const listener = host.listeners.get('agent/pre-step');
    assert.ok(listener, 'pre-step 监听应已挂载');
    const message = { id: 'pre-msg', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: SAMPLE_DEBUG }] };
    const next = async () => ({ kind: 'enter', messages: [message] });

    runtime.setEnabled(false);
    const denied = (await listener!({ messages: [message], turn: 1, step: 0 }, next)) as {
      messages: Array<{ content: Array<{ text?: string }> }>;
    };
    assert.equal(denied.messages[0]!.content[0]!.text, SAMPLE_DEBUG, '拒绝时不得改写');

    runtime.setEnabled(true);
    const allowed = (await listener!({ messages: [message], turn: 1, step: 1 }, next)) as {
      messages: Array<{ content: Array<{ text?: string }> }>;
    };
    assert.notEqual(allowed.messages[0]!.content[0]!.text, SAMPLE_DEBUG, '拒绝不得消费 rememberOnce，恢复后同一消息应改写');
  } finally {
    runtime.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});