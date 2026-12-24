import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLIENT_PATH = join(ROOT, 'client', 'index.js');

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

test('客户端：记录页空态标题为「尚无记录」，中英文说明与 data-pe-empty 结构保留', () => {
  const { source, languages } = loadClient();
  const zh = languages.get('zh');
  const en = languages.get('en');
  assert.ok(zh, '应注册中文文案');
  assert.ok(en, '应注册英文文案');
  assert.equal(zh!.historyEmptyTitle, '尚无记录');
  assert.equal(en!.historyEmptyTitle, 'No records yet');
  assert.equal(zh!.historyEmptyBody, '生成一次约束后，这里会保留本次运行的输入和结果。');
  assert.equal(en!.historyEmptyBody, 'Generate constraints once and this run’s input and result will appear here.');
  assert.match(
    source,
    /if \(history\.length === 0\) \{[\s\S]*?'data-pe-empty': 'history'[\s\S]*?t\('historyEmptyBody'\)[\s\S]*?t\('historyEmptyTitle'\)|if \(history\.length === 0\) \{[\s\S]*?'data-pe-empty': 'history'[\s\S]*?t\('historyEmptyTitle'\)[\s\S]*?t\('historyEmptyBody'\)/,
  );
  // 清空记录后 history 为空时仍走同一空态分支，显示「尚无记录」；清空动作只清持久 results。
  assert.match(source, /function clearResultsNow\(\) \{[\s\S]*?setResults\(\[\]\)/);
  assert.doesNotMatch(source.slice(source.indexOf('function clearResultsNow()'), source.indexOf('function resultProviderLabel')), /setHistory\(/);
});

test('客户端：状态诊断卡片使用 /state 返回的 version 与 buildVersion', () => {
  const { source, languages } = loadClient();
  const zh = languages.get('zh');
  const en = languages.get('en');
  assert.ok(zh && en);
  assert.ok(zh!.buildVersion.length > 0, '中文应有 buildVersion 文案');
  assert.ok(en!.buildVersion.length > 0, '英文应有 buildVersion 文案');
  assert.match(source, /const version = runtime && runtime\.version \? runtime\.version : '';/);
  assert.match(source, /const buildVersion = runtime && runtime\.buildVersion \? runtime\.buildVersion : '';/);
  assert.match(source, /t\('buildVersion'\)[\s\S]{0,200}buildVersion \|\| '—'/);
});

const RESTORE_TEXT =
  '请按【待补充：分析周期】分析【待补充：广告类型】，列出【待补充：输出字段】并给出【待补充：建议语气】。';
const RESTORE_QUESTIONS = [
  {
    id: 'q_period',
    raw: '【待补充：分析周期】',
    raws: ['【待补充：分析周期】'],
    label: '分析周期',
    kind: 'choice',
    options: [{ value: '近30天', label: '近30天' }],
    priority: 'defaultable',
    allowOther: false,
    default: '近30天',
  },
  {
    id: 'q_type',
    raw: '【待补充：广告类型】',
    raws: ['【待补充：广告类型】'],
    label: '广告类型',
    kind: 'choice',
    options: [{ value: 'SP/SB/SD', label: 'SP/SB/SD' }],
    priority: 'defaultable',
    allowOther: false,
    default: 'SP/SB/SD',
  },
  {
    id: 'q_fields',
    raw: '【待补充：输出字段】',
    raws: ['【待补充：输出字段】'],
    label: '输出字段',
    kind: 'text',
    options: [],
    priority: 'defaultable',
    allowOther: false,
    default: 'CPC/CTR/ACOS/转化率',
  },
  {
    id: 'q_tone',
    raw: '【待补充：建议语气】',
    raws: ['【待补充：建议语气】'],
    label: '建议语气',
    kind: 'choice',
    options: [{ value: '直接可执行', label: '直接可执行' }],
    priority: 'defaultable',
    allowOther: false,
    default: '直接可执行',
  },
];
const RESTORE_ASSUMPTIONS = RESTORE_QUESTIONS.map((item) => ({
  id: item.id,
  label: item.label,
  value: item.default!,
}));

function restoreHelpers() {
  const { source, languages, client } = loadClient();
  const helpers = client.__test;
  assert.ok(helpers, '客户端应导出仅用于测试的最小纯函数');
  const zh = languages.get('zh')!;
  const t = (key: string) => zh[key] || key;
  return { source, helpers, t, zh };
}

test('客户端：origin=result 恢复 local-template 结果后元数据、摘要、默认项与写入文本均与实时一致', () => {
  const { helpers, t } = restoreHelpers();
  const item = {
    id: 'rw-restore-1',
    at: '2026-12-23T10:17:00.000Z',
    stage: 'expand',
    provider: 'local-template',
    model: '',
    durationMs: 19,
    text: RESTORE_TEXT,
    questions: RESTORE_QUESTIONS,
    assumptions: RESTORE_ASSUMPTIONS,
    fallbackHint: '未配置 API key',
  };
  const restored = helpers.buildRestoredRewrite(item, 'result');
  assert.equal(restored.provider, 'local-template');
  assert.equal(restored.restored, true);
  assert.equal(restored.restoredKind, 'result');
  assert.deepEqual(restored.questions, RESTORE_QUESTIONS);
  assert.deepEqual(restored.assumptions, RESTORE_ASSUMPTIONS);
  assert.equal(restored.fallbackHint, '未配置 API key');

  const view = helpers.resolveFallbackView(restored, t);
  assert.equal(view.visible, true);
  assert.equal(view.state, 'hint');
  assert.equal(view.hint, '未配置 API key');
  assert.equal(view.title, '本次为本地模板 · 未配置 API key');
  assert.equal(view.title.includes('调用失败'), false);

  const state = helpers.reviewStateFor(restored.questions, restored.text);
  assert.equal(state.activeQuestions.length, 4);
  assert.equal(state.openQuestions.length, 4);
  assert.equal(state.blockingOpen.length, 0);
  assert.equal(state.defaultOpen.length, 4);
  assert.equal(helpers.reviewSummaryFor(state, t), '需要你确认 4 项 · 均可采用默认');
  assert.equal(helpers.reviewSummaryFor(state, t).includes('4 项阻塞'), false);

  const applied = helpers.applyAllDefaults(restored, restored.text);
  assert.equal(applied.applied, 4);
  assert.equal(applied.text.includes('【待补充：'), false);
  assert.match(applied.text, /近30天/);
  assert.match(applied.text, /直接可执行/);
  assert.equal(helpers.resolveRewriteText(restored, restored.text), applied.text);
  assert.equal(restored.text, RESTORE_TEXT, '默认项替换不得改写原恢复正文');
});

test('客户端：origin=version 新快照保留 questions/assumptions/fallback，旧快照缺字段与显式 null 走中性文案', () => {
  const { helpers, t, zh } = restoreHelpers();
  assert.equal(zh.fallbackHistoryUnknown, '历史记录未保存失败原因');
  const payload = {
    text: RESTORE_TEXT,
    provider: 'local-template',
    model: '',
    durationMs: 19,
    stage: 'expand',
    questions: RESTORE_QUESTIONS,
    assumptions: RESTORE_ASSUMPTIONS,
    failure: { primary: 'no_config', hint: '未配置 API key', channels: [] },
  };
  const snapshot = helpers.buildRewriteVersion(payload, 'R01', 1766485020000);
  assert.deepEqual(snapshot.questions, RESTORE_QUESTIONS);
  assert.deepEqual(snapshot.assumptions, RESTORE_ASSUMPTIONS);
  assert.equal(snapshot.fallbackHint, '未配置 API key');

  const restored = helpers.buildRestoredRewrite(snapshot, 'version');
  assert.equal(restored.restoredKind, 'version');
  const view = helpers.resolveFallbackView(restored, t);
  assert.equal(view.title, '本次为本地模板 · 未配置 API key');
  const state = helpers.reviewStateFor(restored.questions, restored.text);
  assert.equal(helpers.reviewSummaryFor(state, t), '需要你确认 4 项 · 均可采用默认');
  assert.equal(helpers.applyAllDefaults(restored, restored.text).applied, 4);

  const oldSnapshot = {
    at: 1766485020000,
    text: RESTORE_TEXT,
    provider: 'local-template',
    model: '',
    durationMs: 19,
    stage: 'expand',
    sourceText: '旧快照',
  };
  const oldRestored = helpers.buildRestoredRewrite(oldSnapshot, 'version');
  assert.equal('questions' in oldRestored, false);
  assert.equal('fallbackHint' in oldRestored, false);
  const oldView = helpers.resolveFallbackView(oldRestored, t);
  assert.equal(oldView.visible, true);
  assert.equal(oldView.state, 'missing');
  assert.equal(oldView.hint, '历史记录未保存失败原因');
  assert.equal(oldView.title, '本次为本地模板 · 历史记录未保存失败原因');
  assert.equal(oldView.title.includes('调用失败'), false);

  const nullRestored = helpers.buildRestoredRewrite({ ...oldSnapshot, fallbackHint: null }, 'version');
  const nullView = helpers.resolveFallbackView(nullRestored, t);
  assert.equal(nullView.visible, true);
  assert.equal(nullView.state, 'explicit-null');
  assert.equal(nullView.hint, '历史记录未保存失败原因');
  assert.equal(nullView.title.includes('调用失败'), false);

  const legacyNull = helpers.buildRestoredRewrite({ ...oldSnapshot, failure: null }, 'result');
  const legacyNullView = helpers.resolveFallbackView(legacyNull, t);
  assert.equal(legacyNullView.state, 'explicit-null');
  assert.equal(legacyNullView.title.includes('调用失败'), false);

  const legacyHint = helpers.buildRestoredRewrite(
    { ...oldSnapshot, questions: RESTORE_QUESTIONS, assumptions: RESTORE_ASSUMPTIONS, failure: { hint: '未配置 API key' } },
    'result',
  );
  const legacyHintView = helpers.resolveFallbackView(legacyHint, t);
  assert.equal(legacyHintView.state, 'hint');
  assert.equal(legacyHintView.title, '本次为本地模板 · 未配置 API key');
  assert.equal(helpers.reviewSummaryFor(helpers.reviewStateFor(legacyHint.questions, legacyHint.text), t), '需要你确认 4 项 · 均可采用默认');
});

test('客户端：constraint 恢复不渲染失败提示块或失败后缀，即使来源是 local-template', () => {
  const { source, helpers, t } = restoreHelpers();
  const constraintItem = {
    id: 'pc-restore-1',
    at: '2026-12-23T10:17:00.000Z',
    stage: 'constraint',
    provider: 'local-template',
    model: '',
    durationMs: 1,
    text: '【执行边界】\n- 不改变原文意图',
  };
  const restored = helpers.buildRestoredRewrite(constraintItem, 'result');
  const view = helpers.resolveFallbackView(restored, t);
  assert.equal(view.visible, false);
  assert.equal(view.state, 'constraint');
  assert.equal(view.title, '');
  assert.match(source, /fallbackView\.visible\s*\?\s*h\(/);
  assert.equal(source.includes("fallbackFailure"), false, '不再用 failure 字段回退到 failureUnknown');
});