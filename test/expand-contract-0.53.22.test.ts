import test from 'node:test';
import assert from 'node:assert/strict';
import { explicitSectionList, normalizeInlineHeadings } from '../src/core/outline.js';
import {
  buildRewriteMessages,
  detectDeliverableKind,
  deliverableWindow,
  expandHardCap,
  measureSpecLength,
  parseExpandCharCap,
  trimSpecToCap,
} from '../src/core/rewrite.js';
import { hardenExpandOutput } from '../src/host/expand-hardening.js';
import { schemaForScene } from '../src/core/spec-schema.js';

const SECTIONS = schemaForScene('generic', 'zh').sections;

/** 生成恰好 total 个汉字、且带通用场景 7 个独立标题的规格 */
function genericSpec(total: number): string {
  const headingChars = measureSpecLength(SECTIONS.join('\n'), 'zh');
  const body = Math.max(0, total - headingChars);
  const per = Math.floor(body / SECTIONS.length);
  return SECTIONS.map((section, index) => {
    const count = index === SECTIONS.length - 1 ? body - per * (SECTIONS.length - 1) : per;
    return `${section}\n${'字'.repeat(count)}`;
  }).join('\n');
}

/** 全文只有一个锚点、且锚点所在的整段没有标点，trim 在 anchorFloor=1 下无法删除 */
function untrimmableSpec(total: number): string {
  const headingChars = measureSpecLength(SECTIONS.join('\n'), 'zh');
  const body = Math.max(0, total - headingChars);
  const fill = '字'.repeat(Math.max(0, body - 3));
  return SECTIONS.map((section, index) => `${section}\n${index === 0 ? `预算3000元${fill}` : ''}`).join('\n');
}

test('T-U01 b01 无显式小节 → explicitSectionList 为空', () => {
  assert.deepEqual(explicitSectionList('帮我做一个待办清单网页，能添加、勾选、删除任务。'), []);
});

test('T-U02 b10 显式三段 → 逐字返回', () => {
  assert.deepEqual(
    explicitSectionList('帮我写一份本周周报，按「本周进展 / 风险 / 下周计划」三段。'),
    ['本周进展', '风险', '下周计划'],
  );
});

test('T-U03 b11 显式四段 → 逐字返回', () => {
  assert.deepEqual(
    explicitSectionList('写一份项目复盘，按「背景 / 时间线 / 根因 / 改进项」四段。'),
    ['背景', '时间线', '根因', '改进项'],
  );
});

test('T-U04 b12 显式四段 → 逐字返回', () => {
  assert.deepEqual(
    explicitSectionList('写一份需求评审结论，按「目标 / 用户 / 功能 / 验收」四段。'),
    ['目标', '用户', '功能', '验收'],
  );
});

test('T-U05 b13/b14 两个独立单引号不是小节列表', () => {
  assert.deepEqual(explicitSectionList('不要使用「领先」「颠覆」这类词。'), []);
  assert.deepEqual(explicitSectionList('不要写「行业领先」「颠覆式创新」这种表述。'), []);
});

test('T-U06 行内标题 → 拆成标题行 + 正文', () => {
  const out = normalizeInlineHeadings('目标：抓取竞品价格\n范围：三个平台', ['目标', '范围', '功能', '验收']);
  assert.equal(out, '目标\n抓取竞品价格\n范围\n三个平台');
});

test('T-U07 同一小节只拆一次，正文里的第二个「目标：」不变成标题', () => {
  const out = normalizeInlineHeadings('目标：A\n目标：B', ['目标']);
  assert.equal(out, '目标\nA\n目标：B');
});

test('T-U08 b10 显式小节省略场景骨架', () => {
  const b10 = '帮我写一份本周周报，按「本周进展 / 风险 / 下周计划」三段。';
  const messages = buildRewriteMessages(b10, 'zh', 'expand', b10, '', 'writing');
  assert.match(messages.system, /本周进展 \/ 风险 \/ 下周计划/);
  assert.doesNotMatch(messages.system, /目标 \/ 读者与用途/);
  assert.match(messages.system, /0e\./);
});

test('T-U09 字数上限：范围取大值、300 字内、全角数字', () => {
  assert.equal(parseExpandCharCap('200–300 字'), 300);
  assert.equal(parseExpandCharCap('300 字内'), 300);
  assert.equal(parseExpandCharCap('150–200 字'), 200);
  assert.equal(parseExpandCharCap('３００ 字内'), 300);
});

test('T-U10 形态上限：generic 600、300 字内 300、800 字仍 600', () => {
  assert.equal(expandHardCap('帮我做一个待办清单网页，能添加、勾选、删除任务。', '', 'zh'), 600);
  assert.equal(expandHardCap('写一段介绍，300 字内。', '', 'zh'), 300);
  assert.equal(expandHardCap('写一段介绍，800 字。', '', 'zh'), 600);
});

