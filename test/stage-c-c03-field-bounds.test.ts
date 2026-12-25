import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveConfig } from '../src/config.js';
import { computeAccessPolicy } from '../src/core/access-policy.js';
import {
  CONTEXT_MAX_CHARS,
  guardConstraintPack,
  guardContext,
  guardRequiredText,
  guardRewriteMessages,
  validateConstraintsBody,
  validatePreviewBody,
  validateRewriteBody,
  validateSubmitInput,
} from '../src/core/input-guard.js';
import { mountPreviewRoute, PREVIEW_ROUTE_PREFIX } from '../src/host/preview-route.js';
import { createHarness, SAMPLE_DEBUG } from './helpers.js';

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

async function callRaw(
  server: ReturnType<typeof makeWebServer>,
  method: string,
  path: string,
  rawBody: string,
): Promise<{ status: number; raw: string; body: any; res: ReturnType<typeof makeRes> }> {
  const url = `${PREVIEW_ROUTE_PREFIX}${path}`;
  const handler = server.routes.get(url);
  assert.ok(handler, `route not mounted: ${method} ${url}`);
  const res = makeRes();
  const req = Object.assign(Readable.from([Buffer.from(rawBody, 'utf8')]), { method, url });
  await handler(req, res);
  const raw = res.out.body;
  let body: any = {};
  try {
    body = raw.trim().length > 0 ? JSON.parse(raw) : {};
  } catch {
    body = {};
  }
  return { status: res.out.status, raw, body, res };
}

function dirSnapshot(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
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
  blocked: Array<{ entry: string; issue: any }>;
  cleanup: () => void;
  disposeRoute: () => void;
}

