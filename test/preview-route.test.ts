import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveConfig } from '../src/config.js';
import { buildFingerprint } from '../src/core/build-info.js';
import { mountPreviewRoute, PREVIEW_ROUTE_PREFIX, isChatModelId, recommendedModel, thinkingPlanFor } from '../src/host/preview-route.js';
import { RESULTS_FILE } from '../src/host/results-store.js';
import type { ResolvedConfig } from '../src/types.js';

const DEBUG_CASE = '订单接口 500 了，日志里是 Cannot read properties of undefined，帮我看看怎么修';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function config(): ResolvedConfig {
  return resolveConfig({
    profile: {
      defaultTier: 'standard',
      interaction: { mode: 'inject' },
      cloud: { enabled: true },
      channel: { hostModel: true, ownKey: true },
    },
  });
}

function configWithChannel(order: 'own-key-first' | 'host-first'): ResolvedConfig {
  return resolveConfig({
    profile: {
      defaultTier: 'standard',
      interaction: { mode: 'inject' },
      cloud: { enabled: true },
      channel: { order, hostModel: true, ownKey: true },
    },
  });
}

function makeWebServer() {
  const routes = new Map<string, (req: unknown, res: unknown) => unknown>();
  return {
    routes,
    register(route: { path: string; handler: (req: unknown, res: unknown) => unknown }) {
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
    end(body: string) {
      out.body = body;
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

function makeGet() {
  return { method: 'GET', url: `${PREVIEW_ROUTE_PREFIX}/state` };
}

function makePost(payload: unknown) {
  const stream = Readable.from([Buffer.from(JSON.stringify(payload), 'utf8')]);
  return Object.assign(stream, { method: 'POST', url: `${PREVIEW_ROUTE_PREFIX}/preview` });
}

/** 每 300ms 一段，便于在测试里用 res.close 触发取消，不需要真实网络。 */
function makeSlowLlm() {
  let produced = 0;
  let aborted = false;
  return {
    listProviders: () => ['mock'],
    listModels: () => ['mock-model'],
    getProduced: () => produced,
    wasAborted: () => aborted,
    stream: async function* stream(options: { signal?: AbortSignal }) {
      for (let index = 1; index <= 10; index += 1) {
        await sleep(300);
        if (options.signal?.aborted) {
          aborted = true;
          throw Object.assign(new Error('AbortError'), { name: 'AbortError' });
        }
        produced = index;
        yield { type: 'text-delta', text: `第 ${index} 段。` };
      }
      yield { type: 'finish', reason: 'stop' };
    },
  };
}

const stats = {
  steps: 6,
  injected: 4,
  skipped: 2,
  repeats: 1,
  injectSkips: { light_tier: 1, too_short: 1 },
  lastReason: 'inject:standard',
  updatedAt: '2026-11-16T00:00:00.000Z',
};

test('预览路由：webServer 缺失时静默跳过，不报错', () => {
  const report = mountPreviewRoute({
    ctx: { get: () => undefined },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });
  assert.equal(report.mounted, false);
  assert.equal(report.reason, 'webServer 不可用');
});

test('预览路由：state 返回同源构建指纹，且 GET /state 不改变状态', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'pe-preview-state-'));
  const previousStateDir = process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = stateDir;
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error('GET /state must not fetch');
  }) as unknown as typeof fetch;
  try {
    const server = makeWebServer();
    const report = mountPreviewRoute({
      ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
      config: config(),
      version: '0.7.0',
      snapshot: () => stats,
    });
    assert.equal(report.mounted, true);

    const build = buildFingerprint();
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/state`)!(makeGet(), res);
    const body = JSON.parse(res.out.body);
    assert.equal(body.ok, true);
    assert.equal(body.version, build.version);
    assert.notEqual(body.version, '0.7.0');
    assert.equal(body.buildVersion, build.buildVersion);
    assert.equal(body.gitSha, build.gitSha);
    assert.equal(body.builtAt, build.builtAt);
    assert.equal(body.dirty, build.dirty);
    assert.deepEqual(body.build, build);
    assert.equal(body.mode, 'inject');
    assert.equal(body.coverage, 'standard');
    assert.equal(body.stats.steps, 6);
    assert.equal(body.stats.injected, 4);
    assert.equal(body.skips.light_tier, 1);
    assert.equal(body.historySize, 0);
    assert.equal(body.lastRewrite, null);

    const snapshotBefore = structuredClone({
      historySize: body.historySize,
      lastRewrite: body.lastRewrite,
      stats: body.stats,
      skips: body.skips,
      feedback: body.feedback,
      lastFailure: body.lastFailure,
      model: body.model,
      pool: body.pool,
    });
    const res2 = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/state`)!(makeGet(), res2);
    const body2 = JSON.parse(res2.out.body);
    assert.equal(body2.version, build.version);
    assert.equal(body2.buildVersion, build.buildVersion);
    assert.deepEqual(
      {
        historySize: body2.historySize,
        lastRewrite: body2.lastRewrite,
        stats: body2.stats,
        skips: body2.skips,
        feedback: body2.feedback,
        lastFailure: body2.lastFailure,
        model: body2.model,
        pool: body2.pool,
      },
      snapshotBefore,
    );
    assert.equal(fetchCalls, 0);
    assert.deepEqual(readdirSync(stateDir), []);
  } finally {
    globalThis.fetch = originalFetch;
    if (previousStateDir === undefined) delete process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
    else process.env.DSH_PROMPT_ENHANCER_STATE_DIR = previousStateDir;
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('预览路由：preview 默认返回真实会注入的约束，而不是完整增强', async () => {
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });

  const res = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/preview`)!(makePost({ text: DEBUG_CASE }), res);
  const body = JSON.parse(res.out.body);
  assert.equal(body.ok, true);
  assert.equal(body.view, 'notice');
  assert.equal(body.decision.inject, true);
  assert.equal(body.decision.reason, 'ok');
  assert.ok(typeof body.noticeText === 'string' && body.noticeText.includes('无需回复'));
  assert.equal(body.noticeText.includes(DEBUG_CASE), false, '预览同样不复述原文');
  assert.equal(body.enhancedText, null, '默认视图不跑完整管线');
  assert.equal(body.diff, null);
  assert.equal(body.intent, 'code_debug');
});

test('预览路由：短句返回 inject=false 与可解释的原因', async () => {
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });

  const res = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/preview`)!(makePost({ text: '帮我看看' }), res);
  const body = JSON.parse(res.out.body);
  assert.equal(body.decision.inject, false);
  assert.equal(body.decision.reason, 'too_short');
  assert.equal(body.noticeText, null);
});

test('预览路由：view=full 返回完整增强与行级差异', async () => {
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });

  const res = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/preview`)!(makePost({ text: DEBUG_CASE, view: 'full' }), res);
  const body = JSON.parse(res.out.body);
  assert.equal(body.ok, true);
  assert.equal(body.view, 'full');
  assert.ok(typeof body.enhancedText === 'string' && body.enhancedText.includes(DEBUG_CASE));
  assert.ok(Array.isArray(body.diff) && body.diff.length > 0);
  assert.ok(body.diff.some((line: { op: string }) => line.op === 'add'));
  assert.ok(body.durationMs >= 0);
  // 完整视图也要带回 notice 判定，UI 才能在同一个响应里说明「真正注入的是什么」
  assert.equal(body.decision.inject, true);
  assert.ok(typeof body.noticeText === 'string');
});

test('预览路由：空输入与非 POST 请求不会抛错', async () => {
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });
  const handler = server.routes.get(`${PREVIEW_ROUTE_PREFIX}/preview`)!;

  const empty = makeRes();
  await handler(makePost({ text: '   ' }), empty);
  assert.equal(JSON.parse(empty.out.body).error, 'empty_text');

  const wrongMethod = makeRes();
  await handler(makeGet(), wrongMethod);
  assert.equal(wrongMethod.out.status, 405);
});

test('预览路由：请求体是非法 JSON 时返回 ok:false 而不是 500', async () => {
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });
  const handler = server.routes.get(`${PREVIEW_ROUTE_PREFIX}/preview`)!;
  const bad = Object.assign(Readable.from([Buffer.from('{oops', 'utf8')]), { method: 'POST' });
  const res = makeRes();
  await handler(bad, res);
  assert.equal(JSON.parse(res.out.body).ok, false);
});

test('预览路由：原文已足够时 full 视图标记 noop，避免渲染只在重复的 diff', async () => {
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });
  const raw = '解释一下幂等\n要求：先给结论；不确定的内容直接标注，不要补造事实。';
  const res = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/preview`)!(makePost({ text: raw, view: 'full' }), res);
  const body = JSON.parse(res.out.body);
  assert.equal(body.ok, true);
  assert.equal(body.noop, true, '增强结果与原文一致时必须显式标记');
  assert.equal(body.enhancedText, raw);
  assert.ok(Array.isArray(body.diff));
});

function makeGetPath(path: string) {
  return { method: 'GET', url: path };
}

test('预览历史：每次预览进入内存历史，最新在前，带可回填原文', async () => {
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = mkdtempSync(join(tmpdir(), 'pe-history-'));
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/preview`)!(makePost({ text: DEBUG_CASE }), makeRes());

  const res = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/history`)!(makeGetPath(`${PREVIEW_ROUTE_PREFIX}/history`), res);
  const body = JSON.parse(res.out.body);
  assert.equal(body.ok, true);
  assert.ok(body.items.length >= 1);
  assert.equal(body.items[0].text, DEBUG_CASE, '历史项要能回填原文');
  assert.equal(typeof body.items[0].id, 'string');
  assert.equal(body.items[0].inject, true);
  assert.equal(body.limit, 20);
});

test('反馈：up 落盘但不含原文，计数可从 state 读到', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-feedback-'));
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });

  const res = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/feedback`)!(
    makePost({ verdict: 'up', id: 'pv-1', intent: 'code_debug', tier: 'standard' }),
    res,
  );
  const body = JSON.parse(res.out.body);
  assert.equal(body.ok, true);
  assert.ok(body.feedback.up >= 1);

  const file = readFileSync(join(dir, 'feedback.jsonl'), 'utf8');
  assert.ok(file.includes('"verdict":"up"'));
  assert.equal(file.includes(DEBUG_CASE), false, '反馈只记枚举，不记用户原文');

  const stateRes = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/state`)!(makeGet(), stateRes);
  const state = JSON.parse(stateRes.out.body);
  assert.ok(state.feedback.up >= 1);
});

test('反馈：非法 verdict 不写盘', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-feedback-bad-'));
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });

  const res = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/feedback`)!(makePost({ verdict: 'meh' }), res);
  assert.equal(JSON.parse(res.out.body).error, 'invalid_verdict');
});

test('预览路由：full 视图返回折叠后的 diff 与统计', async () => {
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = mkdtempSync(join(tmpdir(), 'pe-diff-'));
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });
  // 只有一处改动的长文本：折叠后行数应远小于原文行数
  const raw = Array.from({ length: 40 }, (_, i) => `第 ${i + 1} 行内容`).join('\n');
  const res = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/preview`)!(makePost({ text: raw, view: 'full' }), res);
  const body = JSON.parse(res.out.body);
  assert.equal(body.ok, true);
  assert.ok(body.diffStats.hidden > 0, '长文本应折叠掉未变段');
  assert.ok(body.diff.length < 12, `折叠后行数应显著减少，实际 ${body.diff.length}`);
});

test('深度改写：无宿主模型时降级为本地模板并说明原因', async () => {
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = mkdtempSync(join(tmpdir(), 'pe-rewrite-local-'));
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });
  const res = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(
    makePost({ text: '帮我做一个贪吃蛇小游戏，支持暂停、计分和移动端适配', tier: 'deep' }),
    res,
  );
  const body = JSON.parse(res.out.body);
  assert.equal(body.ok, true);
  assert.equal(body.provider, 'local-template');
  assert.ok(String(body.fallbackReason).includes('llm'));
  assert.ok(body.text.includes('【待补充：'));
  assert.equal(body.schemaVersion, 2);
  assert.ok(Array.isArray(body.questions) && body.questions.length > 0);
  assert.ok(Array.isArray(body.assumptions));
  assert.equal(body.intent, 'code_change');
  assert.equal(body.scene, 'game');
  assert.equal(body.tierMeta.requested, 'deep');
  assert.equal(body.tierMeta.applied, 'standard');
  assert.ok(body.tierMeta.downgrades.includes('rewrite_fallback_local'));
});

test('深度改写：宿主模型可用时走 host-llm', async () => {
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = mkdtempSync(join(tmpdir(), 'pe-rewrite-llm-'));
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
    llm: { complete: async () => ({ text: '目标\n- 可运行\n\n功能\n- 开始 / 暂停' }) },
  });
  const res = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '做一个贪吃蛇小游戏' }), res);
  const body = JSON.parse(res.out.body);
  assert.equal(body.ok, true);
  assert.equal(body.provider, 'host-llm');
  assert.ok(body.text.startsWith('目标'));
  assert.equal(typeof body.durationMs, 'number');
});

test('深度改写：模型抛错时回退本地模板，不让用户空手而归', async () => {
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = mkdtempSync(join(tmpdir(), 'pe-rewrite-fail-'));
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
    llm: {
      complete: async () => {
        throw new Error('upstream 503');
      },
    },
  });
  const res = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '做一个贪吃蛇小游戏' }), res);
  const body = JSON.parse(res.out.body);
  assert.equal(body.ok, true);
  assert.equal(body.provider, 'local-template');
  assert.ok(String(body.fallbackReason).includes('503'));
});

test('深度改写：兼容只提供 chat 签名的宿主服务', async () => {
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = mkdtempSync(join(tmpdir(), 'pe-rewrite-chat-'));
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
    llm: {
      chat: async () => ({ message: { content: '目标\n- 来自 chat 签名' } }),
    },
  });
  const res = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '做一个贪吃蛇小游戏' }), res);
  const body = JSON.parse(res.out.body);
  assert.equal(body.provider, 'host-llm');
  assert.ok(body.text.includes('来自 chat 签名'));
});

test('深度改写：走宿主 stream 接口（dsh-llm 的受支持入口）', async () => {
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = mkdtempSync(join(tmpdir(), 'pe-stream-'));
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
    llm: {
      listProviders: () => ['deepseek-official'],
      listModels: () => [{ id: 'deepseek-flash' }],
      stream: async function* stream() {
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text: '目标\n' };
        yield { type: 'text-delta', index: 0, text: '- 可运行' };
        yield { type: 'finish', reason: 'stop' };
      },
    },
  });
  const res = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '做一个贪吃蛇小游戏' }), res);
  const body = JSON.parse(res.out.body);
  assert.equal(body.provider, 'host-llm');
  assert.equal(body.text, '目标\n- 可运行');
});

test('深度改写：stream 以 error 结束时回退本地模板，并带上错误码', async () => {
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = mkdtempSync(join(tmpdir(), 'pe-stream-fail-'));
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
    llm: {
      listProviders: () => ['deepseek-official'],
      stream: async function* stream() {
        yield { type: 'text-delta', index: 0, text: '半截' };
        yield { type: 'finish', reason: 'error', code: 'AUTH' };
      },
    },
  });
  const res = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '做一个贪吃蛇小游戏' }), res);
  const body = JSON.parse(res.out.body);
  assert.equal(body.provider, 'local-template');
  assert.ok(String(body.fallbackReason).includes('AUTH'));
});