test('T-U11 b25/b26/b27 形态窗口', () => {
  assert.deepEqual(deliverableWindow(detectDeliverableKind('写一封延迟发货的道歉邮件，客户是 B 端。')), [200, 300]);
  assert.deepEqual(deliverableWindow(detectDeliverableKind('写新品发布朋友圈文案，面向 25–35 岁女性。')), [150, 200]);
  assert.deepEqual(deliverableWindow(detectDeliverableKind('写一段 60 秒短视频口播，介绍便携榨汁杯。')), [180, 220]);
});

test('T-U12 constraintText-only 小节：C3 四段写进系统提示', () => {
  const source = '给团队写一份 Redis 缓存击穿的处理说明。';
  const constraint = '按「现象 / 原因 / 处理 / 预防」四段；全文 300 字内。';
  const messages = buildRewriteMessages(source, 'zh', 'expand', source, constraint, 'generic');
  assert.match(messages.system, /现象 \/ 原因 \/ 处理 \/ 预防/);
  assert.match(messages.system, /200–300/);
});

test('T-U13 行内标题 + 700 字 → 拆分并裁到 600', () => {
  const base = genericSpec(700);
  const text = base.replace('目标\n', '目标：做竞品价格监控\n').replace('功能\n', '功能：支持三个平台\n');
  const result = hardenExpandOutput(text, '做一个竞品价格监控工具', '', 'generic', 'zh');
  assert.equal(result.normalized, true);
  assert.match(result.text, /^目标\n/);
  assert.doesNotMatch(result.text, /目标：/);
  assert.equal(result.trimmed, true);
  assert.ok(result.after <= 600, `after=${result.after}`);
  assert.equal(result.trimFailed, false);
  assert.equal(result.underMin, false);
});

test('T-U14 超限但每句都带不可删锚点 → trimFailed=true，不静默交付', () => {
  const result = hardenExpandOutput(untrimmableSpec(900), '预算 3000 元', '', 'generic', 'zh');
  assert.equal(result.trimFailed, true);
  assert.ok(result.after > 600, `after=${result.after}`);
});

test('T-U15 199/198 字 → underMin=true，trimFailed=false', () => {
  for (const total of [199, 198]) {
    const result = hardenExpandOutput(genericSpec(total), '写个 SQL 统计月 GMV', '', 'generic', 'zh');
    assert.equal(result.after, total);
    assert.equal(result.underMin, true);
    assert.equal(result.trimFailed, false);
  }
});

test('T-U16 生活话术 90 字 → underMin=true', () => {
  const result = hardenExpandOutput(
    genericSpec(90),
    '写新品发布朋友圈文案，面向 25–35 岁女性',
    '',
    'writing',
    'zh',
  );
  assert.equal(result.kind, 'life');
  assert.equal(result.minChars, 150);
  assert.equal(result.underMin, true);
});

test('T-U17 920 字每句都带不可删锚点 → trimFailed=true', () => {
  const result = hardenExpandOutput(untrimmableSpec(920), '预算 3000 元', '', 'generic', 'zh');
  assert.equal(result.trimFailed, true);
  assert.ok(result.after > 600, `after=${result.after}`);
});

test('T-U18 只有 1/7 小节 → trimFailed=true', () => {
  const result = hardenExpandOutput('目标\n只有目标这一节。', '做一个竞品价格监控工具', '', 'generic', 'zh');
  assert.equal(result.trimFailed, true);
});

test('T-U19 裁剪保留数字锚点 3000', () => {
  const base = genericSpec(650);
  const text = base.replace('功能\n', '功能\n预算 3000 元。\n');
  const result = hardenExpandOutput(text, '把 3000 元预算花完', '', 'generic', 'zh');
  assert.ok(result.after <= 600, `after=${result.after}`);
  assert.match(result.text, /3000/);
});

test('T-U20 trimSpecToCap 的 minChars 下限会阻止继续裁', () => {
  const result = trimSpecToCap(genericSpec(650), 600, 'zh', [], SECTIONS, 640, 1);
  assert.equal(result, null);
});

test('T-U21 恰好 600 字 → 不归一、不裁剪、不报错', () => {
  const result = hardenExpandOutput(genericSpec(600), '做一个竞品价格监控工具', '', 'generic', 'zh');
  assert.equal(result.after, 600);
  assert.equal(result.normalized, false);
  assert.equal(result.trimmed, false);
  assert.equal(result.trimFailed, false);
  assert.equal(result.underMin, false);
});

test('T-U22 显式小节边界：9 项 / 1 项 / 含句读都返回空', () => {
  assert.deepEqual(explicitSectionList('按「目标一 / 目标二 / 目标三 / 目标四 / 目标五 / 目标六 / 目标七 / 目标八 / 目标九」九段'), []);
  assert.deepEqual(explicitSectionList('按「目标」写'), []);
  assert.deepEqual(explicitSectionList('按「目标，范围 / 功能」写'), []);
});
