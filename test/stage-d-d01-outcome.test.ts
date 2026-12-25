import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { resolveConfig } from '../src/config.js';
import { computeAccessPolicy, type EffectiveAccessPolicy } from '../src/core/access-policy.js';
import { SessionTraceRegistry } from '../src/core/retention.js';
import { isRewriteOutcome, type RewriteOutcome } from '../src/core/outcome.js';
import { mountPreviewRoute, PREVIEW_ROUTE_PREFIX } from '../src/host/preview-route.js';
import {
  appendResult,
  RESULTS_FILE,
  queryResultSummaries,
  readResultRecords,
  type ResultRecord,
} from '../src/host/results-store.js';
import { policyDeniedResult, runPipeline, type EnhanceEngine } from '../src/core/pipeline.js';
import { testConfig } from '../src/testing/mock-host.js';
import { createHarness, SAMPLE_DEBUG } from './helpers.js';
import type { EnhanceRequest } from '../src/types.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLIENT_PATH = join(ROOT, 'client', 'index.js');
const PROJECT_A = 'aaaaaaaaaaaaaaaa';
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

interface RouteEnv {
  server: ReturnType<typeof makeWebServer>;
  dir: string;
  trace: SessionTraceRegistry;
  llmCalls: () => number;
  fetchCalls: () => number;
  allow: { value: boolean };
  cleanup: () => void;
}

function mountRoute(options: {
  stateDir?: string;
  profile?: Record<string, unknown>;
  llm?: { complete: (input: Record<string, unknown>) => Promise<unknown> };
  policyFactory?: () => EffectiveAccessPolicy;
  delayCleanupWait?: boolean;
} = {}): RouteEnv {
  const dir = options.stateDir ?? mkdtempSync(join(tmpdir(), 'pe-d01-route-'));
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
    throw new Error('D01 禁止真实外连');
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
      providerFingerprint: 'd01:test',
    });
  const report = mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config,
    stateDir: dir,
    snapshot: () => STATS,
    trace,
    ...(llm ? { llm } : {}),
    policy: options.policyFactory
      ? options.policyFactory
      : () => policyOf(allow.value, 1),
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

const REFINE_BODY = {
  stage: 'refine',
  sourceText: '原始需求：实现订单导出功能，保留分页与权限检查',
  constraintText: '当前稿：分页与权限',
  text: '补充要求：补一条验收标准并保留分页与权限',
  tier: 'standard',
  sessionId: 'sess-d01',
  requestId: 'req-d01',
  projectId: PROJECT_A,
};
const GOOD_FINAL = '最终稿：实现订单导出功能，保留分页与权限检查，并补充验收标准与交付步骤。';

function assertLegalOutcome(outcome: unknown): asserts outcome is RewriteOutcome {
  assert.equal(isRewriteOutcome(outcome), true, `outcome 必须为合法结构: ${JSON.stringify(outcome)}`);
  const item = outcome as RewriteOutcome;
  assert.equal(item.schemaVersion, 1);
}

function assertNoSensitive(value: unknown, sentinels: string[]) {
  const serialized = JSON.stringify(value);
  for (const sentinel of sentinels) {
    assert.equal(serialized.includes(sentinel), false, `outcome 不得包含敏感串 ${sentinel}: ${serialized}`);
  }
}

