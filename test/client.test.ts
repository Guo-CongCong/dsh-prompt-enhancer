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
  factory(require: (name: string) => unknown): { apply(ctx: unknown): void };
}

function loadClient(): { source: string; languages: Map<string, Record<string, string>> } {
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
  return { source, languages };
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