test('深度改写：客户端断开后停止上游，不返回本地兜底', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-cancel-stop-'));
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const server = makeWebServer();
  const llm = makeSlowLlm();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
    llm,
  });
  const res = makeRes();
  const request = Promise.resolve(
    server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(
      makePost({ text: '做一个贪吃蛇小游戏' }),
      res,
    ),
  );
  await sleep(700);
  const atAbort = llm.getProduced();
  res.emit('close');
  await request;
  await sleep(1200);
  assert.equal(llm.wasAborted(), true, '上游 stream 必须收到 abort');
  assert.ok(llm.getProduced() <= atAbort + 1, `abort 后产出不得继续：${atAbort} → ${llm.getProduced()}`);
  assert.equal(res.out.body, '', '取消不得返回本地模板');
  assert.equal(res.writableEnded, false, '取消不得写出响应');
});

test('深度改写：取消不落 results.jsonl', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-cancel-store-'));
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const server = makeWebServer();
  const llm = makeSlowLlm();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
    llm,
  });
  const res = makeRes();
  const request = Promise.resolve(
    server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(
      makePost({ text: '做一个贪吃蛇小游戏' }),
      res,
    ),
  );
  await sleep(700);
  res.emit('close');
  await request;
  await sleep(1200);
  assert.equal(existsSync(join(dir, RESULTS_FILE)), false, '取消后不得创建结果文件');
});

test('深度改写：timeout reason 保留调用超时文案，不冒充取消', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-timeout-copy-'));
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
    llm: {
      listProviders: () => ['mock'],
      listModels: () => ['mock-model'],
      stream: async function* stream() {
        throw Object.assign(new Error('调用超时（90 秒未返回）'), { code: 'REWRITE_TIMEOUT' });
      },
    },
  });
  const res = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '做一个贪吃蛇小游戏' }), res);
  const body = JSON.parse(res.out.body);
  assert.equal(body.provider, 'local-template');
  assert.ok(String(body.fallbackReason).includes('调用超时'));
  assert.ok(!String(body.fallbackReason).includes('取消'), 'timeout 不得被文案成取消');
});

test('深度改写：system 消息被拒时自动合并成单条 user 重试', async () => {
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = mkdtempSync(join(tmpdir(), 'pe-merge-'));
  const server = makeWebServer();
  let calls = 0;
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
    llm: {
      listProviders: () => ['deepseek-official'],
      stream: async function* stream(options: Record<string, unknown>) {
        calls += 1;
        const messages = options.messages as Array<{ role: string }>;
        if (calls === 1) {
          // 首次带 system 时按版本差异拒绝
          yield { type: 'finish', reason: 'error', code: 'INVALID_MESSAGE' };
          assert.equal(messages[0].role, 'system');
          return;
        }
        assert.equal(messages.length, 1, '第二次应合并成单条 user');
        yield { type: 'text-delta', index: 0, text: '合并后成功' };
        yield { type: 'finish', reason: 'stop' };
      },
    },
  });
  const res = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '做一个贪吃蛇小游戏' }), res);
  const body = JSON.parse(res.out.body);
  assert.equal(body.provider, 'host-llm');
  assert.equal(body.text, '合并后成功');
  assert.equal(calls, 2);
});

test('深度改写：文本只在 block-end 的完整块里时也能取到', async () => {
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = mkdtempSync(join(tmpdir(), 'pe-blockend-'));
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
    llm: {
      listProviders: () => ['deepseek-official'],
      stream: async function* stream() {
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'block-end', index: 0, block: { type: 'text', text: '只在块里的文本' } };
        yield { type: 'finish', reason: 'stop' };
      },
    },
  });
  const res = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '做一个贪吃蛇小游戏' }), res);
  const body = JSON.parse(res.out.body);
  assert.equal(body.provider, 'host-llm');
  assert.equal(body.text, '只在块里的文本');
});

test('深度改写：流里没有任何文本时，错误信息带上已见到的块类型', async () => {
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = mkdtempSync(join(tmpdir(), 'pe-empty-'));
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
    llm: {
      listProviders: () => ['deepseek-official'],
      stream: async function* stream() {
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'usage', usage: { input: 10, output: 0 } };
        yield { type: 'finish', reason: 'stop' };
      },
    },
  });
  const res = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '做一个贪吃蛇小游戏' }), res);
  const body = JSON.parse(res.out.body);
  assert.equal(body.provider, 'local-template');
  assert.ok(String(body.fallbackReason).includes('EMPTY_RESPONSE'));
  assert.ok(String(body.fallbackReason).includes('block-start'), '要带出块类型便于定位');
});

test('深度改写：finish.reason 是 { kind, failure } 对象时也能识别失败', async () => {
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = mkdtempSync(join(tmpdir(), 'pe-reason-obj-'));
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
    llm: {
      listProviders: () => ['deepseek-official'],
      stream: async function* stream() {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'MISSING_CREDENTIAL' } } };
      },
    },
  });
  const res = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '做一个贪吃蛇小游戏' }), res);
  const body = JSON.parse(res.out.body);
  assert.equal(body.provider, 'local-template');
  assert.ok(String(body.fallbackReason).includes('MISSING_CREDENTIAL'), body.fallbackReason);
});

test('深度改写：finish.reason 为 { kind: "stop" } 时正常收尾', async () => {
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = mkdtempSync(join(tmpdir(), 'pe-reason-stop-'));
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
    llm: {
      listProviders: () => ['deepseek-official'],
      stream: async function* stream() {
        yield { type: 'text-delta', index: 0, text: '正常内容' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    },
  });
  const res = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '做一个贪吃蛇小游戏' }), res);
  const body = JSON.parse(res.out.body);
  assert.equal(body.provider, 'host-llm');
  assert.equal(body.text, '正常内容');
});

test('深度改写：listProviders 返回对象数组时取 id 作为 route 名', async () => {
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = mkdtempSync(join(tmpdir(), 'pe-provider-obj-'));
  const server = makeWebServer();
  let seen = '';
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
    llm: {
      // providerInfo() 的真实形态
      listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
      listModels: () => [{ id: 'deepseek-flash' }],
      stream: async function* stream(options: Record<string, unknown>) {
        seen = String(options.provider);
        yield { type: 'text-delta', index: 0, text: 'ok' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    },
  });
  const res = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '做一个贪吃蛇小游戏' }), res);
  assert.equal(seen, 'deepseek-official', '必须用 id，而不是展示名');
  assert.equal(JSON.parse(res.out.body).provider, 'host-llm');
});

test('深度改写：账号 route 优先于 API key route', async () => {
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = mkdtempSync(join(tmpdir(), 'pe-provider-rank-'));
  const server = makeWebServer();
  const tried: string[] = [];
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
    llm: {
      // 真实顺序：official 在前，但桌面端只有账号凭据
      listProviders: () => [{ id: 'deepseek-official' }, { id: 'deepseek-account' }],
      stream: async function* stream(options: Record<string, unknown>) {
        tried.push(String(options.provider));
        yield { type: 'text-delta', index: 0, text: 'ok' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    },
  });
  const res = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '做一个贪吃蛇小游戏' }), res);
  assert.equal(tried[0], 'deepseek-account', '账号登录优先，避免 official 无 key 时报 NO_ADAPTER');
  assert.equal(JSON.parse(res.out.body).provider, 'host-llm');
});

test('深度改写：首个 route 报错时自动换下一个', async () => {
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = mkdtempSync(join(tmpdir(), 'pe-provider-retry-'));
  const server = makeWebServer();
  const tried: string[] = [];
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
    llm: {
      listProviders: () => [{ id: 'deepseek-account' }, { id: 'deepseek-official' }],
      stream: async function* stream(options: Record<string, unknown>) {
        const provider = String(options.provider);
        tried.push(provider);
        if (provider === 'deepseek-account') {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'MISSING_CREDENTIAL' } } };
          return;
        }
        yield { type: 'text-delta', index: 0, text: '备用通道成功' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    },
  });
  const res = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '做一个贪吃蛇小游戏' }), res);
  const body = JSON.parse(res.out.body);
  assert.deepEqual(tried, ['deepseek-account', 'deepseek-official']);
  assert.equal(body.provider, 'host-llm');
  assert.equal(body.text, '备用通道成功');
});

test('深度改写：宿主不可用且配置了自带 key 时，直连 DeepSeek 接口', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-direct-'));
  writeFileSync(join(dir, 'secret.json'), JSON.stringify({ deepseekApiKey: 'sk-test' }), 'utf8');
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;

  const originalFetch = globalThis.fetch;
  let calledUrl = '';
  globalThis.fetch = (async (url: string) => {
    calledUrl = String(url);
    return { ok: true, json: async () => ({ choices: [{ message: { content: '直连成功' } }] }) };
  }) as unknown as typeof fetch;

  try {
    const server = makeWebServer();
    mountPreviewRoute({
      ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
      config: config(),
      version: '0.7.0',
      snapshot: () => stats,
    });
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '做一个贪吃蛇小游戏' }), res);
    const body = JSON.parse(res.out.body);
    assert.equal(body.provider, 'deepseek-api');
    assert.equal(body.text, '直连成功');
    assert.ok(calledUrl.includes('api.deepseek.com'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('深度改写：own-key-first 直连优先；切断 secret 后自动回宿主', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-own-key-first-'));
  const secretPath = join(dir, 'secret.json');
  writeFileSync(secretPath, JSON.stringify({ deepseekApiKey: 'sk-test' }), 'utf8');
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;

  const originalFetch = globalThis.fetch;
  let calledUrl = '';
  let hostCalls = 0;
  globalThis.fetch = (async (url: string) => {
    calledUrl = String(url);
    return { ok: true, json: async () => ({ choices: [{ message: { content: '直连优先成功' } }] }) };
  }) as unknown as typeof fetch;

  try {
    const server = makeWebServer();
    mountPreviewRoute({
      ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
      config: configWithChannel('own-key-first'),
      version: '0.7.0',
      snapshot: () => stats,
      llm: {
        listProviders: () => ['mock'],
        listModels: () => ['mock-model'],
        stream: async function* stream() {
          hostCalls += 1;
          yield { type: 'text-delta', index: 0, text: '宿主兜底成功' };
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      },
    });

    const first = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '做一个贪吃蛇小游戏' }), first);
    const firstBody = JSON.parse(first.out.body);
    assert.equal(firstBody.provider, 'deepseek-api', 'own-key-first 应先走自带 key 直连');
    assert.equal(firstBody.text, '直连优先成功');
    assert.ok(calledUrl.includes('api.deepseek.com'));
    assert.equal(hostCalls, 0, '直连成功时不应调用宿主模型');

    // 切断 secret：同一挂载下一次请求应自动回宿主，而不是本地模板。
    writeFileSync(secretPath, JSON.stringify({}), 'utf8');
    const second = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '做一个贪吃蛇小游戏' }), second);
    const secondBody = JSON.parse(second.out.body);
    assert.equal(secondBody.provider, 'host-llm', '没有 key 时应自动回 host-llm');
    assert.equal(secondBody.text, '宿主兜底成功');
    assert.equal(hostCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('深度改写：host-first 保持旧顺序，宿主失败仍逐级降级到直连', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-host-first-'));
  writeFileSync(join(dir, 'secret.json'), JSON.stringify({ deepseekApiKey: 'sk-test' }), 'utf8');
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;

  const originalFetch = globalThis.fetch;
  let hostCalls = 0;
  globalThis.fetch = (async () => ({
    ok: true,
    json: async () => ({ choices: [{ message: { content: '宿主失败后直连成功' } }] }),
  })) as unknown as typeof fetch;

  try {
    const server = makeWebServer();
    mountPreviewRoute({
      ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
      config: configWithChannel('host-first'),
      version: '0.7.0',
      snapshot: () => stats,
      llm: {
        listProviders: () => ['mock'],
        listModels: () => ['mock-model'],
        stream: async function* stream() {
          hostCalls += 1;
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER_ERROR' } } };
        },
      },
    });

    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '做一个贪吃蛇小游戏' }), res);
    const body = JSON.parse(res.out.body);
    assert.equal(hostCalls, 1, 'host-first 应先尝试宿主');
    assert.equal(body.provider, 'deepseek-api', '宿主失败后应降级到直连');
    assert.equal(body.text, '宿主失败后直连成功');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('通道全挂：failure 归因 balance，fallbackReason 逐字保留', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-failure-balance-'));
  writeFileSync(join(dir, 'secret.json'), JSON.stringify({ deepseekApiKey: 'sk-test' }), 'utf8');
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;

  const directDetail = '{"error":{"message":"Insufficient Balance","type":"insufficient_balance"}}';
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({
    ok: false,
    status: 402,
    headers: { get: () => 'application/json' },
    text: async () => directDetail,
  })) as unknown as typeof fetch;

  try {
    const server = makeWebServer();
    mountPreviewRoute({
      ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
      config: config(),
      version: '0.7.0',
      snapshot: () => stats,
      llm: {
        listProviders: () => ['deepseek-official'],
        stream: async function* stream() {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'MISSING_CREDENTIAL' } } };
        },
      },
    });
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '做一个贪吃蛇小游戏' }), res);
    const body = JSON.parse(res.out.body);
    assert.equal(body.provider, 'local-template');
    assert.equal(body.failure.primary, 'balance');
    assert.equal(body.failure.hint, '模型余额不足');
    assert.deepEqual(
      body.failure.channels.map((channel: { code: string }) => channel.code),
      ['NO_ACTIVE', 'HTTP_402', 'MISSING_CREDENTIAL'],
    );
    assert.equal(body.failure.channels[1].detail, `HTTP_402:${directDetail}`);
    // 兼容性红线：给人看的 failure 是新增字段，旧 fallbackReason 必须一字不差。
    assert.equal(
      body.fallbackReason,
      `直连失败：HTTP_402:${directDetail}；MISSING_CREDENTIAL | ["deepseek-official"]`,
    );

    const stateRes = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/state`)!(makeGet(), stateRes);
    const state = JSON.parse(stateRes.out.body);
    assert.equal(state.lastFailure.primary, 'balance');
    assert.equal(state.lastFailure.channel, '直连');
    assert.equal(state.lastRewrite.provider, 'local-template');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('providers/test：402 只给短标签与动作，不把原始 JSON 当主文案', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-probe-balance-'));
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({
    ok: false,
    status: 402,
    headers: { get: () => 'application/json' },
    text: async () => '{"error":{"message":"Insufficient Balance","request_id":"req-123"}}',
  })) as unknown as typeof fetch;

  try {
    const server = makeWebServer();
    mountPreviewRoute({
      ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
      config: config(),
      version: '0.7.0',
      snapshot: () => stats,
    });
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers/test`)!(
      makePost({ name: 'Kimi', baseURL: 'https://api.moonshot.cn/v1', apiKey: 'sk-test-1234567890', model: 'kimi-k3' }),
      res,
    );
    const body = JSON.parse(res.out.body);
    assert.equal(body.ok, false);
    assert.equal(body.error, '模型余额不足');
    assert.equal(body.errorLabel, '模型余额不足');
    assert.equal(body.errorAction, '充值或切换到其他配置');
    assert.equal(body.errorCode, 'HTTP_402');
    assert.ok(!body.error.includes('{"error"'));
    assert.ok(!body.error.includes('request_id'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('深度改写：既无宿主通道也无 key 时，回退本地模板并说明原因', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-nokey-'));
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });
  const res = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '做一个贪吃蛇小游戏' }), res);
  const body = JSON.parse(res.out.body);
  assert.equal(body.provider, 'local-template');
  assert.ok(String(body.fallbackReason).includes('未配置'));
});