function mountRoute(options: {
  profile?: Record<string, unknown>;
  llm?: unknown;
} = {}): RouteEnv {
  const dir = mkdtempSync(join(tmpdir(), 'pe-c03-route-'));
  const previousState = process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const config = resolveConfig({
    profile: (options.profile ?? { cloud: { enabled: true }, channel: { hostModel: true, ownKey: true } }) as never,
  });
  const server = makeWebServer();
  const blocked: Array<{ entry: string; issue: any }> = [];
  const report = mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config,
    snapshot: () => STATS,
    llm: options.llm,
    policy: () =>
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
      }),
    onInputBlocked: (entry, issue) => blocked.push({ entry, issue }),
  });
  assert.equal(report.mounted, true);
  return {
    server,
    config,
    dir,
    blocked,
    disposeRoute: () => report.dispose?.(),
    cleanup: () => {
      report.dispose?.();
      if (previousState === undefined) delete process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
      else process.env.DSH_PROMPT_ENHANCER_STATE_DIR = previousState;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('C03 五类字段校验：empty/invalid/刚好上限/超 1 字/敏感仅回字段与 kind', () => {
  const config = resolveConfig({});
  const maxIn = config.values.maxInputChars;
  const maxOut = config.values.maxOutputChars;
  assert.equal(maxIn, 8000);
  assert.equal(maxOut, 12000);
  assert.equal(CONTEXT_MAX_CHARS, 2000);

  const ok = guardRequiredText('text', 'a'.repeat(maxIn), maxIn);
  assert.equal(ok.ok, true);
  const over = guardRequiredText('text', 'a'.repeat(maxIn + 1), maxIn);
  assert.equal(over.ok, false);
  if (!over.ok) {
    assert.equal(over.code, 'field_too_long');
    assert.equal(over.error, 'too_long');
    assert.equal(over.field, 'text');
    assert.equal(over.max, maxIn);
    assert.equal(over.actual, maxIn + 1);
  }
  const empty = guardRequiredText('text', '  \n\t ', maxIn);
  assert.equal(empty.ok, false);
  if (!empty.ok) assert.equal(empty.code, 'empty_text');
  const invalid = guardRequiredText('text', 123 as unknown as string, maxIn);
  assert.equal(invalid.ok, false);
  if (!invalid.ok) {
    assert.equal(invalid.code, 'invalid_field');
    assert.equal(invalid.field, 'text');
  }

  const sensitive = guardRequiredText('text', `正常内容 ${SECRET}`, maxIn);
  assert.equal(sensitive.ok, false);
  if (!sensitive.ok) {
    assert.equal(sensitive.code, 'sensitive_blocked');
    assert.equal(sensitive.field, 'text');
    assert.equal(typeof sensitive.kind, 'string');
    assert.ok((sensitive.kind ?? '').length > 0);
    const serialized = JSON.stringify(sensitive);
    assert.equal(serialized.includes(SECRET), false, '敏感拦截不得回显原文或命中片段');
  }

  // host submit 校验
  assert.equal(validateSubmitInput({ text: 'a'.repeat(maxIn) }, config).ok, true);
  const submitOver = validateSubmitInput({ text: 'a'.repeat(maxIn + 1) }, config);
  assert.equal(submitOver.ok, false);
  if (!submitOver.ok) {
    assert.equal(submitOver.field, 'text');
    assert.equal(submitOver.max, maxIn);
    assert.equal(submitOver.actual, maxIn + 1);
  }
  const submitInvalid = validateSubmitInput({ text: { bad: true } }, config);
  assert.equal(submitInvalid.ok, false);
  if (!submitInvalid.ok) assert.equal(submitInvalid.code, 'invalid_field');
  const submitNotObject = validateSubmitInput(null, config);
  assert.equal(submitNotObject.ok, false);
  if (!submitNotObject.ok) assert.equal(submitNotObject.field, 'body');

  // /constraints 与 /preview：源文 text 上限 maxInputChars
  for (const [name, validate] of [
    ['preview', validatePreviewBody],
    ['constraints', validateConstraintsBody],
  ] as Array<[string, typeof validatePreviewBody]>) {
    assert.equal(validate({ text: 'a'.repeat(maxIn) }, config).ok, true, `${name} exact`);
    const tooLong: ReturnType<typeof validatePreviewBody> = validate({ text: 'a'.repeat(maxIn + 1) }, config);
    assert.equal(tooLong.ok, false, `${name} over`);
    if (!tooLong.ok) {
      assert.equal(tooLong.code, 'field_too_long');
      assert.equal(tooLong.field, 'text');
      assert.equal(tooLong.max, maxIn);
      assert.equal(tooLong.actual, maxIn + 1);
    }
    const bad = validate({ text: 42 }, config);
    assert.equal(bad.ok, false);
    if (!bad.ok) assert.equal(bad.code, 'invalid_field');
    const badBody = validate([], config);
    assert.equal(badBody.ok, false);
    if (!badBody.ok) assert.equal(badBody.field, 'body');
  }

  // context 序列化长度：字符串与对象都按 2000 上限拒绝，不静默截断
  assert.equal(guardContext('a'.repeat(CONTEXT_MAX_CHARS)).ok, true);
  const ctxOver = guardContext('a'.repeat(CONTEXT_MAX_CHARS + 1));
  assert.equal(ctxOver.ok, false);
  if (!ctxOver.ok) {
    assert.equal(ctxOver.code, 'field_too_long');
    assert.equal(ctxOver.field, 'context');
    assert.equal(ctxOver.max, CONTEXT_MAX_CHARS);
    assert.equal(ctxOver.actual, CONTEXT_MAX_CHARS + 1);
  }
  const emptyObjLen = JSON.stringify({ p: '' }).length;
  const exactObj = { p: 'x'.repeat(CONTEXT_MAX_CHARS - emptyObjLen) };
  assert.equal(JSON.stringify(exactObj).length, CONTEXT_MAX_CHARS);
  assert.equal(guardContext(exactObj).ok, true);
  const overObj = { p: 'x'.repeat(CONTEXT_MAX_CHARS - emptyObjLen + 1) };
  const ctxObjOver = guardContext(overObj);
  assert.equal(ctxObjOver.ok, false);
  if (!ctxObjOver.ok) {
    assert.equal(ctxObjOver.field, 'context');
    assert.equal(ctxObjOver.max, CONTEXT_MAX_CHARS);
    assert.equal(ctxObjOver.actual, CONTEXT_MAX_CHARS + 1);
  }
  const ctxInvalid = guardContext([] as unknown[]);
  assert.equal(ctxInvalid.ok, true, '数组是合法可序列化 context');
  const ctxBad = guardContext(123 as unknown as string);
  assert.equal(ctxBad.ok, false);
  if (!ctxBad.ok) assert.equal(ctxBad.code, 'invalid_field');
  const ctxSensitive = guardContext({ note: SECRET });
  assert.equal(ctxSensitive.ok, false);
  if (!ctxSensitive.ok) {
    assert.equal(ctxSensitive.code, 'sensitive_blocked');
    assert.equal(ctxSensitive.field, 'context');
    assert.equal(JSON.stringify(ctxSensitive).includes(SECRET), false);
  }
});

test('C03 /rewrite 字段上限矩阵：源文/当前稿/补充要求/context 与 refine/expand/raw', () => {
  const config = resolveConfig({});
  const maxIn = config.values.maxInputChars;
  const maxOut = config.values.maxOutputChars;

  // 源文缺省回落 text：只按源文校一次，不重复按当前稿计数
  assert.equal(validateRewriteBody({ text: 'a'.repeat(maxIn) }, config).ok, true);
  const fallbackOver = validateRewriteBody({ text: 'a'.repeat(maxIn + 1) }, config);
  assert.equal(fallbackOver.ok, false);
  if (!fallbackOver.ok) {
    assert.equal(fallbackOver.field, 'text');
    assert.equal(fallbackOver.max, maxIn, '回落源文时不得按当前稿上限重复计数');
    assert.equal(fallbackOver.actual, maxIn + 1);
  }

  // 显式 sourceText：源文 ≤ maxInputChars，当前稿 text ≤ maxOutputChars
  assert.equal(validateRewriteBody({ stage: 'expand', sourceText: 'a'.repeat(maxIn), text: 'b'.repeat(maxOut) }, config).ok, true);
  const curOver = validateRewriteBody({ stage: 'expand', sourceText: 'a', text: 'b'.repeat(maxOut + 1) }, config);
  assert.equal(curOver.ok, false);
  if (!curOver.ok) {
    assert.equal(curOver.field, 'text');
    assert.equal(curOver.max, maxOut);
    assert.equal(curOver.actual, maxOut + 1);
  }
  const srcOver = validateRewriteBody({ stage: 'expand', sourceText: 'a'.repeat(maxIn + 1), text: 'b' }, config);
  assert.equal(srcOver.ok, false);
  if (!srcOver.ok) {
    assert.equal(srcOver.field, 'sourceText');
    assert.equal(srcOver.max, maxIn);
    assert.equal(srcOver.actual, maxIn + 1);
  }

  // 补充要求 constraintText ≤ maxInputChars
  assert.equal(validateRewriteBody({ text: '短', constraintText: 'a'.repeat(maxIn) }, config).ok, true);
  const conOver = validateRewriteBody({ text: '短', constraintText: 'a'.repeat(maxIn + 1) }, config);
  assert.equal(conOver.ok, false);
  if (!conOver.ok) {
    assert.equal(conOver.field, 'constraintText');
    assert.equal(conOver.max, maxIn);
    assert.equal(conOver.actual, maxIn + 1);
  }

  // refine：三段缺一不可；当前稿 text 用 maxOutputChars
  for (const [body, field] of [
    [{ stage: 'refine', constraintText: '约束', text: '当前' }, 'sourceText'],
    [{ stage: 'refine', sourceText: '原文', text: '当前' }, 'constraintText'],
    [{ stage: 'refine', sourceText: '原文', constraintText: '约束', text: '   ' }, 'text'],
  ] as const) {
    const missing = validateRewriteBody(body, config);
    assert.equal(missing.ok, false);
    if (!missing.ok) {
      assert.equal(missing.error, 'refine_missing_input');
      assert.equal(missing.code, 'empty_text');
      assert.equal(missing.field, field);
    }
  }
  assert.equal(
    validateRewriteBody(
      { stage: 'refine', sourceText: 'a'.repeat(maxIn), text: 'b'.repeat(maxOut), constraintText: 'c'.repeat(maxIn) },
      config,
    ).ok,
    true,
  );
  const refineCurOver = validateRewriteBody(
    { stage: 'refine', sourceText: 'a', text: 'b'.repeat(maxOut + 1), constraintText: 'c' },
    config,
  );
  assert.equal(refineCurOver.ok, false);
  if (!refineCurOver.ok) {
    assert.equal(refineCurOver.field, 'text');
    assert.equal(refineCurOver.max, maxOut);
  }

  // 空/结构异常/非法 stage/context
  const cases: Array<[unknown, string, string]> = [
    [{ text: '' }, 'text', 'empty_text'],
    [{ text: 7 }, 'text', 'invalid_field'],
    [{ text: '正常', stage: 'bad' }, 'stage', 'invalid_field'],
    [{ text: '正常', sourceText: 7 }, 'sourceText', 'invalid_field'],
    [{ text: '正常', constraintText: 7 }, 'constraintText', 'invalid_field'],
    [{ text: '正常', sessionId: 7 }, 'sessionId', 'invalid_field'],
    [{ text: '正常', requestId: 7 }, 'requestId', 'invalid_field'],
    [{ text: '正常', context: 'x'.repeat(CONTEXT_MAX_CHARS + 1) }, 'context', 'field_too_long'],
    [null, 'body', 'invalid_field'],
    [[], 'body', 'invalid_field'],
    ['不是对象', 'body', 'invalid_field'],
  ];
  for (const [body, field, code] of cases) {
    const result = validateRewriteBody(body, config);
    assert.equal(result.ok, false, `${JSON.stringify(body)} should fail`);
    if (!result.ok) {
      assert.equal(result.field, field);
      assert.equal(result.code, code);
    }
  }
});

test('C03 组合上限复检：约束包 composedText 与最终 rewrite system+user（20000）', () => {
  const config = resolveConfig({});
  const total = config.values.maxInputChars + config.values.maxOutputChars;
  assert.equal(total, 20000);

  assert.equal(guardConstraintPack({ composedText: 'a'.repeat(total) }, config).ok, true);
  const packOver = guardConstraintPack({ composedText: 'a'.repeat(total + 1) }, config);
  assert.equal(packOver.ok, false);
  if (!packOver.ok) {
    assert.equal(packOver.code, 'composed_too_long');
    assert.equal(packOver.field, 'composedText');
    assert.equal(packOver.max, total);
    assert.equal(packOver.actual, total + 1);
  }
  const packSensitive = guardConstraintPack({ composedText: `约束汇总\n${SECRET}\n结束` }, config);
  assert.equal(packSensitive.ok, false);
  if (!packSensitive.ok) {
    assert.equal(packSensitive.code, 'sensitive_blocked');
    assert.equal(packSensitive.field, 'composedText');
    assert.equal(JSON.stringify(packSensitive).includes(SECRET), false);
  }

  const exactPrepared = {
    constraintText: '',
    messages: { system: 'a'.repeat(9999), user: 'b'.repeat(10000) },
  };
  assert.equal(exactPrepared.messages.system.length + 1 + exactPrepared.messages.user.length, total);
  assert.equal(guardRewriteMessages(exactPrepared, config).ok, true);
  const overMessages = guardRewriteMessages(
    { constraintText: '', messages: { system: 'a'.repeat(9999), user: 'b'.repeat(10001) } },
    config,
  );
  assert.equal(overMessages.ok, false);
  if (!overMessages.ok) {
    assert.equal(overMessages.code, 'composed_too_long');
    assert.equal(overMessages.error, 'too_long');
    assert.equal(overMessages.field, 'messages');
    assert.equal(overMessages.max, total);
    assert.equal(overMessages.actual, total + 1);
  }
  const sensitiveMessages = guardRewriteMessages(
    { constraintText: '', messages: { system: 'system', user: `内容 ${SECRET}` } },
    config,
  );
  assert.equal(sensitiveMessages.ok, false);
  if (!sensitiveMessages.ok) {
    assert.equal(sensitiveMessages.code, 'sensitive_blocked');
    assert.equal(sensitiveMessages.field, 'messages');
    assert.equal(JSON.stringify(sensitiveMessages).includes(SECRET), false);
  }
  const longConstraint = guardRewriteMessages(
    { constraintText: 'c'.repeat(config.values.maxInputChars + 1), messages: { system: 's', user: 'u' } },
    config,
  );
  assert.equal(longConstraint.ok, false);
  if (!longConstraint.ok) {
    assert.equal(longConstraint.field, 'constraintText');
    assert.equal(longConstraint.max, config.values.maxInputChars);
  }
});

test('C03 host submit：敏感命中同时阻断本地模板与已授权云通道，0 模型/0 记录/lastResult undefined', async () => {
  for (const authorized of [true, false]) {
    let calls = 0;
    const harness = createHarness({
      profile: {
        defaultTier: 'standard',
        interaction: { mode: 'auto' },
        cloud: { enabled: true },
        channel: { hostModel: authorized },
      },
      llm: {
        complete: async () => {
          calls += 1;
          return { text: '不该被使用' };
        },
      },
    });
    try {
      const raw = `订单接口 500 报错，配置里是 ${SECRET}，帮我排查`;
      const before = harness.runtime.lastResult;
      const message = await harness.host.submit(raw, { sessionId: 'c03-host', turnId: 't1' });
      assert.equal(message.text, raw, '原文保持不变');
      assert.equal(calls, 0, '0 模型调用');
      assert.equal(harness.runtime.lastResult, before, 'host submit 后 lastResult 保持调用前值');
      const out = await harness.runtime.submit({ text: raw, sessionId: 'c03-host', turnId: 't2' });
      assert.equal(out.applied, false);
      assert.equal(out.text, raw);
      assert.equal(out.result.status, 'skipped');
      assert.equal(out.result.reasonCode, 'sensitive_blocked');
      assert.equal(out.result.source, 'none');
      assert.equal(out.result.durationMs, 0);
      assert.deepEqual(out.result.changes, []);
      assert.deepEqual(out.result.placeholders, []);
      assert.equal(out.result.guard?.passed, true, '应返回中性 guard');
      assert.equal(out.result.enhancedText, undefined);
      assert.equal(harness.runtime.lastResult, before, '直接 submit 也不写 lastResult');
      const internals = harness.runtime as unknown as {
        store: { sessionCount: () => number };
        idem: { size: () => number };
        previews: Map<string, unknown>;
      };
      assert.equal(internals.store.sessionCount(), 0);
      assert.equal(internals.idem.size(), 0);
      assert.equal(internals.previews.size, 0);
    } finally {
      harness.cleanup();
    }
  }
});

test('C03 路由 /preview /constraints /rewrite /rewrite/stream 入口拒绝：敏感与超限 0 模型/0 外连/0 记录，普通与流式同码', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  let hostCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error('不应发起外连');
  }) as unknown as typeof fetch;
  const env = mountRoute({
    llm: {
      listProviders: () => ['host-provider'],
      complete: async () => {
        hostCalls += 1;
        return { text: '不该调用' };
      },
      stream: async function* () {
        hostCalls += 1;
        yield { type: 'text-delta', text: '不该调用' };
      },
    },
  });
  try {
    const historyCount = async () => {
      const res = await call(env.server, 'GET', '/history');
      return Array.isArray(res.body.items) ? res.body.items.length : 0;
    };
    const resultsCount = async () => {
      const res = await call(env.server, 'GET', '/results');
      return Number(res.body.total ?? 0);
    };
    const baseHistory = await historyCount();
    const baseResults = await resultsCount();

    // /preview：源文敏感与 context 敏感（view=full 也必须在 buildFullView 之前拦截）
    for (const [body, field] of [
      [{ text: `请分析 ${SECRET}` }, 'text'],
      [{ text: '请分析这段代码问题并给出修复方案', view: 'full', context: { note: SECRET } }, 'context'],
    ] as const) {
      const res = await call(env.server, 'POST', '/preview', body);
      assert.equal(res.body.ok, false);
      assert.equal(res.body.code, 'sensitive_blocked');
      assert.equal(res.body.field, field);
      assert.equal(res.body.error, 'sensitive_blocked');
      assert.equal(res.raw.includes(SECRET), false, '/preview 响应不得回显敏感原文');
    }
    // /preview 超限/超 1 字拒绝，刚好上限通过
    const exactPreview = await call(env.server, 'POST', '/preview', { text: 'a'.repeat(env.config.values.maxInputChars) });
    assert.equal(exactPreview.body.ok, true, '刚好 maxInputChars 的源文应通过');
    const overPreview = await call(env.server, 'POST', '/preview', {
      text: 'a'.repeat(env.config.values.maxInputChars + 1),
      sessionId: 'c03-over',
    });
    assert.equal(overPreview.body.ok, false);
    assert.equal(overPreview.body.code, 'field_too_long');
    assert.equal(overPreview.body.field, 'text');
    assert.equal(overPreview.body.max, env.config.values.maxInputChars);
    assert.equal(overPreview.body.actual, env.config.values.maxInputChars + 1);
    assert.equal(overPreview.raw.includes('aaaa'), false, '超限响应只含长度，不回显原文');

    // /constraints：敏感与超限都不写 history/results/notice
    const histBeforeConstraints = await historyCount();
    const resBeforeConstraints = await resultsCount();
    for (const [body, field, code] of [
      [{ text: `生成约束 ${SECRET}` }, 'text', 'sensitive_blocked'],
      [{ text: 'a'.repeat(env.config.values.maxInputChars + 1) }, 'text', 'field_too_long'],
      [{ text: 123 }, 'text', 'invalid_field'],
      [{ text: '   ' }, 'text', 'empty_text'],
    ] as const) {
      const res = await call(env.server, 'POST', '/constraints', body);
      assert.equal(res.body.ok, false);
      assert.equal(res.body.code, code, `/constraints ${code}`);
      assert.equal(res.body.field, field);
      assert.equal(res.raw.includes(SECRET), false);
    }
    assert.equal(await historyCount(), histBeforeConstraints, '/constraints 拒绝不写 history');
    assert.equal(await resultsCount(), resBeforeConstraints, '/constraints 拒绝不写 results');

    // /rewrite 与 /rewrite/stream 对同一组字段错误返回同码同字段；流式先 error 再 end
    const maxIn = env.config.values.maxInputChars;
    const maxOut = env.config.values.maxOutputChars;
    const rewriteCases: Array<{ name: string; body: unknown; code: string; field: string; extra?: Record<string, number> }> = [
      { name: 'text-sensitive', body: { text: `帮我分析 ${SECRET}` }, code: 'sensitive_blocked', field: 'text' },
      {
        name: 'source-sensitive',
        body: { stage: 'expand', sourceText: `原文 ${SECRET}`, text: '当前稿' },
        code: 'sensitive_blocked',
        field: 'sourceText',
      },
      {
        name: 'refine-text-sensitive',
        body: { stage: 'refine', sourceText: '原文', text: `当前稿 ${SECRET}`, constraintText: '补充要求' },
        code: 'sensitive_blocked',
        field: 'text',
      },
      {
        name: 'refine-constraint-sensitive',
        body: { stage: 'refine', sourceText: '原文', text: '当前稿', constraintText: `补充 ${SECRET}` },
        code: 'sensitive_blocked',
        field: 'constraintText',
      },
      {
        name: 'context-sensitive',
        body: { text: '正常改写请求文本', context: { note: SECRET } },
        code: 'sensitive_blocked',
        field: 'context',
      },
      {
        name: 'text-over-input',
        body: { text: 'a'.repeat(maxIn + 1) },
        code: 'field_too_long',
        field: 'text',
        extra: { max: maxIn, actual: maxIn + 1 },
      },
      {
        name: 'source-over-input',
        body: { stage: 'expand', sourceText: 'a'.repeat(maxIn + 1), text: '短稿' },
        code: 'field_too_long',
        field: 'sourceText',
        extra: { max: maxIn, actual: maxIn + 1 },
      },
      {
        name: 'current-over-output',
        body: { stage: 'expand', sourceText: '原文', text: 'b'.repeat(maxOut + 1) },
        code: 'field_too_long',
        field: 'text',
        extra: { max: maxOut, actual: maxOut + 1 },
      },
      {
        name: 'constraint-over-input',
        body: { text: '短稿', constraintText: 'c'.repeat(maxIn + 1) },
        code: 'field_too_long',
        field: 'constraintText',
        extra: { max: maxIn, actual: maxIn + 1 },
      },
      {
        name: 'context-over',
        body: { text: '正常改写请求文本', context: 'x'.repeat(CONTEXT_MAX_CHARS + 1) },
        code: 'field_too_long',
        field: 'context',
        extra: { max: CONTEXT_MAX_CHARS, actual: CONTEXT_MAX_CHARS + 1 },
      },
      { name: 'empty', body: { text: '   ' }, code: 'empty_text', field: 'text' },
      { name: 'invalid-field', body: { text: 42 }, code: 'invalid_field', field: 'text' },
      { name: 'invalid-stage', body: { text: '正常', stage: 'oops' }, code: 'invalid_field', field: 'stage' },
      { name: 'invalid-body', body: [], code: 'invalid_field', field: 'body' },
    ];

    for (const item of rewriteCases) {
      const plain = await call(env.server, 'POST', '/rewrite', item.body);
      assert.equal(plain.body.ok, false, `${item.name} plain ok`);
      assert.equal(plain.body.code, item.code, `${item.name} plain code`);
      assert.equal(plain.body.field, item.field, `${item.name} plain field`);
      assert.equal(plain.raw.includes(SECRET), false, `${item.name} plain 不回显敏感原文`);
      if (item.extra) {
        for (const [key, value] of Object.entries(item.extra)) {
          assert.equal(plain.body[key], value, `${item.name} plain ${key}`);
        }
      }

      const stream = await call(env.server, 'POST', '/rewrite/stream', item.body);
      const events = streamEvents(stream.raw);
      const errorEvents = events.filter((event) => event.type === 'error');
      assert.equal(errorEvents.length, 1, `${item.name} stream 应有且仅有一个 error`);
      assert.equal(events.some((event) => event.type === 'done'), false, `${item.name} stream 不得 done`);
      assert.equal(errorEvents[0]!.code, item.code, `${item.name} stream code`);
      assert.equal(errorEvents[0]!.field, item.field, `${item.name} stream field`);
      assert.equal(errorEvents[0]!.reason, plain.body.reason ?? plain.body.code, `${item.name} stream reason`);
      assert.equal(errorEvents[0]!.message, plain.body.error, `${item.name} stream error message`);
      if (item.extra) {
        for (const [key, value] of Object.entries(item.extra)) {
          assert.equal(errorEvents[0]![key], value, `${item.name} stream ${key}`);
        }
      }
      assert.equal(stream.raw.includes(SECRET), false, `${item.name} stream 不回显敏感原文`);
      assert.equal(stream.res.writableEnded, true, `${item.name} stream 必须 end`);
      const ops = stream.res.out.ops;
      assert.ok(ops.lastIndexOf('write') < ops.lastIndexOf('end'), `${item.name} stream 先 error(write) 再 end`);
    }

    assert.equal(hostCalls, 0, '全部入口拒绝时 0 宿主模型调用');
    assert.equal(fetchCalls, 0, '全部入口拒绝时 0 外连');
    assert.equal(await resultsCount(), resBeforeConstraints, '/rewrite* 拒绝不写 results');
    const state = await call(env.server, 'GET', '/state');
    assert.equal(state.body.lastRewrite ?? null, null, '拒绝不得更新 lastRewrite');
    assert.equal(state.body.lastFailure ?? null, null, '拒绝不得更新 lastFailure');
    assert.ok(env.blocked.some((entry) => entry.entry === 'preview'));
    assert.ok(env.blocked.some((entry) => entry.entry === 'constraints'));
    assert.ok(env.blocked.some((entry) => entry.entry === 'rewrite'));
    assert.ok(env.blocked.some((entry) => entry.entry === 'rewrite/stream'));
    // 日志只记录入口/字段/原因类别，不记录原文
    assert.equal(env.blocked.some((item) => JSON.stringify(item.issue).includes(SECRET)), false);
  } finally {
    globalThis.fetch = originalFetch;
    env.cleanup();
  }
});

