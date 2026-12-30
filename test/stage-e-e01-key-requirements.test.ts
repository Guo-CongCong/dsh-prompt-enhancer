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
import type { TaskDecision } from '../src/core/classify.js';
import { buildKeyRequirements, verifyQuoteSpan } from '../src/core/key-requirements.js';
import { buildSuggestions } from '../src/core/notice.js';
import type { RewriteQuestionBundle } from '../src/core/questions.js';
import { SessionTraceRegistry } from '../src/core/retention.js';
import { mountPreviewRoute, PREVIEW_ROUTE_PREFIX } from '../src/host/preview-route.js';
import { RESULTS_FILE } from '../src/host/results-store.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLIENT_PATH = join(ROOT, 'client', 'index.js');
const PROJECT_A = 'aaaaaaaaaaaaaaaa';
const STATS = { steps: 0, injected: 0, skipped: 0, repeats: 0, injectSkips: {}, lastReason: '', updatedAt: '' };
const SOURCE_TEXT = '写一份周报，必须保留三项数据。不要编造事实。';
const CONSTRAINT_TEXT = '本次补充要求：不要承诺具体日期。';

function makeDecision(overrides: Partial<TaskDecision> = {}): TaskDecision {
  return {
    schemaVersion: 1,
    sourceText: SOURCE_TEXT,
    intent: 'write',
    scene: 'writing',
    deliverable: 'writing_document',
    operation: 'write',
    language: 'zh',
    confidence: 0.9,
    evidence: [],
    known: {},
    ...overrides,
  } as TaskDecision;
}

function makeQuestions(count = 4): RewriteQuestionBundle {
  const questions = [
    {
      id: 'q-site',
      raw: '【待补充：站点】',
      raws: ['【待补充：站点】'],
      label: '站点',
      kind: 'choice' as const,
      options: [
        { value: 'US', label: '美国站' },
        { value: 'DE', label: '德国站' },
      ],
      priority: 'blocking' as const,
      allowOther: false,
    },
    {
      id: 'q-period',
      raw: '【待补充：统计周期】',
      raws: ['【待补充：统计周期】'],
      label: '统计周期',
      kind: 'text' as const,
      options: [],
      priority: 'defaultable' as const,
      allowOther: false,
    },
    {
      id: 'q-recipient',
      raw: '【待补充：目标读者】',
      raws: ['【待补充：目标读者】'],
      label: '目标读者',
      kind: 'text' as const,
      options: [],
      priority: 'blocking' as const,
      allowOther: false,
    },
    {
      id: 'q-literal',
      raw: '必须保留三项数据',
      raws: ['必须保留三项数据'],
      label: '数据项',
      kind: 'text' as const,
      options: [],
      priority: 'defaultable' as const,
      allowOther: false,
    },
  ];
  return { questions: questions.slice(0, count), assumptions: [] };
}

interface ModuleDefinition {
  id?: string;
  factory(require: (name: string) => unknown): {
    apply(ctx: unknown): void;
    __test?: Record<string, (...args: any[]) => any>;
  };
}

