import test from 'node:test';
import assert from 'node:assert/strict';
import { wilsonInterval, wilsonLowerBound } from '../src/eval/stats.js';

test('Wilson 下限：10/10 不足以支撑确定性，30/30 才过 80%', () => {
  const ten = wilsonLowerBound(10, 10);
  const thirty = wilsonLowerBound(30, 30);
  assert.ok(ten > 0.7 && ten < 0.75, `10/10 lower=${ten}`);
  assert.ok(thirty > 0.85 && thirty < 0.9, `30/30 lower=${thirty}`);
  assert.ok(thirty > 0.8);
});

test('Wilson 区间：点估计居中，全中与全错都不越界', () => {
  const all = wilsonInterval(30, 30);
  assert.ok(all.lower < all.center && all.center < all.upper);
  assert.ok(all.upper <= 1);
  const none = wilsonInterval(0, 30);
  assert.equal(none.lower, 0);
  assert.ok(none.upper > 0 && none.upper < 0.2);
  assert.deepEqual(wilsonInterval(0, 0), { lower: 0, upper: 1, center: 0 });
});
