import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import vm from 'node:vm';
import { decideTask, extractSpreadsheetInfo } from '../src/core/classify.js';
import { detectExistingStructure } from '../src/core/outline.js';
import { localRewrite } from '../src/core/rewrite.js';
import { checkDeliveryConstraints } from '../src/core/guard.js';
import { hardenExpandOutput } from '../src/host/expand-hardening.js';
import { resolveConfig } from '../src/config.js';
import { mountPreviewRoute } from '../src/host/preview-route.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLIENT_PATH = join(ROOT, 'client', 'index.js');

const regSource = JSON.parse(readFileSync(join(ROOT, 'test', 'stage-a', 'regression-r01-r08.json'), 'utf8')) as {
  items: Array<{ id: string; input: { raw: string } }>;
};
const matrix = JSON.parse(readFileSync(join(ROOT, 'test', 'stage-b', 'position-matrix.json'), 'utf8')) as {
  inputs: Array<{ id: string; text: string }>;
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
    flushHeaders() {},
    write(chunk: unknown) {
      out.body += String(chunk);
      return true;
    },
    end(body?: unknown) {
      if (body !== undefined) out.body += String(body);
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
  const handler = routes.get(path) as any;
  assert.ok(handler, `真实路由未注册：${path}`);
  const req: any = Readable.from([Buffer.from(JSON.stringify(payload), 'utf8')]);
  req.method = 'POST';
  req.url = path;
  req.headers = { 'content-type': 'application/json' };
  const res = makeRes();
  await handler(req, res);
  await res.wait();
  assert.ok(res.out.status < 400, `${path} 返回 ${res.out.status}: ${res.out.body}`);
  return JSON.parse(res.out.body);
}

async function postStream(
  routes: Map<string, (req: any, res: any) => unknown>,
  path: string,
  payload: unknown,
): Promise<{ events: any[]; done: any }> {
  const handler = routes.get(path) as any;
  assert.ok(handler, `真实路由未注册：${path}`);
  const req: any = Readable.from([Buffer.from(JSON.stringify(payload), 'utf8')]);
  req.method = 'POST';
  req.url = path;
  req.headers = { 'content-type': 'application/json' };
  const res = makeRes();
  await handler(req, res);
  await res.wait();
  assert.ok(res.out.status < 400, `${path} 返回 ${res.out.status}: ${res.out.body}`);
  const events = res.out.body
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const done = events.find((event) => event.type === 'done');
  assert.ok(done, `${path} 应输出 done 事件`);
  return { events, done: done.payload };
}

let workCounter = 0;

function openRoutes(root: string, label: string) {
  const config = resolveConfig({});
  const work = join(root, `w${++workCounter}-${label}`);
  mkdirSync(join(work, 'state-pl'), { recursive: true });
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
  return { routes: server.routes, dispose: () => report.dispose?.() };
}

function loadClient(): {
  source: string;
  languages: Map<string, Record<string, string>>;
  client: { apply(ctx: unknown): void; __test?: Record<string, (...args: any[]) => any> };
} {
  const source = readFileSync(CLIENT_PATH, 'utf8');
  let captured: any;
  const context = vm.createContext({
    window: {
      __ModuleLoader__: {
        load(definition: unknown) {
          captured = definition;
        },
      },
    },
    console,
    setTimeout,
    clearTimeout,
    TextDecoder,
    URL,
    URLSearchParams,
  });
  vm.runInContext(source, context, { filename: CLIENT_PATH });
  assert.ok(captured, 'client bundle 应通过 __ModuleLoader__.load 注册');
  const react = { createElement: (...args: unknown[]) => args };
  const client = captured.factory((name: string) => {
    if (name === 'react') return react;
    if (name === 'react-dom') return {};
    throw new Error(`unexpected client require: ${name}`);
  });
  const languages = new Map<string, Record<string, string>>();
  const ctx = {
    effect(fn: () => unknown) {
      fn();
    },
    locale: {
      register(_ns: string, lang: string, dict: Record<string, string>) {
        languages.set(lang, dict);
        return () => {};
      },
      bind() {
        return (key: string) => key;
      },
    },
    slots: {
      inject(_name: string, fn: () => unknown) {
        return fn();
      },
      register() {
        return () => {};
      },
    },
  };
  client.apply(ctx);
  return { source, languages, client };
}

test('B3/B09 表格场景：R06/M09 真实 L 输出保留五列/三列原序且无 analysis 框架，M10 结构化要求与边界', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-pe-b3-b09-'));
  const previousStateDir = process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
  const opened = openRoutes(root, 'b09');
  try {
    const r06 = rawOfRegression('R06');
    const r06Decision = decideTask(r06);
    assert.equal(r06Decision.scene, 'spreadsheet');
    assert.equal(r06Decision.deliverable, 'spreadsheet');
    assert.deepEqual(r06Decision.spreadsheet?.columns, ['日期', 'SKU', '销售额', '订单量', '利润']);
    assert.deepEqual(r06Decision.spreadsheet?.pendingColumns?.map((item) => item.column), ['利润']);

    const r06p = await post(opened.routes, '/prompt-enhancer/constraints', { text: r06 });
    const r06l = await post(opened.routes, '/prompt-enhancer/rewrite', {
      text: r06p.composedText,
      stage: 'expand',
      sourceText: r06,
      constraintText: r06p.constraintText,
      tier: 'deep',
    });
    assert.equal(r06l.ok, true);
    assert.equal(r06l.scene, 'spreadsheet');
    assert.equal(r06l.intent, r06Decision.intent);
    assert.equal(/的分析|分析维度|结论先行|技术栈|编程语言|Python|pandas|数据库/.test(r06l.text), false, 'R06 L 不得出现分析框架或技术栈追问');
    assert.equal(/编号列|序号列|新增编号|添加编号|增加编号/.test(r06l.text), false, 'R06 L 不得新增编号列');
    assert.match(r06l.text, /五列|5列/);
    assert.match(r06l.text, /顺序不变|原顺序|按顺序/);
    const r06Cols = ['日期', 'SKU', '销售额', '订单量', '利润'].map((col) => r06l.text.indexOf(col));
    assert.equal(r06Cols.every((index) => index >= 0), true);
    assert.deepEqual([...r06Cols].sort((a, b) => a - b), r06Cols, 'R06 五列必须保持原序');
    assert.match(r06l.text, /利润[^。\n]{0,16}(待定|待补充|口径)/, 'R06 利润应标待定');
    assert.equal(/【待补充：/.test(r06l.text), false);
    assert.equal(/实体与字段|权限模型|RESTful/.test(r06l.text), false);

    const m09 = matrixInput('M09-H');
    const m09Decision = decideTask(m09);
    assert.equal(m09Decision.scene, 'spreadsheet');
    assert.deepEqual(m09Decision.spreadsheet?.columns, ['日期', '采购价', '利润率']);
    const m09p = await post(opened.routes, '/prompt-enhancer/constraints', { text: m09 });
    const m09l = await post(opened.routes, '/prompt-enhancer/rewrite', {
      text: m09p.composedText,
      stage: 'expand',
      sourceText: m09,
      constraintText: m09p.constraintText,
      tier: 'deep',
    });
    assert.equal(m09l.scene, 'spreadsheet');
    assert.equal(/的分析|分析维度|结论先行|技术栈|编程语言|Python|pandas|数据库/.test(m09l.text), false, 'M09 L 不得出现分析框架或技术栈追问');
    assert.equal(/编号列|序号列|新增编号|添加编号|增加编号/.test(m09l.text), false, 'M09 L 不得新增编号列');
    const m09Cols = ['日期', '采购价', '利润率'].map((col) => m09l.text.indexOf(col));
    assert.equal(m09Cols.every((index) => index >= 0), true);
    assert.deepEqual([...m09Cols].sort((a, b) => a - b), m09Cols, 'M09 三列必须保持原序');
    assert.match(m09l.text, /三列|3列/);
    assert.match(m09l.text, /顺序不变|原顺序/);
    assert.match(m09l.text, /简要说明/);

    const m10 = matrixInput('M10-H');
    const m10Decision = decideTask(m10);
    assert.equal(m10Decision.scene, 'spreadsheet');
    assert.equal(m10Decision.deliverable, 'spreadsheet');
    assert.equal(m10Decision.spreadsheet?.format, 'csv');
    assert.equal(m10Decision.spreadsheet?.stack, 'Python');
    const ids = (m10Decision.spreadsheet?.constraints ?? []).map((constraint) => constraint.id);
    assert.deepEqual(ids.slice(0, 4), ['keep-header', 'protect-original', 'leading-zero', 'new-file']);
    assert.equal(ids.includes('stack'), true);
    const m10p = await post(opened.routes, '/prompt-enhancer/constraints', { text: m10 });
    const m10l = await post(opened.routes, '/prompt-enhancer/rewrite', {
      text: m10p.composedText,
      stage: 'expand',
      sourceText: m10,
      constraintText: m10p.constraintText,
      tier: 'deep',
    });
    assert.equal(m10l.scene, 'spreadsheet');
    assert.equal(/【待补充：核心要求，逐条列出】|【待补充：边界与异常】/.test(m10l.text), false, 'M10 不应再落占位模板');
    assert.match(m10l.text, /保留表头/);
    assert.match(m10l.text, /禁止覆盖原文件|不得改写原文件|原文件保持原样/);
    assert.match(m10l.text, /保留前导零/);
    assert.match(m10l.text, /生成新文件|新文件/);
    assert.match(m10l.text, /Python/);
    assert.match(m10l.text, /CSV/);
    assert.equal(checkDeliveryConstraints(m10, m10l.text).status, 'pass');
  } finally {
    opened.dispose();
    if (previousStateDir === undefined) delete process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
    else process.env.DSH_PROMPT_ENHANCER_STATE_DIR = previousStateDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test('B3/B09 已有 Markdown 表格/CSV/提纲按“只补缺漏”处理，不叠加通用章节或软件工程方案', () => {
  const markdown = '请整理下面的表格，只保留日期、销售额两列，顺序不变：\n| 日期 | 销售额 | 成本 |\n| --- | --- | --- |\n| 2026-01-01 | 100 | 50 |';
  const mdStructure = detectExistingStructure(markdown);
  assert.equal(mdStructure.kind, 'markdown_table');
  assert.deepEqual(mdStructure.columns, ['日期', '销售额', '成本']);
  const mdDecision = decideTask(markdown);
  assert.equal(mdDecision.scene, 'spreadsheet');
  assert.equal(mdDecision.spreadsheet?.existingStructure, 'markdown_table');
  assert.equal(mdDecision.spreadsheet?.fillOnlyMissing, true);
  const mdL = localRewrite(markdown, mdDecision.intent, 'zh', mdDecision).text;
  assert.match(mdL, /只补(充)?缺漏|只补缺漏/);
  assert.match(mdL, /不叠加通用章节|不机械叠加通用章节/);
  assert.match(mdL, /软件工程方案/);
  assert.match(mdL, /日期/);
  assert.match(mdL, /销售额/);
  assert.equal(/分析维度|结论先行/.test(mdL), false);
  assert.equal(/【待补充：/.test(mdL), false);

  const csv = '请清洗这份 CSV 数据，保留表头、保留前导零并生成新文件：\n订单号,金额\n001,12.50\n002,8.00';
  const csvStructure = detectExistingStructure(csv);
  assert.equal(csvStructure.kind, 'csv');
  assert.deepEqual(csvStructure.columns, ['订单号', '金额']);
  const csvDecision = decideTask(csv);
  assert.equal(csvDecision.scene, 'spreadsheet');
  assert.equal(csvDecision.spreadsheet?.existingStructure, 'csv');
  const csvL = localRewrite(csv, csvDecision.intent, 'zh', csvDecision).text;
  assert.match(csvL, /只补(充)?缺漏|只补缺漏/);
  assert.match(csvL, /不叠加通用章节|不机械叠加通用章节/);
  assert.match(csvL, /保留表头/);
  assert.match(csvL, /前导零/);

  const outline = '请整理以下提纲为表格，只补缺漏，不要增加新章节：\n1. 背景\n2. 问题\n3. 方案';
  const outlineStructure = detectExistingStructure(outline);
  assert.equal(outlineStructure.kind, 'outline');
  assert.equal(outlineStructure.lineCount, 3);
  const outlineInfo = extractSpreadsheetInfo(outline);
  assert.ok(outlineInfo);
  assert.equal(outlineInfo.existingStructure, 'outline');
  assert.equal(outlineInfo.fillOnlyMissing, true);
  const outlineDecision = decideTask(outline);
  assert.equal(outlineDecision.scene, 'spreadsheet');
  const outlineL = localRewrite(outline, outlineDecision.intent, 'zh', outlineDecision).text;
  assert.match(outlineL, /只补充缺漏|只补缺漏/);
  assert.match(outlineL, /不叠加通用章节|不机械叠加通用章节/);
  assert.match(outlineL, /显式提纲/);
  assert.equal(/分析维度|结论先行/.test(outlineL), false);
  assert.equal(/编号列|序号列|新增编号|添加编号|增加编号/.test(outlineL), false);
});

test('B3/B10 逐条交付核对：正例 pass，删约束/改数值/反转否定/丢例外 blocked，歧义 manual', () => {
  const source = '写一封英文邮件给买家，正文不超过80个英文单词，不得承诺退款。';
  const pass = checkDeliveryConstraints({
    sourceText: source,
    finalText: '写一封英文邮件给买家，正文不超过80个英文单词，不得承诺退款。',
  });
  assert.equal(pass.status, 'pass');
  assert.equal(pass.blocked, false);
  assert.equal(pass.manualReview, false);
  assert.ok(pass.items.length > 0);
  for (const item of pass.items) {
    assert.equal(typeof item.id, 'string');
    assert.equal(typeof item.requirementId, 'string');
    assert.equal(typeof item.object, 'string');
    assert.equal(typeof item.expected, 'string');
    assert.equal(typeof item.actual, 'string');
    assert.equal(typeof item.evidence, 'string');
    assert.ok(item.verdict === 'satisfied' || item.verdict === 'missing' || item.verdict === 'conflict' || item.verdict === 'ambiguous');
  }

  const deleted = checkDeliveryConstraints({ sourceText: source, finalText: '写一封英文邮件给买家。' });
  assert.equal(deleted.status, 'blocked');
  assert.equal(deleted.blocked, true);
  assert.equal(deleted.manualReview, false);
  assert.ok(deleted.items.some((item) => item.verdict === 'missing'), '删除约束应产生 missing');
  assert.ok(deleted.items.some((item) => item.object === '正文' || item.requirementId === 'length.deliverable'));

  const changed = checkDeliveryConstraints({
    sourceText: '每活动日预算不超过5美元，不得暂停清仓款。',
    finalText: '每活动日预算不超过10美元，不得暂停清仓款。',
  });
  assert.equal(changed.status, 'blocked');
  const changedItem = changed.items.find((item) => item.verdict === 'conflict');
  assert.ok(changedItem, '改数值应产生 conflict');
  assert.match(changedItem!.expected, /5\s*美元/);
  assert.match(changedItem!.actual, /10\s*美元/);

  const reversed = checkDeliveryConstraints({
    sourceText: '每活动日预算不超过5美元，不得暂停清仓款。',
    finalText: '每活动日预算不超过5美元，可以暂停清仓款。',
  });
  assert.equal(reversed.status, 'blocked');
  const reversedItem = reversed.items.find((item) => item.verdict === 'conflict' && /清仓款|暂停/.test(item.object + item.expected));
  assert.ok(reversedItem, '反转否定方向应产生 conflict');
  assert.match(reversedItem!.evidence, /否定|方向|未被否定/);

  const lostException = checkDeliveryConstraints({
    sourceText: '所有订单都包邮，除了大件商品。',
    finalText: '所有订单都包邮。',
  });
  assert.equal(lostException.status, 'blocked');
  const exceptionItem = lostException.items.find((item) => /例外/.test(item.object));
  assert.ok(exceptionItem, '丢例外应被单独检出');
  assert.equal(exceptionItem!.verdict === 'missing' || exceptionItem!.verdict === 'conflict', true);
  assert.match(exceptionItem!.expected + exceptionItem!.object, /大件商品/);

  const keptException = checkDeliveryConstraints({
    sourceText: '所有订单都包邮，除了大件商品。',
    finalText: '所有订单都包邮，除了大件商品。',
  });
  assert.equal(keptException.status, 'pass');

  const ambiguous = checkDeliveryConstraints({
    sourceText: '每活动日预算不超过5美元。',
    finalText: '每活动日预算大约5美元。',
  });
  assert.equal(ambiguous.status, 'manual');
  assert.equal(ambiguous.blocked, false);
  assert.equal(ambiguous.manualReview, true);
  assert.ok(ambiguous.items.some((item) => item.verdict === 'ambiguous'));
});

test('B3/B10 裁剪、回退、流合并、编辑后再次比对：外部可观测 blocked/manual/pass 一致', async () => {
  const source = '写一封英文邮件给买家，正文不超过80个英文单词，不得承诺退款。';
  const decision = decideTask(source);
  const longText =
    '【背景】\n' +
    '这是一段很长的说明文字用于测试裁剪行为。'.repeat(120) +
    '\n\n【要求】\n- 正文不超过80个英文单词\n- 不得承诺退款\n';
  const hardened = hardenExpandOutput(longText, source, '', decision.scene, 'zh', { decision });
  assert.equal(hardened.trimmed, true, '长文本应触发裁剪');
  assert.ok(hardened.deliveryCheck, '裁剪后应再次比对');
  assert.equal(hardened.deliveryCheck!.status, 'blocked', '裁剪丢约束后必须 blocked');
  assert.equal(hardened.deliveryCheck!.blocked, true);

  const short = hardenExpandOutput('已完成。', source, '', decision.scene, 'zh', { decision });
  assert.equal(short.underMin, true);
  assert.equal(short.deliveryCheck!.status, 'blocked');

  const root = mkdtempSync(join(tmpdir(), 'dsh-pe-b3-b10-'));
  const previousStateDir = process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
  const opened = openRoutes(root, 'b10');
  try {
    // 回退：无配置时走 local-template，仍输出完整 deliveryCheck
    const r06 = rawOfRegression('R06');
    const p = await post(opened.routes, '/prompt-enhancer/constraints', { text: r06 });
    const l = await post(opened.routes, '/prompt-enhancer/rewrite', {
      text: p.composedText,
      stage: 'expand',
      sourceText: r06,
      constraintText: p.constraintText,
      tier: 'deep',
    });
    assert.equal(l.provider, 'local-template');
    assert.equal(l.deliveryCheck.status, 'pass');
    assert.equal(l.blocked, false);
    assert.equal(l.manualReview, false);

    // 流合并：/rewrite/stream done payload 与 /rewrite 同一 structure
    const streamed = await postStream(opened.routes, '/prompt-enhancer/rewrite/stream', {
      text: p.composedText,
      stage: 'expand',
      sourceText: r06,
      constraintText: p.constraintText,
      tier: 'deep',
    });
    assert.equal(streamed.done.deliveryCheck.status, 'pass');
    assert.equal(streamed.done.blocked, false);
    assert.equal(streamed.done.manualReview, false);
    assert.deepEqual(
      streamed.done.deliveryCheck.items.map((item: any) => `${item.id}:${item.verdict}`),
      l.deliveryCheck.items.map((item: any) => `${item.id}:${item.verdict}`),
    );

    // 回退 + 被破坏的 refine 输出：blocked 暴露在顶层与 deliveryCheck
    const blocked = await post(opened.routes, '/prompt-enhancer/rewrite', {
      text: '补充要求：只写一句。',
      stage: 'refine',
      sourceText: source,
      constraintText: '【要求】\n- 只写一封简短邮件。',
      tier: 'deep',
    });
    assert.equal(blocked.provider, 'local-template');
    assert.equal(blocked.deliveryCheck.status, 'blocked');
    assert.equal(blocked.blocked, true);
    assert.equal(blocked.manualReview, false);
    assert.ok(blocked.deliveryCheck.items.some((item: any) => item.verdict === 'missing' || item.verdict === 'conflict'));

    const blockedStream = await postStream(opened.routes, '/prompt-enhancer/rewrite/stream', {
      text: '补充要求：只写一句。',
      stage: 'refine',
      sourceText: source,
      constraintText: '【要求】\n- 只写一封简短邮件。',
      tier: 'deep',
    });
    assert.equal(blockedStream.done.deliveryCheck.status, 'blocked');
    assert.equal(blockedStream.done.blocked, true);

    // 歧义：数值附近有模糊限定 -> manualReview，不当成已通过自动采用
    const manual = await post(opened.routes, '/prompt-enhancer/rewrite', {
      text: '补充要求：语气友好。',
      stage: 'refine',
      sourceText: '每活动日预算不超过5美元。',
      constraintText: '每活动日预算大约5美元。',
      tier: 'deep',
    });
    assert.equal(manual.deliveryCheck.status, 'manual');
    assert.equal(manual.blocked, false);
    assert.equal(manual.manualReview, true);
    assert.ok(manual.deliveryCheck.items.some((item: any) => item.verdict === 'ambiguous'));

    // 编辑后再次比对：客户端 deliveryStateOf 对编辑后的正文降级为 manualReview
    const { client, source: clientSource, languages } = loadClient();
    const stateOf = client.__test?.deliveryStateOf;
    assert.equal(typeof stateOf, 'function');
    const passedRewrite = {
      text: '正文不超过80个英文单词，不得承诺退款。',
      deliveryCheck: { status: 'pass', blocked: false, manualReview: false, items: [] },
      blocked: false,
      manualReview: false,
    };
    assert.equal(stateOf!(passedRewrite, passedRewrite.text).canAutoAdopt, true);
    const edited = stateOf!(passedRewrite, '正文不超过80个英文单词。');
    assert.equal(edited.status, 'manual');
    assert.equal(edited.manualReview, true);
    assert.equal(edited.canAutoAdopt, false);
    assert.ok(edited.ambiguousItems.some((item: any) => item.id === 'edited-text'));
    const blockedState = stateOf!(blocked, '只写一封简短邮件。');
    assert.equal(blockedState.status, 'blocked');
    assert.equal(blockedState.blocked, true);
    assert.equal(blockedState.canAutoAdopt, false);
    const manualState = stateOf!(manual, manual.text);
    assert.equal(manualState.status, 'manual');
    assert.equal(manualState.manualReview, true);
    assert.equal(manualState.canAutoAdopt, false);

    // 客户端可见行为：阻断/复核 banner、不通过项展示、禁用自动采用按钮，但保留复制
    assert.match(clientSource, /'data-pe-delivery': deliveryState\.status/);
    assert.match(clientSource, /deliveryBlockedTitle/);
    assert.match(clientSource, /deliveryManualTitle/);
    assert.match(clientSource, /deliveryFailedList/);
    assert.match(clientSource, /deliveryManualList/);
    assert.match(clientSource, /canApply =[\s\S]{0,400}!\(stageTwoPending && !stageTwoDelivery\.canAutoAdopt\)/);
    assert.match(clientSource, /stageTwoPending && stageTwoDelivery\.blocked[\s\S]{0,120}footDeliveryBlocked/);
    assert.match(clientSource, /stageTwoPending && stageTwoDelivery\.manualReview[\s\S]{0,120}footDeliveryManual/);
    assert.match(clientSource, /const copyAction =/);
    const zh = languages.get('zh');
    const en = languages.get('en');
    assert.ok(zh && en);
    assert.match(zh!.deliveryBlockedTitle, /不通过|未通过/);
    assert.match(zh!.deliveryManualTitle, /人工复核/);
    assert.match(en!.deliveryBlockedTitle, /blocked|fail|not pass/i);
    assert.match(en!.deliveryManualTitle, /manual review/i);
  } finally {
    opened.dispose();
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

test('B3 摘要：b3-baseline-summary 顶层汇总与 114 格明细同口径重算（B2→B3 无回退）', () => {
  const summaryPath = join(ROOT, 'test', 'stage-b', 'b3-baseline-summary.json');
  const summaryText = readFileSync(summaryPath, 'utf8');
  assert.equal(createHash('sha256').update(summaryText.replace(/\r\n/g, '\n'), 'utf8').digest('hex'), '6251138780ac516f248d5869d3e3be39b1f1f0f4698291b76de37aa7c2335335');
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

  for (const classEntry of summary.summary.positionMatrix.byClass) {
    const cells = matrixCells.filter((cell) => cell.classId === classEntry.classId);
    assert.equal(cells.length, 9, `${classEntry.classId} 应有 9 格`);
    assert.deepEqual(classEntry.counts, countCells(cells));
    assert.deepEqual(classEntry.byChannel, channelCounts(cells));
    assert.equal(classEntry.firstLossPositionAny, null);
    assert.equal(classEntry.firstLossCell, null);
  }

  assert.equal(summary.summary.positionMatrix.firstLossPosition, null);
  assert.deepEqual(allCounts, { total: 114, pass: 114, fail: 0, blocked: 0 });
  assert.deepEqual(summary.summary.regression.counts, { total: 24, pass: 24, fail: 0, blocked: 0 });
  assert.deepEqual(summary.summary.positionMatrix.counts, { total: 90, pass: 90, fail: 0, blocked: 0 });
  assert.deepEqual(summary.summary.regression.byChannel, {
    K: { total: 8, pass: 8, fail: 0, blocked: 0 },
    P: { total: 8, pass: 8, fail: 0, blocked: 0 },
    L: { total: 8, pass: 8, fail: 0, blocked: 0 },
  });
  assert.deepEqual(summary.summary.positionMatrix.byChannel, {
    K: { total: 30, pass: 30, fail: 0, blocked: 0 },
    P: { total: 30, pass: 30, fail: 0, blocked: 0 },
    L: { total: 30, pass: 30, fail: 0, blocked: 0 },
  });

  // B1/B2 已转绿目标格与 B3 表格目标格全部保持 pass，无回退
  const b1Targets = ['R01-L', 'R08-K', 'R08-L', 'M01-TL', 'M07-HK', 'M07-HL', 'M07-MK', 'M07-ML', 'M07-TK', 'M07-TL'];
  const b2Targets = ['R02-L', 'R04-L', 'R05-L', 'R07-L', 'R06-L'];
  const b3Targets = [
    'M09-HL', 'M09-ML', 'M09-TL', 'M09-HP', 'M09-MP', 'M09-TP',
    'M10-HL', 'M10-ML', 'M10-TL', 'M10-HP', 'M10-MP', 'M10-TP',
  ];
  for (const id of [...b1Targets, ...b2Targets, ...b3Targets]) {
    const cell = allCells.find((item) => item.id === id);
    assert.ok(cell, `缺少目标格 ${id}`);
    assert.equal(cell!.status, 'pass', `${id} 必须通过`);
  }
  const pCells = allCells.filter((cell) => cell.channel === 'P');
  assert.equal(pCells.length, 38);
  assert.equal(pCells.every((cell) => cell.status === 'pass'), true, 'P 通道 38/38 必须保持');
  assert.deepEqual(allCells.filter((cell) => cell.status !== 'pass').map((cell) => cell.id), []);

  assert.equal(summary.baseline.version, '0.53.38');
  assert.equal(summary.baseline.gitSha, '3c8f780');
  assert.equal(summary.baseline.dirty, false);
  assert.equal(summary.baseline.buildVersion, '0.53.38+3c8f780');
  assert.deepEqual(summary.counters, {
    modelCalls: 0,
    outboundAttempts: 0,
    stubCalls: 0,
    llmConfigured: false,
    realProfileTouched: false,
  });
  // 冻结采集器的 B0 标签属已知限制；以 baseline.gitSha/buildVersion 与实际证据目录 B3-3c8f780 区分。
  assert.equal(summary.recordId, 'B0-baseline-v2-0.53.38');
  assert.equal(summary.evidenceBundle.id, 'B0-baseline-v2');
  assert.equal(summary.sources.auditSha256, '19e9533b981d11c745718b16b1afadf084f5ff41c37ba72fbd5691595fec5e0b');
  assert.equal(summary.sources.regressionIndexSha256, 'dfe27232fcf03d8286b1a97e60ec25f278914337220fdbef2c3d0500c2073290');
  assert.equal(summary.sources.positionMatrixSha256, 'beb748a57a14fac2d9fe83bdd61e3f0871cc3555d0bb0679105fc6e2c879489f');
  assert.equal(summary.sources.positionMatrixMarkdownSha256, '313ec80eb92eeff71776b9baaf865a8555bbba3a1cb7be7a6372c69817055231');
  assert.equal(summary.sources.collectorSha256, '9241b9a62bc870cd7dc5d4a8bb1c46480a078b4cc601a00a397a7847b6749f02');
  assert.equal(summary.sources.stageARegressionSha256, 'd500de190c6d8502171918e820fb1eb4f1cad2d156e0626fc193bdb5275a655c');
  assert.equal(/D:\\Doubao|C:\\Users|AppData|CHINAMI/i.test(summaryText), false, 'B3 摘要不得含本机路径/用户名');
});
