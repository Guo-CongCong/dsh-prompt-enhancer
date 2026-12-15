import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyIntent, selectTier } from '../src/core/classify.js';
import { detectScene } from '../src/core/rewrite.js';

test('分类：动词 + 产物（做游戏/网页/脚本）归为 code_change，不落通用问答', () => {
  assert.equal(classifyIntent('帮我做一个贪吃蛇小游戏').intent, 'code_change');
  assert.equal(classifyIntent('帮我写个爬虫抓竞品价格').intent, 'code_change');
  assert.equal(classifyIntent('开发一个登录页面').intent, 'code_change');
  // 行业分析仍然是 analysis，不被“游戏/网页”单独带走
  assert.equal(classifyIntent('分析小游戏行业的留存趋势').intent, 'analysis');
});

test('意图分类：写作请求优先于其中的 bug 关键词', () => {
  const result = classifyIntent('帮我写个周报，这周做了登录重构和修了3个bug');
  assert.equal(result.intent, 'writing');
});

test('意图分类：报错信息判为调试', () => {
  const result = classifyIntent('订单接口 500 了，日志里是 Cannot read properties of undefined，帮我看看怎么修');
  assert.equal(result.intent, 'code_debug');
});

test('意图分类：翻译请求', () => {
  assert.equal(classifyIntent('把下面这段英文翻译成中文：hello world').intent, 'translation');
});

test('选档：闲聊跳过', () => {
  const result = selectTier({
    text: '在吗',
    requestedTier: 'standard',
    defaultTier: 'standard',
    alreadyStructured: false,
    longMode: false,
    deepAvailable: true,
  });
  assert.equal(result.skip, true);
  assert.equal(result.skipReason, 'chat_passthrough');
  assert.equal(result.tier, 'light');
});

test('选档：已结构化输入降为轻改', () => {
  const result = selectTier({
    text: '我需要一个排序函数，要求：\n1. 稳定\n2. 不改入参\n3. O(n log n)\n输出格式：TypeScript',
    requestedTier: 'standard',
    defaultTier: 'standard',
    alreadyStructured: true,
    longMode: false,
    deepAvailable: true,
  });
  assert.equal(result.tier, 'light');
  assert.ok(result.downgrades.includes('already_structured'));
});

test('选档：没有 systemPrompt 时深度档降为标准', () => {
  const result = selectTier({
    text: '帮我设计一个订单系统的状态机，要考虑退款、部分发货和超时关闭三种情况',
    requestedTier: 'deep',
    defaultTier: 'deep',
    alreadyStructured: false,
    longMode: false,
    deepAvailable: false,
  });
  assert.equal(result.tier, 'standard');
  assert.ok(result.downgrades.includes('deep_requires_system_prompt'));
});

test('选档：极短输入降为轻改', () => {
  const result = selectTier({
    text: '解释一下幂等',
    requestedTier: 'standard',
    defaultTier: 'standard',
    alreadyStructured: false,
    longMode: false,
    deepAvailable: true,
  });
  assert.equal(result.tier, 'light');
  assert.ok(result.downgrades.includes('short_input'));
});

test('分类：补测试类需求归为 code_change，不被“失败”误判为报错', () => {
  // “签名失败”是测试场景，不是线上故障
  assert.equal(classifyIntent('给支付回调补单元测试，覆盖重复通知和签名失败').intent, 'code_change');
  assert.equal(classifyIntent('补充测试用例覆盖登录路径').intent, 'code_change');
  // 真的是跑测试报错，仍然是调试
  assert.equal(classifyIntent('跑单元测试失败，报 Cannot find module').intent, 'code_debug');
});

test('分类：含“数据库”的选型需求归为 research，不落到 analysis', () => {
  assert.equal(classifyIntent('调研向量数据库选型，用于 5000 万 chunk 的 RAG 检索').intent, 'research');
  assert.equal(classifyIntent('分析最近三个月 DAU 从 12 万掉到 9 万的原因').intent, 'analysis');
});

