import assert from 'node:assert/strict';
import test from 'node:test';
import { diffLines, foldDiff, formatDiff, inlineSegments, summarizeDiff } from '../src/core/diff.js';
import { guardPrompt } from '../src/core/guard.js';

test('差异：只加内容时前端原行保持不变', () => {
  const before = '帮我写个周报';
  const after = '你是一名研发技术负责人。\n\n帮我写个周报\n\n先给结论。';
  const lines = diffLines(before, after);
  assert.ok(lines.some((line) => line.op === 'add' && line.text.includes('研发技术负责人')));
  const stats = summarizeDiff(lines);
  assert.ok(stats.added > 0);
  assert.equal(stats.removed, 0, '原文行应被完整保留，不产生删除');
});

test('差异：原文被改写时同时出现删除与新增', () => {
  const lines = diffLines('订单接口 500 了\n帮我看看', '订单接口 500 了\n请先给结论');
  const stats = summarizeDiff(lines);
  assert.equal(stats.removed, 1);
  assert.equal(stats.added, 1);
});

test('差异：完全相同时只有等值行', () => {
  const lines = diffLines('a\nb\nc', 'a\nb\nc');
  assert.equal(summarizeDiff(lines).added, 0);
  assert.equal(summarizeDiff(lines).removed, 0);
  assert.equal(summarizeDiff(lines).unchanged, 3);
});

test('差异：空原文时全部为新增，空增强时全部为删除', () => {
  assert.ok(diffLines('', 'x\ny').every((line) => line.op === 'add'));
  assert.ok(diffLines('x\ny', '').every((line) => line.op === 'remove'));
});

test('差异：纯追加尾部仍可正确对齐', () => {
  const lines = diffLines('第一行\n第二行', '第一行\n第二行\n第三行');
  const stats = summarizeDiff(lines);
  assert.equal(stats.added, 1);
  assert.equal(stats.removed, 0);
  assert.equal(stats.unchanged, 2);
});

test('差异：formatDiff 用 +/- 前缀，便于 headless 展示', () => {
  const text = formatDiff(diffLines('a', 'a\nb'));
  assert.ok(text.includes('  a'));
  assert.ok(text.includes('+ b'));
});

test('差异：超长输入不会退化成不可用（受行数上限保护）', () => {
  const before = Array.from({ length: 900 }, (_, index) => `第 ${index} 行`).join('\n');
  const lines = diffLines(before, `${before}\n新增一行`);
  assert.ok(lines.length <= 601);
});

test('守卫：软信号标出模型新增的场景词，但不参与判定', () => {
  const original = '订单接口 500 了，帮我看看怎么修';
  const enhanced = `你是一名资深工程师。\n\n${original}\n\n请结合线上日志与灰度发布记录给出结论。`;
  const report = guardPrompt({
    original,
    enhanced,
    skeleton: '',
    tier: 'standard',
    language: 'zh',
    maxOutputChars: 12000,
    factMode: 'numeric',
    minIntentCoverage: 0.3,
    allowFences: true,
  });
  assert.equal(report.passed, true, '场景词不应导致守卫拒绝');
  assert.ok(report.softFindings.includes('线上'));
  assert.ok(report.softFindings.includes('灰度'));
});

test('守卫：原文已有的场景词不算新增', () => {
  const original = '线上订单接口 500 了，帮我看看怎么修';
  const report = guardPrompt({
    original,
    enhanced: `你是一名资深工程师。\n\n${original}\n\n先给结论。`,
    skeleton: '',
    tier: 'standard',
    language: 'zh',
    maxOutputChars: 12000,
    factMode: 'numeric',
    minIntentCoverage: 0.3,
    allowFences: true,
  });
  assert.deepEqual(report.softFindings, []);
});

test('守卫：本地路径不产生软信号（模板不会引入场景词）', () => {
  const original = '订单接口 500 了，帮我看看怎么修';
  const report = guardPrompt({
    original,
    enhanced: `${original}\n\n请结合线上日志分析。`,
    skeleton: '',
    tier: 'standard',
    language: 'zh',
    maxOutputChars: 12000,
  });
  assert.deepEqual(report.softFindings, []);
});

test('折叠：连续未变段收成 gap，首尾各留一行上下文', () => {
  const lines = [
    ...Array.from({ length: 10 }, (_, i) => ({ op: 'equal' as const, text: `line-${i}` })),
    { op: 'add' as const, text: '新增的一行' },
  ];
  const folded = foldDiff(lines, 1);
  assert.equal(folded[0].text, 'line-0', '保留首行');
  assert.equal(folded[1].gap, 8, '中间 8 行折叠');
  assert.equal(folded[2].text, 'line-9', '保留末行');
  assert.equal(folded[3].text, '新增的一行');
});

test('折叠：未变段不超过阈值时原样保留，不产生 gap', () => {
  const lines = [
    { op: 'equal' as const, text: 'a' },
    { op: 'equal' as const, text: 'b' },
    { op: 'add' as const, text: 'c' },
  ];
  assert.equal(foldDiff(lines, 1).some((line) => line.gap !== undefined), false);
});

test('折叠：纯空白的增删行被丢弃，避免 diff 里出现只有空行的改动', () => {
  const lines = [
    { op: 'equal' as const, text: '正文' },
    { op: 'add' as const, text: '   ' },
    { op: 'add' as const, text: '要求：先给结论。' },
  ];
  const folded = foldDiff(lines, 1);
  assert.equal(folded.filter((line) => line.op === 'add').length, 1);
  assert.equal(folded.filter((line) => line.op === 'add')[0].text, '要求：先给结论。');
});

test('行内片段：只标记中间真正变化的部分', () => {
  const segments = inlineSegments('要求：先给结论；影响范围待补充。', '要求：先给结论；影响范围与验证方式待补充。');
  assert.ok(segments.some((item) => item.changed));
  const changed = segments.filter((item) => item.changed).map((item) => item.text).join('');
  assert.ok(changed.includes('与验证方式'));
  const unchanged = segments.filter((item) => !item.changed).map((item) => item.text).join('');
  assert.ok(unchanged.startsWith('要求：先给结论；影响范围'));
});

test('折叠：remove 与紧随其后的 add 配对，add 行带 segments', () => {
  const lines = [
    { op: 'remove' as const, text: '结论：需要补充信息' },
    { op: 'add' as const, text: '结论：需要补充信息与复现步骤' },
  ];
  const folded = foldDiff(lines, 1);
  const added = folded.find((line) => line.op === 'add');
  assert.ok(added && Array.isArray(added.segments));
  assert.ok(added.segments!.some((item) => item.changed));
});
