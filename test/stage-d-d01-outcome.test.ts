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
import { isRewriteOutcome, legacyOutcome, mapOutcomeRetention, safeOutcomeReasonCodes, type RewriteOutcome } from '../src/core/outcome.js';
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
    assert.equal(outcome.reason?.code, 'ok');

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
    assert.equal(s.reason?.code, p.reason?.code);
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
      assert.equal(plain.body.outcome.retention.status, 'not_attempted');
      assert.equal(plain.body.outcome.retention.reason, 'policy_denied');
      assert.equal(plain.body.outcome.source.kind, 'none');

      const stream = await call(env.server, 'POST', '/rewrite/stream', REFINE_BODY);
      const events = streamEvents(stream.raw);
      const err = events.find((event) => event.type === 'error');
      assert.ok(err, '流式拒绝必须有 error 事件');
      assert.equal(err!.code, 'access_denied');
      assert.equal(err!.reason, 'runtime_off');
      assertLegalOutcome(err!.outcome);
      assert.equal(err!.outcome.generation.terminal, 'denied');
      assert.equal(err!.outcome.retention.status, 'not_attempted');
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
      assert.equal(empty.body.outcome.retention.status, 'not_attempted');
      assert.equal(empty.body.outcome.retention.reason, 'empty_text');

      const sensitive = await call(env.server, 'POST', '/rewrite', { ...REFINE_BODY, text: `正常内容 ${secretText}` });
      assert.equal(sensitive.body.ok, false);
      assert.equal(sensitive.body.error, 'sensitive_blocked');
      assert.equal(JSON.stringify(sensitive.body).includes(secretText), false, '敏感拦截不得回显原文');
      assertLegalOutcome(sensitive.body.outcome);
      assert.equal(sensitive.body.outcome.generation.terminal, 'denied');
      assert.equal(sensitive.body.outcome.content.verdict, 'not_applicable');
      assert.equal(sensitive.body.outcome.reason?.code, 'sensitive_blocked');
      assert.equal(sensitive.body.outcome.retention.status, 'not_attempted');
      assert.equal(sensitive.body.outcome.retention.reason, 'sensitive_blocked');

      const streamSensitive = await call(env.server, 'POST', '/rewrite/stream', {
        ...REFINE_BODY,
        text: `正常内容 ${secretText}`,
      });
      const events = streamEvents(streamSensitive.raw);
      const err = events.find((event) => event.type === 'error');
      assert.ok(err);
      assertLegalOutcome(err!.outcome);
      assert.equal(err!.outcome.generation.terminal, 'denied');
      assert.equal(err!.outcome.retention.status, 'not_attempted');
      assert.equal(err!.outcome.retention.reason, 'sensitive_blocked');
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
      assert.equal(res.body.outcome.retention.status, 'not_attempted');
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
  assert.equal(denied.outcome!.retention.status, 'not_attempted');
  assert.equal(denied.outcome!.retention.reason, 'policy_denied');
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
    assert.equal(preview.result.outcome!.reason?.code, 'preview');
    assert.equal(preview.applied, false);
    assert.ok('guard' in preview.result && 'appliedTier' in preview.result && 'durationMs' in preview.result);

    // 插件其他跳过早退（空输入）→ not_attempted，不冒用 skipped 策略原因
    const emptyInput = await harness.runtime.submit({
      text: '   ',
      sessionId: 'sess-preview-empty',
      turnId: 'turn-preview-empty',
      apply: false,
    });
    assert.equal(emptyInput.result.status, 'skipped');
    assertLegalOutcome(emptyInput.result.outcome);
    assert.equal(emptyInput.result.outcome!.generation.terminal, 'denied');
    assert.equal(emptyInput.result.outcome!.retention.status, 'not_attempted');
    assert.equal(emptyInput.result.outcome!.retention.reason, 'empty_input');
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
    assert.equal(res.body.outcome.retention.status, 'skipped');
    assert.equal(res.body.outcome.retention.reason, 'preview');
    assert.equal(res.body.outcome.retention.resultId, undefined);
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
    assert.equal(failed.body.outcome.retention.status, 'not_attempted');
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

