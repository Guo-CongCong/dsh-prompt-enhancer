import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_RETURN_RESERVE_MS,
  MIN_ACTION_WINDOW_MS,
  effectiveReturnReserveMs,
  remainingModelMs,
  withTimeout,
  type Schedule,
} from '../src/core/timeouts.js';
import { runPipeline, type EnhanceEngine } from '../src/core/pipeline.js';
import { testConfig } from '../src/testing/mock-host.js';
import { MockHost } from '../src/testing/mock-host.js';
import { createPromptEnhancer } from '../src/plugin.js';
import { resolveConfig } from '../src/config.js';
import { computeAccessPolicy } from '../src/core/access-policy.js';
import { mountPreviewRoute, PREVIEW_ROUTE_PREFIX } from '../src/host/preview-route.js';
import { SessionTraceRegistry } from '../src/core/retention.js';
import { schemaForScene } from '../src/core/spec-schema.js';
import { measureSpecLength } from '../src/core/rewrite.js';
import type { EnhanceRequest } from '../src/types.js';

// D07：统一截止时间与返回预留。全部用假 clock + 假 schedule，0 真实等待/0 真实模型/0 真实外连。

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
      const first = active.values().next().value as (typeof active extends Map<number, infer V> ? V : never) | undefined;
      if (!first) return null;
      return fire(first) ? first.ms : null;
    },
    fireNewest: (): number | null => {
      const all = [...active.values()];
      const last = all[all.length - 1];
      if (!last) return null;
      return fire(last) ? last.ms : null;
    },
    fireAll: (): number[] => {
      const all = [...active.values()];
      const fired: number[] = [];
      for (const entry of all) {
        if (fire(entry)) fired.push(entry.ms);
      }
      return fired;
    },
  };
}

async function flush(times = 12): Promise<void> {
  for (let index = 0; index < times; index += 1) await Promise.resolve();
}

