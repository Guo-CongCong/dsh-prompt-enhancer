import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveConfig } from '../src/config.js';
import {
  MIN_NOTICE_CHARS,
  planConstraintNotice,
  planConstraintNoticeDetailed,
  minNoticeChars,
} from '../src/core/notice.js';
import { renderConstraintOnly } from '../src/core/render.js';
import type { ResolvedConfig } from '../src/types.js';

const DEBUG_CASE = '订单接口 500 了，日志里是 Cannot read properties of undefined，帮我看看怎么修';
/** 恰好 12 个字符、命中 general_qa 且会被降为轻改档（≤16 字） */
const LIGHT_CASE = '这个方案怎么样，值得做吗';

function config(profile: Record<string, unknown> = {}): ResolvedConfig {
  return resolveConfig({ profile: profile as never });
}

test('notice：标准档产出带边界声明的约束块，且不复述原文', () => {
  const decision = planConstraintNoticeDetailed(DEBUG_CASE, config());
  assert.equal(decision.reason, 'ok');
  assert.ok(decision.plan);
  const text = decision.plan!.text;
  assert.ok(text.includes('无需回复'), 'notice 必须声明无需回复，否则模型会当作用户的第二句话回应');
  assert.ok(text.includes('不要'), 'notice 必须声明不要复述本段');
  assert.equal(text.includes(DEBUG_CASE), false, '增量约束不应复述原文');
  assert.equal(decision.plan!.tier, 'standard');
  assert.equal(decision.plan!.intent, 'code_debug');
});

test('notice：notice 模式与内联模式只有头部不同，正文规则一致', () => {
  const input = {
    rawText: DEBUG_CASE,
    intent: 'code_debug' as const,
    tier: 'standard' as const,
    language: 'zh' as const,
    longMode: false,
    structured: false,
    style: 'natural' as const,
    contextApproved: false,
  };
  const inline = renderConstraintOnly(input).text;
  const notice = renderConstraintOnly(input, { notice: true }).text;

  assert.ok(inline.includes('不要把本段当成新任务'), '内联模式沿用旧头部，preview / auto 输出不变');
  assert.equal(inline.includes('无需回复'), false);
  assert.ok(notice.includes('无需回复'));

  // 除首行外必须逐字一致：避免两条路径的规则内容各自漂移
  assert.equal(inline.split('\n').slice(1).join('\n'), notice.split('\n').slice(1).join('\n'));
});

test('notice：空文本与过短文本分桶为 empty / too_short', () => {
  const empty = planConstraintNoticeDetailed('   \n ', config());
  assert.equal(empty.plan, null);
  assert.equal(empty.reason, 'empty');

  const short = planConstraintNoticeDetailed('帮我看看', config());
  assert.equal(short.plan, null);
  assert.equal(short.reason, 'too_short');
  assert.ok('帮我看看'.length < minNoticeChars('帮我看看'));
});

test('notice：中文按 8 字、拉丁按 12 字符计门槛，不再把正常中文短问句判成噪声', () => {
  // 同一把尺子量中英文，会让“幂等键应该怎么设计？”（11 字）被误判为过短
  assert.equal(minNoticeChars('幂等键应该怎么设计？'), 8);
  assert.equal(minNoticeChars('how to design idempotency key'), MIN_NOTICE_CHARS);
  const decision = planConstraintNoticeDetailed('幂等键应该怎么设计？', config());
  assert.notEqual(decision.reason, 'too_short');
});

test('notice：纯确认语按 chat 跳过，不进注入', () => {
  const decision = planConstraintNoticeDetailed('嗯'.repeat(MIN_NOTICE_CHARS), config());
  assert.equal(decision.plan, null);
  assert.equal(decision.reason, 'chat');
});

test('notice：超过输入上限分桶为 too_long', () => {
  const long = `${DEBUG_CASE}${'补充说明'.repeat(400)}`;
  const decision = planConstraintNoticeDetailed(long, config({ limits: { maxInputChars: 200 } }));
  assert.equal(decision.plan, null);
  assert.equal(decision.reason, 'too_long');
});

test('notice：轻改档默认不注入（与 0.2.x 行为一致）', () => {
  const decision = planConstraintNoticeDetailed(LIGHT_CASE, config());
  assert.equal(decision.plan, null);
  assert.equal(decision.reason, 'light_tier');
});

