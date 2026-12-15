import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRewriteMessages } from '../src/core/rewrite.js';
import { extractConstraintAnchors } from '../src/eval/refine.js';

const B30 = '设计一个新人 30 天培养计划，每周 1 次复盘，第 30 天验收。';
const RULE_ZH = '输入中的数字+单位、频次、日期、字段名必须逐字保留；不得用等价改写替代';
const RULE_EN = 'Keep every number+unit, frequency, date, and field name from the input verbatim';

test('b30：expand 提示词包含数字/频次逐字保留规则（中文，带场景）', () => {
  const { system } = buildRewriteMessages(B30, 'zh', 'expand', B30, '', 'analysis');
  assert.ok(system.includes(RULE_ZH), '中文 expand system 缺少锚点逐字规则');
  assert.ok(system.includes('“每周 1 次”不得写成“4 次”'));
});

test('b30：expand 提示词包含该规则（中文，无场景）', () => {
  const { system } = buildRewriteMessages(B30, 'zh', 'expand', B30, '');
  assert.ok(system.includes(RULE_ZH));
});

test('b30：expand 提示词包含该规则（英文）', () => {
  const { system } = buildRewriteMessages(B30, 'en', 'expand', B30, '', 'analysis');
  assert.ok(system.includes(RULE_EN));
});

test('b30：固定输入的锚点包含 1次，且不被改写成 4次', () => {
  const values = extractConstraintAnchors(B30).map((anchor) => anchor.value);
  assert.ok(values.includes('30天'), `锚点缺少 30天：${values.join('/')}`);
  assert.ok(values.includes('1次'), `锚点缺少 1次：${values.join('/')}`);
});