test('配置端点：新增后列表只返回脱敏 key', async () => {
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = mkdtempSync(join(tmpdir(), 'pe-providers-'));
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });

  const created = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers`)!(
    makePost({ name: 'DeepSeek 官方', baseURL: 'https://api.deepseek.com', apiKey: 'sk-abcdefgh1234', model: 'deepseek-chat' }),
    created,
  );
  const body = JSON.parse(created.out.body);
  assert.equal(body.ok, true);
  assert.equal(body.item.hasApiKey, true);
  assert.equal(JSON.stringify(body).includes('sk-abcdefgh1234'), false, '接口不得回传完整 key');

  const listRes = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers`)!(
    makeGetPath(`${PREVIEW_ROUTE_PREFIX}/providers`),
    listRes,
  );
  const list = JSON.parse(listRes.out.body);
  assert.equal(list.items.length, 1);
  assert.equal(JSON.stringify(list).includes('sk-abcdefgh1234'), false);
  assert.equal(list.activeId, body.item.id, '第一条自动成为当前配置');
});

test('配置端点：旧 fallbackModel 读写迁移为 modelPool，编辑清空后字段移除', async () => {
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = mkdtempSync(join(tmpdir(), 'pe-providers-pool-'));
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });
  const created = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers`)!(
    makePost({
      name: 'Ark',
      baseURL: 'https://ark.cn-beijing.volces.com/api/v3',
      apiKey: 'sk-abcdefgh1234',
      model: 'doubao-seed-2-1-pro-260915',
      fallbackModel: 'doubao-seed-2-1-lite-260915',
    }),
    created,
  );
  const createdBody = JSON.parse(created.out.body);
  assert.equal(createdBody.ok, true);
  assert.deepEqual(createdBody.item.modelPool, ['doubao-seed-2-1-lite-260915']);
  assert.equal(createdBody.item.fallbackModel, 'doubao-seed-2-1-lite-260915');

  const edited = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers`)!(
    makePost({
      id: createdBody.item.id,
      name: 'Ark',
      baseURL: 'https://ark.cn-beijing.volces.com/api/v3',
      apiKey: '',
      model: 'doubao-seed-2-1-pro-260915',
      modelPool: ['kimi-k3-1-pro-261024', 'kimi-k3-1-pro-261024', ''],
    }),
    edited,
  );
  const editedBody = JSON.parse(edited.out.body);
  assert.deepEqual(editedBody.item.modelPool, ['kimi-k3-1-pro-261024']);
  assert.equal(editedBody.item.fallbackModel, 'kimi-k3-1-pro-261024');
});

test('模型健康端点：只读枚举状态，按配置重置且不回传 key', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-health-route-'));
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const now = Date.now();
  writeFileSync(
    join(dir, 'model-health.json'),
    JSON.stringify({
      version: 1,
      entries: {
        'p1::model-a': {
          profileId: 'p1',
          model: 'model-a',
          status: 'quota',
          checkedAt: new Date(now - 1000).toISOString(),
          until: new Date(now + 60_000).toISOString(),
          latencyMs: 447,
          errorCode: 'QUOTA_EXCEEDED',
          apiKey: 'sk-must-not-leak',
          prompt: 'must-not-leak',
        },
        'p2::model-b': {
          profileId: 'p2',
          model: 'model-b',
          status: 'ok',
          checkedAt: new Date(now - 2000).toISOString(),
          until: null,
        },
      },
    }),
    'utf8',
  );
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });
  const listed = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers/health`)!(makeGetPath(`${PREVIEW_ROUTE_PREFIX}/providers/health`), listed);
  const body = JSON.parse(listed.out.body);
  assert.equal(body.ok, true);
  assert.equal(body.items.length, 2);
  assert.equal(body.items.find((item: { model: string }) => item.model === 'model-a')?.cooling, true);
  assert.equal(JSON.stringify(body).includes('sk-must-not-leak'), false);
  assert.equal(JSON.stringify(body).includes('must-not-leak'), false);

  const reset = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers/health/reset`)!(
    makePost({ profileId: 'p1' }),
    reset,
  );
  const resetBody = JSON.parse(reset.out.body);
  assert.equal(resetBody.ok, true);
  assert.equal(resetBody.remaining, 1);
  const after = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers/health`)!(makeGetPath(`${PREVIEW_ROUTE_PREFIX}/providers/health`), after);
  const afterBody = JSON.parse(after.out.body);
  assert.deepEqual(afterBody.items.map((item: { model: string }) => item.model), ['model-b']);
});

test('模型健康端点：GET 拒绝写方法，按模型重置必须带 profileId', async () => {
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = mkdtempSync(join(tmpdir(), 'pe-health-method-'));
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });
  const rejected = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers/health`)!(makePost({}), rejected);
  assert.equal(rejected.out.status, 405);

  const invalid = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers/health/reset`)!(makePost({ model: 'model-a' }), invalid);
  const invalidBody = JSON.parse(invalid.out.body);
  assert.equal(invalidBody.ok, false);
  assert.match(invalidBody.error, /profileId/);
});

test('配置端点：非法输入返回可读错误', async () => {
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = mkdtempSync(join(tmpdir(), 'pe-providers-bad-'));
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });
  const res = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers`)!(
    makePost({ name: '', baseURL: 'not-a-url', apiKey: 'x', model: '' }),
    res,
  );
  const body = JSON.parse(res.out.body);
  assert.equal(body.ok, false);
  assert.match(body.error, /配置名称/);
});

