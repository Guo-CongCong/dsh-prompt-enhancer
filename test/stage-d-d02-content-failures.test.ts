import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { resolveConfig } from '../src/config.js';
import { computeAccessPolicy, type EffectiveAccessPolicy } from '../src/core/access-policy.js';
import { SessionTraceRegistry } from '../src/core/retention.js';
import { isRewriteOutcome } from '../src/core/outcome.js';
import { hardenExpandOutput, sortContentIssues } from '../src/host/expand-hardening.js';
import { mountPreviewRoute, PREVIEW_ROUTE_PREFIX } from '../src/host/preview-route.js';
import { RESULTS_FILE } from '../src/host/results-store.js';
import type { ContentIssue } from '../src/types.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLIENT_PATH = join(ROOT, 'client', 'index.js');
const PROJECT_A = 'aaaaaaaaaaaaaaaa';
const STATS = { steps: 0, injected: 0, skipped: 0, repeats: 0, injectSkips: {}, lastReason: '', updatedAt: '' };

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
  const dir = options.stateDir ?? mkdtempSync(join(tmpdir(), 'pe-d02-route-'));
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
    throw new Error('D02 禁止真实外连');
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
      providerFingerprint: 'd02:test',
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
    trace,
    llmCalls: () => llmCalls,
    fetchCalls: () => fetchCalls,
    allow,
    cleanup: () => {
      report.dispose?.();
      globalThis.fetch = originalFetch;
      if (previousState === undefined) delete process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
      else process.env.DSH_PROMPT_ENHANCER_STATE_DIR = previousState;
      if (owned) rmSync(dir, { recursive: true, force: true });
    },
  };
}

