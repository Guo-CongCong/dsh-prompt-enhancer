import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveConfig } from '../src/config.js';
import { mountPreviewRoute, PREVIEW_ROUTE_PREFIX } from '../src/host/preview-route.js';
import type { ResolvedConfig } from '../src/types.js';

const stats = {
  steps: 0,
  injected: 0,
  skipped: 0,
  repeats: 0,
  injectSkips: {},
  lastReason: 'byok-mock',
  updatedAt: '2026-12-02T00:00:00.000Z',
};

function config(fallback: 'template' | 'error' = 'template'): ResolvedConfig {
  return resolveConfig({
    profile: {
      defaultTier: 'standard',
      interaction: { mode: 'inject' },
      cloud: { enabled: true },
      channel: { fallback, ownKey: true },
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

type ExpectedProvider = 'profile' | 'local-template';
type FallbackPolicy = 'template' | 'error';

interface Case {
  /** 只写进证据的标签，不写完整 key */
  key: string;
  /** 测试里实际使用的 key；必须 ≥8 字符才能保存 */
  apiKey: string;
  httpStatus: number;
  contentType: string;
  body: string;
  expectedPrimary: string | null;
  expectedProvider: ExpectedProvider;
  expectedRetryable: boolean;
  expectedFetchCalls: number;
}

const CASES: Case[] = [
  {
    key: 'sk-test-200',
    apiKey: 'sk-test-200-000000000000',
    httpStatus: 200,
    contentType: 'application/json',
    body: '',
    expectedPrimary: null,
    expectedProvider: 'profile',
    expectedRetryable: false,
    expectedFetchCalls: 1,
  },
  {
    key: 'sk-test-401',
    apiKey: 'sk-test-401-000000000000',
    httpStatus: 401,
    contentType: 'application/json',
    body: '{"error":{"message":"Invalid API key","type":"invalid_request_error","code":"invalid_api_key"}}',
    expectedPrimary: 'auth',
    expectedProvider: 'local-template',
    expectedRetryable: false,
    expectedFetchCalls: 1,
  },
  {
    key: 'sk-test-402',
    apiKey: 'sk-test-402-000000000000',
    httpStatus: 402,
    contentType: 'application/json',
    body: '{"error":{"message":"Insufficient Balance","type":"insufficient_quota","code":"insufficient_balance"}}',
    expectedPrimary: 'balance',
    expectedProvider: 'local-template',
    expectedRetryable: false,
    expectedFetchCalls: 1,
  },
  {
    key: 'sk-test-429',
    apiKey: 'sk-test-429-000000000000',
    httpStatus: 429,
    contentType: 'application/json',
    body: '{"error":{"message":"Rate limit reached","type":"rate_limit_error","code":"rate_limit"}}',
    expectedPrimary: 'rate_limit',
    expectedProvider: 'local-template',
    expectedRetryable: true,
    expectedFetchCalls: 3,
  },
  {
    key: 'sk-test-404',
    apiKey: 'sk-test-404-000000000000',
    httpStatus: 404,
    contentType: 'application/json',
    body: '{"error":{"message":"Model Not Exist","type":"invalid_request_error","code":"model_not_found"}}',
    expectedPrimary: 'model_not_found',
    expectedProvider: 'local-template',
    expectedRetryable: false,
    expectedFetchCalls: 1,
  },
  {
    key: 'sk-test-html',
    apiKey: 'sk-test-html-000000000000',
    httpStatus: 404,
    contentType: 'text/html; charset=utf-8',
    body: '<!DOCTYPE html><html lang="zh"><body>控制台首页，不是 API</body></html>',
    expectedPrimary: 'not_api_endpoint',
    expectedProvider: 'local-template',
    expectedRetryable: false,
    expectedFetchCalls: 1,
  },
];

function mockFetch(c: Case) {
  if (c.httpStatus === 200) {
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({ choices: [{ message: { content: '来自 BYOK profile 的精简结果' } }] }),
    };
  }
  return {
    ok: false,
    status: c.httpStatus,
    headers: {
      get: (name: string) => (name.toLowerCase() === 'content-type' ? c.contentType : null),
    },
    text: async () => c.body,
  };
}

function expectedFor(c: Case, fallback: FallbackPolicy): { provider: 'profile' | 'local-template' | 'none'; ok: boolean } {
  if (fallback === 'error' && c.httpStatus !== 200) return { provider: 'none', ok: false };
  return { provider: c.expectedProvider, ok: true };
}

async function runCase(c: Case, fallback: FallbackPolicy): Promise<Record<string, unknown>> {
  const dir = mkdtempSync(join(tmpdir(), `pe-byok-${fallback}-${c.key}-`));
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(fallback),
    version: '0.53.0',
    snapshot: () => stats,
  });

  const created = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers`)!(
    makePost({
      name: `BYOK ${fallback} ${c.key}`,
      baseURL: 'https://api.deepseek.com',
      apiKey: c.apiKey,
      model: 'deepseek-chat',
    }),
    created,
  );
  const createdBody = JSON.parse(created.out.body);
  assert.equal(createdBody.ok, true, `保存 profile 失败：${created.out.body}`);

  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    return mockFetch(c);
  }) as unknown as typeof fetch;

  try {
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(
      makePost({ text: '写个爬虫，用 Python，带重试和日志' }),
      res,
    );
    const body = JSON.parse(res.out.body);
    const failurePrimary = body.failure?.primary ?? null;
    const text = typeof body.text === 'string' ? body.text : '';
    const expected = expectedFor(c, fallback);
    const fallbackVisible = (body.provider === 'local-template' || body.provider === 'none') && body.failure != null;
    return {
      key: c.key,
      fallbackPolicy: fallback,
      httpStatus: c.httpStatus,
      provider: body.provider ?? null,
      ok: body.ok === true,
      textLength: text.length,
      failurePrimary,
      retryable: c.expectedRetryable,
      fallbackVisible,
      fetchCalls,
      passed:
        body.provider === expected.provider &&
        (body.ok === true) === expected.ok &&
        failurePrimary === c.expectedPrimary &&
        fetchCalls === c.expectedFetchCalls &&
        fallbackVisible === (expected.provider === 'local-template' || expected.provider === 'none') &&
        (expected.provider === 'none' ? text.length === 0 : text.length > 0),
    };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test('BYOK 0.54/0.53：200/401/402/429/404/HTML404 × template/error 错误矩阵', async () => {
  const previousBudget = process.env.DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS;
  const previousBackoff = process.env.DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS;
  // 429 要真的走重试，但不让测试等 30s；只影响本进程的 QA 时间旋钮。
  process.env.DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS = '5000';
  process.env.DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS = '0';

  try {
    const rows: Array<Record<string, unknown>> = [];
    for (const c of CASES) rows.push(await runCase(c, 'template'));
    for (const c of CASES) rows.push(await runCase(c, 'error'));

    if (process.env.QA_WRITE_EVIDENCE === '1') {
      writeFileSync(
        join(process.cwd(), 'qa', 'byok-0.54-mock-errors.json'),
        `${JSON.stringify(
          {
            schemaVersion: 1,
            evidenceKind: 'mock',
            task: 'byok-error-matrix',
            generatedAt: new Date().toISOString(),
            provider: 'local-template+profile+none',
            model: 'deepseek-chat',
            externalStable: false,
            productionStable: false,
            note: 'mountPreviewRoute + mock fetch 的集成测试证据；覆盖 template / error 两种 fallbackPolicy，不启动宿主、不调用真实 key。',
            rows,
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
    }

    for (const row of rows) {
      const c = CASES.find((item) => item.key === row.key)!;
      const expected = expectedFor(c, row.fallbackPolicy as FallbackPolicy);
      const label = `${row.fallbackPolicy}/${c.key}`;
      assert.equal(row.httpStatus, c.httpStatus, `${label} httpStatus`);
      assert.equal(row.provider, expected.provider, `${label} provider`);
      assert.equal(row.ok, expected.ok, `${label} ok`);
      assert.equal(row.failurePrimary, c.expectedPrimary, `${label} failurePrimary`);
      assert.equal(
        row.fallbackVisible,
        expected.provider === 'local-template' || expected.provider === 'none',
        `${label} fallbackVisible`,
      );
      assert.equal(row.retryable, c.expectedRetryable, `${label} retryable`);
      assert.equal(row.fetchCalls, c.expectedFetchCalls, `${label} fetchCalls`);
      if (expected.provider === 'none') assert.equal(row.textLength, 0, `${label} 不得回模板正文`);
      else assert.ok(Number(row.textLength) > 0, `${label} 应有正文`);
    }

    // 契约：不允许「provider=local-template/none 但 failure=null」静默兜底。
    for (const row of rows) {
      if (row.provider === 'local-template' || row.provider === 'none') {
        assert.notEqual(row.failurePrimary, null, String(row.key));
      }
    }
  } finally {
    if (previousBudget === undefined) delete process.env.DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS;
    else process.env.DSH_PROMPT_ENHANCER_RETRY_BUDGET_MS = previousBudget;
    if (previousBackoff === undefined) delete process.env.DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS;
    else process.env.DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS = previousBackoff;
  }
});

test('fallbackPolicy=error：没有 active 配置的首次使用仍走模板', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-byok-error-no-active-'));
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config('error'),
    version: '0.53.0',
    snapshot: () => stats,
  });

  const res = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(
    makePost({ text: '写个爬虫，用 Python，带重试和日志' }),
    res,
  );
  const body = JSON.parse(res.out.body);
  assert.equal(body.ok, true, '无配置首次使用不能被 error 策略打空');
  assert.equal(body.provider, 'local-template');
  assert.ok(typeof body.text === 'string' && body.text.trim().length > 0);
  assert.ok(body.failure, '模板结果仍要带失败归因');
});