test('配置端点：启用配置后改写走该配置的地址与模型', async () => {
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = mkdtempSync(join(tmpdir(), 'pe-providers-use-'));
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });
  const created = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers`)!(
    makePost({ name: '自建中转', baseURL: 'https://example.com/v1', apiKey: 'sk-abcdefgh1234', model: 'my-model' }),
    created,
  );
  assert.equal(JSON.parse(created.out.body).ok, true);

  const originalFetch = globalThis.fetch;
  let calledUrl = '';
  let calledModel = '';
  let calledBody: Record<string, unknown> = {};
  globalThis.fetch = (async (url: string, init: { body?: string }) => {
    calledUrl = String(url);
    calledBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    calledModel = String(calledBody.model ?? '');
    return { ok: true, json: async () => ({ choices: [{ message: { content: '来自配置的规格' } }] }) };
  }) as unknown as typeof fetch;

  try {
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '写个爬虫' }), res);
    const body = JSON.parse(res.out.body);
    assert.equal(body.provider, 'profile', JSON.stringify(body));
    assert.equal(body.profileName, '自建中转');
    assert.equal(body.text, '来自配置的规格');
    assert.equal(calledUrl, 'https://example.com/v1/chat/completions');
    assert.equal(calledModel, 'my-model');
    assert.equal(calledBody.thinking, undefined, 'DeepSeek 官方不能带 thinking');
    assert.equal(calledBody.reasoning_effort, undefined, '非 Kimi K3 不能带 reasoning_effort');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('配置端点：Kimi K3 改写显式使用 low 思考强度，避免默认 max 拖到超时', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-kimi-low-'));
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });

  const created = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers`)!(
    makePost({
      name: 'Kimi',
      baseURL: 'https://api.moonshot.cn/v1',
      apiKey: 'sk-abcdefgh1234',
      model: 'kimi-k3',
    }),
    created,
  );
  assert.equal(JSON.parse(created.out.body).ok, true);

  const originalFetch = globalThis.fetch;
  let sentBody: Record<string, unknown> = {};
  globalThis.fetch = (async (_url: string, init: { body?: string }) => {
    sentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    return { ok: true, json: async () => ({ choices: [{ message: { content: '目标\n- 来自 Kimi' } }] }) };
  }) as unknown as typeof fetch;

  try {
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(
      makePost({ text: '原任务', sourceText: '原任务', constraintText: '【约束】必须保留', stage: 'expand' }),
      res,
    );
    const body = JSON.parse(res.out.body);
    assert.equal(body.provider, 'profile');
    assert.equal(body.profileName, 'Kimi');
    assert.equal(sentBody.reasoning_effort, 'low');
    assert.equal(sentBody.stream, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Ark thinking：doubao-seed-2 非流式请求体关闭思考', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-ark-think-plain-'));
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });
  const created = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers`)!(
    makePost({
      name: 'Ark',
      baseURL: 'https://ark.cn-beijing.volces.com/api/v3',
      apiKey: 'sk-abcdefgh1234',
      model: 'doubao-seed-2-1-pro-260915',
    }),
    created,
  );
  assert.equal(JSON.parse(created.out.body).ok, true);

  const originalFetch = globalThis.fetch;
  let sentBody: Record<string, unknown> = {};
  globalThis.fetch = (async (_url: string, init: { body?: string }) => {
    sentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '目标\n' + '字'.repeat(220) } }] }) };
  }) as unknown as typeof fetch;
  try {
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(
      makePost({ text: '写个爬虫', sourceText: '写个爬虫', stage: 'expand' }),
      res,
    );
    assert.equal(JSON.parse(res.out.body).provider, 'profile');
    assert.deepEqual(sentBody.thinking, { type: 'disabled' });
    assert.equal(sentBody.stream, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Ark thinking：流式请求体也关闭思考', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-ark-think-stream-'));
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });
  const created = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers`)!(
    makePost({
      name: 'Ark',
      baseURL: 'https://ark.cn-beijing.volces.com/api/v3',
      apiKey: 'sk-abcdefgh1234',
      model: 'doubao-seed-2-1-pro-260915',
    }),
    created,
  );
  assert.equal(JSON.parse(created.out.body).ok, true);

  const originalFetch = globalThis.fetch;
  let sentBody: Record<string, unknown> = {};
  globalThis.fetch = (async (_url: string, init: { body?: string }) => {
    sentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    return sseResponse([
      'data: {"choices":[{"delta":{"content":"目标"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"\\n- ok"}}]}\n\n',
      'data: [DONE]\n\n',
    ]);
  }) as unknown as typeof fetch;
  try {
    const streamed = await callStream(server, { text: '写个爬虫', sourceText: '写个爬虫', stage: 'expand' });
    const events = streamEvents(streamed);
    const done = events[events.length - 1];
    assert.deepEqual(sentBody.thinking, { type: 'disabled' });
    assert.equal(sentBody.stream, true);
    assert.equal(done?.payload?.provider, 'profile');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Ark thinking：providers/test 探测请求也关闭思考', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-ark-think-probe-'));
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });

  const originalFetch = globalThis.fetch;
  let sentBody: Record<string, unknown> = {};
  globalThis.fetch = (async (url: string, init: { body?: string }) => {
    if (String(url).includes('/models')) {
      return { ok: true, status: 200, json: async () => ({ data: [{ id: 'doubao-seed-2-1-pro-260915' }] }) };
    }
    sentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'ok' } }] }) };
  }) as unknown as typeof fetch;
  try {
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers/test`)!(
      makePost({
        baseURL: 'https://ark.cn-beijing.volces.com/api/v3',
        apiKey: 'sk-abcdefgh1234',
        model: 'doubao-seed-2-1-pro-260915',
      }),
      res,
    );
    assert.equal(JSON.parse(res.out.body).ok, true);
    assert.deepEqual(sentBody.thinking, { type: 'disabled' });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Ark thinking：非 doubao-seed-2 模型不发送 thinking', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-ark-think-other-'));
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });
  const created = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers`)!(
    makePost({
      name: 'Ark 其他模型',
      baseURL: 'https://ark.cn-beijing.volces.com/api/v3',
      apiKey: 'sk-abcdefgh1234',
      model: 'qwen3-32b',
    }),
    created,
  );
  assert.equal(JSON.parse(created.out.body).ok, true);

  const originalFetch = globalThis.fetch;
  let sentBody: Record<string, unknown> = {};
  globalThis.fetch = (async (_url: string, init: { body?: string }) => {
    sentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '目标\n' + '字'.repeat(220) } }] }) };
  }) as unknown as typeof fetch;
  try {
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(
      makePost({ text: '写个爬虫', sourceText: '写个爬虫', stage: 'expand' }),
      res,
    );
    assert.equal(JSON.parse(res.out.body).provider, 'profile');
    assert.equal(sentBody.thinking, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('thinkingPlanFor：按 host + 模型家族给出三态，disabled 与 low 互斥', () => {
  const ark = 'https://ark.cn-beijing.volces.com/api/v3';
  assert.equal(thinkingPlanFor(ark, 'doubao-seed-2-1-pro-260915').mode, 'disabled');
  assert.equal(thinkingPlanFor(ark, 'deepseek-v4-1-flash-261017').mode, 'disabled');
  assert.equal(thinkingPlanFor(ark, 'glm-5-3-flash-260828').mode, 'disabled');
  assert.equal(thinkingPlanFor(ark, 'kimi-k3-1-pro-261024').mode, 'low');
  assert.equal(thinkingPlanFor(ark, 'qwen3-32b').mode, 'off');
  assert.equal(thinkingPlanFor('https://api.moonshot.cn/v1', 'kimi-k3').mode, 'low');
  assert.equal(thinkingPlanFor('https://api.deepseek.com', 'deepseek-chat').mode, 'off');
});

test('Ark thinking：上游 400 拒绝字段时同模型去掉字段重试一次', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-ark-think-fallback-'));
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });
  const created = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers`)!(
    makePost({
      name: 'Ark DS',
      baseURL: 'https://ark.cn-beijing.volces.com/api/v3',
      apiKey: 'sk-abcdefgh1234',
      model: 'deepseek-v4-1-flash-261017',
    }),
    created,
  );
  assert.equal(JSON.parse(created.out.body).ok, true);

  const originalFetch = globalThis.fetch;
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_url: string, init: { body?: string }) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    bodies.push(body);
    if (bodies.length === 1) {
      return {
        ok: false,
        status: 400,
        headers: { get: () => 'application/json' },
        text: async () => '{"error":{"code":"InvalidParameter","message":"thinking is not supported"}}',
      };
    }
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '目标\n' + '字'.repeat(220) } }] }) };
  }) as unknown as typeof fetch;
  try {
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(
      makePost({ text: '写个爬虫', sourceText: '写个爬虫', stage: 'expand' }),
      res,
    );
    const body = JSON.parse(res.out.body);
    assert.equal(body.provider, 'profile');
    assert.equal(bodies.length, 2);
    assert.deepEqual(bodies[0].thinking, { type: 'disabled' });
    assert.equal(bodies[1].thinking, undefined);
    assert.equal(body.poolAttempts?.[0]?.thinkingFallback, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('备用超时：/state.pool 暴露 thinking 与按模型解析的 timeoutMs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-backup-timeout-'));
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });
  const created = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers`)!(
    makePost({
      name: 'Ark',
      baseURL: 'https://ark.cn-beijing.volces.com/api/v3',
      apiKey: 'sk-abcdefgh1234',
      model: 'doubao-seed-2-1-pro-260915',
      modelPool: ['deepseek-v4-1-flash-261017'],
      backupTimeoutMs: 45_000,
    }),
    created,
  );
  const createdBody = JSON.parse(created.out.body);
  assert.equal(createdBody.ok, true);
  assert.equal(createdBody.formatOnly, true, '保存只做格式校验');
  assert.equal(createdBody.probed, false, '保存不得触发模型探测');
  const state = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/state`)!({ method: 'GET', url: PREVIEW_ROUTE_PREFIX + '/state' }, state);
  const pool = JSON.parse(state.out.body).pool;
  assert.equal(pool.backupTimeoutMs, 45_000);
  assert.deepEqual(pool.candidates.find((item: { model: string }) => item.model === 'deepseek-v4-1-flash-261017'), {
    model: 'deepseek-v4-1-flash-261017',
    thinking: 'disabled',
    timeoutMs: 45_000,
  });
  assert.equal(pool.candidates.find((item: { model: string }) => item.model === 'doubao-seed-2-1-pro-260915').timeoutMs, 90_000);
});

test('配置端点：删除当前配置后 activeId 回退，改写不再走 profile', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-providers-del-'));
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });
  const created = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers`)!(
    makePost({ name: '临时', baseURL: 'https://example.com/v1', apiKey: 'sk-abcdefgh1234', model: 'm' }),
    created,
  );
  const id = JSON.parse(created.out.body).item.id;

  const delRes = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers`)!(
    { method: 'DELETE', url: `${PREVIEW_ROUTE_PREFIX}/providers?id=${id}` },
    delRes,
  );
  assert.equal(JSON.parse(delRes.out.body).ok, true);
  assert.equal(JSON.parse(delRes.out.body).activeId, null);

  const res = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '写个爬虫' }), res);
  assert.notEqual(JSON.parse(res.out.body).provider, 'profile');
});

test('聊天模型识别：seedance/seedream 判非聊天，doubao pro 判聊天', () => {
  assert.equal(isChatModelId('doubao-seed-2-1-pro-260915'), true);
  assert.equal(isChatModelId('doubao-seedance-2-5-flash-261115'), false);
  assert.equal(isChatModelId('doubao-seedream-4-5-251128'), false);
  assert.equal(isChatModelId('seed3d-1-0-250901'), false);
});

test('推荐模型：pro 优先于 lite，且绝不推荐视频/图片模型', () => {
  const ids = ['doubao-seedream-4-5-251128', 'doubao-seed-2-1-lite-260915', 'doubao-seedance-2-5-flash-261115', 'doubao-seed-2-1-pro-260915'];
  assert.equal(recommendedModel('https://ark.cn-beijing.volces.com/api/v3', ids), 'doubao-seed-2-1-pro-260915');
  assert.equal(recommendedModel('https://ark.cn-beijing.volces.com/api/v3', ['doubao-seedance-2-5-flash-261115', 'doubao-seedream-4-5-251128']), null);
});

test('模型列表：Ark 40 个 id 排掉非聊天，推荐 pro 并标记未知项', async () => {
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = mkdtempSync(join(tmpdir(), 'pe-model-pool-'));
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });
  const originalFetch = globalThis.fetch;
  const ids = [
    'doubao-seedance-2-5-flash-261115',
    'doubao-seedream-4-5-251128',
    'doubao-seed3d-2-0-260901',
    'doubao-seed-2-1-pro-260915',
    'doubao-seed-2-1-lite-260915',
    'kimi-k3-1-pro-261024',
    'deepseek-v4-1-flash-261017',
    'glm-5-3-flash-260828',
    ...Array.from({ length: 32 }, (_, index) => `vision-helper-${index}`),
  ];
  assert.equal(ids.length, 40);
  globalThis.fetch = (async () => ({ ok: true, json: async () => ({ data: ids.map((id) => ({ id })) }) })) as unknown as typeof fetch;
  try {
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers/models`)!(
      makePost({ baseURL: 'https://ark.cn-beijing.volces.com/api/v3', apiKey: 'sk-abcdefgh' }),
      res,
    );
    const body = JSON.parse(res.out.body);
    const items = (body.items ?? []) as Array<{ id: string; chat: boolean }>;
    assert.equal(body.ok, true);
    assert.equal(body.recommended, 'doubao-seed-2-1-pro-260915');
    assert.equal(items.some((item) => /seedance|seedream|seed3d/i.test(item.id)), false);
    assert.equal(items.find((item) => item.id === 'doubao-seed-2-1-pro-260915')?.chat, true);
    assert.equal(items.find((item) => item.id === 'vision-helper-0')?.chat, false);
    assert.equal(body.count, 37);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('配置测试：模型列表端点覆盖 200/401/404/超时与过滤', async () => {
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = mkdtempSync(join(tmpdir(), 'pe-probe-html-'));
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });
  const originalFetch = globalThis.fetch;
  const callModels = async (payload: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers/models`)!(makePost(payload), res);
    return JSON.parse(res.out.body) as Record<string, unknown>;
  };
  try {
    // 404 + HTML：先验证测试连接的既有文案，再验证模型列表端点
    globalThis.fetch = (async () => ({
      ok: false,
      status: 404,
      headers: { get: () => 'text/html; charset=utf-8' },
      text: async () => '<!doctype html><html>console</html>',
    })) as unknown as typeof fetch;
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers/test`)!(
      makePost({ name: 'Kimi', baseURL: 'https://platform.kimi.com', apiKey: 'sk-abcdefgh', model: 'kimi' }),
      res,
    );
    const body = JSON.parse(res.out.body);
    assert.equal(body.ok, false);
    assert.match(body.error, /网页/, '提示要说清是网页而不是接口');
    assert.match(body.error, /\/v1/, '要给出地址应该长什么样');
    assert.equal(body.modelExists, null, '列表 404 时不能误报模型不存在');

    const modelsHtml = await callModels({ baseURL: 'https://platform.kimi.com', apiKey: 'sk-abcdefgh' });
    assert.equal(modelsHtml.ok, false);
    assert.match(String(modelsHtml.error), /网页/);
    assert.equal(JSON.stringify(modelsHtml).includes('sk-abcdefgh'), false, '响应不能带 key');

    // 200：去重、过滤 embedding/audio/whisper/tts/rerank，并限制 100 条
    const many = Array.from({ length: 105 }, (_, index) => ({ id: `model-${index}` }));
    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        data: [
          { id: 'deepseek-chat' },
          { id: 'text-embedding-3' },
          { id: 'gpt-4o-audio-preview' },
          { id: 'whisper-1' },
          { id: 'tts-1' },
          { id: 'rerank-v1' },
          { id: 'deepseek-chat' },
          { id: 'deepseek-reasoner' },
          ...many,
        ],
      }),
    })) as unknown as typeof fetch;
    const modelsOk = await callModels({ baseURL: 'https://api.deepseek.com', apiKey: 'sk-secret-0220' });
    const items = (modelsOk.items ?? []) as Array<{ id: string }>;
    assert.equal(modelsOk.ok, true);
    assert.equal(modelsOk.count, 100, '最多返回 100 条');
    assert.equal(modelsOk.recommended, 'deepseek-chat', '已知默认模型优先');
    assert.equal(items[0].id, 'deepseek-chat');
    assert.equal(items.some((item) => /embedding|audio|whisper|tts|rerank/i.test(item.id)), false, '过滤非对话模型');
    assert.equal(JSON.stringify(modelsOk).includes('sk-secret-0220'), false, '200 响应也不能带 key');

    // 401：key 无效
    globalThis.fetch = (async () => ({ ok: false, status: 401, headers: { get: () => 'application/json' } })) as unknown as typeof fetch;
    const modelsAuth = await callModels({ baseURL: 'https://api.deepseek.com', apiKey: 'sk-bad' });
    assert.equal(modelsAuth.ok, false);
    assert.match(String(modelsAuth.error), /API key 无效|没有权限/);
    assert.equal(JSON.stringify(modelsAuth).includes('sk-bad'), false);

    // 404 非 HTML：服务没有 /models
    globalThis.fetch = (async () => ({ ok: false, status: 404, headers: { get: () => 'application/json' } })) as unknown as typeof fetch;
    const modelsMissing = await callModels({ baseURL: 'https://example.com/v1', apiKey: 'sk-abcdefgh' });
    assert.equal(modelsMissing.ok, false);
    assert.match(String(modelsMissing.error), /不提供模型列表/);

    // 超时：AbortError 映射为可读文案
    globalThis.fetch = (async () => {
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    }) as unknown as typeof fetch;
    const modelsTimeout = await callModels({ baseURL: 'https://slow.example.com/v1', apiKey: 'sk-abcdefgh' });
    assert.equal(modelsTimeout.ok, false);
    assert.match(String(modelsTimeout.error), /超时/);

    // 无 key：防御性校验
    const noKey = await callModels({ baseURL: 'https://api.deepseek.com' });
    assert.equal(noKey.ok, false);
    assert.match(String(noKey.error), /API key/);
    assert.equal(JSON.stringify(noKey).includes('sk-'), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('自动识别：用 key 探测到服务商并自动建配置', async () => {
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = mkdtempSync(join(tmpdir(), 'pe-auto-'));
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    if (String(url).includes('moonshot')) {
      return { ok: true, json: async () => ({ data: [{ id: 'moonshot-v1-8k' }, { id: 'kimi-k2.6' }] }) };
    }
    return { ok: false, status: 401, text: async () => '' };
  }) as unknown as typeof fetch;

  try {
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers/auto`)!(
      makePost({ apiKey: 'sk-abcdefgh1234', confirm: true }),
      res,
    );
    const body = JSON.parse(res.out.body);
    assert.equal(body.ok, true);
    assert.equal(body.vendor, 'Kimi');
    assert.equal(body.item.baseURL, 'https://api.moonshot.cn/v1');
    assert.equal(body.item.model, 'kimi-k2.6', '账号里有默认模型时优先用它');
    assert.equal(body.activeId, body.item.id);
    assert.equal(JSON.stringify(body).includes('sk-abcdefgh1234'), false, '不回传完整 key');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('自动识别：三家都不通过时给出可操作的提示', async () => {
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = mkdtempSync(join(tmpdir(), 'pe-auto-fail-'));
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({ ok: false, status: 401, text: async () => '' })) as unknown as typeof fetch;
  try {
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers/auto`)!(
      makePost({ apiKey: 'sk-abcdefgh1234', confirm: true }),
      res,
    );
    const body = JSON.parse(res.out.body);
    assert.equal(body.ok, false);
    assert.match(body.error, /DeepSeek.*Kimi.*OpenAI/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('配置测试：请求不带 temperature，避免思考类模型 400', async () => {
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = mkdtempSync(join(tmpdir(), 'pe-notemp-'));
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });
  const originalFetch = globalThis.fetch;
  let sent = '';
  globalThis.fetch = (async (url: string, init: { body?: string }) => {
    if (String(url).includes('/models')) {
      return { ok: true, status: 200, json: async () => ({ data: [{ id: 'kimi-k3' }, { id: 'kimi-k2.6' }] }) };
    }
    sent = String(init?.body ?? '');
    return { ok: true, json: async () => ({ choices: [{ message: { content: 'ok' } }] }) };
  }) as unknown as typeof fetch;
  try {
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers/test`)!(
      makePost({ name: 'Kimi', baseURL: 'https://api.moonshot.cn/v1', apiKey: 'sk-abcdefgh', model: 'kimi-k3' }),
      res,
    );
    const body = JSON.parse(res.out.body);
    assert.equal(body.ok, true);
    assert.equal(body.modelExists, true, '模型在可见列表时返回 true');
    assert.equal(body.modelCount, 2, '成功时返回可用模型数');
    assert.equal(sent.includes('temperature'), false, '不能带 temperature，Kimi 思考模型只接受 1');

    const ghost = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers/test`)!(
      makePost({ name: 'Kimi', baseURL: 'https://api.moonshot.cn/v1', apiKey: 'sk-abcdefgh', model: 'kimi-ghost' }),
      ghost,
    );
    const ghostBody = JSON.parse(ghost.out.body);
    assert.equal(ghostBody.ok, true);
    assert.equal(ghostBody.modelExists, false, '模型不在列表时返回 false，不阻断保存');
    assert.equal(ghostBody.modelCount, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/** 流式端点测试用的 response：收集 NDJSON 行，close 可手动触发取消 */
function makeStreamRes() {
  const emitter = new EventEmitter();
  const out = { status: 0, headers: {} as Record<string, string | number>, chunks: '' };
  return {
    out,
    writableEnded: false,
    writeHead(status: number, headers: Record<string, string | number>) {
      out.status = status;
      out.headers = headers;
    },
    flushHeaders() {
      // 真实 ServerResponse 会立刻推头；测试不需要额外动作
    },
    write(chunk: string) {
      out.chunks += chunk;
      return true;
    },
    end(body?: string) {
      if (typeof body === 'string') out.chunks += body;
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

function streamEvents(res: ReturnType<typeof makeStreamRes>) {
  return res.out.chunks
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as { type: string; phase?: string; text?: string; retryIn?: number; attempt?: number; max?: number; payload?: Record<string, unknown>; message?: string });
}

async function callStream(
  server: ReturnType<typeof makeWebServer>,
  payload: unknown,
): Promise<ReturnType<typeof makeStreamRes>> {
  const res = makeStreamRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite/stream`)!(makePost(payload), res);
  return res;
}

/** id / durationMs 天然每次不同：比较语义字段时剔除，其余必须逐字段相等 */
function withoutVolatile(payload: Record<string, unknown>): Record<string, unknown> {
  const copy = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>;
  delete copy.id;
  delete copy.durationMs;
  if (copy.modelSource && typeof copy.modelSource === 'object') {
    const ms = copy.modelSource as Record<string, unknown>;
    delete ms.durationMs;
    delete ms.generationMs;
    delete ms.fallbackMs;
  }
  return copy;
}

test('流式端点：事件序列稳定，done.payload 与 /rewrite 逐字段相等，取消不落盘', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-stream-ep-'));
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
    llm: {
      listProviders: () => ['deepseek-official'],
      listModels: () => ['deepseek-flash'],
      stream: async function* stream() {
        yield { type: 'text-delta', index: 0, text: '目标\n' };
        yield { type: 'text-delta', index: 0, text: '- 可运行' };
        yield { type: 'finish', reason: 'stop' };
      },
    },
  });
  const body = { text: '做一个贪吃蛇小游戏' };

  const streamed = await callStream(server, body);
  const events = streamEvents(streamed);
  assert.equal(streamed.out.status, 200, '流式端点必须 200 并先出头');
  assert.equal(events[0]?.type, 'open', '首行必须是 open');
  assert.equal(events[1]?.type, 'phase');
  assert.equal(events[1]?.phase, 'thinking', 'open 之后先进入思考态');
  const deltas = events.filter((event) => event.type === 'delta');
  assert.ok(deltas.length >= 2, `增量块数应 ≥2，实际 ${deltas.length}`);
  assert.equal(deltas.map((event) => event.text ?? '').join(''), '目标\n- 可运行');
  const done = events[events.length - 1];
  assert.equal(done?.type, 'done', '最后一行必须是 done');
  const streamPayload = done?.payload ?? {};
  assert.equal(streamPayload.provider, 'host-llm');
  assert.equal(streamPayload.text, '目标\n- 可运行');

  const plain = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost(body), plain);
  const rewritePayload = JSON.parse(plain.out.body) as Record<string, unknown>;
  assert.deepEqual(
    withoutVolatile(streamPayload),
    withoutVolatile(rewritePayload),
    'done.payload 必须与 /rewrite 的响应逐字段相等（id / durationMs 除外）',
  );
  assert.equal(existsSync(join(dir, RESULTS_FILE)), false, 'raw 路径不落盘');

  // 取消：把连接关掉后不得补出 done，也不得写历史
  const server2 = makeWebServer();
  const slow = makeSlowLlm();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server2 : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
    llm: slow,
  });
  const cancelled = makeStreamRes();
  const request = Promise.resolve(
    server2.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite/stream`)!(
      makePost({ text: '做一个贪吃蛇小游戏', stage: 'expand' }),
      cancelled,
    ),
  );
  await sleep(700);
  const beforeCancel = streamEvents(cancelled).length;
  cancelled.emit('close');
  await request;
  await sleep(600);
  const afterCancel = streamEvents(cancelled);
  assert.equal(afterCancel.some((event) => event.type === 'done'), false, '取消后不得补 done');
  assert.ok(afterCancel.length >= beforeCancel, '取消前已出的增量要保留在连接里');
  assert.equal(existsSync(join(dir, RESULTS_FILE)), false, '取消的记录不落 results.jsonl');
});

test('流式端点：配置通道按 SSE 增量输出，reasoning 只用于阶段判定、不进入正文', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-stream-sse-'));
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });
  const created = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers`)!(
    makePost({ name: '自建中转', baseURL: 'https://example.com/v1', apiKey: 'sk-abcdefgh1234', model: 'my-model' }),
    created,
  );
  assert.equal(JSON.parse(created.out.body).ok, true);

  const originalFetch = globalThis.fetch;
  let sentBody: Record<string, unknown> = {};
  const pieces = [
    'data: {"choices":[{"delta":{"reasoning_content":"先想"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"目标"}}]}\n\ndata: {"choices":[{"delta":{"content":"\\n- 可运行"}}]}\n\n',
    'data: [DONE]\n\n',
  ];
  const encoder = new TextEncoder();
  globalThis.fetch = (async (_url: string, init: { body?: string }) => {
    sentBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const piece of pieces) controller.enqueue(encoder.encode(piece));
        controller.close();
      },
    });
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'text/event-stream' },
      body,
    } as unknown as Response;
  }) as unknown as typeof fetch;

  try {
    const streamed = await callStream(server, { text: '做一个贪吃蛇小游戏', stage: 'expand' });
    const events = streamEvents(streamed);
    assert.equal(sentBody.stream, true, '配置通道必须打开 stream');
    assert.equal(events[0]?.type, 'open');
    assert.equal(events[1]?.phase, 'thinking');
    const writing = events.findIndex((event) => event.type === 'phase' && event.phase === 'writing');
    const firstDelta = events.findIndex((event) => event.type === 'delta');
    assert.ok(writing >= 0 && firstDelta > writing, '首个正文块之前必须先切到 writing');
    const deltas = events.filter((event) => event.type === 'delta');
    assert.equal(deltas.map((event) => event.text ?? '').join(''), '目标\n- 可运行');
    assert.equal(deltas.some((event) => (event.text ?? '').includes('先想')), false, '思维链不得进入增量正文');
    const done = events[events.length - 1];
    assert.equal(done?.type, 'done');
    assert.equal(done?.payload?.provider, 'profile');
    assert.equal(done?.payload?.text, '目标\n- 可运行');
    assert.equal(done?.payload?.persisted, true, 'expand 结果只在 done 时落盘');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/** 构造一段 SSE 响应，供退避与 partial 用例复用 */
function sseResponse(pieces: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const piece of pieces) controller.enqueue(encoder.encode(piece));
      controller.close();
    },
  });
  return {
    ok: true,
    status: 200,
    headers: { get: () => 'text/event-stream' },
    body,
  } as unknown as Response;
}

async function mountWithProfile(
  name: string,
  extra: Record<string, unknown> = {},
): Promise<{ server: ReturnType<typeof makeWebServer>; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), `pe-${name}-`));
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (ctxName: string) => (ctxName === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });
  const created = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers`)!(
    makePost({
      name: '限流中转',
      baseURL: 'https://example.com/v1',
      apiKey: 'sk-abcdefgh1234',
      model: 'my-model',
      ...extra,
    }),
    created,
  );
  assert.equal(JSON.parse(created.out.body).ok, true);
  return { server, dir };
}

