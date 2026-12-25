import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveConfig } from '../src/config.js';
import { mountPreviewRoute, PREVIEW_ROUTE_PREFIX } from '../src/host/preview-route.js';
import {
  RESULTS_FILE,
  normalizeRestoreAssumptions,
  normalizeRestoreFallback,
  normalizeRestoreQuestions,
} from '../src/host/results-store.js';

const LIVE_INPUT = '帮我写一个贪吃蛇游戏';

const stats = {
  steps: 0,
  injected: 0,
  skipped: 0,
  repeats: 0,
  injectSkips: {},
  lastReason: '',
  updatedAt: '2026-12-24T00:00:00.000Z',
};

function config() {
  return resolveConfig({
    profile: {
      defaultTier: 'standard',
      interaction: { mode: 'inject' },
      cloud: { enabled: true },
      channel: { ownKey: true },
    },
  });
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

function makeReq(method: string, url: string, payload?: unknown) {
  if (payload === undefined) return { method, url };
  const stream = Readable.from([Buffer.from(JSON.stringify(payload), 'utf8')]);
  return Object.assign(stream, { method, url });
}

async function withServer(run: (ctx: { dir: string; server: ReturnType<typeof makeWebServer> }) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'pe-restore-meta-'));
  const previousStateDir = process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  try {
    const server = makeWebServer();
    mountPreviewRoute({
      ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
      config: config(),
      version: '0.53.37',
      snapshot: () => stats,
    });
    await run({ dir, server });
  } finally {
    if (previousStateDir === undefined) delete process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
    else process.env.DSH_PROMPT_ENHANCER_STATE_DIR = previousStateDir;
    rmSync(dir, { recursive: true, force: true });
  }
}

async function callRoute(server: ReturnType<typeof makeWebServer>, method: string, url: string, payload?: unknown) {
  let handler = server.routes.get(url);
  if (!handler) {
    for (const [routePath, candidate] of server.routes.entries()) {
      if (url.startsWith(`${routePath}/`)) {
        handler = candidate;
        break;
      }
    }
  }
  assert.ok(handler, `应注册路由 ${url}`);
  const res = makeRes();
  await handler(makeReq(method, url, payload), res);
  return { status: res.out.status, raw: res.out.body, body: JSON.parse(res.out.body) };
}

