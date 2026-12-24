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
import {
  buildSearchView,
  findRawRanges,
  firstLine,
  graphemeLength,
  graphemeSegments,
  mapSearchRangeToRaw,
  sliceGraphemes,
  truncate,
  truncateGrapheme,
} from '../src/core/text.js';
import {
  countEnglishWords,
  extractHardRequirements,
  extractRequirementContext,
  formatLengthLimit,
  measureDeliverableLength,
  parseLengthLimits,
  preprocess,
} from '../src/core/preprocess.js';
import {
  buildThreeStateView,
  renderPrompt,
} from '../src/core/render.js';
import { localRewrite, trimTemplateBeforeOriginal } from '../src/core/rewrite.js';
import { buildConstraintPack } from '../src/core/constraints.js';
import { resolveConfig } from '../src/config.js';
import { createPromptEnhancer } from '../src/plugin.js';
import { mountPreviewRoute } from '../src/host/preview-route.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const CONFLICT_LENGTH = /一页以内|800\s*字/;
const NO_DELETED_NOTE = /已删除|已移除/;

const regSource = JSON.parse(readFileSync(join(ROOT, 'test', 'stage-a', 'regression-r01-r08.json'), 'utf8')) as {
  items: Array<{ id: string; input: { raw: string } }>;
};
const matrix = JSON.parse(readFileSync(join(ROOT, 'test', 'stage-b', 'position-matrix.json'), 'utf8')) as {
  inputs: Array<{ id: string; classId: string; position: string; text: string }>;
  classes: Array<{ id: string; required: Array<{ id: string; pattern: string }>; ordered: Array<{ id: string; pattern: string }>; forbidden: Array<{ id: string; pattern: string }> }>;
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

function renderNatural(rawText: string, intent: 'analysis' | 'writing' = 'analysis') {
  return renderPrompt({
    rawText,
    intent,
    tier: 'standard',
    language: 'zh',
    longMode: false,
    structured: false,
    style: 'natural',
    contextApproved: false,
  });
}

test('B1/B02 字素簇切分、CRLF/LF、编号列表、全角与原文位置映射', () => {
  const family = '👨‍👩‍👧‍👦';
  const combining = 'e\u0301';
  const flag = '🇺🇸';
  const mixed = `${family}${combining}${flag}`;
  assert.equal(graphemeSegments(mixed).length, 3);
  assert.equal(sliceGraphemes(mixed, 1), family);
  assert.equal(sliceGraphemes(mixed, 2), `${family}${combining}`);
  assert.equal(graphemeLength(mixed), 3);
  for (let max = 0; max <= 4; max += 1) {
    const piece = sliceGraphemes(mixed, max);
    assert.equal(LONE_SURROGATE.test(piece), false, `sliceGraphemes(${max}) 不得切断代理对/字素簇`);
  }
  assert.equal(truncateGrapheme('😀😀😀', 2), '😀😀…');
  assert.equal(truncate('e\u0301e\u0301e\u0301', 2), 'e\u0301e\u0301…');
  assert.equal(firstLine('😀😀😀\n第二行', 2), '😀😀…');
  assert.equal(LONE_SURROGATE.test(truncate('😀😀😀', 1)), false);

  const raw = '1. ＡＢＣ１２３！\r\n2. 👨‍👩‍👧‍👦 cafe\u0301\r\n3. 标题：完成';
  const view = buildSearchView(raw);
  assert.equal(view.raw, raw, '规范化不得改写原文');
  assert.equal(view.search, '1. ABC123!\n2. 👨‍👩‍👧‍👦 cafe\u0301\n3. 标题:完成');
  assert.equal(view.search.includes('\r'), false);

  const abc = findRawRanges(raw, 'ABC123!')[0];
  assert.ok(abc);
  assert.equal(raw.slice(abc.start, abc.end), 'ＡＢＣ１２３！');
  const cafe = findRawRanges(raw, 'cafe\u0301')[0];
  assert.ok(cafe);
  assert.equal(raw.slice(cafe.start, cafe.end), 'cafe\u0301');
  const lineTwo = findRawRanges(raw, '2. ')[0];
  assert.ok(lineTwo);
  assert.equal(raw.slice(lineTwo.start, lineTwo.end), '2. ');
  assert.equal(lineTwo.start, raw.indexOf('2. '));
  const twoView = view.search.indexOf('3. ');
  const mapped = mapSearchRangeToRaw(view, twoView, twoView + 3);
  assert.equal(raw.slice(mapped.start, mapped.end), '3. ');

  const pre = preprocess(raw, 8000);
  assert.equal(pre.rawText, raw);
  assert.equal(pre.searchView.raw, raw);
  assert.equal(pre.searchView.search, view.search);
  assert.equal(pre.lineCount, 3);
  assert.ok(pre.text.includes('\n'));
  assert.equal(pre.text.includes('\r'), false, '兼容工作文本仍按 LF 规范化，但 rawText 保持原样');
});

test('B1/B06 结构化硬性要求：字段、方向、原句、否定与例外作用域', () => {
  const sentence = '除了周六外，每个活动日预算不超过5美元，不得暂停清仓款。';
  const reqs = extractHardRequirements(sentence);
  assert.ok(reqs.length >= 2);
  for (const req of reqs) {
    assert.ok(req.id.length > 0);
    assert.ok(req.originalSentence && req.sentence === req.originalSentence);
    assert.ok(sentence.includes(req.originalSentence), '原句必须逐字保留');
    assert.ok(req.object.length > 0);
    assert.ok(req.action.length > 0);
    assert.ok(req.scope.length > 0);
    assert.ok(req.direction === 'must' || req.direction === 'must_not');
    assert.ok(Array.isArray(req.values));
    assert.equal(typeof req.unit, 'string');
    assert.equal(req.source, 'original');
  }
  const budget = reqs.find((item) => item.clause.includes('每个活动日预算'));
  assert.ok(budget, '应识别预算限制');
  assert.equal(budget!.direction, 'must_not');
  assert.ok(budget!.values.includes('5'));
  assert.equal(budget!.unit, '美元');
  assert.ok(budget!.object.includes('每个活动日预算'));
  assert.ok(budget!.action.includes('不超过'));
  assert.ok(budget!.exception && budget!.exception.includes('除了周六外'));
  assert.ok(budget!.scope.includes('除了周六外'));

  const clearance = reqs.find((item) => item.clause.includes('暂停清仓款'));
  assert.ok(clearance, '应识别清仓款限制');
  assert.equal(clearance!.direction, 'must_not');
  assert.ok(clearance!.action.includes('暂停'));
  assert.ok(clearance!.object.includes('清仓款'));
  assert.equal(sentence.includes(clearance!.originalSentence), true);

  const word = extractHardRequirements('邮件正文不得超过80个英文单词。')[0];
  assert.ok(word);
  assert.equal(word!.direction, 'must_not');
  assert.ok(word!.object.includes('邮件正文'));
  assert.deepEqual(word!.values, ['80']);
  assert.equal(word!.unit, '英文单词');
  assert.equal(word!.source, 'original');

  const positive = extractHardRequirements('必须保留原表头。')[0];
  assert.ok(positive);
  assert.equal(positive!.direction, 'must');
  assert.ok(positive!.action.includes('必须'));

  const ctx = extractRequirementContext(sentence);
  assert.deepEqual(ctx.requirements, reqs);
  assert.ok(ctx.lengthLimits);
  const config = resolveConfig({});
  const pack = buildConstraintPack(sentence, config);
  assert.ok(pack);
  assert.deepEqual(pack!.requirements, reqs);
  assert.deepEqual(pack!.lengthLimits, ctx.lengthLimits);
  assert.ok(pack!.lengthLimits.summary.value > 0);
  assert.ok(pack!.lengthLimits.prompt.value > 0);
});

test('B1/B07 多单位/全角数字/分域上限与 R08、M07 邮箱正文优先', () => {
  const fullword = parseLengthLimits('正文最多８０个英文单词');
  assert.ok(fullword.deliverable);
  assert.equal(fullword.deliverable!.value, 80);
  assert.equal(fullword.deliverable!.unit, 'english_word');
  assert.equal(fullword.deliverable!.unitLabel, '英文单词');
  assert.ok(fullword.deliverable!.raw.includes('８０'));
  assert.equal(fullword.hasUserLength, true);
  assert.equal(fullword.prompt.unit, 'character');
  assert.equal(fullword.summary.unit, 'character');
  assert.equal(fullword.prompt.source, 'config');
  assert.equal(fullword.summary.source, 'ui');
  assert.equal(fullword.explicit, fullword.deliverable);

  const chars = parseLengthLimits('提示词不超过１００个字符');
  assert.equal(chars.prompt.value, 100);
  assert.equal(chars.prompt.source, 'user');
  assert.equal(chars.prompt.unit, 'character');
  const hanzi = parseLengthLimits('字数不超过６００');
  assert.equal(hanzi.deliverable!.value, 600);
  assert.equal(hanzi.deliverable!.unit, 'hanzi');
  const pages = parseLengthLimits('最多一页以内');
  assert.equal(pages.deliverable!.value, 1);
  assert.equal(pages.deliverable!.unit, 'page');

  const r08 = rawOfRegression('R08');
  const m07h = matrixInput('M07-H');
  const r08Limit = parseLengthLimits(r08).deliverable;
  const m07Limit = parseLengthLimits(m07h).deliverable;
  assert.ok(r08Limit);
  assert.equal(r08Limit!.value, 80);
  assert.equal(r08Limit!.unit, 'english_word');
  assert.equal(r08Limit!.target, 'email_body');
  assert.equal(r08Limit!.scope, 'deliverable');
  assert.ok(m07Limit);
  assert.equal(m07Limit!.value, 80);
  assert.equal(m07Limit!.unit, 'english_word');
  assert.equal(m07Limit!.target, 'email_body');
  assert.equal(formatLengthLimit(r08Limit!), '邮件正文不超过80个英文单词');

  const sample = 'Orders will ship within two days.';
  assert.equal(countEnglishWords(sample), 6);
  assert.equal(measureDeliverableLength(sample, 'english_word'), 6);
  assert.notEqual(measureDeliverableLength(sample, 'character'), measureDeliverableLength(sample, 'english_word'));
  assert.equal(measureDeliverableLength('邮件正文 abc 两个词', 'hanzi'), 7);

  const config = resolveConfig({});
  for (const raw of [r08, m07h]) {
    const rendered = renderNatural(raw, 'writing');
    assert.equal(CONFLICT_LENGTH.test(rendered.text), false, 'K 通道不得注入一页以内/800字默认');
    assert.equal(NO_DELETED_NOTE.test(rendered.text), false);
    assert.ok(rendered.text.includes(raw));
    assert.ok(rendered.deliverableText?.includes(raw));
    const local = localRewrite(raw, 'writing', 'zh');
    assert.equal(local.provider, 'local-template');
    assert.equal(CONFLICT_LENGTH.test(local.text), false, 'L 通道不得出现一页以内/800字默认');
    assert.equal(NO_DELETED_NOTE.test(local.text), false);
    assert.ok(local.text.includes('邮件正文不超过80个英文单词'));
    assert.ok(local.text.includes(raw));
    const pack = buildConstraintPack(raw, config);
    assert.ok(pack);
    assert.equal(CONFLICT_LENGTH.test(pack!.composedText), false, 'P 通道不得出现冲突默认');
    assert.equal(CONFLICT_LENGTH.test(pack!.constraintText), false);
    assert.ok(pack!.composedText.includes(raw));
    assert.equal(pack!.lengthLimits.deliverable?.target, 'email_body');
  }
});

test('B1/B01 三态分治、R01 原意保留、裁剪优先去模板说明', () => {
  const r01 = rawOfRegression('R01');
  const rendered = renderNatural(r01, 'analysis');
  assert.equal(rendered.originalText, r01);
  assert.equal(rendered.deliverableText, rendered.text);
  assert.ok(rendered.deliverableText!.includes('每个活动日预算不超过5美元'));
  assert.ok(rendered.deliverableText!.includes('不得暂停清仓款'));
  assert.equal(CONFLICT_LENGTH.test(rendered.deliverableText!), false);
  assert.equal(NO_DELETED_NOTE.test(rendered.deliverableText!), false);
  assert.notEqual(rendered.displaySummary, r01);
  assert.ok(graphemeLength(rendered.displaySummary!) <= 61);
  assert.ok((rendered.requirements?.length ?? 0) > 0);
  assert.ok(rendered.lengthLimits);
  assert.ok(rendered.lengthLimits!.summary.value > 0);

  const emojiSummary = buildThreeStateView('😀'.repeat(70), '正文', 10);
  assert.equal(graphemeLength(emojiSummary.displaySummary), 11);
  assert.equal(emojiSummary.displaySummary, `${'😀'.repeat(10)}…`);
  assert.equal(LONE_SURROGATE.test(emojiSummary.displaySummary), false);
  assert.equal(emojiSummary.deliverableText, '正文');

  const local = localRewrite(r01, 'analysis', 'zh');
  assert.equal(local.provider, 'local-template');
  assert.ok(local.text.includes(r01), 'L 模板必须纳入完整原文而非 60 字截断');
  assert.ok(local.text.includes('每个活动日预算不超过5美元'));
  assert.ok(local.text.includes('不得暂停清仓款'));
  assert.equal(CONFLICT_LENGTH.test(local.text), false);

  const config = resolveConfig({});
  const pack = buildConstraintPack(r01, config);
  assert.ok(pack);
  assert.ok(pack!.composedText.includes(r01));
  assert.ok(pack!.composedText.includes('每个活动日预算不超过5美元'));
  assert.ok(pack!.composedText.includes('不得暂停清仓款'));
  assert.equal(CONFLICT_LENGTH.test(pack!.composedText), false);

  const original = '请分析美国站近30天广告数据，每个活动日预算不超过5美元，不得暂停清仓款。';
  const hanzi = (original.match(/\p{Script=Han}/gu) ?? []).length;
  const templateWrapped = `你是一名资深数据工程师。请完成下面这项任务：\n\n${original}\n\n读者\n- 写给直属上级\n结构\n- 结论先行\n- 每段只讲一件事\n`;
  const fit = trimTemplateBeforeOriginal(templateWrapped, original, hanzi + 2, 'zh');
  assert.equal(fit.originalPreserved, true);
  assert.ok(fit.text.includes(original), '裁剪不得丢原意');
  assert.equal(fit.text.includes('读者'), false, '应先移除模板说明');
  assert.equal(fit.overCapByOriginal, false);
  assert.ok(fit.removedTemplateChars > 0);
  assert.ok((fit.text.match(/\p{Script=Han}/gu) ?? []).length <= hanzi + 2);

  const tooSmall = trimTemplateBeforeOriginal(templateWrapped, original, hanzi - 5, 'zh');
  assert.equal(tooSmall.originalPreserved, true);
  assert.equal(tooSmall.text, original, '原文自身超限时仍完整保留原文');
  assert.equal(tooSmall.overCapByOriginal, true);
});

test('B1/B02 客户端展示摘要按字素簇截断且不写回原文', () => {
  const source = readFileSync(join(ROOT, 'client', 'index.js'), 'utf8');
  let captured: any;
  const context = vm.createContext({
    window: {
      __ModuleLoader__: {
        load(definition: any) {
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
  vm.runInContext(source, context, { filename: join(ROOT, 'client', 'index.js') });
  assert.ok(captured);
  const react = { createElement: (...args: unknown[]) => args };
  const client = captured.factory((name: string) => {
    if (name === 'react') return react;
    if (name === 'react-dom') return {};
    throw new Error(`unexpected client require: ${name}`);
  });
  const helpers = client.__test;
  assert.ok(helpers && typeof helpers.sliceGraphemes === 'function');
  assert.ok(typeof helpers.displaySummaryFor === 'function');
  const family = '👨‍👩‍👧‍👦';
  assert.equal(helpers.sliceGraphemes(`x${family}y`, 1), 'x');
  assert.equal(helpers.sliceGraphemes(`${family}y`, 1), family);
  assert.equal(LONE_SURROGATE.test(helpers.sliceGraphemes(`${family}y`, 1)), false);
  const summary = helpers.displaySummaryFor('😀'.repeat(130), 120);
  assert.ok(summary.endsWith('…'));
  assert.equal(LONE_SURROGATE.test(summary), false);
  assert.ok(summary.length > 120);
  assert.notEqual(summary, '😀'.repeat(130));
});

test('B1 直接断言：R01/R08/M01/M07 真实 K/P/L 无冲突默认且保留关键原句', async () => {
  const targets: Array<{ id: string; text: string; kind: 'r' | 'm'; classId?: string }> = [
    { id: 'R01', text: rawOfRegression('R01'), kind: 'r' },
    { id: 'R08', text: rawOfRegression('R08'), kind: 'r' },
    { id: 'M01-T', text: matrixInput('M01-T'), kind: 'm', classId: 'M01' },
    { id: 'M07-H', text: matrixInput('M07-H'), kind: 'm', classId: 'M07' },
    { id: 'M07-M', text: matrixInput('M07-M'), kind: 'm', classId: 'M07' },
    { id: 'M07-T', text: matrixInput('M07-T'), kind: 'm', classId: 'M07' },
  ];
  const config = resolveConfig({});
  const root = mkdtempSync(join(tmpdir(), 'dsh-pe-b1-test-'));
  const previousStateDir = process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
  try {
    for (const target of targets) {
      const work = join(root, target.id);
      const dirs = ['state-k', 'home-k', 'cwd', 'state-pl', 'home-pl'];
      for (const dir of dirs) mkdirSync(join(work, dir), { recursive: true });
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
        k = await runtime.handleSlash(`/enhance ${target.text}`);
      } finally {
        runtime.dispose?.();
      }
      assert.ok(k?.handled && typeof k.output === 'string');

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
      try {
        assert.equal(report.mounted, true);
        const p = await post(server.routes, '/prompt-enhancer/constraints', { text: target.text });
        assert.equal(p.ok, true);
        const l = await post(server.routes, '/prompt-enhancer/rewrite', {
          text: p.composedText,
          stage: 'expand',
          sourceText: target.text,
          constraintText: p.constraintText,
          tier: 'deep',
        });
        assert.equal(l.ok, true);
        assert.equal(l.provider, 'local-template');
        const outputs: Array<[string, string]> = [['K', k.output], ['P', p.composedText], ['L', l.text]];
        for (const [channel, text] of outputs) {
          assert.equal(typeof text, 'string');
          assert.equal(CONFLICT_LENGTH.test(text), false, `${target.id}-${channel} 不得含一页以内/800 字`);
          assert.equal(NO_DELETED_NOTE.test(text), false, `${target.id}-${channel} 不得写已删除/已移除说明`);
          assert.ok(text.includes(target.text), `${target.id}-${channel} 应保留完整输入原文`);
        }
        if (target.id === 'R01' || target.classId === 'M01') {
          for (const [channel, text] of outputs) {
            assert.ok(text.includes('每个活动日预算不超过5美元'), `${target.id}-${channel} 应含预算原句`);
            assert.ok(text.includes('不得暂停清仓款'), `${target.id}-${channel} 应含清仓原句`);
          }
        }
        if (target.id === 'R08') {
          for (const [channel, text] of outputs) {
            assert.match(text, /80\s*个?\s*英文单词/, `${target.id}-${channel} 应含 80 英文单词上限`);
            assert.equal(/免费补发|承诺补发|安排补发/.test(text), false, `${target.id}-${channel} 不得承诺补发`);
          }
        }
        if (target.classId === 'M07') {
          for (const [channel, text] of outputs) {
            assert.ok(text.includes('邮件正文不得超过80个英文单词'), `${target.id}-${channel} 应含邮箱正文上限原句`);
            assert.ok(text.includes('给买家的英文道歉邮件'), `${target.id}-${channel} 应保留致歉邮件任务`);
          }
        }
      } finally {
        report.dispose?.();
      }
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
  p14Row?: number;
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

function firstFailureByChannel(cells: SummaryCell[], positions: Array<'H' | 'M' | 'T'> = ['H', 'M', 'T']) {
  const ordered = [...cells].sort((a, b) => positions.indexOf(a.position ?? 'H') - positions.indexOf(b.position ?? 'H'));
  return ordered.find((cell) => cell.status !== 'pass') ?? null;
}

function sha256Lf(text: string): string {
  return createHash('sha256').update(text.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

test('B1 摘要：b1-baseline-summary 顶层汇总与 114 格明细同口径重算（含合计一致性）', () => {
  const summaryPath = join(ROOT, 'test', 'stage-b', 'b1-baseline-summary.json');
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
  assert.equal(
    allCounts.pass + allCounts.fail + allCounts.blocked,
    allCounts.total,
    '合计必须等于 pass + fail + blocked',
  );
  assert.equal(summary.summary.regression.counts.pass + summary.summary.positionMatrix.counts.pass, allCounts.pass);
  assert.equal(summary.summary.regression.counts.fail + summary.summary.positionMatrix.counts.fail, allCounts.fail);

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
    const firstFail = (['K', 'P', 'L'] as const).map((channel) => cells.find((cell) => cell.channel === channel && cell.status !== 'pass')).find(Boolean) ?? null;
    assert.equal(entry.firstFailChannel, firstFail ? firstFail.channel : null);
    assert.deepEqual(entry.firstLoss, firstFail ? firstFail.firstLoss : null);
    assert.equal(entry.sourcePointer, `items[${inputIndex}]`);
    assert.equal(entry.inputRawSha256, meta.inputRawSha256);
    assert.equal(entry.passCriteriaSha256, meta.passCriteriaSha256);
  }

  for (const classEntry of summary.summary.positionMatrix.byClass) {
    const cells = matrixCells.filter((cell) => cell.classId === classEntry.classId);
    assert.equal(cells.length, 9, `${classEntry.classId} 应有 9 格`);
    assert.deepEqual(classEntry.counts, countCells(cells));
    assert.deepEqual(classEntry.byChannel, channelCounts(cells));
    const positions: Array<'H' | 'M' | 'T'> = ['H', 'M', 'T'];
    const byChannel: Record<string, string | null> = {};
    for (const channel of ['K', 'P', 'L'] as const) {
      const first = firstFailureByChannel(cells.filter((cell) => cell.channel === channel), positions);
      byChannel[channel] = first?.position ?? null;
    }
    assert.deepEqual(classEntry.firstLossPositionByChannel, byChannel);
    const firstAny = positions
      .map((position) => cells.find((cell) => cell.position === position && cell.status !== 'pass'))
      .find(Boolean) ?? null;
    assert.equal(classEntry.firstLossPositionAny, firstAny?.position ?? null);
    assert.deepEqual(
      classEntry.firstLossCell,
      firstAny
        ? {
            cellId: firstAny.id,
            inputId: firstAny.inputId,
            position: firstAny.position,
            channel: firstAny.channel,
            firstLoss: firstAny.firstLoss,
          }
        : null,
    );
  }

  const failedMatrix = matrixCells.filter((cell) => cell.status !== 'pass');
  if (failedMatrix.length === 0) {
    assert.equal(summary.summary.positionMatrix.firstLossPosition, null);
  } else {
    const positions: Array<'H' | 'M' | 'T'> = ['H', 'M', 'T'];
    const first = positions
      .map((position) => failedMatrix.find((cell) => cell.position === position))
      .find(Boolean) as SummaryCell;
    assert.equal(summary.summary.positionMatrix.firstLossPosition.position, first.position);
    assert.equal(
      summary.summary.positionMatrix.firstLossPosition.failedCellCount,
      failedMatrix.filter((cell) => cell.position === first.position).length,
    );
    assert.deepEqual(
      summary.summary.positionMatrix.firstLossPosition.failedClasses,
      [...new Set(failedMatrix.filter((cell) => cell.position === first.position).map((cell) => cell.classId))].sort(),
    );
    assert.deepEqual(
      summary.summary.positionMatrix.firstLossPosition.firstFailedCells,
      failedMatrix.filter((cell) => cell.position === first.position).map((cell) => cell.id).sort(),
    );
  }

  // B1 冻结快照：10 个 B1 目标格全转 pass；P 通道零回退；剩余 B2/B3 归属 fail 不变。
  assert.deepEqual(allCounts, { total: 114, pass: 109, fail: 5, blocked: 0 });
  assert.deepEqual(summary.summary.regression.counts, { total: 24, pass: 19, fail: 5, blocked: 0 });
  assert.deepEqual(summary.summary.regression.byChannel, {
    K: { total: 8, pass: 8, fail: 0, blocked: 0 },
    P: { total: 8, pass: 8, fail: 0, blocked: 0 },
    L: { total: 8, pass: 3, fail: 5, blocked: 0 },
  });
  assert.deepEqual(summary.summary.positionMatrix.counts, { total: 90, pass: 90, fail: 0, blocked: 0 });
  assert.deepEqual(summary.summary.positionMatrix.byChannel, {
    K: { total: 30, pass: 30, fail: 0, blocked: 0 },
    P: { total: 30, pass: 30, fail: 0, blocked: 0 },
    L: { total: 30, pass: 30, fail: 0, blocked: 0 },
  });
  const targetCells = ['R01-L', 'R08-K', 'R08-L', 'M01-TL', 'M07-HK', 'M07-HL', 'M07-MK', 'M07-ML', 'M07-TK', 'M07-TL'];
  for (const id of targetCells) {
    const cell = allCells.find((item) => item.id === id);
    assert.ok(cell, `缺少目标格 ${id}`);
    assert.equal(cell!.status, 'pass', `${id} 必须通过`);
  }
  const pCells = allCells.filter((cell) => cell.channel === 'P');
  assert.equal(pCells.length, 38);
  assert.equal(pCells.every((cell) => cell.status === 'pass'), true, 'P 通道 38/38 不得回退');
  const remainingFail = allCells.filter((cell) => cell.status === 'fail').map((cell) => cell.id).sort();
  assert.deepEqual(remainingFail, ['R02-L', 'R04-L', 'R05-L', 'R06-L', 'R07-L']);
  assert.equal(summary.summary.positionMatrix.firstLossPosition, null);

  assert.equal(summary.baseline.version, '0.53.38');
  assert.equal(summary.baseline.gitSha, 'f561187');
  assert.equal(summary.baseline.dirty, false);
  assert.equal(summary.baseline.buildVersion, '0.53.38+f561187');
  assert.deepEqual(summary.counters, {
    modelCalls: 0,
    outboundAttempts: 0,
    stubCalls: 0,
    llmConfigured: false,
    realProfileTouched: false,
  });
  assert.equal(summary.sources.auditSha256, '19e9533b981d11c745718b16b1afadf084f5ff41c37ba72fbd5691595fec5e0b');
  assert.equal(summary.sources.positionMatrixSha256, 'beb748a57a14fac2d9fe83bdd61e3f0871cc3555d0bb0679105fc6e2c879489f');
  assert.equal(summary.sources.collectorSha256, '9241b9a62bc870cd7dc5d4a8bb1c46480a078b4cc601a00a397a7847b6749f02');
  assert.equal(summary.sources.stageARegressionSha256, 'd500de190c6d8502171918e820fb1eb4f1cad2d156e0626fc193bdb5275a655c');
  assert.equal(summary.supersedes.recordId, 'B0-baseline-0.53.38');
  assert.equal(summary.supersedes.evidenceBundleId, 'B0-baseline');
  assert.equal(summary.supersedes.matrixStatus, 'DRAFT_FOR_REVIEW');
  assert.equal(summary.supersedes.sources.positionMatrixSha256, '599ef2d007235463e5f0f04092eda8237384caff4a0caabbc8e7718f8eb8fdc4');

  assert.equal(/D:\\Doubao|C:\\Users|AppData|CHINAMI/i.test(summaryText), false, 'B1 摘要不得含本机路径/用户名');
  const b0Text = readFileSync(join(ROOT, 'test', 'stage-b', 'b0-baseline-summary.json'), 'utf8');
  assert.equal(sha256Lf(b0Text), 'ce84f48820286a0de2d438f69bf6e887b9c3a20334f2f4a3cf2eee87f77310ca');
});