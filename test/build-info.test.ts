import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveConfig } from '../src/config.js';
import { VERSION } from '../src/version.js';
import { buildFingerprint, readBuildInfo, resetBuildInfoCache } from '../src/core/build-info.js';
import { mountPreviewRoute, PREVIEW_ROUTE_PREFIX } from '../src/host/preview-route.js';
import { RESULTS_FILE } from '../src/host/results-store.js';
import type { ResolvedConfig } from '../src/types.js';

// dist/test/build-info.test.js → 仓库根
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

function config(ownKey = false): ResolvedConfig {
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

function makePost(payload: unknown, path: string) {
  const stream = Readable.from([Buffer.from(JSON.stringify(payload), 'utf8')]);
  return Object.assign(stream, { method: 'POST', url: path });
}

function mount(version = VERSION, ownKey = false) {
  const dir = mkdtempSync(join(tmpdir(), 'pe-build-info-'));
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = dir;
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(ownKey),
    version,
    snapshot: () => ({ steps: 0, injected: 0, skipped: 0, repeats: 0, injectSkips: {}, lastReason: '', updatedAt: '' }),
  });
  return { dir, server };
}

async function mountWithProvider(name: string) {
  const mounted = mount(VERSION, true);
  const created = makeRes();
  await mounted.server.routes.get(`${PREVIEW_ROUTE_PREFIX}/providers`)!(
    makePost({ name: 'mock', baseURL: 'https://example.com/v1', apiKey: 'sk-abcdefgh1234', model: 'mock-model' }, `${PREVIEW_ROUTE_PREFIX}/providers`),
    created,
  );
  assert.equal((JSON.parse(created.out.body) as { ok: boolean }).ok, true);
  return mounted;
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

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

test(`版本一致：package.json、src/version.ts 与构建产物都写 ${VERSION}`, () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string };
  assert.match(VERSION, /^\d+\.\d+\.\d+$/);
  assert.equal(pkg.version, VERSION);
});

test('构建指纹：dist/build-info.json 存在且字段自洽，buildVersion 格式可解析', () => {
  const file = join(ROOT, 'dist', 'build-info.json');
  assert.equal(existsSync(file), true, 'dist/build-info.json 缺失：build 脚本没跑到 write-build-info');
  const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  assert.equal(raw.schemaVersion, 1);
  assert.equal(raw.version, VERSION);
  assert.match(String(raw.buildVersion), new RegExp(`^${escapeRegExp(VERSION)}\\+[0-9a-f]{7}(-dirty)?$`));
  assert.match(String(raw.gitSha), /^[0-9a-f]{7}$/);
  assert.equal(typeof raw.dirty, 'boolean');
  assert.equal(typeof raw.builtAt, 'string');
  assert.ok(String(raw.builtAt).length > 0);
  // buildVersion 的脏标记必须与 dirty 字段一致，避免两处口径打架
  const expectsDirty = String(raw.buildVersion).endsWith('-dirty');
  assert.equal(expectsDirty, raw.dirty === true);
  assert.equal(String(raw.buildVersion), `${String(raw.version)}+${String(raw.gitSha)}${raw.dirty === true ? '-dirty' : ''}`);

  resetBuildInfoCache();
  const runtime = readBuildInfo();
  assert.equal(runtime.buildVersion, raw.buildVersion);
  assert.equal(runtime.gitSha, raw.gitSha);
  assert.equal(runtime.version, raw.version);
  const fp = buildFingerprint();
  assert.deepEqual(Object.keys(fp).sort(), ['buildVersion', 'builtAt', 'dirty', 'gitSha', 'version'].sort());
});

test('/state 暴露 buildVersion/gitSha/builtAt/dirty，且与构建产物一致', async () => {
  const { server } = mount();
  const res = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/state`)!({ method: 'GET', url: `${PREVIEW_ROUTE_PREFIX}/state` }, res);
  const body = JSON.parse(res.out.body) as Record<string, any>;
  assert.equal(body.ok, true);
  assert.equal(body.version, VERSION);
  const fp = buildFingerprint();
  assert.equal(body.buildVersion, fp.buildVersion);
  assert.equal(body.gitSha, fp.gitSha);
  assert.equal(body.builtAt, fp.builtAt);
  assert.equal(body.dirty, fp.dirty);
  assert.deepEqual(body.build, fp);
});

test('/rewrite 响应与落盘 timings 都带同一份 buildVersion', async () => {
  // 正文补到 200 字以上，确保 expand 通过形态下限后真的落盘，timings 才有得核对
  const content =
    '本周进展：完成登录重构\n' +
    '字'.repeat(80) +
    '\n风险：接口联调延迟\n' +
    '字'.repeat(80) +
    '\n下周计划：上线灰度\n' +
    '字'.repeat(80);
  const { dir, server } = await mountWithProvider('build-info');
  const restore = mockFetch(content);
  try {
    const res = makeRes();
    await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(
      makePost(
        {
          stage: 'expand',
          text: '帮我写一份本周周报，按「本周进展 / 风险 / 下周计划」三段。',
          sourceText: '帮我写一份本周周报，按「本周进展 / 风险 / 下周计划」三段。',
        },
        `${PREVIEW_ROUTE_PREFIX}/rewrite`,
      ),
      res,
    );
    const body = JSON.parse(res.out.body) as Record<string, any>;
    const fp = buildFingerprint();
    assert.equal(body.provider, 'profile');
    assert.equal(body.build.buildVersion, fp.buildVersion);
    assert.equal(body.build.version, fp.version);
    assert.equal(body.build.gitSha, fp.gitSha);
    assert.equal(body.build.dirty, fp.dirty);

    const lines = readFileSync(join(dir, RESULTS_FILE), 'utf8').trim().split('\n').filter(Boolean);
    assert.ok(lines.length > 0, 'expand 应落盘一条结果用于核对 timings');
    const last = JSON.parse(lines[lines.length - 1]) as { timings?: { buildVersion?: string; version?: string } };
    assert.equal(last.timings?.buildVersion, fp.buildVersion);
    assert.equal(last.timings?.version, VERSION);
  } finally {
    restore();
  }
});
