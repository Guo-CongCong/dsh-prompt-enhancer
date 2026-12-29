import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildFailureReport,
  classifyFailure,
  isRetryableFailureCode,
  retryDisposition,
  type FailureClass,
} from '../src/core/failure-text.js';
import { withTimeout, type Schedule } from '../src/core/timeouts.js';
import { runPipeline, type EnhanceEngine } from '../src/core/pipeline.js';
import { testConfig } from '../src/testing/mock-host.js';
import { resolveConfig } from '../src/config.js';
import { computeAccessPolicy } from '../src/core/access-policy.js';
import { mountPreviewRoute, PREVIEW_ROUTE_PREFIX } from '../src/host/preview-route.js';
import { SessionTraceRegistry } from '../src/core/retention.js';
import type { EnhanceRequest } from '../src/types.js';

// D08：重试与模型切换分类。全部使用假 clock / 假 schedule / 本地 stub；
// 0 真实模型调用、0 真实外连、0 真实外部等待。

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
    peek: () => value,
    set: (next: number) => {
      value = next;
    },
    advance: (ms: number) => {
      value += ms;
    },
  };
}

function makeFakeSchedule() {
  let seq = 0;
  const active = new Map<number, { id: number; ms: number; fn: () => void; cancelled: boolean; fired: boolean }>();
  const log: Array<{ id: number; ms: number }> = [];
  const schedule: Schedule = (fn, ms) => {
    seq += 1;
    const entry = { id: seq, ms, fn, cancelled: false, fired: false };
    active.set(entry.id, entry);
    log.push({ id: entry.id, ms });
    return {
      cancel: () => {
        entry.cancelled = true;
        active.delete(entry.id);
      },
    };
  };
  const fire = (entry: { id: number; ms: number; fn: () => void; cancelled: boolean; fired: boolean }): boolean => {
    if (entry.cancelled || entry.fired) return false;
    entry.fired = true;
    active.delete(entry.id);
    entry.fn();
    return true;
  };
  return {
    schedule,
    log,
    active,
    pending: () => [...active.values()],
    pendingMs: () => [...active.values()].map((entry) => entry.ms),
    fireNext: (): number | null => {
      const first = active.values().next().value as { id: number; ms: number; fn: () => void; cancelled: boolean; fired: boolean } | undefined;
      if (!first) return null;
      return fire(first) ? first.ms : null;
    },
    fireAll: (): number[] => {
      const all = [...active.values()];
      const fired: number[] = [];
      for (const entry of all) if (fire(entry)) fired.push(entry.ms);
      return fired;
    },
  };
}

async function flush(times = 12): Promise<void> {
  for (let index = 0; index < times; index += 1) await Promise.resolve();
}