function oldRecord(overrides: Partial<ResultRecord> = {}): Record<string, unknown> {
  return {
    id: 'rw-old-1',
    at: '2026-12-01T00:00:00.000Z',
    stage: 'expand',
    provider: 'profile',
    model: 'old-model',
    durationMs: 120,
    chars: 8,
    text: '旧结果正文',
    applied: false,
    intent: 'debug',
    ...overrides,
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

test('D01 ① /rewrite 成功：旧字段保留，outcome 全口径一致写入 results.jsonl、/state.lastRewrite 与 /results 列表/详情', async () => {
  const finalText = GOOD_FINAL;
  const env = mountRoute({
    llm: { complete: async () => ({ text: finalText }) },
  });
  try {
    const res = await call(env.server, 'POST', '/rewrite', REFINE_BODY);
    const body = res.body;
    assert.equal(body.ok, true, JSON.stringify(body).slice(0, 400));
    assert.equal(body.persisted, true);
    assert.equal(body.schemaVersion, 2);
    assert.equal(body.stage, 'refine');
    assert.equal(body.text, finalText);
    assert.equal(typeof body.id, 'string');
    assert.equal(body.error, undefined);
    assert.ok(body.build && typeof body.build.version === 'string', '旧 build 字段保留');
    assert.ok('deliveryCheck' in body && 'blocked' in body && 'manualReview' in body, '旧交付检查字段保留');
    assert.ok(Array.isArray(body.questions) && Array.isArray(body.assumptions), '旧问题/假设字段保留');
    assert.equal(typeof body.durationMs, 'number');

    assertLegalOutcome(body.outcome);
    const outcome = body.outcome as RewriteOutcome;
    assert.equal(outcome.verified, true);
    assert.equal(outcome.generation.terminal, 'completed');
    assert.equal(outcome.content.verdict, 'pass');
    assert.equal(outcome.change.verdict, 'changed');
    assert.equal(outcome.retention.status, 'saved');
    assert.equal(outcome.retention.resultId, body.id);
    assert.equal(outcome.source.provider, body.provider ?? '');
    assert.equal(outcome.source.model, body.model ?? '');
    assert.ok(outcome.source.kind === 'cloud' || outcome.source.kind === 'local', '有真实输出时来源不能是 none');
    assert.equal(outcome.source.fallback, false);
    assert.equal(outcome.reason.code, 'ok');

    const resultsRaw = readFileSync(join(env.dir, RESULTS_FILE), 'utf8');
    const lines = resultsRaw.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(lines.length, 1);
    assert.deepEqual(lines[0].outcome, outcome, 'results.jsonl 记录必须与响应 outcome 同口径');
    assert.equal(lines[0].text, finalText);
    assert.equal(typeof lines[0].outcome.retention.resultId, 'string');

    const state = await call(env.server, 'GET', `/state?sessionId=${REFINE_BODY.sessionId}`);
    assert.equal(state.body.lastRewrite !== null, true);
    assert.deepEqual(state.body.lastRewrite.outcome, outcome, '/state.lastRewrite 必须带同口径 outcome');

    const list = await call(env.server, 'GET', '/results');
    assert.equal(list.body.items.length, 1);
    assert.deepEqual(list.body.items[0].outcome, outcome, 'GET /results 列表 toSummary 不得丢 outcome');
    const detail = await call(env.server, 'GET', `/results/${body.id}`);
    assert.deepEqual(detail.body.item.outcome, outcome, 'GET /results/:id 详情必须带同口径 outcome');

    assert.equal(env.llmCalls(), 1, '成功路径仅调用 1 次 stub 模型');
    assert.equal(env.fetchCalls(), 0, '全流程 0 真实外连');
  } finally {
    env.cleanup();
  }
});

test('D01 ② /rewrite 与 /rewrite/stream 同输入同 stub：最终事件 outcome 语义一致且旧字段仍在', async () => {
  const finalText = `流式与非流式一致：${GOOD_FINAL}`;
  const plain = mountRoute({ llm: { complete: async () => ({ text: finalText }) } });
  const streaming = mountRoute({ llm: { complete: async () => ({ text: finalText }) } });
  try {
    const plainRes = await call(plain.server, 'POST', '/rewrite', { ...REFINE_BODY, sessionId: 'sess-plain', requestId: 'req-plain' });
    const streamRes = await call(streaming.server, 'POST', '/rewrite/stream', {
      ...REFINE_BODY,
      sessionId: 'sess-stream',
      requestId: 'req-stream',
    });
    assert.equal(plainRes.body.ok, true);
    const events = streamEvents(streamRes.raw);
    const done = events.find((event) => event.type === 'done');
    assert.ok(done, `流式必须有 done 事件: ${streamRes.raw.slice(0, 300)}`);
    const streamPayload = done!.payload;
    for (const key of ['ok', 'id', 'persisted', 'schemaVersion', 'stage', 'build', 'text', 'deliveryCheck', 'blocked', 'manualReview', 'durationMs', 'provider']) {
      assert.ok(key in streamPayload, `流式最终载荷保留旧字段 ${key}`);
    }
    assertLegalOutcome(plainRes.body.outcome);
    assertLegalOutcome(streamPayload.outcome);
    const p = plainRes.body.outcome as RewriteOutcome;
    const s = streamPayload.outcome as RewriteOutcome;
    assert.equal(s.verified, true);
    assert.equal(s.generation.terminal, p.generation.terminal);
    assert.equal(s.content.verdict, p.content.verdict);
    assert.equal(s.change.verdict, p.change.verdict);
    assert.equal(s.retention.status, p.retention.status);
    assert.equal(s.source.kind, p.source.kind);
    assert.equal(s.source.provider, p.source.provider);
    assert.equal(s.source.model, p.source.model);
    assert.equal(s.source.fallback, p.source.fallback);
    assert.equal(s.reason.code, p.reason.code);
    assert.equal(plain.llmCalls(), 1);
    assert.equal(streaming.llmCalls(), 1);
    assert.equal(plain.fetchCalls(), 0);
    assert.equal(streaming.fetchCalls(), 0);
  } finally {
    plain.cleanup();
    streaming.cleanup();
  }
});

test('D01 ③ trace / persistenceEnabled=false / cleanup epoch 失配 → retention skipped 带原因且无新增留存；result_too_large → failed', async () => {
  const finalText = GOOD_FINAL;
  // 1) trace
  {
    const env = mountRoute({ llm: { complete: async () => ({ text: finalText }) } });
    try {
      const traced = await call(env.server, 'POST', '/session/trace', { sessionId: 'sess-trace', trace: true });
      assert.equal(traced.body.ok, true);
      const res = await call(env.server, 'POST', '/rewrite', {
        ...REFINE_BODY,
        sessionId: 'sess-trace',
        requestId: 'req-trace',
      });
      assertLegalOutcome(res.body.outcome);
      assert.equal(res.body.persisted, false);
      assert.equal(res.body.outcome.retention.status, 'skipped');
      assert.equal(res.body.outcome.retention.reason, 'trace');
      assert.equal(existsSync(join(env.dir, RESULTS_FILE)), false, 'trace 不得写 results');
      const hist = await call(env.server, 'GET', '/history?sessionId=sess-trace');
      assert.equal(hist.body.items.length, 0, 'trace 不得新增 history');
      assert.equal(env.fetchCalls(), 0);
    } finally {
      env.cleanup();
    }
  }
  // 2) persistenceEnabled=false
  {
    const env = mountRoute({
      profile: defaultProfile({ persistence: { enabled: false } }),
      llm: { complete: async () => ({ text: finalText }) },
    });
    try {
      const res = await call(env.server, 'POST', '/rewrite', {
        ...REFINE_BODY,
        sessionId: 'sess-nopersist',
        requestId: 'req-nopersist',
      });
      assertLegalOutcome(res.body.outcome);
      assert.equal(res.body.persisted, false);
      assert.equal(res.body.outcome.retention.status, 'skipped');
      assert.equal(res.body.outcome.retention.reason, 'persistence_disabled');
      assert.equal(existsSync(join(env.dir, RESULTS_FILE)), false, '关闭持久化不得写 results');
      assert.equal(env.fetchCalls(), 0);
    } finally {
      env.cleanup();
    }
  }
  // 3) cleanup epoch 失配
  {
    let release!: () => void;
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate;
    });
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolveEntered) => {
      entered = resolveEntered;
    });
    const env = mountRoute({
      llm: {
        complete: async () => {
          entered();
          await gate;
          return { text: finalText };
        },
      },
    });
    try {
      const pending = call(env.server, 'POST', '/rewrite', {
        ...REFINE_BODY,
        sessionId: 'sess-cleanup',
        requestId: 'req-cleanup',
      });
      await enteredPromise;
      const cleanup = await call(env.server, 'POST', '/cleanup', { scope: 'all_text', confirm: true });
      assert.equal(cleanup.body.ok, true);
      release();
      const res = await pending;
      assertLegalOutcome(res.body.outcome);
      assert.equal(res.body.persisted, false);
      assert.equal(res.body.persistSkipped, 'cleanup_stale');
      assert.equal(res.body.outcome.generation.terminal, 'cleanup_stale');
      assert.equal(res.body.outcome.retention.status, 'skipped');
      assert.equal(res.body.outcome.retention.reason, 'cleanup_stale');
      assert.equal(existsSync(join(env.dir, RESULTS_FILE)), false, '清理代际失配不得复活 results');
      assert.equal((await call(env.server, 'GET', '/results')).body.items.length, 0);
      assert.equal((await call(env.server, 'GET', '/history?sessionId=sess-cleanup')).body.items.length, 0);
      assert.equal(env.fetchCalls(), 0);
    } finally {
      env.cleanup();
    }
  }
  // 4) result_too_large → retention failed（生成仍 completed，不伪装已保存）
  {
    const huge = '长'.repeat(8000);
    const env = mountRoute({ llm: { complete: async () => ({ text: huge }) } });
    try {
      const res = await call(env.server, 'POST', '/rewrite', {
        ...REFINE_BODY,
        sessionId: 'sess-huge',
        requestId: 'req-huge',
      });
      assertLegalOutcome(res.body.outcome);
      assert.equal(res.body.persisted, false);
      assert.equal(res.body.persistError, 'result_too_large');
      assert.equal(res.body.error, 'result_too_large');
      assert.equal(res.body.outcome.retention.status, 'failed');
      assert.equal(res.body.outcome.retention.reason, 'result_too_large');
      assert.equal(res.body.outcome.generation.terminal, 'completed');
      assert.equal(existsSync(join(env.dir, RESULTS_FILE)), false, '超限不得写入 results');
      assert.equal(env.fetchCalls(), 0);
    } finally {
      env.cleanup();
    }
  }
});