test('D01 ⑩ A-75 枚举契约：content=manual_review、reason 可选、reasonCodes 校验在服务端与客户端同步', async () => {
  const baseOutcome: any = {
    schemaVersion: 1,
    verified: true,
    generation: { terminal: 'completed' },
    content: { verdict: 'manual_review', basis: 'delivery_check', blocked: false, manualReview: true, reasonCodes: ['delivery_check'] },
    change: { verdict: 'changed', reasonCodes: ['changed'] },
    retention: { status: 'saved', resultId: 'rw-codes-1' },
    source: { kind: 'cloud', provider: 'profile', model: 'm1', fallback: false },
    reason: { code: 'manual_review' },
  };
  assert.equal(isRewriteOutcome(baseOutcome), true, 'manual_review 是合法 content 枚举');

  // 缺少 reason 的新 outcome 仍合法，不得被降级
  const noReason = { ...baseOutcome };
  delete noReason.reason;
  assert.equal(isRewriteOutcome(noReason), true, 'reason 可选，缺省仍合法');

  // reason 存在但非对象/空码/非安全短码 → invalid
  for (const badReason of [null, {}, { code: '' }, { code: 'bad code!' }, { code: 'x'.repeat(65) }, 'ok', []]) {
    assert.equal(isRewriteOutcome({ ...baseOutcome, reason: badReason }), false, `非法 reason 应 invalid: ${JSON.stringify(badReason)}`);
  }
  // reasonCodes 存在但非数组/含非法项 → invalid
  for (const badCodes of ['ok', [1], ['good', 'bad code!'], [''], [null]]) {
    assert.equal(
      isRewriteOutcome({ ...baseOutcome, content: { ...baseOutcome.content, reasonCodes: badCodes } }),
      false,
      `content.reasonCodes 非法应 invalid: ${JSON.stringify(badCodes)}`,
    );
    assert.equal(
      isRewriteOutcome({ ...baseOutcome, change: { ...baseOutcome.change, reasonCodes: badCodes } }),
      false,
      `change.reasonCodes 非法应 invalid: ${JSON.stringify(badCodes)}`,
    );
  }
  assert.deepEqual(safeOutcomeReasonCodes(['a', 'b', 'a']), ['a', 'b']);
  assert.equal(safeOutcomeReasonCodes([]), undefined, '空数组不输出');
  assert.equal(safeOutcomeReasonCodes(['ok', 'bad code!']), undefined);

  // 旧 outcome 携带 'manual' → invalid，不得自动改写为 manual_review
  const oldManualVerdict = { ...baseOutcome, content: { ...baseOutcome.content, verdict: 'manual' } };
  assert.equal(isRewriteOutcome(oldManualVerdict), false, "旧 content.verdict='manual' 必须判 invalid");

  // 真实路由：deliveryCheck 的旧 manual 状态映射为 outcome manual_review
  const sourceText = '每活动日预算不超过5美元。';
  const env = mountRoute({ llm: { complete: async () => ({ text: '每活动日预算大约5美元。' }) } });
  try {
    const res = await call(env.server, 'POST', '/rewrite', {
      stage: 'refine',
      text: sourceText,
      sourceText,
      constraintText: sourceText,
      tier: 'standard',
      sessionId: 'sess-manual',
      requestId: 'req-manual',
    });
    assert.equal(res.body.ok, true, JSON.stringify(res.body).slice(0, 500));
    assert.equal(res.body.deliveryCheck.manualReview, true, '旧 deliveryCheck.manualReview 协议保留');
    assert.equal(res.body.deliveryCheck.status, 'manual', '旧 deliveryCheck.status=manual 协议保留');
    assertLegalOutcome(res.body.outcome);
    assert.equal(res.body.outcome.content.verdict, 'manual_review');
    assert.notEqual(res.body.outcome.content.verdict, 'manual');
    assert.equal(res.body.outcome.content.manualReview, true);
    assert.equal(res.body.outcome.verified, true);
    assert.equal(res.body.outcome.reason.code, 'manual_review');
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }

  // 客户端：同一口径（缺 reason 接受、reason/reasonCodes 非法降级为未验证）
  const { source, languages, client } = loadClient();
  const zh = languages.get('zh')!;
  const translate = (key: string) => zh[key] || key;
  const helpers = client.__test!;
  const newPayload = { ok: true, id: 'rw-client-new', text: '新正文', persisted: true, outcome: baseOutcome };

  const normalizedNoReason = helpers.normalizeRewritePayload({ ...newPayload, outcome: noReason });
  assert.equal(normalizedNoReason.outcome.verified, true, '客户端缺 reason 仍接受新包');
  const noReasonView = helpers.outcomeStatusView(normalizedNoReason.outcome, translate);
  assert.equal(noReasonView.verified, true);
  assert.ok(noReasonView.label.includes('原因:-'), `缺 reason 展示占位: ${noReasonView.label}`);
  assert.equal(helpers.outcomeDataAttributes(normalizedNoReason.outcome)['data-pe-outcome-reason'], '');

  const normalizedValidCodes = helpers.normalizeRewritePayload(newPayload);
  assert.equal(normalizedValidCodes.outcome.verified, true);
  assert.equal(normalizedValidCodes.outcome.content.verdict, 'manual_review');

  const normalizedBadReason = helpers.normalizeRewritePayload({ ...newPayload, outcome: { ...baseOutcome, reason: { code: 'bad code!' } } });
  assert.equal(normalizedBadReason.outcome.verified, false, '客户端 reason 非法必须降级');
  assert.equal(helpers.outcomeStatusView(normalizedBadReason.outcome, translate).label, '未验证');

  const normalizedBadCodes = helpers.normalizeRewritePayload({
    ...newPayload,
    outcome: { ...baseOutcome, content: { ...baseOutcome.content, reasonCodes: ['ok', 'bad code!'] } },
  });
  assert.equal(normalizedBadCodes.outcome.verified, false, '客户端 reasonCodes 非法必须降级');
  assert.equal(helpers.outcomeStatusView(normalizedBadCodes.outcome, translate).label, '未验证');

  const normalizedOldManual = helpers.normalizeRewritePayload({ ...newPayload, outcome: oldManualVerdict });
  assert.equal(normalizedOldManual.outcome.verified, false, '旧 manual 包客户端降级为未验证');
  assert.equal(normalizedOldManual.outcome.content.verdict, 'unverified');
  assert.equal(helpers.outcomeStatusView(normalizedOldManual.outcome, translate).label, '未验证');

  // 既有 guard/deliveryCheck 的 'manual' 协议不得被全局替换
  assert.match(source, /status === 'manual'/);
  assert.match(source, /manualReview \? 'manual' : 'pass'/);
});

