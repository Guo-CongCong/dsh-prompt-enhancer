import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildRewriteMessages } from '../src/core/rewrite.js';

interface ConstraintCase {
  id: string;
  sourceText: string;
  constraintText: string;
  text: string;
  cap: number;
}

const caseFile = resolve('test/fixtures/constraint-only-0.53.29.json');
const cases = JSON.parse(readFileSync(caseFile, 'utf8')).cases as ConstraintCase[];
const byId = new Map(cases.map((item) => [item.id, item]));

function promptFor(id: string): string {
  const item = byId.get(id);
  assert.ok(item, `缺少 case ${id}`);
  return buildRewriteMessages(item.text, 'zh', 'expand', item.sourceText, item.constraintText, 'writing').system;
}

test('C+1d c2：邮件区间使用本次 200–250，不再出现 200–300', () => {
  const system = promptFor('c2');
  assert.match(system, /邮件只给邮件正文（200–250 字）/);
  assert.match(system, /邮件≤250/);
  assert.match(system, /200–250/);
  assert.doesNotMatch(system, /200–300/);
});

test('C+1d 默认邮件：仍为 200–300，不被改成 600', () => {
  const source = '写一封延迟发货的道歉邮件。';
  const system = buildRewriteMessages(source, 'zh', 'expand', source, '', 'writing').system;
  const structureLine = system.split('\n').find((line) => line.includes('邮件只给邮件正文'));
  assert.ok(structureLine, '缺少 2c 邮件结构规则');
  const emailClause = structureLine.match(/邮件只给邮件正文（[^）]*）/)?.[0];
  assert.equal(emailClause, '邮件只给邮件正文（200–300 字）');

  const capLine = system.split('\n').find((line) => line.startsWith('2g. '));
  assert.ok(capLine, '缺少 2g 篇幅硬约束');
  assert.match(capLine, /邮件≤300/);
  assert.doesNotMatch(capLine, /邮件≤600/);
});

test('C+1d c1、c3–c6：各自上限不回归', () => {
  const expected: Array<[string, string]> = [
    ['c1', '200–300'],
    ['c3', '200–250'],
    ['c4', '200–260'],
    ['c5', '200–280'],
    ['c6', '200–320'],
  ];
  for (const [id, interval] of expected) {
    const system = promptFor(id);
    assert.ok(system.includes(interval), `${id} 缺少 ${interval}`);
  }
});
