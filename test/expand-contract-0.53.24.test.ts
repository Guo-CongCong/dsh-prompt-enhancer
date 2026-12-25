import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveConfig } from '../src/config.js';
import { mountPreviewRoute, PREVIEW_ROUTE_PREFIX } from '../src/host/preview-route.js';
import { RESULTS_FILE } from '../src/host/results-store.js';
import { measureSpecLength } from '../src/core/rewrite.js';
import { schemaForScene } from '../src/core/spec-schema.js';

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
  };
}

function makePost(payload: unknown) {
  const stream = Readable.from([Buffer.from(JSON.stringify(payload), 'utf8')]);
  return Object.assign(stream, { method: 'POST', url: `${PREVIEW_ROUTE_PREFIX}/preview` });
}

async function mountWithProvider(name: string) {
  const dir = mkdtempSync(join(tmpdir(), `pe-${name}-`));
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (ctxName: string) => (ctxName === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.53.24',
    snapshot: () => ({ steps: 0, injected: 0, skipped: 0, repeats: 0, injectSkips: {}, lastReason: '', updatedAt: '' }),
  });
  const created = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers`)!(
    makePost({ name: 'mock', baseURL: 'https://example.com/v1', apiKey: 'sk-abcdefgh1234', model: 'mock-model' }),
    created,
  );
  assert.equal(JSON.parse(created.out.body).ok, true);
  return { dir, server };
}

/** 按顺序返回多段 content；每次 fetch 计数。 */
function mockFetchSequence(contents: string[]) {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    const content = contents[Math.min(calls, contents.length - 1)];
    calls += 1;
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content } }] }),
    };
  }) as unknown as typeof fetch;
  return {
    calls: () => calls,
    restore: () => {
      globalThis.fetch = original;
    },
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

const SOURCE = '实现一个 Node.js 接口，GET /health 返回 {"ok":true}，带 5 秒超时。';

async function expandOnce(server: ReturnType<typeof makeWebServer>) {
  const res = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(
    makePost({ text: SOURCE, sourceText: SOURCE, constraintText: '', stage: 'expand' }),
    res,
  );
  return JSON.parse(res.out.body);
}

test('T-R01 形态窗口：60 秒口播 oral，Node 接口 5 秒超时 generic', async () => {
  const { deliverableWindow, detectDeliverableKind } = await import('../src/core/rewrite.js');
  assert.deepEqual(deliverableWindow(detectDeliverableKind('写一段 60 秒短视频口播，介绍便携榨汁杯。')), [180, 220]);
  assert.deepEqual(deliverableWindow(detectDeliverableKind(SOURCE)), [200, 600]);
  assert.deepEqual(deliverableWindow(detectDeliverableKind('写一个 120 秒倒计时脚本。')), [200, 600]);
  assert.deepEqual(deliverableWindow(detectDeliverableKind('写新品发布朋友圈文案。')), [150, 200]);
  assert.deepEqual(deliverableWindow(detectDeliverableKind('写给客户的道歉邮件。')), [200, 300]);
});

test('T-R02 b22 96 字：一次重试仍 96 → ok=false / failure=underMin / persisted=false，只有 2 次调用', async () => {
  const { dir, server } = await mountWithProvider('expand-r02');
  const mock = mockFetchSequence([genericSpec(96), genericSpec(96)]);
  try {
    const body = await expandOnce(server);
    assert.equal(body.expandHardening.kind, 'generic');
    assert.equal(body.expandHardening.minChars, 200);
    assert.equal(body.expandHardening.after, 96);
    assert.equal(body.expandHardening.underMin, true);
    assert.equal(body.ok, false);
    assert.equal(body.failure, 'underMin');
    assert.equal(body.persisted, false);
    assert.equal(body.underMinRetry.attempted, true);
    assert.equal(body.underMinRetry.firstHanzi, 96);
    assert.equal(body.underMinRetry.secondHanzi, 96);
    assert.equal(mock.calls(), 2, '只允许一次定向重试，不能出现第三次调用');
    assert.equal(existsSync(join(dir, RESULTS_FILE)), false, 'underMin 失败不得落盘为有效样本');
  } finally {
    mock.restore();
  }
});

test('T-R03 b22 第一次 96、重试 205 → ok=true / persisted=true，仍然只有 2 次调用', async () => {
  const { dir, server } = await mountWithProvider('expand-r03');
  const mock = mockFetchSequence([genericSpec(96), genericSpec(205)]);
  try {
    const body = await expandOnce(server);
    assert.equal(body.expandHardening.kind, 'generic');
    assert.equal(body.expandHardening.after, 205);
    assert.equal(body.expandHardening.underMin, false);
    assert.equal(body.ok, true);
    assert.equal(body.persisted, true);
    assert.equal(body.failure, null);
    assert.equal(body.underMinRetry, undefined);
    assert.equal(mock.calls(), 2, '只允许一次定向重试');
    assert.equal(existsSync(join(dir, RESULTS_FILE)), true);
  } finally {
    mock.restore();
  }
});
