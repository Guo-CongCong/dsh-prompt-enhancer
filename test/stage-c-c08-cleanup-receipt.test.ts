import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { resolveConfig } from '../src/config.js';
import { computeAccessPolicy } from '../src/core/access-policy.js';
import { CLEANUP_LAYERS } from '../src/core/retention.js';
import { CleanupEpochDraftCache, CloudCache } from '../src/runtime/cache.js';
import { mountPreviewRoute, PREVIEW_ROUTE_PREFIX } from '../src/host/preview-route.js';
import { mountRealHost } from '../src/host/real-host.js';
import { appendResult } from '../src/host/results-store.js';
import { createPromptEnhancer } from '../src/plugin.js';
import { SAMPLE_DEBUG, SAMPLE_WRITING } from './helpers.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLIENT_PATH = join(ROOT, 'client', 'index.js');
const STATS = { steps: 0, injected: 0, skipped: 0, repeats: 0, injectSkips: {}, lastReason: '', updatedAt: '' };
const SECRET = 'sk-c08sentinel123456789';
const TEXT_SENTINEL = 'C08-PRIVATE-TEXT-SENTINEL';
const PROJECT_A = 'aaaaaaaaaaaaaaaa';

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

function makeReq(method: string, url: string, payload?: unknown) {
  if (payload === undefined) return { method, url };
  return Object.assign(Readable.from([Buffer.from(JSON.stringify(payload), 'utf8')]), { method, url });
}

async function readResponse(res: ReturnType<typeof makeRes>) {
  const raw = res.out.body;
  let body: any = {};
  try {
    body = raw.trim().length > 0 ? JSON.parse(raw) : {};
  } catch {
    body = {};
  }
  return { status: res.out.status, raw, body };
}

async function call(
  server: ReturnType<typeof makeWebServer>,
  method: string,
  path: string,
  payload?: unknown,
): Promise<{ status: number; raw: string; body: any }> {
  const url = `${PREVIEW_ROUTE_PREFIX}${path}`;
  const handler = findHandler(server, url);
  assert.ok(handler, `route not mounted: ${method} ${url}`);
  const res = makeRes();
  await handler(makeReq(method, url, payload), res);
  return readResponse(res);
}

interface RouteEnv {
  server: ReturnType<typeof makeWebServer>;
  config: ReturnType<typeof resolveConfig>;
  dir: string;
  deps: Record<string, any>;
  cleanupFaults: Array<{ layer: string; code: string }>;
  cleanup: () => void;
}

function mountRoute(options: {
  stateDir?: string;
  profile?: Record<string, unknown>;
  llm?: { complete: (input: Record<string, unknown>) => Promise<unknown> };
  login?: { mode?: string };
} = {}): RouteEnv {
  const dir = options.stateDir ?? mkdtempSync(join(tmpdir(), 'pe-c08-route-'));
  const owned = !options.stateDir;
  const previousState = process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const config = resolveConfig({
    profile: (options.profile ?? {
      interaction: { mode: 'auto' },
      cloud: { enabled: true, retry: 0 },
      channel: { hostModel: true },
      telemetry: { enabled: true },
      persistence: { enabled: true },
    }) as never,
  });
  const server = makeWebServer();
  const cleanupFaults: Array<{ layer: string; code: string }> = [];
  const deps: Record<string, any> = {
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config,
    stateDir: dir,
    snapshot: () => STATS,
    invalidateCaches: () => {},
    cleanupFaults,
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
        revision: 1,
        providerFingerprint: 'host:true|own:false',
      }),
  };
  if (options.llm) deps.llm = options.llm;
  Object.defineProperty(deps, 'projectId', { enumerable: true, configurable: true, get: () => PROJECT_A });
  const report = mountPreviewRoute(deps as never);
  assert.equal(report.mounted, true);
  return {
    server,
    config,
    dir,
    deps,
    cleanupFaults,
    cleanup: () => {
      report.dispose?.();
      if (previousState === undefined) delete process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
      else process.env.DSH_PROMPT_ENHANCER_STATE_DIR = previousState;
      if (owned) rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeEventHost(options: { webServer?: unknown; llm?: unknown } = {}) {
  const listeners = new Map<string, (...args: any[]) => any>();
  const commands = new Map<string, unknown>();
  const ctx = {
    get(name: string) {
      if (name === 'webServer') return options.webServer;
      if (name === 'llm') return options.llm;
      if (name === 'commands') {
        return {
          register(definition: { name: string }) {
            commands.set(definition.name, definition);
            return () => commands.delete(definition.name);
          },
        };
      }
      return undefined;
    },
    on(event: string, fn: (...args: any[]) => any) {
      listeners.set(event, fn);
      return () => listeners.delete(event);
    },
  };
  return { ctx, listeners, commands };
}

function deferred<T>() {
  let resolveFn!: (value: T) => void;
  let rejectFn!: (reason?: unknown) => void;
  let settled = false;
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = (value) => {
      settled = true;
      resolve(value);
    };
    rejectFn = (reason) => {
      settled = true;
      reject(reason);
    };
  });
  return {
    promise,
    resolve: (value: T) => resolveFn(value),
    reject: (reason?: unknown) => rejectFn(reason),
    get settled() {
      return settled;
    },
  };
}

async function waitFor(predicate: () => boolean, label: string, loops = 200): Promise<void> {
  for (let i = 0; i < loops; i += 1) {
    if (predicate()) return;
    await new Promise((resolveTick) => setTimeout(resolveTick, 2));
  }
  assert.fail(`timeout waiting for ${label}`);
}

function seedTextFiles(dir: string) {
  appendResult(dir, {
    id: 'rw-c08-1',
    at: new Date().toISOString(),
    stage: 'expand',
    provider: 'host-llm',
    model: 'stub',
    durationMs: 1,
    text: `${TEXT_SENTINEL} result`,
    intent: 'code_change',
    projectId: PROJECT_A,
    sessionId: 'sess-c08',
    questions: [],
    assumptions: [],
    fallbackHint: null,
  });
  writeFileSync(join(dir, 'feedback.jsonl'), `${JSON.stringify({ verdict: 'up', at: new Date().toISOString() })}\n`, 'utf8');
  writeFileSync(join(dir, 'audit.jsonl'), `${JSON.stringify({ event: 'audit', text: TEXT_SENTINEL })}\n`, 'utf8');
  writeFileSync(join(dir, 'idempotency.json'), JSON.stringify({ entries: [{ key: 'k1', text: TEXT_SENTINEL }] }), 'utf8');
  for (const file of [
    'stats.json',
    'client-probe.json',
    'model-health.json',
    'mount.json',
    'real-host-error.json',
    'apply-error.json',
  ]) {
    writeFileSync(join(dir, file), JSON.stringify({ sentinel: TEXT_SENTINEL, file }), 'utf8');
  }
  const preserved: Record<string, string> = {
    'providers.json': JSON.stringify({ activeId: 'p1', items: [{ apiKey: SECRET, baseURL: 'https://kept.example/v1' }] }),
    'secret.key': SECRET,
    'user-config.json': JSON.stringify({ style: 'sections', sentinel: TEXT_SENTINEL }),
    'other-tool.txt': `other-tool ${TEXT_SENTINEL}`,
  };
  for (const [name, body] of Object.entries(preserved)) writeFileSync(join(dir, name), body, 'utf8');
  return preserved;
}

function layerById(receipt: any, id: string) {
  return Array.isArray(receipt?.layers) ? receipt.layers.find((layer: any) => layer.id === id) : undefined;
}

