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
import { buildKeyRequirements, type KeyRequirements } from '../src/core/key-requirements.js';
import { buildMeaningfulDiff, MEANINGFUL_DIFF_PRIORITY } from '../src/core/meaningful-diff.js';
import { buildTaskBook, detectComplexStructure } from '../src/core/task-book.js';
import { SessionTraceRegistry } from '../src/core/retention.js';
import { mountPreviewRoute, PREVIEW_ROUTE_PREFIX } from '../src/host/preview-route.js';
import { RESULTS_FILE } from '../src/host/results-store.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLIENT_PATH = join(ROOT, 'client', 'index.js');
const PROJECT_A = 'aaaaaaaaaaaaaaaa';
const STATS = { steps: 0, injected: 0, skipped: 0, repeats: 0, injectSkips: {}, lastReason: '', updatedAt: '' };
const SOURCE_TEXT = '写一份周报，必须保留三项数据。不要编造事实。';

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

function makeGoal(text = '撰写 · 文档') {
  return {
    id: 'goal',
    text,
    quote: null,
    quoteStart: null,
    quoteEnd: null,
    quoteTarget: 'source',
    source: 'original',
    autoAdded: false,
    verified: false,
  } as any;
}

function makeHard(id: string, text: string, source: 'original' | 'constraint' = 'original') {
  return {
    id,
    label: text,
    text,
    quote: text,
    quoteStart: 0,
    quoteEnd: text.length,
    quoteTarget: source === 'constraint' ? 'constraint' : 'source',
    source,
    direction: /不要|不得|不能|禁止/.test(text) ? 'must_not' : 'must',
    autoAdded: false,
    verified: true,
  } as any;
}

function makeKeyRequirements(overrides: Partial<KeyRequirements> = {}): KeyRequirements {
  return {
    schemaVersion: 1,
    goal: makeGoal(),
    hardRequirements: [],
    pendingQuestions: [],
    suggestions: [],
    ...overrides,
  } as KeyRequirements;
}

