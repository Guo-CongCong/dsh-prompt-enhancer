import test from 'node:test';
import assert from 'node:assert/strict';
import { renderPrompt, type RenderInput } from '../src/core/render.js';
import { countFences } from '../src/core/text.js';

function input(overrides: Partial<RenderInput>): RenderInput {
  return {
    rawText: '帮我写个周报，这周做了登录重构',
    intent: 'writing',
    tier: 'standard',
    language: 'zh',
    longMode: false,
    structured: false,
    style: 'natural',
    contextApproved: false,
    ...overrides,
  };
}

test('自然风格：开发者角色 + 原文保留 + 默认假设', () => {
  const output = renderPrompt(input({}));
  assert.ok(output.text.startsWith('你是一名研发团队的技术负责人。'));
  assert.ok(output.text.includes('帮我写个周报，这周做了登录重构'));
  assert.ok(output.text.includes('目标读者按“直属上级与技术团队”处理'));
  assert.ok(output.text.includes('篇幅按“一页以内”处理'));
  assert.equal(output.placeholders.length, 0);
  assert.ok(output.changes.some((item) => item.kind === 'role'));
  assert.ok(output.changes.some((item) => item.kind === 'assumption'));
});

test('自然风格：调试任务补环境与复现占位，不猜技术事实', () => {
  const raw = '订单接口 500 了，日志里是 Cannot read properties of undefined，帮我看看怎么修';
  const output = renderPrompt(input({ rawText: raw, intent: 'code_debug' }));
  assert.ok(output.text.startsWith('你是一名资深软件工程师。'));
  assert.ok(output.text.includes('最小复现路径'));
  assert.ok(output.text.includes('如果缺少运行环境与版本'));
  assert.ok(output.placeholders.some((item) => item.slot === 'env'));
});

test('自然风格：代码围栏与缩进原样保留', () => {
  const rawText = '```ts\nconst  a = 1;\n  if (a) { return a; }\n```\n帮我解释这段代码';
  const output = renderPrompt(input({ rawText, intent: 'general_qa' }));
  assert.equal(countFences(output.text), 2);
  assert.ok(output.text.includes(rawText));
  assert.ok(output.text.includes('  if (a) { return a; }'));
});

test('自然风格：长材料只在开头加任务说明，正文不动', () => {
  const rawText = Array.from({ length: 600 }, (_, index) => `line-${index}: error code 500`).join('\n');
  const output = renderPrompt(input({ rawText, tier: 'standard', longMode: true, intent: 'code_debug' }));
  assert.ok(output.text.startsWith('请阅读下面的材料'));
  assert.ok(output.text.includes(rawText));
  assert.ok(output.text.length < rawText.length + 400);
});

test('自然风格：轻改只追加一条约束', () => {  const rawText = '把这段英文翻译成中文：hello world';
  const output = renderPrompt(input({ rawText, tier: 'light', intent: 'translation' }));
  assert.equal(output.changes.length, 1);
  assert.equal(output.placeholders.length, 0);
  assert.ok(output.text.startsWith(rawText));
  assert.ok(output.text.includes('保持术语一致'));
});

test('自然风格：深度档加入复述、分步与自检', () => {
  const output = renderPrompt(
    input({
      rawText: '帮我设计一个订单状态机，覆盖退款、部分发货与超时关闭',
      tier: 'deep',
      intent: 'analysis',
    }),
  );
  assert.ok(output.text.includes('复述你的理解'));
  assert.ok(output.text.includes('自检清单'));
  assert.ok(output.text.includes('分步给出方案'));
  assert.ok(output.placeholders.length <= 3);
});

test('自然风格：英文输入得到英文角色与约束', () => {
  const output = renderPrompt(
    input({
      rawText: 'Write a weekly report about the login refactor and three bug fixes',
      language: 'en',
      intent: 'writing',
    }),
  );
  assert.ok(output.text.startsWith('You are an engineering lead.'));
  assert.ok(output.text.includes('Lead with the conclusion'));
});

test('自然风格：上下文标签未确认时不进入提示词', () => {
  const unapproved = renderPrompt(
    input({
      rawText: '帮我实现一个分页接口',
      intent: 'code_change',
      context: { stackTags: ['TypeScript'], workdirKind: 'repo' },
      contextApproved: false,
    }),
  );
  assert.ok(!unapproved.text.includes('TypeScript'));

  const approved = renderPrompt(
    input({
      rawText: '帮我实现一个分页接口',
      intent: 'code_change',
      context: { stackTags: ['TypeScript'], workdirKind: 'repo' },
      contextApproved: true,
    }),
  );
  assert.ok(approved.text.startsWith('你是一名资深 TypeScript 工程师。'));
  assert.ok(approved.text.includes('这个项目使用 TypeScript'));
});

test('标签风格：仍可用 sections 切回显式结构', () => {
  const output = renderPrompt(input({ style: 'sections' }));
  assert.ok(output.text.startsWith('【任务】'));
  assert.ok(output.text.includes('【需要你补充】'));
  assert.ok(output.text.includes('【待补充：目标读者】'));
  assert.ok(output.text.includes('【交付要求】'));
  assert.ok(!output.skeleton.includes('登录重构'));
});

test('自然风格：骨架不含原文，供守卫做事实白名单', () => {
  const output = renderPrompt(input({}));
  assert.ok(!output.skeleton.includes('登录重构'));
  assert.ok(output.skeleton.startsWith('你是一名'));
});

test('自然风格：原文已含轻改约束时不再重复追加，也不报“追加了一条约束”', () => {
  // 真实反例：用户输入末尾就写着这条约束，旧实现会再拼一遍，diff 显示“新增 2 行”
  const raw = '做一个贪吃蛇小游戏\n要求：先给结论；不确定的内容直接标注，不要补造事实。';
  const output = renderPrompt(input({ rawText: raw, tier: 'light', intent: 'general_qa' }));
  assert.equal(output.text, raw, '与原文逐字相同，上层据此显示“原文已足够”');
  assert.equal(output.changes.length, 0, '没有实际改动就不应产生 change 项');
});

test('自然风格：原文不含该约束时，轻改仍会追加一条', () => {
  const raw = '做一个贪吃蛇小游戏，用 canvas 实现';
  const output = renderPrompt(input({ rawText: raw, tier: 'light', intent: 'general_qa' }));
  assert.notEqual(output.text, raw);
  assert.ok(output.text.startsWith(raw));
  assert.equal(output.changes.filter((item) => item.kind === 'constraint').length, 1);
});
