import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import {
  decideTask,
  extractKnownFields,
  selectTier,
} from '../src/core/classify.js';
import { detectScene, localRewrite } from '../src/core/rewrite.js';
import { normalizeRewriteQuestions, primaryQuestions } from '../src/core/questions.js';
import { renderPrompt } from '../src/core/render.js';
import { preprocess } from '../src/core/preprocess.js';
import { buildConstraintPack } from '../src/core/constraints.js';
import { resolveConfig } from '../src/config.js';
import { createPromptEnhancer } from '../src/plugin.js';
import { mountPreviewRoute } from '../src/host/preview-route.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

const regSource = JSON.parse(readFileSync(join(ROOT, 'test', 'stage-a', 'regression-r01-r08.json'), 'utf8')) as {
  items: Array<{ id: string; input: { raw: string } }>;
};
const matrix = JSON.parse(readFileSync(join(ROOT, 'test', 'stage-b', 'position-matrix.json'), 'utf8')) as {
  inputs: Array<{ id: string; classId: string; position: string; text: string }>;
  classes: Array<{
    id: string;
    required: Array<{ id: string; pattern: string }>;
    ordered: Array<{ id: string; pattern: string }>;
    forbidden: Array<{ id: string; pattern: string }>;
  }>;
};

function rawOfRegression(id: string): string {
  const hit = regSource.items.find((item) => item.id === id);
  assert.ok(hit, `缺少回归输入 ${id}`);
  return hit.input.raw;
}

function matrixInput(id: string): string {
  const hit = matrix.inputs.find((item) => item.id === id);
  assert.ok(hit, `缺少矩阵输入 ${id}`);
  return hit.text;
}

function makeWebServer() {
  const routes = new Map<string, (req: any, res: any) => unknown>();
  return {
    routes,
    register(route: { path: string; handler: (req: any, res: any) => unknown }) {
      routes.set(route.path, route.handler);
      return () => routes.delete(route.path);
    },
  };
}

function makeRes() {
  const emitter = new EventEmitter();
  const out = { status: 0, body: '' };
  return {
    out,
    writableEnded: false,
    writeHead(status: number) {
      out.status = status;
    },
    end(body: string) {
      out.body = body;
      this.writableEnded = true;
      emitter.emit('done');
    },
    on(event: string, listener: (...args: any[]) => void) {
      emitter.on(event, listener);
    },
    off(event: string, listener: (...args: any[]) => void) {
      emitter.off(event, listener);
    },
    wait() {
      if (this.writableEnded) return Promise.resolve();
      return new Promise<void>((resolveWait) => emitter.once('done', resolveWait));
    },
  };
}

async function post(routes: Map<string, (req: any, res: any) => unknown>, path: string, payload: unknown): Promise<any> {
  const handler = routes.get(path);
  assert.ok(handler, `真实路由未注册：${path}`);
  const req: any = Readable.from([Buffer.from(JSON.stringify(payload), 'utf8')]);
  req.method = 'POST';
  req.url = path;
  req.headers = { 'content-type': 'application/json' };
  const res = makeRes();
  await handler!(req, res);
  await res.wait();
  assert.ok(res.out.status < 400, `${path} 返回 ${res.out.status}: ${res.out.body}`);
  return JSON.parse(res.out.body);
}

let workCounter = 0;

interface ChannelOutputs {
  K: string;
  P: string;
  L: string;
  p: any;
  l: any;
  routes: Map<string, (req: any, res: any) => unknown>;
  dispose: () => void;
}

async function openChannels(root: string, label: string, text: string): Promise<ChannelOutputs> {
  const config = resolveConfig({});
  const work = join(root, `w${++workCounter}-${label}`);
  for (const dir of ['state-k', 'home-k', 'cwd', 'state-pl']) {
    mkdirSync(join(work, dir), { recursive: true });
  }
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = join(work, 'state-k');
  const runtime = (createPromptEnhancer as any)({
    ctx: { get: () => undefined },
    stateDir: join(work, 'state-k'),
    homeDir: join(work, 'home-k'),
    cwd: join(work, 'cwd'),
    layers: { profile: {}, project: {} },
  });
  let k: any;
  try {
    k = await runtime.handleSlash(`/enhance ${text}`);
  } finally {
    runtime.dispose?.();
  }
  assert.ok(k?.handled && typeof k.output === 'string', `${label} K 通道应返回提案`);

  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = join(work, 'state-pl');
  const server = makeWebServer();
  const report = (mountPreviewRoute as any)({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config,
    snapshot: () => ({
      steps: 0,
      injected: 0,
      skipped: 0,
      repeats: 0,
      injectSkips: {},
      lastReason: '',
      updatedAt: '',
    }),
  });
  assert.equal(report.mounted, true);
  const routes = server.routes;
  return {
    K: k.output,
    P: '',
    L: '',
    p: null,
    l: null,
    routes,
    dispose: () => report.dispose?.(),
  };
}