async function waitForFake(predicate: () => boolean, maxTicks = 200): Promise<void> {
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

function makeProvider(
  id: string,
  name: string,
  model: string,
  modelPool: string[] = [],
  extra: Record<string, unknown> = {},
) {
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

function sendDirect(server: ReturnType<typeof makeWebServer>, method: string, path: string, payload?: unknown) {
  const url = `${PREVIEW_ROUTE_PREFIX}${path}`;
  const handler = findHandler(server, url);
  assert.ok(handler, `route not mounted: ${method} ${url}`);
  const res = makeRes();
  const promise = Promise.resolve(handler(makeReq(method, url, payload), res));
  return { promise, res };
}

function mountRoute(options: {
  clock: ReturnType<typeof makeClock>;
  schedule: ReturnType<typeof makeFakeSchedule>;
  profile?: Record<string, unknown>;
  providers?: Record<string, unknown>;
  secret?: string;
  llm?: Record<string, unknown>;
  returnReserveMs?: number;
  fetchImpl?: (url: string, init: any) => Promise<unknown>;
} = { clock: makeClock(), schedule: makeFakeSchedule() }) {
  const dir = mkdtempSync(join(tmpdir(), 'pe-d07-'));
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
    throw new Error('D07 禁止真实外连');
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
      providerFingerprint: 'd07:test',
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

function genericSpec(total: number): string {
  const sections = schemaForScene('generic', 'zh').sections;
  const headingChars = measureSpecLength(sections.join('\n'), 'zh');
  const body = Math.max(0, total - headingChars);
  const per = Math.floor(body / sections.length);
  return sections
    .map((section, index) => {
      const count = index === sections.length - 1 ? body - per * (sections.length - 1) : per;
      return `${section}\n${'字'.repeat(count)}`;
    })
    .join('\n');
}

const LONG_REFINE_SPEC = [
  '目标',
  '抓取竞品价格并保存为 CSV，字段固定为名称、价格、时间，供每周定价会使用，不采集个人数据。' +
    '为了保证结果可复核，脚本需要保留原始价格文本并记录抓取时间。'.repeat(4),
  '功能',
  '每次最多抓取 50 条，失败重试 3 次；支持批量粘贴 URL，按页面顺序处理。' +
    '遇到重复商品时按 URL 去重，不覆盖已有记录。'.repeat(4),
  '界面与体验',
  '命令行显示进度与失败条目，结束后打印成功、失败和跳过数量。' + '运行过程中不输出无关日志。'.repeat(4),
  '验收',
  '运行后生成 CSV，字段齐全，连续 3 天定时运行无人工干预。' + '失败条目必须写入日志并有重试记录。'.repeat(4),
].join('\n');

const COMPRESSED_SPEC = [
  '目标',
  '抓取竞品价格，输出 CSV，字段为名称、价格、时间。',
  '功能',
  '按 URL 批量抓取，每次最多 50 条，失败重试 3 次。',
  '界面与体验',
  '命令行显示进度与失败条目。',
  '验收',
  '生成 CSV，连续 3 天运行无人工干预。',
].join('\n');

function pipelineRequest(overrides: Partial<EnhanceRequest> = {}): EnhanceRequest {
  return {
    requestId: 'req-d07-pipeline',
    sessionId: 'sess-d07-pipeline',
    turnId: 'turn-d07-pipeline',
    rawText: '帮我写个周报，这周做了登录重构和修了3个 bug',
    tier: 'standard',
    policy: { cloudAllowed: true, projectDisabled: false, sensitiveHit: false, subagent: false },
    ...overrides,
  };
}

function localDraft() {
  const text = '【任务】\n帮我写个周报\n\n【约束】\n- 不编造事实。';
  return { text, skeleton: text, changes: [], placeholders: [], source: 'local' as const };
}

test('D07 ① withTimeout：旧 3/4 参、第 4 参 signal、第 5 参 schedule 三组合与清理', async () => {
  const schedule = makeFakeSchedule();

  // 旧 3 参：成功路径自动取消 fake timer
  const value = Promise.resolve('ok');
  const okResult = await withTimeout(value, 1000, () => 'fallback', undefined, schedule.schedule);
  assert.equal(okResult.value, 'ok');
  assert.equal(okResult.timedOut, false);
  await flush();
  assert.equal(schedule.pending().length, 0, '成功路径必须取消计时器');
  assert.deepEqual(schedule.log.map((item) => item.ms), [1000]);

  // 旧 4 参 + 已取消 signal：不创建计时器，保持 D09 aborted 语义（默认 schedule 不产生真实等待）
  const pre = new AbortController();
  pre.abort(new Error('pre-cancelled'));
  let preFallback = 0;
  const preResult = await withTimeout(
    new Promise<string>(() => {}),
    5000,
    () => {
      preFallback += 1;
      return 'pre';
    },
    pre.signal,
  );
  assert.equal(preResult.aborted, true);
  assert.equal(preResult.timedOut, false);
  assert.equal(preResult.value, 'pre');
  assert.equal(preFallback, 1);

  // 第 4 参 signal + 第 5 参自定义 schedule：等待中取消只触发一次兜底并清理 listener/timer
  const controller = new AbortController();
  let abortFallback = 0;
  const waiting = withTimeout(
    new Promise<string>(() => {}),
    5000,
    () => {
      abortFallback += 1;
      return 'aborted';
    },
    controller.signal,
    schedule.schedule,
  );
  assert.deepEqual(schedule.pendingMs(), [5000]);
  controller.abort(new Error('cancel'));
  const aborted = await waiting;
  assert.equal(aborted.aborted, true);
  assert.equal(aborted.timedOut, false);
  assert.equal(aborted.value, 'aborted');
  assert.equal(abortFallback, 1);
  assert.equal(schedule.pending().length, 0, '取消后必须取消 schedule 句柄');
  controller.abort(new Error('again'));
  await flush();
  assert.equal(abortFallback, 1, 'abort listener 已清理，不重复兜底');

  // 自定义 schedule 触发超时：只走 timedOut，不误标 aborted
  let timeoutFallback = 0;
  const timeoutWait = withTimeout(
    new Promise<string>(() => {}),
    1234,
    () => {
      timeoutFallback += 1;
      return 'timeout';
    },
    undefined,
    schedule.schedule,
  );
  assert.deepEqual(schedule.pendingMs(), [1234]);
  const firedMs = schedule.fireNext();
  assert.equal(firedMs, 1234);
  const timedOut = await timeoutWait;
  assert.equal(timedOut.timedOut, true);
  assert.equal(timedOut.aborted, undefined);
  assert.equal(timedOut.value, 'timeout');
  assert.equal(timeoutFallback, 1);
  assert.equal(schedule.pending().length, 0, '超时路径必须移除 schedule 句柄');
});

test('D07 ② 有效预留硬上限矩阵与 150ms 极小预算旧行为（2 次调用 + TIMEOUT）', async () => {
  assert.equal(DEFAULT_RETURN_RESERVE_MS, 500);
  assert.equal(MIN_ACTION_WINDOW_MS, 1000);
  const matrix: Array<[number | undefined, number, number]> = [
    [undefined, 180_000, 500],
    [undefined, 5_000, 500],
    [undefined, 10_000, 500],
    [undefined, 150, 0],
    [0, 180_000, 0],
    [100, 180_000, 100],
    [5000, 180_000, 500],
    [5000, 3_000, 500],
    [undefined, 3_000, 500],
    [150, 180_000, 150],
  ];
  for (const [configured, total, expected] of matrix) {
    assert.equal(effectiveReturnReserveMs(configured, total), expected, `configured=${configured}, total=${total}`);
  }
  assert.equal(remainingModelMs(10_000, 500, 1_000), 8_500);

  // 150ms 预算 + 120ms 退避：有效预留为 0，首次 + 退避后第二次，第二次后因退避会越过 deadline 停止
  const clock = makeClock();
  const schedule = makeFakeSchedule();
  const providers = providerStore([makeProvider('p1', '限流配置', 'main-model')]);
  let calls = 0;
  const env = mountRoute({
    clock,
    schedule,
    providers,
    profile: { channel: { order: 'own-key-first', hostModel: false, ownKey: true } },
    fetchImpl: async () => {
      calls += 1;
      return httpError(429, '{"error":"rate limit"}');
    },
  });
  try {
    await withEnv(
      { DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS: '120', DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS: '150' },
      async () => {
        const pending = call(env.server, 'POST', '/rewrite', { text: '做一个贪吃蛇小游戏', stage: 'raw' });
        await waitForFake(() => schedule.pendingMs().includes(120));
        assert.equal(calls, 1, '150ms 预算下有效预留 0，首次调用必须真实发生');
        clock.advance(120);
        assert.equal(schedule.fireNext(), 120, '退避 120ms 由注入 schedule 触发，无真实等待');
        const response = await pending;
        assert.equal(calls, 2, '预算只够第一次退避，第二次 429 后必须停');
        assert.equal(response.body.provider, 'local-template');
        assert.equal(response.body.failure?.primary, 'timeout');
        assert.equal(schedule.pending().length, 0, '结束后无残留定时器');
      },
    );
  } finally {
    env.cleanup();
  }
});

test('D07 ③ 路由入口单一 deadline：多候选 + 宿主多 provider 剩余单调不增且保留有效预留', async () => {
  const clock = makeClock();
  const schedule = makeFakeSchedule();
  const providers = providerStore([
    makeProvider('p1', '主配置', 'main-model', ['backup-model'], { backupTimeoutMs: 90_000 }),
  ]);
  const budget = 180_000;
  const reserve = 500;
  const start = clock.peek();
  const observations: Array<{ at: number; timeoutMs: number }> = [];
  const hostRems: number[] = [];
  const env = mountRoute({
    clock,
    schedule,
    providers,
    profile: { channel: { order: 'own-key-first', hostModel: true, ownKey: true } },
    fetchImpl: async () => {
      const timeoutMs = schedule.pendingMs().find((ms) => ms > 0) ?? 0;
      observations.push({ at: clock.peek() - start, timeoutMs });
      clock.advance(observations.length === 1 ? 100_000 : 50_000);
      return httpError(401, '{"error":"invalid api key"}');
    },
    llm: {
      listProviders: () => ['deepseek-account'],
      listModels: () => ['deepseek-flash'],
      stream: async function* stream(options: Record<string, unknown>) {
        hostRems.push(Number(options.remainingMs));
        yield { type: 'text-delta', index: 0, text: '宿主成功正文，满足长度' };
        yield { type: 'finish', reason: 'stop' };
      },
    },
  });
  try {
    await withEnv({ DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS: String(budget) }, async () => {
      const response = await call(env.server, 'POST', '/rewrite', { text: '做一个贪吃蛇小游戏', stage: 'raw' });
      assert.equal(env.fetchCalls(), 2, '主模型 + 备用候选各调用一次');
      assert.equal(observations.length, 2);
      assert.ok(observations[0].timeoutMs <= 90_000);
      assert.equal(observations[0].timeoutMs, 90_000, '首次主模型受 90s 单次上限截断');
      assert.equal(observations[1].timeoutMs, 79_500, '第二次候选共享同一剩余：180000-500-100000');
      assert.ok(observations[1].timeoutMs < observations[0].timeoutMs, '候选调用前剩余单调不增');
      for (const item of observations) {
        assert.ok(
          item.timeoutMs <= budget - reserve - item.at,
          `候选超时 ${item.timeoutMs} 不得超过剩余 ${budget - reserve - item.at}`,
        );
      }
      assert.equal(hostRems.length, 1);
      assert.equal(hostRems[0], 29_500, '宿主通道共享同一剩余：180000-500-150000');
      assert.ok(hostRems[0] < observations[1].timeoutMs, '跨通道剩余继续单调不增');
      assert.ok(hostRems[0] <= budget - reserve - 150_000);
      assert.equal(response.body.provider, 'host-llm');
      assert.equal(schedule.pending().length, 0, '请求结束后无真实/假定时器残留');
    });
  } finally {
    env.cleanup();
  }
});

test('D07 ④ 主/备、全局候补、直连、refine 压缩、underMin 与 backoff 共享剩余且不空等', async () => {
  // ④-1 全局候补 + 直连共享同一 deadline
  {
    const clock = makeClock();
    const schedule = makeFakeSchedule();
    const p1 = makeProvider('p1', '主配置', 'm1');
    const p2 = makeProvider('p2', '候补配置', 'm2', [], { backupTimeoutMs: 90_000 });
    const providers = providerStore([p1, p2], { enabled: true, order: ['p2'] });
    const seen: number[] = [];
    let calls = 0;
    const env = mountRoute({
      clock,
      schedule,
      providers,
      secret: 'sk-direct12345678',
      profile: { channel: { order: 'own-key-first', hostModel: false, ownKey: true } },
      fetchImpl: async () => {
        calls += 1;
        seen.push(Math.max(...schedule.pendingMs()));
        if (calls === 1) {
          clock.advance(100_000);
          return httpError(401, '{"error":"invalid"}');
        }
        if (calls === 2) {
          clock.advance(40_000);
          return httpError(401, '{"error":"invalid"}');
        }
        return jsonOk('直连兜底成功正文');
      },
    });
    try {
      await withEnv({ DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS: '180000' }, async () => {
        const response = await call(env.server, 'POST', '/rewrite', { text: '做一个贪吃蛇小游戏', stage: 'raw' });
        assert.equal(calls, 3, '主配置 → 全局候补 → 直连');
        assert.equal(response.body.provider, 'deepseek-api');
        assert.equal(response.body.text, '直连兜底成功正文');
        assert.deepEqual(seen, [90_000, 79_500, 39_500]);
        for (let i = 1; i < seen.length; i += 1) assert.ok(seen[i] < seen[i - 1]);
        assert.ok(seen[2] <= 180_000 - 500 - 140_000);
        assert.equal(schedule.pending().length, 0);
      });
    } finally {
      env.cleanup();
    }
  }

  // ④-2 refine 压缩共享 deadline；剩余不足 5s 时不发起压缩
  {
    const clock = makeClock();
    const schedule = makeFakeSchedule();
    const providers = providerStore([makeProvider('p1', '主配置', 'main-model', [], { backupTimeoutMs: 90_000 })]);
    const seen: number[] = [];
    let calls = 0;
    const env = mountRoute({
      clock,
      schedule,
      providers,
      profile: { channel: { order: 'own-key-first', hostModel: false, ownKey: true } },
      fetchImpl: async () => {
        calls += 1;
        seen.push(Math.max(...schedule.pendingMs()));
        if (calls === 1) {
          clock.advance(100_000);
          return jsonOk(LONG_REFINE_SPEC);
        }
        return jsonOk(COMPRESSED_SPEC);
      },
    });
    try {
      await withEnv({ DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS: '180000' }, async () => {
        const response = await call(env.server, 'POST', '/rewrite', {
          text: '更简洁，控制在 300 字内',
          stage: 'refine',
          sourceText: '做一个竞品价格爬虫',
          constraintText: LONG_REFINE_SPEC,
          tier: 'deep',
        });
        assert.equal(calls, 2, '首轮改写 + 一次压缩');
        assert.equal(response.body.autoCompressed, 'ok');
        assert.equal(seen[0], 90_000);
        assert.equal(seen[1], 79_500, '压缩与主路径共享同一 deadline');
        assert.ok(seen[1] < seen[0]);
        assert.equal(schedule.pending().length, 0);
      });

      const clock2 = makeClock();
      const schedule2 = makeFakeSchedule();
      let calls2 = 0;
      const env2 = mountRoute({
        clock: clock2,
        schedule: schedule2,
        providers,
        profile: { channel: { order: 'own-key-first', hostModel: false, ownKey: true } },
        fetchImpl: async () => {
          calls2 += 1;
          if (calls2 === 1) {
            clock2.advance(176_000);
            return jsonOk(LONG_REFINE_SPEC);
          }
          return jsonOk(COMPRESSED_SPEC);
        },
      });
      try {
        await withEnv({ DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS: '180000' }, async () => {
          const response = await call(env2.server, 'POST', '/rewrite', {
            text: '更简洁，控制在 300 字内',
            stage: 'refine',
            sourceText: '做一个竞品价格爬虫',
            constraintText: LONG_REFINE_SPEC,
            tier: 'deep',
          });
          assert.equal(calls2, 1, '剩余 3500ms < 5000ms 阈值，不得再发起压缩调用');
          assert.equal(response.body.compressCalls, 0);
          assert.equal(schedule2.pending().length, 0);
        });
      } finally {
        env2.cleanup();
      }
    } finally {
      env.cleanup();
    }
  }

  // ④-3 underMin 定向重试共享剩余；剩余不足时不再发起第二次
  {
    const clock = makeClock();
    const schedule = makeFakeSchedule();
    const providers = providerStore([makeProvider('p1', '主配置', 'main-model', [], { backupTimeoutMs: 90_000 })]);
    const seen: number[] = [];
    let calls = 0;
    const env = mountRoute({
      clock,
      schedule,
      providers,
      profile: { channel: { order: 'own-key-first', hostModel: false, ownKey: true } },
      fetchImpl: async () => {
        calls += 1;
        seen.push(Math.max(...schedule.pendingMs()));
        if (calls === 1) clock.advance(100_000);
        return jsonOk(genericSpec(96));
      },
    });
    try {
      await withEnv({ DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS: '180000' }, async () => {
        const source = '实现一个 Node.js 接口，GET /health 返回 {"ok":true}，带 5 秒超时。';
        const response = await call(env.server, 'POST', '/rewrite', {
          text: source,
          sourceText: source,
          constraintText: '',
          stage: 'expand',
        });
        assert.equal(calls, 2, 'underMin 定向重试一次');
        assert.equal(response.body.underMinRetry?.attempted, true);
        assert.equal(seen[0], 90_000);
        assert.equal(seen[1], 79_500, 'underMin 重试共享同一 deadline 剩余');
        assert.equal(schedule.pending().length, 0);
      });

      const clock2 = makeClock();
      const schedule2 = makeFakeSchedule();
      let calls2 = 0;
      const env2 = mountRoute({
        clock: clock2,
        schedule: schedule2,
        providers,
        profile: { channel: { order: 'own-key-first', hostModel: false, ownKey: true } },
        fetchImpl: async () => {
          calls2 += 1;
          clock2.advance(180_000);
          return jsonOk(genericSpec(96));
        },
      });
      try {
        await withEnv({ DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS: '180000' }, async () => {
          const source = '实现一个 Node.js 接口，GET /health 返回 {"ok":true}，带 5 秒超时。';
          const response = await call(env2.server, 'POST', '/rewrite', {
            text: source,
            sourceText: source,
            constraintText: '',
            stage: 'expand',
          });
          assert.equal(calls2, 1, '剩余 <=0 时不得发起 underMin 重试');
          assert.equal(response.body.failure, 'underMin');
          assert.equal(schedule2.pending().length, 0);
        });
      } finally {
        env2.cleanup();
      }
    } finally {
      env.cleanup();
    }
  }

  // ④-4 backoff 会侵占有效返回预留时：不睡眠、不重试
  {
    const clock = makeClock();
    const schedule = makeFakeSchedule();
    const providers = providerStore([makeProvider('p1', '限流配置', 'main-model')]);
    let calls = 0;
    const env = mountRoute({
      clock,
      schedule,
      providers,
      profile: { channel: { order: 'own-key-first', hostModel: false, ownKey: true } },
      fetchImpl: async () => {
        calls += 1;
        return httpError(429, '{"error":"rate limit"}');
      },
    });
    try {
      await withEnv(
        { DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS: '5000', DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS: '30000' },
        async () => {
          const response = await call(env.server, 'POST', '/rewrite', { text: '做一个贪吃蛇小游戏', stage: 'raw' });
          assert.equal(calls, 1, '退避 30s + 500ms 预留 >= 5s 预算，不能睡眠/重试');
          assert.equal(response.body.failure?.primary, 'timeout');
          assert.equal(schedule.log.some((entry) => entry.ms === 30_000), false, '不得留下 30s 退避定时器');
          assert.equal(schedule.pending().length, 0);
        },
      );
    } finally {
      env.cleanup();
    }
  }
});

test('D07 ⑤ 宿主多 provider / 合并重试 / stream·complete·chat 每次重算剩余并传递 signal+remainingMs', async () => {
  const hostProfile = { channel: { order: 'host-first', hostModel: true, ownKey: false } };

  // ⑤-1 多 provider：第二个 provider 前重算剩余，剩余 <=0 停且不试下一 provider
  {
    const clock = makeClock();
    const schedule = makeFakeSchedule();
    const seen: Array<{ provider: string; remainingMs: number; hasSignal: boolean }> = [];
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
            hasSignal: Boolean(options.signal),
          });
          if (options.provider === 'provider-a') {
            clock.advance(100_000);
            yield { type: 'finish', reason: { kind: 'error', failure: { code: 'MISSING_CREDENTIAL' } } };
            return;
          }
          yield { type: 'text-delta', index: 0, text: '第二 provider 成功' };
          yield { type: 'finish', reason: 'stop' };
        },
      },
    });
    try {
      await withEnv({ DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS: '180000' }, async () => {
        const response = await call(env.server, 'POST', '/rewrite', { text: '做一个贪吃蛇小游戏', stage: 'raw' });
        assert.equal(response.body.provider, 'host-llm');
        assert.equal(response.body.text, '第二 provider 成功');
        assert.equal(seen.length, 2);
        assert.equal(seen[0].remainingMs, 90_000);
        assert.equal(seen[1].remainingMs, 79_500);
        assert.equal(seen[0].hasSignal, true);
        assert.equal(seen[1].hasSignal, true);
        assert.equal(schedule.pending().length, 0);
      });
    } finally {
      env.cleanup();
    }
  }

  // ⑤-2 参数错误时合并 system 重试同一 provider 前重算剩余
  {
    const clock = makeClock();
    const schedule = makeFakeSchedule();
    const seen: Array<{ remainingMs: number; messageCount: number }> = [];
    const env = mountRoute({
      clock,
      schedule,
      profile: hostProfile,
      llm: {
        listProviders: () => ['provider-only'],
        listModels: () => ['mock-model'],
        stream: async function* stream(options: any) {
          const messages = Array.isArray(options.messages) ? options.messages : [];
          seen.push({ remainingMs: Number(options.remainingMs), messageCount: messages.length });
          if (seen.length === 1) {
            clock.advance(100_000);
            yield { type: 'finish', reason: { kind: 'error', failure: { code: 'INVALID_REQUEST_FORMAT' } } };
            return;
          }
          yield { type: 'text-delta', index: 0, text: '合并重试成功' };
          yield { type: 'finish', reason: 'stop' };
        },
      },
    });
    try {
      await withEnv({ DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS: '180000' }, async () => {
        const response = await call(env.server, 'POST', '/rewrite', { text: '做一个贪吃蛇小游戏', stage: 'raw' });
        assert.equal(response.body.provider, 'host-llm');
        assert.equal(response.body.text, '合并重试成功');
        assert.equal(seen.length, 2);
        assert.equal(seen[0].remainingMs, 90_000);
        assert.equal(seen[0].messageCount, 2);
        assert.equal(seen[1].remainingMs, 79_500, '合并 system 重试前重算剩余');
        assert.equal(seen[1].messageCount, 1, '合并为单条 user');
        assert.equal(schedule.pending().length, 0);
      });
    } finally {
      env.cleanup();
    }
  }

  // ⑤-3 第一个 provider 失败后剩余 <=0：立即停止，不试下一 provider
  {
    const clock = makeClock();
    const schedule = makeFakeSchedule();
    const tried: string[] = [];
    const env = mountRoute({
      clock,
      schedule,
      profile: hostProfile,
      llm: {
        listProviders: () => ['provider-a', 'provider-b'],
        listModels: () => ['mock-model'],
        stream: async function* stream(options: any) {
          tried.push(String(options.provider));
          clock.advance(200_000);
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'MISSING_CREDENTIAL' } } };
        },
      },
    });
    try {
      await withEnv({ DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS: '180000' }, async () => {
        const response = await call(env.server, 'POST', '/rewrite', { text: '做一个贪吃蛇小游戏', stage: 'raw' });
        assert.deepEqual(tried, ['provider-a'], '剩余 <=0 后不得尝试 provider-b');
        assert.equal(response.body.provider, 'local-template');
        assert.equal(response.body.failure?.primary, 'timeout');
        assert.equal(schedule.pending().length, 0);
      });
    } finally {
      env.cleanup();
    }
  }

  // ⑤-4 complete + chat：每次调用前重算剩余，options 带 signal 与 remainingMs
  {
    const clock = makeClock();
    const schedule = makeFakeSchedule();
    const seen: Array<{ kind: string; remainingMs: number; hasSignal: boolean }> = [];
    const env = mountRoute({
      clock,
      schedule,
      profile: hostProfile,
      llm: {
        complete: async (request: any) => {
          seen.push({ kind: 'complete', remainingMs: Number(request.remainingMs), hasSignal: Boolean(request.signal) });
          clock.advance(100_000);
          return { text: '' };
        },
        chat: async (request: any) => {
          seen.push({ kind: 'chat', remainingMs: Number(request.remainingMs), hasSignal: Boolean(request.signal) });
          return { text: 'chat 通道成功' };
        },
      },
    });
    try {
      await withEnv({ DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS: '180000' }, async () => {
        const response = await call(env.server, 'POST', '/rewrite', { text: '做一个贪吃蛇小游戏', stage: 'raw' });
        assert.equal(response.body.provider, 'host-llm');
        assert.equal(response.body.text, 'chat 通道成功');
        assert.equal(seen.length, 2);
        assert.deepEqual(seen.map((item) => item.kind), ['complete', 'chat']);
        assert.equal(seen[0].remainingMs, 90_000);
        assert.equal(seen[1].remainingMs, 79_500, 'chat 前重算同一剩余');
        assert.equal(seen[0].hasSignal, true);
        assert.equal(seen[1].hasSignal, true);
        assert.equal(schedule.pending().length, 0);
      });
    } finally {
      env.cleanup();
    }
  }
});

