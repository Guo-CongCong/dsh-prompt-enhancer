import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { checkDeliveryConstraints } from '../src/core/guard.js';
import { decideTask } from '../src/core/classify.js';
import { resolveConfig } from '../src/config.js';
import { mountPreviewRoute } from '../src/host/preview-route.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const regression = JSON.parse(readFileSync(join(ROOT, 'test', 'stage-a', 'regression-r01-r08.json'), 'utf8')) as {
  items: Array<{ id: string; input: { raw: string } }>;
};

function rawOf(id: string): string {
  const found = regression.items.find((item) => item.id === id);
  assert.ok(found, `缺少回归输入 ${id}`);
  return found.input.raw;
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
  const out = { status: 0, body: '' };
  const listeners = new Map<string, Array<() => void>>();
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
      for (const listener of listeners.get('done') ?? []) listener();
    },
    on(event: string, listener: () => void) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
    },
    off(event: string, listener: () => void) {
      listeners.set(
        event,
        (listeners.get(event) ?? []).filter((item) => item !== listener),
      );
    },
    wait() {
      if (this.writableEnded) return Promise.resolve();
      return new Promise<void>((resolveWait) => {
        const handler = () => {
          this.off('done', handler);
          resolveWait();
        };
        this.on('done', handler);
      });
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

function openRoutes(work: string, label: string) {
  const config = resolveConfig({});
  const stateDir = join(work, `${label}-state-pl`);
  mkdirSync(stateDir, { recursive: true });
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = stateDir;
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

const R08 = rawOf('R08');
const R01 = rawOf('R01');

test('B3-fix 英文源→中文目标 /rewrite 不 blocked，EN→JA/FR、ZH→EN/JA 正常', async () => {
  const work = mkdtempSync(join(tmpdir(), 'dsh-pe-b3fix-lang-'));
  const previousStateDir = process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
  const opened = openRoutes(work, 'lang');
  try {
    const cases: Array<{ label: string; source: string; targetLanguage: string }> = [
      {
        label: 'EN→ZH',
        source: 'Translate the following sentence into Chinese: Your order will be delayed by two days.',
        targetLanguage: '中文',
      },
      {
        label: 'EN→JA',
        source: 'Translate the following sentence into Japanese: Your order will be delayed by two days.',
        targetLanguage: '日文',
      },
      {
        label: 'EN→FR',
        source: 'Translate the following sentence into French: Your order will be delayed by two days.',
        targetLanguage: '法文',
      },
      {
        label: 'ZH→EN',
        source: '请把下面这句话翻译成英文：很抱歉，您的订单会延迟两天送达。',
        targetLanguage: '英文',
      },
      {
        label: 'ZH→JA',
        source: '请把下面这句话翻译成日文：很抱歉，您的订单会延迟两天送达。',
        targetLanguage: '日文',
      },
    ];
    for (const item of cases) {
      const decision = decideTask(item.source);
      assert.equal(decision.intent, 'translation', `${item.label} 应判为翻译`);
      assert.equal(decision.language, item.source.startsWith('请') ? 'zh' : 'en', `${item.label} 源语言`);
      assert.equal(decision.known.language, item.targetLanguage, `${item.label} 目标语言`);
      const pack = await post(opened.routes, '/prompt-enhancer/constraints', { text: item.source });
      const rewritten = await post(opened.routes, '/prompt-enhancer/rewrite', {
        text: pack.composedText,
        stage: 'expand',
        sourceText: item.source,
        constraintText: pack.constraintText,
        tier: 'deep',
      });
      assert.equal(rewritten.ok, true, `${item.label} /rewrite 应成功`);
      assert.equal(rewritten.blocked, false, `${item.label} 顶层 blocked 必须为 false`);
      assert.notEqual(rewritten.deliveryCheck.status, 'blocked', `${item.label} deliveryCheck 不得 blocked`);
      assert.equal(rewritten.deliveryCheck.blocked, false, `${item.label} deliveryCheck.blocked 必须为 false`);
      const languageItem = rewritten.deliveryCheck.items.find((entry: any) => entry.id === 'known-language');
      assert.ok(languageItem, `${item.label} 应有 known-language 项`);
      assert.equal(languageItem.verdict === 'satisfied' || languageItem.verdict === 'ambiguous', true);
    }
  } finally {
    opened.dispose();
    if (previousStateDir === undefined) delete process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
    else process.env.DSH_PROMPT_ENHANCER_STATE_DIR = previousStateDir;
    rmSync(work, { recursive: true, force: true });
  }
});

test('B3-fix 语言别名组归一：中文/英文/日文/法文/德文/西班牙文/韩文 ↔ 英文标签或代码', () => {
  const cases: Array<[string, string, string]> = [
    ['中文', 'Chinese', 'english-source'],
    ['中文', 'Target language: zh', 'english-source'],
    ['中文', '目标语言：简体中文', 'english-source'],
    ['中文', '目标语言：繁体中文', 'english-source'],
    ['英文', 'English', 'chinese-source'],
    ['英文', 'Target language: en', 'chinese-source'],
    ['日文', 'Japanese', 'english-source'],
    ['日文', 'Target language: ja', 'english-source'],
    ['法文', 'French', 'english-source'],
    ['法文', 'Target language: fr', 'english-source'],
    ['德文', 'German', 'english-source'],
    ['德文', 'Target language: de', 'english-source'],
    ['西班牙文', 'Spanish', 'english-source'],
    ['西班牙文', 'Target language: es', 'english-source'],
    ['韩文', 'Korean', 'english-source'],
    ['韩文', 'Target language: ko', 'english-source'],
  ];
  for (const [expected, actualText] of cases) {
    const decision = decideTask(`请把下面这句话翻译成${expected}：订单会延迟两天送达。`);
    assert.equal(decision.intent, 'translation');
    const result = checkDeliveryConstraints({
      sourceText: `请把下面这句话翻译成${expected}：订单会延迟两天送达。`,
      finalText: `翻译任务：只交付译文。\n目标语言\n- ${actualText}`,
      decision,
    });
    const item = result.items.find((entry) => entry.id === 'known-language');
    assert.ok(item, `缺少 known-language：${expected}/${actualText}`);
    assert.equal(item!.verdict === 'satisfied' || item!.verdict === 'ambiguous', true, `${expected} ↔ ${actualText}`);
    assert.equal(result.blocked, false, `${expected} ↔ ${actualText} 不应 blocked`);
  }

  // 目标语言确实缺失时仍判 missing → blocked
  const source = 'Translate the following sentence into Chinese: Your order will be delayed by two days.';
  const missing = checkDeliveryConstraints({
    sourceText: source,
    finalText: 'Translation task. Deliver only the translation.\nSource material\n- Your order will be delayed by two days.',
  });
  const missingLanguage = missing.items.find((item) => item.id === 'known-language');
  assert.ok(missingLanguage);
  assert.equal(missingLanguage!.verdict, 'missing');
  assert.equal(missing.blocked, true);
  assert.equal(missing.status, 'blocked');
});

test('B3-fix R08 六种改述输出均不 blocked（不附示例/不要附带示例/示例不要附/不要附示例/无需附示例/请勿附示例）', () => {
  const variants = ['不附示例', '不要附带示例', '示例不要附', '不要附示例', '无需附示例', '请勿附示例'];
  for (const variant of variants) {
    const finalText = [
      '请撰写：给买家的英文致歉邮件',
      '读者：买家',
      '内容：为订单延迟两天致歉',
      '篇幅：邮件正文最多 80 个英文单词',
      `约束：${variant}`,
      '直接成文。',
    ].join('\n');
    const result = checkDeliveryConstraints(R08, finalText);
    assert.equal(result.blocked, false, `R08 改述「${variant}」不得 blocked`);
    assert.notEqual(result.status, 'blocked', `R08 改述「${variant}」status 不得 blocked`);
    assert.equal(
      result.items.some((item) => item.verdict === 'conflict' || item.verdict === 'missing'),
      false,
      `R08 改述「${variant}」不得有 conflict/missing：${JSON.stringify(result.items.filter((item) => item.verdict !== 'satisfied'))}`,
    );
  }
});

test('B3-fix R01 改述输出不 blocked（ACOS、转化率 / 预算上限为 5 美元，不要暂停清仓款 / 清仓款不得暂停）', () => {
  const base = [
    '请分析美国站近30天的亚马逊广告报表，',
    '按活动分组，',
    '列出 CPC、CTR、{metrics}，',
    '找出高花费无订单的关键词并给出操作建议。',
    '{budget}{pause}',
  ].join('');
  const variants = [
    base
      .replace('{metrics}', 'ACOS、转化率')
      .replace('{budget}', '每个活动日预算不超过5美元，')
      .replace('{pause}', '不得暂停清仓款。'),
    base
      .replace('{metrics}', 'ACOS 和转化率')
      .replace('{budget}', '预算上限为 5 美元，')
      .replace('{pause}', '不要暂停清仓款。'),
    base
      .replace('{metrics}', 'ACOS 与转化率')
      .replace('{budget}', '预算上限为 5 美元，')
      .replace('{pause}', '清仓款不得暂停。'),
  ];
  for (const finalText of variants) {
    const result = checkDeliveryConstraints(R01, finalText);
    assert.equal(result.blocked, false, `R01 改述不得 blocked：${finalText}`);
    assert.notEqual(result.status, 'blocked');
    assert.equal(
      result.items.some((item) => item.verdict === 'conflict' || item.verdict === 'missing'),
      false,
      `R01 改述不得有 conflict/missing：${JSON.stringify(result.items.filter((item) => item.verdict !== 'satisfied'))}`,
    );
  }

  // 比较键归一：A 和 B / A、B / A 与 B 等价，数字与上限改述等价
  const enumSource = '请分析广告数据，必须列出 ACOS 和转化率。';
  for (const finalText of ['请分析广告数据，列出 ACOS、转化率。', '请分析广告数据，列出 ACOS 与转化率。']) {
    const result = checkDeliveryConstraints(enumSource, finalText);
    assert.equal(result.blocked, false, `并列枚举连接等价：${finalText}`);
    assert.equal(result.items.some((item) => item.verdict === 'conflict' || item.verdict === 'missing'), false);
  }
});

test('B3-fix 真违规反例仍 blocked：删除约束、5→10 美元、反转否定、删除不附示例、丢例外', () => {
  const emailSource = '写一封英文邮件给买家，正文不超过80个英文单词，不得承诺退款。';
  const deleted = checkDeliveryConstraints(emailSource, '写一封英文邮件给买家。');
  assert.equal(deleted.blocked, true);
  assert.equal(deleted.status, 'blocked');
  assert.ok(deleted.items.some((item) => item.verdict === 'missing'));

  const changedNumberText = [
    '请分析美国站近30天的亚马逊广告报表，',
    '按活动分组，',
    '列出 CPC、CTR、ACOS 和转化率，',
    '找出高花费无订单的关键词并给出操作建议。',
    '预算上限为 10 美元，不要暂停清仓款。',
  ].join('');
  const changedNumber = checkDeliveryConstraints(R01, changedNumberText);
  assert.equal(changedNumber.blocked, true);
  assert.ok(changedNumber.items.some((item) => item.verdict === 'conflict'), '5→10 美元应 conflict');

  for (const finalText of [
    '请分析美国站近30天的亚马逊广告报表，按活动分组，列出 CPC、CTR、ACOS 和转化率，找出高花费无订单的关键词并给出操作建议。预算上限为 5 美元，可以暂停清仓款。',
    '请分析美国站近30天的亚马逊广告报表，按活动分组，列出 CPC、CTR、ACOS 和转化率，找出高花费无订单的关键词并给出操作建议。预算上限为 5 美元，清仓款可以暂停。',
  ]) {
    const reversed = checkDeliveryConstraints(R01, finalText);
    assert.equal(reversed.blocked, true, '反转否定必须 blocked');
    assert.ok(reversed.items.some((item) => item.verdict === 'conflict'), '反转否定必须 conflict');
  }

  const deletedExample = [
    '请撰写：给买家的英文致歉邮件',
    '读者：买家',
    '内容：为订单延迟两天致歉',
    '篇幅：邮件正文最多 80 个英文单词',
    '直接成文。',
  ].join('\n');
  const withoutExampleBan = checkDeliveryConstraints(R08, deletedExample);
  assert.equal(withoutExampleBan.blocked, true, '删除“不附示例”必须 blocked');
  assert.ok(withoutExampleBan.items.some((item) => item.verdict === 'missing' || item.verdict === 'conflict'));

  const exceptionLost = checkDeliveryConstraints('所有订单都包邮，除了大件商品。', '所有订单都包邮。');
  assert.equal(exceptionLost.blocked, true, '丢例外必须 blocked');
  assert.ok(exceptionLost.items.some((item) => /例外/.test(item.object) && item.verdict !== 'satisfied'));

  const reversedPositive = checkDeliveryConstraints('必须保留表头。', '不需要保留表头。');
  assert.equal(reversedPositive.blocked, true, '正向要求的否定反转必须 blocked');
  assert.ok(reversedPositive.items.some((item) => item.verdict === 'conflict'));
});