test('流式端点：429 在同通道退避后重试成功，不降级到本地模板', async () => {
  const { server, dir } = await mountWithProfile('retry-429');
  const originalFetch = globalThis.fetch;
  process.env.DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS = '40';
  process.env.DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS = '5000';
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    if (calls === 1) {
      return {
        ok: false,
        status: 429,
        headers: { get: () => 'application/json' },
        text: async () => '{"error":"rate limit"}',
      } as unknown as Response;
    }
    return sseResponse([
      'data: {"choices":[{"delta":{"content":"目标"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"\\n- 可运行"}}]}\n\n',
      'data: [DONE]\n\n',
    ]);
  }) as unknown as typeof fetch;

  try {
    const events = streamEvents(await callStream(server, { text: '做一个贪吃蛇小游戏', stage: 'expand' }));
    const retry = events.find((event) => event.type === 'phase' && event.phase === 'retry_wait');
    assert.ok(retry, '429 必须先发 retry_wait，而不是直接换通道');
    assert.equal(retry?.retryIn, 1, '倒计时取整到秒');
    assert.equal(retry?.attempt, 1, '首次失败后的等待算第 1 次');
    assert.equal(retry?.max, 3);
    const thinkingAfter = events.filter((event) => event.type === 'phase' && event.phase === 'thinking');
    assert.ok(thinkingAfter.length >= 2, '退避结束要回到 thinking');
    const done = events[events.length - 1];
    assert.equal(done?.type, 'done');
    assert.equal(done?.payload?.provider, 'profile', '重试成功就留在配置通道');
    assert.equal(done?.payload?.text, '目标\n- 可运行');
    assert.equal(done?.payload?.partial, undefined);
    assert.equal(calls, 2, '429 只重试一次就成功');
    assert.equal(existsSync(join(dir, RESULTS_FILE)), true, '完整结果正常落盘');
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS;
    delete process.env.DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS;
  }
});

test('传输层 terminated：同通道重试一次后成功，响应记录 NETWORK 重试', async () => {
  const { server } = await mountWithProfile('retry-terminated-success');
  const originalFetch = globalThis.fetch;
  process.env.DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS = '40';
  process.env.DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS = '5000';
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    if (calls === 1) throw new TypeError('terminated');
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({ choices: [{ message: { content: '网络恢复后的正文' } }] }),
    } as unknown as Response;
  }) as unknown as typeof fetch;

  try {
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '传输层抖动测试', stage: 'raw' }), res);
    const body = JSON.parse(res.out.body) as Record<string, unknown>;
    assert.equal(res.out.status, 200);
    assert.equal(calls, 2, 'terminated 必须在同通道再试一次');
    assert.equal(body.provider, 'profile');
    assert.equal(body.retries, 1);
    assert.deepEqual(body.retryCodes, ['NETWORK']);
    const attempts = body.poolAttempts as Array<{ health?: string }>;
    assert.equal(attempts.at(-1)?.health, 'ok', '重试成功后模型健康应为 ok');
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS;
    delete process.env.DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS;
  }
});

test('传输层 terminated：已出字后不再重试，retries=1 且健康为 rate', async () => {
  const { server } = await mountWithProfile('retry-terminated-visible');
  const originalFetch = globalThis.fetch;
  process.env.DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS = '40';
  process.env.DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS = '5000';
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    if (calls === 1) throw new TypeError('terminated');
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"目标"}}]}\n\n'));
        setTimeout(() => controller.error(new TypeError('terminated')), 20);
      },
    });
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'text/event-stream' },
      body,
    } as unknown as Response;
  }) as unknown as typeof fetch;

  try {
    const events = streamEvents(await callStream(server, { text: '做一个贪吃蛇小游戏', stage: 'expand' }));
    const done = events[events.length - 1];
    assert.equal(done?.type, 'done');
    assert.equal(calls, 2, '首抛 terminated 后只允许一次重试；第二次已出字不能再重试');
    assert.equal(done?.payload?.provider, 'profile');
    assert.equal(done?.payload?.partial, true);
    assert.equal(done?.payload?.retries, 1);
    assert.deepEqual(done?.payload?.retryCodes, ['NETWORK']);
    const attempts = done?.payload?.poolAttempts as Array<{ health?: string }>;
    assert.equal(attempts.at(-1)?.health, 'rate');
    const failure = done?.payload?.failure as { primary?: string } | null;
    assert.equal(failure?.primary, 'network');
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS;
    delete process.env.DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS;
  }
});

test('流式端点：429 且账号余额停用，不重试并立即降级', async () => {
  const { server } = await mountWithProfile('retry-balance');
  const originalFetch = globalThis.fetch;
  process.env.DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS = '1000';
  process.env.DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS = '10000';
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return {
      ok: false,
      status: 429,
      headers: { get: () => 'application/json' },
      text: async () => '{"error":"account suspended due to insufficient balance; keys sk-abcdefgh1234 \\u003cak-accountkey9988\\u003e"}',
    } as unknown as Response;
  }) as unknown as typeof fetch;

  try {
    const started = Date.now();
    const events = streamEvents(await callStream(server, { text: '做一个贪吃蛇小游戏', stage: 'expand' }));
    const elapsed = Date.now() - started;
    assert.equal(calls, 1, '余额停用不是限流，不能重试');
    assert.equal(events.some((event) => event.type === 'phase' && event.phase === 'retry_wait'), false);
    assert.equal(JSON.stringify(events).includes('sk-abcdefgh1234'), false, '错误体回显的 key 必须脱敏');
    assert.equal(JSON.stringify(events).includes('ak-accountkey9988'), false, '账号级 ak- key 也必须脱敏');
    assert.ok(elapsed < 900, `应快速降级，实际 ${elapsed}ms`);
    const done = events[events.length - 1];
    assert.equal(done?.payload?.provider, 'local-template');
    const failure = done?.payload?.failure as { primary?: string } | null;
    assert.equal(failure?.primary, 'balance');
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS;
    delete process.env.DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS;
  }
});

test('配置额度上限：模型池按顺序兜底，冷却后不再撞主模型', async () => {
  const { server } = await mountWithProfile('quota-fallback', { fallbackModel: 'fallback-model' });
  const originalFetch = globalThis.fetch;
  process.env.DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS = '1000';
  process.env.DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS = '10000';
  let fallbackCalls = 0;
  const models: string[] = [];
  globalThis.fetch = (async (_url: string, init: { body?: string }) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    const model = String(body.model ?? '');
    models.push(model);
    if (model === 'my-model') {
      return {
        ok: false,
        status: 429,
        headers: { get: () => 'application/json' },
        text: async () =>
          '{"error":{"code":"SetLimitExceeded","message":"Safe Experience Mode usage limit reached"}}',
      } as unknown as Response;
    }
    fallbackCalls += 1;
    const content = fallbackCalls === 1 ? '来自兜底模型的规格' : fallbackCalls === 2 ? LONG_REFINE_SPEC : COMPRESSED_SPEC;
    return {
      ok: true,
      json: async () => ({ choices: [{ message: { content } }] }),
    } as unknown as Response;
  }) as unknown as typeof fetch;

  try {
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '写个爬虫' }), res);
    const body = JSON.parse(res.out.body);
    assert.equal(body.provider, 'profile', JSON.stringify(body));
    assert.equal(body.model, 'fallback-model');
    assert.deepEqual(body.modelFallback, {
      from: 'my-model',
      to: 'fallback-model',
      index: 2,
      poolSize: 2,
      reason: 'quota',
    });
    assert.equal(body.text, '来自兜底模型的规格');
    assert.deepEqual(models.slice(0, 2), ['my-model', 'fallback-model'], '主模型额度失败后按池顺序切一次');
    const refined = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(
      makePost({
        text: '更简洁，控制在 300 字内',
        stage: 'refine',
        sourceText: '写个爬虫',
        constraintText: LONG_REFINE_SPEC,
        tier: 'deep',
      }),
      refined,
    );
    const refinedBody = JSON.parse(refined.out.body);
    assert.equal(refinedBody.ok, true, JSON.stringify(refinedBody));
    assert.equal(refinedBody.modelFallback.to, 'fallback-model');
    assert.equal(refinedBody.autoCompressed, 'ok');
    assert.deepEqual(models.slice(2), ['fallback-model', 'fallback-model'], '冷却期内直接走备用模型，不再撞主模型');
    assert.equal(refinedBody.text, COMPRESSED_SPEC);
    const providers = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers`)!(makeGet(), providers);
    const listed = JSON.parse(providers.out.body);
    assert.equal(listed.items[0].fallbackModel, 'fallback-model');
    const state = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/state`)!(makeGet(), state);
    const stateBody = JSON.parse(state.out.body);
    assert.equal(stateBody.model.current.model, 'my-model', '/state 仍显示 active 主模型');
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS;
    delete process.env.DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS;
  }
});