test('C03 路由组合上限：/rewrite 与 /constraints 在最终合成串超限时返回 composed_too_long，0 模型/0 记录', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  let hostCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error('不应外连');
  }) as unknown as typeof fetch;
  const env = mountRoute({
    profile: { cloud: { enabled: true }, channel: { hostModel: true, ownKey: true }, limits: { maxInputChars: 50, maxOutputChars: 50 } },
    llm: {
      listProviders: () => ['host-provider'],
      complete: async () => {
        hostCalls += 1;
        return { text: '不该调用' };
      },
      stream: async function* () {
        hostCalls += 1;
        yield { type: 'text-delta', text: '不该调用' };
      },
    },
  });
  try {
    const resultsBefore = (await call(env.server, 'GET', '/results')).body.total;
    // 字段本身未超限，但最终 system+user 超过 200+200
    const plain = await call(env.server, 'POST', '/rewrite', { stage: 'raw', text: '短文本' });
    assert.equal(plain.body.ok, false);
    assert.equal(plain.body.code, 'composed_too_long');
    assert.equal(plain.body.field, 'messages');
    assert.equal(plain.body.max, 100);
    assert.ok(plain.body.actual > 100);
    const stream = await call(env.server, 'POST', '/rewrite/stream', { stage: 'raw', text: '短文本' });
    const events = streamEvents(stream.raw);
    assert.equal(events.length >= 1, true);
    const errorEvent = events.find((event) => event.type === 'error');
    assert.ok(errorEvent);
    assert.equal(errorEvent.code, 'composed_too_long');
    assert.equal(errorEvent.field, 'messages');
    assert.equal(errorEvent.max, plain.body.max);
    assert.equal(errorEvent.actual, plain.body.actual);
    assert.equal(stream.res.writableEnded, true);
    // 约束包 composedText 同口径超限
    const constraints = await call(env.server, 'POST', '/constraints', { text: '短文本' });
    assert.equal(constraints.body.ok, false);
    assert.equal(constraints.body.code, 'composed_too_long');
    assert.equal(constraints.body.field, 'composedText');
    assert.equal(constraints.body.max, 100);
    assert.ok(constraints.body.actual > 100);
    assert.equal(hostCalls, 0);
    assert.equal(fetchCalls, 0);
    assert.equal((await call(env.server, 'GET', '/results')).body.total, resultsBefore);
  } finally {
    globalThis.fetch = originalFetch;
    env.cleanup();
  }
});

