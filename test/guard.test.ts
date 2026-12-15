import test from 'node:test';
import assert from 'node:assert/strict';
import { guardPrompt } from '../src/core/guard.js';
import { renderPrompt } from '../src/core/render.js';

const ORIGINAL = '订单接口 500 了，日志里是 Cannot read properties of undefined，帮我看看怎么修';

function guard(enhanced: string, options: { original?: string; skeleton?: string; mode?: 'strict' | 'numeric' } = {}) {
  return guardPrompt({
    original: options.original ?? ORIGINAL,
    enhanced,
    skeleton: options.skeleton ?? '',
    tier: 'standard',
    language: 'zh',
    maxOutputChars: 12000,
    factMode: options.mode,
  });
}

test('守卫：正常增强通过', () => {
  const rendered = renderPrompt({
    rawText: ORIGINAL,
    intent: 'code_debug',
    tier: 'standard',
    language: 'zh',
    longMode: false,
    structured: false,
    style: 'natural',
    contextApproved: false,
  });
  const report = guard(rendered.text, { skeleton: rendered.skeleton });
  assert.equal(report.passed, true, JSON.stringify(report));
  assert.equal(report.intentCoverage, 1);
  assert.deepEqual(report.newFacts, []);
});

test('守卫：新增数字被判为编造事实', () => {
  const report = guard(`${ORIGINAL}\n\n【目标】把错误率降到 0.5%`);
  assert.equal(report.passed, false);
  assert.ok(report.failures.includes('fact_added'));
  assert.ok(report.newFacts.some((item) => item.includes('0.5')));
});

test('守卫：丢失原文实体被判为意图丢失', () => {
  const report = guard('【任务】\n帮我看看怎么修');
  assert.equal(report.passed, false);
  assert.ok(report.failures.includes('intent_slot_lost'));
  assert.ok(report.intentCoverage < 0.5);
});

test('守卫：超长被拒绝', () => {
  const report = guard(`${ORIGINAL}\n${'补充说明。'.repeat(400)}`);
  assert.ok(report.failures.includes('length_exceeded'));
});

test('守卫：新增代码围栏被判为不可粘贴', () => {
  const report = guard(`\`\`\`\n${ORIGINAL}`);
  assert.ok(report.failures.includes('paste_unsafe'));
});

test('守卫：numeric 模式放行措辞、拦截数字', () => {
  const original = '帮我优化注册转化率';
  const wording = guard(`${original}\n\nConclusion: improve the signup funnel.`, {
    original,
    mode: 'numeric',
  });
  assert.equal(wording.passed, true, JSON.stringify(wording));

  const strict = guard(`${original}\n\nConclusion: improve the signup funnel.`, { original, mode: 'strict' });
  assert.equal(strict.passed, false);
  assert.ok(strict.failures.includes('fact_added'));

  const fabricated = guard(`${original}\n\n目标：提升到 30%`, { original, mode: 'numeric' });
  assert.equal(fabricated.passed, false);
  assert.deepEqual(fabricated.newFacts, ['30%']);
});

test('守卫：列表编号与“2-3 种”不算新增事实', () => {
  const original = '订单接口 500 了，帮我看看怎么修';
  const enhanced = `你是一名资深工程师。\n\n${original}\n\n请按以下结构输出：\n1. 根因\n2. 修复方案（列出 2-3 种可能）\n3. 验证方式`;
  const report = guardPrompt({
    original,
    enhanced,
    skeleton: '你是一名资深工程师。\n\n',
    tier: 'standard',
    language: 'zh',
    maxOutputChars: 12000,
    factMode: 'numeric',
    minIntentCoverage: 0.6,
    requireKeyAnchors: true,
  });
  assert.equal(report.passed, true, JSON.stringify(report));
});

test('守卫：云端允许成对的新增代码块，本地仍拒绝', () => {
  const original = '帮我看看这段代码为什么报错';
  const enhanced = `${original}\n\n\`\`\`ts\nconst a = b;\n\`\`\``;
  const local = guardPrompt({ original, enhanced, skeleton: '', tier: 'standard', language: 'zh', maxOutputChars: 12000 });
  assert.ok(local.failures.includes('paste_unsafe'));

  const cloud = guardPrompt({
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
  assert.equal(cloud.passed, true, JSON.stringify(cloud));
});

test('守卫：版本号前缀丢失会被判为事实变化', () => {
  const original = '写 v2.3.0 的 release note';
  const enhanced = '你是一名工程师。\n\n写 2.3.0 的 release note\n\n先给结论。';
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
  assert.equal(report.passed, false);
  assert.ok(report.failures.includes('intent_slot_lost'));
  assert.ok(report.missingSlots.includes('v2.3.0'));
});

test('守卫：空结果不可粘贴', () => {
  const report = guard('   ');
  assert.equal(report.passed, false);
  assert.ok(report.failures.includes('paste_unsafe'));
});

test('守卫：裸小整数按结构编号处理，不判为新增事实', () => {
  const original = '给用户列表接口加分页';
  const enhanced = `你是一名资深工程师。\n\n${original}\n\n请按以下结构输出：\n1. 方案\n2. 影响范围\n（3）验证方式\n共 3 步完成`;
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
  assert.equal(report.passed, true, JSON.stringify(report));
});

test('守卫：带可度量单位的数字仍按事实拦截', () => {
  const original = '帮我优化一下查询';
  const cases = ['把响应时间降到 320ms', '性能提升 5 倍', '错误率控制在 2%', '需要 15 个并发'];
  for (const extra of cases) {
    const report = guardPrompt({
      original,
      enhanced: `你是一名资深工程师。\n\n${original}\n\n${extra}`,
      skeleton: '',
      tier: 'standard',
      language: 'zh',
      maxOutputChars: 12000,
      factMode: 'numeric',
      minIntentCoverage: 0.3,
      allowFences: true,
    });
    assert.equal(report.passed, false, `应拦截：${extra}`);
    assert.ok(report.failures.includes('fact_added'));
  }
});

test('守卫：原文已有的数字不算新增', () => {
  const original = '每页 20 条，保持现有返回结构';
  const report = guardPrompt({
    original,
    enhanced: `你是一名资深工程师。\n\n${original}\n\n先说明方案，再给改动。`,
    skeleton: '',
    tier: 'standard',
    language: 'zh',
    maxOutputChars: 12000,
    factMode: 'numeric',
    minIntentCoverage: 0.3,
    allowFences: true,
  });
  assert.equal(report.passed, true, JSON.stringify(report));
});