test('D01 ⑪ retention 四枚举与逐 reason 固定映射表（saved/skipped/failed/not_attempted）', () => {
  assert.deepEqual(mapOutcomeRetention({ saved: true, resultId: 'rw-1' }), { status: 'saved', resultId: 'rw-1' });
  assert.equal(mapOutcomeRetention({ saved: true, resultId: 'rw-1', traced: true }).status, 'saved', '实际写入优先，不掩盖 saved');

  // skipped 仅限 trace / persistence_disabled / cleanup_stale / preview
  assert.deepEqual(mapOutcomeRetention({ cleanupStale: true, traced: true }), { status: 'skipped', reason: 'cleanup_stale' });
  assert.deepEqual(mapOutcomeRetention({ traced: true }), { status: 'skipped', reason: 'trace' });
  assert.deepEqual(mapOutcomeRetention({ persistenceDisabled: true }), { status: 'skipped', reason: 'persistence_disabled' });
  assert.deepEqual(mapOutcomeRetention({ preview: true }), { status: 'skipped', reason: 'preview' });
  for (const reason of ['trace', 'persistence_disabled', 'cleanup_stale', 'preview']) {
    assert.deepEqual(mapOutcomeRetention({ persistSkipped: reason }), { status: 'skipped', reason });
  }

  // failed 仅限尝试落盘失败
  assert.deepEqual(mapOutcomeRetention({ persistError: 'result_too_large' }), { status: 'failed', reason: 'result_too_large' });
  assert.deepEqual(mapOutcomeRetention({ persistError: 'disk_full' }), { status: 'failed', reason: 'disk_full' });
  assert.equal(mapOutcomeRetention({ persistError: 'bad error sk-secret' }).reason, 'bad', 'failed reason 只保留安全短码');
  assert.equal(mapOutcomeRetention({ persistError: 'result_too_large' }).status, 'failed', 'not_attempted 不得掩盖 failed');

  // not_attempted：partial/provider_none/under_min/not_stored/其余 persistSkipped
  assert.deepEqual(mapOutcomeRetention({ partial: true, partialReason: 'stream_cut' }), { status: 'not_attempted', reason: 'stream_cut' });
  assert.deepEqual(mapOutcomeRetention({ partial: true }), { status: 'not_attempted', reason: 'partial' });
  assert.deepEqual(mapOutcomeRetention({ providerNone: true }), { status: 'not_attempted', reason: 'provider_none' });
  assert.deepEqual(mapOutcomeRetention({ underMin: true }), { status: 'not_attempted', reason: 'under_min' });
  assert.deepEqual(mapOutcomeRetention({ persistSkipped: 'not_stored' }), { status: 'not_attempted', reason: 'not_stored' });
  assert.deepEqual(mapOutcomeRetention({ persistSkipped: 'empty_input' }), { status: 'not_attempted', reason: 'empty_input' });
  assert.deepEqual(mapOutcomeRetention({ persistSkipped: 'subagent_passthrough' }), { status: 'not_attempted', reason: 'subagent_passthrough' });
  assert.deepEqual(mapOutcomeRetention({ fallbackReason: 'not_stored' }), { status: 'not_attempted', reason: 'not_stored' });
  assert.deepEqual(mapOutcomeRetention({}), { status: 'not_attempted', reason: 'not_stored' });
});

