import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONFIG_SCHEMA_VERSION, loadConfigLayers, resolveConfig, type ConfigLayers } from '../src/config.js';
import { PREVIEW_ROUTE_PREFIX } from '../src/host/preview-route.js';
import { mountRealHost } from '../src/host/real-host.js';
import { createPromptEnhancer } from '../src/plugin.js';
import { SAMPLE_DEBUG, SAMPLE_WRITING } from './helpers.js';

const SECRET = 'sk-c10sentinel123456789';
const TEXT_SENTINEL = 'C10-PRIVATE-TEXT-SENTINEL';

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
): Promise<{ status: number; raw: string; body: any }> {
  const url = `${PREVIEW_ROUTE_PREFIX}${path}`;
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

function userMessage(id: string, text: string) {
  return { id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] };
}

function messageText(message: any): string {
  const content = Array.isArray(message?.content) ? message.content : [];
  return content.map((part: any) => String(part?.text ?? '')).join('');
}

function parseStream(raw: string): any[] {
  const events: any[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      // 忽略非 JSON 行
    }
  }
  return events;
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

interface ConfigFixture {
  home: string;
  cwd: string;
  userPath: string;
  managedPath: string;
  projectPath: string;
  files: Record<string, string>;
  profile?: Record<string, unknown>;
  cleanup: () => void;
}

function setupConfigFiles(options: {
  profile?: Record<string, unknown>;
  user?: Record<string, unknown> | string;
  project?: Record<string, unknown> | string;
  managed?: Record<string, unknown> | string;
}): ConfigFixture {
  const home = mkdtempSync(join(tmpdir(), 'pe-c10-home-'));
  const cwd = mkdtempSync(join(tmpdir(), 'pe-c10-cwd-'));
  mkdirSync(join(home, '.dsh'), { recursive: true });
  mkdirSync(join(cwd, '.dsh'), { recursive: true });
  const userPath = join(home, '.dsh', 'prompt-enhancer.json');
  const managedPath = join(home, '.dsh', 'prompt-enhancer.managed.json');
  const projectPath = join(cwd, '.dsh', 'prompt-enhancer.json');
  const write = (path: string, value: Record<string, unknown> | string | undefined) => {
    if (value === undefined) return;
    writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value, null, 2), 'utf8');
  };
  write(userPath, options.user);
  write(managedPath, options.managed);
  write(projectPath, options.project);
  const files: Record<string, string> = {};
  for (const path of [userPath, managedPath, projectPath]) {
    if (existsSync(path)) files[path] = readFileSync(path, 'utf8');
  }
  return {
    home,
    cwd,
    userPath,
    managedPath,
    projectPath,
    files,
    ...(options.profile ? { profile: options.profile } : {}),
    cleanup: () => {
      rmSync(home, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    },
  };
}

function loadLayersFromFixture(
  fixture: ConfigFixture,
  options: { profile?: Record<string, unknown> } = {},
): ConfigLayers {
  return loadConfigLayers({
    cwd: fixture.cwd,
    homeDir: fixture.home,
    profile: (options.profile ?? fixture.profile) as never,
    env: {
      DSH_PROMPT_ENHANCER_USER_CONFIG: fixture.userPath,
      DSH_PROMPT_ENHANCER_MANAGED_CONFIG: fixture.managedPath,
    } as NodeJS.ProcessEnv,
  });
}

interface Harness {
  runtime: ReturnType<typeof createPromptEnhancer>;
  server: ReturnType<typeof makeWebServer>;
  host: ReturnType<typeof makeEventHost>;
  report: ReturnType<typeof mountRealHost>;
  stateDir: string;
  llmCalls: () => number;
  cleanup: () => void;
}

function createHarness(options: {
  layers: ConfigLayers;
  cwd?: string;
  stateDir?: string;
  llmText?: string;
}): Harness {
  const stateDir = options.stateDir ?? mkdtempSync(join(tmpdir(), 'pe-c10-state-'));
  const ownedDir = !options.stateDir;
  const cwd = options.cwd ?? mkdtempSync(join(tmpdir(), 'pe-c10-run-cwd-'));
  const ownedCwd = !options.cwd;
  const server = makeWebServer();
  let llmCalls = 0;
  const llm = {
    complete: async () => {
      llmCalls += 1;
      return { text: options.llmText ?? `你是一名资深工程师。\n\n${SAMPLE_DEBUG}\n\n先给结论。` };
    },
  };
  const host = makeEventHost({ webServer: server, llm });
  const runtime = createPromptEnhancer({
    ctx: host.ctx as never,
    cwd,
    stateDir,
    bindAbstractHost: false,
    llm,
    layers: options.layers,
  });
  const report = mountRealHost({
    ctx: host.ctx as never,
    runtime,
    config: runtime.resolvedConfig,
    stateDir,
    probeDir: stateDir,
    log: () => {},
  });
  return {
    runtime,
    server,
    host,
    report,
    stateDir,
    llmCalls: () => llmCalls,
    cleanup: () => {
      runtime.dispose();
      if (ownedDir) rmSync(stateDir, { recursive: true, force: true });
      if (ownedCwd) rmSync(cwd, { recursive: true, force: true });
    },
  };
}

function withNoFetch<T>(fn: (counter: { calls: number }) => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  const counter = { calls: 0 };
  globalThis.fetch = (async () => {
    counter.calls += 1;
    throw new Error('C10 测试禁止真实外连');
  }) as unknown as typeof fetch;
  return fn(counter).finally(() => {
    globalThis.fetch = original;
  });
}