test('state 诊断：备用模型完成时配置匹配不再误报 mismatch', async () => {
  const { server } = await mountWithProfile('diag-fallback', {
    model: 'doubao-seed-2-1-pro-260915',
    fallbackModel: 'doubao-seed-2-1-lite-260915',
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init: { body?: string }) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    if (String(body.model ?? '') === 'doubao-seed-2-1-pro-260915') {
      return {
        ok: false,
        status: 429,
        headers: { get: () => 'application/json' },
        text: async () => '{"error":{"code":"SetLimitExceeded","message":"usage limit"}}',
      } as unknown as Response;
    }
    return { ok: true, json: async () => ({ choices: [{ message: { content: '由备用模型产出的规格\n' + '字'.repeat(210) } }] }) } as unknown as Response;
  }) as unknown as typeof fetch;
  try {
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '写个爬虫', stage: 'expand' }), res);
    const body = JSON.parse(res.out.body);
    assert.equal(body.model, 'doubao-seed-2-1-lite-260915', JSON.stringify(body));
    const state = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/state`)!(makeGet(), state);
    const model = JSON.parse(state.out.body).model;
    assert.equal(model.configured.model, 'doubao-seed-2-1-pro-260915', 'configured 必须是 active 配置');
    assert.equal(model.effective.model, 'doubao-seed-2-1-lite-260915', 'effective 必须是实际产出模型');
    assert.equal(model.fallbackActive, true);
    assert.equal(model.match, 'match', '配置的 pro 有 pro 基线，不得因兜底样本误报 mismatch');
    assert.equal(model.latency.configuredTargetP50, 8200);
    assert.equal(model.latency.targetP50, null, 'lite 没有独立档位，不能拿 pro 的 8.2s 去判它');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('state 诊断：真正换成无基线模型才算配置 mismatch', async () => {
  const { server } = await mountWithProfile('diag-kimi', { model: 'kimi-k3-1-pro-261024' });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    ({ ok: true, json: async () => ({ choices: [{ message: { content: 'Kimi 产出的规格\n' + '字'.repeat(210) } }] }) }) as unknown as Response) as unknown as typeof fetch;
  try {
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '写个爬虫', stage: 'expand' }), res);
    const state = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/state`)!(makeGet(), state);
    const model = JSON.parse(state.out.body).model;
    assert.equal(model.configured.model, 'kimi-k3-1-pro-261024');
    assert.equal(model.fallbackActive, false, '换配置不是兜底');
    assert.equal(model.match, 'mismatch', '没有该模型基线时必须如实报 mismatch');
    assert.equal(model.latency.configuredTargetP50, 12000);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('state 诊断：没有任何结果时 match=untested、effective=null', async () => {  const { server } = await mountWithProfile('diag-empty', { model: 'doubao-seed-2-1-pro-260915' });
  const state = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/state`)!(makeGet(), state);
  const model = JSON.parse(state.out.body).model;
  assert.equal(model.effective, null);
  assert.equal(model.fallbackActive, false);
  assert.equal(model.match, 'untested');
  assert.equal(model.latency.configuredTargetP50, 8200);
});

test('state 诊断：local-template 没有模型名时 effective=null，不冒充实际模型', async () => {
  const { server } = await mountWithProfile('diag-local', { model: 'doubao-seed-2-1-pro-260915' });
  const originalFetch = globalThis.fetch;
  process.env.DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS = '1';
  globalThis.fetch = (async () => {
    throw new Error('offline');
  }) as unknown as typeof fetch;
  try {
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '写个爬虫', stage: 'expand' }), res);
    const body = JSON.parse(res.out.body);
    assert.equal(body.provider, 'local-template', JSON.stringify(body).slice(0, 200));
    const state = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/state`)!(makeGet(), state);
    const model = JSON.parse(state.out.body).model;
    assert.equal(model.effective, null);
    assert.equal(model.fallbackActive, false);
    assert.equal(model.match, 'untested');
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS;
  }
});

test('模型池：主模型额度→第二额度→第三成功，按顺序切换并记录健康', async () => {
  const { server, dir } = await mountWithProfile('pool-third', { modelPool: ['second-model', 'third-model'] });
  const originalFetch = globalThis.fetch;
  const models: string[] = [];
  globalThis.fetch = (async (_url: string, init: { body?: string }) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    const model = String(body.model ?? '');
    models.push(model);
    if (model !== 'third-model') {
      return {
        ok: false,
        status: 429,
        headers: { get: () => 'application/json' },
        text: async () => '{"error":{"code":"SetLimitExceeded","message":"usage limit"}}',
      } as unknown as Response;
    }
    return { ok: true, json: async () => ({ choices: [{ message: { content: '第三候选成功' } }] }) } as unknown as Response;
  }) as unknown as typeof fetch;
  try {
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '写个爬虫' }), res);
    const body = JSON.parse(res.out.body);
    assert.equal(body.provider, 'profile', JSON.stringify(body));
    assert.equal(body.model, 'third-model');
    assert.equal(body.text, '第三候选成功');
    assert.deepEqual(body.modelFallback, {
      from: 'my-model',
      to: 'third-model',
      index: 3,
      poolSize: 3,
      reason: 'quota',
    });
    assert.deepEqual(models, ['my-model', 'second-model', 'third-model']);
    const health = JSON.parse(readFileSync(join(dir, 'model-health.json'), 'utf8')) as {
      entries: Record<string, { model: string; status: string }>;
    };
    const byModel = Object.values(health.entries);
    assert.equal(byModel.find((item) => item.model === 'my-model')?.status, 'quota');
    assert.equal(byModel.find((item) => item.model === 'second-model')?.status, 'quota');
    assert.equal(byModel.find((item) => item.model === 'third-model')?.status, 'ok');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('跨 provider 兜底：默认关闭不调用备用配置，显式开启后 active 全失败才切', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-global-fallback-'));
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });

  const first = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers`)!(
    makePost({ name: '主配置', baseURL: 'https://a.example/v1', apiKey: 'sk-abcdefgh1234', model: 'a-main' }),
    first,
  );
  const firstBody = JSON.parse(first.out.body);
  const second = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers`)!(
    makePost({
      name: '备用配置',
      baseURL: 'https://b.example/v1',
      apiKey: 'sk-abcdefgh5678',
      model: 'b-main',
      modelPool: ['b-pool'],
    }),
    second,
  );
  const secondBody = JSON.parse(second.out.body);
  assert.equal(secondBody.ok, true);

  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (url: string, init: { body?: string }) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    const model = String(body.model ?? '');
    calls.push(`${String(url)}#${model}`);
    if (String(url).includes('a.example')) {
      return {
        ok: false,
        status: 429,
        headers: { get: () => 'application/json' },
        text: async () => '{"error":{"code":"SetLimitExceeded","message":"usage limit"}}',
      } as unknown as Response;
    }
    return { ok: true, json: async () => ({ choices: [{ message: { content: '来自备用配置' } }] }) } as unknown as Response;
  }) as unknown as typeof fetch;

  try {
    const disabled = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '写个爬虫' }), disabled);
    const disabledBody = JSON.parse(disabled.out.body);
    assert.equal(disabledBody.provider, 'local-template');
    assert.equal(calls.some((call) => call.includes('b.example')), false, '默认关闭时不能把提示词发给第三方');

    calls.length = 0;
    const resetHealth = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers/health/reset`)!(makePost({}), resetHealth);
    assert.equal(JSON.parse(resetHealth.out.body).ok, true);
    const enabled = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers/fallback`)!(
      makePost({ enabled: true, order: [secondBody.item.id] }),
      enabled,
    );
    assert.equal(JSON.parse(enabled.out.body).ok, true);
    const listed = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers`)!(makeGet(), listed);
    const listedBody = JSON.parse(listed.out.body);
    assert.deepEqual(listedBody.globalFallback, { enabled: true, order: [secondBody.item.id] });

    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '写个爬虫' }), res);
    const body = JSON.parse(res.out.body);
    assert.equal(body.provider, 'profile', JSON.stringify(body));
    assert.equal(body.profileName, '备用配置');
    assert.equal(body.model, 'b-main');
    assert.equal(body.modelFallback.scope, 'provider');
    assert.equal(body.modelFallback.fromProviderId, firstBody.item.id);
    assert.equal(body.modelFallback.toProviderId, secondBody.item.id);
    assert.equal(body.modelFallback.toProviderName, '备用配置');
    assert.deepEqual(calls, [
      'https://a.example/v1/chat/completions#a-main',
      'https://b.example/v1/chat/completions#b-main',
    ]);
    const state = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/state`)!(makeGet(), state);
    const stateBody = JSON.parse(state.out.body);
    assert.equal(stateBody.pool.size, 1);
    assert.equal(stateBody.pool.activeId, firstBody.item.id);
    assert.equal(stateBody.pool.globalFallback.enabled, true);
    assert.equal(JSON.stringify(stateBody.pool).includes('sk-'), false);
    assert.deepEqual(
      body.poolAttempts.map((item: { model: string; scope: string; code: string }) => [item.model, item.scope, item.code]),
      [
        ['a-main', 'active', 'QUOTA_EXCEEDED'],
        ['b-main', 'global', 'OK'],
      ],
    );
    const health = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers/health`)!(makeGet(), health);
    const byModel = JSON.parse(health.out.body).items as Array<{ model: string; status: string }>;
    assert.equal(byModel.find((item) => item.model === 'a-main')?.status, 'quota');
    assert.equal(byModel.find((item) => item.model === 'b-main')?.status, 'ok');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('跨 provider 兜底：active 已出字/预算不足不触发；备用配置冷却时跳过并保留归属', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-global-skip-'));
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });
  const first = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers`)!(
    makePost({ name: '主配置', baseURL: 'https://a.example/v1', apiKey: 'sk-abcdefgh1234', model: 'a-main' }),
    first,
  );
  const second = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers`)!(
    makePost({ name: '备用配置', baseURL: 'https://b.example/v1', apiKey: 'sk-abcdefgh5678', model: 'b-main' }),
    second,
  );
  const secondBody = JSON.parse(second.out.body);
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers/fallback`)!(
    makePost({ enabled: true, order: [secondBody.item.id] }),
    makeRes(),
  );
  // 直接写健康文件：备用配置主模型额度冷却，跨 provider 不应再调用它
  const now = Date.now();
  writeFileSync(
    join(dir, 'model-health.json'),
    JSON.stringify({
      version: 1,
      entries: {
        [`${secondBody.item.id}::b-main`]: {
          profileId: secondBody.item.id,
          model: 'b-main',
          status: 'quota',
          checkedAt: new Date(now).toISOString(),
          until: new Date(now + 60_000).toISOString(),
        },
      },
    }),
    'utf8',
  );
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (url: string, init: { body?: string }) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    calls.push(`${url}#${String(body.model ?? '')}`);
    return {
      ok: false,
      status: 429,
      headers: { get: () => 'application/json' },
      text: async () => '{"error":{"code":"SetLimitExceeded","message":"usage limit"}}',
    } as unknown as Response;
  }) as unknown as typeof fetch;
  try {
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '写个爬虫' }), res);
    const body = JSON.parse(res.out.body);
    assert.equal(body.provider, 'local-template');
    assert.equal(calls.some((call) => call.includes('b.example')), false, '备用配置冷却中不能硬撞');
    const failed = body.failure as { attempts?: Array<{ providerId?: string; model?: string; skipped?: boolean }> };
    assert.equal(failed.attempts?.some((attempt) => attempt.providerId === secondBody.item.id && attempt.model === 'b-main' && attempt.skipped === true), true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('跨 provider 兜底：备用配置也失败时 attempts 归属正确，不误记到 active', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-global-fail-'));
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
  });
  const first = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers`)!(
    makePost({ name: '主配置', baseURL: 'https://a.example/v1', apiKey: 'sk-abcdefgh1234', model: 'a-main' }),
    first,
  );
  const firstBody = JSON.parse(first.out.body);
  const second = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers`)!(
    makePost({
      name: '备用配置',
      baseURL: 'https://b.example/v1',
      apiKey: 'sk-abcdefgh5678',
      model: 'b-main',
      modelPool: ['b-pool'],
    }),
    second,
  );
  const secondBody = JSON.parse(second.out.body);
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers/fallback`)!(
    makePost({ enabled: true, order: [secondBody.item.id] }),
    makeRes(),
  );
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (url: string, init: { body?: string }) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    calls.push(`${url}#${String(body.model ?? '')}`);
    return {
      ok: false,
      status: 429,
      headers: { get: () => 'application/json' },
      text: async () => '{"error":{"code":"SetLimitExceeded","message":"usage limit"}}',
    } as unknown as Response;
  }) as unknown as typeof fetch;
  try {
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '写个爬虫' }), res);
    const body = JSON.parse(res.out.body);
    assert.equal(body.provider, 'local-template');
    assert.equal(body.failure.poolExhausted, true);
    assert.equal(body.failure.primary, 'quota');
    assert.deepEqual(calls, [
      'https://a.example/v1/chat/completions#a-main',
      'https://b.example/v1/chat/completions#b-main',
      'https://b.example/v1/chat/completions#b-pool',
    ]);
    const attempts = body.failure.attempts as Array<{
      model: string;
      providerId?: string;
      providerName?: string;
      scope?: string;
      health: string;
    }>;
    assert.deepEqual(
      attempts.map((item) => [item.model, item.providerId, item.scope, item.health]),
      [
        ['a-main', firstBody.item.id, 'active', 'quota'],
        ['b-main', secondBody.item.id, 'global', 'quota'],
        ['b-pool', secondBody.item.id, 'global', 'quota'],
      ],
    );
    assert.deepEqual(
      body.poolAttempts.map((item: { model: string; providerId: string; scope: string }) => [item.model, item.providerId, item.scope]),
      [
        ['a-main', firstBody.item.id, 'active'],
        ['b-main', secondBody.item.id, 'global'],
        ['b-pool', secondBody.item.id, 'global'],
      ],
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('模型池：全部额度不足时 poolExhausted + attempts，5 秒内失败', async () => {
  const { server } = await mountWithProfile('pool-all-quota', { modelPool: ['second-model', 'third-model'] });
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return {
      ok: false,
      status: 429,
      headers: { get: () => 'application/json' },
      text: async () => '{"error":{"code":"SetLimitExceeded","message":"usage limit"}}',
    } as unknown as Response;
  }) as unknown as typeof fetch;
  try {
    const started = Date.now();
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '写个爬虫' }), res);
    const elapsed = Date.now() - started;
    const body = JSON.parse(res.out.body);
    assert.equal(calls, 3, '每个候选只调一次，额度错误不按普通 429 退避');
    assert.ok(elapsed < 5_000, `全部额度不足应在 5s 内返回，实际 ${elapsed}ms`);
    assert.equal(body.provider, 'local-template');
    assert.equal(body.failure.poolExhausted, true);
    assert.equal(body.failure.primary, 'quota');
    assert.equal(Number.isFinite(Date.parse(body.failure.retryAt)), true);
    assert.deepEqual(
      body.failure.attempts.map((item: { model: string; health: string }) => `${item.model}:${item.health}`),
      ['my-model:quota', 'second-model:quota', 'third-model:quota'],
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('模型池：主模型 401 后切到第二模型成功，banner 原因标 error', async () => {
  const { server, dir } = await mountWithProfile('pool-auth', { modelPool: ['second-model'] });
  const originalFetch = globalThis.fetch;
  const models: string[] = [];
  globalThis.fetch = (async (_url: string, init: { body?: string }) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    const model = String(body.model ?? '');
    models.push(model);
    if (model === 'my-model') {
      return {
        ok: false,
        status: 401,
        headers: { get: () => 'application/json' },
        text: async () => '{"error":{"message":"invalid api key"}}',
      } as unknown as Response;
    }
    return { ok: true, json: async () => ({ choices: [{ message: { content: '备用模型成功' } }] }) } as unknown as Response;
  }) as unknown as typeof fetch;
  try {
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '写个爬虫' }), res);
    const body = JSON.parse(res.out.body);
    assert.equal(body.model, 'second-model');
    assert.equal(body.modelFallback.reason, 'error');
    assert.equal(body.modelFallback.index, 2);
    assert.equal(models.includes('my-model'), true);
    const health = JSON.parse(readFileSync(join(dir, 'model-health.json'), 'utf8')) as {
      entries: Record<string, { model: string; status: string }>;
    };
    assert.equal(Object.values(health.entries).find((item) => item.model === 'my-model')?.status, 'error');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('模型池：所有候选都在额度冷却中时不再发请求，直接给出可重试时间', async () => {
  const { server, dir } = await mountWithProfile('pool-cooling', { modelPool: ['second-model'] });
  const listed = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers`)!(makeGetPath(`${PREVIEW_ROUTE_PREFIX}/providers`), listed);
  const provider = JSON.parse(listed.out.body).items[0] as { id: string };
  const now = Date.now();
  writeFileSync(
    join(dir, 'model-health.json'),
    JSON.stringify({
      version: 1,
      entries: {
        [`${provider.id}::my-model`]: {
          profileId: provider.id,
          model: 'my-model',
          status: 'quota',
          checkedAt: new Date(now - 1000).toISOString(),
          until: new Date(now + 60 * 60_000).toISOString(),
          errorCode: 'QUOTA_EXCEEDED',
        },
        [`${provider.id}::second-model`]: {
          profileId: provider.id,
          model: 'second-model',
          status: 'quota',
          checkedAt: new Date(now - 1000).toISOString(),
          until: new Date(now + 60 * 60_000).toISOString(),
          errorCode: 'QUOTA_EXCEEDED',
        },
      },
    }),
    'utf8',
  );
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return { ok: true, json: async () => ({ choices: [{ message: { content: '不应被调用' } }] }) } as unknown as Response;
  }) as unknown as typeof fetch;
  try {
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '写个爬虫' }), res);
    const body = JSON.parse(res.out.body);
    assert.equal(calls, 0, '冷却中的候选不能撞额度');
    assert.equal(body.provider, 'local-template');
    assert.equal(body.failure.poolExhausted, true);
    assert.equal(body.failure.primary, 'quota');
    assert.equal(body.failure.attempts.every((item: { skipped?: boolean }) => item.skipped === true), true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('模型池：客户端取消后不再尝试下一个候选', async () => {
  const { server } = await mountWithProfile('pool-cancel', { modelPool: ['backup-model'] });
  const originalFetch = globalThis.fetch;
  const models: string[] = [];
  const encoder = new TextEncoder();
  globalThis.fetch = (async (_url: string, init: { body?: string }) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    models.push(String(body.model ?? ''));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"取消前内容"}}]}\n\n'));
        setTimeout(() => {
          try {
            controller.error(new Error('HTTP_429: interrupted'));
          } catch {
            // 流已被取消时忽略
          }
        }, 800);
      },
    });
    return { ok: true, status: 200, headers: { get: () => 'text/event-stream' }, body: stream } as unknown as Response;
  }) as unknown as typeof fetch;
  try {
    const res = makeStreamRes();
    const request = Promise.resolve(
      server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite/stream`)!(
        makePost({ text: '做一个贪吃蛇小游戏', stage: 'expand' }),
        res,
      ),
    );
    await sleep(250);
    res.emit('close');
    await request;
    await sleep(900);
    assert.deepEqual(models, ['my-model'], '取消后不得换到备用模型');
    assert.equal(streamEvents(res).some((event) => event.type === 'done'), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('配置额度上限：无兜底 1 次即败，有兜底失败也只补 1 次，都不退避', async () => {
  const originalFetch = globalThis.fetch;
  process.env.DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS = '1000';
  process.env.DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS = '10000';
  const quotaResponse = {
    ok: false,
    status: 429,
    headers: { get: () => 'application/json' },
    text: async () => '{"error":{"code":"SetLimitExceeded","message":"usage limit"}}',
  } as unknown as Response;
  try {
    let noFallbackCalls = 0;
    const noFallback = await mountWithProfile('quota-no-fallback');
    globalThis.fetch = (async () => {
      noFallbackCalls += 1;
      return quotaResponse;
    }) as unknown as typeof fetch;
    const started = Date.now();
    const first = makeRes();
    await noFallback.server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '写个爬虫' }), first);
    const firstBody = JSON.parse(first.out.body);
    assert.ok(Date.now() - started < 2_000, '无兜底时额度错误必须 ≤2s 返回');
    assert.equal(noFallbackCalls, 1, '额度错误不能按普通 429 重试');
    assert.equal(firstBody.failure.primary, 'quota');
    assert.equal(firstBody.failure.hint, '额度上限');

    let fallbackCalls = 0;
    const withFallback = await mountWithProfile('quota-fallback-fail', { fallbackModel: 'fallback-model' });
    globalThis.fetch = (async () => {
      fallbackCalls += 1;
      return quotaResponse;
    }) as unknown as typeof fetch;
    const second = makeRes();
    await withFallback.server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost({ text: '写个爬虫' }), second);
    const secondBody = JSON.parse(second.out.body);
    assert.equal(fallbackCalls, 2, '首次 + 兜底各一次，兜底失败不再循环');
    assert.equal(secondBody.modelFallback, undefined);
    assert.equal(secondBody.failure.primary, 'quota', '兜底失败仍返回原始额度错误');
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS;
    delete process.env.DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS;
  }
});