async function waitForFake(predicate: () => boolean, maxTicks = 300): Promise<void> {
  for (let index = 0; index < maxTicks; index += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.fail('fake wait condition not reached without real timers');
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

function makeProvider(id: string, name: string, model: string, modelPool: string[] = [], extra: Record<string, unknown> = {}) {
  return {
    id,
    name,
    baseURL: 'https://example.invalid/v1',
    apiKey: 'sk-test12345678',
    model,
    modelPool,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...extra,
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
    clock: ReturnType<typeof makeClock>;
    schedule: ReturnType<typeof makeFakeSchedule>;
    profile?: Record<string, unknown>;
    providers?: Record<string, unknown>;
    secret?: string;
    llm?: Record<string, unknown>;
    returnReserveMs?: number;
    fetchImpl?: (url: string, init: any) => Promise<unknown>;
  } = { clock: makeClock(), schedule: makeFakeSchedule() },
) {
  const dir = mkdtempSync(join(tmpdir(), 'pe-d08-'));
  const previousState = process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  if (options.providers) writeFileSync(join(dir, 'providers.json'), JSON.stringify(options.providers), 'utf8');
  if (options.secret) writeFileSync(join(dir, 'secret.json'), JSON.stringify({ deepseekApiKey: options.secret }), 'utf8');
  const config = configWith(options.profile ?? {});
  const server = makeWebServer();
  const trace = new SessionTraceRegistry();
  let fetchCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: any) => {
    fetchCalls += 1;
    if (options.fetchImpl) return await options.fetchImpl(String(url), init);
    throw new Error('D08 禁止真实外连');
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
      providerFingerprint: 'd08:test',
    });
  const report = mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config,
    clock: options.clock,
    schedule: options.schedule.schedule,
    ...(options.returnReserveMs !== undefined ? { returnReserveMs: options.returnReserveMs } : {}),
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
    cleanup: () => {
      report.dispose?.();
      globalThis.fetch = originalFetch;
      if (previousState === undefined) delete process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
      else process.env.DSH_PROMPT_ENHANCER_STATE_DIR = previousState;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const previous: Record<string, string | undefined> = {};
  for (const key of Object.keys(vars)) {
    previous[key] = process.env[key];
    const value = vars[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const key of Object.keys(vars)) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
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

function pipelineRequest(overrides: Partial<EnhanceRequest> = {}): EnhanceRequest {
  return {
    requestId: 'req-d08-pipeline',
    sessionId: 'sess-d08-pipeline',
    turnId: 'turn-d08-pipeline',
    rawText: '帮我写个周报，这周做了登录重构和修了3个bug',
    tier: 'standard',
    policy: { cloudAllowed: true, projectDisabled: false, sensitiveHit: false, subagent: false },
    ...overrides,
  };
}

function localDraft() {
  const text = '【任务】\n帮我写个周报\n\n【约束】\n- 不编造事实。';
  return { text, skeleton: text, changes: [], placeholders: [], source: 'local' as const };
}

test('D08 ① classifyFailure 七类矩阵、旧 isRetryableFailureCode 兼容与 buildFailureReport 双路径 class', () => {
  const matrix: Array<[string, string, FailureClass]> = [
    ['HTTP_401', 'invalid api key', 'auth'],
    ['AUTH_401', '鉴权失败', 'auth'],
    ['HTTP_403', 'forbidden', 'auth'],
    ['QUOTA_EXCEEDED', 'usage limit', 'quota'],
    ['HTTP_402', 'Insufficient Balance', 'quota'],
    ['BALANCE_402', '余额不足', 'quota'],
    ['HTTP_429', '{"error":"rate limit"}', 'rate_limit'],
    ['RATE_429', 'too many requests', 'rate_limit'],
    ['HTTP_503', 'service unavailable', 'transient'],
    ['NETWORK', 'TypeError: terminated', 'transient'],
    ['NETWORK', 'other side closed', 'transient'],
    ['UNKNOWN', 'ECONNREFUSED', 'unreachable'],
    ['UNKNOWN', 'getaddrinfo ENOTFOUND example.invalid', 'unreachable'],
    ['UNKNOWN', 'Unexpected token < in JSON', 'ambiguous'],
    ['UNKNOWN', 'plain unknown failure', 'ambiguous'],
    ['HTTP_404', 'model_not_found', 'config'],
    ['NOT_API_ENDPOINT', 'text/html', 'config'],
    ['NO_KEY', '', 'config'],
    ['NO_ACTIVE', '', 'config'],
  ];
  for (const [code, detail, expected] of matrix) {
    assert.equal(classifyFailure(code, detail), expected, `${code} / ${detail}`);
  }
  const allowedSame = new Set(['rate_limit', 'transient', 'unreachable']);
  for (const [code, detail, expected] of matrix) {
    const disposition = retryDisposition(code, detail);
    assert.equal(disposition.class, expected);
    assert.equal(disposition.retrySameCandidate, allowedSame.has(expected), `retry ${code}/${detail}`);
    assert.equal(disposition.allowFallbackSwitch, expected !== 'ambiguous');
    assert.equal(disposition.maxAttempts, allowedSame.has(expected) ? 3 : 1);
  }
  // 旧兼容 API 返回值不得变化（旧 failure-text.test.ts 固定）
  assert.equal(isRetryableFailureCode('UNKNOWN', ''), true);
  assert.equal(isRetryableFailureCode('NETWORK', 'other side closed'), true);
  assert.equal(isRetryableFailureCode('HTTP_503', ''), true);
  assert.equal(isRetryableFailureCode('HTTP_401', 'invalid api key'), false);
  assert.equal(isRetryableFailureCode('HTTP_402', 'Insufficient Balance'), false);
  assert.equal(isRetryableFailureCode('HTTP_404', 'model not found'), false);

  const noActive = buildFailureReport([{ name: '本地', code: 'NO_ACTIVE', hint: '未启用配置' }], 'zh');
  assert.equal(noActive?.primary, 'unknown');
  assert.equal(noActive?.class, 'config', 'usable.length===0 早返回分支也必须带 class');
  const noActiveKey = buildFailureReport([{ name: '本地', code: 'NO_KEY', hint: '未配置 key' }], 'zh');
  assert.equal(noActiveKey?.class, 'config', '无可用通道的其他配置码也走早返回分类');
  const normal = buildFailureReport(
    [
      { name: 'A', code: 'HTTP_429', hint: '限流', detail: 'HTTP_429:rate limit' },
      { name: 'B', code: 'QUOTA_EXCEEDED', hint: '额度上限', detail: 'QUOTA_EXCEEDED:usage limit' },
    ],
    'zh',
  );
  assert.equal(normal?.primary, 'quota');
  assert.equal(normal?.class, 'quota');
  const balance = buildFailureReport(
    [{ name: 'A', code: 'HTTP_402', hint: '余额不足', detail: 'HTTP_402:Insufficient Balance' }],
    'zh',
  );
  assert.equal(balance?.primary, 'balance');
  assert.equal(balance?.class, 'quota');
  const ambiguous = buildFailureReport(
    [{ name: 'A', code: 'UNKNOWN', hint: '调用失败', detail: 'Unexpected token < in JSON' }],
    'zh',
  );
  assert.equal(ambiguous?.primary, 'unknown');
  assert.equal(ambiguous?.class, 'ambiguous');
});

test('D08 ② ambiguous：UNKNOWN 与 JSON 解析失败只调用一次，不切候选/全局/宿主/直连，本地收口', async () => {
  // ②-1 直连响应 JSON 解析失败：即使有第二候选、全局候补、宿主、直连全部授权，也不得继续
  {
    const clock = makeClock();
    const schedule = makeFakeSchedule();
    const p1 = makeProvider('p1', '主配置', 'main-model', ['backup-model']);
    const p2 = makeProvider('p2', '候补配置', 'backup-provider-model');
    let calls = 0;
    let hostCalls = 0;
    const env = mountRoute({
      clock,
      schedule,
      providers: providerStore([p1, p2], { enabled: true, order: ['p2'] }),
      secret: 'sk-direct12345678',
      profile: { channel: { order: 'own-key-first', hostModel: true, ownKey: true } },
      fetchImpl: async () => {
        calls += 1;
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => {
            throw new SyntaxError('Unexpected token < in JSON');
          },
          text: async () => '<html>not json</html>',
        };
      },
      llm: {
        listProviders: () => ['deepseek-official'],
        listModels: () => ['deepseek-flash'],
        stream: async function* stream() {
          hostCalls += 1;
          yield { type: 'text-delta', index: 0, text: '不应调用宿主' };
          yield { type: 'finish', reason: 'stop' };
        },
      },
    });
    try {
      const response = await call(env.server, 'POST', '/rewrite', { text: '做一个贪吃蛇小游戏', stage: 'raw' });
      assert.equal(calls, 1, 'ambiguous 只能调用一次已发生的云端尝试');
      assert.equal(hostCalls, 0, '不得切宿主');
      assert.equal(response.body.provider, 'local-template', '按既有本地模板收口');
      assert.equal(response.body.failure?.class, 'ambiguous');
      assert.equal(response.body.failure?.channels?.length, 1);
      assert.equal(response.body.poolAttempts?.length, 1, '第二候选/全局候补不得被调用');
      assert.equal(existsSync(join(env.dir, 'cache.json')), false, 'ambiguous 不写 cache');
      assert.equal(schedule.pending().length, 0);
    } finally {
      env.cleanup();
    }
  }

  // ②-2 宿主返回无网络特征 UNKNOWN：host 多 provider 也不切下一 provider
  {
    const clock = makeClock();
    const schedule = makeFakeSchedule();
    const seen: string[] = [];
    const env = mountRoute({
      clock,
      schedule,
      profile: { channel: { order: 'host-first', hostModel: true, ownKey: false } },
      llm: {
        listProviders: () => ['provider-a', 'provider-b'],
        listModels: () => ['mock-model'],
        stream: async function* stream(options: any) {
          seen.push(String(options.provider));
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'UNKNOWN' } } };
        },
      },
    });
    try {
      const response = await call(env.server, 'POST', '/rewrite', { text: '做一个贪吃蛇小游戏', stage: 'raw' });
      assert.deepEqual(seen, ['provider-a'], 'UNKNOWN 为 ambiguous，禁止自动换下一 provider');
      assert.equal(response.body.provider, 'local-template');
      assert.equal(response.body.failure?.class, 'ambiguous');
      assert.equal(schedule.pending().length, 0);
    } finally {
      env.cleanup();
    }
  }
});

