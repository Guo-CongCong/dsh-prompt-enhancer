import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRewriteMessages, detectScene, localRewrite } from '../src/core/rewrite.js';
import { SPEC_SCENES, detectSpecForm, schemaForScene } from '../src/core/spec-schema.js';

test('本地改写：小游戏给出开始/暂停/结束等通用清单，未知项留占位', () => {
  const out = localRewrite('做一个贪吃蛇小游戏', 'general_qa', 'zh');
  assert.equal(out.provider, 'local-template');
  assert.ok(out.text.includes('开始 / 暂停 / 重新开始'));
  assert.ok(out.text.includes('【待补充：'));
  assert.equal(out.text.includes('React'), false, '不替用户选技术栈');
});

test('本地改写：写作走读者/篇幅，而不是技术清单', () => {
  const out = localRewrite('帮我写个年终总结', 'writing', 'zh');
  assert.ok(out.text.includes('读者'));
  assert.equal(out.text.includes('技术栈'), false);
});

test('本地改写：未识别场景用通用骨架，仍保留占位', () => {
  const out = localRewrite('整理一下这些数据', 'general_qa', 'zh');
  assert.ok(out.text.startsWith('请完成：'));
  assert.ok(out.text.includes('【待补充：'));
});

test('本地改写：去掉“帮我”这类客套前缀', () => {
  const out = localRewrite('帮我做一个贪吃蛇小游戏', 'general_qa', 'zh');
  assert.ok(out.text.includes('「做一个贪吃蛇小游戏」'));
  assert.equal(out.text.includes('帮我做'), false);
});

test('改写提示词：明确禁止编造业务规则与选型', () => {
  const { system } = buildRewriteMessages('做一个贪吃蛇', 'zh');
  assert.ok(system.includes('不要编造业务规则'));
  assert.ok(system.includes('【待补充'));
  assert.ok(system.includes('不要开场白'));
});

test('改写提示词：英文输入走英文系统提示', () => {
  const { system } = buildRewriteMessages('build a snake game', 'en');
  assert.ok(system.includes('Never invent business rules'));
  assert.ok(system.includes('[TODO'));
});

test('场景骨架：六套均为 5–8 段，写作注入交付物且不出现软件段落', () => {
  for (const scene of SPEC_SCENES) {
    const schema = schemaForScene(scene, 'zh');
    assert.ok(schema.sections.length >= 5 && schema.sections.length <= 8, `${scene}: ${schema.sections.length}`);
  }
  const { system } = buildRewriteMessages('写个周报', 'zh', 'raw', '写个周报', '', 'writing');
  assert.ok(system.includes('周报正文'));
  assert.equal(system.includes('界面与体验'), false);
  assert.ok(
    system.includes('分段：目标 / 读者与用途 / 结构大纲 / 篇幅与语气 / 必须包含 / 需要你提供 / 交付 / 验收'),
  );
});

test('场景骨架：缺省 scene 保留 0.27.0 的五段提示词', () => {
  const { system } = buildRewriteMessages('做一个贪吃蛇', 'zh');
  assert.ok(system.includes('目标 / 功能 / 界面与体验 / 交付 / 验收'));
  assert.equal(system.includes('交付物：'), false);
  assert.equal(system.includes('分段：'), false);
});

test('场景骨架：英文写作使用 Reader & Purpose 与 Length & Tone', () => {
  const { system } = buildRewriteMessages('write a weekly report', 'en', 'raw', 'write a weekly report', '', 'writing');
  assert.ok(system.includes('Reader & Purpose'));
  assert.ok(system.includes('Length & Tone'));
  assert.equal(system.includes('UI & UX'), false);
});

test('交付形态：写作缺素材时写模板形态，并要求首行声明', () => {
  const { system } = buildRewriteMessages('写个周报', 'zh', 'raw', '写个周报', '', 'writing');
  assert.ok(system.includes('交付形态：模板'));
  assert.ok(system.includes('首行固定输出「交付形态：模板」'));
  assert.ok(system.includes('需要你提供'));
  assert.ok(system.includes('总数最多 6 个'));
});

test('交付形态：缺省场景仍为成品，旧提示词不写形态行', () => {
  assert.equal(detectSpecForm('写个周报'), 'finished');
  const { system } = buildRewriteMessages('做一个贪吃蛇', 'zh');
  assert.equal(system.includes('交付形态：'), false);
  assert.equal(system.includes('首行固定输出'), false);
});

test('场景：售后补件/缺件归生活场景，不落写作或通用', () => {
  const intent = 'writing' as const;
  assert.equal(detectScene('客户说少了一件配件，帮我写回复，说明补发时间', intent), 'life');
  assert.equal(detectScene('买家说漏发了一件配件，要求补发', intent), 'life');
});

test('场景：写作中的售后事实仍归生活，不被“说明”带到写作', () => {
  assert.equal(detectScene('写一封给客户的延期说明，说明新的交付时间', 'writing'), 'writing');
  assert.equal(detectScene('拟一份客服通知，告知物流延迟', 'writing'), 'life');
});

test('场景：退款邮件属于写作文档，不再被售后规则抢走', () => {
  assert.equal(detectScene('帮我写一封给客户的退款说明邮件', 'writing'), 'writing');
});