test('D07 ⑥ 重复 requestId / D06 inflight waiter 超时只结束本 waiter，不取消共享 promise、不二次调用', async () => {
  const body = { text: '做一个贪吃蛇小游戏', stage: 'raw', requestId: 'req-d07-waiter', sessionId: 'sess-d07-waiter' };

  // ⑥-1 D05 幂等 inflight waiter
  {
    const clock = makeClock();
    const schedule = makeFakeSchedule();
    let resolveFetch!: (value: unknown) => void;
    const pendingFetch = new Promise<unknown>((resolvePromise) => {
      resolveFetch = resolvePromise;
    });
    let calls = 0;
    const env = mountRoute({
      clock,
      schedule,
      providers: providerStore([makeProvider('p1', '主配置', 'main-model')]),
      profile: { channel: { order: 'own-key-first', hostModel: false, ownKey: true }, persistence: { enabled: true } },
      fetchImpl: async () => {
        calls += 1;
        return await pendingFetch;
      },
    });
    try {
      await withEnv({ DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS: '5000' }, async () => {
        const first = sendDirect(env.server, 'POST', '/rewrite', body);
        await waitForFake(() => calls === 1 && schedule.pending().length === 1);
        const second = sendDirect(env.server, 'POST', '/rewrite', body);
        await waitForFake(() => schedule.pending().length === 2);
        // 较新的定时器是本次 waiter 的 deadline；只触发它
        assert.equal(schedule.fireNewest(), 4_500);
        await second.promise;
        assert.equal(calls, 1, 'waiter 超时不得发起第二次模型调用');
        const secondBody = JSON.parse(second.res.out.body);
        assert.equal(secondBody.ok, false);
        assert.match(String(secondBody.error), /TIMEOUT/);
        assert.equal(existsSync(join(env.dir, 'results.jsonl')), false, 'waiter 超时不写结果');
        assert.equal(schedule.pending().length, 1, '共享请求的定时器仍存活，未被取消');
        assert.equal(first.res.writableEnded, false, '原共享请求仍在途');
        resolveFetch(jsonOk('共享请求最终成功'));
        await first.promise;
        const firstBody = JSON.parse(first.res.out.body);
        assert.equal(firstBody.ok, true);
        assert.equal(firstBody.provider, 'profile');
        assert.equal(firstBody.text, '共享请求最终成功');
        assert.equal(schedule.pending().length, 0);
      });
    } finally {
      env.cleanup();
    }
  }

  // ⑥-2 D06 operation inflight waiter（关闭持久化，仅走操作表）
  {
    const clock = makeClock();
    const schedule = makeFakeSchedule();
    let resolveFetch!: (value: unknown) => void;
    const pendingFetch = new Promise<unknown>((resolvePromise) => {
      resolveFetch = resolvePromise;
    });
    let calls = 0;
    const env = mountRoute({
      clock,
      schedule,
      providers: providerStore([makeProvider('p1', '主配置', 'main-model')]),
      profile: { channel: { order: 'own-key-first', hostModel: false, ownKey: true }, persistence: { enabled: false } },
      fetchImpl: async () => {
        calls += 1;
        return await pendingFetch;
      },
    });
    try {
      await withEnv({ DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS: '5000' }, async () => {
        const first = sendDirect(env.server, 'POST', '/rewrite', body);
        await waitForFake(() => calls === 1 && schedule.pending().length === 1);
        const second = sendDirect(env.server, 'POST', '/rewrite', body);
        await waitForFake(() => schedule.pending().length === 2);
        assert.equal(schedule.fireNewest(), 4_500);
        await second.promise;
        assert.equal(calls, 1, 'D06 waiter 超时不得二次付费调用');
        const secondBody = JSON.parse(second.res.out.body);
        assert.equal(secondBody.ok, false);
        assert.match(String(secondBody.error), /TIMEOUT/);
        assert.equal(secondBody.attached, undefined);
        assert.equal(existsSync(join(env.dir, 'results.jsonl')), false);
        assert.equal(schedule.pending().length, 1);
        resolveFetch(jsonOk('D06 原操作最终成功'));
        await first.promise;
        const firstBody = JSON.parse(first.res.out.body);
        assert.equal(firstBody.ok, true);
        assert.equal(firstBody.text, 'D06 原操作最终成功');
        assert.equal(schedule.pending().length, 0);
      });
    } finally {
      env.cleanup();
    }
  }
});