function preStepCall(host: ReturnType<typeof makeEventHost>, payload: any, messages: any[]) {
  const listener = host.listeners.get('agent/pre-step');
  assert.ok(listener, 'pre-step 监听已挂载');
  return listener(payload, async () => ({ kind: 'enter', messages })) as Promise<{ kind?: string; messages: any[] }>;
}

const SUCCESS_TEXT = '你是一名资深工程师。\n\n增强后的完整提示词，包含目标、约束、验收标准与交付步骤。\n\n先给结论。';

function allowLayers(): ConfigLayers {
  return {
    profile: {
      interaction: { mode: 'auto' },
      cloud: { enabled: true, retry: 0 },
      channel: { hostModel: true },
      telemetry: { enabled: true },
      persistence: { enabled: true },
    },
    managed: {
      configVersion: 2,
      enabled: true,
      cloud: { enabled: true },
      channel: { hostModel: true },
    },
  } as ConfigLayers;
}

function managedFutureLayers(): ConfigLayers {
  return {
    profile: {
      interaction: { mode: 'auto' },
      cloud: { enabled: true, retry: 0 },
      channel: { hostModel: true, ownKey: true, allowedProviders: ['all', 'direct'] },
      telemetry: { enabled: true },
      persistence: { enabled: true },
    },
    managed: {
      configVersion: 99,
      enabled: true,
      cloud: { enabled: true },
      channel: { hostModel: true, ownKey: true, allowedProviders: ['all', 'direct'] },
    },
  } as ConfigLayers;
}

test('C10 ① 四层旧版快照迁移：旧平面键/未知键不生效且记诊断、已知嵌套保留、cloud.enabled 不授予通道、全入口拒绝 0 模型、无磁盘回写', async () => {
  const fixture = setupConfigFiles({
    user: {
      configVersion: 1,
      maxOutputChars: 2222,
      style: 'sections',
      nestedUnknown: { leak: `${SECRET}-user` },
    },
    project: {
      configVersion: 1,
      inject: { coverage: 'all' },
      cloud: { routing: { code_change: 'slots' }, rewriteModel: 'stub-model' },
    },
    managed: {
      mode: 'inject',
      enabled: false,
      limits: { maxInputChars: 4444, maxOutputChars: 5555 },
      unknownManagedKey: `${SECRET}-managed`,
    },
  });
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error('C10 旧版迁移 0 外连');
  }) as unknown as typeof fetch;
  const layersWithProfile: ConfigLayers = loadLayersFromFixture(fixture, {
    profile: {
      mode: 'rewrite',
      maxInputChars: 1111,
      cloud: { enabled: true },
      unknownProfileKey: `${SECRET}-profile`,
    },
  });
  const resolved = resolveConfig(layersWithProfile);
  try {
    assert.equal(CONFIG_SCHEMA_VERSION, 2);
    assert.equal(resolved.diagnostics.schemaVersion, 2);
    // 已知嵌套值保留：managed 的 limits.maxInputChars 生效；旧平面键不生效
    assert.equal(resolved.values.maxInputChars, 4444);
    assert.equal(resolved.values.maxOutputChars, 5555);
    assert.equal(resolved.values.style, 'sections');
    assert.equal(resolved.values.injectCoverage, 'all');
    assert.equal(resolved.values.cloudRewriteModel, 'stub-model');
    assert.equal(resolved.values.cloudEnabled, true);
    // cloud.enabled:true 单独不授予任何通道许可
    assert.equal(resolved.values.channelHostModel, false);
    assert.equal(resolved.values.channelOwnKey, false);
    assert.deepEqual(resolved.values.channelAllowedProviders, []);
    assert.equal(resolved.values.enabled, false, 'managed enabled=false 生效');
    // 旧平面键在每层均记 legacy，且不生效
    const legacy = resolved.diagnostics.ignoredLegacyKeys;
    for (const [layer, key] of [
      ['profile', 'mode'],
      ['profile', 'maxInputChars'],
      ['user', 'maxOutputChars'],
      ['managed', 'mode'],
    ] as const) {
      assert.ok(legacy.some((item) => item.layer === layer && item.key === key), `${layer}:${key} legacy`);
    }
    // 未知键（含嵌套）不生效并记诊断，configVersion 不计 unknown
    const unknown = resolved.diagnostics.unknownKeys;
    for (const [layer, key] of [
      ['profile', 'unknownProfileKey'],
      ['user', 'nestedUnknown.leak'],
      ['managed', 'unknownManagedKey'],
    ] as const) {
      assert.ok(unknown.some((item) => item.layer === layer && item.key === key), `${layer}:${key} unknown`);
    }
    assert.equal(unknown.some((item) => item.key === 'configVersion'), false);
    assert.equal(unknown.some((item) => item.key.startsWith('inject.')), false, '已知 inject.coverage 不算 unknown');
    assert.equal(unknown.some((item) => item.key.startsWith('cloud.routing.')), false, '合法 routing 不算 unknown');
    // 四层 observedVersions / migratedLayers
    assert.equal(resolved.diagnostics.observedVersions.profile, null);
    assert.equal(resolved.diagnostics.observedVersions.user, 1);
    assert.equal(resolved.diagnostics.observedVersions.project, 1);
    assert.equal(resolved.diagnostics.observedVersions.managed, null);
    for (const layer of ['profile', 'user', 'project', 'managed'] as const) {
      assert.ok(resolved.diagnostics.migratedLayers.includes(layer), `${layer} migrated`);
    }
    assert.equal(resolved.diagnostics.unsupportedPolicy, false);
    assert.deepEqual(resolved.diagnostics.conflicts, []);
    assert.deepEqual(resolved.diagnostics.parseErrors, []);
    // 诊断不泄露值/密钥
    const diagText = JSON.stringify(resolved.diagnostics);
    assert.equal(diagText.includes(SECRET), false);
    assert.equal(diagText.includes('rewrite'), false, '旧平面键值不泄露');
    assert.equal(diagText.includes('1111'), false);

    // 无磁盘回写
    for (const [path, content] of Object.entries(fixture.files)) {
      assert.equal(readFileSync(path, 'utf8'), content, `${path} 不应回写`);
    }

    // 全入口拒绝 master_off、0 模型
    const harness = createHarness({ layers: layersWithProfile, cwd: fixture.cwd, llmText: SUCCESS_TEXT });
    try {
      assert.equal(harness.runtime.resolvedConfig.values.enabled, false);
      assert.equal(harness.runtime.effectivePolicy().reason, 'master_off');
      const preview = await call(harness.server, 'POST', '/preview', { text: SAMPLE_WRITING });
      const constraints = await call(harness.server, 'POST', '/constraints', { text: SAMPLE_WRITING });
      const rewrite = await call(harness.server, 'POST', '/rewrite', {
        stage: 'refine',
        sourceText: '原始需求',
        constraintText: '补充约束',
        text: SAMPLE_WRITING,
        sessionId: 's-c10-legacy',
        requestId: 'r-c10-legacy',
      });
      const stream = await call(harness.server, 'POST', '/rewrite/stream', {
        stage: 'refine',
        sourceText: '原始需求',
        constraintText: '补充约束',
        text: SAMPLE_WRITING,
        sessionId: 's-c10-legacy',
        requestId: 'r-c10-legacy-stream',
      });
      for (const [name, res] of [
        ['/preview', preview],
        ['/constraints', constraints],
        ['/rewrite', rewrite],
      ] as const) {
        assert.equal(res.body.ok, false, name);
        assert.equal(res.body.error, 'access_denied', name);
        assert.equal(res.body.reason, 'master_off', name);
      }
      const events = parseStream(stream.raw);
      assert.equal(events.length, 1);
      assert.equal(events[0].type, 'error');
      assert.equal(events[0].code, 'access_denied');
      assert.equal(events[0].reason, 'master_off');
      const msg = userMessage('u-c10-legacy', `${TEXT_SENTINEL} ${SAMPLE_WRITING}`);
      const stepped = await preStepCall(
        harness.host,
        { turn: 1, step: 1, sessionId: 'host-c10-legacy', messages: [msg] },
        [msg],
      );
      assert.equal(messageText(stepped.messages[0]), messageText(msg), 'pre-step 原消息不变');
      const submitted = await harness.runtime.submit({
        text: `${TEXT_SENTINEL} ${SAMPLE_WRITING}`,
        sessionId: 'host-c10-legacy-submit',
        turnId: 'turn-legacy',
        apply: true,
      });
      assert.equal(submitted.applied, false);
      assert.equal(submitted.text, `${TEXT_SENTINEL} ${SAMPLE_WRITING}`);
      assert.equal(submitted.result.reasonCode, 'disabled');
      assert.equal(harness.llmCalls(), 0);
      assert.equal(existsSync(join(harness.stateDir, 'results.jsonl')), false);
      assert.equal(existsSync(join(harness.stateDir, 'audit.jsonl')), false);
      assert.equal(existsSync(join(harness.stateDir, 'idempotency.json')), false);
      assert.equal(fetchCalls, 0);
    } finally {
      harness.cleanup();
    }
  } finally {
    globalThis.fetch = originalFetch;
    fixture.cleanup();
  }
});