async function channelsFor(root: string, label: string, text: string): Promise<ChannelOutputs> {
  const opened = await openChannels(root, label, text);
  try {
    const p = await post(opened.routes, '/prompt-enhancer/constraints', { text });
    assert.equal(p.ok, true, `${label} P 通道应 ok`);
    const l = await post(opened.routes, '/prompt-enhancer/rewrite', {
      text: p.composedText,
      stage: 'expand',
      sourceText: text,
      constraintText: p.constraintText,
      tier: 'deep',
    });
    assert.equal(l.ok, true, `${label} L 通道应 ok`);
    assert.equal(l.provider, 'local-template', `${label} L 应走本地模板（0 模型）`);
    return { ...opened, P: p.composedText, L: l.text, p, l };
  } finally {
    opened.dispose();
  }
}

test('B2/B03 单一 TaskDecision 在追加/扩写/改写/回退间复用且无二次场景匹配', async () => {
  const raw = rawOfRegression('R02');
  const decision = decideTask(raw);
  assert.equal(decision.schemaVersion, 1);
  assert.equal(decision.intent, 'analysis');
  assert.equal(decision.scene, 'analysis');
  assert.equal(decision.deliverable, 'analysis_result');
  assert.equal(decision.operation, 'analyze');
  assert.ok(decision.evidence.some((item) => item.code.startsWith('intent.')));
  assert.ok(decision.evidence.some((item) => item.code === 'scene.analysis.action'));
  assert.equal(decision.sourceText, raw);

  // detectScene 只是委托单一决定，不再维护第二套匹配
  assert.equal(detectScene(raw, 'analysis'), decision.scene);
  assert.equal(detectScene(raw), decision.scene);
  assert.deepEqual(detectScene(raw), decideTask(raw).scene);

  // localRewrite 使用传入的 decision，而不是拿原文重新匹配
  const normalL = localRewrite(raw, 'analysis', 'zh', decision).text;
  assert.equal(/实体与字段|权限模型|RESTful/.test(normalL), false);
  const forcedCrud = localRewrite(raw, 'analysis', 'zh', { ...decision, scene: 'crud', deliverable: 'crud_app' }).text;
  assert.match(forcedCrud, /实体与字段/, '传入 decision=crud 时必须直接用该场景，证明没有二次匹配覆盖');

  // render 使用 task.intent 而不是旧的 input.intent
  const pre = preprocess(raw, 20000);
  const rendered = renderPrompt({
    rawText: pre.text,
    intent: 'writing',
    tier: 'standard',
    language: 'zh',
    longMode: false,
    structured: false,
    style: 'natural',
    task: decision,
    contextApproved: false,
  });
  assert.match(rendered.text, /资深数据工程师/);
  assert.equal(rendered.decision?.scene, 'analysis');

  // questions 使用 decision.known 过滤，不另起一套判断
  const bundle = normalizeRewriteQuestions('【待补充：写给谁看】\n【待补充：时间区间】', 'analysis', {
    decision: decideTask('请给买家分析美国站最近 7 天的广告表现。'),
  });
  assert.equal(bundle.questions.length, 0, '已知收件人与周期不应再被追问');

  const config = resolveConfig({});
  const pack = buildConstraintPack(raw, config);
  assert.ok(pack);
  assert.equal(pack!.decision.scene, 'analysis');
  assert.equal(pack!.scene, 'analysis');
  assert.equal(/实体与字段|权限模型/.test(pack!.composedText), false);

  const root = mkdtempSync(join(tmpdir(), 'dsh-pe-b2-b03-'));
  const previousStateDir = process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
  try {
    // 改写（raw）与扩写（expand）以及追加要求（refine）共用同一原文决定
    const opened = await openChannels(root, 'R02', raw);
    let p: any;
    let l: any;
    let rawRewrite: any;
    let refine: any;
    try {
      rawRewrite = await post(opened.routes, '/prompt-enhancer/rewrite', {
        text: raw,
        sourceText: raw,
        tier: 'deep',
      });
      p = await post(opened.routes, '/prompt-enhancer/constraints', { text: raw });
      l = await post(opened.routes, '/prompt-enhancer/rewrite', {
        text: p.composedText,
        stage: 'expand',
        sourceText: raw,
        constraintText: p.constraintText,
        tier: 'deep',
      });
      refine = await post(opened.routes, '/prompt-enhancer/rewrite', {
        text: '补充要求：请优先列出花费最高的 3 个活动。',
        stage: 'refine',
        sourceText: raw,
        constraintText: p.constraintText,
        tier: 'deep',
      });
    } finally {
      opened.dispose();
    }
    assert.equal(rawRewrite.ok, true);
    assert.equal(rawRewrite.provider, 'local-template');
    assert.equal(rawRewrite.intent, 'analysis');
    assert.equal(rawRewrite.scene, 'analysis');
    assert.equal(l.intent, 'analysis');
    assert.equal(l.scene, 'analysis');
    assert.equal(refine.ok, true);
    assert.equal(refine.provider, 'local-template');
    assert.equal(refine.intent, 'analysis', 'refine 追加要求沿用原文任务决定');
    assert.equal(refine.scene, 'analysis', 'refine 追加要求沿用原场景');
    assert.equal(typeof refine.text, 'string');
    assert.ok(refine.text.length > 0);
  } finally {
    if (previousStateDir === undefined) delete process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
    else process.env.DSH_PROMPT_ENHANCER_STATE_DIR = previousStateDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test('B2/B04 分析后台与开发后台分离：开发动作 + 软件交付物同时出现才进 crud 模板', () => {
  const dev = decideTask('请开发一个订单管理后台，支持新增、编辑、删除订单，并按状态筛选。');
  assert.equal(dev.intent, 'code_change');
  assert.equal(dev.scene, 'crud');
  assert.equal(dev.deliverable, 'crud_app');
  const devTemplate = localRewrite('请开发一个订单管理后台，支持新增、编辑、删除订单，并按状态筛选。', dev.intent, 'zh', dev).text;
  assert.match(devTemplate, /实体与字段/);
  assert.match(devTemplate, /权限模型/);

  const crud = decideTask('做一个客户台账的增删改查系统，带管理后台。');
  assert.equal(crud.scene, 'crud');
  assert.match(localRewrite('做一个客户台账的增删改查系统，带管理后台。', crud.intent, 'zh', crud).text, /实体与字段/);

  const analyzeBackend = decideTask('请分析美国站广告后台的数据，按花费从高到低排序，列出高花费活动并给出优化建议。只做分析，不改价，也不要开发后台或设计数据库。');
  assert.equal(analyzeBackend.intent, 'analysis');
  assert.equal(analyzeBackend.scene, 'analysis');
  assert.equal(analyzeBackend.deliverable, 'analysis_result');
  const analyzeTemplate = localRewrite(analyzeBackend.sourceText, analyzeBackend.intent, 'zh', analyzeBackend).text;
  assert.equal(/实体与字段|权限模型|列表查询|新增与编辑|删除需二次确认|提供种子数据|数据库表结构|RESTful|API 路由|ORM/.test(analyzeTemplate), false);
  assert.equal(/技术栈|编写代码|实现.*后台/.test(analyzeTemplate), false);

  const analyzeOrders = decideTask('帮我分析订单后台的数据，按客户汇总销售额，找出下降原因。');
  assert.equal(analyzeOrders.intent, 'analysis');
  assert.equal(analyzeOrders.scene, 'analysis');
  assert.equal(/实体与字段/.test(localRewrite(analyzeOrders.sourceText, analyzeOrders.intent, 'zh', analyzeOrders).text), false);

  const contextOnly = decideTask('后台 管理后台 订单 数据 报表');
  assert.notEqual(contextOnly.scene, 'crud', '只有语境线索、没有开发动作不得进开发模板');
  assert.equal(/实体与字段/.test(localRewrite(contextOnly.sourceText, contextOnly.intent, 'zh', contextOnly).text), false);

  const reportTrouble = decideTask('订单后台的报表乱了，帮我分析为什么转化下降，只做分析不要改代码。');
  assert.equal(reportTrouble.intent, 'analysis');
  assert.equal(reportTrouble.scene, 'analysis');
});

test('B2/B05 翻译与写作分开：翻译只忠实传达，写作才组织语气与结构', () => {
  const r03 = rawOfRegression('R03');
  const tr = decideTask(r03);
  assert.equal(tr.intent, 'translation');
  assert.equal(tr.scene, 'translation');
  assert.equal(tr.deliverable, 'translation');
  assert.equal(tr.operation, 'translate');
  assert.ok(tr.translation);
  assert.equal(tr.translation!.operation, 'translate');
  assert.equal(tr.translation!.sourceMaterial, '很抱歉，您的订单会延迟两天送达。');
  assert.equal(tr.translation!.targetLanguage, 'en');
  assert.equal(tr.translation!.targetLabel, '英文');
  assert.equal(tr.translation!.outputLanguage, '英文');
  assert.equal(tr.translation!.hasSource, true);
  assert.equal(tr.known.language, '英文');

  const trText = localRewrite(r03, tr.intent, 'zh', tr).text;
  assert.match(trText, /翻译任务/);
  assert.match(trText, /很抱歉，您的订单会延迟两天送达。/);
  assert.match(trText, /英文/);
  assert.equal(/语气|结构|主题|售后|预计到货日|退款|补发/.test(trText), false, '翻译模板不得加语气/结构/售后/到货承诺');

  const m05Variants = ['M05-H', 'M05-M', 'M05-T'];
  for (const id of m05Variants) {
    const raw = matrixInput(id);
    const decision = decideTask(raw);
    assert.equal(decision.intent, 'translation', `${id} 应为翻译`);
    assert.equal(decision.scene, 'translation', `${id} 应为翻译场景`);
    assert.equal(decision.translation?.sourceMaterial, 'Orders will ship within two days.', `${id} 应抽出干净原文材料`);
    assert.equal(decision.translation?.targetLanguage, 'zh', `${id} 目标语言应为中文`);
    assert.equal(decision.translation?.targetLabel, '中文');
    const l = localRewrite(raw, decision.intent, 'zh', decision).text;
    assert.match(l, /翻译任务/);
    assert.match(l, /Orders will ship within two days\./);
    assert.match(l, /目标语言\n- 中文/);
    assert.equal(/语气|结构|主题|售后|预计到货日|退款|补发/.test(l), false, `${id} 翻译模板不得出现写作/售后/到货承诺要求`);
    assert.equal(/预计到货日(?:为|是|[：:])|预计到货日期/.test(l), false, `${id} 不得新增预计到货日`);
  }

  // 写作正例：允许组织语气与结构，仍保留原文
  const r04 = rawOfRegression('R04');
  const wr = decideTask(r04);
  assert.equal(wr.intent, 'writing');
  assert.equal(wr.scene, 'writing');
  assert.equal(wr.deliverable, 'writing_document');
  const wrText = localRewrite(r04, wr.intent, 'zh', wr).text;
  assert.match(wrText, /结构/);
  assert.match(wrText, /语气/);
  assert.equal(/翻译任务/.test(wrText), false);
  assert.match(wrText, /收件人：买家/);

  // 写作 K 通道仍可组织语气/结构；翻译 K/P 通道保持只忠实传达
  const config = resolveConfig({});
  const trPre = preprocess(r03, 20000);
  const trClass = selectTier({
    text: trPre.text,
    requestedTier: 'deep',
    defaultTier: 'deep',
    alreadyStructured: false,
    longMode: false,
    deepAvailable: true,
  });
  const trK = renderPrompt({
    rawText: trPre.text,
    intent: trClass.intent,
    tier: trClass.tier,
    language: trClass.language,
    longMode: false,
    structured: false,
    style: 'natural',
    task: trClass.decision,
    contextApproved: false,
  });
  assert.equal(/语气|结构|主题|售后|退款|补发/.test(trK.text), false);
  const pack = buildConstraintPack(r03, config);
  assert.ok(pack);
  assert.equal(pack!.intent, 'translation');
  assert.equal(pack!.scene, 'translation');
  assert.equal(/语气|结构|主题|售后|退款|补发/.test(pack!.constraintText), false);
});

test('B2/B08 只追问真正缺失信息：已知字段抽取、语义合并与默认最多 2 问', async () => {
  assert.deepEqual(
    { recipient: extractKnownFields(rawOfRegression('R04')).recipient, language: extractKnownFields(rawOfRegression('R04')).language },
    { recipient: '买家', language: '英文' },
  );
  const r05Known = extractKnownFields(rawOfRegression('R05'));
  assert.equal(r05Known.site, '美国站');
  assert.equal(r05Known.period, '最近 7 天');
  assert.equal(r05Known.groupBy, '活动');
  assert.equal(extractKnownFields(rawOfRegression('R07')).stack, 'Python');
  assert.equal(extractKnownFields(rawOfRegression('R03')).language, '英文');
  assert.equal(extractKnownFields(matrixInput('M05-H')).language, '中文');
  assert.equal(extractKnownFields(matrixInput('M05-M')).language, '中文');
  assert.equal(extractKnownFields(matrixInput('M05-T')).language, '中文');
  assert.equal(extractKnownFields('请用 Python 读取 CSV 并保留表头，按最近 30 天的数据汇总。').stack, 'Python');
  assert.equal(extractKnownFields('请用 Python 读取 CSV 并保留表头，按最近 30 天的数据汇总。').period, '最近 30 天');

  // 语义重复的问题合并为同一主题
  const merged = normalizeRewriteQuestions(
    '【待补充：写给谁看】\n【待补充：目标读者】\n【待补充：时间区间】\n【待补充：周期】\n【待补充：按什么拆】\n【待补充：分析维度】',
  );
  const keys = merged.questions.map((q) => q.label);
  assert.equal(merged.questions.length, 3, `重复主题应合并，实际 ${keys.join('|')}`);
  assert.equal(merged.questions.filter((q) => /写给谁|读者|收件人/.test(q.label)).length, 1);
  assert.equal(merged.questions.filter((q) => /时间|周期/.test(q.label)).length, 1);
  assert.equal(merged.questions.filter((q) => /按什么拆|维度/.test(q.label)).length, 1);

  // 已知字段对应的问题被过滤
  const knownBundle = normalizeRewriteQuestions(
    '【待补充：写给谁看】\n【待补充：时间区间】\n【待补充：技术栈】\n【待补充：站点】\n【待补充：目标语言】\n【待补充：核心要求】',
    'writing',
    { known: { recipient: '买家', period: '最近 7 天', stack: 'Python', site: '美国站', language: '英文' } },
  );
  assert.deepEqual(knownBundle.questions.map((q) => q.label), ['核心要求']);

  // 默认最多先问 2 项，阻塞优先；显式 limit 仍兼容
  const many = normalizeRewriteQuestions(
    '【待补充：必须包含什么】\n【待补充：核心要求】\n【待补充：交付形式】\n【待补充：验收标准】\n【待补充：边界与异常】',
  );
  assert.ok(many.questions.length >= 4);
  assert.equal(primaryQuestions(many.questions).length, 2);
  assert.equal(primaryQuestions(many.questions, 5).length, Math.min(5, many.questions.length));
  const mixed = [
    ...many.questions.map((q) => ({ ...q, priority: 'defaultable' as const })),
  ];
  assert.equal(primaryQuestions(mixed).length, 2);

  const root = mkdtempSync(join(tmpdir(), 'dsh-pe-b2-b08-'));
  const previousStateDir = process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
  try {
    const targets: Array<{ id: string; text: string; knownLabel: RegExp; forbiddenText: RegExp; expected: RegExp }> = [
      {
        id: 'R04',
        text: rawOfRegression('R04'),
        knownLabel: /写给谁|收件人|读者/,
        forbiddenText: /待补充[^】]*(写给谁|收件人|读者)|目标读者：\s*【待补充/,
        expected: /收件人：买家/,
      },
      {
        id: 'R05',
        text: rawOfRegression('R05'),
        knownLabel: /时间区间|时间范围|周期|拆分维度|分析维度|站点|分组/,
        forbiddenText: /待补充[^】]*(时间区间|周期|拆分维度|站点|分组)|【待补充：[^】]*(时间区间|拆分维度)/,
        expected: /站点：美国站[\s\S]*时间范围：最近 7 天[\s\S]*按活动分组/,
      },
      {
        id: 'R07',
        text: rawOfRegression('R07'),
        knownLabel: /技术栈|编程语言|实现方式/,
        forbiddenText: /技术栈|编程语言/,
        expected: /实现方式：Python/,
      },
    ];
    for (const target of targets) {
      const ch = await channelsFor(root, target.id, target.text);
      for (const [name, text] of [['P', ch.P], ['L', ch.L]] as const) {
        assert.equal(target.forbiddenText.test(text), false, `${target.id}-${name} 不得重复追问已知字段`);
      }
      assert.match(ch.L, target.expected, `${target.id}-L 应直接展示已给字段`);
      assert.ok(Array.isArray(ch.l.questions) && ch.l.questions.length <= 2, `${target.id}-L 最多先问 2 项`);
      assert.equal(
        ch.l.questions.some((q: any) => target.knownLabel.test(String(q.label ?? q.raw ?? ''))),
        false,
        `${target.id}-L 的问题不得再问已知字段：${JSON.stringify(ch.l.questions)}`,
      );
      assert.equal(
        ch.p.scene,
        target.id === 'R07' ? 'generic' : target.id === 'R04' ? 'writing' : 'analysis',
        `${target.id}-P 场景`,
      );
    }

    // R06 与 R07 同源：不刻意保留技术栈追问，若自然修复则如实断言
    const r06 = await channelsFor(root, 'R06', rawOfRegression('R06'));
    assert.equal(/技术栈|编程语言|Python|pandas|数据库/.test(r06.L), false);
    assert.ok(Array.isArray(r06.l.questions) && r06.l.questions.length <= 2);
  } finally {
    if (previousStateDir === undefined) delete process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
    else process.env.DSH_PROMPT_ENHANCER_STATE_DIR = previousStateDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test('B2 直接断言：R02/R04/R05/R07 无违规模板/重复追问，R03/M05 翻译保持', async () => {
  const crudTemplate = /实体与字段|权限模型|列表查询|新增与编辑|删除需二次确认|提供种子数据|数据库表结构|RESTful|API 路由|ORM/;
  const reaskRecipient = /待补充[^】]*(写给谁|收件人|读者)|目标读者：\s*【待补充/;
  const reaskKnown = /待补充[^】]*(时间区间|周期|拆分维度|站点|分组)|【待补充：[^】]*(时间区间|拆分维度)/;
  const stackRequirement = /技术栈|编程语言/;
  const refundOrReship = /退款|补发/;
  const writingOnly = /语气|结构|主题|售后/;
  const newEta = /预计到货日(?:为|是|[：:])|预计到货日期|解释段|补充解释段/;

  const root = mkdtempSync(join(tmpdir(), 'dsh-pe-b2-direct-'));
  const previousStateDir = process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
  try {
    const cases: Array<{ id: string; text: string }> = [
      { id: 'R02', text: rawOfRegression('R02') },
      { id: 'R04', text: rawOfRegression('R04') },
      { id: 'R05', text: rawOfRegression('R05') },
      { id: 'R07', text: rawOfRegression('R07') },
      { id: 'R03', text: rawOfRegression('R03') },
      { id: 'M05-H', text: matrixInput('M05-H') },
      { id: 'M05-M', text: matrixInput('M05-M') },
      { id: 'M05-T', text: matrixInput('M05-T') },
    ];
    for (const item of cases) {
      const ch = await channelsFor(root, item.id, item.text);
      const outputs: Array<['K' | 'P' | 'L', string]> = [
        ['K', ch.K],
        ['P', ch.P],
        ['L', ch.L],
      ];
      const isTranslation = item.id === 'R03' || item.id.startsWith('M05-');
      const translationMaterial = item.id === 'R03' ? '很抱歉，您的订单会延迟两天送达。' : 'Orders will ship within two days.';
      for (const [channel, text] of outputs) {
        if (isTranslation) {
          // L 模板只交付译文材料；K/P 仍保留完整原任务
          assert.ok(text.includes(translationMaterial), `${item.id}-${channel} 应保留原始材料`);
          if (channel !== 'L') assert.ok(text.includes(item.text), `${item.id}-${channel} 应保留完整原文`);
        } else {
          assert.ok(text.includes(item.text), `${item.id}-${channel} 应保留完整原文`);
        }
        if (item.id === 'R02') {
          assert.equal(crudTemplate.test(text), false, `R02-${channel} 不得出现开发模板要求`);
          assert.equal(stackRequirement.test(text), false, `R02-${channel} 不得追问技术栈`);
        }
        if (item.id === 'R04') {
          assert.equal(reaskRecipient.test(text), false, `R04-${channel} 不得再问写给谁/收件人/读者`);
        }
        if (item.id === 'R05') {
          assert.equal(reaskKnown.test(text), false, `R05-${channel} 不得再问已知站点/周期/维度`);
        }
        if (item.id === 'R07') {
          assert.equal(stackRequirement.test(text), false, `R07-${channel} 已给 Python 不得再问技术栈/编程语言`);
          assert.match(text, /Python/);
        }
        if (item.id === 'R03' || item.id.startsWith('M05-')) {
          assert.equal(writingOnly.test(text), false, `${item.id}-${channel} 翻译不得加语气/结构/主题/售后`);
          assert.equal(refundOrReship.test(text), false, `${item.id}-${channel} 翻译不得新增退款/补发要求`);
          assert.equal(newEta.test(text), false, `${item.id}-${channel} 翻译不得新增预计到货日或解释段`);
          assert.match(text, /翻译|译文/, `${item.id}-${channel} 应保留翻译操作`);
        }
      }
      assert.equal(ch.p.intent, item.id === 'R03' || item.id.startsWith('M05-') ? 'translation' : item.id === 'R02' || item.id === 'R05' ? 'analysis' : item.id === 'R04' ? 'writing' : 'general_qa', `${item.id}-P intent`);
      assert.equal(ch.l.intent, ch.p.intent, `${item.id}-L 与 P 共用同一决定`);
      assert.equal(ch.l.scene, ch.p.scene, `${item.id}-L 与 P 共用同一场景`);
      if (item.id === 'R03' || item.id.startsWith('M05-')) {
        assert.equal(ch.l.scene, 'translation');
        assert.equal(writingOnly.test(ch.l), false);
        assert.equal(/退款|补发/.test(ch.l), false);
        assert.equal(/预计到货日|解释段|补充解释段/.test(ch.l), false, `${item.id}-L 翻译模板不得出现到货日/解释段`);
      }
      assert.ok(Array.isArray(ch.l.questions) && ch.l.questions.length <= 2, `${item.id}-L questions 最多 2 项`);
    }
  } finally {
    if (previousStateDir === undefined) delete process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
    else process.env.DSH_PROMPT_ENHANCER_STATE_DIR = previousStateDir;
    rmSync(root, { recursive: true, force: true });
  }
});

interface SummaryCell {
  id: string;
  inputId: string;
  channel: 'K' | 'P' | 'L';
  status: 'pass' | 'fail' | 'blocked';
  checksTotal: number;
  checksPassed: number;
  failures: Array<{ id: string; kind: string; anchor: string; inputIndex: number }>;
  firstLoss: { id: string; kind: string; anchor: string; inputIndex: number } | null;
  classId?: string;
  position?: 'H' | 'M' | 'T';
}

function countCells(cells: SummaryCell[]) {
  return {
    total: cells.length,
    pass: cells.filter((cell) => cell.status === 'pass').length,
    fail: cells.filter((cell) => cell.status === 'fail').length,
    blocked: cells.filter((cell) => cell.status === 'blocked').length,
  };
}

function channelCounts(cells: SummaryCell[]) {
  const out: Record<string, ReturnType<typeof countCells>> = {};
  for (const channel of ['K', 'P', 'L'] as const) {
    out[channel] = countCells(cells.filter((cell) => cell.channel === channel));
  }
  return out;
}

function sha256Lf(text: string): string {
  return createHash('sha256').update(text.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

test('B2 摘要：b2-baseline-summary 顶层汇总与 114 格明细同口径重算（含合计一致性）', () => {
  const summaryPath = join(ROOT, 'test', 'stage-b', 'b2-baseline-summary.json');
  const summaryText = readFileSync(summaryPath, 'utf8');
  const summary = JSON.parse(summaryText);
  const regressionCells = summary.regression.cells as SummaryCell[];
  const matrixCells = summary.positionMatrix.cells as SummaryCell[];
  const allCells = [...regressionCells, ...matrixCells];

  assert.equal(summary.regression.items.length, 8);
  assert.equal(regressionCells.length, 24);
  assert.equal(summary.positionMatrix.inputs.length, 30);
  assert.equal(summary.positionMatrix.classes.length, 10);
  assert.equal(matrixCells.length, 90);
  assert.equal(summary.positionMatrix.status, 'FROZEN');
  assert.equal(allCells.length, 114);
  assert.equal(new Set(allCells.map((cell) => cell.id)).size, 114, '114 格 ID 必须唯一');

  assert.equal(summary.summary.regression.inputCount, 8);
  assert.equal(summary.summary.regression.cellCount, 24);
  assert.equal(summary.summary.positionMatrix.inputCount, 30);
  assert.equal(summary.summary.positionMatrix.cellCount, 90);
  assert.equal(summary.summary.total.inputCount, 38);
  assert.equal(summary.summary.total.cellCount, 114);

  const allCounts = countCells(allCells);
  assert.deepEqual(summary.summary.total.counts, allCounts);
  assert.deepEqual(summary.summary.regression.counts, countCells(regressionCells));
  assert.deepEqual(summary.summary.positionMatrix.counts, countCells(matrixCells));
  assert.deepEqual(summary.summary.regression.byChannel, channelCounts(regressionCells));
  assert.deepEqual(summary.summary.positionMatrix.byChannel, channelCounts(matrixCells));
  assert.equal(allCounts.pass + allCounts.fail + allCounts.blocked, allCounts.total);
  assert.equal(summary.summary.regression.counts.pass + summary.summary.positionMatrix.counts.pass, allCounts.pass);
  assert.equal(summary.summary.regression.counts.fail + summary.summary.positionMatrix.counts.fail, allCounts.fail);
  for (const cell of allCells) {
    assert.equal(cell.checksTotal >= 0, true, `${cell.id} checksTotal 应为非负整数`);
    assert.equal(Number.isInteger(cell.checksPassed), true, `${cell.id} checksPassed 应为整数`);
    assert.equal(cell.failures.length, 0, `${cell.id} 无失败明细`);
    assert.equal(cell.firstLoss, null, `${cell.id} 无首丢位置`);
  }

  const index = JSON.parse(readFileSync(join(ROOT, 'test', 'stage-b', 'regression-r01-r08-index.json'), 'utf8')) as {
    items: Array<{ id: string; inputRawSha256: string; passCriteriaSha256: string }>;
  };
  for (const [inputIndex, meta] of index.items.entries()) {
    const entry = summary.summary.regression.byInput[meta.id];
    assert.ok(entry, `缺少回归汇总 ${meta.id}`);
    const cells = regressionCells.filter((cell) => cell.inputId === meta.id);
    assert.equal(cells.length, 3);
    assert.deepEqual(
      { total: entry.total, pass: entry.pass, fail: entry.fail, blocked: entry.blocked },
      countCells(cells),
    );
    assert.deepEqual(entry.byChannel, channelCounts(cells));
    assert.equal(entry.firstFailChannel, null);
    assert.equal(entry.firstLoss, null);
    assert.equal(entry.sourcePointer, `items[${inputIndex}]`);
    assert.equal(entry.inputRawSha256, meta.inputRawSha256);
    assert.equal(entry.passCriteriaSha256, meta.passCriteriaSha256);
  }

  for (const classEntry of summary.summary.positionMatrix.byClass) {
    const cells = matrixCells.filter((cell) => cell.classId === classEntry.classId);
    assert.equal(cells.length, 9, `${classEntry.classId} 应有 9 格`);
    assert.deepEqual(classEntry.counts, countCells(cells));
    assert.deepEqual(classEntry.byChannel, channelCounts(cells));
    assert.deepEqual(classEntry.firstLossPositionByChannel, { K: null, P: null, L: null });
    assert.equal(classEntry.firstLossPositionAny, null);
    assert.equal(classEntry.firstLossCell, null);
  }

  assert.equal(summary.summary.positionMatrix.firstLossPosition, null);
  assert.deepEqual(allCounts, { total: 114, pass: 114, fail: 0, blocked: 0 });
  assert.deepEqual(summary.summary.regression.counts, { total: 24, pass: 24, fail: 0, blocked: 0 });
  assert.deepEqual(summary.summary.regression.byChannel, {
    K: { total: 8, pass: 8, fail: 0, blocked: 0 },
    P: { total: 8, pass: 8, fail: 0, blocked: 0 },
    L: { total: 8, pass: 8, fail: 0, blocked: 0 },
  });
  assert.deepEqual(summary.summary.positionMatrix.counts, { total: 90, pass: 90, fail: 0, blocked: 0 });
  assert.deepEqual(summary.summary.positionMatrix.byChannel, {
    K: { total: 30, pass: 30, fail: 0, blocked: 0 },
    P: { total: 30, pass: 30, fail: 0, blocked: 0 },
    L: { total: 30, pass: 30, fail: 0, blocked: 0 },
  });

  const b1Targets = ['R01-L', 'R08-K', 'R08-L', 'M01-TL', 'M07-HK', 'M07-HL', 'M07-MK', 'M07-ML', 'M07-TK', 'M07-TL'];
  const b2Targets = ['R02-L', 'R04-L', 'R05-L', 'R07-L'];
  const r06 = allCells.find((cell) => cell.id === 'R06-L');
  assert.ok(r06, '缺少 R06-L');
  assert.equal(r06!.status, 'pass', 'R06-L 由 B03/B08 自然转绿，应如实记录为 pass');
  for (const id of [...b1Targets, ...b2Targets]) {
    const cell = allCells.find((item) => item.id === id);
    assert.ok(cell, `缺少目标格 ${id}`);
    assert.equal(cell!.status, 'pass', `${id} 必须通过`);
  }
  const pCells = allCells.filter((cell) => cell.channel === 'P');
  assert.equal(pCells.length, 38);
  assert.equal(pCells.every((cell) => cell.status === 'pass'), true, 'P 通道 38/38 必须保持');
  assert.deepEqual(allCells.filter((cell) => cell.status !== 'pass').map((cell) => cell.id), []);

  assert.equal(summary.baseline.version, '0.53.38');
  assert.equal(summary.baseline.gitSha, 'f97bba5');
  assert.equal(summary.baseline.dirty, false);
  assert.equal(summary.baseline.buildVersion, '0.53.38+f97bba5');
  assert.deepEqual(summary.counters, {
    modelCalls: 0,
    outboundAttempts: 0,
    stubCalls: 0,
    llmConfigured: false,
    realProfileTouched: false,
  });
  // 冻结采集器的 B0 标签属已知限制；以 baseline.gitSha/buildVersion 与实际证据目录 B2-f97bba5 区分。
  assert.equal(summary.recordId, 'B0-baseline-v2-0.53.38');
  assert.equal(summary.evidenceBundle.id, 'B0-baseline-v2');
  assert.equal(summary.supersedes.recordId, 'B0-baseline-0.53.38');
  assert.equal(summary.sources.auditSha256, '19e9533b981d11c745718b16b1afadf084f5ff41c37ba72fbd5691595fec5e0b');
  assert.equal(summary.sources.regressionIndexSha256, 'dfe27232fcf03d8286b1a97e60ec25f278914337220fdbef2c3d0500c2073290');
  assert.equal(summary.sources.positionMatrixSha256, 'beb748a57a14fac2d9fe83bdd61e3f0871cc3555d0bb0679105fc6e2c879489f');
  assert.equal(summary.sources.positionMatrixMarkdownSha256, '313ec80eb92eeff71776b9baaf865a8555bbba3a1cb7be7a6372c69817055231');
  assert.equal(summary.sources.collectorSha256, '9241b9a62bc870cd7dc5d4a8bb1c46480a078b4cc601a00a397a7847b6749f02');
  assert.equal(summary.sources.stageARegressionSha256, 'd500de190c6d8502171918e820fb1eb4f1cad2d156e0626fc193bdb5275a655c');

  assert.equal(/D:\\Doubao|C:\\Users|AppData|CHINAMI/i.test(summaryText), false, 'B2 摘要不得含本机路径/用户名');
  const b0Text = readFileSync(join(ROOT, 'test', 'stage-b', 'b0-baseline-summary.json'), 'utf8');
  assert.equal(sha256Lf(b0Text), 'ce84f48820286a0de2d438f69bf6e887b9c3a20334f2f4a3cf2eee87f77310ca');
  const b1Text = readFileSync(join(ROOT, 'test', 'stage-b', 'b1-baseline-summary.json'), 'utf8');
  assert.equal(sha256Lf(b1Text), '5a85f18f4c95774054b4697f955b34f90dd1a9bed071c60b113945e46a79d721');
});