test('C03 underMin 重试追加约束前复检：超限时不发起第二次模型请求', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  let firstCombinedLength = 0;
  globalThis.fetch = (async (_url: string, init?: { body?: string }) => {
    fetchCalls += 1;
    const parsed = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ content?: string }> };
    if (firstCombinedLength === 0 && Array.isArray(parsed.messages) && parsed.messages.length >= 2) {
      firstCombinedLength = String(parsed.messages[0]?.content ?? '').length + 1 + String(parsed.messages[1]?.content ?? '').length;
    }
    return mockJson('短');
  }) as unknown as typeof fetch;
  const env = mountRoute({ profile: { cloud: { enabled: true }, channel: { ownKey: true }, limits: { maxInputChars: 16000, maxOutputChars: 24000 } } });
  try {
    const saved = await call(env.server, 'POST', '/providers', {
      name: 'P',
      baseURL: 'https://p.example/v1',
      apiKey: 'sk-pppp-12345678',
      model: 'model-p',
    });
    assert.equal(saved.body.ok, true);
    const active = await call(env.server, 'POST', '/providers/active', { id: saved.body.item.id });
    assert.equal(active.body.ok, true);

    // 标定：宽上限下 expand 首次请求的实际 system+user 组合长度
    const probe = await call(env.server, 'POST', '/rewrite', { stage: 'expand', text: SAMPLE_DEBUG, sessionId: 'c03-cal' });
    assert.equal(probe.body.ok, false, '短输出应触发 underMin');
    assert.ok(firstCombinedLength > 0, '应捕获到首次请求消息长度');
    assert.ok(fetchCalls >= 2, '宽上限下应允许重试一次');

    // 把组合上限压到「首次刚好通过、追加约束后超限」的区间
    const total = firstCombinedLength + 10;
    const maxInput = Math.max(SAMPLE_DEBUG.length + 20, Math.floor(total / 2));
    const maxOutput = total - maxInput;
    assert.ok(maxOutput > SAMPLE_DEBUG.length, `maxOutput=${maxOutput} 应能容纳当前稿`);
    env.config.values.maxInputChars = maxInput;
    env.config.values.maxOutputChars = maxOutput;

    fetchCalls = 0;
    const res = await call(env.server, 'POST', '/rewrite', { stage: 'expand', text: SAMPLE_DEBUG, sessionId: 'c03-retry' });
    assert.equal(fetchCalls, 1, '重试追加约束后超限：不得发起第二次模型请求');
    assert.equal(res.body.ok, false);
    assert.equal(res.body.failure, 'underMin');
    assert.equal(res.body.underMinRetry?.attempted, true);
    assert.equal(res.body.underMinRetry?.secondHanzi, null, '未重试时 secondHanzi 为 null');
    assert.equal(res.body.persisted, false, 'underMin 失败不落库');
  } finally {
    globalThis.fetch = originalFetch;
    env.cleanup();
  }
});