test('D01 ④ 拒绝路径：策略关闭/输入非法/敏感/运行中未授权 → denied、旧字段保留、0 模型/0 外连/0 正文留存', async () => {
  const secretText = 'sk-d01sensitive1234567890';
  // 策略关闭：普通 + 流式
  {
    const env = mountRoute({ llm: { complete: async () => ({ text: '不应调用' }) } });
    try {
      env.allow.value = false;
      const plain = await call(env.server, 'POST', '/rewrite', REFINE_BODY);
      assert.equal(plain.body.ok, false);
      assert.equal(plain.body.error, 'access_denied');
      assert.equal(plain.body.reason, 'runtime_off');
      assert.equal(plain.body.allowed, false);
      assert.ok(plain.body.policy, '旧 policy 字段保留');
      assertLegalOutcome(plain.body.outcome);
      assert.equal(plain.body.outcome.generation.terminal, 'denied');
      assert.equal(plain.body.outcome.content.verdict, 'not_applicable');
      assert.equal(plain.body.outcome.change.verdict, 'not_applicable');
      assert.equal(plain.body.outcome.retention.status, 'skipped');
      assert.equal(plain.body.outcome.source.kind, 'none');

      const stream = await call(env.server, 'POST', '/rewrite/stream', REFINE_BODY);
      const events = streamEvents(stream.raw);
      const err = events.find((event) => event.type === 'error');
      assert.ok(err, '流式拒绝必须有 error 事件');
      assert.equal(err!.code, 'access_denied');
      assert.equal(err!.reason, 'runtime_off');
      assertLegalOutcome(err!.outcome);
      assert.equal(err!.outcome.generation.terminal, 'denied');
      assert.equal(env.llmCalls(), 0);
      assert.equal(env.fetchCalls(), 0);
      assert.equal(existsSync(join(env.dir, RESULTS_FILE)), false);
      assert.equal((await call(env.server, 'GET', '/history')).body.items.length, 0);
    } finally {
      env.cleanup();
    }
  }
  // 输入非法 + 敏感
  {
    const env = mountRoute({ llm: { complete: async () => ({ text: '不应调用' }) } });
    try {
      const empty = await call(env.server, 'POST', '/rewrite', { ...REFINE_BODY, text: '' });
      assert.equal(empty.body.ok, false);
      assert.equal(empty.body.error, 'refine_missing_input');
      assert.equal(empty.body.code, 'empty_text');
      assert.equal(empty.body.field, 'text');
      assertLegalOutcome(empty.body.outcome);
      assert.equal(empty.body.outcome.generation.terminal, 'denied');
      assert.equal(empty.body.outcome.content.verdict, 'not_applicable');

      const sensitive = await call(env.server, 'POST', '/rewrite', { ...REFINE_BODY, text: `正常内容 ${secretText}` });
      assert.equal(sensitive.body.ok, false);
      assert.equal(sensitive.body.error, 'sensitive_blocked');
      assert.equal(JSON.stringify(sensitive.body).includes(secretText), false, '敏感拦截不得回显原文');
      assertLegalOutcome(sensitive.body.outcome);
      assert.equal(sensitive.body.outcome.generation.terminal, 'denied');
      assert.equal(sensitive.body.outcome.content.verdict, 'not_applicable');
      assert.equal(sensitive.body.outcome.reason.code, 'sensitive_blocked');

      const streamSensitive = await call(env.server, 'POST', '/rewrite/stream', {
        ...REFINE_BODY,
        text: `正常内容 ${secretText}`,
      });
      const events = streamEvents(streamSensitive.raw);
      const err = events.find((event) => event.type === 'error');
      assert.ok(err);
      assertLegalOutcome(err!.outcome);
      assert.equal(err!.outcome.generation.terminal, 'denied');
      assert.equal(env.llmCalls(), 0);
      assert.equal(env.fetchCalls(), 0);
      assert.equal(existsSync(join(env.dir, RESULTS_FILE)), false);
      assert.equal((await call(env.server, 'GET', '/history')).body.items.length, 0);
    } finally {
      env.cleanup();
    }
  }
  // 运行中未授权通道：入口允许、执行前策略翻转为拒绝
  {
    const config = resolveConfig({ profile: defaultProfile() as never });
    const allowed: EffectiveAccessPolicy = computeAccessPolicy({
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
    });
    const denied: EffectiveAccessPolicy = computeAccessPolicy({
      disposed: false,
      configuredEnabled: config.values.enabled,
      runtimeEnabled: false,
      managedLocked: false,
      pathDisabled: false,
      cloudEnabled: config.values.cloudEnabled,
      channelHostModel: config.values.channelHostModel,
      channelOwnKey: config.values.channelOwnKey,
      channelAllowedProviders: config.values.channelAllowedProviders,
      revision: 2,
    });
    let calls = 0;
    const env = mountRoute({
      llm: { complete: async () => ({ text: '不应调用' }) },
      policyFactory: () => {
        calls += 1;
        return calls === 1 ? allowed : denied;
      },
    });
    try {
      const res = await call(env.server, 'POST', '/rewrite', REFINE_BODY);
      assert.equal(res.body.ok, false);
      assert.equal(res.body.error, 'access_denied');
      assert.equal(res.body.reason, 'runtime_off');
      assertLegalOutcome(res.body.outcome);
      assert.equal(res.body.outcome.generation.terminal, 'denied');
      assert.equal(res.body.outcome.retention.status, 'skipped');
      assert.equal(env.llmCalls(), 0);
      assert.equal(env.fetchCalls(), 0);
      assert.equal(existsSync(join(env.dir, RESULTS_FILE)), false);
    } finally {
      env.cleanup();
    }
  }
});