test('场景：退款模板/信函属于写作文档', () => {
  assert.equal(detectScene('写一份退款申请模板，发给买家填写', 'writing'), 'writing');
  assert.equal(detectScene('拟一封给客户的退款信函，说明到账时间', 'writing'), 'writing');
});

test('场景：没有文档形态的退款沟通仍归生活', () => {
  assert.equal(detectScene('客户申请退款，订单已经签收了，怎么回复', 'writing'), 'life');
});

test('场景：补件沟通即使带“说明”也仍是生活场景', () => {
  assert.equal(detectScene('客户说少了一件配件，帮我写回复，说明补发时间', 'writing'), 'life');
});

test('场景：研究/翻译是任务方式，优先于正文里的对比和发货', () => {
  assert.equal(detectScene('对比三个 CRM 选型，给出推荐', 'research'), 'research');
  assert.equal(detectScene('把这句话翻成英文：预计周五发货', 'translation'), 'translation');
});

test('场景：代码任务里的退款不是售后', () => {
  assert.equal(detectScene('给退款流程补 3 个回归用例，覆盖重复退款', 'code_change'), 'generic');
});

test('场景：爬虫/游戏仍在写作之前', () => {
  assert.equal(detectScene('帮我写个爬虫抓竞品价格并保存 CSV', 'code_change'), 'crawler');
  assert.equal(detectScene('帮我做一个贪吃蛇小游戏', 'code_change'), 'game');
});

test('场景：未知场景仍回退 generic，写作/分析按意图兜底', () => {
  assert.equal(detectScene('整理一下这些数据', 'general_qa'), 'generic');
  assert.equal(detectScene('润色这段产品介绍', 'writing'), 'writing');
  assert.equal(detectScene('分析退款率上升的原因', 'analysis'), 'analysis');
});

const deleteSpec = [
  '## 目标',
  '交付爬虫。',
  '## 功能',
  '抓取价格。',
  '## 界面与体验',
  '不需要界面。',
  '## 数据与接口',
  '保存 CSV。',
].join('\n');

test('删除规则：中文删节命中真实小节，追加定向规则', () => {
  const { system } = buildRewriteMessages('去掉界面部分', 'zh', 'refine', '写个爬虫', deleteSpec, 'crawler');
  assert.ok(system.includes('只删除「界面与体验」小节'));
  assert.ok(system.includes('其他小节逐字保留'));
  assert.ok(system.includes('删除后总字数必须低于当前规格'));
});

test('删除规则：英文删节命中 UI & UX，追加英文定向规则', () => {
  const englishSpec = [
    '## Goal',
    'Build a crawler.',
    '## Features',
    'Collect prices.',
    '## UI & UX',
    'No UI needed.',
    '## Delivery',
    'Save CSV.',
  ].join('\n');
  const { system } = buildRewriteMessages('remove the UI & UX section', 'en', 'refine', 'build a crawler', englishSpec, 'crawler');
  assert.ok(system.includes('delete only the "UI & UX" section'));
  assert.ok(system.includes('keep every other section verbatim'));
});

test('删除规则：非删节指令不追加，避免把“不要用数据库”误判成删小节', () => {
  const { system } = buildRewriteMessages('不要用数据库，改成 CSV', 'zh', 'refine', '写个爬虫', deleteSpec, 'crawler');
  assert.equal(system.includes('本次补充要求是删除操作'), false);
});

test('删除规则：目标不是真实小节时不追加', () => {
  const { system } = buildRewriteMessages('去掉支付模块', 'zh', 'refine', '写个爬虫', deleteSpec, 'crawler');
  assert.equal(system.includes('本次补充要求是删除操作'), false);
});

test('refine 小节：规则 6 列当前规格标题，不再落 generic 七小节', () => {
  const { system } = buildRewriteMessages('更简洁，控制在 150 字内', 'zh', 'refine', '写个爬虫', deleteSpec, 'crawler');
  assert.ok(system.includes('小节标题与顺序逐字沿用当前规格：目标 / 功能 / 界面与体验 / 数据与接口'));
  assert.equal(system.includes('范围 / 功能 / 界面与体验 / 数据与接口 / 异常与边界'), false);
  assert.ok(system.includes('必须逐字保留当前规格的全部小节标题与顺序'), '150 字必须进强保留条款');
});

test('refine 小节：旧调用分支（无 scene）同样沿用当前规格标题', () => {
  const { system } = buildRewriteMessages('更简洁，控制在 150 字内', 'zh', 'refine', '写个爬虫', deleteSpec);
  assert.ok(system.includes('小节标题与顺序逐字沿用当前规格：目标 / 功能 / 界面与体验 / 数据与接口'));
  assert.equal(system.includes('目标 / 范围 / 功能 / 界面与体验 / 数据与接口 / 异常与边界'), false);
  assert.ok(system.includes('必须逐字保留当前规格的全部小节标题与顺序'));
});

test('refine 小节：解析不出标题时仍要求沿用，不退回场景骨架', () => {
  const proseOnly = '这是一段没有小节标题的规格说明，只描述目标与交付。';
  const { system } = buildRewriteMessages('更简洁，控制在 150 字内', 'zh', 'refine', '写个爬虫', proseOnly, 'crawler');
  assert.ok(system.includes('小节标题与顺序逐字沿用当前规格；不得改用其他骨架'));
  assert.equal(system.includes('按「目标 / 范围 / 功能'), false);
});