test('D08 ③ terminated / other side closed：transient 保留同候选限次重试，已出字不重试且 health=rate', async () => {
  // 兼容分类：传输层抖动仍是 transient，但旧 NETWORK 重试与 health=rate 口径保留
  assert.equal(retryDisposition('NETWORK', 'terminated').class, 'transient');
  assert.equal(retryDisposition('NETWORK', 'other side closed').class, 'transient');
  assert.equal(retryDisposition('NETWORK', 'socket hang up').retrySameCandidate, true);

  // ③-1 首抛 terminated 后同候选重试一次成功
  {
    const clock = makeClock();
    const schedule = makeFakeSchedule();
    let calls = 0;
    const env = mountRoute({
      clock,
      schedule,
      providers: providerStore([makeProvider('p1', '主配置', 'main-model')]),
      profile: { channel: { order: 'own-key-first', hostModel: false, ownKey: true } },
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) throw new TypeError('terminated');
        return jsonOk('网络恢复后的正文');
      },
    });
    try {
      await withEnv({ DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS: '40', DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS: '5000' }, async () => {
        const pending = call(env.server, 'POST', '/rewrite', { text: '传输层抖动测试', stage: 'raw' });
        await waitForFake(() => calls === 1 && schedule.pendingMs().includes(40));
        assert.equal(schedule.fireNext(), 40, '退避由注入 schedule 驱动，0 真实等待');
        const response = await pending;
        assert.equal(calls, 2, 'terminated 必须在同候选再试一次');
        assert.equal(response.body.provider, 'profile');
        assert.equal(response.body.retries, 1);
        assert.deepEqual(response.body.retryCodes, ['NETWORK']);
        assert.equal(response.body.failure, null);
        assert.equal(schedule.pending().length, 0);
      });
    } finally {
      env.cleanup();
    }
  }

  // ③-2 第二次已出字后 terminated：不重试、partial=true、health=rate、primary=network、class=transient
  {
    const clock = makeClock();
    const schedule = makeFakeSchedule();
    const encoder = new TextEncoder();
    let calls = 0;
    const env = mountRoute({
      clock,
      schedule,
      providers: providerStore([makeProvider('p1', '主配置', 'main-model')]),
      profile: { channel: { order: 'own-key-first', hostModel: false, ownKey: true } },
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) throw new TypeError('terminated');
        let pullStep = 0;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (pullStep === 0) {
              pullStep += 1;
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
      await withEnv({ DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS: '40', DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS: '5000' }, async () => {
        const pending = call(env.server, 'POST', '/rewrite/stream', { text: '做一个贪吃蛇小游戏', stage: 'expand' });
        await waitForFake(() => calls === 1 && schedule.pendingMs().includes(40));
        assert.equal(schedule.fireNext(), 40);
        const response = await pending;
        const events = streamEvents(response.raw);
        const done = events[events.length - 1];
        assert.equal(done?.type, 'done');
        assert.equal(calls, 2, '第二次已出字，不得再重试');
        assert.equal(done?.payload?.provider, 'profile');
        assert.equal(done?.payload?.partial, true);
        assert.equal(done?.payload?.retries, 1);
        assert.deepEqual(done?.payload?.retryCodes, ['NETWORK']);
        const attempts = done?.payload?.poolAttempts as Array<{ health?: string }>;
        assert.equal(attempts.at(-1)?.health, 'rate', 'A-82 兼容口径：terminated 已出字 health=rate');
        assert.equal(done?.payload?.failure?.primary, 'network');
        assert.equal(done?.payload?.failure?.class, 'transient');
        assert.equal(schedule.pending().length, 0);
      });
    } finally {
      env.cleanup();
    }
  }
});