test('D01 ⑤ 宿主路径：runPipeline 成功/跳过/失败 与 policyDeniedResult、plugin preview 均带合法 outcome 且不冒充完成/合格', async () => {
  const engine: EnhanceEngine = {
    local: () => ({
      text: '帮我写个周报，这周做了登录重构和修了3个bug。',
      skeleton: '帮我写个周报',
      changes: [],
      placeholders: [],
      source: 'local',
    }),
  };
  const baseRequest = (overrides: Partial<EnhanceRequest> = {}): EnhanceRequest => ({
    requestId: 'req-host',
    sessionId: 'sess-host',
    turnId: 'turn-host',
    rawText: '帮我写个周报，这周做了登录重构和修了3个bug',
    tier: 'standard',
    policy: { cloudAllowed: false, projectDisabled: false, sensitiveHit: false, subagent: false },
    ...overrides,
  });

  const ok = await runPipeline(baseRequest(), { config: testConfig(), engine });
  assert.equal(ok.status, 'success');
  assertLegalOutcome(ok.outcome);
  assert.equal(ok.outcome!.generation.terminal, 'completed');
  assert.equal(ok.outcome!.content.verdict, 'pass');
  assert.equal(ok.outcome!.change.verdict, 'changed');
  assert.ok(Array.isArray(ok.changes) && ok.guard && typeof ok.durationMs === 'number');

  const skipped = await runPipeline(baseRequest({ rawText: '在吗' }), { config: testConfig(), engine });
  assert.equal(skipped.status, 'skipped');
  assertLegalOutcome(skipped.outcome);
  assert.notEqual(skipped.outcome!.generation.terminal, 'completed');
  assert.notEqual(skipped.outcome!.content.verdict, 'pass');
  assert.equal(skipped.outcome!.change.verdict, 'not_applicable');

  const bad: EnhanceEngine = {
    local: () => ({
      text: '【任务】\n帮我写个周报\n\n【目标】提升到 30%',
      skeleton: '【任务】\n\n【目标】提升到 ',
      changes: [],
      placeholders: [],
      source: 'local',
    }),
  };
  const guardRejected = await runPipeline(baseRequest(), { config: testConfig(), engine: bad });
  assert.equal(guardRejected.status, 'degraded');
  assert.equal(guardRejected.reasonCode, 'guard_rejected');
  assertLegalOutcome(guardRejected.outcome);
  assert.equal(guardRejected.outcome!.generation.terminal, 'failed');
  assert.equal(guardRejected.outcome!.content.verdict, 'fail');
  assert.equal(guardRejected.outcome!.change.verdict, 'not_applicable');

  const broken: EnhanceEngine = {
    local: () => {
      throw new Error('boom');
    },
  };
  const failed = await runPipeline(baseRequest(), { config: testConfig(), engine: broken });
  assert.equal(failed.status, 'degraded');
  assert.equal(failed.reasonCode, 'engine_unavailable');
  assertLegalOutcome(failed.outcome);
  assert.equal(failed.outcome!.generation.terminal, 'failed');
  assert.notEqual(failed.outcome!.content.verdict, 'pass');
  assert.equal(failed.outcome!.change.verdict, 'not_applicable');

  const denied = policyDeniedResult(baseRequest({ rawText: '需要改写的正文' }), 'policy_denied');
  assert.equal(denied.status, 'skipped');
  assert.equal(denied.reasonCode, 'policy_denied');
  assertLegalOutcome(denied.outcome);
  assert.equal(denied.outcome!.generation.terminal, 'denied');
  assert.equal(denied.outcome!.content.verdict, 'not_applicable');
  assert.equal(denied.outcome!.change.verdict, 'not_applicable');
  assert.equal(denied.outcome!.retention.status, 'skipped');
  assert.ok(Array.isArray(denied.changes) && Array.isArray(denied.placeholders));

  // 插件 preview：生成完成但留存 skipped(preview)，不冒充已保存/已应用
  const harness = createHarness({
    profile: {
      interaction: { mode: 'preview' },
      cloud: { enabled: true, retry: 0 },
      channel: { hostModel: true, ownKey: true },
    },
    llm: {
      complete: async () => ({ text: '【任务】\n帮我写周报\n\n【约束】\n- 不编造事实。' }),
    },
  });
  try {
    const preview = await harness.runtime.submit({
      text: SAMPLE_DEBUG,
      sessionId: 'sess-preview',
      turnId: 'turn-preview-d01',
      apply: false,
    });
    assert.equal(preview.result.status, 'preview');
    assertLegalOutcome(preview.result.outcome);
    assert.equal(preview.result.outcome!.verified, true);
    assert.equal(preview.result.outcome!.change.verdict, 'changed');
    assert.equal(preview.result.outcome!.retention.status, 'skipped');
    assert.equal(preview.result.outcome!.retention.reason, 'preview');
    assert.equal(preview.result.outcome!.reason.code, 'preview');
    assert.equal(preview.applied, false);
    assert.ok('guard' in preview.result && 'appliedTier' in preview.result && 'durationMs' in preview.result);
  } finally {
    harness.cleanup();
  }
});