test('恢复元数据：local-template expand 结果 GET 逐项保留实时 questions/assumptions 与 fallback 提示', async () => {
  await withServer(async ({ dir, server }) => {
    const constraint = await callRoute(server, 'POST', `${PREVIEW_ROUTE_PREFIX}/constraints`, { text: LIVE_INPUT });
    assert.equal(constraint.status, 200);
    assert.equal(constraint.body.ok, true);

    const constraintResult = await callRoute(
      server,
      'GET',
      `${PREVIEW_ROUTE_PREFIX}/results/${encodeURIComponent(constraint.body.id)}`,
    );
    assert.equal(constraintResult.status, 200);
    assert.equal(constraintResult.body.ok, true);
    assert.equal(constraintResult.body.item.stage, 'constraint');
    assert.equal(constraintResult.body.item.provider, 'local-template');
    assert.deepEqual(constraintResult.body.item.questions, []);
    assert.deepEqual(constraintResult.body.item.assumptions, []);
    assert.equal(constraintResult.body.item.fallbackHint, null);
    assert.equal(constraintResult.raw.includes('调用失败'), false);

    const live = await callRoute(server, 'POST', `${PREVIEW_ROUTE_PREFIX}/rewrite`, {
      text: constraint.body.composedText,
      stage: 'expand',
      sourceText: LIVE_INPUT,
      constraintText: constraint.body.constraintText,
      tier: 'deep',
    });
    assert.equal(live.status, 200);
    assert.equal(live.body.ok, true);
    assert.equal(live.body.provider, 'local-template');
    assert.equal(live.body.failure.hint, '未配置 API key');
    assert.ok(Array.isArray(live.body.questions) && live.body.questions.length > 0, '实时响应应带 questions');
    assert.ok(Array.isArray(live.body.assumptions) && live.body.assumptions.length > 0, '实时响应应带 assumptions');

    const got = await callRoute(server, 'GET', `${PREVIEW_ROUTE_PREFIX}/results/${encodeURIComponent(live.body.id)}`);
    assert.equal(got.status, 200);
    assert.equal(got.body.ok, true);
    assert.equal(got.body.item.id, live.body.id);
    assert.deepEqual(got.body.item.questions, live.body.questions);
    assert.deepEqual(got.body.item.assumptions, live.body.assumptions);
    assert.equal(got.body.item.fallbackHint, '未配置 API key');
    assert.equal(got.body.item.fallbackHint, live.body.failure.hint);
    assert.equal(got.raw.includes('调用失败'), false);

    const storedLine = readFileSync(join(dir, RESULTS_FILE), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .find((item) => item.id === live.body.id);
    assert.ok(storedLine, '应能在 results.jsonl 找到该结果');
    for (const forbidden of ['sourceText', 'prompt', 'messages', 'response', 'apiKey', 'authorization']) {
      assert.equal(forbidden in storedLine, false, `结果记录不得保存 ${forbidden}`);
      assert.equal(forbidden in got.body.item, false, `GET 详情不得暴露 ${forbidden}`);
    }
    assert.deepEqual(storedLine.questions, live.body.questions);
    assert.deepEqual(storedLine.assumptions, live.body.assumptions);
    assert.equal(storedLine.fallbackHint, '未配置 API key');
  });
});

test('恢复元数据：旧格式缺字段/failure:null/{hint} 三态读取兼容且不产出“调用失败”', async () => {
  await withServer(async ({ dir, server }) => {
    const base = {
      at: '2026-12-20T00:00:00.000Z',
      stage: 'expand',
      provider: 'local-template',
      model: '',
      durationMs: 10,
      chars: 4,
      text: '旧结果正文',
      applied: false,
    };
    const lines = [
      { ...base, id: 'old-missing' },
      { ...base, id: 'old-failure-null', failure: null },
      { ...base, id: 'old-failure-hint', failure: { primary: 'no_config', hint: '未配置 API key', channels: [] } },
      { ...base, id: 'new-fallback-null', fallbackHint: null },
      { ...base, id: 'new-fallback-hint', fallbackHint: '未配置 API key' },
      { ...base, id: 'old-constraint', stage: 'constraint', provider: 'local-template' },
    ];
    writeFileSync(join(dir, RESULTS_FILE), `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`, 'utf8');

    const oldMissing = await callRoute(server, 'GET', `${PREVIEW_ROUTE_PREFIX}/results/old-missing`);
    assert.equal(oldMissing.status, 200);
    assert.equal(oldMissing.body.ok, true);
    assert.equal(oldMissing.body.item.id, 'old-missing');
    assert.equal(oldMissing.body.item.text, '旧结果正文');
    assert.equal('fallbackHint' in oldMissing.body.item, false);
    assert.equal('questions' in oldMissing.body.item, false);
    assert.equal('assumptions' in oldMissing.body.item, false);
    assert.equal(oldMissing.raw.includes('调用失败'), false);

    const oldFailureNull = await callRoute(server, 'GET', `${PREVIEW_ROUTE_PREFIX}/results/old-failure-null`);
    assert.equal(oldFailureNull.status, 200);
    assert.equal(oldFailureNull.body.item.fallbackHint, null);
    assert.equal(oldFailureNull.raw.includes('调用失败'), false);

    const oldFailureHint = await callRoute(server, 'GET', `${PREVIEW_ROUTE_PREFIX}/results/old-failure-hint`);
    assert.equal(oldFailureHint.status, 200);
    assert.equal(oldFailureHint.body.item.fallbackHint, '未配置 API key');
    assert.equal(oldFailureHint.raw.includes('调用失败'), false);

    const newFallbackNull = await callRoute(server, 'GET', `${PREVIEW_ROUTE_PREFIX}/results/new-fallback-null`);
    assert.equal(newFallbackNull.status, 200);
    assert.equal(newFallbackNull.body.item.fallbackHint, null);
    assert.equal(newFallbackNull.raw.includes('调用失败'), false);

    const newFallbackHint = await callRoute(server, 'GET', `${PREVIEW_ROUTE_PREFIX}/results/new-fallback-hint`);
    assert.equal(newFallbackHint.status, 200);
    assert.equal(newFallbackHint.body.item.fallbackHint, '未配置 API key');

    const oldConstraint = await callRoute(server, 'GET', `${PREVIEW_ROUTE_PREFIX}/results/old-constraint`);
    assert.equal(oldConstraint.status, 200);
    assert.equal(oldConstraint.body.item.stage, 'constraint');
    assert.equal(oldConstraint.body.item.provider, 'local-template');
    assert.equal('fallbackHint' in oldConstraint.body.item, false);
    assert.equal(oldConstraint.raw.includes('调用失败'), false);
  });
});

test('恢复元数据：校验器只保留窄字段并丢弃非法项', () => {
  const validQuestion = {
    id: 'q_period',
    raw: '【待补充：统计周期】',
    raws: ['【待补充：统计周期】'],
    label: '统计周期',
    kind: 'choice',
    options: [{ value: '近30天', label: '近30天' }],
    priority: 'defaultable',
    allowOther: false,
    default: '近30天',
  };
  const validAssumption = { id: 'q_period', label: '统计周期', value: '近30天' };
  assert.deepEqual(normalizeRestoreQuestions([validQuestion, { id: 'bad' }]), [validQuestion]);
  assert.deepEqual(
    normalizeRestoreQuestions([{ ...validQuestion, options: [{ value: '近30天' }] }]),
    [],
    '非法选项应丢弃该问题',
  );
  assert.equal(normalizeRestoreQuestions('bad'), undefined);
  assert.deepEqual(normalizeRestoreQuestions([]), []);
  assert.deepEqual(normalizeRestoreAssumptions([validAssumption, { id: 'bad' }]), [validAssumption]);
  assert.equal(normalizeRestoreAssumptions('bad'), undefined);
  assert.deepEqual(normalizeRestoreFallback({}), { present: false });
  assert.deepEqual(normalizeRestoreFallback({ failure: null }), { present: true, value: null });
  assert.deepEqual(normalizeRestoreFallback({ failure: { hint: '未配置 API key' } }), {
    present: true,
    value: '未配置 API key',
  });
  assert.deepEqual(normalizeRestoreFallback({ fallbackHint: null }), { present: true, value: null });
  assert.deepEqual(normalizeRestoreFallback({ fallbackHint: '未配置 API key' }), {
    present: true,
    value: '未配置 API key',
  });
});