test('选档：报错排查的短句保留标准档，其余短句降为轻改', () => {
  const pick = (text: string) =>
    selectTier({
      text,
      requestedTier: 'standard',
      defaultTier: 'standard',
      alreadyStructured: false,
      longMode: false,
      deepAvailable: false,
    });
  // 13 字以上、带报错特征的短句不再降档
  const debug = pick('登录接口 500 报错，帮我看看怎么修');
  assert.equal(debug.intent, 'code_debug');
  assert.equal(debug.tier, 'standard');
  // 过短仍降档，避免把“怎么修”扩成一页
  assert.equal(pick('登录接口报错，怎么修').tier, 'light');
});

test('分类：售后沟通是写作请求，不落通用问答', () => {
  assert.equal(classifyIntent('客户申请退款，订单已经签收了，怎么回复').intent, 'writing');
  assert.equal(classifyIntent('买家说漏发了一件配件，要求补发').intent, 'writing');
  assert.equal(classifyIntent('拟一份客服通知，告知物流延迟').intent, 'writing');
});

test('分类：售后写作不抢开发需求', () => {
  assert.equal(classifyIntent('给退款流程补 3 个回归用例，覆盖重复退款').intent, 'code_change');
});

test('分类：表格尺寸核对归为分析，不靠“异常”落调试', () => {
  assert.equal(classifyIntent('把这三张表的包装尺寸核对一下，找出误差大于 1cm 的 SKU').intent, 'analysis');
  assert.equal(classifyIntent('筛查价格表里大于 100 的异常值').intent, 'analysis');
});

test('分类：调研/选型优先于泛化对比', () => {
  assert.equal(classifyIntent('对比三个 CRM 选型，给出推荐').intent, 'research');
  assert.equal(classifyIntent('调研竞品定价策略，整理成对比表').intent, 'research');
});

test('分类 0.53.24：写脚本/扩展是代码产物，不落写作', () => {
  assert.equal(classifyIntent('写一个自动整理下载文件夹的脚本。').intent, 'code_change');
  assert.equal(classifyIntent('写一个 Chrome 扩展，点击按钮把当前 URL 复制到剪贴板。').intent, 'code_change');
  // raw 可以是 generic，但绝不能是 writing/analysis；schemaKey(generic)=code
  assert.equal(detectScene('写一个自动整理下载文件夹的脚本。', 'code_change'), 'generic');
  assert.equal(
    detectScene('写一个 Chrome 扩展，点击按钮把当前 URL 复制到剪贴板。', 'code_change'),
    'generic',
  );
});

test('分类 0.53.24：产品介绍 / 招聘 JD 是写作，不落通用问答', () => {
  assert.equal(classifyIntent('写产品介绍，不要用「领先」「颠覆」这类词。').intent, 'writing');
  assert.equal(classifyIntent('写招聘 JD，不要写「抗压能力强」「狼性团队」。').intent, 'writing');
  assert.equal(detectScene('写产品介绍，不要用「领先」「颠覆」这类词。', 'writing'), 'writing');
  assert.equal(detectScene('写招聘 JD，不要写「抗压能力强」「狼性团队」。', 'writing'), 'writing');
  // 没有「写/撰写/起草」前缀的问答不能被写作规则抢走
  assert.equal(classifyIntent('介绍一下 Redis 的缓存击穿。').intent, 'general_qa');
  assert.notEqual(detectScene('介绍一下 Redis 的缓存击穿。', 'general_qa'), 'writing');
});

test('分类 0.53.24：写 SQL 查询是 code_change，detectScene 在「统计」前返回 generic', () => {
  const sql = '写 SQL 查询，统计 orders 表每月 GMV，字段 order_id、paid_at、amount。';
  assert.equal(classifyIntent(sql).intent, 'code_change');
  assert.equal(detectScene(sql, 'code_change'), 'generic');
});

test('分类 0.53.24：自我介绍仍是写作，30 天培养计划仍是 analysis', () => {
  assert.equal(classifyIntent('写一段自我介绍，100 字内。').intent, 'writing');
  const plan = '设计一个新人 30 天培养计划，每周 1 次复盘，第 30 天验收。';
  assert.equal(classifyIntent(plan).intent, 'analysis');
  assert.equal(detectScene(plan, 'analysis'), 'analysis');
});