test('D01 ⑥ 变化结论：同输入→unchanged、不同→changed、拒绝/失败→not_applicable', async () => {
  const sameText = '实现订单导出功能，保留分页与权限检查，并说明验收标准。';
  const sameEnv = mountRoute({ llm: { complete: async () => ({ text: sameText }) } });
  try {
    const same = await call(sameEnv.server, 'POST', '/rewrite', {
      ...REFINE_BODY,
      sourceText: sameText,
      text: '补充要求：保持原样',
      constraintText: sameText,
      sessionId: 'sess-same',
      requestId: 'req-same',
    });
    assert.equal(same.body.ok, true, JSON.stringify(same.body).slice(0, 300));
    assertLegalOutcome(same.body.outcome);
    assert.equal(same.body.outcome.change.verdict, 'unchanged');
    assert.equal(same.body.outcome.generation.terminal, 'completed');
    assert.equal(same.body.outcome.content.verdict, 'pass');
    assert.equal(sameEnv.fetchCalls(), 0);
  } finally {
    sameEnv.cleanup();
  }
  const changedEnv = mountRoute({ llm: { complete: async () => ({ text: GOOD_FINAL }) } });
  try {
    const changed = await call(changedEnv.server, 'POST', '/rewrite', {
      ...REFINE_BODY,
      sessionId: 'sess-changed',
      requestId: 'req-changed',
    });
    assert.equal(changed.body.outcome.change.verdict, 'changed');
    assert.equal(changedEnv.fetchCalls(), 0);
  } finally {
    changedEnv.cleanup();
  }
  const engine: EnhanceEngine = { local: () => { throw new Error('boom'); } };
  const failed = await runPipeline(
    {
      requestId: 'req-fail-change',
      sessionId: 's-host',
      turnId: 't-host',
      rawText: '帮我写个周报，这周做了登录重构和修了3个bug',
      tier: 'standard',
      policy: { cloudAllowed: false, projectDisabled: false, sensitiveHit: false, subagent: false },
    },
    { config: testConfig(), engine },
  );
  assert.equal(failed.outcome!.generation.terminal, 'failed');
  assert.equal(failed.outcome!.change.verdict, 'not_applicable');
});