test('notice：coverage=all 时轻改档补一句最小约束', () => {
  const decision = planConstraintNoticeDetailed(LIGHT_CASE, config({ inject: { coverage: 'all' } }));
  assert.equal(decision.reason, 'ok');
  assert.ok(decision.plan);
  assert.equal(decision.plan!.tier, 'light');
  assert.equal(decision.plan!.reason, 'minimal');
  assert.ok(decision.plan!.text.includes('先给结论'));
  // 极简约束不该把原文抄进来
  assert.equal(decision.plan!.text.includes(LIGHT_CASE), false);
});

test('notice：同一输入两次产出完全一致（纯函数，无时钟依赖）', () => {
  const a = planConstraintNoticeDetailed(DEBUG_CASE, config());
  const b = planConstraintNoticeDetailed(DEBUG_CASE, config());
  assert.deepEqual(a, b);
});

test('notice：兼容入口返回与原语义一致的 plan/null', () => {
  assert.equal(planConstraintNotice(DEBUG_CASE, config())?.tier, 'standard');
  assert.equal(planConstraintNotice('帮我看看', config()), null);
});

test('一句话需求且无细节：判为 need_detail 并给出补充建议', () => {
  const decision = planConstraintNoticeDetailed('做一个贪吃蛇小游戏', config());
  assert.equal(decision.plan, null, '不注入，避免“假装增强”');
  assert.equal(decision.reason, 'need_detail');
  assert.ok(Array.isArray(decision.suggestions) && decision.suggestions.length >= 3);
  const slots = decision.suggestions!.map((item) => item.slot);
  assert.ok(slots.includes('stack'));
  assert.ok(decision.suggestions!.every((item) => item.template.includes('待补充')));
});

test('带技术栈或具体数字的需求不算信息不足', () => {
  assert.notEqual(planConstraintNoticeDetailed('用 React 做一个贪吃蛇小游戏', config()).reason, 'need_detail');
  assert.notEqual(planConstraintNoticeDetailed('做一个贪吃蛇，要求 60 帧', config()).reason, 'need_detail');
});

test('完整提问不算信息不足：有疑问词就按正常问题处理', () => {
  assert.notEqual(planConstraintNoticeDetailed('幂等键应该怎么设计？', config()).reason, 'need_detail');
});

test('写作意图的建议槽位是读者/篇幅/要点，而不是技术栈', () => {
  const decision = planConstraintNoticeDetailed('帮我写个年终总结', config());
  if (decision.reason === 'need_detail') {
    const slots = decision.suggestions!.map((item) => item.slot);
    assert.ok(slots.includes('audience'));
    assert.equal(slots.includes('stack'), false);
  }
});

test('极短但有场景的需求进 need_detail，而不是被“太短”拦住', () => {
  for (const text of ['写个爬虫', '写个周报', '翻译成英文', '做个落地页']) {
    const decision = planConstraintNoticeDetailed(text, config());
    assert.equal(decision.reason, 'need_detail', `${text} 应判为需求不足`);
    assert.ok((decision.suggestions ?? []).length >= 2, `${text} 应带建议`);
  }
});

test('噪声输入不给建议：在吗 / 好 / 帮我看看', () => {
  for (const text of ['在吗', '好', '帮我看看']) {
    const decision = planConstraintNoticeDetailed(text, config());
    assert.equal(decision.reason, 'too_short', `${text} 应判为过短`);
    assert.equal(decision.suggestions, undefined);
  }
});

test('建议槽位跟场景走，而不是跟 intent 走', () => {
  // classifyIntent('写个爬虫') 返回 writing，但槽位必须是采集类
  const crawler = planConstraintNoticeDetailed('写个爬虫', config());
  assert.deepEqual(
    (crawler.suggestions ?? []).map((item) => item.slot),
    ['target', 'fields', 'storage'],
  );
  const analysis = planConstraintNoticeDetailed('分析一下销售情况', config());
  assert.deepEqual(
    (analysis.suggestions ?? []).map((item) => item.slot),
    ['scope', 'dimension', 'output'],
  );
  const game = planConstraintNoticeDetailed('做一个贪吃蛇小游戏', config());
  assert.deepEqual(
    (game.suggestions ?? []).map((item) => item.slot),
    ['stack', 'interaction', 'acceptance'],
  );
});

test('完整提问不被判为需求不足，即使很短', () => {
  const decision = planConstraintNoticeDetailed('幂等键应该怎么设计？', config());
  assert.notEqual(decision.reason, 'need_detail');
  assert.equal(decision.suggestions, undefined);
});