test('C10 ② managed 冲突：低层放宽被 managed 覆盖，conflicts/lockedByPolicy 仅键名层名、同值不记冲突、值不泄露', () => {
  const layers: ConfigLayers = {
    profile: {
      cloud: { enabled: true },
      channel: { hostModel: true, ownKey: true, allowedProviders: ['all', 'direct'] },
    } as never,
    user: {
      configVersion: 2,
      cloud: { enabled: true },
      channel: { hostModel: true, ownKey: true, allowedProviders: ['direct'] },
      secretKey: SECRET,
    } as never,
    project: {
      configVersion: 2,
      cloud: { enabled: false },
      channel: { hostModel: false, ownKey: false, allowedProviders: [] },
    } as never,
    managed: {
      configVersion: 2,
      cloud: { enabled: false },
      channel: { hostModel: false, ownKey: false, allowedProviders: [] },
    } as never,
  };
  const resolved = resolveConfig(layers);
  assert.equal(resolved.values.cloudEnabled, false);
  assert.equal(resolved.values.channelHostModel, false);
  assert.equal(resolved.values.channelOwnKey, false);
  assert.deepEqual(resolved.values.channelAllowedProviders, []);
  for (const key of ['cloud.enabled', 'channel.hostModel', 'channel.ownKey', 'channel.allowedProviders']) {
    assert.ok(resolved.lockedByPolicy.includes(key), `lockedByPolicy ${key}`);
    assert.ok(resolved.diagnostics.lockedByPolicy.includes(key), `diagnostics.lockedByPolicy ${key}`);
  }
  const hasConflict = (layer: string, key: string) =>
    resolved.diagnostics.conflicts.some((item) => item.layer === layer && item.key === key);
  // profile/user 与 managed 不同 -> 记冲突；project 与 managed 同值 -> 不记冲突
  for (const key of ['cloud.enabled', 'channel.hostModel', 'channel.ownKey', 'channel.allowedProviders']) {
    assert.equal(hasConflict('profile', key), true, `profile ${key}`);
    assert.equal(hasConflict('user', key), true, `user ${key}`);
    assert.equal(hasConflict('project', key), false, `project 同值不记冲突 ${key}`);
    assert.equal(hasConflict('managed', key), false, 'managed 自身不记冲突');
  }
  for (const conflict of resolved.diagnostics.conflicts) {
    assert.deepEqual(Object.keys(conflict).sort(), ['key', 'layer']);
  }
  const diagText = JSON.stringify(resolved.diagnostics);
  assert.equal(diagText.includes(SECRET), false, '诊断不得含低层密钥值');
  assert.equal(diagText.includes('"all"'), false, '诊断不得含数组值');
  assert.equal(diagText.includes('"direct"'), false, '诊断不得含数组值');
  assert.equal(JSON.stringify(resolved.diagnostics.conflicts).includes('true'), false, '冲突项只含 layer/key');
});