test('D07 ⑦ pipeline 云端尝试共享 totalMs、传 signal+schedule、cloudAttempts 如实', async () => {
  const clock = makeClock();
  const schedule = makeFakeSchedule();
  const cloudRemaining: number[] = [];
  const engine: EnhanceEngine = {
    local: () => localDraft(),
    cloud: async (_input, _local, signal, attempt = 0) => {
      assert.equal(signal instanceof AbortSignal, true);
      cloudRemaining.push(clampObserved(schedule));
      clock.advance(attempt === 0 ? 2_000 : 3_000);
      return null as never;
    },
  };
  function clampObserved(s: ReturnType<typeof makeFakeSchedule>) {
    return Math.max(...s.pendingMs());
  }
  const config = testConfig({ cloud: { enabled: true, mode: 'rewrite', retry: 5 } });
  const result = await runPipeline(pipelineRequest(), {
    config,
    engine,
    clock,
    schedule: schedule.schedule,
    budgets: { totalMs: 5_000, cloudMs: 5_000, guardMs: 50, localMs: 300, interceptMs: 30 },
  });
  assert.equal(result.cloudAttempts, 2, '第三次剩余 <=0 不调用云端，cloudAttempts 如实');
  assert.equal(cloudRemaining.length, 2);
  assert.deepEqual(schedule.log.map((entry) => entry.ms), [4_500, 4_500, 2_500, 2_500], '每次尝试 timeout 与预算 timer 都用注入 schedule');
  assert.equal(schedule.pending().length, 0, '所有局部定时器结束后清理');
  assert.equal(result.cancelled, undefined);
  assert.notEqual(result.outcome?.generation.terminal, 'cancelled');

  // 外部 signal 取消：withTimeout 第 4 参 signal 生效，只剩 1 次调用即 cancelled
  {
    const clock2 = makeClock();
    const schedule2 = makeFakeSchedule();
    const controller = new AbortController();
    let cloudCalls = 0;
    const cancelEngine: EnhanceEngine = {
      local: () => localDraft(),
      cloud: async () => {
        cloudCalls += 1;
        return await new Promise(() => {});
      },
    };
    const pending = runPipeline(pipelineRequest(), {
      config: testConfig({ cloud: { enabled: true, mode: 'rewrite', retry: 3 } }),
      engine: cancelEngine,
      clock: clock2,
      schedule: schedule2.schedule,
      budgets: { totalMs: 5_000, cloudMs: 5_000, guardMs: 50, localMs: 300, interceptMs: 30 },
      signal: controller.signal,
    });
    await waitForFake(() => schedule2.pending().length === 2);
    controller.abort(new Error('external cancel'));
    const cancelled = await pending;
    assert.equal(cloudCalls, 1);
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.outcome?.generation.terminal, 'cancelled');
    assert.equal(cancelled.cloudAttempts, 1);
    assert.equal(schedule2.pending().length, 0);
  }
});