test('流式端点：纯限流 429 仍重试到 3 次上限', async () => {
  const { server } = await mountWithProfile('retry-rate-limit-max');
  const originalFetch = globalThis.fetch;
  process.env.DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS = '40';
  process.env.DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS = '5000';
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return {
      ok: false,
      status: 429,
      headers: { get: () => 'application/json' },
      text: async () => '{"error":"rate limit"}',
    } as unknown as Response;
  }) as unknown as typeof fetch;

  try {
    const events = streamEvents(await callStream(server, { text: '做一个贪吃蛇小游戏', stage: 'expand' }));
    const waits = events.filter((event) => event.type === 'phase' && event.phase === 'retry_wait');
    assert.equal(calls, 3, '真限流仍应有首次 + 两次重试');
    assert.equal(waits.length, 2);
    const done = events[events.length - 1];
    assert.equal(done?.payload?.provider, 'local-template');
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS;
    delete process.env.DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS;
  }
});

test('流式端点：500 仍按 2s 退避并重试到 3 次上限', async () => {
  const { server } = await mountWithProfile('retry-500-max');
  const originalFetch = globalThis.fetch;
  delete process.env.DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS;
  process.env.DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS = '10000';
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return {
      ok: false,
      status: 500,
      headers: { get: () => 'application/json' },
      text: async () => '{"error":"server error"}',
    } as unknown as Response;
  }) as unknown as typeof fetch;

  try {
    const started = Date.now();
    const events = streamEvents(await callStream(server, { text: '做一个贪吃蛇小游戏', stage: 'expand' }));
    const elapsed = Date.now() - started;
    const waits = events.filter((event) => event.type === 'phase' && event.phase === 'retry_wait');
    assert.equal(calls, 3);
    assert.equal(waits.length, 2);
    assert.equal(waits[0]?.retryIn, 2, '5xx 固定退避 2s');
    assert.ok(elapsed >= 3800, `两次 2s 退避至少约 4s，实际 ${elapsed}ms`);
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS;
  }
});

test('流式端点：402 余额错误只尝试一次，不触发退避', async () => {
  const { server } = await mountWithProfile('retry-402');
  const originalFetch = globalThis.fetch;
  process.env.DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS = '1000';
  delete process.env.DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return {
      ok: false,
      status: 402,
      headers: { get: () => 'application/json' },
      text: async () => '{"error":{"message":"Insufficient Balance"}}',
    } as unknown as Response;
  }) as unknown as typeof fetch;

  try {
    const events = streamEvents(await callStream(server, { text: '做一个贪吃蛇小游戏', stage: 'expand' }));
    assert.equal(calls, 1);
    assert.equal(events.some((event) => event.type === 'phase' && event.phase === 'retry_wait'), false);
    const done = events[events.length - 1];
    const failure = done?.payload?.failure as { primary?: string } | null;
    assert.equal(failure?.primary, 'balance');
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS;
  }
});

test('流式端点：401 不重试，直接换下一通道', async () => {
  const { server } = await mountWithProfile('retry-401');
  const originalFetch = globalThis.fetch;
  process.env.DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS = '40';
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return {
      ok: false,
      status: 401,
      headers: { get: () => 'application/json' },
      text: async () => '{"error":"invalid api key"}',
    } as unknown as Response;
  }) as unknown as typeof fetch;

  // 401 之后仍有宿主通道；它的成功证明“换通道”而不是“重试”
  mountPreviewRoute({
    ctx: { get: (ctxName: string) => (ctxName === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.7.0',
    snapshot: () => stats,
    llm: {
      listProviders: () => ['deepseek-official'],
      listModels: () => ['deepseek-flash'],
      stream: async function* stream() {
        yield { type: 'text-delta', index: 0, text: '目标\n- 可运行' };
        yield { type: 'finish', reason: 'stop' };
      },
    },
  });

  try {
    const events = streamEvents(await callStream(server, { text: '做一个贪吃蛇小游戏', stage: 'expand' }));
    assert.equal(events.some((event) => event.type === 'phase' && event.phase === 'retry_wait'), false, '401 不得退避');
    assert.equal(calls, 1, '401 不得重试同一个 key');
    const done = events[events.length - 1];
    assert.equal(done?.payload?.provider, 'host-llm');
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS;
  }
});

test('流式端点：预算耗尽按 TIMEOUT 收尾，不再空等', async () => {
  const { server } = await mountWithProfile('retry-budget');
  const originalFetch = globalThis.fetch;
  process.env.DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS = '120';
  process.env.DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS = '150';
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return {
      ok: false,
      status: 429,
      headers: { get: () => 'application/json' },
      text: async () => '{"error":"rate limit"}',
    } as unknown as Response;
  }) as unknown as typeof fetch;

  try {
    const events = streamEvents(await callStream(server, { text: '做一个贪吃蛇小游戏', stage: 'expand' }));
    assert.equal(calls, 2, '预算只够第一次退避，第二次 429 后必须停');
    const done = events[events.length - 1];
    assert.equal(done?.type, 'done');
    assert.equal(done?.payload?.provider, 'local-template', '预算耗尽回本地模板');
    const failure = done?.payload?.failure as { primary?: string } | null;
    assert.equal(failure?.primary, 'timeout', '归因必须是 TIMEOUT，而不是最后一次 429');
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS;
    delete process.env.DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS;
  }
});

test('流式端点：已出字后中断不换下一个候选，以 partial 收尾且不落盘', async () => {
  const { server, dir } = await mountWithProfile('retry-partial', { modelPool: ['backup-model'] });
  const originalFetch = globalThis.fetch;
  process.env.DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS = '40';
  let calls = 0;
  const models: string[] = [];
  const encoder = new TextEncoder();
  globalThis.fetch = (async (_url: string, init: { body?: string }) => {
    calls += 1;
    const bodyJson = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    models.push(String(bodyJson.model ?? ''));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"半截内容"}}]}\n\n'));
        // 先让客户端读走这一块，再断开；同步 error 会清空队列，模拟不出“已出字”
        setTimeout(() => controller.error(new Error('HTTP_429:stream interrupted')), 20);
      },
    });
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'text/event-stream' },
      body,
    } as unknown as Response;
  }) as unknown as typeof fetch;

  try {
    const events = streamEvents(await callStream(server, { text: '做一个贪吃蛇小游戏', stage: 'expand' }));
    assert.equal(calls, 1, '已出字后绝不能重试，否则正文会拼出两段开头');
    assert.deepEqual(models, ['my-model'], '已出字后不能换到备用模型');
    assert.equal(events.some((event) => event.type === 'phase' && event.phase === 'retry_wait'), false);
    const deltas = events.filter((event) => event.type === 'delta').map((event) => event.text ?? '').join('');
    assert.equal(deltas, '半截内容');
    const done = events[events.length - 1];
    assert.equal(done?.type, 'done');
    assert.equal(done?.payload?.partial, true);
    assert.equal(done?.payload?.text, '半截内容');
    assert.equal(done?.payload?.persisted, false, '半截内容不得进历史');
    const failure = done?.payload?.failure as { primary?: string } | null;
    assert.equal(failure?.primary, 'rate_limit');
    const tierMeta = done?.payload?.tierMeta as { downgrades?: string[] };
    assert.ok(tierMeta?.downgrades?.includes('rewrite_partial'), '档位元信息要标出 partial');
    assert.equal(existsSync(join(dir, RESULTS_FILE)), false);
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS;
  }
});