test('D08 ④ auth/quota 同候选不重试；兼容 401 切下一候选与额度 3 候选各一次', async () => {
  // ④-1 主模型 401 → 第二模型成功；401 同候选不重试、不退避，health=error
  {
    const clock = makeClock();
    const schedule = makeFakeSchedule();
    const models: string[] = [];
    const env = mountRoute({
      clock,
      schedule,
      providers: providerStore([makeProvider('p1', '主配置', 'main-model', ['second-model'])]),
      profile: { channel: { order: 'own-key-first', hostModel: false, ownKey: true } },
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        const model = String(body.model ?? '');
        models.push(model);
        if (model === 'main-model') return httpError(401, '{"error":{"message":"invalid api key"}}');
        return jsonOk('备用模型成功');
      },
    });
    try {
      await withEnv({ DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS: '1000', DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS: '180000' }, async () => {
        const response = await call(env.server, 'POST', '/rewrite', { text: '写个爬虫', stage: 'raw' });
        assert.deepEqual(models, ['main-model', 'second-model']);
        assert.equal(response.body.model, 'second-model');
        assert.equal(response.body.modelFallback?.reason, 'error');
        assert.equal(response.body.retries, 0, '401 不得进入同候选退避重试');
        assert.equal(response.body.poolAttempts?.[0]?.health, 'error');
        assert.equal(schedule.log.some((entry) => entry.ms === 1000), false, 'auth 不建退避定时器');
        assert.equal(schedule.pending().length, 0);
      });
    } finally {
      env.cleanup();
    }
  }

  // ④-2 额度错误 3 候选各 1 次，不重试不退避，failure.class=quota
  {
    const clock = makeClock();
    const schedule = makeFakeSchedule();
    let calls = 0;
    const env = mountRoute({
      clock,
      schedule,
      providers: providerStore([makeProvider('p1', '主配置', 'main-model', ['second-model', 'third-model'])]),
      profile: { channel: { order: 'own-key-first', hostModel: false, ownKey: true } },
      fetchImpl: async () => {
        calls += 1;
        return httpError(402, '{"error":{"message":"Insufficient Balance"}}');
      },
    });
    try {
      await withEnv({ DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS: '1000', DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS: '180000' }, async () => {
        const response = await call(env.server, 'POST', '/rewrite', { text: '写个爬虫', stage: 'raw' });
        assert.equal(calls, 3, '额度错误候选各调一次');
        assert.equal(response.body.provider, 'local-template');
        assert.equal(response.body.retries, 0);
        assert.equal(response.body.failure?.primary, 'balance');
        assert.equal(response.body.failure?.class, 'quota');
        assert.equal(response.body.failure?.poolExhausted, true);
        assert.deepEqual(
          response.body.failure?.attempts?.map((item: { model: string; health: string }) => `${item.model}:${item.health}`),
          ['main-model:quota', 'second-model:quota', 'third-model:quota'],
        );
        assert.equal(schedule.log.some((entry) => entry.ms === 1000), false);
        assert.equal(schedule.pending().length, 0);
      });
    } finally {
      env.cleanup();
    }
  }
});

test('D08 ⑤ rate_limit / 5xx 同候选最多 3 次；unreachable 限次退避且受 D07 预算/预留约束', async () => {
  // ⑤-1 429 与 500 各最多 3 次总尝试（2 次退避），全部假 schedule 驱动
  for (const [status, body, backoffs] of [
    [429, '{"error":"rate limit"}', 2],
    [500, '{"error":"server error"}', 2],
  ] as Array<[number, string, number]>) {
    const clock = makeClock();
    const schedule = makeFakeSchedule();
    let calls = 0;
    const env = mountRoute({
      clock,
      schedule,
      providers: providerStore([makeProvider('p1', '主配置', 'main-model')]),
      profile: { channel: { order: 'own-key-first', hostModel: false, ownKey: true } },
      fetchImpl: async () => {
        calls += 1;
        return httpError(status, body);
      },
    });
    try {
      await withEnv({ DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS: '40', DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS: '180000' }, async () => {
        const pending = call(env.server, 'POST', '/rewrite', { text: '做一个贪吃蛇小游戏', stage: 'raw' });
        for (let expected = 1; expected <= 3; expected += 1) {
          if (expected <= backoffs) {
            await waitForFake(() => calls === expected && schedule.pendingMs().some((ms) => ms > 0 && ms < 90_000));
            const fired = schedule.fireNext();
            assert.ok(fired !== null && fired > 0 && fired < 90_000, `第 ${expected} 次退避应由注入 schedule 触发`);
          } else {
            await waitForFake(() => calls === 3);
          }
        }
        const response = await pending;
        assert.equal(calls, 3, `HTTP ${status} 最多 3 次总尝试`);
        assert.equal(response.body.provider, 'local-template');
        assert.equal(response.body.retries, 2);
        assert.equal(response.body.failure?.class, status === 429 ? 'rate_limit' : 'transient');
        assert.equal(response.body.poolAttempts?.at(-1)?.health, status === 429 ? 'rate' : 'error');
        assert.equal(schedule.pending().length, 0);
      });
    } finally {
      env.cleanup();
    }
  }

  // ⑤-2 ECONNREFUSED：unreachable 允许限次退避，但 D07 500ms 预留拦截后续重试
  {
    const clock = makeClock();
    const schedule = makeFakeSchedule();
    let calls = 0;
    const env = mountRoute({
      clock,
      schedule,
      providers: providerStore([makeProvider('p1', '主配置', 'main-model')]),
      profile: { channel: { order: 'own-key-first', hostModel: false, ownKey: true } },
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) {
          clock.advance(3_000);
        } else {
          clock.advance(1_000);
        }
        throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
      },
    });
    try {
      await withEnv({ DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS: '1000', DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS: '5000' }, async () => {
        const pending = call(env.server, 'POST', '/rewrite', { text: '做一个贪吃蛇小游戏', stage: 'raw' });
        await waitForFake(() => calls === 1 && schedule.pendingMs().includes(1000));
        assert.equal(schedule.fireNext(), 1000, '第一次退避：3000+1000+500<5000，允许重试');
        const response = await pending;
        assert.equal(calls, 2, '第二次失败后 4000+1000+500>=5000，必须保留 500ms 返回预留');
        assert.equal(response.body.provider, 'local-template');
        assert.equal(response.body.failure?.primary, 'timeout', '预算拦截按既有 TIMEOUT 收口');
        assert.equal(response.body.failure?.class, 'transient', 'TIMEOUT 分类仍为 transient 但不重试');
        assert.equal(schedule.log.filter((entry) => entry.ms === 1000).length, 1, '不得留下第二次 1s 退避定时器');
        assert.equal(schedule.pending().length, 0);
      });
    } finally {
      env.cleanup();
    }
  }
});