test('C10 ③ 非 managed 未来/非法版本：整层忽略不扩权，不影响 managed 最高约束', () => {
  const resolved = resolveConfig({
    profile: {
      configVersion: 99,
      enabled: true,
      cloud: { enabled: true },
      channel: { hostModel: true, ownKey: true, allowedProviders: ['all'] },
      style: 'sections',
    } as never,
    user: {
      configVersion: -1,
      style: 'sections',
      cloud: { enabled: true },
      channel: { hostModel: true },
    } as never,
    project: {
      configVersion: 2.5,
      inject: { coverage: 'all' },
      cloud: { enabled: true },
    } as never,
    managed: {
      configVersion: 2,
      enabled: true,
      style: 'natural',
      cloud: { enabled: false },
      channel: { hostModel: false, ownKey: false, allowedProviders: [] },
    } as never,
  });
  assert.equal(resolved.values.enabled, true);
  assert.equal(resolved.values.style, 'natural', 'managed 有效');
  assert.equal(resolved.values.cloudEnabled, false);
  assert.equal(resolved.values.channelHostModel, false);
  assert.equal(resolved.values.channelOwnKey, false);
  assert.deepEqual(resolved.values.channelAllowedProviders, []);
  assert.equal(resolved.values.injectCoverage, 'standard', '非法版本 project 整层忽略');
  assert.deepEqual(resolved.diagnostics.unsupportedLayers, ['profile', 'user', 'project']);
  assert.equal(resolved.diagnostics.unsupportedPolicy, false);
  assert.equal(resolved.diagnostics.observedVersions.profile, 99);
  assert.equal(resolved.diagnostics.observedVersions.user, -1);
  assert.equal(resolved.diagnostics.observedVersions.project, 2.5);
  assert.equal(resolved.diagnostics.migratedLayers.includes('profile'), false);
  assert.equal(resolved.diagnostics.ignoredLegacyKeys.length, 0, '整层忽略不解析旧键');
  assert.equal(resolved.diagnostics.unknownKeys.length, 0);
  assert.equal(resolved.sources.style, 'managed');
  assert.equal(resolved.sources.cloudEnabled, 'managed');
});