function loadClient() {
  const source = readFileSync(CLIENT_PATH, 'utf8');
  let captured: any;
  const context = vm.createContext({
    window: {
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
  const languages = new Map<string, Record<string, string>>();
  client.apply({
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
  });
  return { source, languages, client };
}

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

function issueOf(text: string, source: string, constraint = '', scene = 'generic', language: 'zh' | 'en' = 'zh') {
  return hardenExpandOutput(text, source, constraint, scene, language);
}

test('D02 ① 四类 contentIssues 各自可读，固定顺序并报且 details 仅安全字段', () => {
  const mk = (code: ContentIssue['code'], severity: ContentIssue['severity'], details?: ContentIssue['details']): ContentIssue => ({
    code,
    severity,
    ...(details ? { details } : {}),
  });
  const sorted = sortContentIssues([
    mk('recommended_sections_missing', 'warning', { coverage: 0.4, missing: ['验收'] }),
    mk('required_sections_missing', 'error', { missing: ['验收'] }),
    mk('trim_complete_failed', 'error', { kind: 'retained_lost' }),
    mk('length_overflow', 'error', { cap: 600, actual: 900, kind: 'generic' }),
  ]);
  assert.deepEqual(
    sorted.map((item) => item.code),
    ['length_overflow', 'trim_complete_failed', 'required_sections_missing', 'recommended_sections_missing'],
    '四类 issue 固定顺序',
  );
  for (const issue of sorted) {
    assert.equal(typeof issue.code, 'string');
    assert.ok(issue.severity === 'error' || issue.severity === 'warning');
    assert.equal('text' in issue, false, 'issue 不得携带正文');
  }
  // 显式章节缺失：required_sections_missing + trim_complete_failed(retained_lost)
  const explicit = issueOf('目标\n内容A。\n功能\n内容B。', '请按“目标/功能/验收”输出方案');
  assert.equal(explicit.explicitSections, true);
  const codes = (explicit.issues ?? []).map((item) => item.code);
  assert.ok(codes.includes('required_sections_missing'));
  assert.ok(codes.includes('trim_complete_failed'));
  assert.deepEqual(explicit.retained?.lost, ['验收']);
  // 建议章节覆盖不足：recommended_sections_missing 为 warning
  const recommended = issueOf('目标\n内容A。\n功能\n内容B。', '请写一份周报方案');
  const recIssue = (recommended.issues ?? []).find((item) => item.code === 'recommended_sections_missing');
  assert.ok(recIssue, JSON.stringify(recommended.issues));
  assert.equal(recIssue?.severity, 'warning');
  const recCodes = (recommended.issues ?? []).map((item) => item.code);
  assert.equal(recCodes.includes('trim_complete_failed'), false, '仅建议章节覆盖不足不得触发硬失败 trim_complete_failed');
  assert.equal(recCodes.includes('length_overflow'), false);
});

test('D02 ② 显式章节缺失→required_sections_missing+content=fail；仅建议覆盖不足→recommended_sections_missing+至少 manual_review', async () => {
  // 显式章节缺失，走宿主 /rewrite 输出 outcome
  {
    const env = mountRoute({ llm: { complete: async () => ({ text: '目标\n内容A。\n功能\n内容B。' }) } });
    try {
      const res = await call(env.server, 'POST', '/rewrite', {
        stage: 'expand',
        text: '补全功能与验收',
        sourceText: '请按“目标/功能/验收”输出方案',
        constraintText: '',
        tier: 'standard',
        sessionId: 'sess-d02-explicit',
      });
      const codes = (res.body.contentIssues ?? []).map((item: ContentIssue) => item.code);
      assert.ok(codes.includes('required_sections_missing'), JSON.stringify(res.body.contentIssues));
      assert.equal(res.body.outcome.content.verdict, 'fail');
      assert.equal(res.body.outcome.generation.terminal, 'failed');
      assert.equal(res.body.outcome.verified, true);
      assert.notEqual(res.body.outcome.change.verdict, 'changed');
    } finally {
      env.cleanup();
    }
  }
  // 无显式章节、schema 建议覆盖不足：至少 manual_review，不得 pass
  {
    const env = mountRoute({ llm: { complete: async () => ({ text: '目标\n内容A。\n功能\n内容B。' }) } });
    try {
      const res = await call(env.server, 'POST', '/rewrite', {
        stage: 'expand',
        text: '补全内容',
        sourceText: '请写一份周报方案',
        constraintText: '',
        tier: 'standard',
        sessionId: 'sess-d02-recommended',
      });
      const codes = (res.body.contentIssues ?? []).map((item: ContentIssue) => item.code);
      assert.ok(codes.includes('recommended_sections_missing'), JSON.stringify(res.body.contentIssues));
      assert.equal(res.body.outcome.content.verdict === 'pass', false, '建议章节不足不得判合格');
      assert.ok(
        res.body.outcome.content.verdict === 'manual_review' || res.body.outcome.content.verdict === 'fail',
        `至少 manual_review, got ${res.body.outcome.content.verdict}`,
      );
      assert.match(res.body.outcome.reason.code, /^[A-Za-z0-9_.:-]{1,64}$/);
    } finally {
      env.cleanup();
    }
  }
});

test('D02 ③ 重复整行/整句去重保留首次出现；含数字/URL/代码块/保留项不删；无重复样例逐字不变', () => {
  const source = '请按“目标/功能/验收”输出方案';
  const clean = '目标\n内容A。\n\n功能\n内容B。\n\n验收\n内容C。';
  const unchanged = issueOf(clean, source);
  assert.equal(unchanged.text, clean, '无重复样例输出必须逐字不变');
  assert.deepEqual(unchanged.issues ?? [], []);
  assert.deepEqual(unchanged.retained, { kept: ['目标', '功能', '验收'], lost: [] });

  const dupLine = '这是一句重复说明用于验证去重。';
  const dupNum = '重试次数为 3 次。';
  const dupUrl = '参考地址 https://example.com/spec。';
  const code = '```\n重复行\n重复行\n```';
  const input = [
    '目标',
    '内容A。',
    dupLine,
    dupLine,
    dupUrl,
    dupUrl,
    dupNum,
    dupNum,
    code,
    '功能',
    '内容B。',
    '验收',
    '内容C。',
  ].join('\n');
  const result = issueOf(input, source);
  assert.equal(result.text.split(dupLine).length - 1, 1, '纯重复说明整行只保留首次');
  assert.equal(result.text.split(dupUrl).length - 1, 2, '含 URL 的行不删');
  assert.equal(result.text.split(dupNum).length - 1, 2, '含关键数字的行不删');
  assert.equal(result.text.includes(code), true, '代码块原样保留');
  assert.ok(result.text.indexOf(dupLine) < result.text.indexOf(dupUrl), '保留首次出现顺序');
});

test('D02 ④ 去重后 retained.lost 非空→trim_complete_failed；kept 完整→无该 issue', () => {
  const source = '请按“目标/功能/验收”输出方案';
  const missing = issueOf('目标\n内容A。\n功能\n内容B。', source);
  assert.deepEqual(missing.retained?.lost, ['验收']);
  assert.ok(missing.issues?.some((item) => item.code === 'trim_complete_failed' && item.details?.kind === 'retained_lost'));
  assert.equal(missing.trimFailed, true);
  const complete = issueOf('目标\n内容A。\n功能\n内容B。\n验收\n内容C。', source);
  assert.deepEqual(complete.retained?.lost, []);
  assert.deepEqual(complete.retained?.kept, ['目标', '功能', '验收']);
  assert.equal(complete.issues?.some((item) => item.code === 'trim_complete_failed'), false);
  assert.equal(complete.trimFailed, false);
});

test('D02 ⑤ trimFailed / 超限不以 completed+pass 冒充合格', async () => {
  const direct = issueOf('目标\n内容A。\n功能\n内容B。', '请按“目标/功能/验收”输出方案');
  assert.equal(direct.trimFailed, true);
  assert.ok((direct.issues ?? []).some((issue) => issue.severity === 'error'));
  const env = mountRoute({ llm: { complete: async () => ({ text: '目标\n内容A。\n功能\n内容B。' }) } });
  try {
    const res = await call(env.server, 'POST', '/rewrite', {
      stage: 'expand',
      text: '补全',
      sourceText: '请按“目标/功能/验收”输出方案',
      constraintText: '',
      tier: 'standard',
      sessionId: 'sess-d02-no-pass',
    });
    const { terminal } = res.body.outcome.generation;
    const { verdict } = res.body.outcome.content;
    assert.equal(terminal === 'completed' && verdict === 'pass', false, 'trimFailed 不得出现 completed+pass');
    assert.equal(verdict, 'fail');
  } finally {
    env.cleanup();
  }
});

test('D02 ⑥ A-76：cap_failed/trim_impossible 仍写 results，outcome fail/failed 且 retention=saved+resultId，旧字段不变', async () => {
  const env = mountRoute({
    llm: { complete: async () => ({ text: '' }) },
  });
  // 用旧 refine 压缩路径：锚点句不可删且仍超限
  const long = '这是一段用于占满篇幅但不含任何锚点的说明文字'.repeat(8);
  const bodyText = (anchor: string) => `说明${long}${anchor}。`;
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
  assert.ok(overCap.length > 300);
  try {
    // 覆盖 llm.complete 的返回：首次生成与压缩都返回 overCap
    const env2 = mountRoute({ llm: { complete: async () => ({ text: overCap }) } });
    try {
      const res = await call(env2.server, 'POST', '/rewrite', {
        stage: 'refine',
        text: '更简洁，控制在 300 字内',
        sourceText: '做一个竞品价格爬虫',
        constraintText: overCap,
        tier: 'deep',
        sessionId: 'sess-d02-a76',
      });
      const body = res.body;
      assert.equal(env2.llmCalls(), 2, '首次生成 + 一次压缩调用；trim 失败后不得继续重试');
      assert.equal(body.autoCompressed, 'failed');
      assert.equal(body.autoCompressedReason, 'cap_failed');
      assert.equal(body.autoCompressedRejectDetail, 'trim_impossible');
      assert.ok('autoCompressedCap' in body && 'autoCompressedBefore' in body && 'autoCompressedAfter' in body);
      assert.equal(body.text, overCap, '不得伪造或截断成功');
      const saved = readFileSync(join(env2.dir, RESULTS_FILE), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      assert.equal(saved[0]?.text, overCap, '旧落盘路径必须保留');
      assert.equal(body.outcome.content.verdict, 'fail');
      assert.ok(
        body.outcome.generation.terminal === 'failed' || body.outcome.generation.terminal === 'partial',
        `terminal=${body.outcome.generation.terminal}`,
      );
      assert.equal(body.outcome.retention.status, 'saved');
      assert.equal(body.outcome.retention.resultId, body.id);
      assert.match(body.outcome.reason.code, /^[A-Za-z0-9_.:-]{1,64}$/);
      const codes = (body.contentIssues ?? []).map((issue: ContentIssue) => issue.code);
      assert.ok(codes.includes('length_overflow') || codes.includes('trim_complete_failed'), JSON.stringify(body.contentIssues));
      assert.ok(codes.includes('length_overflow'), '应有 length_overflow');
      assert.ok(codes.includes('trim_complete_failed'), '应有 trim_complete_failed');
      assert.equal(env2.fetchCalls(), 0);
    } finally {
      env2.cleanup();
    }
  } finally {
    env.cleanup();
  }
});

test('D02 ⑦ 16KiB 上限不截断成功：超限按 result_too_large / failed 处理且 content=fail', async () => {
  const huge = '长'.repeat(8000);
  const env = mountRoute({ llm: { complete: async () => ({ text: huge }) } });
  try {
    const res = await call(env.server, 'POST', '/rewrite', {
      stage: 'refine',
      sourceText: '原始需求：实现订单导出功能',
      constraintText: '当前稿：分页与权限',
      text: '补充验收标准',
      tier: 'standard',
      sessionId: 'sess-d02-huge',
      requestId: 'req-d02-huge',
      projectId: PROJECT_A,
    });
    assert.equal(res.body.persisted, false);
    assert.equal(res.body.persistError, 'result_too_large');
    assert.equal(res.body.error, 'result_too_large');
    assert.equal(res.body.text, huge, '不得截断冒充成功');
    assert.equal(res.body.outcome.retention.status, 'failed');
    assert.equal(res.body.outcome.retention.reason, 'result_too_large');
    assert.equal(res.body.outcome.content.verdict, 'fail');
    assert.equal(res.body.outcome.generation.terminal === 'completed' && res.body.outcome.content.verdict === 'pass', false);
    assert.ok((res.body.contentIssues ?? []).some((issue: ContentIssue) => issue.code === 'length_overflow'));
    assert.equal(existsSync(join(env.dir, RESULTS_FILE)), false, '超限不得写入 results');
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('D02 ⑧ 客户端 contentIssues/content=fail 优先于 saved 展示失败样稿，旧 618 精确 expand 断言保持', () => {
  const { source, client, languages } = loadClient();
  const helpers = client.__test;
  const zh = languages.get('zh') as Record<string, string>;
  const en = languages.get('en') as Record<string, string>;
  assert.equal(zh.outcomeFailureDraft, '失败样稿');
  assert.ok(en.outcomeFailureDraft && /Failed/i.test(en.outcomeFailureDraft));
  const outcome = {
    schemaVersion: 1,
    verified: true,
    generation: { terminal: 'failed' },
    content: { verdict: 'fail', basis: 'content_issues', reasonCodes: ['length_overflow'] },
    change: { verdict: 'not_applicable' },
    retention: { status: 'saved', resultId: 'rw-saved-fail' },
    source: { kind: 'cloud', provider: 'host-llm', model: 'm1', fallback: false },
    reason: { code: 'length_overflow' },
  };
  const payload = {
    id: 'rw-saved-fail',
    text: '超限样稿',
    stage: 'refine',
    outcome,
    contentIssues: [
      { code: 'length_overflow', severity: 'error', details: { kind: 'cap_failed', cap: 300, actual: 800 } },
      { code: 'trim_complete_failed', severity: 'error', details: { kind: 'trim_impossible' } },
    ],
  };
  const normalized = helpers.normalizeRewritePayload(payload);
  assert.equal(normalized.contentIssues.length, 2);
  assert.equal(
    normalized.contentIssues.map((item: ContentIssue) => item.code).join(','),
    'length_overflow,trim_complete_failed',
  );
  const viewZh = helpers.outcomeStatusView(normalized.outcome, (key: string) => zh[key] || key, normalized.contentIssues);
  assert.equal(viewZh.verified, true);
  assert.equal(viewZh.contentFailed, true);
  assert.match(viewZh.label, /失败样稿/);
  assert.match(viewZh.label, /saved/, '即使 retention=saved 也要显示内容失败');
  assert.equal(viewZh.outcome.content.verdict, 'fail', 'content=fail 必须保持失败，不得显示成 pass');
  const attrs = helpers.outcomeDataAttributes(normalized.outcome);
  assert.equal(attrs['data-pe-outcome-content'], 'fail');
  assert.equal(attrs['data-pe-outcome-retention'], 'saved');
  assert.equal(attrs['data-pe-outcome-fail'], 'true');
  const viewEn = helpers.outcomeStatusView(normalized.outcome, (key: string) => en[key] || key, normalized.contentIssues);
  assert.match(viewEn.label, /Failed draft/);
  assert.match(source, /pe-outcome-fail/);
  assert.match(source, /data-pe-content-fail/);
  assert.match(source, /outcomeFailureSavedWarn/);
  assert.match(source, /contentIssues/);
  // 旧 618 精确 expand 断言保持：引用旧测试文件并核对关键 exact 断言文本
  const oldExpand22 = readFileSync(join(ROOT, 'test', 'expand-preview-0.53.22.test.ts'), 'utf8');
  const oldExpand24 = readFileSync(join(ROOT, 'test', 'expand-contract-0.53.24.test.ts'), 'utf8');
  const oldRoute = readFileSync(join(ROOT, 'test', 'preview-route.test.ts'), 'utf8');
  assert.match(oldExpand22, /mountPreviewRoute/);
  assert.match(oldExpand22, /RESULTS_FILE/);
  assert.match(oldExpand24, /mountPreviewRoute/);
  assert.match(oldExpand24, /RESULTS_FILE/);
  assert.match(oldRoute, /saved\[0\]\?\.text, overCap/);
  assert.match(oldRoute, /autoCompressedRejectDetail, 'trim_impossible'/);
});