test('D08 ⑥ 冷却复用：quota/rate/error 枚举码落盘，第二请求 skipped=true 0 调用且不落 prompt/key/正文', async () => {
  const prompt = '做一个贪吃蛇小游戏，这是不得落盘的 prompt 正文';
  const cases: Array<{
    label: string;
    body: string;
    expectedClass: FailureClass;
    expectedStatus: 'quota' | 'rate' | 'error';
    expectedCode: string;
    firstCalls: number;
  }> = [
    {
      label: 'quota',
      body: '{"error":{"message":"Insufficient Balance","secret":"sk-upstream-secret-123"}}',
      expectedClass: 'quota',
      expectedStatus: 'quota',
      expectedCode: 'HTTP_402',
      firstCalls: 1,
    },
    {
      label: 'rate_limit',
      body: '{"error":"rate limit","secret":"sk-upstream-secret-123"}',
      expectedClass: 'rate_limit',
      expectedStatus: 'rate',
      expectedCode: 'HTTP_429',
      firstCalls: 3,
    },
    {
      label: 'auth',
      body: '{"error":"invalid api key","secret":"sk-upstream-secret-123"}',
      expectedClass: 'auth',
      expectedStatus: 'error',
      expectedCode: 'HTTP_401',
      firstCalls: 1,
    },
  ];
  for (const item of cases) {
    const clock = makeClock();
    const schedule = makeFakeSchedule();
    let calls = 0;
    const status = Number(item.expectedCode.replace('HTTP_', ''));
    const env = mountRoute({
      clock,
      schedule,
      providers: providerStore([makeProvider('p1', '主配置', 'main-model')]),
      profile: { channel: { order: 'own-key-first', hostModel: false, ownKey: true } },
      fetchImpl: async () => {
        calls += 1;
        return httpError(status, item.body);
      },
    });
    try {
      await withEnv({ DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS: '40', DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS: '180000' }, async () => {
        let first: Awaited<ReturnType<typeof call>>;
        if (item.firstCalls > 1) {
          const pending = call(env.server, 'POST', '/rewrite', { text: prompt, stage: 'raw' });
          for (let expected = 1; expected < item.firstCalls; expected += 1) {
            await waitForFake(() => calls === expected && schedule.pendingMs().some((ms) => ms > 0 && ms < 90_000));
            schedule.fireNext();
          }
          first = await pending;
        } else {
          first = await call(env.server, 'POST', '/rewrite', { text: prompt, stage: 'raw' });
        }
        assert.equal(calls, item.firstCalls, `${item.label}: 首次请求调用次数`);
        assert.equal(first.body.failure?.class, item.expectedClass);
        const state = await call(env.server, 'GET', '/state');
        assert.equal(state.body.lastFailure?.class, item.expectedClass, `${item.label}: lastFailure 与顶层 failure 同口径`);
        assert.equal(first.body.failure?.class, state.body.lastFailure?.class);
        const rawHealth = readFileSync(join(env.dir, 'model-health.json'), 'utf8');
        const health = JSON.parse(rawHealth) as {
          entries: Record<string, { model: string; status: string; errorCode?: string; until?: string }>;
        };
        const entry = Object.values(health.entries).find((value) => value.model === 'main-model');
        assert.equal(entry?.status, item.expectedStatus, `${item.label}: 健康状态枚举`);
        assert.equal(entry?.errorCode, item.expectedCode, `${item.label}: errorCode 只写机器码枚举`);
        assert.equal(Number.isFinite(Date.parse(String(entry?.until))), true);
        assert.equal(rawHealth.includes(prompt), false, `${item.label}: model-health 不得包含 prompt`);
        assert.equal(rawHealth.includes('sk-test12345678'), false, `${item.label}: model-health 不得包含 apiKey`);
        assert.equal(rawHealth.includes('sk-upstream-secret-123'), false, `${item.label}: model-health 不得包含响应正文/上游密钥`);
        assert.equal(rawHealth.includes('Insufficient Balance'), false, `${item.label}: model-health 不得包含响应正文`);
        assert.equal(rawHealth.includes('rate limit'), false, `${item.label}: model-health 不得包含响应正文`);
        assert.equal(rawHealth.includes('invalid api key'), false, `${item.label}: model-health 不得包含响应正文`);

        const beforeSecond = calls;
        const second = await call(env.server, 'POST', '/rewrite', { text: '第二个请求', stage: 'raw' });
        assert.equal(calls, beforeSecond, `${item.label}: 冷却中的候选 0 调用`);
        assert.equal(second.body.provider, 'local-template');
        assert.equal(second.body.failure?.poolExhausted, true);
        assert.equal(Number.isFinite(Date.parse(second.body.failure?.retryAt)), true, `${item.label}: retryAt 有效`);
        assert.equal(second.body.failure?.attempts?.every((attempt: { skipped?: boolean }) => attempt.skipped === true), true);
        assert.equal(second.body.failure?.attempts?.length, 1);
        assert.equal(schedule.pending().length, 0);
      });
    } finally {
      env.cleanup();
    }
  }
});