function loadClient(): {
  source: string;
  languages: Map<string, Record<string, string>>;
  client: { apply(ctx: unknown): void; __test?: Record<string, (...args: any[]) => any> };
} {
  const source = readFileSync(CLIENT_PATH, 'utf8');
  let captured: ModuleDefinition | undefined;
  const context = vm.createContext({
    window: {
      __ModuleLoader__: {
        load(definition: ModuleDefinition) {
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
  assert.ok(captured, 'client bundle 应通过 __ModuleLoader__.load 注册');
  const definition = captured as ModuleDefinition;
  const react = { createElement: (...args: unknown[]) => args };
  const client = definition.factory((name: string) => {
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
  return { source, languages, client };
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

function streamEvents(raw: string): Array<Record<string, any>> {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && line.startsWith('{'))
    .map((line) => JSON.parse(line) as Record<string, any>);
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

interface RouteEnv {
  server: ReturnType<typeof makeWebServer>;
  dir: string;
  trace: SessionTraceRegistry;
  llmCalls: () => number;
  fetchCalls: () => number;
  allow: { value: boolean };
  cleanup: () => void;
}

function mountRoute(options: {
  stateDir?: string;
  profile?: Record<string, unknown>;
  llm?: { complete: (input: Record<string, unknown>) => Promise<unknown> };
  policyFactory?: () => EffectiveAccessPolicy;
} = {}): RouteEnv {
  const dir = options.stateDir ?? mkdtempSync(join(tmpdir(), 'pe-e01-route-'));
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
    throw new Error('E01 禁止真实外连');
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
      providerFingerprint: 'e01:test',
    });
  const report = mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config,
    stateDir: dir,
    snapshot: () => STATS,
    trace,
    ...(llm ? { llm } : {}),
    policy: options.policyFactory ? options.policyFactory : () => policyOf(allow.value, 1),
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

const REFINE_BODY = {
  stage: 'refine',
  sourceText: '原始需求：实现订单导出功能，保留分页与权限检查',
  constraintText: '当前稿：分页与权限',
  text: '补充要求：补一条验收标准并保留分页与权限',
  tier: 'standard',
  sessionId: 'sess-e01',
  requestId: 'req-e01',
  projectId: PROJECT_A,
};
const GOOD_FINAL = '最终稿：实现订单导出功能，保留分页与权限检查，并补充验收标准与交付步骤。';
const ROUTE_SOURCE = '写一份周报，必须保留三项数据。不要编造事实。';
const ROUTE_FINAL =
  '最终稿：写一份周报，必须保留三项数据，不要编造事实；本周完成登录重构并修复 3 个 bug，并补充验收标准与交付步骤。\n【待补充：站点】【待补充：统计周期】【待补充：目标读者】';

test('E01 ① 四区契约完整：goal 精确定位、hard 区分 original/constraint、pending 全量、suggestions 非原话模板', () => {
  const sourceText = `  \n${SOURCE_TEXT}`;
  const result = buildKeyRequirements({
    sourceText,
    constraintText: CONSTRAINT_TEXT,
    decision: makeDecision({ sourceText }),
    questionBundle: makeQuestions(4),
  });
  assert.equal(result.schemaVersion, 1);
  assert.deepEqual(Object.keys(result).sort(), ['goal', 'hardRequirements', 'pendingQuestions', 'schemaVersion', 'suggestions']);

  assert.equal(result.goal.id, 'goal');
  assert.ok(result.goal.text.includes('撰写') && result.goal.text.includes('文档'), result.goal.text);
  assert.equal(result.goal.quote, '写一份周报，必须保留三项数据。');
  assert.equal(result.goal.quoteStart, sourceText.indexOf(result.goal.quote));
  assert.equal(result.goal.quoteEnd, result.goal.quoteStart! + result.goal.quote!.length);
  assert.equal(sourceText.slice(result.goal.quoteStart!, result.goal.quoteEnd!), result.goal.quote);
  assert.equal(result.goal.quoteTarget, 'source');
  assert.equal(result.goal.source, 'original');
  assert.equal(result.goal.autoAdded, false);
  assert.equal(result.goal.verified, true);

  const originalHard = result.hardRequirements.filter((item) => item.source === 'original');
  const constraintHard = result.hardRequirements.filter((item) => item.source === 'constraint');
  assert.ok(originalHard.length >= 1, '原文应抽出至少一条硬要求');
  assert.ok(constraintHard.length >= 1, '补充要求应抽出至少一条硬要求');
  for (const item of originalHard) {
    assert.equal(item.quoteTarget, 'source');
    assert.equal(item.autoAdded, false);
    assert.equal(item.verified, true);
    assert.ok(item.quote, '原句硬要求必须带 quote');
    assert.equal(sourceText.slice(item.quoteStart!, item.quoteEnd!), item.quote);
  }
  for (const item of constraintHard) {
    assert.equal(item.quoteTarget, 'constraint');
    assert.equal(item.autoAdded, false);
    assert.equal(item.verified, true);
    assert.ok(item.quote);
    assert.equal(CONSTRAINT_TEXT.slice(item.quoteStart!, item.quoteEnd!), item.quote);
  }
  assert.ok(originalHard.some((item) => item.direction === 'must'));
  assert.ok(originalHard.some((item) => item.direction === 'must_not'));

  assert.equal(result.pendingQuestions.length, 4, 'pendingQuestions 必须保留全部问题，不沿用 primaryQuestions 的 2 条截断');
  const placeholderQuestion = result.pendingQuestions.find((item) => item.id === 'q-site');
  assert.ok(placeholderQuestion);
  assert.equal(placeholderQuestion!.quote, null);
  assert.equal(placeholderQuestion!.source, 'template');
  assert.equal(placeholderQuestion!.autoAdded, true);
  assert.equal(placeholderQuestion!.quoteTarget, 'source');
  assert.deepEqual(placeholderQuestion!.options, [
    { value: 'US', label: '美国站' },
    { value: 'DE', label: '德国站' },
  ]);
  const literalQuestion = result.pendingQuestions.find((item) => item.id === 'q-literal');
  assert.ok(literalQuestion);
  assert.equal(literalQuestion!.quote, '必须保留三项数据');
  assert.equal(literalQuestion!.source, 'original');
  assert.equal(literalQuestion!.autoAdded, false);
  assert.equal(literalQuestion!.quoteTarget, 'source');

  const expectedSuggestions = buildSuggestions('writing', 'zh');
  assert.equal(result.suggestions.length, expectedSuggestions.length);
  assert.ok(result.suggestions.length > 0);
  result.suggestions.forEach((item, index) => {
    assert.equal(item.slot, expectedSuggestions[index].slot);
    assert.equal(item.label, expectedSuggestions[index].label);
    assert.equal(item.hint, expectedSuggestions[index].hint);
    assert.equal(item.template, expectedSuggestions[index].template);
    assert.equal(item.source, 'template');
    assert.equal(item.autoAdded, true);
    assert.equal(item.quote, null);
    assert.equal(item.verified, true);
    assert.ok(item.id.length > 0);
  });
});

test('E01 ② 引文 fail-closed：非法/越界/非精确/占位符不冒充原文', () => {
  assert.equal(verifyQuoteSpan(SOURCE_TEXT, '必须保留三项数据', SOURCE_TEXT.indexOf('必须保留三项数据'), SOURCE_TEXT.indexOf('必须保留三项数据') + '必须保留三项数据'.length), true);
  assert.equal(verifyQuoteSpan(SOURCE_TEXT, '必须保留三项数据', -1, 7), false);
  assert.equal(verifyQuoteSpan(SOURCE_TEXT, '必须保留三项数据', 0, 8), false);
  assert.equal(verifyQuoteSpan(SOURCE_TEXT, '必须保留三项数据', 999, 1006), false);
  assert.equal(verifyQuoteSpan(SOURCE_TEXT, '必须保留三项数据', 0, SOURCE_TEXT.length + 10), false);

  const sourceWithPlaceholder = `${SOURCE_TEXT}【待补充：站点】`;
  const result = buildKeyRequirements({
    sourceText: sourceWithPlaceholder,
    constraintText: '',
    decision: makeDecision({ sourceText: sourceWithPlaceholder }),
    questionBundle: makeQuestions(4),
  });
  const placeholderQuestion = result.pendingQuestions.find((item) => item.id === 'q-site');
  assert.ok(placeholderQuestion);
  assert.equal(placeholderQuestion!.quote, null, '占位符 raw 即使字面出现在原文也不得冒充 quote');
  assert.equal(placeholderQuestion!.source, 'template');
  assert.equal(placeholderQuestion!.autoAdded, true);
  const missingRawQuestion = result.pendingQuestions.find((item) => item.id === 'q-period');
  assert.ok(missingRawQuestion);
  assert.equal(missingRawQuestion!.quote, null);
  assert.equal(missingRawQuestion!.source, 'template');
  assert.equal(missingRawQuestion!.autoAdded, true);
  assert.ok(result.goal.quoteStart! >= 0 && result.goal.quoteEnd! <= sourceWithPlaceholder.length);
  assert.equal(sourceWithPlaceholder.slice(result.goal.quoteStart!, result.goal.quoteEnd!), result.goal.quote);
});

test('E01 ③ 空输入/无硬要求：结构完整且不编造', () => {
  const empty = buildKeyRequirements({
    sourceText: '',
    constraintText: '',
    decision: makeDecision({ sourceText: '' }),
    questionBundle: { questions: [], assumptions: [] },
  });
  assert.equal(empty.schemaVersion, 1);
  assert.equal(empty.goal.id, 'goal');
  assert.ok(empty.goal.text.length > 0);
  assert.equal(empty.goal.quote, null);
  assert.equal(empty.goal.quoteStart, null);
  assert.equal(empty.goal.quoteEnd, null);
  assert.equal(empty.goal.verified, false);
  assert.equal(empty.goal.source, 'original');
  assert.equal(empty.goal.autoAdded, false);
  assert.deepEqual(empty.hardRequirements, []);
  assert.deepEqual(empty.pendingQuestions, []);
  assert.ok(Array.isArray(empty.suggestions));
  assert.ok(empty.suggestions.length > 0);
  assert.ok(empty.suggestions.every((item) => item.source === 'template' && item.autoAdded === true && item.quote === null && item.verified === true));

  const noHard = buildKeyRequirements({
    sourceText: '请帮我看看这段话。',
    constraintText: '',
    decision: makeDecision({ sourceText: '请帮我看看这段话。' }),
    questionBundle: { questions: [], assumptions: [] },
  });
  assert.equal(noHard.goal.verified, true);
  assert.equal(noHard.goal.quote, '请帮我看看这段话。');
  assert.deepEqual(noHard.hardRequirements, []);
});

test('E01 ④ 客户端旧响应无 keyRequirements：未提供/未验证空态，不推断不补造', () => {
  const { source, languages, client } = loadClient();
  const zh = languages.get('zh')!;
  const en = languages.get('en')!;
  assert.equal(zh.keyReqMissing, '未提供/未验证');
  assert.equal(zh.keyReqSourceConstraint, '本次补充要求');
  assert.equal(zh.keyReqSourceTemplate, '自动建议（非原话）');
  assert.equal(zh.keyReqSourceOriginal, '用户原话');
  assert.ok(en.keyReqMissing && en.keyReqSourceConstraint && en.keyReqSourceTemplate);

  const helpers = client.__test!;
  assert.equal(helpers.normalizeClientKeyRequirements(undefined), null);
  assert.equal(helpers.normalizeClientKeyRequirements(null), null);
  assert.equal(helpers.normalizeClientKeyRequirements({ schemaVersion: 2 }), null);
  assert.equal(helpers.normalizeClientKeyRequirements({ schemaVersion: 1, goal: {}, hardRequirements: [] }), null);

  assert.match(source, /'data-pe-key-missing': 'true'/);
  assert.match(source, /'data-pe-key-missing-banner': 'true'/);
  assert.match(source, /t\('keyReqMissing'\)[\s\S]{0,80}t\('keyReqMissingHint'\)/);
  assert.match(source, /missing\s*\?\s*h\([\s\S]{0,260}'data-pe-key-section-missing': 'true'[\s\S]{0,120}t\('keyReqMissing'\)/);
  assert.match(source, /const normalized = normalizeClientKeyRequirements\(rewrite && rewrite\.keyRequirements\);/);
});

test('E01 ⑤ 客户端四区渲染、来源标识、引用定位/展开与键盘可达（源码/VM）', () => {
  const { source, client } = loadClient();
  const helpers = client.__test!;
  assert.match(source, /'data-pe-key-requirements': 'true'/);
  assert.match(source, /'data-pe-key-section': section\.key/);
  assert.match(source, /\{ key: 'goal', title: t\('keyReqGoal'\)/);
  assert.match(source, /\{ key: 'hard', title: t\('keyReqHard'\)/);
  assert.match(source, /\{ key: 'pending', title: t\('keyReqPending'\)/);
  assert.match(source, /\{ key: 'suggestions', title: t\('keyReqSuggestions'\)/);
  assert.match(source, /'data-pe-key-source': item\.source/);
  assert.match(source, /'data-pe-key-auto': autoAdded \? 'true' : 'false'/);
  assert.match(source, /'data-pe-key-verified': verified \? 'true' : 'false'/);
  assert.match(source, /type: 'button',[\s\S]{0,260}'aria-expanded'/);
  assert.match(source, /'aria-label': `\$\{mainText\}[\s\S]{0,80}metaLabel/);
  assert.match(source, /function activateKeyRequirement[\s\S]{0,1400}setSelectionRange/);
  assert.match(source, /overflow-y: auto/);
  assert.match(source, /'data-pe-key-quote': 'true'/);
  assert.match(source, /keyReqNoLocate/);

  const resultStart = source.indexOf("{ className: 'pe-card pe-result', key: 'rewrite' }");
  assert.ok(resultStart >= 0);
  const panelIndex = source.indexOf('renderKeyRequirementsPanel(),', resultStart);
  const bannerIndex = source.indexOf('pe-content-fail-banner', resultStart);
  assert.ok(panelIndex > resultStart, '预览正文应调用关键要求面板');
  assert.ok(bannerIndex > resultStart, '失败 banner 应仍在预览中');
  assert.ok(panelIndex < bannerIndex, '关键要求面板必须位于失败 banner 之前');
  const reviewBarIndex = source.indexOf('pe-reviewbar', resultStart);
  assert.ok(reviewBarIndex > resultStart && panelIndex < reviewBarIndex, '关键要求面板必须位于 reviewbar 之前');

  const sourceText = '写一份周报，必须保留三项数据。不要编造事实。';
  const quote = '必须保留三项数据';
  const start = sourceText.indexOf(quote);
  const end = start + quote.length;
  const jumpable = { quote, quoteStart: start, quoteEnd: end, quoteTarget: 'source', verified: true };
  const located = helpers.locateClientKeyQuoteRange(sourceText, jumpable);
  assert.ok(located);
  assert.equal(located.start, start);
  assert.equal(located.end, end);
  const locatedWithoutPos = helpers.locateClientKeyQuoteRange(sourceText, { ...jumpable, quoteStart: null, quoteEnd: null });
  assert.ok(locatedWithoutPos);
  assert.equal(locatedWithoutPos.start, start);
  assert.equal(locatedWithoutPos.end, end);
  assert.equal(helpers.locateClientKeyQuoteRange(sourceText, { ...jumpable, quoteTarget: 'constraint' }), null);
  assert.equal(helpers.locateClientKeyQuoteRange(sourceText, { ...jumpable, verified: false }), null);
  assert.equal(helpers.locateClientKeyQuoteRange(sourceText, { ...jumpable, quoteStart: -1 }), null);
  assert.equal(helpers.locateClientKeyQuoteRange(sourceText, { ...jumpable, quoteStart: sourceText.length, quoteEnd: sourceText.length + quote.length }), null);
  assert.equal(helpers.locateClientKeyQuoteRange(sourceText, { ...jumpable, quoteStart: 0, quoteEnd: quote.length }), null);
  assert.equal(helpers.locateClientKeyQuoteRange(sourceText, { ...jumpable, quote: null }), null);
  assert.equal(helpers.locateClientKeyQuoteRange(sourceText, { ...jumpable, quote: '不存在的引文' }), null);

  const raw = {
    schemaVersion: 1,
    goal: { id: 'goal', text: '撰写 · 文档', quote, quoteStart: start, quoteEnd: end, quoteTarget: 'source', source: 'original', autoAdded: false, verified: true },
    hardRequirements: [],
    pendingQuestions: [
      { id: 'q1', label: '站点', kind: 'text', priority: 'blocking', options: [], quote: null, quoteTarget: 'source', source: 'template', autoAdded: true },
    ],
    suggestions: [
      { id: 's1', slot: 'reader', label: '读者', hint: '写给谁', template: '【待补充：读者】', quote: null, verified: true, source: 'template', autoAdded: true },
    ],
  };
  const normalized = helpers.normalizeClientKeyRequirements(raw);
  assert.ok(normalized);
  assert.equal(normalized.goal.quote, quote);
  assert.equal(normalized.goal.quoteStart, start);
  assert.equal(normalized.pendingQuestions[0].source, 'template');
  assert.equal(normalized.pendingQuestions[0].autoAdded, true);
  assert.equal(normalized.suggestions[0].source, 'template');
  assert.equal(helpers.clientKeyRequirementSourceKey(normalized.goal, 'goal'), 'keyReqSourceOriginal');
  assert.equal(helpers.clientKeyRequirementSourceKey(normalized.pendingQuestions[0], 'pending'), 'keyReqTemplateQuestion');
  assert.equal(helpers.clientKeyRequirementSourceKey(normalized.suggestions[0], 'suggestions'), 'keyReqSourceTemplate');
  assert.equal(helpers.clientKeyRequirementVerified(normalized.goal), true);
  assert.equal(helpers.clientKeyRequirementVerified(normalized.pendingQuestions[0]), false);
  assert.equal(helpers.clientKeyRequirementVerified(normalized.suggestions[0]), true);
});

test('E01 ⑥ 客户端版本/恢复快照不持久化 keyRequirements', () => {
  const { client } = loadClient();
  const helpers = client.__test!;
  const keyRequirements = buildKeyRequirements({
    sourceText: SOURCE_TEXT,
    constraintText: CONSTRAINT_TEXT,
    decision: makeDecision(),
    questionBundle: makeQuestions(4),
  });
  const payload = {
    id: 'rw-e01-snapshot',
    text: '快照正文',
    stage: 'expand',
    provider: 'profile',
    model: 'stub-model',
    durationMs: 1,
    questions: [],
    assumptions: [],
    keyRequirements,
  };
  const version = helpers.buildRewriteVersion(payload, SOURCE_TEXT, '2026-12-30T00:00:00.000Z', {});
  assert.equal(Object.prototype.hasOwnProperty.call(version, 'keyRequirements'), false);
  assert.equal(JSON.stringify(version).includes('keyRequirements'), false);
  const restored = helpers.buildRestoredRewrite(payload, 'version', {});
  assert.equal(restored.restored, true);
  assert.equal(Object.prototype.hasOwnProperty.call(restored, 'keyRequirements'), false);
  assert.equal(JSON.stringify(restored).includes('keyRequirements'), false);
});

test('E01 ⑦ 服务端 /rewrite 与 /rewrite/stream done 同结构，pending 全量而旧 questions 仍为 2', async () => {
  const plain = mountRoute({ llm: { complete: async () => ({ text: ROUTE_FINAL }) } });
  const streaming = mountRoute({ llm: { complete: async () => ({ text: ROUTE_FINAL }) } });
  try {
    const body = {
      ...REFINE_BODY,
      sourceText: ROUTE_SOURCE,
      sessionId: 'sess-e01-plain',
      requestId: 'req-e01-plain',
    };
    const plainRes = await call(plain.server, 'POST', '/rewrite', body);
    const streamRes = await call(streaming.server, 'POST', '/rewrite/stream', {
      ...body,
      sessionId: 'sess-e01-stream',
      requestId: 'req-e01-stream',
    });
    assert.equal(plainRes.body.ok, true, JSON.stringify(plainRes.body).slice(0, 300));
    assert.ok(plainRes.body.keyRequirements, '成功 /rewrite 必须带 keyRequirements');
    assert.equal(plainRes.body.keyRequirements.schemaVersion, 1);
    const events = streamEvents(streamRes.raw);
    const done = events.find((event) => event.type === 'done');
    assert.ok(done, `流式必须有 done 事件: ${streamRes.raw.slice(0, 300)}`);
    assert.ok(done!.payload.keyRequirements, '成功 done payload 必须带 keyRequirements');
    assert.deepEqual(done!.payload.keyRequirements, plainRes.body.keyRequirements, '/rewrite 与 stream done 的 keyRequirements 必须同结构');
    for (const key of ['schemaVersion', 'stage', 'build', 'text', 'deliveryCheck', 'outcome', 'modelSource', 'contentIssues', 'questions', 'assumptions']) {
      assert.ok(key in plainRes.body, `旧字段 ${key} 仍应在 /rewrite 顶层`);
      assert.ok(key in done!.payload, `旧字段 ${key} 仍应在 stream done 顶层`);
    }
    assert.ok(Array.isArray(plainRes.body.questions));
    assert.ok(plainRes.body.questions.length <= 2, '旧 response.questions 必须继续最多 2 条');
    assert.ok(plainRes.body.keyRequirements.pendingQuestions.length > 2, 'keyRequirements.pendingQuestions 必须包含 >2 的全部问题');
    assert.equal(plainRes.body.keyRequirements.pendingQuestions.length, 3);
    assert.ok(plainRes.body.keyRequirements.goal.quote);
    assert.equal(plainRes.body.keyRequirements.goal.quote, '写一份周报，必须保留三项数据。');
    assert.equal(plainRes.body.keyRequirements.goal.quoteStart, ROUTE_SOURCE.indexOf('写一份周报，必须保留三项数据。'));
    assert.equal(plain.llmCalls(), 1);
    assert.equal(streaming.llmCalls(), 1);
    assert.equal(plain.fetchCalls(), 0);
    assert.equal(streaming.fetchCalls(), 0);
  } finally {
    plain.cleanup();
    streaming.cleanup();
  }
});

test('E01 ⑧ 服务端成功响应的 keyRequirements 不写 results / lastRewrite / history', async () => {
  const env = mountRoute({ llm: { complete: async () => ({ text: GOOD_FINAL }) } });
  try {
    const res = await call(env.server, 'POST', '/rewrite', {
      ...REFINE_BODY,
      sessionId: 'sess-e01-persist',
      requestId: 'req-e01-persist',
    });
    assert.equal(res.body.ok, true, JSON.stringify(res.body).slice(0, 300));
    assert.ok(res.body.keyRequirements);
    assert.equal(existsSync(join(env.dir, RESULTS_FILE)), true, 'refine 成功记录仍正常落盘');
    const disk = readFileSync(join(env.dir, RESULTS_FILE), 'utf8');
    assert.equal(disk.includes('keyRequirements'), false, 'results.jsonl 不得包含 keyRequirements');
    const state = await call(env.server, 'GET', '/state');
    assert.equal(JSON.stringify(state.body.lastRewrite ?? {}).includes('keyRequirements'), false, 'lastRewrite 不得包含 keyRequirements');
    const hist = await call(env.server, 'GET', '/history');
    assert.equal(JSON.stringify(hist.body).includes('keyRequirements'), false, 'history 不得包含 keyRequirements');
    assert.equal(env.llmCalls(), 1);
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('E01 ⑨ 敏感拦截 A-87：/rewrite 与 stream 无 keyRequirements 且不回显 secretText', async () => {
  const secretText = 'sk-e01sensitive1234567890';
  const env = mountRoute({ llm: { complete: async () => ({ text: '不应调用' }) } });
  try {
    const sensitive = await call(env.server, 'POST', '/rewrite', {
      ...REFINE_BODY,
      text: `正常内容 ${secretText}`,
    });
    assert.equal(sensitive.body.ok, false);
    assert.equal(sensitive.body.error, 'sensitive_blocked');
    assert.equal(Object.prototype.hasOwnProperty.call(sensitive.body, 'keyRequirements'), false);
    assert.equal(JSON.stringify(sensitive.body).includes(secretText), false, '敏感拦截不得回显原文');
    assert.equal('keyRequirements' in sensitive.body, false);

    const streamSensitive = await call(env.server, 'POST', '/rewrite/stream', {
      ...REFINE_BODY,
      text: `正常内容 ${secretText}`,
    });
    const events = streamEvents(streamSensitive.raw);
    const err = events.find((event) => event.type === 'error');
    assert.ok(err, '流式敏感拦截必须有 error 事件');
    assert.equal(Object.prototype.hasOwnProperty.call(err!, 'keyRequirements'), false);
    assert.equal(events.some((event) => event.type === 'done'), false);
    assert.equal(JSON.stringify(events).includes(secretText), false);
    assert.equal(env.llmCalls(), 0);
    assert.equal(env.fetchCalls(), 0);
    assert.equal(existsSync(join(env.dir, RESULTS_FILE)), false);
  } finally {
    env.cleanup();
  }
});

test('E01 ⑩ 其他错误早退（405/策略拒绝/参数非法/缺参/catch）不带 keyRequirements', async () => {
  const env = mountRoute({ llm: { complete: async () => ({ text: '不应调用' }) } });
  try {
    const method = await call(env.server, 'GET', '/rewrite');
    assert.equal(method.status, 405);
    assert.equal(method.body.ok, false);
    assert.equal('keyRequirements' in method.body, false);

    const badStage = await call(env.server, 'POST', '/rewrite', { ...REFINE_BODY, stage: 'bogus' });
    assert.equal(badStage.body.ok, false);
    assert.equal('keyRequirements' in badStage.body, false);

    const empty = await call(env.server, 'POST', '/rewrite', { ...REFINE_BODY, text: '' });
    assert.equal(empty.body.error, 'refine_missing_input');
    assert.equal('keyRequirements' in empty.body, false);

    const malformed = await call(env.server, 'POST', '/rewrite', '{');
    assert.equal(malformed.body.ok, false);
    assert.equal('keyRequirements' in malformed.body, false);

    env.allow.value = false;
    const denied = await call(env.server, 'POST', '/rewrite', REFINE_BODY);
    assert.equal(denied.body.ok, false);
    assert.equal(denied.body.error, 'access_denied');
    assert.equal('keyRequirements' in denied.body, false);
    const deniedStream = await call(env.server, 'POST', '/rewrite/stream', REFINE_BODY);
    const events = streamEvents(deniedStream.raw);
    const err = events.find((event) => event.type === 'error');
    assert.ok(err, '流式策略拒绝必须有 error 事件');
    assert.equal('keyRequirements' in err!, false);
    assert.equal(events.some((event) => event.type === 'done'), false);
    assert.equal(env.llmCalls(), 0);
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('E01 ⑪ trace 开启时成功仍带 keyRequirements 但不落盘', async () => {
  const env = mountRoute({ llm: { complete: async () => ({ text: GOOD_FINAL }) } });
  try {
    const traced = await call(env.server, 'POST', '/session/trace', { sessionId: 'sess-e01-trace', trace: true });
    assert.equal(traced.body.ok, true);
    const res = await call(env.server, 'POST', '/rewrite', {
      ...REFINE_BODY,
      sessionId: 'sess-e01-trace',
      requestId: 'req-e01-trace',
    });
    assert.equal(res.body.ok, true, JSON.stringify(res.body).slice(0, 300));
    assert.ok(res.body.keyRequirements, 'trace 开启时成功响应仍可带 keyRequirements');
    assert.equal(res.body.persisted, false);
    assert.equal(res.body.outcome.retention.status, 'skipped');
    assert.equal(res.body.outcome.retention.reason, 'trace');
    assert.equal(existsSync(join(env.dir, RESULTS_FILE)), false, 'trace 不得写 results');
    const hist = await call(env.server, 'GET', '/history?sessionId=sess-e01-trace');
    assert.equal(hist.body.items.length, 0);
    assert.equal(env.llmCalls(), 1);
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('E01 ⑫ persistence.enabled=false 时成功仍带 keyRequirements 但不落盘', async () => {
  const env = mountRoute({
    profile: defaultProfile({ persistence: { enabled: false } }),
    llm: { complete: async () => ({ text: GOOD_FINAL }) },
  });
  try {
    const res = await call(env.server, 'POST', '/rewrite', {
      ...REFINE_BODY,
      sessionId: 'sess-e01-nopersist',
      requestId: 'req-e01-nopersist',
    });
    assert.equal(res.body.ok, true, JSON.stringify(res.body).slice(0, 300));
    assert.ok(res.body.keyRequirements, '关闭持久化时成功响应仍可带 keyRequirements');
    assert.equal(res.body.persisted, false);
    assert.equal(res.body.outcome.retention.status, 'skipped');
    assert.equal(res.body.outcome.retention.reason, 'persistence_disabled');
    assert.equal(existsSync(join(env.dir, RESULTS_FILE)), false, '关闭持久化不得写 results');
    assert.equal(env.llmCalls(), 1);
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('E01 ⑬ 0 真实模型/0 真实外连/0 真实等待：关键要求纯本地确定性', () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error('E01 禁止真实外连');
  }) as unknown as typeof fetch;
  try {
    const input = {
      sourceText: SOURCE_TEXT,
      constraintText: CONSTRAINT_TEXT,
      decision: makeDecision(),
      questionBundle: makeQuestions(4),
    };
    const first = buildKeyRequirements(input);
    const second = buildKeyRequirements(input);
    assert.deepEqual(first, second, '纯函数输出必须确定且可复现');
    assert.equal(input.sourceText, SOURCE_TEXT);
    assert.equal(input.constraintText, CONSTRAINT_TEXT);
    assert.equal(fetchCalls, 0);
    assert.equal(verifyQuoteSpan(SOURCE_TEXT, '写一份周报，必须保留三项数据。', 0, '写一份周报，必须保留三项数据。'.length), true);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(fetchCalls, 0);
});