test('C03 D1 语法非法/截断 JSON 请求体四入口统一 invalid_field/body，不回显哨兵或原始片段，0 模型/0 外连/0 记录', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  let hostCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error('不应发起外连');
  }) as unknown as typeof fetch;
  const env = mountRoute({
    llm: {
      listProviders: () => ['host-provider'],
      complete: async () => {
        hostCalls += 1;
        return { text: '不该调用' };
      },
      stream: async function* () {
        hostCalls += 1;
        yield { type: 'text-delta', text: '不该调用' };
      },
    },
  });
  try {
    const resultsBefore = (await call(env.server, 'GET', '/results')).body.total;
    const historyBefore = (await call(env.server, 'GET', '/history')).body.items.length;
    const filesBefore = dirSnapshot(env.dir);
    const sentinel = 'ORDINARY_SENTINEL_BODY_9f3';
    const malformedBodies = [
      // 完全非 JSON：Node SyntaxError.message 原本会把开头片段回显进响应
      `${sentinel} ${SECRET} 这不是 JSON`,
      // 截断 JSON：包含普通标记与 sk- 形态敏感串，未闭合
      `{"text":"${sentinel}-trunc ${SECRET}"`,
    ];
    const entries = ['preview', 'constraints', 'rewrite', 'rewrite/stream'] as const;
    for (const rawBody of malformedBodies) {
      for (const entry of entries) {
        const res = await callRaw(env.server, 'POST', `/${entry}`, rawBody);
        if (entry === 'rewrite/stream') {
          const events = streamEvents(res.raw);
          const errors = events.filter((event) => event.type === 'error');
          assert.equal(errors.length, 1, `${entry} 应有且仅有一个 error 事件`);
          const errorEvent = errors[0]!;
          assert.equal(errorEvent.code, 'invalid_field');
          assert.equal(errorEvent.field, 'body');
          assert.equal(errorEvent.reason, 'invalid_field');
          assert.equal(errorEvent.message, 'invalid_field');
          assert.equal(errorEvent.failure ?? null, null);
          assert.equal(events.some((event) => event.type === 'done'), false);
          assert.equal(res.res.writableEnded, true, `${entry} 必须 end`);
          assert.ok(res.res.out.ops.lastIndexOf('write') < res.res.out.ops.lastIndexOf('end'), `${entry} 先 error 再 end`);
        } else {
          assert.equal(res.body.ok, false, `${entry} ok`);
          assert.equal(res.body.code, 'invalid_field', `${entry} code`);
          assert.equal(res.body.error, 'invalid_field', `${entry} error`);
          assert.equal(res.body.reason, 'invalid_field', `${entry} reason`);
          assert.equal(res.body.field, 'body', `${entry} field`);
        }
        for (const forbidden of [sentinel, SECRET, 'Unexpected', 'is not valid JSON', 'not valid JSON']) {
          assert.equal(res.raw.includes(forbidden), false, `${entry} 响应不得回显 ${forbidden}`);
        }
      }
    }
    assert.equal(hostCalls, 0, 'malformed 请求 0 宿主模型调用');
    assert.equal(fetchCalls, 0, 'malformed 请求 0 外连');
    assert.equal((await call(env.server, 'GET', '/results')).body.total, resultsBefore, 'malformed 不写 results');
    assert.equal((await call(env.server, 'GET', '/history')).body.items.length, historyBefore, 'malformed 不写 history');
    assert.deepEqual(dirSnapshot(env.dir), filesBefore, 'malformed 不落盘');
    const state = await call(env.server, 'GET', '/state');
    assert.equal(state.body.lastRewrite ?? null, null, 'malformed 不更新 lastRewrite');
    assert.equal(state.body.lastFailure ?? null, null, 'malformed 不更新 lastFailure');
    for (const entry of entries) {
      const blocked = env.blocked.filter((item) => item.entry === entry);
      assert.ok(blocked.length >= 1, `onInputBlocked 应记录 ${entry}`);
      assert.equal(blocked[0]!.issue.code, 'invalid_field');
      assert.equal(blocked[0]!.issue.field, 'body');
      const serialized = JSON.stringify(blocked);
      assert.equal(serialized.includes(sentinel), false, 'blocked 日志不含哨兵原文');
      assert.equal(serialized.includes(SECRET), false, 'blocked 日志不含敏感原文');
    }
  } finally {
    globalThis.fetch = originalFetch;
    env.cleanup();
  }
});