test('D08 ⑦ C04 授权边界：未授权 profile/global/host/direct 在各类错误矩阵下 0 调用', async () => {
  const codes: Array<[string, () => unknown, FailureClass, number]> = [
    ['ambiguous', () => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => { throw new SyntaxError('Unexpected token'); } }), 'ambiguous', 1],
    ['auth', () => httpError(401, '{"error":"invalid api key"}'), 'auth', 1],
    ['quota', () => httpError(402, '{"error":"Insufficient Balance"}'), 'quota', 1],
    ['config', () => httpError(404, '{"error":"model_not_found"}'), 'config', 1],
    ['rate_limit', () => httpError(429, '{"error":"rate limit"}'), 'rate_limit', 3],
  ];
  for (const [label, makeResponse, expectedClass, expectedCalls] of codes) {
    const clock = makeClock();
    const schedule = makeFakeSchedule();
    const urls: string[] = [];
    let hostCalls = 0;
    const env = mountRoute({
      clock,
      schedule,
      providers: providerStore(
        [
          makeProvider('p1', '授权配置A', 'model-a'),
          makeProvider('p2', '未授权配置B', 'model-b', [], { baseURL: 'https://b.example.invalid/v1' }),
        ],
        { enabled: true, order: ['p2'] },
      ),
      secret: 'sk-direct12345678',
      profile: {
        channel: { order: 'own-key-first', hostModel: false, ownKey: true, allowedProviders: ['p1'] },
      },
      fetchImpl: async (url) => {
        urls.push(url);
        return makeResponse();
      },
      llm: {
        listProviders: () => ['deepseek-official'],
        listModels: () => ['deepseek-flash'],
        stream: async function* stream() {
          hostCalls += 1;
          yield { type: 'text-delta', index: 0, text: '未授权宿主不应调用' };
          yield { type: 'finish', reason: 'stop' };
        },
      },
    });
    try {
      await withEnv({ DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS: '40', DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS: '180000' }, async () => {
        const pending = call(env.server, 'POST', '/rewrite', { text: '做一个贪吃蛇小游戏', stage: 'raw' });
        for (let shot = 0; shot < expectedCalls; shot += 1) {
          if (shot < expectedCalls - 1) {
            await waitForFake(() => urls.length === shot + 1 && schedule.pendingMs().some((ms) => ms > 0 && ms < 90_000));
            schedule.fireNext();
          }
        }
        const response = await pending;
        assert.equal(urls.length, expectedCalls, `${label}: 只调用授权 A 且按分类次数执行`);
        assert.equal(urls.every((url) => url.includes('example.invalid/v1/chat/completions') && !url.includes('b.example')), true);
        assert.equal(hostCalls, 0, `${label}: 未授权 host 0 调用`);
        assert.equal(response.body.provider, 'local-template');
        assert.equal(response.body.failure?.class, expectedClass, `${label}: failure.class 同口径`);
        assert.equal(
          response.body.failure?.channels?.some((channel: { name?: string }) => String(channel.name).includes('未授权配置B')),
          false,
          `${label}: 未授权 B 不得出现在 failure.channels`,
        );
        assert.equal(schedule.pending().length, 0);
      });
    } finally {
      env.cleanup();
    }
  }
});

