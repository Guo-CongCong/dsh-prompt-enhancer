import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyIntent } from '../src/core/classify.js';
import { detectScene } from '../src/core/rewrite.js';

const B12 = '写产品需求，按「目标 / 用户 / 功能 / 验收」四段。';

test('b12：写产品需求归 writing，场景也是 writing', () => {
  assert.equal(classifyIntent(B12).intent, 'writing');
  assert.equal(detectScene(B12, 'writing'), 'writing');
});

test('b12 正例：写/撰写/起草 + 产品需求类文档', () => {
  assert.equal(classifyIntent('帮我写一份产品需求，包含背景、目标和验收标准。').intent, 'writing');
  assert.equal(classifyIntent('撰写产品需求文档，先列目标和用户，再列验收。').intent, 'writing');
  assert.equal(classifyIntent('起草需求说明：登录改版，覆盖异常与边界。').intent, 'writing');
});

test('b12 反例：产品需求分析/竞品需求分析不是写作', () => {
  assert.notEqual(classifyIntent('产品需求分析').intent, 'writing');
  assert.notEqual(classifyIntent('竞品需求分析').intent, 'writing');
  assert.notEqual(classifyIntent('写产品需求分析').intent, 'writing');
});