test('D07 ⑧ buildFullView 透传 clock/schedule；createPromptEnhancer 运行时 options 透传 schedule', async () => {
  // ⑧-1 /preview view=full：durationMs 由注入时钟计算（每次 now +7，因此差值必为 7 的倍数且 >0）
  {
    const clock = makeClock(BASE_TIME, 7);
    const schedule = makeFakeSchedule();
    const env = mountRoute({ clock, schedule });
    try {
      const response = await call(env.server, 'POST', '/preview', { text: '做一个贪吃蛇小游戏', view: 'full' });
      assert.equal(response.body.ok, true, JSON.stringify(response.body));
      assert.equal(typeof response.body.durationMs, 'number');
      assert.ok(response.body.durationMs > 0);
      assert.equal(response.body.durationMs % 7, 0, 'buildFullView 必须使用注入 clock，而不是 Date.now');
      assert.equal(schedule.pending().length, 0);
    } finally {
      env.cleanup();
    }
  }

  // ⑧-2 createPromptEnhancer -> PromptEnhancerRuntime -> runPipeline 透传 schedule
  {
    const clock = makeClock();
    const schedule = makeFakeSchedule();
    const host = new MockHost({});
    const dir = mkdtempSync(join(tmpdir(), 'pe-d07-plugin-'));
    let runtime: ReturnType<typeof createPromptEnhancer> | undefined;
    try {
      runtime = createPromptEnhancer({
        ctx: host.ctx,
        cwd: process.cwd(),
        stateDir: dir,
        layers: {
          profile: {
            defaultTier: 'standard',
            cloud: { enabled: true },
            channel: { hostModel: true, ownKey: false },
          },
          cwd: process.cwd(),
        },
        clock,
        schedule: schedule.schedule,
        llm: {
          complete: async () => await new Promise<{ text: string }>(() => {}),
        },
        stdout: () => {},
        watchdogMs: 0,
      });
      const submitPromise = host.submit('帮我写个周报，这周做了登录重构和修了3个bug', { turnId: 'd07-plugin' });
      await waitForFake(() => schedule.pending().length >= 2);
      assert.ok(schedule.log.some((entry) => entry.ms === 2_500), 'pipeline 云端预算应落在注入 schedule 上');
      schedule.fireAll();
      const message = await submitPromise;
      assert.equal(typeof message.text, 'string');
      assert.equal(schedule.pending().length, 0, '提交完成后注入 schedule 无残留');
    } finally {
      runtime?.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('D07 ⑨ 预算超时与 D09 取消区分：外取消优先 terminal=cancelled；预算超时为 TIMEOUT 不标 cancelled', async () => {
  const config = testConfig({ cloud: { enabled: true, mode: 'rewrite', retry: 3 } });
  // 预算超时：假 schedule 触发预算/withTimeout 定时器，cloud 信号被 abort，但不标记 cancelled
  {
    const clock = makeClock();
    const schedule = makeFakeSchedule();
    let cloudCalls = 0;
    let observedSignal: AbortSignal | undefined;
    const engine: EnhanceEngine = {
      local: () => localDraft(),
      cloud: async (_input, _local, signal) => {
        cloudCalls += 1;
        observedSignal = signal;
        return await new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(Object.assign(new Error('budget timeout'), { name: 'AbortError' })), {
            once: true,
          });
        });
      },
    };
    const promise = runPipeline(pipelineRequest({ requestId: 'req-d07-timeout' }), {
      config,
      engine,
      clock,
      schedule: schedule.schedule,
      budgets: { totalMs: 5_000, cloudMs: 5_000, guardMs: 50, localMs: 300, interceptMs: 30 },
    });
    await waitForFake(() => schedule.pending().length === 2);
    schedule.fireAll();
    const result = await promise;
    assert.equal(cloudCalls, 1);
    assert.equal(observedSignal?.aborted, true, '预算超时必须 abort 当前 controller');
    assert.equal(result.cloudAttempts, 1);
    assert.equal(result.cancelled, undefined, '预算超时不是取消');
    assert.notEqual(result.outcome?.generation.terminal, 'cancelled');
    assert.notEqual(result.reasonCode, 'cancelled');
    assert.equal(schedule.pending().length, 0);
  }

  // 外部取消优先：取消后即使定时器未触发也立即取消并清理
  {
    const clock = makeClock();
    const schedule = makeFakeSchedule();
    const controller = new AbortController();
    let cloudCalls = 0;
    const engine: EnhanceEngine = {
      local: () => localDraft(),
      cloud: async () => {
        cloudCalls += 1;
        return await new Promise(() => {});
      },
    };
    const promise = runPipeline(pipelineRequest({ requestId: 'req-d07-cancel' }), {
      config,
      engine,
      clock,
      schedule: schedule.schedule,
      budgets: { totalMs: 5_000, cloudMs: 5_000, guardMs: 50, localMs: 300, interceptMs: 30 },
      signal: controller.signal,
    });
    await waitForFake(() => schedule.pending().length === 2);
    controller.abort(new Error('user cancel'));
    const result = await promise;
    assert.equal(cloudCalls, 1);
    assert.equal(result.cancelled, true);
    assert.equal(result.reasonCode, 'cancelled');
    assert.equal(result.outcome?.generation.terminal, 'cancelled');
    assert.equal(schedule.pending().length, 0);
  }

  // 路由预算超时：本地降级且 failure.primary=timeout，不是取消；所有假定时器已清理
  {
    const clock = makeClock();
    const schedule = makeFakeSchedule();
    let calls = 0;
    const env = mountRoute({
      clock,
      schedule,
      providers: providerStore([makeProvider('p1', '超时配置', 'main-model')]),
      profile: { channel: { order: 'own-key-first', hostModel: false, ownKey: true } },
      fetchImpl: async (_url, init) => {
        calls += 1;
        return await new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('AbortError'), { name: 'AbortError' })), {
            once: true,
          });
        });
      },
    });
    try {
      await withEnv({ DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS: '5000' }, async () => {
        const pending = call(env.server, 'POST', '/rewrite', { text: '做一个贪吃蛇小游戏', stage: 'raw' });
        await waitForFake(() => calls === 1 && schedule.pending().length === 1);
        assert.equal(schedule.fireNext(), 4_500);
        const response = await pending;
        assert.equal(calls, 1);
        assert.equal(response.body.provider, 'local-template');
        assert.equal(response.body.failure?.primary, 'timeout');
        assert.equal(response.body.outcome?.generation?.terminal === 'cancelled', false);
        assert.equal(schedule.pending().length, 0);
      });
    } finally {
      env.cleanup();
    }
  }
});