test('D08 ⑧ 宿主多 provider / 合并 system 重试读分类；每次传 signal 与 remainingMs', async () => {
  const hostProfile = { channel: { order: 'host-first', hostModel: true, ownKey: false } };
  for (const [failureCode, expectedProviders, expectedProvider] of [
    ['UNKNOWN', ['provider-a'], 'local-template'],
    ['HTTP_401', ['provider-a'], 'local-template'],
    ['HTTP_402', ['provider-a'], 'local-template'],
    ['HTTP_429', ['provider-a', 'provider-b'], 'host-llm'],
    ['HTTP_503', ['provider-a', 'provider-b'], 'host-llm'],
  ] as Array<[string, string[], string]>) {
    const clock = makeClock();
    const schedule = makeFakeSchedule();
    const seen: Array<{ provider: string; remainingMs: number; signal: boolean }> = [];
    const env = mountRoute({
      clock,
      schedule,
      profile: hostProfile,
      llm: {
        listProviders: () => ['provider-a', 'provider-b'],
        listModels: () => ['mock-model'],
        stream: async function* stream(options: any) {
          seen.push({
            provider: String(options.provider),
            remainingMs: Number(options.remainingMs),
            signal: options.signal instanceof AbortSignal,
          });
          if (options.provider === 'provider-a') {
            yield { type: 'finish', reason: { kind: 'error', failure: { code: failureCode } } };
            return;
          }
          yield { type: 'text-delta', index: 0, text: '第二 provider 成功' };
          yield { type: 'finish', reason: 'stop' };
        },
      },
    });
    try {
      const response = await call(env.server, 'POST', '/rewrite', { text: '做一个贪吃蛇小游戏', stage: 'raw' });
      assert.deepEqual(seen.map((item) => item.provider), expectedProviders, `${failureCode} 切 provider 行为`);
      assert.equal(response.body.provider, expectedProvider, `${failureCode} 最终通道`);
      for (const item of seen) {
        assert.equal(item.signal, true, '每次宿主调用必须传 signal');
        assert.equal(Number.isFinite(item.remainingMs) && item.remainingMs > 0, true, '每次传剩余 remainingMs');
      }
      if (failureCode === 'UNKNOWN') assert.equal(response.body.failure?.class, 'ambiguous');
      if (failureCode === 'HTTP_401') assert.equal(response.body.failure?.class, 'auth');
      if (failureCode === 'HTTP_402') assert.equal(response.body.failure?.class, 'quota');
      assert.equal(schedule.pending().length, 0);
    } finally {
      env.cleanup();
    }
  }

  // 旧兼容：参数形态错误仍合并 system 重试同一 provider，且每次重算 remainingMs
  {
    const clock = makeClock();
    const schedule = makeFakeSchedule();
    const seen: Array<{ remainingMs: number; count: number }> = [];
    const env = mountRoute({
      clock,
      schedule,
      profile: hostProfile,
      llm: {
        listProviders: () => ['provider-only'],
        listModels: () => ['mock-model'],
        stream: async function* stream(options: any) {
          const messages = Array.isArray(options.messages) ? options.messages : [];
          seen.push({ remainingMs: Number(options.remainingMs), count: messages.length });
          if (seen.length === 1) {
            clock.advance(100_000);
            yield { type: 'finish', reason: { kind: 'error', failure: { code: 'INVALID_MESSAGE' } } };
            return;
          }
          yield { type: 'text-delta', index: 0, text: '合并重试成功' };
          yield { type: 'finish', reason: 'stop' };
        },
      },
    });
    try {
      const response = await call(env.server, 'POST', '/rewrite', { text: '做一个贪吃蛇小游戏', stage: 'raw' });
      assert.equal(response.body.provider, 'host-llm');
      assert.equal(response.body.text, '合并重试成功');
      assert.equal(seen.length, 2);
      assert.equal(seen[0].count, 2);
      assert.equal(seen[1].count, 1);
      assert.ok(seen[1].remainingMs < seen[0].remainingMs, '合并重试前重算剩余');
      assert.equal(schedule.pending().length, 0);
    } finally {
      env.cleanup();
    }
  }
});

test('D08 ⑨ pipeline：非瞬时类只尝试 1 次并保留本地，429/503/unreachable 在既有上限内重试，null 旧路径不变', async () => {
  const config = testConfig({ cloud: { enabled: true, mode: 'rewrite', retry: 2 } });
  const budgets = { totalMs: 5_000, cloudMs: 5_000, guardMs: 50, localMs: 300, interceptMs: 30 };

  for (const error of [
    new Error('HTTP_401:invalid api key'),
    new Error('HTTP_402:Insufficient Balance'),
    new Error('HTTP_404:model_not_found'),
    new Error('UNKNOWN:plain unknown'),
    new Error('Unexpected token < in JSON'),
  ]) {
    const clock = makeClock();
    const schedule = makeFakeSchedule();
    let calls = 0;
    const engine: EnhanceEngine = {
      local: () => localDraft(),
      cloud: async () => {
        calls += 1;
        throw error;
      },
    };
    const result = await runPipeline(pipelineRequest(), { config, engine, clock, schedule: schedule.schedule, budgets });
    assert.equal(calls, 1, `${error.message} 不重试`);
    assert.equal(result.cloudAttempts, 1, 'cloudAttempts 如实记录');
    assert.equal(result.source, 'local', '保留本地结果');
    assert.deepEqual(result.cloudFailure, ['engine_error'], '沿用既有字符串，不落正文');
    assert.notEqual(result.outcome?.generation.terminal, 'cancelled');
    assert.equal(schedule.pending().length, 0);
  }

  for (const error of [
    new Error('HTTP_429:rate limit'),
    new Error('503'),
    Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }),
  ]) {
    const clock = makeClock();
    const schedule = makeFakeSchedule();
    let calls = 0;
    const engine: EnhanceEngine = {
      local: () => localDraft(),
      cloud: async () => {
        calls += 1;
        throw error;
      },
    };
    const result = await runPipeline(pipelineRequest(), { config, engine, clock, schedule: schedule.schedule, budgets });
    assert.equal(calls, 3, `${error.message} 在 maxAttempts=1+cloudRetry=3 内重试`);
    assert.equal(result.cloudAttempts, 3);
    assert.equal(result.source, 'local');
    assert.deepEqual(result.cloudFailure, ['engine_error']);
    assert.equal(schedule.pending().length, 0);
  }

  {
    const clock = makeClock();
    const schedule = makeFakeSchedule();
    const engine: EnhanceEngine = {
      local: () => localDraft(),
      cloud: async () => {
        return null as never;
      },
    };
    const result = await runPipeline(pipelineRequest(), {
      config: testConfig({ cloud: { enabled: true, mode: 'rewrite', retry: 1 } }),
      engine,
      clock,
      schedule: schedule.schedule,
      budgets,
    });
    assert.equal(result.cloudAttempts, 2, 'cloud 返回 null 的旧路径仍按 maxAttempts 重试');
    assert.deepEqual(result.cloudFailure, ['empty_cloud_result']);
    assert.equal(result.source, 'local');
    assert.equal(schedule.pending().length, 0);
  }
});