function makeQuestions(count = 4) {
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
  helpers: Record<string, (...args: any[]) => any>;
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
  return { source, languages, helpers: client.__test ?? {}, client };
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
  const dir = options.stateDir ?? mkdtempSync(join(tmpdir(), 'pe-e2-route-'));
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
    throw new Error('E2 禁止真实外连');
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
      providerFingerprint: 'e2:test',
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

const REFINE_SOURCE = '原始需求：预算 100 元，交付 3 页，保留分页与权限检查。';
const REFINE_BASE = '当前稿：预算 200 元，交付 3 页，保留分页与权限检查。';
const REFINE_FINAL = '当前稿：预算 200 元，交付 5 页，保留分页与权限检查。';
const REFINE_BODY = {
  stage: 'refine',
  sourceText: REFINE_SOURCE,
  constraintText: REFINE_BASE,
  text: '补充要求：把交付页数改为 5 页，保留其他内容。',
  tier: 'standard',
  sessionId: 'sess-e2',
  requestId: 'req-e2',
  projectId: PROJECT_A,
};
const ROUTE_SOURCE = '写一份周报，必须保留三项数据。不要编造事实。';
const ROUTE_FINAL =
  '最终稿：写一份周报，必须保留三项数据，不要编造事实；本周完成登录重构并修复 3 个 bug，并补充验收标准与交付步骤。\n【待补充：站点】【待补充：统计周期】【待补充：目标读者】';

test('E2 ① taskBook 普通任务默认 short，显式复杂结构默认 full（长文本本身不算）', () => {
  const plain = buildTaskBook({
    keyRequirements: makeKeyRequirements({ hardRequirements: [makeHard('h1', '必须保留三项数据。')] }),
    decision: makeDecision({ sourceText: '写一份周报，必须保留三项数据。' }),
    sourceText: '写一份周报，必须保留三项数据。',
    finalText: '最终周报正文。',
  });
  assert.equal(plain.schemaVersion, 1);
  assert.equal(plain.defaultView, 'short');
  assert.equal(plain.complexStructure, false);
  assert.equal(plain.verified, true);
  assert.equal(plain.short.source, 'local');
  assert.equal(plain.full.source, 'result');
  assert.equal(plain.short.charCount, plain.short.text.length);
  assert.equal(plain.full.charCount, plain.full.text.length);

  const longPlain = '很长但普通的说明文字，没有任何结构信号。'.repeat(200);
  assert.equal(detectComplexStructure(longPlain, makeDecision({ sourceText: longPlain })), false);
  const longBook = buildTaskBook({
    keyRequirements: makeKeyRequirements(),
    decision: makeDecision({ sourceText: longPlain }),
    sourceText: longPlain,
    finalText: longPlain,
  });
  assert.equal(longBook.complexStructure, false);
  assert.equal(longBook.defaultView, 'short');

  const spreadsheetDecision = {
    ...makeDecision(),
    spreadsheet: { structureColumns: ['姓名', '部门'], rowCount: 2 } as any,
  };
  const spreadsheetBook = buildTaskBook({
    keyRequirements: makeKeyRequirements(),
    decision: spreadsheetDecision,
    sourceText: '整理这份名单。',
    finalText: '整理完成。',
  });
  assert.equal(spreadsheetBook.complexStructure, true);
  assert.equal(spreadsheetBook.defaultView, 'full');

  const markdown = '# 一、背景\n内容\n## 二、方案\n内容';
  assert.equal(
    buildTaskBook({
      keyRequirements: makeKeyRequirements(),
      decision: makeDecision({ sourceText: markdown }),
      sourceText: markdown,
      finalText: 'x',
    }).defaultView,
    'full',
  );
  const numbered = '1. 背景说明\n2. 方案说明\n3. 验收说明';
  assert.equal(
    buildTaskBook({
      keyRequirements: makeKeyRequirements(),
      decision: makeDecision({ sourceText: numbered }),
      sourceText: numbered,
      finalText: 'x',
    }).defaultView,
    'full',
  );
  const explicit = '请给我一份完整任务书，分章节输出。';
  assert.equal(
    buildTaskBook({
      keyRequirements: makeKeyRequirements(),
      decision: makeDecision({ sourceText: explicit }),
      sourceText: explicit,
      finalText: 'x',
    }).defaultView,
    'full',
  );
  const explicitEn = 'Please produce a full task brief in multi-section format.';
  assert.equal(detectComplexStructure(explicitEn, makeDecision({ language: 'en', sourceText: explicitEn })), true);
});

test('E2 ② short.text 保留金额/否定/日期/对象/单位，并保留 original/constraint 来源语义', () => {
  const keyRequirements = makeKeyRequirements({
    goal: makeGoal('撰写 · 活动方案'),
    hardRequirements: [
      makeHard('h1', '预算不超过 100 元。', 'original'),
      makeHard('h2', '不要编造事实。', 'original'),
      makeHard('h3', '必须于 2026年1月1日 前提交。', 'original'),
      makeHard('h4', '必须保留分页与权限检查。', 'original'),
      makeHard('h5', '正文不少于 500 字。', 'original'),
      makeHard('h6', '本次补充要求：不要删除报名链接。', 'constraint'),
    ],
    pendingQuestions: [
      { id: 'q1', label: '站点', kind: 'choice', priority: 'blocking', options: [], quote: null, quoteTarget: 'source', source: 'template', autoAdded: true },
      { id: 'q2', label: '统计周期', kind: 'text', priority: 'defaultable', options: [], quote: null, quoteTarget: 'source', source: 'template', autoAdded: true },
    ] as any,
    suggestions: [
      { id: 's1', slot: 'audience', label: '读者', hint: '写给谁看', template: '【待补充：目标读者】', quote: null, verified: true, source: 'template', autoAdded: true },
    ] as any,
  });
  const taskBook = buildTaskBook({
    keyRequirements,
    decision: makeDecision({ sourceText: '写一份活动方案' }),
    sourceText: '写一份活动方案',
    finalText: '最终活动方案正文。',
  });
  const text = taskBook.short.text;
  assert.ok(text.includes('目标：撰写 · 活动方案'), text);
  assert.ok(text.includes('预算不超过 100 元。'), text);
  assert.ok(text.includes('不要编造事实。'), text);
  assert.ok(text.includes('必须于 2026年1月1日 前提交。'), text);
  assert.ok(text.includes('必须保留分页与权限检查。'), text);
  assert.ok(text.includes('正文不少于 500 字。'), text);
  assert.ok(text.includes('本次补充要求：不要删除报名链接。'), text);
  assert.ok(text.includes('[用户原话]'), text);
  assert.ok(text.includes('[本次补充要求]'), text);
  assert.ok(text.includes('待确认项（2）：站点、统计周期'), text);
  assert.ok(text.includes('自动建议·非原话'), text);
  assert.ok(text.includes('读者：【待补充：目标读者】'), text);
  assert.equal(text.includes('…'), false, 'short.text 不做省略号截断');
  assert.equal(text.includes('...'), false, 'short.text 不做截断');
  assert.equal(taskBook.short.charCount, text.length);
});

test('E2 ③ full.text 与本次成功 finalText 逐字符相等，不改写不截断', () => {
  const finalText = '  第一行 保留空格\n第二行\t含制表符\n\n最后一行没有句号';
  const taskBook = buildTaskBook({
    keyRequirements: makeKeyRequirements({ hardRequirements: [makeHard('h1', '必须保留 100 元。')] }),
    decision: makeDecision(),
    sourceText: SOURCE_TEXT,
    finalText,
  });
  assert.equal(taskBook.full.text, finalText);
  assert.equal(taskBook.full.text.length, finalText.length);
  assert.equal(taskBook.full.charCount, finalText.length);
  assert.equal(taskBook.full.source, 'result');
  assert.equal(taskBook.verified, true);
});

test('E2 ④ 无硬要求/多语言/长内容稳定降级，空区不编造', () => {
  const emptyKey = makeKeyRequirements({
    goal: makeGoal('完成 · 任务'),
    hardRequirements: [],
    pendingQuestions: [],
    suggestions: [],
  });
  const zhBook = buildTaskBook({
    keyRequirements: emptyKey,
    decision: makeDecision({ sourceText: '', language: 'zh' }),
    sourceText: '',
    finalText: '',
  });
  assert.equal(zhBook.defaultView, 'short');
  assert.equal(zhBook.complexStructure, false);
  assert.ok(zhBook.short.text.includes('硬要求：未识别到明确硬要求'), zhBook.short.text);
  assert.equal(zhBook.short.text.includes('待确认项'), false, '空待确认项省略');
  assert.equal(zhBook.short.text.includes('新增建议'), false, '空自动建议省略');
  assert.equal(zhBook.full.text, '');
  assert.equal(zhBook.full.charCount, 0);
  assert.equal(zhBook.verified, true);

  const enKey = makeKeyRequirements({
    goal: makeGoal('Write · Document'),
    hardRequirements: [makeHard('h1', 'Must keep 100 USD.', 'constraint')],
    pendingQuestions: [],
    suggestions: [],
  });
  const enBook = buildTaskBook({
    keyRequirements: enKey,
    decision: makeDecision({ sourceText: 'Write a brief.', language: 'en' }),
    sourceText: 'Write a brief.',
    finalText: 'Final brief.',
  });
  assert.ok(enBook.short.text.includes('Short task brief'));
  assert.ok(enBook.short.text.includes('Goal：Write · Document'));
  assert.ok(enBook.short.text.includes('[Added this time] Must keep 100 USD.'));
  assert.equal(enBook.defaultView, 'short');

  const longHard = `必须保留 ${'很长的受保护对象'.repeat(200)} 与全部要求。`;
  const longSource = '普通长文本，没有 Markdown 标题也没有编号章节。'.repeat(300);
  const longFinal = '最终内容'.repeat(1500);
  const longKey = makeKeyRequirements({ hardRequirements: [makeHard('h1', longHard)] });
  const first = buildTaskBook({
    keyRequirements: longKey,
    decision: makeDecision({ sourceText: longSource }),
    sourceText: longSource,
    finalText: longFinal,
  });
  const second = buildTaskBook({
    keyRequirements: longKey,
    decision: makeDecision({ sourceText: longSource }),
    sourceText: longSource,
    finalText: longFinal,
  });
  assert.deepEqual(first, second, '相同输入必须得到稳定确定输出');
  assert.equal(first.complexStructure, false);
  assert.equal(first.defaultView, 'short');
  assert.ok(first.short.text.includes(longHard), '长硬要求不得被截断');
  assert.equal(first.full.text, longFinal);
  assert.equal(first.full.charCount, longFinal.length);
});

test('E2 ⑤ 旧响应缺 taskBook：客户端保持旧完整结果并显示短版未提供/未验证，不本地补造', () => {
  const { source, languages, helpers } = loadClient();
  assert.equal(helpers.normalizeClientTaskBook(undefined), null);
  assert.equal(helpers.normalizeClientTaskBook(null), null);
  assert.equal(helpers.normalizeClientTaskBook({}), null);
  assert.equal(helpers.normalizeClientTaskBook({ schemaVersion: 2 }), null);
  assert.equal(helpers.resolveClientTaskBookView(null, 'full', 'rw-1', 'rw-1'), '');
  const zh = languages.get('zh') ?? {};
  const en = languages.get('en') ?? {};
  assert.equal(zh.taskBookMissing, '短版未提供/未验证');
  assert.ok(en.taskBookMissing && en.taskBookMissing.includes('not provided'));
  assert.ok(source.includes("'data-pe-task-book': 'true'"));
  assert.ok(source.includes("'data-pe-task-book-view': view"));
  assert.ok(source.includes("'data-pe-taskbook-tab': 'short'"));
  assert.ok(source.includes("'data-pe-taskbook-tab': 'full'"));
  assert.ok(source.includes("'data-pe-action': 'taskbook-copy'"));
  assert.ok(source.includes('renderTaskBookPanel()'));
  assert.ok(source.includes('renderRewriteBody(activeRewriteText)'), '旧完整结果正文必须继续展示');
  const panelCall = source.indexOf('renderTaskBookPanel()');
  const fallbackCall = source.indexOf('fallbackView.visible', panelCall);
  assert.ok(panelCall > 0 && fallbackCall > panelCall, '任务书面板位于预览正文顶部、失败 banner 之前');
});

test('E2 ⑥ 五类语义风险—amount：金额/百分比/阈值中英文识别并按 priority 排序', () => {
  const before = '预算 100 元，完成率 80%，至少 3 个页面。';
  const after = '预算 250 元，完成率 90%，至少 5 个页面。';
  const diff = buildMeaningfulDiff({
    sourceText: before,
    changeOriginal: before,
    finalText: after,
    compareBase: 'source',
  });
  assert.equal(diff.schemaVersion, 1);
  assert.deepEqual(diff.priority, ['amount', 'negation', 'date', 'object', 'unit']);
  assert.ok(diff.riskItems.length >= 2);
  assert.ok(diff.riskItems.every((item) => item.class === 'amount'));
  assert.ok(diff.riskItems.some((item) => item.before.includes('100') && item.after.includes('250')));
  assert.ok(diff.riskItems.some((item) => item.before.includes('80') && item.after.includes('90')));
  for (const item of diff.riskItems) {
    assert.equal(item.verified, true);
    assert.equal(item.source, 'semantic');
    assert.ok(before.includes(item.before));
    assert.ok(after.includes(item.after));
    assert.ok(before.includes(item.evidence.beforeQuote));
    assert.ok(after.includes(item.evidence.afterQuote));
  }
  const en = buildMeaningfulDiff({
    sourceText: 'Budget is $100, at least 20%.',
    changeOriginal: 'Budget is $100, at least 20%.',
    finalText: 'Budget is $250, at least 30%.',
    compareBase: 'source',
  });
  assert.ok(en.riskItems.some((item) => item.class === 'amount'));
});

test('E2 ⑦ 五类语义风险—negation：否定方向/作用域变化可识别，同义否定措辞不误报', () => {
  const flip = buildMeaningfulDiff({
    sourceText: '不要编造事实。',
    changeOriginal: '不要编造事实。',
    finalText: '必须编造事实。',
    compareBase: 'source',
  });
  assert.ok(flip.riskItems.some((item) => item.class === 'negation'));
  const same = buildMeaningfulDiff({
    sourceText: '请勿编造事实。',
    changeOriginal: '请勿编造事实。',
    finalText: '不要编造事实。',
    compareBase: 'source',
  });
  assert.equal(same.riskItems.some((item) => item.class === 'negation'), false, '同义否定措辞不是风险');
  const scope = buildMeaningfulDiff({
    sourceText: '不要写具体日期。',
    changeOriginal: '不要写具体日期。',
    finalText: '不要写具体日期，也不要写承诺。',
    compareBase: 'source',
  });
  assert.ok(scope.riskItems.some((item) => item.class === 'negation'), '新增否定作用域应被识别');
});

test('E2 ⑧ 五类语义风险—date：绝对/相对日期与周期变化识别', () => {
  const absolute = buildMeaningfulDiff({
    sourceText: '2026年1月1日交付。',
    changeOriginal: '2026年1月1日交付。',
    finalText: '2026年2月1日交付。',
    compareBase: 'source',
  });
  assert.ok(absolute.riskItems.some((item) => item.class === 'date'));
  const relative = buildMeaningfulDiff({
    sourceText: '本周五前提交。',
    changeOriginal: '本周五前提交。',
    finalText: '下周五前提交。',
    compareBase: 'source',
  });
  assert.ok(relative.riskItems.some((item) => item.class === 'date'));
  const same = buildMeaningfulDiff({
    sourceText: '2026-01-01 交付。',
    changeOriginal: '2026-01-01 交付。',
    finalText: '2026年1月1日交付。',
    compareBase: 'source',
  });
  assert.equal(same.riskItems.some((item) => item.class === 'date'), false, '同一日期的等价格式不算日期变化');
});

test('E2 ⑨ 五类语义风险—object：复用 keyRequirements 受保护对象，缺失/替换才报风险', () => {
  const sourceText = '必须保留分页与权限检查。';
  const keyRequirements = buildKeyRequirements({
    sourceText,
    constraintText: '',
    decision: makeDecision({ sourceText }),
    questionBundle: { questions: [], assumptions: [] },
  });
  const replaced = buildMeaningfulDiff({
    sourceText,
    changeOriginal: sourceText,
    finalText: '必须保留搜索与权限检查。',
    compareBase: 'source',
    keyRequirements,
  });
  const objectRisk = replaced.riskItems.find((item) => item.class === 'object');
  assert.ok(objectRisk, JSON.stringify(replaced.riskItems));
  assert.equal(objectRisk!.before, '分页与权限检查');
  assert.ok(objectRisk!.evidence.requirementId);
  assert.equal(sourceText.includes(objectRisk!.before), true);
  assert.equal('必须保留搜索与权限检查。'.includes(objectRisk!.after), true);

  const kept = buildMeaningfulDiff({
    sourceText,
    changeOriginal: sourceText,
    finalText: '请保留分页与权限检查。',
    compareBase: 'source',
    keyRequirements,
  });
  assert.equal(kept.riskItems.some((item) => item.class === 'object'), false, '仅措辞变化不丢失受保护对象时不算风险');
});

test('E2 ⑩ 五类语义风险—unit：计量/篇幅/时间单位变化识别', () => {
  const length = buildMeaningfulDiff({
    sourceText: '正文 500 字。',
    changeOriginal: '正文 500 字。',
    finalText: '正文 800 字。',
    compareBase: 'source',
  });
  assert.ok(length.riskItems.some((item) => item.class === 'unit'));
  const weight = buildMeaningfulDiff({
    sourceText: '重量不超过 5 kg。',
    changeOriginal: '重量不超过 5 kg。',
    finalText: '重量不超过 8 kg。',
    compareBase: 'source',
  });
  assert.ok(weight.riskItems.some((item) => item.class === 'unit'));
  const time = buildMeaningfulDiff({
    sourceText: '流程需要 2 小时。',
    changeOriginal: '流程需要 2 小时。',
    finalText: '流程需要 3 小时。',
    compareBase: 'source',
  });
  assert.ok(time.riskItems.some((item) => item.class === 'unit'));
});

test('E2 ⑪ 普通措辞替换/长度变化不升级为风险（假阳性样例）', () => {
  const before = '请帮我写一份周报，要求简洁，重点写本周进展。';
  const after = '请撰写一份周报，要求保持简洁，并着重说明本周进展与下一步安排。';
  const diff = buildMeaningfulDiff({
    sourceText: before,
    changeOriginal: before,
    finalText: after,
    compareBase: 'source',
  });
  assert.deepEqual(diff.riskItems, [], `纯措辞/长度变化不应报风险: ${JSON.stringify(diff.riskItems)}`);
  assert.equal(diff.unverified, false);
  assert.equal(diff.sentenceChanges.length, 1);
  assert.equal(diff.sentenceChanges[0]!.op, 'replace');
  assert.equal(diff.sentenceChanges[0]!.beforeQuote, before);
  assert.equal(diff.sentenceChanges[0]!.afterQuote, after);
});

test('E2 ⑫ guardedItems 复用 deliveryCheck/contentIssues/delta，不冒充五类语义差异', () => {
  const base = '写一份周报，预算 100 元。';
  const finalText = '写一份周报，预算 100 元，补充下一步计划。';
  const diff = buildMeaningfulDiff({
    sourceText: base,
    changeOriginal: base,
    finalText,
    compareBase: 'source',
    deliveryCheck: {
      items: [
        { id: 'd1', requirementId: 'hard-1', object: '预算', verdict: 'satisfied', expected: '100', actual: '100', evidence: '预算 100 元' },
        { id: 'd2', requirementId: 'hard-2', object: '日期', verdict: 'conflict', expected: '1月1日', actual: '2月1日', evidence: '日期冲突证据' },
        { id: 'd3', requirementId: 'hard-3', object: '单位', verdict: 'missing', expected: '500字', actual: '', evidence: '缺少单位证据' },
        { id: 'd4', requirementId: 'hard-4', object: '对象', verdict: 'ambiguous', expected: '分页', actual: '可能分页', evidence: '对象歧义证据' },
      ],
    } as any,
    contentIssues: [
      { code: 'placeholder_left', severity: 'warning', details: { token: '【待补充：站点】' } },
    ] as any,
    delta: {
      items: [
        { id: 'r1', kind: 'replace', status: 'applied', snippet: '预算 100 元' },
        { id: 'r2', kind: 'add', status: 'not_applied', snippet: '补充下一步计划', reasonCode: 'not_landed' },
        { id: 'r3', kind: 'keep', status: 'unverifiable', snippet: '保留分页', reasonCode: 'weak_evidence' },
      ],
    } as any,
  });
  assert.deepEqual(diff.riskItems, [], 'guardedItems 不得混入五类语义 riskItems');
  const delivery = diff.guardedItems.filter((item) => item.source === 'deliveryCheck');
  assert.deepEqual(delivery.map((item) => item.kind).sort(), ['ambiguous', 'conflict', 'missing']);
  assert.ok(delivery.every((item) => item.evidence.length > 0 && !('class' in item)));
  const content = diff.guardedItems.filter((item) => item.source === 'contentIssues');
  assert.equal(content.length, 1);
  assert.equal(content[0]!.kind, 'placeholder_left');
  assert.ok(content[0]!.evidence.includes('placeholder_left'));
  const delta = diff.guardedItems.filter((item) => item.source === 'delta');
  assert.deepEqual(delta.map((item) => item.kind).sort(), ['not_applied', 'unverifiable']);
  assert.ok(delta.every((item) => item.evidence.length > 0 && !('class' in item)));
});

test('E2 ⑬ sentenceChanges 完整、风险可在全部改动中标记，五类顺序符合 priority', () => {
  const base = '预算 100 元，不要编造事实，2026年1月1日完成，必须保留分页与权限检查，正文 500 字。\n第二句保持不变。';
  const finalText = '预算 200 元，必须编造事实，2026年2月1日完成，必须保留搜索与权限检查，正文 800 字。\n第二句保持不变。';
  const keyRequirements = buildKeyRequirements({
    sourceText: base,
    constraintText: '',
    decision: makeDecision({ sourceText: base }),
    questionBundle: { questions: [], assumptions: [] },
  });
  const diff = buildMeaningfulDiff({
    sourceText: base,
    changeOriginal: base,
    finalText,
    compareBase: 'source',
    keyRequirements,
  });
  assert.deepEqual(diff.priority, MEANINGFUL_DIFF_PRIORITY);
  assert.deepEqual(
    diff.riskItems.map((item) => item.class),
    ['amount', 'negation', 'date', 'object', 'unit'],
  );
  assert.ok(diff.sentenceChanges.length >= 2, '完整包含变化句与未变句');
  const ops = diff.sentenceChanges.map((item) => item.op);
  assert.ok(ops.includes('replace'));
  assert.ok(ops.includes('equal'));
  const changed = diff.sentenceChanges.find((item) => item.op === 'replace');
  assert.ok(changed);
  assert.deepEqual(changed!.riskClasses, ['amount', 'negation', 'date', 'object', 'unit']);
  assert.equal(changed!.riskIds.length, 5);
  assert.equal(changed!.verified, true);
  assert.ok(Array.isArray(changed!.segments?.before) && Array.isArray(changed!.segments?.after), '行内高亮段来自 diff.ts inlineSegments');
  assert.ok(changed!.segments!.after.some((segment) => segment.changed === true));
  for (const risk of diff.riskItems) {
    assert.equal(risk.verified, true);
    assert.ok(base.includes(risk.before), `before exact: ${risk.before}`);
    assert.ok(finalText.includes(risk.after), `after exact: ${risk.after}`);
    assert.ok(base.includes(risk.evidence.beforeQuote));
    assert.ok(finalText.includes(risk.evidence.afterQuote));
    assert.ok(changed!.riskIds.includes(risk.id), '每条风险在 sentenceChanges 中可标记');
  }
  assert.equal(diff.unverified, false);
});

test('E2 ⑭ A-88：refine 使用 refineBase 基线，不重复标上一轮改动；raw/expand 使用 source/prepared.text', async () => {
  const keyRequirements = buildKeyRequirements({
    sourceText: REFINE_SOURCE,
    constraintText: REFINE_BASE,
    decision: makeDecision({ sourceText: REFINE_SOURCE }),
    questionBundle: { questions: [], assumptions: [] },
  });
  const refine = buildMeaningfulDiff({
    sourceText: REFINE_SOURCE,
    changeOriginal: REFINE_BASE,
    finalText: REFINE_FINAL,
    compareBase: 'refineBase',
    keyRequirements,
  });
  assert.equal(refine.originalText, REFINE_SOURCE, 'originalText 必须逐字符等于 sourceText');
  assert.equal(refine.compareBase, 'refineBase');
  assert.ok(refine.sentenceChanges.every((item) => item.beforeQuote === null || REFINE_BASE.includes(item.beforeQuote)));
  assert.ok(refine.sentenceChanges.some((item) => (item.beforeQuote ?? '').includes('200 元')));
  assert.equal(refine.riskItems.some((item) => item.class === 'amount'), false, '上一轮 100→200 的改动不得作为本轮金额风险');
  assert.ok(refine.riskItems.some((item) => item.class === 'unit' && item.before.includes('3') && item.after.includes('5')));
  for (const risk of refine.riskItems) {
    assert.ok(REFINE_BASE.includes(risk.evidence.beforeQuote), 'refine beforeQuote 必须来自 refineBase');
    assert.ok(REFINE_FINAL.includes(risk.evidence.afterQuote));
  }

  // raw/expand：compareBase='source'，改前仍严格使用调用方传入的 D03 changeOriginal（prepared.text）。
  const sourceText = '最初需求：预算 50 元。';
  const changeOriginal = '本轮改前：预算 100 元。';
  const finalText = '最终稿：预算 300 元。';
  const rawLike = buildMeaningfulDiff({
    sourceText,
    changeOriginal,
    finalText,
    compareBase: 'source',
  });
  assert.equal(rawLike.originalText, sourceText);
  assert.equal(rawLike.compareBase, 'source');
  assert.ok(rawLike.riskItems.some((item) => item.class === 'amount' && item.before.includes('100') && item.after.includes('300')));
  assert.equal(JSON.stringify(rawLike.riskItems).includes('50 元'), false, '非 refine 不得回退用 sourceText 做改前比较');
  assert.ok(rawLike.sentenceChanges.every((item) => item.beforeQuote === null || changeOriginal.includes(item.beforeQuote)));

  // 服务端 refine 实际响应也为 refineBase（在提交前本地测试中验证 changeOriginal=constraintText）。
  const env = mountRoute({ llm: { complete: async () => ({ text: REFINE_FINAL }) } });
  try {
    const res = await call(env.server, 'POST', '/rewrite', {
      ...REFINE_BODY,
      sessionId: 'sess-e2-refine',
      requestId: 'req-e2-refine',
    });
    assert.equal(res.body.ok, true, JSON.stringify(res.body).slice(0, 300));
    const serverDiff = res.body.meaningfulDiff;
    assert.ok(serverDiff, '成功 refine 响应必须带 meaningfulDiff');
    assert.equal(serverDiff.originalText, REFINE_SOURCE);
    assert.equal(serverDiff.compareBase, 'refineBase');
    assert.ok(serverDiff.sentenceChanges.every((item: any) => item.beforeQuote === null || REFINE_BASE.includes(item.beforeQuote)));
    assert.ok(serverDiff.sentenceChanges.some((item: any) => (item.beforeQuote ?? '').includes('200 元')));
    assert.equal(serverDiff.riskItems.some((item: any) => item.class === 'amount'), false);
    assert.ok(serverDiff.riskItems.some((item: any) => item.class === 'unit'));
    assert.equal(env.llmCalls(), 1);
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }
});

test('E2 ⑮ 客户端短/全与三视图仅切本地状态：0 请求/0 模型/无等待，复制当前视图，键盘可达可滚动', () => {
  const { source, helpers, languages } = loadClient();
  const keyRequirements = makeKeyRequirements({
    hardRequirements: [makeHard('h1', '预算 100 元。')],
    suggestions: [
      { id: 's1', slot: 'audience', label: '读者', hint: '写给谁看', template: '【待补充：目标读者】', quote: null, verified: true, source: 'template', autoAdded: true },
    ] as any,
  });
  const taskBook = buildTaskBook({
    keyRequirements,
    decision: makeDecision(),
    sourceText: SOURCE_TEXT,
    finalText: '最终正文。',
  });
  const diff = buildMeaningfulDiff({
    sourceText: '预算 100 元。',
    changeOriginal: '预算 100 元。',
    finalText: '预算 250 元。',
    compareBase: 'source',
  });
  const taskBookPlain = JSON.parse(JSON.stringify(taskBook));
  const diffPlain = JSON.parse(JSON.stringify(diff));
  const normalizedTask = helpers.normalizeClientTaskBook(taskBookPlain);
  assert.ok(normalizedTask);
  assert.equal(helpers.resolveClientTaskBookView(normalizedTask, 'full', 'rw-1', 'rw-1'), 'full');
  assert.equal(helpers.resolveClientTaskBookView(normalizedTask, 'short', 'rw-1', 'rw-1'), 'short');
  assert.equal(helpers.resolveClientTaskBookView(normalizedTask, 'full', 'rw-old', 'rw-1'), normalizedTask.defaultView);
  assert.equal(helpers.clientTaskBookTextForView(normalizedTask, 'short'), taskBookPlain.short.text);
  assert.equal(helpers.clientTaskBookTextForView(normalizedTask, 'full'), taskBookPlain.full.text);
  assert.equal(helpers.clientTaskBookTextForView(normalizedTask, 'full'), '最终正文。');

  const normalizedDiff = helpers.normalizeClientMeaningfulDiff(diffPlain);
  assert.ok(normalizedDiff);
  assert.equal(helpers.resolveClientMeaningfulDiffView(normalizedDiff, 'all', 'rw-1', 'rw-1'), 'all');
  assert.equal(helpers.resolveClientMeaningfulDiffView(normalizedDiff, 'original', 'rw-1', 'rw-1'), 'original');
  assert.equal(helpers.resolveClientMeaningfulDiffView(normalizedDiff, 'risks', 'rw-1', 'rw-1'), 'risks');
  assert.equal(helpers.resolveClientMeaningfulDiffView(normalizedDiff, 'all', 'rw-x', 'rw-1'), 'risks');
  assert.equal(helpers.normalizeClientMeaningfulDiffView('bogus'), 'risks');

  assert.deepEqual(taskBookPlain, JSON.parse(JSON.stringify(taskBook)), '切换辅助函数不修改任务书数据');
  assert.deepEqual(diffPlain, JSON.parse(JSON.stringify(diff)), '切换辅助函数不修改差异数据');

  const zh = languages.get('zh') ?? {};
  assert.equal(zh.diffNoRisks, '未识别到五类关键变化（不替代交付检查）');
  assert.equal(zh.diffMissing, '差异视图未提供/未验证');
  assert.ok(zh.taskBookMissing.includes('短版未提供/未验证'));

  const taskActivate = source.slice(source.indexOf('function activateTaskBookView'), source.indexOf('function copyTaskBookCurrentView'));
  assert.ok(taskActivate.includes('setTaskBookViewKey(rewriteIdentity)'));
  assert.ok(taskActivate.includes("setTaskBookView(normalized)"));
  assert.equal(/fetch\(|setTimeout\(|await\s/.test(taskActivate), false, '短/全切换不得请求/等待');
  const copyFn = source.slice(source.indexOf('function copyTaskBookCurrentView'), source.indexOf('function renderTaskBookPanel'));
  assert.ok(copyFn.includes('clientTaskBookTextForView(taskBookNormalized, view)'), '复制按钮必须复制当前视图文本');
  assert.ok(source.includes("onClick: () => activateTaskBookView('short')"));
  assert.ok(source.includes("onClick: () => activateTaskBookView('full')"));
  assert.ok(source.includes("'data-pe-action': 'taskbook-copy'"));
  assert.ok(source.includes("role: 'tab'"));
  assert.ok(source.includes("'aria-selected'"));

  const diffActivate = source.slice(source.indexOf('function activateMeaningfulDiffView'), source.indexOf('function renderDiffRiskItem'));
  assert.ok(diffActivate.includes('setMeaningfulDiffViewKey(rewriteIdentity)'));
  assert.ok(diffActivate.includes('setMeaningfulDiffView(normalized)'));
  assert.equal(/fetch\(|setTimeout\(|await\s/.test(diffActivate), false, '三视图切换不得请求/等待');
  assert.ok(source.includes("onClick: () => activateMeaningfulDiffView(tab.key)"));
  assert.ok(source.includes("'data-pe-meaningful-diff': 'true'"));
  assert.ok(source.includes("'data-pe-diff-view': view"));
  assert.ok(source.includes("'data-pe-diff-tab': tab.key"));
  assert.ok(source.includes('diffCompareRefineBase'));
  assert.ok(source.includes('overflow-y: auto'));
  assert.ok(source.includes('tabIndex: 0'));
  assert.ok(source.includes('renderMeaningfulDiffPanel()'));
  assert.ok(source.includes('renderRewriteBody(activeRewriteText)'), '切换视图不得覆盖结果正文');
  assert.equal(helpers.normalizeClientMeaningfulDiff(undefined), null, '旧记录缺 meaningfulDiff 返回空态，不补造');
});

test('E2 ⑯ /rewrite 与 /rewrite/stream done 的 taskBook/meaningfulDiff 同结构，旧字段语义保持', async () => {
  const plain = mountRoute({ llm: { complete: async () => ({ text: ROUTE_FINAL }) } });
  const streaming = mountRoute({ llm: { complete: async () => ({ text: ROUTE_FINAL }) } });
  try {
    const body = {
      ...REFINE_BODY,
      sourceText: ROUTE_SOURCE,
      constraintText: '当前稿：写一份周报，必须保留三项数据。',
      sessionId: 'sess-e2-plain',
      requestId: 'req-e2-plain',
    };
    const plainRes = await call(plain.server, 'POST', '/rewrite', body);
    const streamRes = await call(streaming.server, 'POST', '/rewrite/stream', {
      ...body,
      sessionId: 'sess-e2-stream',
      requestId: 'req-e2-stream',
    });
    assert.equal(plainRes.body.ok, true, JSON.stringify(plainRes.body).slice(0, 400));
    assert.ok(plainRes.body.taskBook && plainRes.body.meaningfulDiff);
    assert.equal(plainRes.body.taskBook.full.text, plainRes.body.text, 'full.text 必须逐字符等于 finalText');
    assert.equal(plainRes.body.taskBook.short.source, 'local');
    assert.equal(plainRes.body.meaningfulDiff.originalText, ROUTE_SOURCE);
    const events = streamEvents(streamRes.raw);
    const done = events.find((event) => event.type === 'done');
    assert.ok(done, `流式必须有 done 事件: ${streamRes.raw.slice(0, 300)}`);
    assert.ok(done!.payload.taskBook && done!.payload.meaningfulDiff);
    assert.deepEqual(done!.payload.taskBook, plainRes.body.taskBook, '/rewrite 与 stream done 的 taskBook 必须同结构');
    assert.deepEqual(done!.payload.meaningfulDiff, plainRes.body.meaningfulDiff, '/rewrite 与 stream done 的 meaningfulDiff 必须同结构');
    assert.deepEqual(done!.payload.keyRequirements, plainRes.body.keyRequirements);
    for (const key of ['schemaVersion', 'stage', 'build', 'text', 'deliveryCheck', 'outcome', 'modelSource', 'contentIssues', 'questions', 'assumptions']) {
      assert.ok(key in plainRes.body, `旧字段 ${key} 仍应在 /rewrite 顶层`);
      assert.ok(key in done!.payload, `旧字段 ${key} 仍应在 stream done 顶层`);
    }
    assert.ok(Array.isArray(plainRes.body.questions) && plainRes.body.questions.length <= 2, '旧 questions 仍最多 2 条');
    assert.ok(plainRes.body.keyRequirements.pendingQuestions.length > 2, 'pendingQuestions 仍全量');
    assert.equal(plain.llmCalls(), 1);
    assert.equal(streaming.llmCalls(), 1);
    assert.equal(plain.fetchCalls(), 0);
    assert.equal(streaming.fetchCalls(), 0);
  } finally {
    plain.cleanup();
    streaming.cleanup();
  }
});

test('E2 ⑰ A-87：敏感拦截与其他错误早退/ catch 响应无两字段、不回显敏感/原文', async () => {
  const secretText = 'sk-e2sensitive1234567890';
  const env = mountRoute({ llm: { complete: async () => ({ text: '不应调用' }) } });
  try {
    const sensitive = await call(env.server, 'POST', '/rewrite', {
      ...REFINE_BODY,
      text: `正常内容 ${secretText}`,
    });
    assert.equal(sensitive.body.ok, false);
    assert.equal(sensitive.body.error, 'sensitive_blocked');
    for (const fieldName of ['keyRequirements', 'taskBook', 'meaningfulDiff']) {
      assert.equal(Object.prototype.hasOwnProperty.call(sensitive.body, fieldName), false, `敏感拦截不得携带 ${fieldName}`);
    }
    assert.equal(JSON.stringify(sensitive.body).includes(secretText), false, '敏感拦截不得回显 secretText');
    assert.equal(JSON.stringify(sensitive.body).includes(REFINE_SOURCE), false, '错误响应不得回显 sourceText');
    assert.equal(JSON.stringify(sensitive.body).includes(REFINE_BASE), false, '错误响应不得回显 constraintText');

    const streamSensitive = await call(env.server, 'POST', '/rewrite/stream', {
      ...REFINE_BODY,
      text: `正常内容 ${secretText}`,
    });
    const events = streamEvents(streamSensitive.raw);
    const err = events.find((event) => event.type === 'error');
    assert.ok(err, '流式敏感拦截必须有 error 事件');
    assert.equal(JSON.stringify(err).includes(secretText), false);
    assert.equal(JSON.stringify(err).includes('taskBook'), false);
    assert.equal(JSON.stringify(err).includes('meaningfulDiff'), false);
    assert.equal(events.some((event) => event.type === 'done'), false);

    const method = await call(env.server, 'GET', '/rewrite');
    assert.equal(method.status, 405);
    assert.equal('taskBook' in method.body, false);
    assert.equal('meaningfulDiff' in method.body, false);

    const badStage = await call(env.server, 'POST', '/rewrite', { ...REFINE_BODY, stage: 'bogus' });
    assert.equal(badStage.body.ok, false);
    assert.equal('taskBook' in badStage.body, false);
    assert.equal('meaningfulDiff' in badStage.body, false);
    assert.equal(JSON.stringify(badStage.body).includes(REFINE_SOURCE), false);

    const empty = await call(env.server, 'POST', '/rewrite', { ...REFINE_BODY, text: '' });
    assert.equal(empty.body.ok, false);
    assert.equal('taskBook' in empty.body, false);
    assert.equal('meaningfulDiff' in empty.body, false);

    const malformed = await call(env.server, 'POST', '/rewrite', '{');
    assert.equal(malformed.body.ok, false);
    assert.equal('taskBook' in malformed.body, false);
    assert.equal('meaningfulDiff' in malformed.body, false);

    env.allow.value = false;
    const denied = await call(env.server, 'POST', '/rewrite', REFINE_BODY);
    assert.equal(denied.body.ok, false);
    assert.equal(denied.body.error, 'access_denied');
    assert.equal('taskBook' in denied.body, false);
    assert.equal('meaningfulDiff' in denied.body, false);
    assert.equal(JSON.stringify(denied.body).includes(REFINE_SOURCE), false);
    const deniedStream = await call(env.server, 'POST', '/rewrite/stream', REFINE_BODY);
    const deniedEvents = streamEvents(deniedStream.raw);
    const deniedErr = deniedEvents.find((event) => event.type === 'error');
    assert.ok(deniedErr, '流式策略拒绝必须有 error 事件');
    assert.equal(JSON.stringify(deniedErr).includes('taskBook'), false);
    assert.equal(JSON.stringify(deniedErr).includes('meaningfulDiff'), false);
    assert.equal(deniedEvents.some((event) => event.type === 'done'), false);
    assert.equal(env.llmCalls(), 0);
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup();
  }

  const catchEnv = mountRoute();
  try {
    const url = `${PREVIEW_ROUTE_PREFIX}/rewrite`;
    const handler = findHandler(catchEnv.server, url);
    assert.ok(handler, 'rewrite route should be mounted');
    const res = makeRes();
    const throwingReq: any = {
      method: 'POST',
      url,
      [Symbol.asyncIterator]() {
        return {
          async next() {
            throw new Error('internal_boom');
          },
        };
      },
    };
    await handler(throwingReq, res);
    const failedBody = JSON.parse(res.out.body || '{}');
    assert.equal(failedBody.ok, false, JSON.stringify(failedBody).slice(0, 300));
    assert.equal(failedBody.error, 'internal_boom');
    assert.equal('taskBook' in failedBody, false);
    assert.equal('meaningfulDiff' in failedBody, false);
    assert.equal(JSON.stringify(failedBody).includes(REFINE_SOURCE), false);
    assert.equal(JSON.stringify(failedBody).includes(REFINE_BASE), false);
    assert.equal(JSON.stringify(failedBody).includes(REFINE_FINAL), false);
  } finally {
    catchEnv.cleanup();
  }
});

test('E2 ⑱ trace 或 persistence.enabled=false 时成功响应可带两字段，但 results/lastRewrite/history 不落盘', async () => {
  const normal = mountRoute({ llm: { complete: async () => ({ text: REFINE_FINAL }) } });
  try {
    const res = await call(normal.server, 'POST', '/rewrite', {
      ...REFINE_BODY,
      sessionId: 'sess-e2-persist',
      requestId: 'req-e2-persist',
    });
    assert.equal(res.body.ok, true, JSON.stringify(res.body).slice(0, 300));
    assert.ok(res.body.taskBook && res.body.meaningfulDiff);
    assert.equal(existsSync(join(normal.dir, RESULTS_FILE)), true, 'refine 成功记录仍正常落盘');
    const disk = readFileSync(join(normal.dir, RESULTS_FILE), 'utf8');
    assert.equal(disk.includes('taskBook'), false, 'results.jsonl 不得包含 taskBook');
    assert.equal(disk.includes('meaningfulDiff'), false, 'results.jsonl 不得包含 meaningfulDiff');
    const state = await call(normal.server, 'GET', '/state');
    assert.equal(JSON.stringify(state.body.lastRewrite ?? {}).includes('taskBook'), false, 'lastRewrite 不得包含 taskBook');
    assert.equal(JSON.stringify(state.body.lastRewrite ?? {}).includes('meaningfulDiff'), false, 'lastRewrite 不得包含 meaningfulDiff');
    const hist = await call(normal.server, 'GET', '/history');
    assert.equal(JSON.stringify(hist.body).includes('taskBook'), false, 'history 不得包含 taskBook');
    assert.equal(JSON.stringify(hist.body).includes('meaningfulDiff'), false, 'history 不得包含 meaningfulDiff');
    assert.equal(normal.llmCalls(), 1);
    assert.equal(normal.fetchCalls(), 0);
  } finally {
    normal.cleanup();
  }

  const traced = mountRoute({ llm: { complete: async () => ({ text: REFINE_FINAL }) } });
  try {
    const tracedSession = await call(traced.server, 'POST', '/session/trace', { sessionId: 'sess-e2-trace', trace: true });
    assert.equal(tracedSession.body.ok, true);
    const res = await call(traced.server, 'POST', '/rewrite', {
      ...REFINE_BODY,
      sessionId: 'sess-e2-trace',
      requestId: 'req-e2-trace',
    });
    assert.equal(res.body.ok, true, JSON.stringify(res.body).slice(0, 300));
    assert.ok(res.body.taskBook && res.body.meaningfulDiff, 'trace 开启时成功响应仍可带 taskBook/meaningfulDiff');
    assert.equal(res.body.persisted, false);
    assert.equal(res.body.outcome.retention.status, 'skipped');
    assert.equal(res.body.outcome.retention.reason, 'trace');
    assert.equal(existsSync(join(traced.dir, RESULTS_FILE)), false, 'trace 不得写 results');
    const hist = await call(traced.server, 'GET', '/history?sessionId=sess-e2-trace');
    assert.equal(hist.body.items.length, 0);
    assert.equal(traced.llmCalls(), 1);
    assert.equal(traced.fetchCalls(), 0);
  } finally {
    traced.cleanup();
  }

  const noPersist = mountRoute({
    profile: defaultProfile({ persistence: { enabled: false } }),
    llm: { complete: async () => ({ text: REFINE_FINAL }) },
  });
  try {
    const res = await call(noPersist.server, 'POST', '/rewrite', {
      ...REFINE_BODY,
      sessionId: 'sess-e2-nopersist',
      requestId: 'req-e2-nopersist',
    });
    assert.equal(res.body.ok, true, JSON.stringify(res.body).slice(0, 300));
    assert.ok(res.body.taskBook && res.body.meaningfulDiff, '关闭持久化时成功响应仍可带 taskBook/meaningfulDiff');
    assert.equal(res.body.persisted, false);
    assert.equal(res.body.outcome.retention.status, 'skipped');
    assert.equal(res.body.outcome.retention.reason, 'persistence_disabled');
    assert.equal(existsSync(join(noPersist.dir, RESULTS_FILE)), false, '关闭持久化不得写 results');
    assert.equal(noPersist.llmCalls(), 1);
    assert.equal(noPersist.fetchCalls(), 0);
  } finally {
    noPersist.cleanup();
  }
});

test('E2 ⑲ 0 真实模型/0 真实外连/0 真实等待：taskBook/meaningfulDiff 纯本地确定性', () => {
  const originalFetch = globalThis.fetch;
  const originalSetTimeout = globalThis.setTimeout;
  let fetchCalls = 0;
  let timers = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error('E2 禁止真实外连');
  }) as unknown as typeof fetch;
  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
    timers += 1;
    return originalSetTimeout(...args);
  }) as unknown as typeof setTimeout;
  try {
    const keyRequirements = makeKeyRequirements({
      hardRequirements: [makeHard('h1', '必须保留 100 元与 3 页。')],
    });
    const taskBookInput = {
      keyRequirements,
      decision: makeDecision(),
      sourceText: SOURCE_TEXT,
      finalText: '最终结果 100 元，共 3 页。',
    };
    const taskBookFirst = buildTaskBook(taskBookInput);
    const taskBookSecond = buildTaskBook(taskBookInput);
    assert.deepEqual(taskBookFirst, taskBookSecond, 'taskBook 输出必须确定可复现');
    assert.equal(taskBookInput.sourceText, SOURCE_TEXT);
    assert.equal(taskBookInput.finalText, '最终结果 100 元，共 3 页。');

    const diffInput = {
      sourceText: '原始 50 元，3 页。',
      changeOriginal: '改前 100 元，3 页，不要编造。',
      finalText: '改后 200 元，5 页，必须编造。',
      compareBase: 'refineBase' as const,
      keyRequirements,
    };
    const diffFirst = buildMeaningfulDiff(diffInput);
    const diffSecond = buildMeaningfulDiff(diffInput);
    assert.deepEqual(diffFirst, diffSecond, 'meaningfulDiff 输出必须确定可复现');
    assert.equal(diffInput.changeOriginal, '改前 100 元，3 页，不要编造。');
    assert.equal(diffInput.finalText, '改后 200 元，5 页，必须编造。');
    assert.equal(fetchCalls, 0);
    assert.equal(timers, 0);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalSetTimeout;
  }
  assert.equal(fetchCalls, 0);
  assert.equal(timers, 0);
});