test('C03 D1 超过 64KiB 请求体四入口统一 field_too_long/body（max/actual 正确，不泄露内容），0 模型/0 外连/0 记录', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  let hostCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error('不应发起外连');
  }) as unknown as typeof fetch;
  const env = mountRoute({
    llm: {
      listProviders: () => ['host-provider'],
      complete: async () => {
        hostCalls += 1;
        return { text: '不该调用' };
      },
      stream: async function* () {
        hostCalls += 1;
        yield { type: 'text-delta', text: '不该调用' };
      },
    },
  });
  try {
    const resultsBefore = (await call(env.server, 'GET', '/results')).body.total;
    const historyBefore = (await call(env.server, 'GET', '/history')).body.items.length;
    const filesBefore = dirSnapshot(env.dir);
    const BODY_LIMIT = 64 * 1024;
    const marker = 'ORDINARY_OVERSIZE_SENTINEL_7c1';
    const rawBody = `{"text":"${'a'.repeat(BODY_LIMIT)}${marker} ${SECRET}"}`;
    const byteLength = Buffer.byteLength(rawBody, 'utf8');
    assert.ok(byteLength > BODY_LIMIT, `请求体应超过 64KiB（实际 ${byteLength}）`);
    const entries = ['preview', 'constraints', 'rewrite', 'rewrite/stream'] as const;
    for (const entry of entries) {
      const res = await callRaw(env.server, 'POST', `/${entry}`, rawBody);
      if (entry === 'rewrite/stream') {
        const events = streamEvents(res.raw);
        const errors = events.filter((event) => event.type === 'error');
        assert.equal(errors.length, 1, `${entry} 应有且仅有一个 error 事件`);
        const errorEvent = errors[0]!;
        assert.equal(errorEvent.code, 'field_too_long');
        assert.equal(errorEvent.field, 'body');
        assert.equal(errorEvent.reason, 'field_too_long');
        assert.equal(errorEvent.message, 'too_long');
        assert.equal(errorEvent.max, BODY_LIMIT);
        assert.equal(errorEvent.actual, byteLength);
        assert.equal(errorEvent.failure ?? null, null);
        assert.equal(events.some((event) => event.type === 'done'), false);
        assert.equal(res.res.writableEnded, true, `${entry} 必须 end`);
        assert.ok(res.res.out.ops.lastIndexOf('write') < res.res.out.ops.lastIndexOf('end'), `${entry} 先 error 再 end`);
      } else {
        assert.equal(res.body.ok, false, `${entry} ok`);
        assert.equal(res.body.code, 'field_too_long', `${entry} code`);
        assert.equal(res.body.error, 'too_long', `${entry} error`);
        assert.equal(res.body.reason, 'field_too_long', `${entry} reason`);
        assert.equal(res.body.field, 'body', `${entry} field`);
        assert.equal(res.body.max, BODY_LIMIT, `${entry} max`);
        assert.equal(res.body.actual, byteLength, `${entry} actual`);
      }
      for (const forbidden of [marker, SECRET, 'aaaa', '请求体过大', 'Unexpected']) {
        assert.equal(res.raw.includes(forbidden), false, `${entry} 响应不得回显 ${forbidden}`);
      }
    }
    assert.equal(hostCalls, 0, 'oversize 请求 0 宿主模型调用');
    assert.equal(fetchCalls, 0, 'oversize 请求 0 外连');
    assert.equal((await call(env.server, 'GET', '/results')).body.total, resultsBefore, 'oversize 不写 results');
    assert.equal((await call(env.server, 'GET', '/history')).body.items.length, historyBefore, 'oversize 不写 history');
    assert.deepEqual(dirSnapshot(env.dir), filesBefore, 'oversize 不落盘');
    const state = await call(env.server, 'GET', '/state');
    assert.equal(state.body.lastRewrite ?? null, null, 'oversize 不更新 lastRewrite');
    assert.equal(state.body.lastFailure ?? null, null, 'oversize 不更新 lastFailure');
    for (const entry of entries) {
      const blocked = env.blocked.filter((item) => item.entry === entry);
      assert.ok(blocked.length >= 1, `onInputBlocked 应记录 ${entry}`);
      assert.equal(blocked[0]!.issue.code, 'field_too_long');
      assert.equal(blocked[0]!.issue.field, 'body');
      assert.equal(blocked[0]!.issue.max, BODY_LIMIT);
      assert.equal(blocked[0]!.issue.actual, byteLength);
      const serialized = JSON.stringify(blocked);
      assert.equal(serialized.includes(marker), false, 'blocked 日志不含原请求内容');
      assert.equal(serialized.includes(SECRET), false, 'blocked 日志不含敏感原文');
    }
  } finally {
    globalThis.fetch = originalFetch;
    env.cleanup();
  }
});