test('C10 ④ managed 未来版本全局 fail-closed + 坏 JSON parseErrors：四 HTTP 入口 master_off、宿主原消息不变、0 模型/0 外连、诊断脱敏', async () => {
  const fixture = setupConfigFiles({
    profile: {
      interaction: { mode: 'auto' },
      cloud: { enabled: true, retry: 0 },
      channel: { hostModel: true, ownKey: true, allowedProviders: ['all'] },
      telemetry: { enabled: true },
      persistence: { enabled: true },
    },
    user: `{ not-json ${SECRET} ${TEXT_SENTINEL}`,
    project: { style: 'sections', limits: { maxInputChars: 3210 } },
    managed: {
      configVersion: 99,
      enabled: true,
      cloud: { enabled: true },
      channel: { hostModel: true, ownKey: true, allowedProviders: ['all', 'direct'] },
    },
  });
  const layers = loadLayersFromFixture(fixture);
  const resolved = resolveConfig(layers);
  assert.equal(resolved.diagnostics.unsupportedPolicy, true);
  assert.deepEqual(resolved.diagnostics.unsupportedLayers, ['managed']);
  assert.equal(resolved.values.enabled, false);
  assert.equal(resolved.values.cloudEnabled, false);
  assert.equal(resolved.values.channelHostModel, false);
  assert.equal(resolved.values.channelOwnKey, false);
  assert.deepEqual(resolved.values.channelAllowedProviders, []);
  assert.equal(resolved.sources.enabled, 'managed');
  assert.deepEqual(resolved.diagnostics.parseErrors, [{ layer: 'user', code: 'parse_error' }]);
  assert.equal(resolved.values.style, 'sections', '坏 JSON user 层忽略后仍读取 project');
  assert.equal(resolved.values.maxInputChars, 3210);
  const diagText = JSON.stringify(resolved.diagnostics);
  for (const forbidden of [SECRET, TEXT_SENTINEL, 'not-json', fixture.home, fixture.cwd, fixture.userPath]) {
    assert.equal(diagText.includes(forbidden), false, `诊断不得含 ${forbidden}`);
  }

  await withNoFetch(async (fetchCounter) => {
    const harness = createHarness({ layers, cwd: fixture.cwd, llmText: SUCCESS_TEXT });
    try {
      assert.equal(harness.runtime.resolvedConfig.diagnostics.unsupportedPolicy, true);
      assert.equal(harness.runtime.effectivePolicy().reason, 'master_off');
      const preview = await call(harness.server, 'POST', '/preview', { text: SAMPLE_WRITING });
      const constraints = await call(harness.server, 'POST', '/constraints', { text: SAMPLE_WRITING });
      const rewrite = await call(harness.server, 'POST', '/rewrite', {
        stage: 'refine',
        sourceText: '原始需求',
        constraintText: '补充约束',
        text: SAMPLE_WRITING,
        sessionId: 's-c10-future',
        requestId: 'r-c10-future',
      });
      const stream = await call(harness.server, 'POST', '/rewrite/stream', {
        stage: 'refine',
        sourceText: '原始需求',
        constraintText: '补充约束',
        text: SAMPLE_WRITING,
        sessionId: 's-c10-future',
        requestId: 'r-c10-future-stream',
      });
      for (const [name, res] of [
        ['/preview', preview],
        ['/constraints', constraints],
        ['/rewrite', rewrite],
      ] as const) {
        assert.equal(res.body.ok, false, name);
        assert.equal(res.body.error, 'access_denied', name);
        assert.equal(res.body.reason, 'master_off', name);
        assert.equal(res.body.allowed, false, name);
      }
      const events = parseStream(stream.raw);
      assert.equal(events.length, 1);
      assert.equal(events[0].type, 'error');
      assert.equal(events[0].code, 'access_denied');
      assert.equal(events[0].reason, 'master_off');
      const msg = userMessage('u-c10-future', `${TEXT_SENTINEL} ${SAMPLE_WRITING}`);
      const stepped = await preStepCall(
        harness.host,
        { turn: 1, step: 1, sessionId: 'host-c10-future', messages: [msg] },
        [msg],
      );
      assert.equal(stepped.kind, 'enter');
      assert.equal(messageText(stepped.messages[0]), messageText(msg));
      assert.equal(stepped.messages.length, 1);
      const submitted = await harness.runtime.submit({
        text: `${TEXT_SENTINEL} ${SAMPLE_WRITING}`,
        sessionId: 'host-c10-future-submit',
        turnId: 'turn-future',
        apply: true,
      });
      assert.equal(submitted.applied, false);
      assert.equal(submitted.text, `${TEXT_SENTINEL} ${SAMPLE_WRITING}`);
      assert.equal(submitted.result.reasonCode, 'disabled');
      assert.equal(harness.llmCalls(), 0, '四 HTTP 入口 + 宿主两入口 0 模型');
      assert.equal(fetchCounter.calls, 0, '0 外连');
      assert.equal(existsSync(join(harness.stateDir, 'results.jsonl')), false);
      assert.equal(existsSync(join(harness.stateDir, 'audit.jsonl')), false);
      assert.equal(existsSync(join(harness.stateDir, 'idempotency.json')), false);
      const state = await call(harness.server, 'GET', '/state');
      assert.equal(state.body.ok, true);
      assert.equal(state.body.configDiagnostics.unsupportedPolicy, true);
      assert.deepEqual(state.body.configDiagnostics.parseErrors, [{ layer: 'user', code: 'parse_error' }]);
    } finally {
      harness.cleanup();
    }
  });
  fixture.cleanup();
});

test('C10 ⑤ /state 只读暴露 configDiagnostics 且脱敏、不改原语义、拒绝态可读、0 模型/0 外连', async () => {
  const fixture = setupConfigFiles({
    profile: {
      mode: 'auto',
      cloud: { enabled: true },
      channel: { hostModel: true },
      unknownKey: `${SECRET}-profile`,
    },
    user: `{ bad-json ${SECRET} ${TEXT_SENTINEL}`,
    project: { limits: { maxInputChars: 4000 }, legacyMode: `${SECRET}-project` },
    managed: {
      configVersion: 2,
      enabled: false,
      cloud: { enabled: false },
      channel: { hostModel: false, ownKey: false, allowedProviders: [] },
    },
  });
  const layers = loadLayersFromFixture(fixture);
  const resolved = resolveConfig(layers);
  await withNoFetch(async (fetchCounter) => {
    const harness = createHarness({ layers, cwd: fixture.cwd, llmText: SUCCESS_TEXT });
    try {
      const state = await call(harness.server, 'GET', '/state');
      assert.equal(state.status, 200);
      assert.equal(state.body.ok, true);
      assert.equal(state.body.enabled, false);
      assert.equal(state.body.policy.allowed, false);
      assert.equal(state.body.policy.reason, 'master_off');
      assert.equal(typeof state.body.hostSessionId === 'string' || state.body.hostSessionId === null, true);
      const diag = state.body.configDiagnostics;
      assert.deepEqual(Object.keys(diag).sort(), [
        'conflicts',
        'ignoredLegacyKeys',
        'lockedByPolicy',
        'migratedLayers',
        'observedVersions',
        'parseErrors',
        'schemaVersion',
        'unknownKeys',
        'unsupportedLayers',
        'unsupportedPolicy',
      ]);
      assert.deepEqual(diag, JSON.parse(JSON.stringify(resolved.diagnostics)));
      assert.deepEqual(harness.runtime.panelState().configDiagnostics, diag);
      assert.deepEqual(diag.parseErrors, [{ layer: 'user', code: 'parse_error' }]);
      assert.ok(diag.unknownKeys.some((item: any) => item.layer === 'profile' && item.key === 'unknownKey'));
      assert.ok(diag.unknownKeys.some((item: any) => item.layer === 'project' && item.key === 'legacyMode'));
      const serialized = JSON.stringify(state.body);
      for (const forbidden of [SECRET, TEXT_SENTINEL, 'bad-json', fixture.home, fixture.cwd, fixture.userPath, 'sk-']) {
        assert.equal(serialized.includes(forbidden), false, `/state 不得含 ${forbidden}`);
      }
      // 只读：修改响应副本不影响下一次读取 / panelState
      diag.conflicts.push({ layer: 'profile', key: 'tampered' });
      diag.parseErrors.push({ layer: 'profile', code: 'tampered' });
      const again = await call(harness.server, 'GET', '/state');
      assert.deepEqual(again.body.configDiagnostics, JSON.parse(JSON.stringify(resolved.diagnostics)));
      assert.deepEqual(harness.runtime.panelState().configDiagnostics, again.body.configDiagnostics);
      assert.equal(harness.llmCalls(), 0);
      assert.equal(fetchCounter.calls, 0);
    } finally {
      harness.cleanup();
    }
  });
  fixture.cleanup();
});

