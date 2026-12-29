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
import {
  CONSTRAINT_LEDGER_MAX_ENTRIES,
  createEmptyConstraintLedger,
  detectConstraintConflict,
  processConstraintLedger,
} from '../src/core/constraints.js';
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
  const dir = options.stateDir ?? mkdtempSync(join(tmpdir(), 'pe-d04-route-'));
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
    throw new Error('D04 禁止真实外连');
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
      providerFingerprint: 'd04:test',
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

function loadClient(storage?: Map<string, string>) {
  const store = storage ?? new Map<string, string>();
  const localStorage = {
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
    removeItem(key: string) {
      store.delete(key);
    },
    clear() {
      store.clear();
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    get length() {
      return store.size;
    },
  };
  const source = readFileSync(CLIENT_PATH, 'utf8');
  let captured: any;
  const context = vm.createContext({
    window: {
      localStorage,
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
  return { source, client, storage: store };
}

function refineBody(overrides: Record<string, unknown> = {}) {
  return {
    stage: 'refine',
    sourceText: SOURCE_TEXT,
    constraintText: BASE_DRAFT,
    text: '把“目标”改为二级标题',
    tier: 'standard',
    sessionId: 'sess-d04-refine',
    requestId: 'req-d04-refine',
    draftVersionId: 'dv-1-d04',
    baseDraftHash: contentHash(BASE_DRAFT),
    projectId: PROJECT_A,
    ...overrides,
  };
}

function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => !name.startsWith('.')).sort();
}

function makeTurn(seq: number, text: string, extra: Record<string, unknown> = {}) {
  return {
    turnId: `turn-${seq}`,
    seq,
    source: 'user_explicit',
    replaceMode: 'add',
    constraintId: `c-${seq}`,
    text,
    status: 'active',
    originRequestId: `req-prev-${seq}`,
    draftVersionId: `dv-${seq}-prev`,
    ...extra,
  };
}

test('D04 ① 新协议首轮建账记录来源/替换标记，普通追加只新增 active 不使旧项失效', async () => {
  const env = mountRoute({ llm: { complete: async () => ({ text: GOOD_FINAL }) } });
  try {
    const sessionId = 'sess-d04-append';
    const emptyLedger = createEmptyConstraintLedger(sessionId);
    const first = await call(env.server, 'POST', '/rewrite', refineBody({
      sessionId,
      requestId: 'req-d04-a1',
      draftVersionId: 'dv-1-d04a',
      text: '把“目标”改为二级标题',
      constraintLedgerVersion: 1,
      constraintLedger: emptyLedger,
      constraintIncrement: '至少800字',
      turnId: 'turn-d04-a1',
    }));
    assert.equal(first.body.ok, true, JSON.stringify(first.body).slice(0, 400));
    assert.equal(first.body.requiresConfirmation, false);
    assert.equal(env.llmCalls(), 0, '纯本地格式请求不调用模型');
    assert.equal(env.fetchCalls(), 0);
    const ledger1 = first.body.constraintLedger;
    assert.ok(ledger1, '新协议响应应返回 constraintLedger');
    assert.equal(ledger1.schemaVersion, 1);
    assert.equal(ledger1.sessionId, sessionId);
    assert.equal(ledger1.turns.length, 1);
    const turn1 = ledger1.turns[0];
    assert.equal(turn1.turnId, 'turn-d04-a1');
    assert.equal(turn1.seq, 1);
    assert.equal(turn1.source, 'user_explicit');
    assert.equal(turn1.replaceMode, 'add');
    assert.equal(turn1.constraintId, 'c-1');
    assert.equal(turn1.text, '至少800字');
    assert.equal(turn1.status, 'active');
    assert.equal(turn1.originRequestId, 'req-d04-a1');
    assert.equal(turn1.draftVersionId, 'dv-1-d04a');
    assert.deepEqual(first.body.constraintConflicts, []);

    const second = await call(env.server, 'POST', '/rewrite', refineBody({
      sessionId,
      requestId: 'req-d04-a2',
      draftVersionId: 'dv-2-d04a',
      text: '把“目标”改为二级标题',
      constraintLedgerVersion: 1,
      constraintLedger: ledger1,
      constraintIncrement: '补充风险提示',
      turnId: 'turn-d04-a2',
    }));
    assert.equal(second.body.ok, true, JSON.stringify(second.body).slice(0, 400));
    assert.equal(second.body.requiresConfirmation, false);
    const ledger2 = second.body.constraintLedger;
    assert.equal(ledger2.turns.length, 2);
    assert.equal(ledger2.turns[0].status, 'active', '普通追加不得使旧项失效');
    assert.equal(ledger2.turns[1].status, 'active');
    assert.equal(ledger2.turns[1].replaceMode, 'add');
    assert.equal(ledger2.turns[1].originRequestId, 'req-d04-a2');
    assert.equal(ledger2.turns[1].draftVersionId, 'dv-2-d04a');
    assert.equal(env.llmCalls(), 0);
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('D04 ② 明确替换/撤回才将旧 active 项置 superseded/withdrawn，并记录 replaces/replacedBy', () => {
  const ledger = {
    schemaVersion: 1 as const,
    sessionId: 'sess-d04-mode',
    turns: [makeTurn(1, '必须保留小标题')],
    conflicts: [],
  };
  const replaced = processConstraintLedger({
    ledgerInput: ledger,
    sessionId: 'sess-d04-mode',
    requestId: 'req-replace',
    draftVersionId: 'dv-2-replace',
    incrementText: '改成只用纯文本',
    replaceMode: 'replace',
    turnId: 'turn-replace',
  });
  assert.equal(replaced.ok, true);
  if (!replaced.ok) return;
  assert.equal(replaced.ledger.turns[0].status, 'superseded');
  assert.equal(replaced.ledger.turns[0].replacedBy, 'c-2');
  assert.equal(replaced.ledger.turns[1].status, 'active');
  assert.equal(replaced.ledger.turns[1].replaceMode, 'replace');
  assert.deepEqual(replaced.ledger.turns[1].replaces, ['c-1']);

  const withdrawn = processConstraintLedger({
    ledgerInput: replaced.ledger,
    sessionId: 'sess-d04-mode',
    requestId: 'req-withdraw',
    draftVersionId: 'dv-3-withdraw',
    incrementText: '取消上一轮要求',
    turnId: 'turn-withdraw',
  });
  assert.equal(withdrawn.ok, true);
  if (!withdrawn.ok) return;
  const last = withdrawn.ledger.turns[withdrawn.ledger.turns.length - 1];
  assert.equal(last.replaceMode, 'withdraw', '取消/撤回类文本应识别为 withdraw');
  assert.equal(last.status, 'withdrawn');
  assert.equal(withdrawn.ledger.turns[1].status, 'withdrawn');
  assert.equal(withdrawn.ledger.turns[1].replacedBy, last.constraintId);
});

test('D04 ③ 矛盾未确认 0 模型 0 写入并并列返回旧项/新项；confirm keep_old 后仅 1 次模型调用', async () => {
  const env = mountRoute({ llm: { complete: async () => ({ text: GOOD_FINAL }) } });
  try {
    const sessionId = 'sess-d04-conflict-keep';
    const first = await call(env.server, 'POST', '/rewrite', refineBody({
      sessionId,
      requestId: 'req-d04-c1',
      draftVersionId: 'dv-1-d04c',
      text: '补充“上线审批”',
      constraintLedgerVersion: 1,
      constraintLedger: createEmptyConstraintLedger(sessionId),
      constraintIncrement: '至少800字',
      turnId: 'turn-c1',
    }));
    assert.equal(first.body.ok, true, JSON.stringify(first.body).slice(0, 400));
    assert.equal(env.llmCalls(), 1);
    const ledger1 = first.body.constraintLedger;
    const resultsBefore = (await call(env.server, 'GET', '/results')).body.total;
    const historyBefore = (await call(env.server, 'GET', `/history?sessionId=${encodeURIComponent(sessionId)}`)).body;
    const stateBefore = await call(env.server, 'GET', `/state?sessionId=${encodeURIComponent(sessionId)}`);
    const llmBefore = env.llmCalls();

    const conflictReq = refineBody({
      sessionId,
      requestId: 'req-d04-c2',
      draftVersionId: 'dv-2-d04c',
      text: '补充“上线审批”',
      constraintLedgerVersion: 1,
      constraintLedger: ledger1,
      constraintIncrement: '不超过500字',
      turnId: 'turn-c2',
    });
    const conflict = await call(env.server, 'POST', '/rewrite', conflictReq);
    assert.equal(conflict.body.ok, false, JSON.stringify(conflict.body).slice(0, 400));
    assert.equal(conflict.body.error, 'requires_confirmation');
    assert.equal(conflict.body.requiresConfirmation, true);
    assert.equal(conflict.body.persisted, false);
    assert.equal(env.llmCalls(), llmBefore, '未确认冲突不得调用模型');
    assert.equal(env.fetchCalls(), 0);
    const conflicts = conflict.body.constraintConflicts ?? conflict.body.conflicts;
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0].status, 'pending');
    assert.equal(conflicts[0].oldText, '至少800字');
    assert.equal(conflicts[0].newText, '不超过500字');
    assert.ok(conflicts[0].oldConstraintId && conflicts[0].newConstraintId);
    assert.equal(conflict.body.constraintLedger.turns[1].status, 'pending_conflict');
    assert.equal((await call(env.server, 'GET', '/results')).body.total, resultsBefore, '未确认冲突不写 results');
    const stateAfterConflict = await call(env.server, 'GET', `/state?sessionId=${encodeURIComponent(sessionId)}`);
    assert.deepEqual(stateAfterConflict.body.lastRewrite, stateBefore.body.lastRewrite, '未确认冲突不得改写 lastRewrite');
    const historyAfterConflict = await call(env.server, 'GET', `/history?sessionId=${encodeURIComponent(sessionId)}`);
    assert.deepEqual(historyAfterConflict.body, historyBefore, '未确认冲突不得写 history');

    const pendingLedger = conflict.body.constraintLedger;
    const conflictId = conflicts[0].conflictId;
    const confirm = await call(env.server, 'POST', '/rewrite', refineBody({
      sessionId,
      requestId: 'req-d04-c3',
      draftVersionId: 'dv-3-d04c',
      text: '补充“上线审批”',
      constraintLedgerVersion: 1,
      constraintLedger: pendingLedger,
      constraintIncrement: '',
      conflictResolutions: [{ conflictId, choice: 'keep_old' }],
    }));
    assert.equal(confirm.body.ok, true, JSON.stringify(confirm.body).slice(0, 400));
    assert.equal(confirm.body.requiresConfirmation, false);
    assert.equal(env.llmCalls(), llmBefore + 1, '确认后最多 1 次模型调用');
    const resolved = confirm.body.constraintLedger;
    assert.equal(resolved.turns[0].status, 'active');
    assert.equal(resolved.turns[1].status, 'withdrawn');
    const resolvedConflict = resolved.conflicts.find((item: any) => item.conflictId === conflictId);
    assert.equal(resolvedConflict.status, 'resolved_keep_old');
    assert.equal((await call(env.server, 'GET', '/results')).body.total, resultsBefore + 1);
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('D04 ④ 确认 use_new 后旧项 superseded、新项 active，确认请求仅 1 次模型调用', async () => {
  const env = mountRoute({ llm: { complete: async () => ({ text: GOOD_FINAL }) } });
  try {
    const sessionId = 'sess-d04-conflict-new';
    const first = await call(env.server, 'POST', '/rewrite', refineBody({
      sessionId,
      requestId: 'req-d04-n1',
      draftVersionId: 'dv-1-d04n',
      text: '补充“上线审批”',
      constraintLedgerVersion: 1,
      constraintLedger: createEmptyConstraintLedger(sessionId),
      constraintIncrement: '至少800字',
    }));
    assert.equal(first.body.ok, true, JSON.stringify(first.body).slice(0, 400));
    assert.equal(env.llmCalls(), 1);
    const conflict = await call(env.server, 'POST', '/rewrite', refineBody({
      sessionId,
      requestId: 'req-d04-n2',
      draftVersionId: 'dv-2-d04n',
      text: '补充“上线审批”',
      constraintLedgerVersion: 1,
      constraintLedger: first.body.constraintLedger,
      constraintIncrement: '不超过500字',
    }));
    assert.equal(conflict.body.requiresConfirmation, true);
    assert.equal(env.llmCalls(), 1);
    const conflictItem = (conflict.body.constraintConflicts ?? conflict.body.conflicts)[0];
    const confirm = await call(env.server, 'POST', '/rewrite', refineBody({
      sessionId,
      requestId: 'req-d04-n3',
      draftVersionId: 'dv-3-d04n',
      text: '补充“上线审批”',
      constraintLedgerVersion: 1,
      constraintLedger: conflict.body.constraintLedger,
      constraintIncrement: '',
      conflictResolutions: [{ conflictId: conflictItem.conflictId, choice: 'use_new' }],
    }));
    assert.equal(confirm.body.ok, true, JSON.stringify(confirm.body).slice(0, 400));
    assert.equal(env.llmCalls(), 2, '确认请求只增加 1 次模型调用');
    const ledger = confirm.body.constraintLedger;
    assert.equal(ledger.turns[0].status, 'superseded');
    assert.equal(ledger.turns[0].replacedBy, 'c-2');
    assert.equal(ledger.turns[1].status, 'active');
    assert.equal(ledger.conflicts[0].status, 'resolved_use_new');
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('D04 ⑤ 确定性矛盾规则：数值上下限与同一关键词 keep vs drop', () => {
  assert.equal(detectConstraintConflict('至少800字', '不超过500字'), true);
  assert.equal(detectConstraintConflict('600字以上', '400字以内'), true);
  assert.equal(detectConstraintConflict('至少500字', '不超过800字'), false);
  assert.equal(detectConstraintConflict('必须保留小标题', '不要小标题'), true);
  assert.equal(detectConstraintConflict('必须保留小标题', '删除“小标题”'), true);
  assert.equal(detectConstraintConflict('必须保留小标题', '至少保留200字'), false);

  const ledger = {
    schemaVersion: 1 as const,
    sessionId: 'sess-d04-keyword',
    turns: [makeTurn(1, '必须保留小标题')],
    conflicts: [],
  };
  const processed = processConstraintLedger({
    ledgerInput: ledger,
    sessionId: 'sess-d04-keyword',
    requestId: 'req-kw',
    draftVersionId: 'dv-2-kw',
    incrementText: '不要小标题',
  });
  assert.equal(processed.ok, true);
  if (!processed.ok) return;
  assert.equal(processed.requiresConfirmation, true, '无明确替换标记时不得自动选边');
  assert.equal(processed.ledger.turns[0].status, 'active');
  assert.equal(processed.ledger.turns[1].status, 'pending_conflict');
  assert.equal(processed.conflicts.length, 1);
  assert.equal(processed.conflicts[0].oldText, '必须保留小标题');
  assert.equal(processed.conflicts[0].newText, '不要小标题');
});

test('D04 ⑥ 旧请求不带新协议字段：超 300 字 constraintText 仍成功且响应不新增 D04 字段', async () => {
  const env = mountRoute({ llm: { complete: async () => ({ text: GOOD_FINAL }) } });
  try {
    const longConstraint = `${BASE_DRAFT}\n${'补充说明'.repeat(90)}`;
    assert.ok(Array.from(longConstraint).length > 300);
    const oldReq = refineBody({
      sessionId: 'sess-d04-legacy-long',
      requestId: 'req-d04-legacy',
      draftVersionId: 'dv-1-legacy',
      constraintText: longConstraint,
      baseDraftHash: contentHash(longConstraint),
      text: '把“目标”改为二级标题',
    });
    const response = await call(env.server, 'POST', '/rewrite', oldReq);
    assert.equal(response.status, 200, JSON.stringify(response.body).slice(0, 400));
    assert.equal(response.body.ok, true, JSON.stringify(response.body).slice(0, 400));
    assert.equal('constraintLedger' in response.body, false);
    assert.equal('constraintConflicts' in response.body, false);
    assert.equal('requiresConfirmation' in response.body, false);
    assert.equal(env.llmCalls(), 0);
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('D04 ⑦ 新协议台账上限：条目 >20、单条文本 >300、序列化 >4KiB 均返回 400 不截断', async () => {
  const env = mountRoute({ llm: { complete: async () => ({ text: GOOD_FINAL }) } });
  try {
    const sessionId = 'sess-d04-limits';
    const baseReq = refineBody({
      sessionId,
      requestId: 'req-d04-limit',
      draftVersionId: 'dv-1-limit',
      text: '把“目标”改为二级标题',
      constraintLedgerVersion: 1,
      constraintIncrement: '',
    });

    const tooMany = {
      schemaVersion: 1,
      sessionId,
      turns: Array.from({ length: CONSTRAINT_LEDGER_MAX_ENTRIES + 1 }, (_, index) => makeTurn(index + 1, `要求${index + 1}`)),
      conflicts: [],
    };
    const entriesRes = await call(env.server, 'POST', '/rewrite', { ...baseReq, constraintLedger: tooMany });
    assert.equal(entriesRes.status, 400);
    assert.equal(entriesRes.body.ok, false);
    assert.equal(entriesRes.body.code, 'ledger_limit_entries');
    assert.equal(entriesRes.body.max, 20);
    assert.equal(entriesRes.body.actual, 21);

    const tooLong = {
      schemaVersion: 1,
      sessionId,
      turns: [makeTurn(1, '要'.repeat(301))],
      conflicts: [],
    };
    const textRes = await call(env.server, 'POST', '/rewrite', { ...baseReq, constraintLedger: tooLong });
    assert.equal(textRes.status, 400);
    assert.equal(textRes.body.code, 'ledger_limit_text');
    assert.equal(textRes.body.max, 300);
    assert.equal(textRes.body.actual, 301);

    const tooManyBytes = {
      schemaVersion: 1,
      sessionId,
      turns: Array.from({ length: 10 }, (_, index) => makeTurn(index + 1, '要'.repeat(200))),
      conflicts: [],
    };
    const bytesRes = await call(env.server, 'POST', '/rewrite', { ...baseReq, constraintLedger: tooManyBytes });
    assert.equal(bytesRes.status, 400);
    assert.equal(bytesRes.body.code, 'ledger_limit_bytes');
    assert.equal(bytesRes.body.max, 4096);
    assert.ok(bytesRes.body.actual > 4096);

    const bigIncrement = await call(env.server, 'POST', '/rewrite', {
      ...baseReq,
      constraintLedger: createEmptyConstraintLedger(sessionId),
      constraintIncrement: '词'.repeat(301),
    });
    assert.equal(bigIncrement.status, 400);
    assert.equal(bigIncrement.body.code, 'ledger_limit_text');
    assert.equal(env.llmCalls(), 0);
    assert.equal(env.fetchCalls(), 0);
    assert.equal((await call(env.server, 'GET', '/results')).body.total, 0);
  } finally {
    env.cleanup();
  }
});

test('D04 ⑧ 客户端 localStorage 隔离：剥离 constraintLedger/约束文本/冲突，重建客户端后台账为空', () => {
  const storage = new Map<string, string>();
  const first = loadClient(storage);
  const t = first.client.__test;
  assert.ok(t, 'client __test 应存在');
  const dirty = [{
    id: 'v-dirty',
    text: '目标\n正文已脱敏。',
    stage: 'refine',
    at: 1700000000000,
    constraintLedger: { schemaVersion: 1, sessionId: 'sess', turns: [makeTurn(1, '至少800字')], conflicts: [] },
    constraintLedgerVersion: 1,
    constraintText: '至少800字，必须保留小标题',
    constraintIncrement: '不超过500字',
    constraintConflicts: [{ conflictId: 'cf-1', oldText: '至少800字', newText: '不超过500字' }],
    conflictResolutions: [{ conflictId: 'cf-1', choice: 'keep_old' }],
  }];
  t.writeRewriteVersions(PROJECT_A, dirty, false, true);
  const raw = Array.from(storage.values()).join('\n');
  assert.ok(raw.length > 0, '应写入 localStorage mock');
  for (const forbidden of ['constraintLedger', 'constraintText', 'constraintIncrement', 'constraintConflicts', 'conflictResolutions', '至少800字', '不超过500字', '必须保留小标题']) {
    assert.equal(raw.includes(forbidden), false, `localStorage JSON 不应包含 ${forbidden}`);
  }
  const read = t.readRewriteVersions(PROJECT_A, false, true);
  assert.equal(read.length, 1);
  assert.equal(read[0].text, '目标\n正文已脱敏。');
  for (const key of Object.keys(read[0])) {
    assert.doesNotMatch(key, /constraint|conflict|ledger/i);
  }
  const normalized = t.normalizeRewriteVersionItems(dirty);
  assert.equal(normalized.length, 1);
  assert.equal('constraintLedger' in normalized[0], false);
  assert.equal('constraintText' in normalized[0], false);

  const rebuilt = loadClient(storage);
  const rebuiltTest = rebuilt.client.__test;
  const empty = rebuiltTest.createEmptyConstraintLedger('sess-rebuilt');
  assert.deepEqual(JSON.parse(JSON.stringify(empty)), { schemaVersion: 1, sessionId: 'sess-rebuilt', turns: [], conflicts: [] });
  const readAfterRebuild = rebuiltTest.readRewriteVersions(PROJECT_A, false, true);
  assert.equal(readAfterRebuild.length, 1);
  assert.equal('constraintLedger' in readAfterRebuild[0], false, '重建后只读脱敏版本，不含台账');
  assert.match(rebuilt.source, /constraintLedgerMemoryRef\s*=\s*React\.useRef\(new Map\(\)\)/);
  assert.match(rebuilt.source, /constraintLedgerMemoryRef\.current\.clear\(\)/);
  assert.doesNotMatch(
    rebuilt.source.slice(rebuilt.source.indexOf('function writeRewriteVersions'), rebuilt.source.indexOf('function clearClientRewriteVersions')),
    /constraintLedger|constraintConflicts|conflictResolutions/,
    '写版本函数不读取/不写入台账字段',
  );
});

test('D04 ⑨ 撤销/恢复文本时从独立内存表恢复 ledger 快照且不重新调用模型/不重写 results', () => {
  const { source, client } = loadClient(new Map());
  const t = client.__test;
  const item = { id: 'v1', text: '版本一', at: 1700000000000, versionClientId: 'vc-1' };
  assert.equal(t.rewriteVersionLedgerKey(item), 'vc-1');
  assert.equal(t.rewriteVersionLedgerKey({ text: '旧版本', at: 1700000000000 }), `1700000000000|${t.clientContentHash('旧版本')}`);

  const useStart = source.indexOf('function useRewriteVersion(item)');
  const useEnd = source.indexOf('function applyTodo(', useStart);
  assert.ok(useStart > 0 && useEnd > useStart, '应找到 useRewriteVersion/undoRestore');
  const useSlice = source.slice(useStart, useEnd);
  assert.match(useSlice, /constraintLedgerMemoryRef\.current\.get\(rewriteVersionLedgerKey\(item\)\)/);
  assert.match(useSlice, /activeConstraintLedgerRef\.current\s*=\s*restoredLedger/);
  assert.doesNotMatch(useSlice, /fetch\(|requestRewrite\(|runPlainRewrite\(|runStreamRewrite\(/, '恢复版本不得重新调用模型');
  const undoSlice = source.slice(source.indexOf('function undoRestore('), source.indexOf('function undoRestore(') + 2200);
  assert.match(undoSlice, /snapshot\.constraintLedger/);
  assert.match(undoSlice, /activeConstraintLedgerRef\.current\s*=\s*restoredLedger/);
  assert.doesNotMatch(undoSlice, /fetch\(|requestRewrite\(|runPlainRewrite\(|runStreamRewrite\(/, 'undoRestore 不得重写 results/重新请求');

  const payload = {
    id: 'res-d04-restore',
    text: GOOD_FINAL,
    provider: 'host',
    stage: 'refine',
    constraintLedger: { schemaVersion: 1, sessionId: 'sess', turns: [makeTurn(1, '至少800字')], conflicts: [] },
    constraintConflicts: [],
    requiresConfirmation: false,
    persisted: true,
  };
  const version = t.buildRewriteVersion(payload, 'req-restore', 'dv-2-restore', 'refine', undefined);
  assert.equal('constraintLedger' in version, false);
  for (const key of Object.keys(version)) assert.doesNotMatch(key, /constraint|conflict|ledger/i);
  assert.ok(typeof version.versionClientId === 'string' && version.versionClientId.length > 0);
});

test('D04 ⑩ trace/关闭持久化下台账仅在响应/内存，不落盘新文件', async () => {
  const env = mountRoute({ profile: defaultProfile({ persistence: { enabled: false } }), llm: { complete: async () => ({ text: GOOD_FINAL }) } });
  try {
    const sessionId = 'sess-d04-off';
    const filesBefore = listFiles(env.dir);
    const off = await call(env.server, 'POST', '/rewrite', refineBody({
      sessionId,
      requestId: 'req-d04-off',
      draftVersionId: 'dv-1-off',
      text: '把“目标”改为二级标题',
      constraintLedgerVersion: 1,
      constraintLedger: createEmptyConstraintLedger(sessionId),
      constraintIncrement: '至少800字',
    }));
    assert.equal(off.body.ok, true, JSON.stringify(off.body).slice(0, 400));
    assert.equal(off.body.persisted, false);
    assert.ok(off.body.constraintLedger, '关闭持久化仍应返回本轮台账');
    assert.deepEqual(listFiles(env.dir), filesBefore, '关闭持久化不生成 idempotency/results 等文件');

    const traceSession = 'sess-d04-trace';
    const traced = await call(env.server, 'POST', '/session/trace', { sessionId: traceSession, trace: true });
    assert.equal(traced.body.ok, true);
    const filesBeforeTrace = listFiles(env.dir);
    const traceRes = await call(env.server, 'POST', '/rewrite', refineBody({
      sessionId: traceSession,
      requestId: 'req-d04-trace',
      draftVersionId: 'dv-1-trace',
      text: '把“目标”改为二级标题',
      constraintLedgerVersion: 1,
      constraintLedger: createEmptyConstraintLedger(traceSession),
      constraintIncrement: '补充风险提示',
    }));
    assert.equal(traceRes.body.ok, true, JSON.stringify(traceRes.body).slice(0, 400));
    assert.equal(traceRes.body.persisted, false);
    assert.equal(traceRes.body.persistError, 'trace');
    assert.ok(traceRes.body.constraintLedger);
    assert.deepEqual(listFiles(env.dir), filesBeforeTrace, 'trace 下不落盘');
    assert.equal(env.llmCalls(), 0);
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});