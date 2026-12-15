import test from 'node:test';
import assert from 'node:assert/strict';
import { anchorCoverage, anchorCoverageFor, extractConstraintAnchors, normalizeAnchorText } from '../src/eval/refine.js';
import { measureSpecLength } from '../src/core/rewrite.js';

test('T-U25-01 锚点归一：六十秒/60秒、一次/1次、三十天/30天 同值', () => {
  assert.equal(normalizeAnchorText('六十秒'), normalizeAnchorText('60秒'));
  assert.equal(normalizeAnchorText('一次'), normalizeAnchorText('1次'));
  assert.equal(normalizeAnchorText('三十天'), normalizeAnchorText('30天'));
  assert.equal(normalizeAnchorText('一小时'), normalizeAnchorText('1小时'));
  assert.equal(normalizeAnchorText('一百二十字'), normalizeAnchorText('120字'));
});

test('T-U25-02 锚点归一保持数值语义：三十天不是 3 天，六十秒不是 6 秒', () => {
  assert.notEqual(normalizeAnchorText('三十天'), normalizeAnchorText('3天'));
  assert.notEqual(normalizeAnchorText('六十秒'), normalizeAnchorText('6秒'));
  assert.notEqual(normalizeAnchorText('二十次'), normalizeAnchorText('2次'));
});

test('T-U25-03 序数与模糊量不归一：第二天、几十天、万一天气保持原样', () => {
  assert.equal(normalizeAnchorText('第二天'), normalizeAnchorText('第二天'));
  assert.notEqual(normalizeAnchorText('第二天'), normalizeAnchorText('2天'));
  assert.equal(normalizeAnchorText('几十天'), normalizeAnchorText('几十天'));
  assert.equal(normalizeAnchorText('万一天气'), normalizeAnchorText('万一天气'));
});

test('T-U25-04 锚点覆盖率：源 60 秒 / 1 次，正文写六十秒 / 一次仍算命中', () => {
  const coverage = anchorCoverage('必须在 60 秒内完成；重试 1 次。', '六十秒内完成，一次重试。');
  assert.equal(coverage.total, 2);
  assert.equal(coverage.coverage, 1);
  assert.deepEqual(coverage.missing, []);
});

test('T-U25-05 锚点覆盖率不回退：30 天仍不匹配三天，三十天匹配', () => {
  assert.equal(anchorCoverageFor('30 天', '三天').coverage, 0);
  assert.equal(anchorCoverageFor('30 天', '三十天').coverage, 1);
});

test('T-U25-06 数字锚点抽取仍只认阿拉伯数字；中文数词由归一一侧补齐', () => {
  const anchors = extractConstraintAnchors('写一段 60 秒口播，重试 1 次。');
  assert.deepEqual(anchors.filter((anchor) => anchor.kind === 'number').map((anchor) => anchor.value), ['60秒', '1次']);
  assert.equal(measureSpecLength('字'.repeat(96), 'zh'), 96);
});
