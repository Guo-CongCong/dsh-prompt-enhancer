import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveConfig } from '../src/config.js';
import { mountPreviewRoute, PREVIEW_ROUTE_PREFIX } from '../src/host/preview-route.js';
import { RESULTS_FILE } from '../src/host/results-store.js';
import { measureSpecLength } from '../src/core/rewrite.js';
import { schemaForScene } from '../src/core/spec-schema.js';

function config(ownKey = false) {
  return resolveConfig({
    profile: {
      defaultTier: 'standard',
      interaction: { mode: 'inject' },
      ...(ownKey ? { cloud: { enabled: true }, channel: { ownKey: true } } : {}),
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

function makePost(payload: unknown) {
  const stream = Readable.from([Buffer.from(JSON.stringify(payload), 'utf8')]);
  return Object.assign(stream, { method: 'POST', url: `${PREVIEW_ROUTE_PREFIX}/preview` });
}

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
    flushHeaders() {},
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
    .map((line) => JSON.parse(line) as { type: string; payload?: Record<string, unknown> });
}

async function mountWithProvider(name: string) {
  const dir = mkdtempSync(join(tmpdir(), `pe-${name}-`));
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (ctxName: string) => (ctxName === 'webServer' ? server : undefined) },
    config: config(true),
    version: '0.53.22',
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

function mockFetch(content: string) {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    json: async () => ({ choices: [{ message: { content } }] }),
  })) as unknown as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

function mockSse(content: string) {
  const original = globalThis.fetch;
  const encoder = new TextEncoder();
  const pieces = [
    `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`,
    'data: [DONE]\n\n',
  ];
  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'text/event-stream' },
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        for (const piece of pieces) controller.enqueue(encoder.encode(piece));
        controller.close();
      },
    }),
  })) as unknown as typeof fetch;
  return () => {
    globalThis.fetch = original;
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

test('T-I01 宿主出口：b10 显式小节 + 行内标题 → 拆分，落盘与响应同一文本', async () => {
  // 0.53.24：expand 必须达到形态下限才会落盘；这里保留行内标题结构，把正文补到 200 字以上。
  const content =
    '本周进展：完成登录重构\n' +
    '字'.repeat(80) +
    '\n风险：接口联调延迟\n' +
    '字'.repeat(80) +
    '\n下周计划：上线灰度\n' +
    '字'.repeat(80);
  const { dir, server } = await mountWithProvider('expand-i01');
  const restore = mockFetch(content);
  try {
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(
      makePost({
        text: '帮我写一份本周周报，按「本周进展 / 风险 / 下周计划」三段。',
        sourceText: '帮我写一份本周周报，按「本周进展 / 风险 / 下周计划」三段。',
        constraintText: '',
        stage: 'expand',
      }),
      res,
    );
    const body = JSON.parse(res.out.body);
    assert.equal(body.provider, 'profile');
    assert.deepEqual(body.expandHardening.sections, ['本周进展', '风险', '下周计划']);
    assert.match(body.text, /^本周进展\n/);
    assert.doesNotMatch(body.text, /本周进展：/);
    const lines = readFileSync(join(dir, RESULTS_FILE), 'utf8').trim().split('\n');
    const last = JSON.parse(lines[lines.length - 1]) as { text: string };
    assert.equal(last.text, body.text);
  } finally {
    restore();
  }
});

test('T-I02 宿主出口：700 字 → 裁到 600，trimmed=true，落盘裁剪后文本', async () => {
  const content = genericSpec(700);
  const { dir, server } = await mountWithProvider('expand-i02');
  const restore = mockFetch(content);
  try {
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(
      makePost({
        text: '做一个竞品价格监控工具',
        sourceText: '做一个竞品价格监控工具',
        constraintText: '',
        stage: 'expand',
      }),
      res,
    );
    const body = JSON.parse(res.out.body);
    assert.equal(body.provider, 'profile');
    assert.equal(body.expandHardening.trimmed, true);
    assert.ok(body.expandHardening.after <= 600, `after=${body.expandHardening.after}`);
    const lines = readFileSync(join(dir, RESULTS_FILE), 'utf8').trim().split('\n');
    const last = JSON.parse(lines[lines.length - 1]) as { text: string };
    assert.equal(last.text, body.text);
  } finally {
    restore();
  }
});

test('T-I03 宿主出口：constraintText-only 四段 → sections 从补充要求取', async () => {
  // 0.53.24：补到写作形态下限以上，避免本条被 underMin 二次失败影响。
  const content =
    '现象：缓存同时过期\n' +
    '字'.repeat(50) +
    '\n原因：热点 key 失效\n' +
    '字'.repeat(50) +
    '\n处理：互斥锁重建\n' +
    '字'.repeat(50) +
    '\n预防：随机过期时间\n' +
    '字'.repeat(50);
  const { server } = await mountWithProvider('expand-i03');
  const restore = mockFetch(content);
  try {
    const res = makeRes();
    const source = '给团队写一份 Redis 缓存击穿的处理说明。';
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(
      makePost({
        text: source,
        sourceText: source,
        constraintText: '按「现象 / 原因 / 处理 / 预防」四段；全文 300 字内。',
        stage: 'expand',
      }),
      res,
    );
    const body = JSON.parse(res.out.body);
    assert.deepEqual(body.expandHardening.sections, ['现象', '原因', '处理', '预防']);
    assert.match(body.text, /^现象\n/);
    assert.doesNotMatch(body.text, /现象：/);
  } finally {
    restore();
  }
});

test('T-I04 宿主出口：local-template 也走硬化，但不产生 profile 结论', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-expand-i04-'));
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (ctxName: string) => (ctxName === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.53.22',
    snapshot: () => ({ steps: 0, injected: 0, skipped: 0, repeats: 0, injectSkips: {}, lastReason: '', updatedAt: '' }),
  });
  const res = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(
    makePost({ text: '写个爬虫', sourceText: '写个爬虫', stage: 'expand' }),
    res,
  );
  const body = JSON.parse(res.out.body);
  assert.equal(body.provider, 'local-template');
  assert.ok(body.expandHardening, 'local-template 也应带硬化字段');
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'stable'), false);
});

test('T-I05 宿主出口：/rewrite/stream 的 done.payload.text 用硬化后文本', async () => {
  const content = '本周进展：完成登录重构\n风险：接口联调延迟\n下周计划：上线灰度';
  const { server } = await mountWithProvider('expand-i05');
  const restore = mockSse(content);
  try {
    const res = makeStreamRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite/stream`)!(
      makePost({
        text: '帮我写一份本周周报，按「本周进展 / 风险 / 下周计划」三段。',
        sourceText: '帮我写一份本周周报，按「本周进展 / 风险 / 下周计划」三段。',
        stage: 'expand',
      }),
      res,
    );
    const events = streamEvents(res);
    const done = events[events.length - 1];
    assert.equal(done?.type, 'done');
    const text = String(done?.payload?.text ?? '');
    assert.match(text, /^本周进展\n/);
    assert.doesNotMatch(text, /本周进展：/);
    assert.ok(done?.payload?.expandHardening, 'done 也应带 expandHardening');
  } finally {
    restore();
  }
});