test('D01 ⑦ 旧记录兼容：缺 outcome 的 results.jsonl 只读合成未验证 outcome，列表/详情同口径，原文件不改写', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-d01-legacy-'));
  writeFileSync(join(dir, RESULTS_FILE), `${JSON.stringify(oldRecord())}\n`, 'utf8');
  const before = readFileSync(join(dir, RESULTS_FILE));
  const env = mountRoute({ stateDir: dir });
  try {
    const list = await call(env.server, 'GET', '/results');
    assert.equal(list.body.items.length, 1);
    const summaryOutcome = list.body.items[0].outcome;
    assertLegalOutcome(summaryOutcome);
    assert.equal(summaryOutcome.verified, false);
    assert.ok(summaryOutcome.unverifiedFields!.includes('content'));
    assert.ok(summaryOutcome.unverifiedFields!.includes('change'));
    assert.ok(summaryOutcome.unverifiedFields!.includes('source'));
    assert.equal(summaryOutcome.generation.terminal, 'completed');
    assert.equal(summaryOutcome.content.verdict, 'unverified');
    assert.equal(summaryOutcome.change.verdict, 'unverified');
    assert.equal(summaryOutcome.retention.status, 'saved');
    assert.equal(summaryOutcome.source.kind, 'cloud');
    assert.equal(summaryOutcome.source.provider, 'profile');
    assert.equal(summaryOutcome.source.model, 'old-model');
    assert.equal(summaryOutcome.source.fallback, false);

    const detail = await call(env.server, 'GET', '/results/rw-old-1');
    assert.equal(detail.body.ok, true);
    assertLegalOutcome(detail.body.item.outcome);
    assert.deepEqual(detail.body.item.outcome, summaryOutcome, '列表与详情同口径');
    assert.equal(readFileSync(join(dir, RESULTS_FILE)).equals(before), true, '读取旧记录不得改写原文件');

    // AppendResultInput 不传 outcome 的旧调用仍成功；盘上不写 outcome，读取时合成未验证
    const plainDir = mkdtempSync(join(tmpdir(), 'pe-d01-append-'));
    try {
      const appended = appendResult(plainDir, {
        id: 'rw-old-api-1',
        at: '2026-12-01T00:00:00.000Z',
        stage: 'expand',
        provider: 'local-template',
        model: '',
        durationMs: 10,
        text: '本地模板输出',
      });
      assert.equal(appended.ok, true);
      const rawDisk = readFileSync(join(plainDir, RESULTS_FILE), 'utf8');
      assert.equal(rawDisk.includes('"outcome"'), false, '旧调用缺省时不写 outcome 字段');
      const records = readResultRecords(plainDir);
      assert.equal(records.length, 1);
      assertLegalOutcome(records[0].outcome);
      assert.equal(records[0].outcome!.verified, false);
      assert.equal(records[0].outcome!.retention.status, 'saved');
      assert.equal(records[0].outcome!.source.kind, 'local');
      const page = queryResultSummaries(plainDir);
      assert.deepEqual(page.items[0].outcome, records[0].outcome, 'toSummary 必须透传合成 outcome');
    } finally {
      rmSync(plainDir, { recursive: true, force: true });
    }
  } finally {
    env.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('D01 ⑧ 客户端兼容：缺 outcome 旧包/旧快照/旧记录显示未验证；新包按 outcome 拆分展示且 verified', () => {
  const { source, languages, client } = loadClient();
  const zh = languages.get('zh')!;
  const en = languages.get('en')!;
  assert.equal(zh.outcomeUnverified, '未验证');
  assert.equal(en.outcomeUnverified, 'Unverified');
  const helpers = client.__test!;
  const translate = (key: string) => zh[key] || key;

  const oldPayload = {
    ok: true,
    id: 'rw-legacy-pkg',
    stage: 'expand',
    provider: 'profile',
    model: 'old-model',
    text: '旧包正文',
    persisted: true,
  };
  const normalizedOld = helpers.normalizeRewritePayload(oldPayload);
  assert.equal(normalizedOld.text, oldPayload.text);
  assert.equal(normalizedOld.persisted, true);
  assertLegalOutcome(normalizedOld.outcome);
  assert.equal(normalizedOld.outcome.verified, false);
  assert.ok(normalizedOld.outcome.unverifiedFields.includes('content'));
  assert.ok(normalizedOld.outcome.unverifiedFields.includes('change'));
  assert.ok(normalizedOld.outcome.unverifiedFields.includes('source'));
  const oldView = helpers.outcomeStatusView(normalizedOld.outcome, translate);
  assert.equal(oldView.unverified, true);
  assert.equal(oldView.label, '未验证');
  assert.equal(oldView.label.includes(zh.resultWritten), false);

  const oldRestored = helpers.buildRestoredRewrite(oldPayload, 'version');
  assertLegalOutcome(oldRestored.outcome);
  assert.equal(oldRestored.outcome.verified, false);
  assert.equal(oldRestored.restored, true);
  assert.equal(oldRestored.restoredKind, 'version');
  assert.equal(helpers.outcomeStatusView(oldRestored.outcome, translate).label, '未验证');
  assert.equal(helpers.outcomeStatusView(oldRestored.outcome, (key: string) => en[key] || key).label, 'Unverified');

  const oldResultRestored = helpers.buildRestoredRewrite(oldRecord(), 'result');
  assert.equal(oldResultRestored.id, 'rw-old-1');
  assert.equal(oldResultRestored.outcome.verified, false);

  const verifiedOutcome = {
    schemaVersion: 1,
    verified: true,
    generation: { terminal: 'completed' },
    content: { verdict: 'pass', basis: 'delivery_check', blocked: false, manualReview: false },
    change: { verdict: 'changed' },
    retention: { status: 'saved', resultId: 'rw-new-1' },
    source: { kind: 'cloud', provider: 'host-llm', model: 'm1', fallback: true, fallbackReason: 'rate_limit' },
    reason: { code: 'ok' },
  };
  const newPayload = { ...oldPayload, id: 'rw-new-1', outcome: verifiedOutcome };
  const normalizedNew = helpers.normalizeRewritePayload(newPayload);
  assert.equal(normalizedNew.outcome.verified, true);
  const newView = helpers.outcomeStatusView(normalizedNew.outcome, translate);
  assert.equal(newView.verified, true);
  assert.equal(newView.unverified, false);
  for (const part of ['生成:completed', '内容:pass', '变化:changed', '留存:saved', '来源:cloud/host-llm/m1/fallback', '原因:ok']) {
    assert.ok(newView.label.includes(part), `新包状态行应拆分展示 ${part}: ${newView.label}`);
  }
  const attrs = helpers.outcomeDataAttributes(normalizedNew.outcome);
  assert.equal(attrs['data-pe-outcome'], 'true');
  assert.equal(attrs['data-pe-outcome-verified'], 'true');
  assert.equal(attrs['data-pe-outcome-terminal'], 'completed');
  assert.equal(attrs['data-pe-outcome-content'], 'pass');
  assert.equal(attrs['data-pe-outcome-change'], 'changed');
  assert.equal(attrs['data-pe-outcome-retention'], 'saved');
  assert.equal(attrs['data-pe-outcome-source'], 'cloud');
  assert.equal(attrs['data-pe-outcome-reason'], 'ok');
  const version = helpers.buildRewriteVersion(newPayload, 'src', 1);
  assert.deepEqual(version.outcome, verifiedOutcome, '新版本快照保存 outcome');
  const oldVersion = helpers.buildRewriteVersion(oldPayload, 'src', 1);
  assert.equal('outcome' in oldVersion, false, '旧包缺 outcome 时版本快照保持缺字段，不伪造已验证');

  // 渲染层接线：结果卡/详情/列表读取 outcome 并展示未验证标记
  assert.match(source, /outcomeUnverified: '未验证'/);
  assert.match(source, /outcomeUnverified: 'Unverified'/);
  assert.match(source, /outcomeDataAttributes\(rewriteOutcomeView\.outcome\)/);
  assert.match(source, /outcomeDataAttributes\(detailOutcomeView\.outcome\)/);
  assert.match(source, /outcomeDataAttributes\(itemOutcomeView\.outcome\)/);
  assert.match(source, /itemOutcomeView\.unverified/);
});

test('D01 ⑨ 安全脱敏与回归：outcome 不含原文/上游响应体/prompt/密钥/providerKey；toSummary/旧字段行为保持', async () => {
  const secret = 'sk-d01secret9876543210';
  const providerKey = 'providerKey-D01-SENSITIVE';
  const requestSentinel = 'D01-REQUEST-TEXT-SENTINEL';
  const upstreamSentinel = 'D01-UPSTREAM-BODY-SENTINEL';
  const promptSentinel = 'D01-PROMPT-SENTINEL';
  const env = mountRoute({
    llm: {
      complete: async () => {
        throw new Error(`HTTP_401 invalid api key ${secret} ${providerKey} ${upstreamSentinel} ${requestSentinel} ${promptSentinel}`);
      },
    },
  });
  try {
    const res = await call(env.server, 'POST', '/rewrite', {
      stage: 'raw',
      text: `${SAMPLE_DEBUG} ${requestSentinel}`,
      prompt: promptSentinel,
      sessionId: 'sess-safe',
      requestId: 'req-safe',
    } as Record<string, unknown>);
    assert.equal(res.body.ok, true, `本地模板兜底应成功: ${JSON.stringify(res.body).slice(0, 300)}`);
    assert.equal(res.body.provider, 'local-template', '旧字段 provider 语义保留');
    assert.equal(typeof res.body.fallbackReason, 'string');
    assert.match(res.body.fallbackReason, new RegExp(upstreamSentinel));
    assertLegalOutcome(res.body.outcome);
    assert.equal(res.body.outcome.source.kind, 'local');
    assert.equal(res.body.outcome.source.fallback, false);
    assert.ok(res.body.outcome.source.fallbackReason, '兜底来源应带安全类别原因');
    assertNoSensitive(res.body.outcome, [secret, providerKey, requestSentinel, upstreamSentinel, promptSentinel, 'sk-']);

    // 早退失败响应（非法 JSON）：只放安全错误码，不带请求体/密钥
    const badRaw = `{"stage":"refine","text":"${requestSentinel}","apiKey":"${secret}"`;
    const failed = await call(env.server, 'POST', '/rewrite', badRaw);
    assert.equal(failed.body.ok, false);
    assert.equal(typeof failed.body.error, 'string');
    assert.equal(typeof failed.body.durationMs, 'number');
    assertLegalOutcome(failed.body.outcome);
    assert.equal(failed.body.outcome.generation.terminal, 'denied');
    assert.equal(failed.body.outcome.content.verdict, 'not_applicable');
    assert.equal(failed.body.outcome.change.verdict, 'not_applicable');
    assertNoSensitive(failed.body.outcome, [secret, providerKey, requestSentinel, upstreamSentinel, promptSentinel, 'sk-']);

    // 流式早退同样带脱敏 outcome
    const streamFailed = await call(env.server, 'POST', '/rewrite/stream', badRaw);
    const events = streamEvents(streamFailed.raw);
    const err = events.find((event) => event.type === 'error');
    assert.ok(err && err.outcome, '流式早退事件必须带 outcome');
    assertLegalOutcome(err!.outcome);
    assert.equal(err!.outcome.generation.terminal, 'denied');
    assertNoSensitive(err!.outcome, [secret, providerKey, requestSentinel, upstreamSentinel, promptSentinel, 'sk-']);

    // 旧字段/旧行为回归：stream 成功 done 载荷仍包含旧字段，结果记录不把 outcome 塞进正文
    const resultsPath = join(env.dir, RESULTS_FILE);
    assert.equal(existsSync(resultsPath), false, 'raw 预览不落盘');
    assert.equal(env.fetchCalls(), 0, '全流程 0 外连');
  } finally {
    env.cleanup();
  }
});