test('D08 ⑩ pipeline 取消优先 D09 与 D07 共享预算不回归；旧 /state 配置与候选 timeout 不变', async () => {
  const config = testConfig({ cloud: { enabled: true, mode: 'rewrite', retry: 3 } });
  const budgets = { totalMs: 5_000, cloudMs: 5_000, guardMs: 50, localMs: 300, interceptMs: 30 };

  // ⑩-1 外部取消优先：已取消 0 调用、terminal=cancelled
  {
    const clock = makeClock();
    const schedule = makeFakeSchedule();
    const controller = new AbortController();
    controller.abort(new Error('user cancel'));
    let calls = 0;
    const engine: EnhanceEngine = {
      local: () => localDraft(),
      cloud: async () => {
        calls += 1;
        return await new Promise(() => {});
      },
    };
    const result = await runPipeline(pipelineRequest({ requestId: 'req-d08-cancel' }), {
      config,
      engine,
      clock,
      schedule: schedule.schedule,
      budgets,
      signal: controller.signal,
    });
    assert.equal(calls, 0);
    assert.equal(result.cancelled, true);
    assert.equal(result.reasonCode, 'cancelled');
    assert.equal(result.outcome?.generation.terminal, 'cancelled');
    assert.equal(schedule.pending().length, 0);
  }

  // ⑩-2 预算超时仍是 TIMEOUT，不标 cancelled；注入 schedule 正常清理
  {
    const clock = makeClock();
    const schedule = makeFakeSchedule();
    let calls = 0;
    const engine: EnhanceEngine = {
      local: () => localDraft(),
      cloud: async (_input, _local, signal) => {
        calls += 1;
        return await new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(Object.assign(new Error('budget timeout'), { name: 'AbortError' })), {
            once: true,
          });
        });
      },
    };
    const pending = runPipeline(pipelineRequest({ requestId: 'req-d08-budget' }), {
      config,
      engine,
      clock,
      schedule: schedule.schedule,
      budgets,
    });
    await waitForFake(() => schedule.pending().length === 2);
    schedule.fireAll();
    const result = await pending;
    assert.equal(calls, 1);
    assert.equal(result.cloudAttempts, 1);
    assert.equal(result.cancelled, undefined);
    assert.notEqual(result.outcome?.generation.terminal, 'cancelled');
    assert.deepEqual(result.cloudFailure, ['timeout']);
    assert.equal(schedule.pending().length, 0);
  }

  // ⑩-3 旧 /state 配置与候选 timeout 不变；剩余截断只作用于局部变量
  {
    const clock = makeClock();
    const schedule = makeFakeSchedule();
    const providers = providerStore([
      makeProvider('p1', 'Ark', 'main-model', ['backup-model'], { backupTimeoutMs: 45_000 }),
    ]);
    const env = mountRoute({
      clock,
      schedule,
      providers,
      profile: { channel: { order: 'own-key-first', hostModel: false, ownKey: true } },
      fetchImpl: async () => httpError(429, '{"error":"rate limit"}'),
    });
    const providersPath = join(env.dir, 'providers.json');
    try {
      const beforeRaw = readFileSync(providersPath, 'utf8');
      const beforeState = await call(env.server, 'GET', '/state');
      const beforePool = beforeState.body.pool;
      assert.equal(beforePool.backupTimeoutMs, 45_000);
      assert.deepEqual(
        beforePool.candidates.find((item: any) => item.model === 'backup-model'),
        { model: 'backup-model', thinking: 'off', timeoutMs: 45_000 },
      );
      assert.equal(beforePool.candidates.find((item: any) => item.model === 'main-model').timeoutMs, 90_000);

      await withEnv({ DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS: '5000', DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS: '30000' }, async () => {
        const response = await call(env.server, 'POST', '/rewrite', { text: '做一个贪吃蛇小游戏', stage: 'raw' });
        assert.equal(response.body.failure?.primary, 'timeout');
        assert.equal(response.body.failure?.class, 'transient');
        assert.equal(schedule.log.some((entry) => entry.ms === 30_000), false, '退避会侵占预留时不睡眠');
        assert.equal(schedule.pending().length, 0);
      });

      const afterRaw = readFileSync(providersPath, 'utf8');
      assert.equal(afterRaw, beforeRaw, '不得改写 providers.json');
      const afterState = await call(env.server, 'GET', '/state');
      assert.equal(afterState.body.pool.backupTimeoutMs, 45_000);
      assert.deepEqual(afterState.body.pool.candidates, beforePool.candidates);
      assert.equal(afterState.body.lastFailure?.class, 'transient', 'lastFailure.class 与顶层 failure 同口径');
    } finally {
      env.cleanup();
    }
  }
});

test('D08 ⑪ 旧测试固定场景核查：withTimeout 兼容与旧兼容 API 不回归', async () => {
  const schedule = makeFakeSchedule();
  const controller = new AbortController();
  let fallbacks = 0;
  const pending = withTimeout(
    new Promise<string>(() => {}),
    1000,
    () => {
      fallbacks += 1;
      return 'aborted';
    },
    controller.signal,
    schedule.schedule,
  );
  controller.abort(new Error('cancel'));
  const result = await pending;
  assert.equal(result.aborted, true);
  assert.equal(result.value, 'aborted');
  assert.equal(fallbacks, 1);
  assert.equal(schedule.pending().length, 0);

  // 旧固定行为核查（完整断言行由旧 682 条原样验证，本测试只复核分类入口不改变判定）
  assert.equal(retryDisposition('HTTP_429', 'rate limit').retrySameCandidate, true);
  assert.equal(retryDisposition('NETWORK', 'terminated').retrySameCandidate, true);
  assert.equal(retryDisposition('HTTP_401', 'invalid api key').retrySameCandidate, false);
  assert.equal(retryDisposition('HTTP_402', 'Insufficient Balance').retrySameCandidate, false);
  assert.equal(retryDisposition('HTTP_500', 'server error').maxAttempts, 3);
  assert.equal(retryDisposition('UNKNOWN', 'plain unknown').allowFallbackSwitch, false);
  await flush();
});