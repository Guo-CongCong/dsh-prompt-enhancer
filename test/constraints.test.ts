import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveConfig } from '../src/config.js';
import { mountPreviewRoute, PREVIEW_ROUTE_PREFIX } from '../src/host/preview-route.js';
import { buildConstraintPack } from '../src/core/constraints.js';
import { buildRewriteMessages } from '../src/core/rewrite.js';
import type { ResolvedConfig } from '../src/types.js';

function config(hostModel = false): ResolvedConfig {
  return resolveConfig({
    profile: {
      defaultTier: 'deep',
      interaction: { mode: 'preview' },
      ...(hostModel ? { cloud: { enabled: true }, channel: { hostModel: true } } : {}),
    },
  });
}

function makeWebServer() {
  const routes = new Map<string, (req: unknown, res: unknown) => unknown>();
  return {
    routes,
    register(route: { path: string; handler: (req: unknown, res: unknown) => unknown }) {
      routes.set(route.path, route.handler);
      return () => routes.delete(route.path);
    },
  };
}

function makeRes() {
  const out = { status: 0, body: '' };
  return {
    out,
    writeHead(status: number) {
      out.status = status;
    },
    end(body: string) {
      out.body = body;
    },
  };
}

function makePostTo(path: string, payload: unknown) {
  const stream = Readable.from([Buffer.from(JSON.stringify(payload), 'utf8')]);
  return Object.assign(stream, { method: 'POST', url: path });
}

const SOURCE = '写个爬虫，抓竞品价格';
const CONSTRAINT = [
  '【执行边界】',
  '- 只处理下面的原任务，不扩展未要求的功能、范围或交付物。',
  '- 不编造原文未提供的业务事实、数据、接口、依赖或技术选型；缺失项先列出再执行。',
  '',
  '【约束】',
  '- 先给出三版标题，再说明选择理由。',
  '',
  '【输出规范】',
  '- 先给结论，再展开；结构清晰，避免空话。',
].join('\n');
const COMPOSED = `${CONSTRAINT}\n\n【原任务】\n${SOURCE}`;

test('约束包：短句也产出通用边界，组合文本顺序为约束在前、原文在后', () => {
  const pack = buildConstraintPack('你好', config());
  assert.ok(pack);
  assert.equal(pack!.constraintText.includes('【执行边界】'), true);
  assert.equal(pack!.items.length > 0, true);
  assert.ok(pack!.composedText.indexOf('【执行边界】') < pack!.composedText.indexOf('【原任务】'));
  assert.ok(pack!.composedText.endsWith('你好'));
});

test('约束包：空文本返回 null，条目最多 6 条且与头部数量一致', () => {
  assert.equal(buildConstraintPack('  \n ', config()), null);
  const pack = buildConstraintPack(SOURCE, config());
  assert.ok(pack);
  assert.ok(pack!.items.length <= 6, `items=${pack!.items.length}`);
  assert.ok(pack!.noticeText.startsWith(`提示词增强：追加 ${pack!.items.length} 条边界与约束`));
  assert.equal(pack!.noticeText.split('\n').filter((line) => line.startsWith('- ')).length, pack!.items.length);
});

test('约束包：英文输入走英文边界与 original task 标签', () => {
  const pack = buildConstraintPack('build a snake game', config());
  assert.ok(pack);
  assert.equal(pack!.language, 'en');
  assert.ok(pack!.constraintText.includes('【Execution boundary】'));
  assert.ok(pack!.composedText.includes('[Original task]'));
});

test('约束路由：返回组合文本与固定详细，不回退 /preview', async () => {
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = mkdtempSync(join(tmpdir(), 'pe-constraints-'));
  const server = makeWebServer();
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(),
    version: '0.12.0',
    snapshot: () => ({ steps: 0, injected: 0, skipped: 0, repeats: 0 }),
  });

  const res = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/constraints`)!(
    makePostTo(`${PREVIEW_ROUTE_PREFIX}/constraints`, { text: SOURCE }),
    res,
  );
  const body = JSON.parse(res.out.body);
  assert.equal(body.ok, true);
  assert.equal(body.schemaVersion, 2);
  assert.equal(body.requestedTier, 'deep');
  assert.equal(body.appliedTier, 'deep');
  assert.equal(body.decision.inject, true);
  assert.equal(body.sourceText, SOURCE);
  assert.ok(body.constraintText.includes('【执行边界】'));
  assert.ok(body.composedText.includes(SOURCE));
  assert.ok(body.noticeText.startsWith('提示词增强：追加'));
  assert.ok(Array.isArray(body.items) && body.items.length > 0);
  assert.ok(body.durationMs >= 0);

  const empty = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/constraints`)!(
    makePostTo(`${PREVIEW_ROUTE_PREFIX}/constraints`, { text: '   ' }),
    empty,
  );
  assert.equal(JSON.parse(empty.out.body).error, 'empty_text');
});

test('扩写提示词：expand 段要求保留全部约束，只扩内容', () => {
  const { system, user } = buildRewriteMessages(COMPOSED, 'zh', 'expand', SOURCE, CONSTRAINT);
  assert.ok(system.includes('不得删减、放宽或替换'));
  assert.ok(system.includes('只扩写原任务的内容需求'));
  assert.ok(system.includes('目标 / 范围 / 功能 / 界面与体验 / 数据与接口 / 异常与边界 / 交付 / 验收'));
  assert.equal(user, COMPOSED, '组合文本已含约束时不得重复拼接');
});

test('扩写路由：stage=expand 用原文分类，保留约束并只调用一次模型', async () => {
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = mkdtempSync(join(tmpdir(), 'pe-expand-'));
  const server = makeWebServer();
  const calls: Array<{ system: string; user: string }> = [];
  mountPreviewRoute({
    ctx: { get: (name: string) => (name === 'webServer' ? server : undefined) },
    config: config(true),
    version: '0.12.0',
    snapshot: () => ({ steps: 0, injected: 0, skipped: 0, repeats: 0 }),
    llm: {
      complete: async (input: { system: string; user: string }) => {
        calls.push(input);
        return { text: '目标\n- 抓取竞品价格\n\n范围\n- 只处理给出的链接' };
      },
    },
  });

  const res = makeRes();
  await server.routes.get(`${PREVIEW_ROUTE_PREFIX}/rewrite`)!(
    makePostTo(`${PREVIEW_ROUTE_PREFIX}/rewrite`, {
      text: COMPOSED,
      baseText: COMPOSED,
      stage: 'expand',
      sourceText: SOURCE,
      constraintText: CONSTRAINT,
      tier: 'deep',
    }),
    res,
  );
  const body = JSON.parse(res.out.body);
  assert.equal(body.ok, true);
  assert.equal(body.stage, 'expand');
  assert.equal(body.provider, 'host-llm');
  assert.equal(body.intent, 'code_change');
  assert.equal(body.scene, 'crawler');
  assert.equal(body.tierMeta.requested, 'deep');
  assert.equal(body.tierMeta.applied, 'deep', '显式扩写不应按短输入降为 light');
  assert.deepEqual(body.tierMeta.downgrades, [], '显式扩写不应暴露无关降档原因');
  assert.equal(calls.length, 1);
  assert.ok(calls[0].system.includes('不得删减、放宽或替换'));
  assert.equal(calls[0].user, COMPOSED);
  assert.equal(
    (calls[0].user.match(/只处理下面的原任务/g) || []).length,
    1,
    '约束不应在 user 消息里重复出现',
  );
});