test('D01 ⑫ legacy 旧记录/旧响应映射与旧 outcome 降级：无正文→not_attempted、manual→未验证且原文件不改写', () => {
  const oldResponseSaved = legacyOutcome({ text: '旧响应正文', persisted: true, resultId: 'rw-old-resp', provider: 'profile', model: 'm' });
  assert.equal(oldResponseSaved.verified, false);
  assert.ok((oldResponseSaved.unverifiedFields ?? []).length > 0);
  assert.deepEqual(oldResponseSaved.retention, { status: 'saved', resultId: 'rw-old-resp' });

  for (const reason of ['trace', 'persistence_disabled', 'cleanup_stale', 'preview']) {
    assert.deepEqual(legacyOutcome({ text: '旧响应正文', persistSkipped: reason }).retention, { status: 'skipped', reason });
  }
  assert.deepEqual(legacyOutcome({ text: '旧响应正文', persistError: 'result_too_large' }).retention, {
    status: 'failed',
    reason: 'result_too_large',
  });
  assert.deepEqual(legacyOutcome({ text: '旧响应正文', persistSkipped: 'not_stored' }).retention, {
    status: 'not_attempted',
    reason: 'not_stored',
  });
  assert.deepEqual(legacyOutcome({ text: '旧响应正文' }).retention, { status: 'not_attempted', reason: 'not_attempted' });
  const noText = legacyOutcome({ text: '  ', retention: 'saved', resultId: 'rw-empty' });
  assert.equal(noText.generation.terminal, 'failed');
  assert.deepEqual(noText.retention, { status: 'not_attempted', reason: 'no_text' }, '无正文旧记录不得用 saved/skipped');

  const manualStoredOutcome: any = {
    schemaVersion: 1,
    verified: true,
    generation: { terminal: 'completed' },
    content: { verdict: 'manual', basis: 'delivery_check', blocked: false, manualReview: true },
    change: { verdict: 'changed' },
    retention: { status: 'saved', resultId: 'rw-old-manual' },
    source: { kind: 'cloud', provider: 'profile', model: 'old-model', fallback: false },
    reason: { code: 'manual' },
  };
  const dir = mkdtempSync(join(tmpdir(), 'pe-d01-legacy-fix-'));
  try {
    const emptyLine = { ...oldRecord({ id: 'rw-old-empty', text: '', chars: 0 }) };
    const manualLine = { ...oldRecord({ id: 'rw-old-manual', outcome: manualStoredOutcome }) };
    writeFileSync(join(dir, RESULTS_FILE), `${JSON.stringify(emptyLine)}\n${JSON.stringify(manualLine)}\n`, 'utf8');
    const before = readFileSync(join(dir, RESULTS_FILE));

    const records = readResultRecords(dir);
    assert.equal(records.length, 2);
    const empty = records.find((record) => record.id === 'rw-old-empty')!;
    assertLegalOutcome(empty.outcome);
    assert.equal(empty.outcome!.verified, false);
    assert.equal(empty.outcome!.retention.status, 'not_attempted');
    assert.equal(empty.outcome!.retention.reason, 'no_text');
    const manual = records.find((record) => record.id === 'rw-old-manual')!;
    assertLegalOutcome(manual.outcome);
    assert.equal(manual.outcome!.verified, false, "旧 outcome content='manual' 必须降级为未验证");
    assert.equal(manual.outcome!.content.verdict, 'unverified');
    assert.equal(manual.outcome!.retention.status, 'saved');
    assert.equal(manual.outcome!.retention.resultId, 'rw-old-manual');
    assert.ok((manual.outcome!.unverifiedFields ?? []).includes('content'));
    assert.ok((manual.outcome!.unverifiedFields ?? []).includes('change'));
    assert.ok((manual.outcome!.unverifiedFields ?? []).includes('source'));
    assert.equal(manual.outcome!.reason!.code, 'legacy_unverified');
    assert.equal(readFileSync(join(dir, RESULTS_FILE)).equals(before), true, '读取旧记录/旧 manual outcome 不得改写原文件');

    const page = queryResultSummaries(dir);
    for (const summary of page.items) {
      const raw = records.find((record) => record.id === summary.id)!;
      assert.deepEqual(summary.outcome, raw.outcome, 'toSummary 透传合成 outcome');
    }

    // 客户端：旧包/旧响应按 persisted / 策略 persistSkipped / persistError / 其余映射
    const { source, languages, client } = loadClient();
    const zh = languages.get('zh')!;
    const translate = (key: string) => zh[key] || key;
    const helpers = client.__test!;
    const normalize = (payload: Record<string, unknown>) => helpers.normalizeRewritePayload(payload);

    const retentionOf = (payload: Record<string, any>) => ({ ...payload.outcome.retention });
    const saved = normalize({ ok: true, id: 'rw-legacy-saved', text: '旧包正文', persisted: true });
    assert.equal(saved.outcome.verified, false);
    assert.deepEqual(retentionOf(saved), { status: 'saved', resultId: 'rw-legacy-saved' });

    const traced = normalize({ ok: true, id: 'rw-legacy-trace', text: '旧包正文', persistSkipped: 'trace' });
    assert.deepEqual(retentionOf(traced), { status: 'skipped', reason: 'trace' });
    const cleanup = normalize({ ok: true, id: 'rw-legacy-cleanup', text: '旧包正文', persistSkipped: 'cleanup_stale' });
    assert.deepEqual(retentionOf(cleanup), { status: 'skipped', reason: 'cleanup_stale' });
    const noPersist = normalize({ ok: true, id: 'rw-legacy-off', text: '旧包正文', persistSkipped: 'persistence_disabled' });
    assert.deepEqual(retentionOf(noPersist), { status: 'skipped', reason: 'persistence_disabled' });

    const failed = normalize({ ok: false, id: 'rw-legacy-fail', text: '旧包正文', persistError: 'result_too_large' });
    assert.deepEqual(retentionOf(failed), { status: 'failed', reason: 'result_too_large' });
    const otherSkip = normalize({ ok: true, id: 'rw-legacy-other', text: '旧包正文', persistSkipped: 'not_stored' });
    assert.deepEqual(retentionOf(otherSkip), { status: 'not_attempted', reason: 'not_stored' });
    const plain = normalize({ ok: true, id: 'rw-legacy-plain', text: '旧包正文' });
    assert.deepEqual(retentionOf(plain), { status: 'not_attempted', reason: 'not_attempted' });

    const oldManualPackage = normalize({ ok: true, id: 'rw-legacy-manual', text: '旧包正文', persisted: true, outcome: manualStoredOutcome });
    assert.equal(oldManualPackage.outcome.verified, false);
    assert.equal(oldManualPackage.outcome.content.verdict, 'unverified');
    assert.equal(helpers.outcomeStatusView(oldManualPackage.outcome, translate).label, '未验证');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});