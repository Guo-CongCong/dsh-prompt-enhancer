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
import { isRewriteOutcome } from '../src/core/outcome.js';
import {
  applyDeltaStaleness,
  buildRefinePlan,
  contentHash,
  finalizeRefinePlan,
  normalizeRefineDelta,
} from '../src/core/rewrite.js';
import { mountPreviewRoute, PREVIEW_ROUTE_PREFIX } from '../src/host/preview-route.js';
import { RESULTS_FILE, appendResult, queryResultSummaries, readResultRecords } from '../src/host/results-store.js';
import type { RefineDelta } from '../src/types.js';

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

function mountRoute(options: {
  stateDir?: string;
  profile?: Record<string, unknown>;
  llm?: { complete: (input: Record<string, unknown>) => Promise<unknown> };
} = {}) {
  const dir = options.stateDir ?? mkdtempSync(join(tmpdir(), 'pe-d03-route-'));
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
    throw new Error('D03 禁止真实外连');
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
      providerFingerprint: 'd03:test',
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

const BASE_DRAFT = '目标\n保留 50 条记录，编号 A-100。\n\n功能\n支持导出。';
const SOURCE_TEXT = '原始需求：做一个订单管理工具，保留 50 条记录，编号 A-100。';

function refineBody(overrides: Record<string, unknown> = {}) {
  return {
    stage: 'refine',
    sourceText: SOURCE_TEXT,
    constraintText: BASE_DRAFT,
    text: '把“目标”改为二级标题',
    tier: 'standard',
    sessionId: 'sess-d03',
    requestId: 'req-d03',
    projectId: PROJECT_A,
    ...overrides,
  };
}

function deltaBytes(delta: RefineDelta): number {
  const parts = delta.items.map((item) => item.snippet);
  if (delta.supplement) parts.push(delta.supplement);
  return parts.reduce((sum, item) => sum + Buffer.byteLength(item, 'utf8'), 0);
}

test('D03 ① refine 缺 sourceText / constraintText / text 任一 → refine_missing_input，0 模型/0 外连/无新增 results', async () => {
  const env = mountRoute({ llm: { complete: async () => ({ text: '不应调用' }) } });
  try {
    for (const missing of ['sourceText', 'constraintText', 'text'] as const) {
      const payload: Record<string, unknown> = refineBody();
      delete payload[missing];
      const res = await call(env.server, 'POST', '/rewrite', payload);
      assert.equal(res.body.ok, false, `${missing}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.error, 'refine_missing_input');
      assert.equal(env.llmCalls(), 0);
      assert.equal(env.fetchCalls(), 0);
      assert.equal(existsSync(join(env.dir, RESULTS_FILE)), false);
      assert.equal((await call(env.server, 'GET', '/results')).body.items.length, 0);
    }
  } finally {
    env.cleanup();
  }
});

test('D03 ② 增量条目拆分 ≤12 且逐条状态为 applied/not_applied/unverifiable', () => {
  const many = Array.from({ length: 16 }, (_, i) => `${i + 1}. 补充第 ${i + 1} 项“验收点${i + 1}”`).join('\n');
  const plan = buildRefinePlan(SOURCE_TEXT, BASE_DRAFT, many);
  assert.ok(plan.items.length >= 1 && plan.items.length <= 12, `items=${plan.items.length}`);
  for (const item of plan.items) {
    assert.ok(typeof item.id === 'string' && item.id.length > 0);
    assert.ok(item.kind === 'format' || item.kind === 'content' || item.kind === 'unverifiable');
    assert.ok(item.status === 'applied' || item.status === 'not_applied' || item.status === 'unverifiable');
  }
  const mixed = buildRefinePlan(
    SOURCE_TEXT,
    BASE_DRAFT,
    '把“目标”改为二级标题\n补充“上线审批”\n语气更正式',
  );
  const final = BASE_DRAFT.replace('目标', '## 目标') + '\n上线审批：需要负责人签字。';
  const result = finalizeRefinePlan(mixed, final);
  const statuses = result.delta.items.map((item) => item.status);
  assert.ok(statuses.includes('applied'));
  assert.ok(result.delta.items.some((item) => item.status === 'unverifiable'), JSON.stringify(result.delta.items));
  const notApplied = finalizeRefinePlan(mixed, BASE_DRAFT);
  assert.ok(notApplied.delta.items.some((item) => item.status === 'not_applied'));
  assert.ok(notApplied.delta.items.every((item) => item.status !== 'applied' || item.snippet.includes('标题')));
  assert.equal(mixed.formatOnly, false);
});

test('D03 ③ 四类本地格式变换成功（标题/列表/加粗/标点空格），全部本地直接返回 0 模型调用', async () => {
  // 直接验证确定性格式变换
  const cases: Array<{ name: string; draft: string; inc: string; expect: (text: string) => boolean }> = [
    { name: 'heading', draft: BASE_DRAFT, inc: '把“目标”改为二级标题', expect: (t) => /^## 目标$/m.test(t) },
    { name: 'renumber', draft: '1. 第一项\n3. 第二项\n9. 第三项', inc: '重新编号', expect: (t) => /^1\. 第一项$/m.test(t) && /^2\. 第二项$/m.test(t) && /^3\. 第三项$/m.test(t) },
    { name: 'unordered', draft: '1. 第一项\n2. 第二项', inc: '改为无序列表', expect: (t) => /^- 第一项$/m.test(t) && /^- 第二项$/m.test(t) },
    { name: 'bold', draft: BASE_DRAFT, inc: '把“保留 50 条记录”加粗', expect: (t) => t.includes('**保留 50 条记录**') },
    {
      name: 'punct',
      draft: '目标：保留，权限。',
      inc: '中文标点改为英文标点',
      expect: (t) => t.includes(':') && t.includes(',') && t.includes('.') && !/[，。：]/.test(t),
    },
    {
      name: 'cn_space',
      draft: '目标是 保存 数据 2026 v1.2 https://example.com/a',
      inc: '去掉中文之间的空格',
      expect: (t) => t.includes('目标是保存数据') && t.includes('2026') && t.includes('v1.2') && t.includes('https://example.com/a'),
    },
    {
      name: 'blank_lines',
      draft: '目标\n\n\n\n功能\n\n\n验收',
      inc: '合并多余空行',
      expect: (t) => !/\n\n\n/.test(t) && t.includes('目标') && t.includes('验收'),
    },
  ];
  for (const item of cases) {
    const plan = buildRefinePlan(SOURCE_TEXT, item.draft, item.inc);
    assert.equal(plan.allLocalApplied, true, `${item.name}: ${JSON.stringify(plan.items)}`);
    assert.equal(item.expect(plan.workingDraft), true, `${item.name}: ${JSON.stringify(plan.workingDraft)}`);
    const fin = finalizeRefinePlan(plan, plan.workingDraft);
    assert.equal(fin.delta.items.every((entry) => entry.status === 'applied'), true, `${item.name}: ${JSON.stringify(fin.delta.items)}`);
    assert.equal(fin.supplement, undefined);
  }
  // 走 /rewrite：本地直接返回，0 模型调用，change=format_only，delta 落盘/响应同口径
  const env = mountRoute({ llm: { complete: async () => ({ text: '不应调用' }) } });
  try {
    const res = await call(env.server, 'POST', '/rewrite', refineBody({ text: '把“目标”改为二级标题' }));
    const body = res.body;
    assert.equal(env.llmCalls(), 0, '纯本地格式必须 0 模型调用');
    assert.equal(env.fetchCalls(), 0);
    assert.equal(body.provider, 'local-template');
    assert.equal(body.fallbackReason, 'local_format_only');
    assert.equal(body.text.includes('## 目标'), true, body.text);
    assert.equal(body.outcome.content.verdict === 'pass' || body.outcome.content.verdict === 'manual_review', true);
    assert.equal(body.outcome.change.verdict, 'format_only');
    assert.equal(body.delta.schemaVersion, 1);
    assert.equal(body.delta.baseDraftHash, contentHash(BASE_DRAFT));
    assert.equal(body.delta.finalHash, contentHash(body.text));
    assert.equal(body.delta.items[0].status, 'applied');
    assert.equal(body.text, BASE_DRAFT.replace('目标', '## 目标'));
  } finally {
    env.cleanup();
  }
});

test('D03 ④ 目标不唯一 / 匹配不到 / 跨代码块不擅自修改，标 not_applied/unverifiable 并保存 supplement', () => {
  const dupDraft = '目标\n内容A\n目标\n内容B';
  const dupPlan = buildRefinePlan(SOURCE_TEXT, dupDraft, '把“目标”改为二级标题');
  assert.equal(dupPlan.allLocalApplied, false);
  assert.equal(dupPlan.workingDraft, dupDraft, '目标不唯一不得本地修改');
  const dupFin = finalizeRefinePlan(dupPlan, dupDraft);
  assert.equal(dupFin.delta.items[0].status, 'not_applied');
  assert.ok(dupFin.delta.supplement?.includes('二级标题'), JSON.stringify(dupFin.delta));
  const dupStatus = dupFin.delta.items[0].status;

  const missPlan = buildRefinePlan(SOURCE_TEXT, BASE_DRAFT, '把“不存在的小节”加粗');
  assert.equal(missPlan.allLocalApplied, false);
  assert.equal(missPlan.workingDraft, BASE_DRAFT);
  const missFin = finalizeRefinePlan(missPlan, BASE_DRAFT);
  assert.equal(missFin.delta.items[0].status, 'not_applied');
  assert.ok(missFin.delta.supplement && missFin.delta.supplement.length > 0);

  const codeDraft = '目标\n```\n保留 50 条记录\n```\n正文';
  const codePlan = buildRefinePlan(SOURCE_TEXT, codeDraft, '把“保留 50 条记录”加粗');
  assert.equal(codePlan.allLocalApplied, false);
  assert.equal(codePlan.workingDraft, codeDraft, '代码块内匹配不得本地改');
  const codeFin = finalizeRefinePlan(codePlan, codeDraft);
  assert.equal(codeFin.delta.items[0].status, 'not_applied');
  assert.ok(codeFin.delta.supplement && codeFin.delta.supplement.includes('加粗'));

  const vaguePlan = buildRefinePlan(SOURCE_TEXT, BASE_DRAFT, '语气更正式');
  const vagueFin = finalizeRefinePlan(vaguePlan, BASE_DRAFT);
  assert.equal(vagueFin.delta.items[0].status, 'unverifiable');
  assert.ok(vagueFin.delta.supplement && vagueFin.delta.supplement.length > 0);
  assert.equal(dupStatus, 'not_applied');
});

test('D03 ⑤ 本地可确定 + 非格式混合：先本地应用，模型 stub 恰 1 次，返回后逐条复验，未完成标 not_applied，无第二次调用', async () => {
  const sent: Array<Record<string, unknown>> = [];
  const env = mountRoute({
    llm: {
      complete: async (input) => {
        sent.push(input);
        return { text: '## 目标\n保留 50 条记录，编号 A-100。\n\n功能\n支持导出。' };
      },
    },
  });
  try {
    const res = await call(env.server, 'POST', '/rewrite', refineBody({ text: '把“目标”改为二级标题\n补充“上线审批”' }));
    const body = res.body;
    assert.equal(env.llmCalls(), 1, '混合路径模型调用恰好 1 次');
    assert.equal(env.fetchCalls(), 0);
    assert.equal(sent.length, 1);
    const messagesText = JSON.stringify(sent[0]);
    assert.equal(messagesText.includes('## 目标'), true, '本地已应用的格式工作稿应交给模型');
    assert.equal(body.delta.items.length, 2);
    assert.equal(body.delta.items[0].status, 'applied');
    assert.equal(body.delta.items[1].status, 'not_applied', JSON.stringify(body.delta.items));
    assert.ok(body.delta.supplement && body.delta.supplement.includes('上线审批'));
    assert.equal(env.llmCalls(), 1, '不得出现第二次调用');
  } finally {
    env.cleanup();
  }
});

test('D03 ⑥ delta 落盘 results/详情/列表/lastRewrite 同口径且 ≤2KiB；trace/关闭持久化/cleanup 下不落盘只回响应', async () => {
  // 正常落盘：results 文件 / 列表 / 详情 / lastRewrite 同口径
  {
    const env = mountRoute({ llm: { complete: async () => ({ text: '不应调用' }) } });
    try {
      const res = await call(env.server, 'POST', '/rewrite', refineBody({ text: '把“目标”改为二级标题' }));
      const body = res.body;
      const delta = body.delta as RefineDelta;
      assert.ok(deltaBytes(delta) <= 2048, `bytes=${deltaBytes(delta)}`);
      assert.equal(body.persisted, true);
      assert.equal(body.outcome.retention.status, 'saved');
      const saved = readFileSync(join(env.dir, RESULTS_FILE), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      assert.deepEqual(saved[0]?.delta, delta, 'results.jsonl 与响应 delta 同口径');
      const list = await call(env.server, 'GET', '/results');
      assert.deepEqual(list.body.items[0]?.delta, delta, '列表 summary 带同口径 delta');
      const detail = await call(env.server, 'GET', `/results/${encodeURIComponent(body.id)}`);
      assert.deepEqual(detail.body.item?.delta, delta, '详情带同口径 delta');
      const state = await call(env.server, 'GET', '/state');
      assert.deepEqual(state.body.lastRewrite?.delta, delta, '/state.lastRewrite 带同口径 delta');
      const streamRes = makeRes();
      const handler = findHandler(env.server, `${PREVIEW_ROUTE_PREFIX}/rewrite/stream`);
      assert.ok(handler);
      await handler(makeReq('POST', `${PREVIEW_ROUTE_PREFIX}/rewrite/stream`, refineBody({ text: '把“目标”改为二级标题' })), streamRes);
      const events = streamEvents(streamRes.out.body);
      const done = [...events].reverse().find((event) => event.type === 'done');
      assert.ok(done, `stream 应有 done: ${streamRes.out.body.slice(0, 300)}`);
      const donePayload = (done.payload ?? done) as Record<string, any>;
      assert.ok(donePayload.delta && donePayload.delta.schemaVersion === 1, 'stream 最终事件带 delta');
    } finally {
      env.cleanup();
    }
  }
  // trace：不落盘只回响应
  {
    const env = mountRoute({ llm: { complete: async () => ({ text: '不应调用' }) } });
    try {
      await call(env.server, 'POST', '/session/trace', { sessionId: 'sess-d03-trace', trace: true });
      const res = await call(env.server, 'POST', '/rewrite', refineBody({ sessionId: 'sess-d03-trace', text: '把“目标”改为二级标题' }));
      assert.ok(res.body.delta && res.body.delta.schemaVersion === 1, 'trace 响应仍带 delta');
      assert.equal(res.body.outcome.retention.status, 'skipped');
      assert.equal(res.body.outcome.retention.reason, 'trace');
      assert.equal(existsSync(join(env.dir, RESULTS_FILE)), false);
    } finally {
      env.cleanup();
    }
  }
  // persistenceEnabled=false：不落盘只回响应
  {
    const env = mountRoute({
      profile: defaultProfile({ persistence: { enabled: false } }),
      llm: { complete: async () => ({ text: '不应调用' }) },
    });
    try {
      const res = await call(env.server, 'POST', '/rewrite', refineBody({ text: '把“目标”改为二级标题' }));
      assert.ok(res.body.delta && res.body.delta.schemaVersion === 1);
      assert.equal(res.body.outcome.retention.status, 'skipped');
      assert.equal(res.body.outcome.retention.reason, 'persistence_disabled');
      assert.equal(existsSync(join(env.dir, RESULTS_FILE)), false);
    } finally {
      env.cleanup();
    }
  }
  // cleanup epoch 失配：不落盘只回响应（模型路径可在落盘前插入清理）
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
          return { text: '## 目标\n保留 50 条记录，编号 A-100。\n上线审批：需要负责人签字。' };
        },
      },
    });
    try {
      const pending = call(env.server, 'POST', '/rewrite', refineBody({ sessionId: 'sess-d03-cleanup', text: '把“目标”改为二级标题\n补充“上线审批”' }));
      await enteredPromise;
      const cleanup = await call(env.server, 'POST', '/cleanup', { scope: 'all_text', confirm: true });
      assert.equal(cleanup.body.ok, true);
      release();
      const res = await pending;
      assert.ok(res.body.delta && res.body.delta.schemaVersion === 1, 'cleanup_stale 响应仍带 delta');
      assert.equal(res.body.persisted, false);
      assert.equal(res.body.outcome.generation.terminal, 'cleanup_stale');
      assert.equal(res.body.outcome.retention.status, 'skipped');
      assert.equal(res.body.outcome.retention.reason, 'cleanup_stale');
      assert.equal(existsSync(join(env.dir, RESULTS_FILE)), false);
    } finally {
      env.cleanup();
    }
  }
});

test('D03 ⑦ 手改当前稿/终稿导致 hash 不一致→delta.stale=true，applied 不被信任，客户端显示失效/未验证；两端 hash 一致', () => {
  const { source, languages, client } = loadClient();
  const helpers = client.__test;
  const zh = languages.get('zh') as Record<string, string>;
  const en = languages.get('en') as Record<string, string>;
  assert.equal(zh.outcomeDeltaStale, '修改证明已失效');
  assert.match(en.outcomeDeltaStale, /expired|stale/i);
  for (const value of ['纯中文内容，含标点。', 'emoji 😀 test', '']) {
    assert.equal(helpers.clientContentHash(value), contentHash(value), `hash 两端一致: ${value}`);
  }
  const plan = buildRefinePlan(SOURCE_TEXT, BASE_DRAFT, '把“目标”改为二级标题');
  const fin = finalizeRefinePlan(plan, plan.workingDraft);
  const delta = fin.delta;
  assert.equal(delta.finalHash, contentHash(plan.workingDraft));
  assert.equal(delta.sourceHash, contentHash(SOURCE_TEXT));
  assert.equal(delta.incrementHash, contentHash('把“目标”改为二级标题'));
  // 服务端：终稿被手改 / 当前稿被手改 / edited 标记 → stale
  assert.equal(normalizeRefineDelta(delta, `${plan.workingDraft}\n手改`)?.stale, true);
  assert.equal(normalizeRefineDelta(delta, plan.workingDraft)?.stale, undefined);
  assert.equal(applyDeltaStaleness(delta, { currentDraftText: `${BASE_DRAFT}\n手改` })?.stale, true);
  assert.equal(applyDeltaStaleness(delta, { edited: true })?.stale, true);
  // 客户端同口径：normalizeClientDelta + deltaStatusView
  const staleDelta = helpers.normalizeClientDelta(delta, { finalText: `${plan.workingDraft}\n手改` });
  assert.equal(staleDelta.stale, true);
  assert.equal(staleDelta.items[0].status, 'applied', '数据不改写，只标记 stale');
  const staleView = helpers.deltaStatusView(delta, (key: string) => zh[key] || key, {
    finalText: `${plan.workingDraft}\n手改`,
  });
  assert.equal(staleView.stale, true);
  assert.equal(staleView.appliedCount, 0, 'stale 不得把 applied 当可信');
  assert.equal(staleView.data['data-pe-delta'], 'stale');
  assert.equal(staleView.data['data-pe-delta-stale'], 'true');
  assert.equal(staleView.label, '修改证明已失效');
  const freshView = helpers.deltaStatusView(delta, (key: string) => zh[key] || key, { finalText: plan.workingDraft });
  assert.equal(freshView.stale, false);
  assert.equal(freshView.appliedCount, 1);
  assert.match(freshView.label, /1\/1/);
  // 手改后版本快照恢复：buildRestoredRewrite 传入 edited / finalText → stale
  const restoredEdited = helpers.buildRestoredRewrite(
    { id: 'r1', text: plan.workingDraft, stage: 'refine', provider: 'local-template', delta },
    'result',
    { finalText: `${plan.workingDraft}\n手改` },
  );
  assert.equal(restoredEdited.delta.stale, true);
  // 持久化记录被手改：读取时 normalizeRecord 标 stale
  const dir = mkdtempSync(join(tmpdir(), 'pe-d03-store-'));
  const prev = process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  try {
    const stored = appendResult(dir, {
      id: 'rw-d03-tamper',
      at: '2026-12-28T00:00:00.000Z',
      stage: 'expand',
      provider: 'local-template',
      model: '',
      durationMs: 1,
      text: plan.workingDraft,
      intent: 'generic',
      delta,
    });
    assert.equal(stored.ok, true, JSON.stringify(stored));
    const filePath = join(dir, RESULTS_FILE);
    const record = JSON.parse(readFileSync(filePath, 'utf8').trim());
    record.text = `${record.text}\n手改`;
    writeFileSync(filePath, `${JSON.stringify(record)}\n`, 'utf8');
    const records = readResultRecords(dir);
    assert.equal(records[0]?.delta?.stale, true, '读取时终稿 hash 不一致必须标 stale');
    const summaries = queryResultSummaries(dir).items;
    assert.equal(summaries[0]?.delta?.stale, true, 'summary 同口径标 stale');
  } finally {
    if (prev === undefined) delete process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
    else process.env.DSH_PROMPT_ENHANCER_STATE_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  }
  assert.match(source, /pe-delta-stale/);
  assert.match(source, /data-pe-delta/);
});

test('D03 ⑧ 旧记录无 delta 不显示已落实；模型路径基线事实丢失→unverifiable；outcome/guard 旧协议回归', async () => {
  const { source, languages, client } = loadClient();
  const helpers = client.__test;
  const zh = languages.get('zh') as Record<string, string>;
  // 旧记录无 delta：不得显示 applied/已落实
  const oldRestored = helpers.buildRestoredRewrite(
    { id: 'old-1', text: '旧结果正文', stage: 'refine', provider: 'profile', model: 'm0' },
    'result',
  );
  assert.equal(oldRestored.delta, undefined);
  const oldView = helpers.deltaStatusView(oldRestored.delta, (key: string) => zh[key] || key, {});
  assert.equal(oldView.present, false);
  assert.equal(oldView.unverified, true);
  assert.equal(oldView.data['data-pe-delta'], 'unverified');
  assert.equal(oldView.label.includes('已落实'), false);
  assert.equal(oldView.appliedCount, 0);
  assert.match(oldView.label, /未验证/);
  // 客户端 outcome 校验旧协议保持（缺 reason 可接受、manual 内容判 invalid 等 D01 行为不被破坏）
  const baseOutcome = {
    schemaVersion: 1,
    verified: true,
    generation: { terminal: 'completed' },
    content: { verdict: 'pass' },
    change: { verdict: 'changed' },
    retention: { status: 'saved', resultId: 'r1' },
    source: { kind: 'cloud', provider: 'host-llm', model: 'm1', fallback: false },
  };
  assert.equal(helpers.isValidClientOutcome(baseOutcome), true, '缺 reason 仍合法');
  assert.equal(helpers.isValidClientOutcome({ ...baseOutcome, content: { verdict: 'manual' } }), false);
  assert.match(source, /guard/);

  // 模型路径：基线事实丢失 → 不冒充 applied，标 unverifiable/unproven_preservation
  const env = mountRoute({
    llm: {
      complete: async () => ({ text: '补充验收标准。' }),
    },
  });
  try {
    const res = await call(env.server, 'POST', '/rewrite', refineBody({ text: '补充“验收标准”' }));
    assert.equal(env.llmCalls(), 1);
    assert.equal(res.body.delta.schemaVersion, 1);
    const item = res.body.delta.items[0];
    assert.equal(item.status, 'unverifiable', JSON.stringify(res.body.delta.items));
    assert.equal(item.reasonCode, 'unproven_preservation');
    assert.ok(res.body.delta.supplement?.includes('验收标准'));
    assert.equal(item.status === 'applied', false, '基线事实丢失不得冒充 applied');
    assert.equal(isRewriteOutcome(res.body.outcome), true);
    assert.equal(typeof res.body.deliveryCheck, 'object');
    assert.ok('blocked' in res.body.deliveryCheck && 'manualReview' in res.body.deliveryCheck, '旧 deliveryCheck manual 协议保留');
  } finally {
    env.cleanup();
  }
});