function projection(payload: any) {
  const value = payload && typeof payload === 'object' ? payload : {};
  return {
    status: value.status ?? null,
    blocked: value.blocked ?? null,
    blockedReason: value.blockedReason ?? null,
    source: value.source ?? null,
    deliveryCheck: value.deliveryCheck ?? null,
    result: value.result ?? null,
  };
}

test('C10 ⑥ 六入口 allow/deny 成对矩阵：allow 产出/stub 计数，deny 0 模型/原消息不变/不新增持久正文', async () => {
  const matrix: Record<string, any> = {};
  await withNoFetch(async (fetchCounter) => {
    // 单例挂载目录：allow 与 deny 两组必须串行挂载，避免全局 mounted stateDir 串写
    const allow = createHarness({ layers: allowLayers(), llmText: SUCCESS_TEXT });
    try {
      const llm = allow.llmCalls;
      const startAllow = llm();
      const preview = await call(allow.server, 'POST', '/preview', { text: SAMPLE_WRITING, sessionId: 's-c10-preview' });
      assert.equal(preview.body.ok, true);
      assert.equal(typeof preview.body.intent, 'string');
      assert.ok(preview.body.noticeText || preview.body.text || preview.body.view === 'notice');
      matrix['/preview'] = {
        allow: { denied: false, output: true, stubCalls: llm() - startAllow },
      };
      assert.equal(matrix['/preview'].allow.stubCalls, 0);
      const startConstraints = llm();
      const constraints = await call(allow.server, 'POST', '/constraints', { text: SAMPLE_WRITING, sessionId: 's-c10-constraints' });
      assert.equal(constraints.body.ok, true);
      assert.ok(Array.isArray(constraints.body.items) && constraints.body.items.length > 0);
      assert.ok(typeof constraints.body.constraintText === 'string' && constraints.body.constraintText.length > 0);
      matrix['/constraints'] = {
        allow: { denied: false, output: true, stubCalls: llm() - startConstraints },
      };
      assert.equal(matrix['/constraints'].allow.stubCalls, 0);
      const startRewrite = llm();
      const rewrite = await call(allow.server, 'POST', '/rewrite', {
        stage: 'refine',
        sourceText: '原始需求：实现订单导出功能',
        constraintText: '补充约束：保留分页与权限检查',
        text: '当前规格：分页与权限',
        sessionId: 's-c10-rewrite',
        requestId: 'r-c10-rewrite-allow',
        projectId: 'aaaaaaaaaaaaaaaa',
      });
      assert.equal(rewrite.body.ok, true, JSON.stringify(rewrite.body).slice(0, 200));
      assert.ok(typeof rewrite.body.text === 'string' && rewrite.body.text.length > 0);
      assert.equal(rewrite.body.persisted, true);
      matrix['/rewrite'] = {
        allow: { denied: false, output: true, stubCalls: llm() - startRewrite },
      };
      assert.equal(matrix['/rewrite'].allow.stubCalls, 1);
      const startStream = llm();
      const stream = await call(allow.server, 'POST', '/rewrite/stream', {
        stage: 'refine',
        sourceText: '原始需求：实现订单导出功能',
        constraintText: '补充约束：保留分页与权限检查',
        text: '当前规格：分页与权限',
        sessionId: 's-c10-stream',
        requestId: 'r-c10-stream-allow',
        projectId: 'aaaaaaaaaaaaaaaa',
      });
      const streamEvents = parseStream(stream.raw);
      const done = streamEvents.find((event) => event.type === 'done');
      assert.ok(done, 'allow 流式有 done 终态');
      assert.equal(done.payload.ok, true);
      assert.ok(done.payload.text.length > 0);
      assert.equal(done.payload.persisted, true);
      matrix['/rewrite/stream'] = {
        allow: { denied: false, output: true, stubCalls: llm() - startStream },
      };
      assert.equal(matrix['/rewrite/stream'].allow.stubCalls, 1);
      const startPreStep = llm();
      const originalMsg = userMessage('u-c10-pre', `${SAMPLE_WRITING} pre-step`);
      const stepped = await preStepCall(
        allow.host,
        { turn: 1, step: 1, sessionId: 'host-c10-pre-allow', messages: [originalMsg] },
        [originalMsg],
      );
      assert.equal(stepped.kind, 'enter');
      assert.notEqual(messageText(stepped.messages[0]), messageText(originalMsg), 'allow pre-step 改写消息');
      assert.ok(messageText(stepped.messages[0]).length > 0);
      matrix['host/pre-step'] = {
        allow: { denied: false, output: true, stubCalls: llm() - startPreStep },
      };
      assert.equal(matrix['host/pre-step'].allow.stubCalls, 1);
      const startSubmit = llm();
      const submitText = `${SAMPLE_DEBUG} submit-allow`;
      const submitted = await allow.runtime.submit({
        text: submitText,
        sessionId: 'host-c10-submit-allow',
        turnId: 'turn-submit-allow',
        apply: true,
      });
      assert.equal(submitted.applied, true);
      assert.notEqual(submitted.text, submitText);
      assert.ok(submitted.text.length > 0);
      assert.notEqual(submitted.result.persisted, false);
      assert.equal(submitted.result.persistSkipped, undefined);
      assert.ok(allow.runtime.lastSnapshot(), 'allow submit 写入快照');
      matrix['host/submit'] = {
        allow: { denied: false, output: true, stubCalls: llm() - startSubmit },
      };
      assert.equal(matrix['host/submit'].allow.stubCalls, 1);
      assert.equal(llm(), 4, 'allow 仅 rewrite/stream/pre-step/submit 各调用 1 次 stub');
      assert.equal(fetchCounter.calls, 0, 'allow 0 真实外连');
    } finally {
      allow.cleanup();
    }

    const deny = createHarness({ layers: managedFutureLayers(), llmText: SUCCESS_TEXT });
    try {
      // deny 组：同一六入口全部拒绝、0 模型、原消息不变、不新增持久正文
      const denyLlm = deny.llmCalls();
      const denyPreview = await call(deny.server, 'POST', '/preview', { text: SAMPLE_WRITING, sessionId: 's-c10-deny-preview' });
      assert.equal(denyPreview.body.error, 'access_denied');
      assert.equal(denyPreview.body.reason, 'master_off');
      matrix['/preview'].deny = { denied: true, stubCalls: deny.llmCalls() - denyLlm, preserved: true };
      const denyConstraints = await call(deny.server, 'POST', '/constraints', { text: SAMPLE_WRITING, sessionId: 's-c10-deny-constraints' });
      assert.equal(denyConstraints.body.error, 'access_denied');
      assert.equal(denyConstraints.body.reason, 'master_off');
      matrix['/constraints'].deny = { denied: true, stubCalls: deny.llmCalls() - denyLlm, preserved: true };
      const denyRewrite = await call(deny.server, 'POST', '/rewrite', {
        stage: 'refine',
        sourceText: '原始需求：实现订单导出功能',
        constraintText: '补充约束：保留分页与权限检查',
        text: '当前规格：分页与权限',
        sessionId: 's-c10-deny-rewrite',
        requestId: 'r-c10-rewrite-deny',
      });
      assert.equal(denyRewrite.body.error, 'access_denied');
      assert.equal(denyRewrite.body.reason, 'master_off');
      matrix['/rewrite'].deny = { denied: true, stubCalls: deny.llmCalls() - denyLlm, preserved: true };
      const denyStream = await call(deny.server, 'POST', '/rewrite/stream', {
        stage: 'refine',
        sourceText: '原始需求：实现订单导出功能',
        constraintText: '补充约束：保留分页与权限检查',
        text: '当前规格：分页与权限',
        sessionId: 's-c10-deny-stream',
        requestId: 'r-c10-stream-deny',
      });
      const denyEvents = parseStream(denyStream.raw);
      assert.equal(denyEvents.length, 1);
      assert.equal(denyEvents[0].type, 'error');
      assert.equal(denyEvents[0].code, 'access_denied');
      assert.equal(denyEvents[0].reason, 'master_off');
      matrix['/rewrite/stream'].deny = { denied: true, stubCalls: deny.llmCalls() - denyLlm, preserved: true };
      const denyMsg = userMessage('u-c10-deny-pre', `${TEXT_SENTINEL} ${SAMPLE_WRITING}`);
      const denyStepped = await preStepCall(
        deny.host,
        { turn: 1, step: 1, sessionId: 'host-c10-pre-deny', messages: [denyMsg] },
        [denyMsg],
      );
      assert.equal(denyStepped.kind, 'enter');
      assert.equal(messageText(denyStepped.messages[0]), messageText(denyMsg));
      assert.equal(denyStepped.messages.length, 1);
      matrix['host/pre-step'].deny = { denied: true, stubCalls: deny.llmCalls() - denyLlm, preserved: true };
      const denySubmitText = `${TEXT_SENTINEL} ${SAMPLE_WRITING} submit-deny`;
      const denySubmitted = await deny.runtime.submit({
        text: denySubmitText,
        sessionId: 'host-c10-submit-deny',
        turnId: 'turn-submit-deny',
        apply: true,
      });
      assert.equal(denySubmitted.applied, false);
      assert.equal(denySubmitted.text, denySubmitText);
      assert.equal(denySubmitted.result.reasonCode, 'disabled');
      matrix['host/submit'].deny = { denied: true, stubCalls: deny.llmCalls() - denyLlm, preserved: true };
      assert.equal(deny.llmCalls(), 0, 'deny 六入口 0 模型');
      assert.equal(fetchCounter.calls, 0, 'deny 0 外连');
      for (const file of ['results.jsonl', 'audit.jsonl', 'idempotency.json', 'feedback.jsonl']) {
        assert.equal(existsSync(join(deny.stateDir, file)), false, `deny 不新增 ${file}`);
      }
      for (const entry of ['/preview', '/constraints', '/rewrite', '/rewrite/stream', 'host/pre-step', 'host/submit']) {
        assert.equal(matrix[entry].deny.denied, true, entry);
        assert.equal(matrix[entry].deny.stubCalls, 0, entry);
        assert.equal(matrix[entry].deny.preserved, true, entry);
        assert.equal(matrix[entry].allow.denied, false, entry);
        assert.equal(matrix[entry].allow.output, true, entry);
      }
      matrix.summary = {
        entries: 6,
        allowStubCalls: 4,
        denyStubCalls: 0,
        fetchCalls: fetchCounter.calls,
        allowOutputs: 6,
        denyPreserved: 6,
      };
      console.log(`C10_ENTRY_MATRIX ${JSON.stringify(matrix)}`);
    } finally {
      deny.cleanup();
    }
  });
});