test('refine：user 固定包含原文 / 当前规格 / 补充要求三段，system 要求保留约束', async () => {
  const { server } = await mountWithProfile('refine-prompt');
  const originalFetch = globalThis.fetch;
  let sentBody: { messages?: Array<{ role?: string; content?: string }> } = {};
  globalThis.fetch = (async (_url: string, init: { body?: string }) => {
    sentBody = JSON.parse(String(init?.body ?? '{}')) as typeof sentBody;
    return { ok: true, json: async () => ({ choices: [{ message: { content: '目标\n- 抓取竞品价格\n验收\n- 输出 CSV' } }] }) };
  }) as unknown as typeof fetch;

  try {
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(
      makePost({
        text: '更简洁，控制在 300 字内',
        stage: 'refine',
        sourceText: '做一个竞品价格爬虫',
        constraintText: '目标\n- 抓取竞品价格\n验收\n- 输出 CSV',
        tier: 'deep',
      }),
      res,
    );
    const body = JSON.parse(res.out.body);
    assert.equal(body.ok, true, JSON.stringify(body));
    assert.equal(body.stage, 'refine');
    const system = String(sentBody.messages?.[0]?.content ?? '');
    const user = String(sentBody.messages?.[1]?.content ?? '');
    assert.match(system, /保留当前规格的全部约束/);
    assert.match(system, /完整替换版/);
    assert.match(system, /补充要求优先/);
    assert.match(system, /300 字/);
    assert.match(system, /每个小节标题必须逐字保留/);
    const sourceAt = user.indexOf('原文：做一个竞品价格爬虫');
    const constraintAt = user.indexOf('当前规格：目标\n- 抓取竞品价格');
    const requirementAt = user.indexOf('补充要求：更简洁，控制在 300 字内');
    assert.ok(sourceAt >= 0 && constraintAt > sourceAt && requirementAt > constraintAt, user);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('refine：缺 sourceText / constraintText / text 任一段都报 refine_missing_input', async () => {
  const { server } = await mountWithProfile('refine-missing');
  const cases = [
    { text: '更简洁', sourceText: '', constraintText: '目标\n- 原有约束' },
    { text: '更简洁', sourceText: '做一个爬虫', constraintText: '' },
    { text: '', sourceText: '做一个爬虫', constraintText: '目标\n- 原有约束' },
  ];
  for (const payload of cases) {
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(
      makePost({ ...payload, stage: 'refine' }),
      res,
    );
    const body = JSON.parse(res.out.body);
    assert.equal(body.ok, false, JSON.stringify(body));
    assert.equal(body.error, 'refine_missing_input', JSON.stringify(payload));
  }
});

test('refine：新增一条 stage=expand 结果，不覆盖原结果，intent 保持不变', async () => {
  const { server, dir } = await mountWithProfile('refine-persist');
  const originalFetch = globalThis.fetch;
  let round = 0;
  // 0.53.24：expand 结果要达到形态下限才会落盘；文案仍保留原结构，只补足长度。
  const expandText = '目标\n- 原规格\n' + '字'.repeat(210);
  const refineText = '目标\n- 精简规格\n' + '字'.repeat(210);
  globalThis.fetch = (async () => {
    round += 1;
    return {
      ok: true,
      json: async () => ({ choices: [{ message: { content: round === 1 ? expandText : refineText } }] }),
    };
  }) as unknown as typeof fetch;

  try {
    const first = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(
      makePost({ text: '做一个竞品价格爬虫', stage: 'expand', sourceText: '做一个竞品价格爬虫', constraintText: '目标\n- 抓取竞品价格' }),
      first,
    );
    const firstBody = JSON.parse(first.out.body);
    const second = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(
      makePost({
        text: '更简洁',
        stage: 'refine',
        sourceText: '做一个竞品价格爬虫',
        constraintText: '目标\n- 抓取竞品价格',
      }),
      second,
    );
    const secondBody = JSON.parse(second.out.body);
    assert.equal(secondBody.ok, true, JSON.stringify(secondBody));
    assert.notEqual(secondBody.id, firstBody.id);
    assert.equal(secondBody.stage, 'refine');
    const lines = readFileSync(join(dir, RESULTS_FILE), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(lines.length, 2);
    assert.deepEqual(lines.map((line) => line.stage), ['expand', 'expand']);
    assert.equal(lines[0]?.id, firstBody.id);
    assert.equal(lines[1]?.id, secondBody.id);
    assert.equal(lines[0]?.intent, lines[1]?.intent);
    assert.equal(lines[0]?.text, expandText);
    assert.equal(lines[1]?.text, refineText);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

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

function refinePayload() {
  return {
    text: '更简洁，控制在 300 字内',
    stage: 'refine',
    sourceText: '做一个竞品价格爬虫',
    constraintText: LONG_REFINE_SPEC,
    tier: 'deep',
  };
}

test('refine 二次压缩：超上限 1.1 倍时只压缩一次，payload 标 ok 并落盘压缩版', async () => {
  assert.ok(LONG_REFINE_SPEC.length > 330, `基线必须超过 330 字，实际 ${LONG_REFINE_SPEC.length}`);
  assert.ok(COMPRESSED_SPEC.length <= 300, `压缩结果必须命中 300 字，实际 ${COMPRESSED_SPEC.length}`);
  const { server, dir } = await mountWithProfile('refine-compress-ok');
  const originalFetch = globalThis.fetch;
  const sent: Array<{ messages?: Array<{ role?: string; content?: string }> }> = [];
  globalThis.fetch = (async (_url: string, init: { body?: string }) => {
    sent.push(JSON.parse(String(init?.body ?? '{}')) as (typeof sent)[number]);
    const content = sent.length === 1 ? LONG_REFINE_SPEC : COMPRESSED_SPEC;
    return { ok: true, json: async () => ({ choices: [{ message: { content } }] }) };
  }) as unknown as typeof fetch;

  try {
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost(refinePayload()), res);
    const body = JSON.parse(res.out.body);
    assert.equal(body.ok, true, JSON.stringify(body));
    assert.equal(sent.length, 2, '只允许一次压缩调用');
    assert.match(String(sent[1]?.messages?.[0]?.content ?? ''), /无损压缩/);
    assert.match(String(sent[1]?.messages?.[1]?.content ?? ''), /汉字硬上限：300 个汉字/);
    assert.equal(body.autoCompressed, 'ok');
    assert.equal(body.autoCompressedCap, 300);
    assert.equal(body.compressCalls, 1);
    assert.equal(body.text, COMPRESSED_SPEC);
    assert.ok(body.autoCompressedBefore > body.autoCompressedAfter);
    assert.equal(body.persisted, true);
    const saved = readFileSync(join(dir, RESULTS_FILE), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(saved[0]?.text, COMPRESSED_SPEC);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('refine 二次压缩：超过软目标 292 就触发，结果 ≤292 且 targetMet', async () => {
  const softOver = `${COMPRESSED_SPEC}\n补充说明：${'保留可复核记录，不增加任何新约束。'.repeat(15)}`;
  const hanzi = (softOver.match(/[\u3400-\u9fff]/g) ?? []).length;
  assert.ok(hanzi > 292 && hanzi <= 300, `样本必须落在 293–300 汉字，实际 ${hanzi}`);
  const { server } = await mountWithProfile('refine-compress-soft');
  const originalFetch = globalThis.fetch;
  const sent: Array<{ messages?: Array<{ role?: string; content?: string }> }> = [];
  globalThis.fetch = (async (_url: string, init: { body?: string }) => {
    sent.push(JSON.parse(String(init?.body ?? '{}')) as (typeof sent)[number]);
    return { ok: true, json: async () => ({ choices: [{ message: { content: softOver } }] }) };
  }) as unknown as typeof fetch;

  try {
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost(refinePayload()), res);
    const body = JSON.parse(res.out.body);
    assert.equal(sent.length, 2, '296 字已超过软目标，必须走一次压缩，不能靠 1.1 倍容差放过');
    assert.match(String(sent[1]?.messages?.[1]?.content ?? ''), /目标 ≤ 292 个汉字/);
    assert.match(String(sent[1]?.messages?.[1]?.content ?? ''), /汉字硬上限：300 个汉字/);
    assert.equal(body.autoCompressed, 'ok', JSON.stringify(body));
    assert.equal(body.autoCompressedCap, 300);
    assert.equal(body.autoCompressedSoftCap, 292);
    assert.equal(body.autoCompressedTargetMet, true);
    assert.ok((body.text.match(/[\u3400-\u9fff]/g) ?? []).length <= 292, `压缩后仍超软目标：${body.text.length}`);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('refine 二次压缩：可删补充句时确定性 trim 成功，不返回超限版本', async () => {
  const { server, dir } = await mountWithProfile('refine-compress-over');
  const originalFetch = globalThis.fetch;
  const withExtra = `${LONG_REFINE_SPEC}\n需要你提供\n竞品站点 URL 列表。`;
  const overCap = `${COMPRESSED_SPEC}\n需要你提供\n竞品站点 URL 列表。\n补充说明：${'保留可复核记录，不增加任何新约束。'.repeat(18)}`;
  assert.ok(overCap.length > 300 && overCap.length < withExtra.length, `${overCap.length}/${withExtra.length}`);
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return { ok: true, json: async () => ({ choices: [{ message: { content: calls === 1 ? withExtra : overCap } }] }) };
  }) as unknown as typeof fetch;

  try {
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost(refinePayload()), res);
    const body = JSON.parse(res.out.body);
    assert.equal(calls, 2);
    assert.equal(body.ok, true, JSON.stringify(body));
    assert.equal(body.autoCompressed, 'ok');
    assert.equal(body.autoCompressedCap, 300);
    assert.equal(body.compressCalls, 1);
    assert.ok((body.text.match(/[\u3400-\u9fff]/g) ?? []).length <= 300, `trim 后仍超 300：${body.text.length}`);
    assert.equal(body.text.includes('补充说明'), false, '可删补充句应被删掉');
    assert.equal(body.text.includes('需要你提供'), true, '模型多写的实际小标题必须保留');
    const saved = readFileSync(join(dir, RESULTS_FILE), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(saved[0]?.text, body.text);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('refine 二次压缩：锚点句不可删且仍超限时显式 cap_failed + trim_impossible', async () => {
  const { server, dir } = await mountWithProfile('refine-compress-impossible');
  const originalFetch = globalThis.fetch;
  const long = '这是一段用于占满篇幅但不含任何锚点的说明文字'.repeat(8);
  // 锚点必须嵌在唯一的长句里，删句就会丢锚点；否则 trim 可以只留锚点把长句删掉。
  const bodyText = (anchor: string) => `说明${long}${anchor}。`;
  // 0.53.14：压缩基线是「当前规格」（LONG_REFINE_SPEC 的 4 节）。
  // 这里必须用同一套 4 节做不可删样本；模型多写的第 5–7 节不再受标题保护，
  // 属于可整节删除的越界内容，不能再用它构造 trim_impossible。
  const overCap = [
    '目标',
    bodyText('50条'),
    '功能',
    bodyText('3次'),
    '界面与体验',
    bodyText('3天'),
    '验收',
    bodyText('CSV'),
  ].join('\n');
  assert.ok(overCap.length > 300, `${overCap.length}`);
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return { ok: true, json: async () => ({ choices: [{ message: { content: overCap } }] }) };
  }) as unknown as typeof fetch;

  try {
    const res = makeRes();
    // 当前规格本身也不可删：否则 300 字路径会退到基线做确定性 trim，
    // 返回 273 字降级版（shortCapDegraded），这是允许的兜底而不是伪造超限成功。
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(
      makePost({ ...refinePayload(), constraintText: overCap }),
      res,
    );
    const body = JSON.parse(res.out.body);
    assert.equal(calls, 2, '首次生成 + 一次压缩调用；trim 失败后不得继续重试');
    assert.equal(body.autoCompressed, 'failed');
    assert.equal(body.autoCompressedReason, 'cap_failed');
    assert.equal(body.autoCompressedRejectDetail, 'trim_impossible');
    assert.equal(body.text, overCap, '不可删时不得伪造或截断成功');
    const saved = readFileSync(join(dir, RESULTS_FILE), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(saved[0]?.text, overCap);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('refine 低上限：两次都补不回锚点时，至少确定性删到上限并标 shortCapDegraded', async () => {
  const { server } = await mountWithProfile('refine-compress-lowcap-lastresort');
  const originalFetch = globalThis.fetch;
  const bad = [
    '目标',
    '这是一段没有锚点的说明文字，用来占满篇幅并验证兜底路径。'.repeat(2),
    '功能',
    '这是一段没有锚点的说明文字，用来占满篇幅并验证兜底路径。'.repeat(2),
    '界面与体验',
    '这是一段没有锚点的说明文字，用来占满篇幅并验证兜底路径。',
    '数据与接口',
    '这是一段没有锚点的说明文字，用来占满篇幅并验证兜底路径。',
    '异常与边界',
    '这是一段没有锚点的说明文字，用来占满篇幅并验证兜底路径。',
    '交付',
    '这是一段没有锚点的说明文字，用来占满篇幅并验证兜底路径。',
    '验收',
    '这是一段没有锚点的说明文字，用来占满篇幅并验证兜底路径。',
  ].join('\n');
  assert.ok((bad.match(/[\u3400-\u9fff]/g) ?? []).length > 120);
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return { ok: true, json: async () => ({ choices: [{ message: { content: bad } }] }) };
  }) as unknown as typeof fetch;
  try {
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(
      makePost({ ...refinePayload(), text: '更简洁，控制在 120 字内' }),
      res,
    );
    const body = JSON.parse(res.out.body);
    assert.equal(calls, 3, '首次生成 + 首次压缩 + 一次 cap-first；失败后不再空转');
    assert.equal(body.ok, true, JSON.stringify(body));
    assert.equal(body.autoCompressed, 'ok', JSON.stringify(body));
    assert.equal(body.shortCapDegraded, true, '降级必须显式标记，不能冒充模型压缩');
    assert.ok((body.text.match(/[\u3400-\u9fff]/g) ?? []).length <= 120, '最终正文不得超过上限');
    assert.equal(body.text.startsWith('目标'), true, '小节结构必须保留');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('refine 二次压缩：压缩丢掉小节时改用原文确定性 trim，不采用丢失版', async () => {
  const { server, dir } = await mountWithProfile('refine-compress-lost');
  const originalFetch = globalThis.fetch;
  const lost = COMPRESSED_SPEC.replace(/\n验收[\s\S]*$/u, '');
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return { ok: true, json: async () => ({ choices: [{ message: { content: calls === 1 ? LONG_REFINE_SPEC : lost } }] }) };
  }) as unknown as typeof fetch;

  try {
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost(refinePayload()), res);
    const body = JSON.parse(res.out.body);
    assert.equal(calls, 2);
    assert.equal(body.ok, true, JSON.stringify(body));
    assert.equal(body.autoCompressed, 'ok');
    assert.equal(body.autoCompressedCap, 300);
    assert.notEqual(body.text, lost, '丢小节的压缩版不得采用');
    assert.equal(body.text.includes('验收'), true, '原文小节必须保留');
    assert.ok((body.text.match(/[\u3400-\u9fff]/g) ?? []).length <= 300);
    const saved = readFileSync(join(dir, RESULTS_FILE), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(saved[0]?.text, body.text);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('refine 二次压缩：cap<120 直接 unsupported，不调用模型并保留原文', async () => {
  const { server } = await mountWithProfile('refine-compress-unsupported');
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return { ok: true, json: async () => ({ choices: [{ message: { content: COMPRESSED_SPEC } }] }) };
  }) as unknown as typeof fetch;

  try {
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(
      makePost({
        text: '更简洁，控制在 80 字内',
        stage: 'refine',
        sourceText: '做一个竞品价格爬虫',
        constraintText: LONG_REFINE_SPEC,
        tier: 'deep',
      }),
      res,
    );
    const body = JSON.parse(res.out.body);
    assert.equal(calls, 1, 'unsupported 不得发起压缩调用');
    assert.equal(body.autoCompressed, 'unsupported');
    assert.equal(body.autoCompressedReason, 'cap_too_short');
    assert.equal(body.autoCompressedCap, 80);
    assert.equal(body.compressCalls, 0);
    assert.equal(body.text, COMPRESSED_SPEC, '原文必须完整保留');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('refine 二次压缩：120 字 anchor 不足时用逐节预算+锚点清单修复', async () => {
  const { server } = await mountWithProfile('refine-compress-anchor-repair');
  const originalFetch = globalThis.fetch;
  const sent: Array<{ messages?: Array<{ role?: string; content?: string }> }> = [];
  const missingAnchors = COMPRESSED_SPEC
    .replaceAll('CSV', '表格')
    .replaceAll('50', '若干')
    .replaceAll('3 次', '多次')
    .replaceAll('3 天', '数天');
  globalThis.fetch = (async (_url: string, init: { body?: string }) => {
    sent.push(JSON.parse(String(init?.body ?? '{}')) as (typeof sent)[number]);
    const content = sent.length === 1 ? missingAnchors : COMPRESSED_SPEC;
    return { ok: true, json: async () => ({ choices: [{ message: { content } }] }) };
  }) as unknown as typeof fetch;

  try {
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(
      makePost({
        text: '更简洁，控制在 120 字内',
        stage: 'refine',
        sourceText: '做一个竞品价格爬虫',
        constraintText: LONG_REFINE_SPEC,
        tier: 'deep',
      }),
      res,
    );
    const body = JSON.parse(res.out.body);
    assert.equal(sent.length, 2, '119 字但 anchor 不足也要压缩一次');
    const prompt = String(sent[1]?.messages?.[1]?.content ?? '');
    assert.match(prompt, /每节正文 ≤ \d+ 个汉字/);
    assert.match(prompt, /必须逐字保留的锚点/);
    assert.equal(body.autoCompressed, 'ok');
    assert.equal(body.compressCalls, 1);
    assert.equal(body.text, COMPRESSED_SPEC);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('refine 二次压缩：未超过上限 1.1 倍不发起第二次调用', async () => {
  const { server } = await mountWithProfile('refine-compress-skip');
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return { ok: true, json: async () => ({ choices: [{ message: { content: COMPRESSED_SPEC } }] }) };
  }) as unknown as typeof fetch;

  try {
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(makePost(refinePayload()), res);
    const body = JSON.parse(res.out.body);
    assert.equal(calls, 1);
    assert.equal(body.text, COMPRESSED_SPEC);
    assert.equal('autoCompressed' in body, false);
    assert.equal('compressCalls' in body, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