test('D07 ⑩ /state 配置与候选 timeout 不变、profile 文件只读、旧 env 预算/退避不回归', async () => {
  const clock = makeClock();
  const schedule = makeFakeSchedule();
  const providers = providerStore([
    makeProvider('p1', 'Ark', 'main-model', ['backup-model'], { backupTimeoutMs: 45_000 }),
  ]);
  let calls = 0;
  const env = mountRoute({
    clock,
    schedule,
    providers,
    profile: { channel: { order: 'own-key-first', hostModel: false, ownKey: true } },
    fetchImpl: async () => {
      calls += 1;
      clock.advance(4_500);
      return httpError(429, '{"error":"rate limit"}');
    },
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
    assert.equal(
      beforePool.candidates.find((item: any) => item.model === 'main-model').timeoutMs,
      90_000,
    );

    await withEnv({ DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS: '5000' }, async () => {
      const response = await call(env.server, 'POST', '/rewrite', { text: '做一个贪吃蛇小游戏', stage: 'raw' });
      assert.equal(calls, 1);
      assert.equal(response.body.failure?.primary, 'timeout');
      assert.equal(schedule.log.some((entry) => entry.ms === 30_000), false, '默认 429 退避不睡眠');
      assert.equal(schedule.pending().length, 0);
    });

    const afterRaw = readFileSync(providersPath, 'utf8');
    assert.equal(afterRaw, beforeRaw, '剩余截断只作用于局部变量，不得改写 providers.json');
    const afterState = await call(env.server, 'GET', '/state');
    const afterPool = afterState.body.pool;
    assert.equal(afterPool.backupTimeoutMs, beforePool.backupTimeoutMs);
    assert.deepEqual(afterPool.candidates, beforePool.candidates, '/state 候选 timeout 不得被剩余截断写回');
    assert.deepEqual(afterPool.globalFallback, beforePool.globalFallback);
    assert.equal(afterPool.size, beforePool.size);
  } finally {
    env.cleanup();
  }
});