test('C10 ⑦ /rewrite 与 /rewrite/stream 一致性：allow/deny 两组顶层投影 field-by-field 一致，stub 1/1 与 0/0、无外连', async () => {
  await withNoFetch(async (fetchCounter) => {
    const baseBody = {
      stage: 'refine',
      sourceText: '原始需求：实现订单导出功能',
      constraintText: '补充约束：保留分页与权限检查',
      text: '当前规格：分页与权限',
      sessionId: 's-c10-consistency',
      projectId: 'aaaaaaaaaaaaaaaa',
    };
    // 串行挂载 allow / deny，避免挂载单例 stateDir 串写
    let allowNormalCalls = 0;
    let allowStreamCalls = 0;
    let allowNormalProjection: ReturnType<typeof projection> = projection({});
    let allowStreamProjection: ReturnType<typeof projection> = projection({});
    const allow = createHarness({ layers: allowLayers(), llmText: SUCCESS_TEXT });
    try {
      const allowNormalBefore = allow.llmCalls();
      const normal = await call(allow.server, 'POST', '/rewrite', { ...baseBody, requestId: 'r-c10-cons-normal' });
      allowNormalCalls = allow.llmCalls() - allowNormalBefore;
      const allowStreamBefore = allow.llmCalls();
      const stream = await call(allow.server, 'POST', '/rewrite/stream', { ...baseBody, requestId: 'r-c10-cons-stream' });
      allowStreamCalls = allow.llmCalls() - allowStreamBefore;
      const streamEvents = parseStream(stream.raw);
      const done = streamEvents.find((event) => event.type === 'done');
      assert.ok(done, '流式 done 终态');
      assert.equal(normal.body.ok, true);
      assert.equal(done.payload.ok, true);
      allowNormalProjection = projection(normal.body);
      allowStreamProjection = projection(done.payload);
      assert.deepEqual(allowStreamProjection, allowNormalProjection, 'allow 两组投影一致');
      assert.equal(allowNormalCalls, 1);
      assert.equal(allowStreamCalls, 1);
    } finally {
      allow.cleanup();
    }

    let denyNormalProjection: ReturnType<typeof projection> = projection({});
    let denyStreamProjection: ReturnType<typeof projection> = projection({});
    const deny = createHarness({ layers: managedFutureLayers(), llmText: SUCCESS_TEXT });
    try {
      const denyNormal = await call(deny.server, 'POST', '/rewrite', {
        ...baseBody,
        sessionId: 's-c10-cons-deny',
        requestId: 'r-c10-cons-deny-normal',
      });
      const denyStream = await call(deny.server, 'POST', '/rewrite/stream', {
        ...baseBody,
        sessionId: 's-c10-cons-deny',
        requestId: 'r-c10-cons-deny-stream',
      });
      const denyEvents = parseStream(denyStream.raw);
      assert.equal(denyEvents.length, 1);
      assert.equal(denyEvents[0].type, 'error');
      denyNormalProjection = projection(denyNormal.body);
      denyStreamProjection = projection(denyEvents[0]);
      assert.deepEqual(denyStreamProjection, denyNormalProjection, 'deny 两组投影一致');
      assert.equal(denyNormal.body.ok, false);
      assert.equal(denyNormal.body.error, 'access_denied');
      assert.equal(denyNormal.body.reason, 'master_off');
      assert.equal(denyEvents[0].code, 'access_denied');
      assert.equal(denyEvents[0].reason, 'master_off');
      assert.equal(deny.llmCalls(), 0, 'deny 0 模型');
    } finally {
      deny.cleanup();
    }

    assert.equal(allowNormalCalls + allowStreamCalls, 2, 'allow 两组各 1 次 stub');
    assert.equal(fetchCounter.calls, 0, '0 外连');
    console.log(
      `C10_STREAM_CONSISTENCY ${JSON.stringify({
        allow: {
          normal: allowNormalProjection,
          stream: allowStreamProjection,
          equal: true,
          stubCalls: { normal: allowNormalCalls, stream: allowStreamCalls },
        },
        deny: {
          normal: denyNormalProjection,
          stream: denyStreamProjection,
          equal: true,
          stubCalls: { normal: 0, stream: 0 },
          error: 'access_denied',
          reason: 'master_off',
        },
      })}`,
    );
  });
});