test('C08 ① 清理预览与非法确认拒绝且 0 清理；DELETE /results 仍只删 results.jsonl', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-c08-preview-'));
  const env = mountRoute({ stateDir: dir });
  try {
    const preserved = seedTextFiles(dir);
    const beforeFiles = ['results.jsonl', 'feedback.jsonl', 'audit.jsonl', 'idempotency.json', 'providers.json', 'secret.key', 'user-config.json'];
    for (const file of beforeFiles) assert.equal(existsSync(join(dir, file)), true, `seed ${file}`);

    const preview = await call(env.server, 'GET', '/cleanup');
    assert.equal(preview.status, 200);
    assert.equal(preview.body.ok, true);
    assert.equal(preview.body.scope, 'all_text');
    assert.equal(preview.body.cleanupEpoch, 0);
    assert.deepEqual(preview.body.preserved, ['serviceConfig', 'host']);
    assert.deepEqual(
      preview.body.layers.map((layer: any) => layer.id),
      CLEANUP_LAYERS.map((layer) => layer.id),
    );
    const previewService = preview.body.layers.find((layer: any) => layer.id === 'serviceConfig');
    const previewHost = preview.body.layers.find((layer: any) => layer.id === 'host');
    const previewClient = preview.body.layers.find((layer: any) => layer.id === 'client.versions');
    assert.equal(previewService.willClear, false);
    assert.equal(previewService.reason, 'service_config_kept');
    assert.equal(previewHost.willClear, false);
    assert.equal(previewHost.reason, 'host_owned');
    assert.equal(previewClient.willClear, true);
    assert.equal(preview.raw.includes(SECRET), false, '预览不得泄露密钥');
    assert.equal(preview.raw.includes(TEXT_SENTINEL), false, '预览不得泄露正文');
    assert.equal(preview.raw.includes(dir), false, '预览不得泄露绝对路径');
    assert.equal(preview.raw.includes(dir.replace(/\\/g, '/')), false);

    for (const [payload, field] of [
      [{}, 'scope'],
      [{ scope: 'results_only', confirm: true }, 'scope'],
      [{ scope: 'all_text' }, 'confirm'],
      [{ scope: 'all_text', confirm: 'yes' }, 'confirm'],
      [{ scope: 'all_text', confirm: false }, 'confirm'],
    ] as const) {
      const rejected = await call(env.server, 'POST', '/cleanup', payload);
      assert.equal(rejected.body.ok, false, JSON.stringify(payload));
      assert.equal(rejected.body.error, 'invalid_field');
      assert.equal(rejected.body.field, field);
      for (const file of beforeFiles) assert.equal(existsSync(join(dir, file)), true, `非法请求不得清理 ${file}`);
    }
    assert.equal(readFileSync(join(dir, 'providers.json'), 'utf8'), preserved['providers.json']);
    assert.equal(readFileSync(join(dir, 'secret.key'), 'utf8'), preserved['secret.key']);

    // DELETE /results 保持旧能力：只删 results.jsonl，不触碰其他层/配置哨兵
    const deleted = await call(env.server, 'DELETE', '/results');
    assert.equal(deleted.body.ok, true);
    assert.equal(deleted.body.cleared, true);
    assert.equal(existsSync(join(dir, 'results.jsonl')), false);
    for (const file of ['feedback.jsonl', 'audit.jsonl', 'idempotency.json', 'providers.json', 'secret.key', 'user-config.json', 'other-tool.txt']) {
      assert.equal(existsSync(join(dir, file)), true, `DELETE /results 不得触碰 ${file}`);
    }
  } finally {
    env.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C08 ② 全量清理成功：逐层 cleared/保留层 skipped、marker 单调、哨兵字节不变、0 模型/0 外连', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-c08-full-'));
  const cwd = mkdtempSync(join(tmpdir(), 'pe-c08-cwd-'));
  const server = makeWebServer();
  let llmCalls = 0;
  const llm = {
    complete: async () => {
      llmCalls += 1;
      return { text: `你是一名资深工程师。\n\n${SAMPLE_DEBUG}\n\n先给结论。` };
    },
  };
  const host = makeEventHost({ webServer: server, llm });
  const runtime = createPromptEnhancer({
    ctx: host.ctx as never,
    cwd,
    stateDir: dir,
    bindAbstractHost: false,
    llm,
    layers: {
      profile: {
        interaction: { mode: 'auto' },
        cloud: { enabled: true, retry: 0 },
        channel: { hostModel: true, ownKey: true },
        telemetry: { enabled: true },
        persistence: { enabled: true },
      },
    },
  });
  const report = mountRealHost({
    ctx: host.ctx as never,
    runtime,
    config: runtime.resolvedConfig,
    stateDir: dir,
    probeDir: dir,
    log: () => {},
  });
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error('c08 0 外连');
  }) as unknown as typeof fetch;
  try {
    assert.equal(report.preStep, true);
    const preserved = seedTextFiles(dir);
    const bytesBefore = Object.fromEntries(
      Object.keys(preserved).map((file) => [file, readFileSync(join(dir, file))]),
    );

    const submit = await runtime.submit({
      text: `${TEXT_SENTINEL} ${SAMPLE_DEBUG}`,
      sessionId: 'sess-c08',
      turnId: 'turn-c08-1',
      apply: true,
    });
    assert.equal(submit.applied, true);
    const preview = await call(server, 'POST', '/preview', { text: `${TEXT_SENTINEL} ${SAMPLE_WRITING}`, sessionId: 'sess-c08' });
    assert.equal(preview.body.ok, true);
    const rewrite = await call(server, 'POST', '/rewrite', {
      stage: 'refine',
      sourceText: '原始需求：实现订单导出功能',
      constraintText: `补充约束：保留分页与权限检查 ${TEXT_SENTINEL}`,
      text: '当前规格：分页与权限',
      sessionId: 'sess-c08',
      requestId: 'req-c08-seed',
      projectId: PROJECT_A,
    });
    assert.equal(rewrite.body.ok, true, JSON.stringify(rewrite.body).slice(0, 200));
    const feedback = await call(server, 'POST', '/feedback', { verdict: 'up', id: 'fb-c08', intent: 'code_change' });
    assert.equal(feedback.body.ok, true);
    assert.equal(llmCalls, 2, 'seed submit + rewrite 共 2 次 stub');
    const llmBeforeCleanup = llmCalls;
    const historyBefore = await call(server, 'GET', '/history?sessionId=sess-c08');
    assert.ok(historyBefore.body.items.length >= 1, '清理前 history 有内容');
    assert.equal((await call(server, 'GET', '/state?sessionId=sess-c08')).body.lastRewrite !== null, true);
    for (const file of ['results.jsonl', 'feedback.jsonl', 'audit.jsonl', 'idempotency.json']) {
      assert.equal(existsSync(join(dir, file)), true, `清理前存在 ${file}`);
    }

    const previewCleanup = await call(server, 'GET', '/cleanup');
    assert.equal(previewCleanup.body.ok, true);
    const receipt = await call(server, 'POST', '/cleanup', { scope: 'all_text', confirm: true });
    assert.equal(receipt.status, 200);
    assert.equal(receipt.body.ok, true, JSON.stringify(receipt.body).slice(0, 500));
    assert.equal(receipt.body.partial, false);
    assert.equal(receipt.body.scope, 'all_text');
    assert.equal(receipt.body.retryable, false);
    assert.equal(typeof receipt.body.cleanupEpoch, 'number');
    assert.ok(receipt.body.cleanupEpoch >= 1);
    assert.equal(typeof receipt.body.cleanedAt, 'string');
    assert.deepEqual(receipt.body.preserved, ['serviceConfig', 'host']);
    assert.deepEqual(receipt.body.summary, { cleared: 8, failed: 0, skipped: 3, kept: 2 });
    assert.deepEqual(
      receipt.body.layers.map((layer: any) => layer.id),
      CLEANUP_LAYERS.map((layer) => layer.id),
    );
    for (const id of ['results', 'history', 'session', 'cloudCache', 'idempotency', 'feedback', 'audit', 'diagnostics']) {
      const layer = layerById(receipt.body, id);
      assert.equal(layer?.status, 'cleared', id);
      assert.equal(layer?.retryable, false, id);
    }
    const clientLayer = layerById(receipt.body, 'client.versions');
    assert.equal(clientLayer.status, 'skipped');
    assert.equal(clientLayer.reason, 'client_side_clear_required');
    assert.equal(layerById(receipt.body, 'serviceConfig').status, 'skipped');
    assert.equal(layerById(receipt.body, 'serviceConfig').reason, 'service_config_kept');
    assert.equal(layerById(receipt.body, 'host').status, 'skipped');
    assert.equal(layerById(receipt.body, 'host').reason, 'host_owned');
    assert.equal(receipt.raw.includes(SECRET), false, '回执不得含密钥');
    assert.equal(receipt.raw.includes(TEXT_SENTINEL), false, '回执不得含正文');
    assert.equal(receipt.raw.includes(dir), false, '回执不得含绝对路径');

    // 各正文层为空/不存在
    for (const file of [
      'results.jsonl',
      'feedback.jsonl',
      'audit.jsonl',
      'idempotency.json',
      'stats.json',
      'client-probe.json',
      'model-health.json',
      'mount.json',
      'real-host-error.json',
      'apply-error.json',
    ]) {
      assert.equal(existsSync(join(dir, file)), false, `清理后应不存在 ${file}`);
    }
    assert.equal((await call(server, 'GET', '/results')).body.items.length, 0);
    assert.equal((await call(server, 'GET', '/history?sessionId=sess-c08')).body.items.length, 0);
    assert.equal((await call(server, 'GET', '/state?sessionId=sess-c08')).body.lastRewrite, null);
    assert.equal(runtime.lastSnapshot(), undefined);
    assert.equal(runtime.cloudCacheStats().size, 0);
    assert.equal(runtime.lastResult, undefined);
    assert.equal(llmCalls, llmBeforeCleanup, '清理不调用模型');
    assert.equal(fetchCalls, 0, '清理 0 外连');

    // marker 存在且 epoch 单调，GET /cleanup 返回当前 epoch
    const markerPath = join(dir, 'cleanup.json');
    assert.equal(existsSync(markerPath), true);
    const marker = JSON.parse(readFileSync(markerPath, 'utf8'));
    assert.equal(marker.version, 1);
    assert.equal(marker.cleanupEpoch, receipt.body.cleanupEpoch);
    assert.equal(typeof marker.cleanedAt, 'string');
    const afterPreview = await call(server, 'GET', '/cleanup');
    assert.equal(afterPreview.body.cleanupEpoch, receipt.body.cleanupEpoch);
    const second = await call(server, 'POST', '/cleanup', { scope: 'all_text', confirm: true });
    assert.equal(second.body.ok, true);
    assert.ok(second.body.cleanupEpoch > receipt.body.cleanupEpoch, 'epoch 单调递增');
    for (const id of ['results', 'feedback', 'audit', 'idempotency', 'diagnostics']) {
      const layer = layerById(second.body, id);
      assert.equal(layer.status, 'cleared', id);
      assert.equal(layer.removed, 0, `${id} 重清幂等 removed:0`);
    }

    // 服务配置/密钥/配置层/其他工具哨兵字节不变
    for (const file of Object.keys(preserved)) {
      const after = readFileSync(join(dir, file));
      assert.equal(Buffer.compare(after, bytesBefore[file]), 0, `${file} 字节不变`);
    }
    assert.equal(readFileSync(join(dir, 'secret.key'), 'utf8'), SECRET);
    assert.equal(fetchCalls, 0, '全流程 0 外连');
  } finally {
    globalThis.fetch = originalFetch;
    runtime.dispose();
    rmSync(dir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('C08 ③ 失败回执与重试：EACCES 可重试、EINVAL 不可重试、其余层继续、重试成功且旧层幂等', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-c08-fault-'));
  const env = mountRoute({ stateDir: dir });
  try {
    const preserved = seedTextFiles(dir);
    env.cleanupFaults.push({ layer: 'results', code: 'EACCES' }, { layer: 'feedback', code: 'EINVAL' });
    const first = await call(env.server, 'POST', '/cleanup', { scope: 'all_text', confirm: true });
    assert.equal(first.body.ok, false);
    assert.equal(first.body.partial, true);
    assert.equal(first.body.retryable, true);
    const resultsLayer = layerById(first.body, 'results');
    const feedbackLayer = layerById(first.body, 'feedback');
    assert.equal(resultsLayer.status, 'failed');
    assert.equal(resultsLayer.errorCode, 'EACCES');
    assert.equal(resultsLayer.retryable, true);
    assert.equal(feedbackLayer.status, 'failed');
    assert.equal(feedbackLayer.errorCode, 'EINVAL');
    assert.equal(feedbackLayer.retryable, false);
    assert.equal(layerById(first.body, 'history').status, 'cleared', '其余层继续清理');
    assert.equal(layerById(first.body, 'audit').status, 'cleared');
    assert.equal(layerById(first.body, 'idempotency').status, 'cleared');
    assert.equal(layerById(first.body, 'diagnostics').status, 'cleared');
    assert.deepEqual(first.body.summary, { cleared: 6, failed: 2, skipped: 3, kept: 2 });
    assert.equal(existsSync(join(dir, 'results.jsonl')), true, '失败层未被清理');
    assert.equal(existsSync(join(dir, 'feedback.jsonl')), true);
    assert.equal(existsSync(join(dir, 'audit.jsonl')), false);
    assert.equal(readFileSync(join(dir, 'providers.json'), 'utf8'), preserved['providers.json']);
    assert.equal(first.raw.includes(dir), false);
    assert.equal(first.raw.includes(TEXT_SENTINEL), false);

    env.cleanupFaults.length = 0;
    const second = await call(env.server, 'POST', '/cleanup', { scope: 'all_text', confirm: true });
    assert.equal(second.body.ok, true, JSON.stringify(second.body).slice(0, 400));
    assert.equal(second.body.partial, false);
    assert.equal(second.body.retryable, false);
    assert.equal(layerById(second.body, 'results').status, 'cleared');
    assert.equal(layerById(second.body, 'feedback').status, 'cleared');
    assert.ok(second.body.cleanupEpoch > first.body.cleanupEpoch, '重试 epoch 单调递增');
    for (const id of ['history', 'idempotency', 'audit', 'diagnostics']) {
      const layer = layerById(second.body, id);
      assert.equal(layer.status, 'cleared', id);
      assert.equal(layer.removed, 0, `${id} 已清层幂等`);
    }
    assert.equal(existsSync(join(dir, 'results.jsonl')), false);
    assert.equal(existsSync(join(dir, 'feedback.jsonl')), false);
    assert.deepEqual(second.body.summary, { cleared: 8, failed: 0, skipped: 3, kept: 2 });
  } finally {
    env.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C08 ③b marker 写失败直接 cleanup_epoch_failed 且不清任何层；移除故障后重试成功', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-c08-marker-'));
  const env = mountRoute({ stateDir: dir });
  try {
    seedTextFiles(dir);
    env.cleanupFaults.push({ layer: 'cleanupEpoch', code: 'EACCES' });
    const failed = await call(env.server, 'POST', '/cleanup', { scope: 'all_text', confirm: true });
    assert.equal(failed.body.ok, false);
    assert.equal(failed.body.partial, false);
    assert.equal(failed.body.error, 'cleanup_epoch_failed');
    assert.equal(failed.body.code, 'cleanup_epoch_failed');
    assert.equal(failed.body.layers.length, 1);
    assert.equal(failed.body.layers[0].id, 'cleanupEpoch');
    assert.equal(failed.body.layers[0].status, 'failed');
    assert.equal(failed.body.layers[0].retryable, true);
    assert.equal(failed.body.retryable, true);
    assert.equal(failed.body.cleanupEpoch, 0);
    for (const file of ['results.jsonl', 'feedback.jsonl', 'audit.jsonl', 'idempotency.json', 'providers.json']) {
      assert.equal(existsSync(join(dir, file)), true, `marker 失败不得清 ${file}`);
    }
    assert.equal(existsSync(join(dir, 'cleanup.json')), false);

    env.cleanupFaults.length = 0;
    const retried = await call(env.server, 'POST', '/cleanup', { scope: 'all_text', confirm: true });
    assert.equal(retried.body.ok, true);
    assert.ok(retried.body.cleanupEpoch >= 1);
    assert.equal(existsSync(join(dir, 'cleanup.json')), true);
    assert.equal(existsSync(join(dir, 'results.jsonl')), false);
    assert.equal(readFileSync(join(dir, 'providers.json'), 'utf8').includes(SECRET), true);
  } finally {
    env.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C08 ④ 迟到请求不复活：preview/constraints/feedback/applied/rewrite 清理后返回 cleanup_stale，新请求正常写入；重挂载 epoch 恢复', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-c08-stale-'));
  const firstLlm = deferred<{ text: string }>();
  let llmCalls = 0;
  let useDeferred = true;
  const llm = {
    complete: async () => {
      llmCalls += 1;
      if (useDeferred) return firstLlm.promise;
      return { text: `你是一名资深工程师。\n\n${SAMPLE_DEBUG}\n\n先给结论。` };
    },
  };
  const env = mountRoute({ stateDir: dir, llm });
  try {
    seedTextFiles(dir);
    // 1) 延迟 body 的入口：请求进入时已捕获旧 epoch，清理后才释放 body
    const startDelayed = (method: string, path: string, payload: unknown) => {
      const url = `${PREVIEW_ROUTE_PREFIX}${path}`;
      const handler = findHandler(env.server, url);
      assert.ok(handler, `route not mounted ${path}`);
      const stream = new PassThrough();
      (stream as any).method = method;
      (stream as any).url = url;
      const res = makeRes();
      const promise = Promise.resolve(handler(stream, res)).then(() => readResponse(res));
      return { stream, promise, release: () => stream.end(JSON.stringify(payload)) };
    };
    const pendingPreview = startDelayed('POST', '/preview', { text: `${TEXT_SENTINEL} preview`, sessionId: 'sess-stale' });
    const pendingConstraints = startDelayed('POST', '/constraints', { text: `${TEXT_SENTINEL} constraints`, sessionId: 'sess-stale' });
    const pendingFeedback = startDelayed('POST', '/feedback', { verdict: 'up', id: 'fb-stale' });
    const pendingApplied = startDelayed('POST', '/results/rw-c08-1/applied', { applied: true });
    // 2) 在途 rewrite：清理前进入，stub 尚未返回
    const pendingRewritePromise = call(env.server, 'POST', '/rewrite', {
      stage: 'refine',
      sourceText: '原始需求：实现订单导出功能',
      constraintText: `补充约束：保留分页与权限检查 ${TEXT_SENTINEL}`,
      text: '当前规格：分页与权限',
      sessionId: 'sess-stale',
      requestId: 'req-stale-inflight',
      projectId: PROJECT_A,
    });
    await waitFor(() => llmCalls === 1, 'in-flight rewrite enters stub');
    // 首次调用挂起时 release 调用方需要重新执行一次？stub 1 正在等待 deferred
    // 暂停：上面 waitFor 的 condition 在 llmCalls=1 时成立
    assert.equal(llmCalls, 1);

    const cleanup = await call(env.server, 'POST', '/cleanup', { scope: 'all_text', confirm: true });
    assert.equal(cleanup.body.ok, true);
    const epoch = cleanup.body.cleanupEpoch;
    assert.ok(epoch >= 1);

    // 清理后才放行延迟请求 body
    pendingPreview.release();
    pendingConstraints.release();
    pendingFeedback.release();
    pendingApplied.release();
    const [pPreview, pConstraints, pFeedback, pApplied] = await Promise.all([
      pendingPreview.promise,
      pendingConstraints.promise,
      pendingFeedback.promise,
      pendingApplied.promise,
    ]);
    assert.equal(pPreview.body.ok, true);
    assert.equal(pPreview.body.persisted, false);
    assert.equal(pPreview.body.persistSkipped, 'cleanup_stale');
    assert.equal(pConstraints.body.ok, true);
    assert.equal(pConstraints.body.persisted, false);
    assert.equal(pConstraints.body.persistSkipped, 'cleanup_stale');
    assert.equal(pConstraints.body.persistError, 'cleanup_stale');
    assert.equal(pFeedback.body.ok, true);
    assert.equal(pFeedback.body.skipped, true);
    assert.equal(pFeedback.body.persisted, false);
    assert.equal(pFeedback.body.persistSkipped, 'cleanup_stale');
    assert.equal(pApplied.body.ok, false);
    assert.equal(pApplied.body.error, 'cleanup_stale');
    assert.equal(pApplied.body.code, 'cleanup_stale');
    assert.equal(pApplied.body.persisted, false);
    assert.equal(pApplied.body.persistSkipped, 'cleanup_stale');

    // 3) 清理后才让在途 rewrite 的 stub 返回
    firstLlm.resolve({ text: `你是一名资深工程师。\n\n${TEXT_SENTINEL} ${SAMPLE_DEBUG}\n\n先给结论。` });
    const pRewrite = await pendingRewritePromise;
    assert.equal(pRewrite.body.ok, true, `rewrite body=${JSON.stringify(pRewrite.body).slice(0, 500)}`);
    assert.equal(pRewrite.body.persisted, false);
    assert.equal(pRewrite.body.persistSkipped, 'cleanup_stale');
    assert.equal(pRewrite.body.persistError, 'cleanup_stale');

    // 0 新增持久内容
    assert.equal(existsSync(join(dir, 'results.jsonl')), false, '迟到请求不复活 results');
    assert.equal(existsSync(join(dir, 'feedback.jsonl')), false, '迟到请求不复活 feedback');
    assert.equal(existsSync(join(dir, 'audit.jsonl')), false, '迟到请求不复活 audit');
    assert.equal(existsSync(join(dir, 'idempotency.json')), false, '迟到请求不复活 idempotency');
    assert.equal((await call(env.server, 'GET', '/history?sessionId=sess-stale')).body.items.length, 0);
    assert.equal((await call(env.server, 'GET', '/state?sessionId=sess-stale')).body.lastRewrite, null);
    assert.equal((await call(env.server, 'GET', '/results')).body.items.length, 0);

    // 4) 清理后新请求正常写入新 epoch
    useDeferred = false;
    const fresh = await call(env.server, 'POST', '/rewrite', {
      stage: 'refine',
      sourceText: '原始需求：实现订单导出功能',
      constraintText: '补充约束：保留分页与权限检查 fresh',
      text: '当前规格：分页与权限',
      sessionId: 'sess-fresh',
      requestId: 'req-fresh-after-cleanup',
      projectId: PROJECT_A,
    });
    assert.equal(fresh.body.ok, true, JSON.stringify(fresh.body).slice(0, 300));
    assert.equal(fresh.body.persisted, true);
    assert.equal(existsSync(join(dir, 'results.jsonl')), true, '新请求正常写 results');
    const freshResults = await call(env.server, 'GET', `/results?projectId=${PROJECT_A}&viewerSessionId=sess-fresh`);
    assert.equal(freshResults.body.ok, true);
    assert.equal(freshResults.body.items.length >= 1, true, '新请求结果可列出');
    assert.equal((await call(env.server, 'GET', '/state?sessionId=sess-fresh')).body.lastRewrite !== null, true);
    assert.equal((await call(env.server, 'GET', '/history?sessionId=sess-fresh')).body.items.length, 0, '历史不残留旧记录');
    assert.equal(llmCalls, 2);
  } finally {
    env.cleanup();
  }

  // 5) 重新挂载同一 stateDir：旧内容仍空、epoch 从 marker 恢复
  const marker = JSON.parse(readFileSync(join(dir, 'cleanup.json'), 'utf8'));
  const remounted = mountRoute({ stateDir: dir });
  try {
    const preview = await call(remounted.server, 'GET', '/cleanup');
    assert.equal(preview.body.cleanupEpoch, marker.cleanupEpoch, '重挂载恢复 marker epoch');
    const remountedResults = await call(remounted.server, 'GET', '/results');
    assert.equal(remountedResults.body.items.length, 1, '仅保留清理后新写入结果');
    assert.equal(JSON.stringify(remountedResults.body).includes(TEXT_SENTINEL), false, '重挂载后旧内容不复活');
    assert.equal((await call(remounted.server, 'GET', '/history?sessionId=sess-stale')).body.items.length, 0);
    assert.equal((await call(remounted.server, 'GET', '/history?sessionId=sess-fresh')).body.items.length, 0, '内存历史不跨挂载保留');
    assert.equal(existsSync(join(dir, 'feedback.jsonl')), false);
    assert.equal(existsSync(join(dir, 'audit.jsonl')), false);
    assert.equal(existsSync(join(dir, 'idempotency.json')), false);
  } finally {
    remounted.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C08 ④b 运行时在途 submit + CleanupEpochDraftCache 防回填：清理后返回不写 store/idem/audit/cache；重挂载 runtime 恢复 epoch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-c08-runtime-stale-'));
  const cwd = mkdtempSync(join(tmpdir(), 'pe-c08-runtime-cwd-'));
  const server = makeWebServer();
  const first = deferred<{ text: string }>();
  let llmCalls = 0;
  let deferFirst = true;
  const llm = {
    complete: async () => {
      llmCalls += 1;
      if (deferFirst) return first.promise;
      return { text: `你是一名资深工程师。\n\n${SAMPLE_DEBUG}\n\n先给结论。` };
    },
  };
  const host = makeEventHost({ webServer: server, llm });
  const runtime = createPromptEnhancer({
    ctx: host.ctx as never,
    cwd,
    stateDir: dir,
    bindAbstractHost: false,
    llm,
    layers: {
      profile: {
        interaction: { mode: 'auto' },
        cloud: { enabled: true, retry: 0 },
        channel: { hostModel: true },
        telemetry: { enabled: true },
        persistence: { enabled: true },
      },
    },
  });
  const report = mountRealHost({
    ctx: host.ctx as never,
    runtime,
    config: runtime.resolvedConfig,
    stateDir: dir,
    probeDir: dir,
    log: () => {},
  });
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error('c08 runtime 0 外连');
  }) as unknown as typeof fetch;
  let secondRuntime: ReturnType<typeof createPromptEnhancer> | undefined;
  let secondHost: ReturnType<typeof makeEventHost> | undefined;
  try {
    assert.equal(report.preStep, true);
    const inflight = runtime.submit({
      text: `${TEXT_SENTINEL} ${SAMPLE_DEBUG}`,
      sessionId: 'sess-runtime',
      turnId: 'turn-inflight',
      apply: true,
    });
    await waitFor(() => llmCalls === 1, 'runtime submit enters stub');
    const cleanup = await call(server, 'POST', '/cleanup', { scope: 'all_text', confirm: true });
    assert.equal(cleanup.body.ok, true);
    const epoch = cleanup.body.cleanupEpoch;
    assert.ok(epoch >= 1);
    const cacheBeforeRelease = runtime.cloudCacheStats();
    assert.equal(cacheBeforeRelease.size, 0);

    first.resolve({ text: `你是一名资深工程师。\n\n${SAMPLE_DEBUG}\n\n先给结论。` });
    const out = await inflight;
    assert.equal(out.result.persisted, false);
    assert.equal(out.result.persistSkipped, 'cleanup_stale');
    assert.equal(runtime.lastSnapshot(), undefined, 'stale submit 不写 SessionStore');
    assert.equal(runtime.lastResult, undefined);
    assert.equal(existsSync(join(dir, 'audit.jsonl')), false);
    assert.equal(existsSync(join(dir, 'idempotency.json')), false);
    assert.equal(existsSync(join(dir, 'results.jsonl')), false);
    assert.equal(runtime.cloudCacheStats().size, 0, '在途返回不复活缓存');
    assert.equal(runtime.cleanupEpoch, epoch);

    // 直接验证包装层：旧 epoch 实例 get 未命中 / set 跳过；新 epoch 实例正常写入
    const inner = new CloudCache();
    const oldWrapper = new CleanupEpochDraftCache(inner, () => epoch, epoch - 1);
    oldWrapper.set('k', { text: 'stale', skeleton: 'stale', changes: [], placeholders: [], source: 'cloud' }, {
      projectId: PROJECT_A,
      sessionId: 's',
    });
    assert.equal(inner.stats().size, 0);
    assert.equal(oldWrapper.get('k'), undefined);
    const newWrapper = new CleanupEpochDraftCache(inner, () => epoch, epoch);
    newWrapper.set('k', { text: 'fresh', skeleton: 'fresh', changes: [], placeholders: [], source: 'cloud' }, {
      projectId: PROJECT_A,
      sessionId: 's',
    });
    assert.equal(inner.stats().size, 1);
    assert.equal(oldWrapper.get('k'), undefined, '旧 epoch 包装不得命中新项');
    assert.equal(newWrapper.get('k')?.text, 'fresh');

    // 清理后新 submit 正常写入并恢复缓存
    deferFirst = false;
    const fresh = await runtime.submit({
      text: SAMPLE_DEBUG,
      sessionId: 'sess-runtime',
      turnId: 'turn-fresh',
      apply: true,
    });
    assert.equal(fresh.applied, true);
    assert.notEqual(fresh.result.persisted, false);
    assert.equal(fresh.result.persistSkipped, undefined);
    assert.ok(runtime.lastSnapshot(), '新请求写快照');
    assert.ok(runtime.cloudCacheStats().size >= 1, '新 epoch 缓存正常写入');
    assert.equal(llmCalls, 2);

    // 重新挂载 runtime 同一 stateDir：epoch 从 marker 恢复
    runtime.dispose();
    secondHost = makeEventHost();
    secondRuntime = createPromptEnhancer({
      ctx: secondHost.ctx as never,
      cwd,
      stateDir: dir,
      bindAbstractHost: false,
      llm,
      layers: {
        profile: {
          interaction: { mode: 'auto' },
          cloud: { enabled: true, retry: 0 },
          channel: { hostModel: true },
          telemetry: { enabled: true },
          persistence: { enabled: true },
        },
      },
    });
    assert.equal(secondRuntime.cleanupEpoch, epoch, '重启后 epoch 从 cleanup.json 恢复');
    assert.equal(secondRuntime.lastSnapshot(), undefined);
    assert.equal(secondRuntime.cloudCacheStats().size, 0);
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
    if (secondRuntime) secondRuntime.dispose();
    try {
      runtime.dispose();
    } catch {
      // 已释放时忽略
    }
    rmSync(dir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

function loadClientVm(localStorage: Record<string, any>) {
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
  assert.ok(captured, 'client bundle 已注册');
  const react = { createElement: (...args: unknown[]) => args };
  const client = captured.factory((name: string) => {
    if (name === 'react') return react;
    if (name === 'react-dom') return {};
    throw new Error(`unexpected client require: ${name}`);
  });
  const languages = new Map<string, Record<string, string>>();
  const ctx = {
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
  };
  client.apply(ctx);
  return { source, client, languages };
}

function fakeLocalStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  const failRemove = new Set<string>();
  let failLength = false;
  return {
    store,
    failRemove,
    get failLength() {
      return failLength;
    },
    set failLength(value: boolean) {
      failLength = value === true;
    },
    get length() {
      if (failLength) throw new Error('EACCES');
      return store.size;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
    removeItem(key: string) {
      if (failRemove.has(key)) throw new Error('EACCES');
      store.delete(key);
    },
  };
}

test('C08 ⑤ 客户端版本回退防复活（A-69）：无 clearedAt 兼容旧裸数组；有 clearedAt 拒读旧格式/旧 savedAt；清理写 clearedAt 且新写入可读', () => {
  const ls = fakeLocalStorage();
  const { client } = loadClientVm(ls);
  const helpers = client.__test!;
  assert.equal(typeof helpers.readRewriteVersions, 'function');
  assert.equal(typeof helpers.writeRewriteVersions, 'function');
  assert.equal(typeof helpers.clearClientRewriteVersions, 'function');
  assert.equal(typeof helpers.mergeClientCleanupReceipt, 'function');

  const oldItem = [{ text: '旧版本A', at: '2026-12-01T00:00:00.000Z' }];
  const newItem = [{ text: '新版本B', at: '2026-12-25T00:00:00.000Z' }];
  const texts = (projectId: string, trace = false, persistenceAllowed = true) => {
    const out = helpers.readRewriteVersions(projectId, trace, persistenceAllowed);
    return Array.from(out as any[]).map((item: any) => String(item.text));
  };

  // 1) 无 clearedAt：旧裸数组继续兼容读取；trace/关闭持久化早退
  ls.store.set('pe.rewriteVersions.projA', JSON.stringify(oldItem));
  assert.deepEqual(texts('projA'), ['旧版本A']);
  assert.equal(texts('projA', true, true).length, 0);
  assert.equal(texts('projA', false, false).length, 0);
  // 无 clearedAt 时写入升级为 v2 带 savedAt，且最多 5 条
  const sixItems = Array.from({ length: 6 }, (_, i) => ({ text: `v${i}`, at: new Date().toISOString() }));
  helpers.writeRewriteVersions('projWrite', sixItems, false, true);
  const written = JSON.parse(ls.store.get('pe.rewriteVersions.projWrite')!);
  assert.equal(written.v, 2);
  assert.equal(typeof written.savedAt, 'number');
  assert.equal(written.items.length, 5, '保持 list.slice(0,5)');
  assert.equal(texts('projWrite').length, 5);

  // 2) 清理：删除所有 pe.rewriteVersions.*，写 clearedAt，返回 cleared/removed
  ls.store.set('pe.rewriteVersions.projB', JSON.stringify([{ text: '另一项目旧版本' }]));
  const cleared = helpers.clearClientRewriteVersions(false, true);
  assert.equal(cleared.status, 'cleared');
  assert.equal(cleared.retryable, false);
  assert.ok(cleared.removed >= 2, '删除所有项目命名空间键');
  assert.equal([...ls.store.keys()].some((key) => key.startsWith('pe.rewriteVersions.')), false);
  const clearedAt = Number(ls.store.get('pe.rewriteVersionsClearedAt'));
  assert.ok(Number.isFinite(clearedAt) && clearedAt > 0);

  // 3) clearedAt 存在：裸数组/无 savedAt/旧 savedAt 拒读；旧标签页写回旧格式不复活
  ls.store.set('pe.rewriteVersions.projA', JSON.stringify(oldItem));
  assert.equal(texts('projA').length, 0, '裸数组拒读');
  ls.store.set('pe.rewriteVersions.projA', JSON.stringify({ v: 2, items: newItem }));
  assert.equal(texts('projA').length, 0, '缺 savedAt 拒读');
  ls.store.set('pe.rewriteVersions.projA', JSON.stringify({ v: 2, savedAt: clearedAt, items: newItem }));
  assert.equal(texts('projA').length, 0, 'savedAt == clearedAt 拒读');
  ls.store.set('pe.rewriteVersions.projA', JSON.stringify({ v: 2, savedAt: clearedAt - 1000, items: newItem }));
  assert.equal(texts('projA').length, 0, '旧 savedAt 拒读');
  ls.store.set('pe.rewriteVersions.projA', JSON.stringify({ v: 2, savedAt: clearedAt + 10, items: newItem }));
  assert.deepEqual(texts('projA'), ['新版本B']);

  // 4) 清理后新写入 savedAt = max(Date.now(), clearedAt+1) > clearedAt，可读
  helpers.writeRewriteVersions('projNew', newItem, false, true);
  const saved = JSON.parse(ls.store.get('pe.rewriteVersions.projNew')!);
  assert.equal(saved.v, 2);
  assert.ok(saved.savedAt > clearedAt, `savedAt=${saved.savedAt} > clearedAt=${clearedAt}`);
  assert.deepEqual(texts('projNew'), ['新版本B']);

  // 5) C4-fix-1 / A-70：trace 开启与 persistenceAllowed=false 下用户确认清理仍删净版本并写 clearedAt；
  //    失败（removeItem 或枚举异常）不得提前推进 clearedAt，移除故障重试后删净并写入。
  ls.store.set('pe.rewriteVersions.projTrace', JSON.stringify(oldItem));
  const beforeTraceClear = Number(ls.store.get('pe.rewriteVersionsClearedAt'));
  const traceCleared = helpers.clearClientRewriteVersions(true, true);
  assert.equal(traceCleared.status, 'cleared');
  assert.equal(traceCleared.retryable, false);
  assert.ok(traceCleared.removed >= 3, 'trace 开启时实际删除所有已存在版本键');
  assert.equal([...ls.store.keys()].some((key) => key.startsWith('pe.rewriteVersions.')), false);
  const afterTraceClearedAt = Number(ls.store.get('pe.rewriteVersionsClearedAt'));
  assert.ok(afterTraceClearedAt > beforeTraceClear, 'trace 清理后 clearedAt 推进');
  assert.equal(texts('projTrace', true, true).length, 0);
  assert.equal(texts('projTrace', false, true).length, 0, '关闭 trace 后旧裸数组不复活');

  ls.store.set('pe.rewriteVersions.projPersist', JSON.stringify([{ text: '关闭持久化旧版本' }]));
  const beforePersistClear = Number(ls.store.get('pe.rewriteVersionsClearedAt'));
  const persistCleared = helpers.clearClientRewriteVersions(false, false);
  assert.equal(persistCleared.status, 'cleared');
  assert.equal(persistCleared.retryable, false);
  assert.ok(persistCleared.removed >= 1);
  assert.equal([...ls.store.keys()].some((key) => key.startsWith('pe.rewriteVersions.')), false);
  const afterPersistClearedAt = Number(ls.store.get('pe.rewriteVersionsClearedAt'));
  assert.ok(afterPersistClearedAt > beforePersistClear);
  assert.equal(texts('projPersist', false, true).length, 0, '恢复持久化后旧版本不复活');

  // A-70：已有 clearedAt 时逐键失败不推进旧值，移除故障重试清掉剩余键并推进 clearedAt
  const previousClearedAtRaw = ls.store.get('pe.rewriteVersionsClearedAt')!;
  ls.store.set('pe.rewriteVersions.projFailA', JSON.stringify([{ text: '失败保留A' }]));
  ls.store.set('pe.rewriteVersions.projFailB', JSON.stringify([{ text: '失败保留B' }]));
  ls.failRemove.add('pe.rewriteVersions.projFailA');
  const failedClear = helpers.clearClientRewriteVersions(false, true);
  assert.equal(failedClear.status, 'failed');
  assert.equal(failedClear.errorCode, 'CLIENT_STORAGE_FAILED');
  assert.equal(failedClear.retryable, true);
  assert.equal(failedClear.removed, 1, '其余键继续删除并计数');
  assert.equal(ls.store.get('pe.rewriteVersionsClearedAt'), previousClearedAtRaw, '失败不推进 clearedAt');
  assert.equal(ls.store.has('pe.rewriteVersions.projFailA'), true);
  assert.equal(ls.store.has('pe.rewriteVersions.projFailB'), false);
  ls.failRemove.clear();
  const retryClear = helpers.clearClientRewriteVersions(false, true);
  assert.equal(retryClear.status, 'cleared');
  assert.equal(retryClear.retryable, false);
  assert.equal(retryClear.removed, 1);
  assert.equal([...ls.store.keys()].some((key) => key.startsWith('pe.rewriteVersions.')), false);
  const afterRetryClearedAt = Number(ls.store.get('pe.rewriteVersionsClearedAt'));
  assert.ok(afterRetryClearedAt > Number(previousClearedAtRaw));

  // A-70：原本无 clearedAt 时失败不写入，重试成功后再写入
  ls.store.delete('pe.rewriteVersionsClearedAt');
  ls.store.set('pe.rewriteVersions.projNoAtA', JSON.stringify(oldItem));
  ls.store.set('pe.rewriteVersions.projNoAtB', JSON.stringify(oldItem));
  ls.failRemove.add('pe.rewriteVersions.projNoAtA');
  const failedNoAt = helpers.clearClientRewriteVersions(true, true);
  assert.equal(failedNoAt.status, 'failed');
  assert.equal(failedNoAt.errorCode, 'CLIENT_STORAGE_FAILED');
  assert.equal(failedNoAt.retryable, true);
  assert.equal(failedNoAt.removed, 1);
  assert.equal(ls.store.has('pe.rewriteVersionsClearedAt'), false, '原本无 clearedAt 失败时仍不写');
  assert.equal(ls.store.has('pe.rewriteVersions.projNoAtA'), true);
  ls.failRemove.clear();
  const retryNoAt = helpers.clearClientRewriteVersions(true, true);
  assert.equal(retryNoAt.status, 'cleared');
  assert.equal(retryNoAt.removed, 1);
  assert.equal([...ls.store.keys()].some((key) => key.startsWith('pe.rewriteVersions.')), false);
  const noAtClearedAt = Number(ls.store.get('pe.rewriteVersionsClearedAt'));
  assert.ok(Number.isFinite(noAtClearedAt) && noAtClearedAt > 0);

  // localStorage 枚举/访问异常同样 failed/retryable:true 且不推进 clearedAt
  const enumBeforeClearedAtRaw = ls.store.get('pe.rewriteVersionsClearedAt')!;
  ls.store.set('pe.rewriteVersions.projEnum', JSON.stringify(oldItem));
  ls.failLength = true;
  const enumFailed = helpers.clearClientRewriteVersions(false, true);
  assert.equal(enumFailed.status, 'failed');
  assert.equal(enumFailed.errorCode, 'CLIENT_STORAGE_FAILED');
  assert.equal(enumFailed.retryable, true);
  assert.equal(enumFailed.removed, 0);
  assert.equal(ls.store.get('pe.rewriteVersionsClearedAt'), enumBeforeClearedAtRaw, '枚举异常不推进 clearedAt');
  assert.equal(ls.store.has('pe.rewriteVersions.projEnum'), true);
  ls.failLength = false;
  const enumRetry = helpers.clearClientRewriteVersions(false, true);
  assert.equal(enumRetry.status, 'cleared');
  assert.equal(enumRetry.removed, 1);
  assert.equal([...ls.store.keys()].some((key) => key.startsWith('pe.rewriteVersions.')), false);
  assert.ok(Number(ls.store.get('pe.rewriteVersionsClearedAt')) > Number(enumBeforeClearedAtRaw));

  // 清理后新写入仍按 A-69 {v:2,savedAt>clearedAt,items} 且最多 5 条可读
  const postClearClearedAt = Number(ls.store.get('pe.rewriteVersionsClearedAt'));
  helpers.writeRewriteVersions('projAfterAll', sixItems, false, true);
  const postSaved = JSON.parse(ls.store.get('pe.rewriteVersions.projAfterAll')!);
  assert.equal(postSaved.v, 2);
  assert.ok(postSaved.savedAt > postClearClearedAt, `savedAt=${postSaved.savedAt} > clearedAt=${postClearClearedAt}`);
  assert.equal(postSaved.items.length, 5, '保持 list.slice(0,5)');
  assert.equal(texts('projAfterAll').length, 5);
});

test('C08 ⑥ 界面/文案契约：清空记录保留、清除全部确认列范围与保留项、逐层回执、失败重试、部分失败不宣称全清、合并客户端层', () => {
  const ls = fakeLocalStorage();
  const { source, client, languages } = loadClientVm(ls);
  const zh = languages.get('zh')!;
  const en = languages.get('en')!;
  assert.equal(zh.clearResults, '清空记录');
  assert.equal(zh.cleanupAllText, '清除全部插件文本');
  assert.equal(en.cleanupAllText, 'Clear all plugin text');
  assert.ok(zh.cleanupPartialFailed.includes('未全部清空'));
  assert.ok(en.cleanupPartialFailed.includes('not everything was cleared'));
  assert.ok(zh.cleanupConfirmTitle.length > 0 && en.cleanupConfirmTitle.length > 0);
  assert.match(source, /function clearResultsNow\(\) \{[\s\S]*?fetch\(`\$\{API\}\/results`, \{ method: 'DELETE' \}\)/);
  assert.match(source, /function armCleanup\(\) \{[\s\S]*?fetch\(`\$\{API\}\/cleanup`/);
  assert.match(source, /function runCleanupNow\(\) \{[\s\S]*?JSON\.stringify\(\{ scope: 'all_text', confirm: true \}\)/);
  assert.match(source, /if \(cleanupBusy\) return;/);
  assert.match(source, /'data-pe-action': 'cleanup-all'/);
  assert.match(source, /'data-pe-cleanup-confirm': 'true'/);
  assert.match(source, /'data-pe-cleanup-scope': 'true'/);
  assert.match(source, /'data-pe-cleanup-preserved': 'true'/);
  assert.match(source, /'data-pe-cleanup-receipt': 'true'/);
  assert.match(source, /'data-pe-cleanup-layer': layer\.id/);
  assert.match(source, /'data-pe-cleanup-status': layer\.status/);
  assert.match(source, /'data-pe-action': 'cleanup-retry'/);
  assert.match(source, /if \(merged\.ok === true && merged\.partial !== true\) \{/);
  // C4-fix-1 / A-70 静态契约：clear 不再按 trace/persistence 早退，且仅全部键删除成功后才写 clearedAt
  assert.match(source, /function clearClientRewriteVersions\(trace, persistenceAllowed\) \{/);
  const clearStart = source.indexOf('function clearClientRewriteVersions(trace, persistenceAllowed) {');
  const clearEnd = source.indexOf('function cleanupLayerLabel', clearStart);
  assert.ok(clearStart > 0 && clearEnd > clearStart);
  const clearBlock = source.slice(clearStart, clearEnd);
  assert.equal(clearBlock.includes('trace === true || persistenceAllowed === false'), false, 'clear 不再早退');
  assert.equal(clearBlock.includes("status: 'skipped'"), false, 'clear 不再产生 skipped');
  assert.equal(clearBlock.includes('trace_or_persistence_disabled'), false, 'clear 不再产生 trace/persistence skipped reason');
  assert.match(clearBlock, /window\.localStorage\.removeItem\(key\)/);
  const failedKeysCheckIndex = clearBlock.indexOf('if (failedKeys > 0)');
  const clearedAtWriteIndex = clearBlock.indexOf('window.localStorage.setItem(REWRITE_VERSIONS_CLEARED_KEY');
  assert.ok(
    failedKeysCheckIndex > 0 && clearedAtWriteIndex > failedKeysCheckIndex,
    'A-70：仅全部键删除成功（failedKeys===0）后才写 clearedAt',
  );
  // runCleanupNow：客户端层 cleared 后立即清内存版本/undo；仅全成功分支关闭确认框并提示全清
  const runStart = source.indexOf('async function runCleanupNow() {');
  const runEnd = source.indexOf('function confirmRemove(', runStart);
  assert.ok(runStart > 0 && runEnd > runStart);
  const runBlock = source.slice(runStart, runEnd);
  const clientSyncIndex = runBlock.indexOf("if (clientOutcome.status === 'cleared') {");
  const fullBranchIndex = runBlock.indexOf('if (merged.ok === true && merged.partial !== true) {');
  assert.ok(clientSyncIndex > 0 && fullBranchIndex > clientSyncIndex, '客户端 cleared 同步清理先于全成功分支判断');
  const clientSyncBlock = runBlock.slice(clientSyncIndex, fullBranchIndex);
  assert.match(clientSyncBlock, /setVersions\(\[\]\);/);
  assert.match(clientSyncBlock, /clearVersionUndo\(\);/);
  const fullBranchEnd = runBlock.indexOf('} else {', fullBranchIndex);
  assert.ok(fullBranchEnd > fullBranchIndex);
  const fullBranch = runBlock.slice(fullBranchIndex, fullBranchEnd);
  const partialBranch = runBlock.slice(fullBranchEnd);
  assert.match(fullBranch, /setHistory\(\[\]\);/);
  assert.match(fullBranch, /setCleanupArmed\(false\);/);
  assert.match(fullBranch, /flash\(t\('cleanupDone'\)\);/);
  assert.equal(partialBranch.includes('setCleanupArmed(false)'), false, '部分失败不关闭确认框');
  assert.equal(partialBranch.includes("flash(t('cleanupDone'))"), false, '部分失败不提示全部清空');
  assert.match(partialBranch, /setCleanupError\(t\('cleanupPartialFailed'\)\);/);
  assert.match(source, /setHistory\(\[\]\);[\s\S]{0,300}setResults\(\[\]\);[\s\S]{0,400}clearVersionUndo\(\);/);
  assert.equal(zh.cleanupPreserved_serviceConfig.length > 0, true);
  assert.equal(en.cleanupPreserved_host.length > 0, true);
  assert.equal(zh.cleanupLayer_clientVersions.length > 0, true);
  assert.equal(en.cleanupLayer_clientVersions.length > 0, true);
  const helpers = client.__test!;
  assert.equal(helpers.cleanupLayerLabel((key: string) => zh[key] || key, 'client.versions', 'fallback'), zh.cleanupLayer_clientVersions);
  assert.equal(helpers.cleanupLayerLabel((key: string) => en[key] || key, 'serviceConfig', 'fallback'), en.cleanupLayer_serviceConfig);
  assert.equal(zh.cleanupStatus_cleared.length > 0, true);
  assert.equal(en.cleanupStatus_failed.length > 0, true);

  const serverReceipt = {
    ok: true,
    partial: false,
    scope: 'all_text',
    cleanupEpoch: 123,
    cleanedAt: new Date().toISOString(),
    layers: CLEANUP_LAYERS.map((layer) => ({
      id: layer.id,
      label: layer.label,
      owner: layer.owner,
      ...(layer.preserved || layer.owner === 'client'
        ? { status: 'skipped', retryable: false, reason: layer.reason }
        : { status: 'cleared', removed: 0, retryable: false }),
    })),
    summary: { cleared: 8, failed: 0, skipped: 3, kept: 2 },
    preserved: ['serviceConfig', 'host'],
    retryable: false,
  };
  const mergedCleared = helpers.mergeClientCleanupReceipt(serverReceipt, { status: 'cleared', removed: 2 });
  assert.equal(layerById(mergedCleared, 'client.versions').status, 'cleared');
  assert.equal(mergedCleared.ok, true);
  assert.equal(mergedCleared.partial, false);
  assert.deepEqual({ ...mergedCleared.summary }, { cleared: 9, failed: 0, skipped: 2, kept: 2 });
  const mergedFailed = helpers.mergeClientCleanupReceipt(serverReceipt, {
    status: 'failed',
    removed: 0,
    errorCode: 'CLIENT_STORAGE_FAILED',
    retryable: true,
  });
  assert.equal(layerById(mergedFailed, 'client.versions').status, 'failed');
  assert.equal(mergedFailed.ok, false);
  assert.equal(mergedFailed.partial, true);
  assert.equal(mergedFailed.retryable, true);
  assert.deepEqual({ ...mergedFailed.summary }, { cleared: 8, failed: 1, skipped: 2, kept: 2 });

  // C4-fix-1：trace 开启/persistenceAllowed=false 下清理后合并回执 client.versions 为 cleared，不再 skipped
  ls.store.set('pe.rewriteVersions.projTraceUi', JSON.stringify([{ text: '无痕旧版本' }]));
  const traceOutcome = helpers.clearClientRewriteVersions(true, true);
  assert.equal(traceOutcome.status, 'cleared');
  assert.equal([...ls.store.keys()].some((key) => key.startsWith('pe.rewriteVersions.')), false);
  assert.ok(Number(ls.store.get('pe.rewriteVersionsClearedAt')) > 0);
  const mergedTrace = helpers.mergeClientCleanupReceipt(serverReceipt, traceOutcome);
  assert.equal(layerById(mergedTrace, 'client.versions').status, 'cleared');
  assert.equal(mergedTrace.ok, true);
  assert.equal(mergedTrace.partial, false);
  assert.equal(mergedTrace.layers.some((layer: any) => layer.status === 'skipped' && layer.id === 'client.versions'), false);
  assert.deepEqual({ ...mergedTrace.summary }, { cleared: 9, failed: 0, skipped: 2, kept: 2 });

  ls.store.set('pe.rewriteVersions.projPersistUi', JSON.stringify([{ text: '关闭持久化旧版本' }]));
  const persistOutcome = helpers.clearClientRewriteVersions(false, false);
  assert.equal(persistOutcome.status, 'cleared');
  assert.equal([...ls.store.keys()].some((key) => key.startsWith('pe.rewriteVersions.')), false);
  const mergedPersistOff = helpers.mergeClientCleanupReceipt(serverReceipt, persistOutcome);
  assert.equal(layerById(mergedPersistOff, 'client.versions').status, 'cleared');
  assert.equal(mergedPersistOff.ok, true);
  assert.equal(mergedPersistOff.partial, false);
  assert.deepEqual({ ...mergedPersistOff.summary }, { cleared: 9, failed: 0, skipped: 2, kept: 2 });

  // 服务端部分失败 + 客户端 cleared：仍保持 partial/ok=false，不虚报全部清空
  const partialServerReceipt = {
    ...serverReceipt,
    ok: false,
    partial: true,
    retryable: true,
    layers: serverReceipt.layers.map((layer) =>
      layer.id === 'results'
        ? { ...layer, status: 'failed', errorCode: 'EACCES', retryable: true }
        : layer,
    ),
    summary: { cleared: 7, failed: 1, skipped: 3, kept: 2 },
  };
  const mergedPartial = helpers.mergeClientCleanupReceipt(partialServerReceipt, persistOutcome);
  assert.equal(layerById(mergedPartial, 'client.versions').status, 'cleared');
  assert.equal(mergedPartial.ok, false);
  assert.equal(mergedPartial.partial, true);
  assert.equal(mergedPartial.retryable, true);
  assert.deepEqual({ ...mergedPartial.summary }, { cleared: 8, failed: 1, skipped: 2, kept: 2 });
});

test('C08 ⑦ 清理期间/无痕/拒绝态边界：不调用模型、不外连、不撤销 trace/不改策略，层 id 与 C07 /retention 对齐', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error('c08 边界 0 外连');
  }) as unknown as typeof fetch;
  // 策略拒绝态（enabled=false）仍可读/清理；不改变 policy
  const dir = mkdtempSync(join(tmpdir(), 'pe-c08-deny-'));
  const env = mountRoute({
    stateDir: dir,
    profile: {
      enabled: false,
      cloud: { enabled: true },
      channel: { hostModel: true, ownKey: true },
      telemetry: { enabled: true },
      persistence: { enabled: true },
    },
  });
  try {
    seedTextFiles(dir);
    const traceOn = await call(env.server, 'POST', '/session/trace', { sessionId: 'win-c08-trace', trace: true });
    assert.equal(traceOn.body.ok, true);
    const beforePolicy = (await call(env.server, 'GET', '/state')).body.policy;
    assert.equal(beforePolicy.allowed, false);
    assert.equal(beforePolicy.reason, 'master_off');

    const preview = await call(env.server, 'GET', '/cleanup');
    assert.equal(preview.body.ok, true);
    const retention = await call(env.server, 'GET', '/retention');
    assert.equal(retention.body.ok, true);
    const retentionIds = retention.body.layers.map((layer: any) => layer.id);
    for (const id of ['results', 'history', 'session', 'cloudCache', 'idempotency', 'feedback', 'audit', 'diagnostics', 'client.versions', 'serviceConfig']) {
      assert.ok(retentionIds.includes(id), `C07 /retention 含层 ${id}`);
      assert.ok(preview.body.layers.some((layer: any) => layer.id === id), `/cleanup 含层 ${id}`);
    }
    // host 是外部保留项，cleanup 额外列出；cleanup.json 不是清理层
    assert.equal(preview.body.layers.some((layer: any) => layer.id === 'cleanup.json'), false);

    const receipt = await call(env.server, 'POST', '/cleanup', { scope: 'all_text', confirm: true });
    assert.equal(receipt.body.ok, true);
    const afterState = await call(env.server, 'GET', '/state');
    assert.deepEqual(afterState.body.policy, beforePolicy, '清理不修改策略');
    const traceAfter = await call(env.server, 'GET', '/state?sessionId=win-c08-trace');
    assert.equal(traceAfter.body.trace.enabled, true, '清理不撤销 trace');
    const tracedHistory = await call(env.server, 'GET', '/history?sessionId=win-c08-trace');
    assert.equal(tracedHistory.body.trace, true);
    assert.equal(fetchCalls, 0, '拒绝态清理 0 外连');
  } finally {
    globalThis.fetch = originalFetch;
    env.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});
