import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeRewriteQuestions, primaryQuestions } from '../src/core/questions.js';

const SAMPLE = [
  '目标',
  '- 在浏览器里实现一个可独立运行的贪吃蛇小游戏',
  '',
  '功能',
  '- 技术栈：【待补充：原生 Canvas / React / Vue / 其他】',
  '- 操作方式：【待补充：键盘方向键或 WASD / 鼠标 / 触屏滑动】',
  '- 是否需要移动端适配：【待补充：是否需要移动端适配】',
  '- 是否需要支持暂停：【待补充：是否需要支持暂停】',
  '- 是否需要最高分及是否本地保存：【待补充：是否需要最高分及是否本地保存】',
  '- 若包含暂停功能则验收：【待补充：若包含暂停功能则验收】',
  '',
  '界面与体验',
  '- 视觉风格：【待补充：配色 / 主题偏好】',
  '',
  '交付',
  '- 交付形态：【待补充：单个 HTML 文件 / 前端项目工程】',
  '- 运行方式：【待补充：直接双击打开 / 本地起服务 / 构建命令】',
  '- 目标棋盘尺寸与目标设备：【待补充：目标棋盘尺寸与目标设备】',
  '',
  '验收',
  '- 【待补充：用户自定义验收标准】',
  '- 【待补充：怎样算完成，如连续完成 5 轮不中断】',
].join('\n');

test('待补充归一化：不再出现“标签 = 候选”，且没有空标签', () => {
  const { questions } = normalizeRewriteQuestions(SAMPLE);
  assert.ok(questions.length <= 8, `问题应收敛，实际 ${questions.length}`);
  for (const question of questions) {
    assert.ok(question.label.length > 0);
    assert.equal(
      question.options.some((option) => option.value === question.label),
      false,
      `${question.label} 不能同时是候选`,
    );
    assert.equal(
      question.options.some((option) => option.value === '其他'),
      false,
      '「其他」不能作为可点击候选',
    );
    assert.equal(question.options.every((option) => option.value.length <= 16), true);
  }
});

test('待补充归一化：布尔题只给是 / 否，并且可默认项进 assumptions', () => {
  const { questions, assumptions } = normalizeRewriteQuestions(SAMPLE);
  const pause = questions.find((question) => question.label.includes('暂停'));
  assert.ok(pause);
  assert.equal(pause?.kind, 'boolean');
  assert.deepEqual(pause?.options.map((option) => option.value), ['是', '否']);
  const visual = questions.find((question) => question.label.includes('视觉'));
  assert.ok(visual);
  assert.equal(visual?.kind, 'text', '配色/主题偏好不是互斥值');
  assert.ok(assumptions.some((item) => item.label.includes('视觉')));
  const stack = questions.find((question) => question.label.includes('技术栈'));
  assert.equal(stack?.priority, 'blocking');
  assert.equal(stack?.allowOther, true);
});

test('待补充归一化：同一主题的重复占位只保留一条', () => {
  const { questions } = normalizeRewriteQuestions(SAMPLE);
  const pause = questions.filter((question) => question.label.includes('暂停'));
  assert.equal(pause.length, 1);
  const high = questions.filter((question) => question.label.includes('最高分'));
  assert.equal(high.length, 1);
  const device = questions.filter((question) => question.label.includes('设备'));
  assert.equal(device.length, 1);
});

test('primaryQuestions：阻塞项排在前面，最多 5 条', () => {
  const { questions } = normalizeRewriteQuestions(SAMPLE);
  const primary = primaryQuestions(questions, 5);
  assert.equal(primary.length, 5);
  assert.equal(primary[0].priority, 'blocking');
});

test('待补充归一化：验收示例去掉“例如”后才是默认值', () => {
  const bundle = normalizeRewriteQuestions('验收\n- 【待补充：怎样算完成，例如连续完成 5 轮不中断】');
  const acceptance = bundle.questions.find((question) => question.label.includes('怎样算完成'));
  assert.ok(acceptance);
  assert.equal(acceptance?.default, '连续完成 5 轮不中断');
  assert.equal(bundle.assumptions[0]?.value, '连续完成 5 轮不中断');
});

test('待补充归一化：旧结果没有占位符时返回空集合', () => {
  const bundle = normalizeRewriteQuestions('目标\n- 已经足够明确');
  assert.deepEqual(bundle.questions, []);
  assert.deepEqual(bundle.assumptions, []);
});
