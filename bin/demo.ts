import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createPromptEnhancer } from '../src/plugin.js';
import { runPipeline } from '../src/core/pipeline.js';
import type { EnhanceResult } from '../src/types.js';
import { MockHost, testConfig } from '../src/testing/mock-host.js';

const STATE_DIR = join(process.cwd(), '.demo-state');
const DEMO_CWD = process.cwd();

const SAMPLES: Array<{ title: string; text: string; note: string }> = [
  {
    title: '周报',
    text: '帮我写个周报，这周做了登录重构和修了3个bug',
    note: '写作类：补技术负责人角色，读者与篇幅给默认假设而不是占位符',
  },
  {
    title: '报错排查',
    text: '订单接口 500 了，日志里是 Cannot read properties of undefined，帮我看看怎么修',
    note: '调试类：要求最小复现与验证方式，缺环境版本时才留待补充',
  },
  {
    title: '竞品调研',
    text: '帮我调研一下国内 AI 笔记类产品的竞品情况',
    note: '调研类：补范围与用途假设，保留选型视角',
  },
  {
    title: '闲聊',
    text: '在吗',
    note: '闲聊直接透传，不做结构化',
  },
  {
    title: '已结构化输入',
    text: '我需要一个排序函数，要求：\n1. 时间复杂度 O(n log n)\n2. 稳定排序\n3. 不修改入参\n输出格式：TypeScript 代码 + 单元测试',
    note: '已含编号与格式要求，自动降为轻改，只追加一条约束',
  },
  {
    title: '翻译',
    text: '把下面这段英文翻译成中文：The quick brown fox jumps over the lazy dog.',
    note: '翻译类：目标语言已明确，因此不再追问',
  },
];

const SAMPLE_CLOUD = '订单接口 500 了，日志里是 Cannot read properties of undefined，帮我看看怎么修';

const NEUTRAL: EnhanceResult = {
  status: 'skipped',
  appliedTier: 'standard',
  changes: [],
  placeholders: [],
  guard: {
    intentCoverage: 1,
    missingSlots: [],
    newFacts: [],
    lengthRatio: 1,
    pasteSafe: true,
    passed: true,
    failures: [],
    softFindings: [],
  },
  source: 'none',
  durationMs: 0,
  reasonCode: 'internal_error',
};

function line(char = '─', length = 72): string {
  return char.repeat(length);
}

function indent(text: string): string {
  return text
    .split('\n')
    .map((item) => `  ${item}`)
    .join('\n');
}

function printResult(title: string, note: string, original: string, enhanced: string, result: EnhanceResult): void {
  console.log(`\n${line()}`);
  console.log(`# ${title}  ·  ${note}`);
  console.log(line());
  console.log('原文：');
  console.log(indent(original));
  if (result.status === 'success') {
    console.log(`增强后（${result.appliedTier} 档，${result.source}，${result.durationMs}ms，改动 ${result.changes.length} 项）：`);
    console.log(indent(enhanced));
    if (result.placeholders.length > 0) {
      console.log(`待补充：${result.placeholders.map((item) => item.prompt).join('、')}`);
    }
  } else {
    console.log(`未增强（${result.status} / ${result.reasonCode ?? 'unknown'}），按原文提交。`);
  }
}

async function main(): Promise<void> {
  rmSync(STATE_DIR, { recursive: true, force: true });
  mkdirSync(STATE_DIR, { recursive: true });

  console.log('dsh 提示词增强插件 · 本地演示');
  console.log(`宿主：MockHost（接口形状与 host/contract.ts 一致）  状态目录：${STATE_DIR}`);

  const host = new MockHost({ withTools: true, withCommands: true, withPanels: true, withSystemPrompt: true });
  const runtime = createPromptEnhancer({
    ctx: host.ctx,
    cwd: DEMO_CWD,
    stateDir: STATE_DIR,
    layers: {
      profile: { defaultTier: 'standard', interaction: { mode: 'auto' } },
      project: { limits: { maxInputChars: 8000 } },
      cwd: DEMO_CWD,
    },
  });

  const mounted = runtime.panelState();
  console.log(`挂载：hook=${mounted.capabilities.submitHook} degraded=${mounted.health.degraded} reasons=${JSON.stringify(mounted.health.reasons)}`);

  for (const [index, sample] of SAMPLES.entries()) {
    const message = await host.submit(sample.text, { sessionId: 'demo-session', turnId: `turn-${index + 1}` });
    printResult(sample.title, sample.note, sample.text, message.text, runtime.lastResult ?? NEUTRAL);
  }

  console.log(`\n${line()}`);
  console.log('# 混合策略（模拟云端）');
  console.log(line());
  const rewriteHost = new MockHost({
    withLlm: true,
    llmResponse: `你是一名资深后端工程师。\n\n${SAMPLE_CLOUD}\n\n先给结论，再说明根因与修复方案；给出最小复现路径与验证方式。`,
  });
  const rewriteRuntime = createPromptEnhancer({
    ctx: rewriteHost.ctx,
    cwd: DEMO_CWD,
    stateDir: join(STATE_DIR, 'cloud-rewrite'),
    layers: {
      profile: { defaultTier: 'standard', interaction: { mode: 'auto' }, cloud: { enabled: true, mode: 'rewrite', retry: 0 } },
      cwd: DEMO_CWD,
    },
    llm: rewriteHost.ctx.get('llm'),
  });
  await rewriteHost.submit(SAMPLE_CLOUD, { sessionId: 'cloud', turnId: 'c1' });
  console.log(
    `全文改写：source=${rewriteRuntime.lastResult?.source} attempts=${rewriteRuntime.lastResult?.cloudAttempts} fallback=${rewriteRuntime.panelState().metrics.cloudFallbacks}`,
  );
  rewriteRuntime.dispose();

  const slotsHost = new MockHost({
    withLlm: true,
    llmResponse: JSON.stringify({
      role: '资深后端工程师',
      requirements: ['先给结论，再说明根因与修复方案', '给出最小复现路径与验证方式'],
      assumptions: ['运行环境按当前项目配置处理'],
      missing: ['完整报错'],
    }),
  });
  const slotsRuntime = createPromptEnhancer({
    ctx: slotsHost.ctx,
    cwd: DEMO_CWD,
    stateDir: join(STATE_DIR, 'cloud-slots'),
    layers: {
      profile: { defaultTier: 'standard', interaction: { mode: 'auto' }, cloud: { enabled: true, mode: 'slots', retry: 0 } },
      cwd: DEMO_CWD,
    },
    llm: slotsHost.ctx.get('llm'),
  });
  const slotsMessage = await slotsHost.submit(SAMPLE_CLOUD, { sessionId: 'slots', turnId: 's1' });
  console.log(`槽位装配：source=${slotsRuntime.lastResult?.source} 改动=${slotsRuntime.lastResult?.changes.length}`);
  console.log(indent(slotsMessage.text.split('\n').slice(0, 5).join('\n')));
  slotsRuntime.dispose();

  console.log(`\n${line()}`);
  console.log('# 意图路由（auto：按意图选 rewrite / slots / local）');
  console.log(line());
  const routeHost = new MockHost({});
  const routeRuntime = createPromptEnhancer({
    ctx: routeHost.ctx,
    cwd: DEMO_CWD,
    stateDir: join(STATE_DIR, 'route'),
    layers: { profile: { defaultTier: 'standard', interaction: { mode: 'auto' }, cloud: { enabled: true } }, cwd: DEMO_CWD },
  });
  // 用真实长度的输入：太短的句子会被 short_input 降为轻改，看不出路由差异
  const routing = [
    ['订单接口 500 了，日志里是 Cannot read properties of undefined', 'debug'],
    ['给用户列表接口加分页，每页 20 条，保持现有返回结构', 'change'],
    ['帮我写一份本周周报，这周做了登录重构和修复了三个缺陷', 'writing'],
    ['调研向量数据库选型，用于 5000 万 chunk 的 RAG 检索', 'research'],
    ['解释一下 CAP 定理，以及它和 BASE 的区别', 'qa'],
  ] as const;
  for (const [text, label] of routing) {
    // 没有 llm 时云端不可用，这里只看路由决策本身
    const outcome = await routeRuntime.submit({ text, sessionId: 'route', turnId: `r-${label}` });
    const route = outcome.result.route;
    console.log(
      `  ${label.padEnd(9, ' ')} ${String(route?.intent).padEnd(12, ' ')} -> ${String(route?.mode).padEnd(8, ' ')} (${route?.reason})`,
    );
  }
  routeRuntime.dispose();

  console.log(`\n${line()}`);
  console.log('# 预览确认（preview 模式）');
  console.log(line());
  const previewHost = new MockHost({});
  const previewRuntime = createPromptEnhancer({
    ctx: previewHost.ctx,
    cwd: DEMO_CWD,
    stateDir: join(STATE_DIR, 'preview'),
    layers: { profile: { defaultTier: 'standard', interaction: { mode: 'preview' } }, cwd: DEMO_CWD },
  });
  const previewSubmit = await previewHost.submit(SAMPLES[0]!.text, { sessionId: 'preview', turnId: 'p1' });
  console.log(`提交后文本是否被替换：${previewSubmit.text === SAMPLES[0]!.text ? '否（保留原文）' : '是（异常）'}`);
  const proposal = previewRuntime.latestPreview();
  console.log(`提案首行：${proposal?.enhancedText.split('\n')[0] ?? '（无）'}`);
  console.log(`提案状态：${proposal?.status}  改动项：${proposal?.changes.length ?? 0}  新增 ${proposal?.addedChars ?? 0} 字`);
  console.log('差异（前 8 行，+ 为新增、- 为删除）：');
  console.log(indent((proposal?.diff ?? []).slice(0, 8).map((d) => `${d.op === 'add' ? '+' : d.op === 'remove' ? '-' : ' '} ${d.text || '·'}`).join('\n')));
  console.log(`需要确认：${proposal?.review.length ? '' : '（无）'}`);
  if (proposal?.review.length) console.log(indent(proposal.review.map((item) => `- ${item}`).join('\n')));
  const acceptedPreview = previewRuntime.acceptPreview();
  console.log(`确认后状态：${acceptedPreview?.status}；返回文本由用户自行提交，插件不自动发送。`);
  previewRuntime.dispose();

  console.log(`\n${line()}`);
  console.log('# 安全阀与降级');
  console.log(line());

  // 1. 幂等：同一会话同一轮重复提交
  await host.submit(SAMPLES[0]!.text, { sessionId: 'demo-session', turnId: 'turn-1' });
  console.log(
    `同一轮重复提交：status=${runtime.lastResult?.status} reason=${runtime.lastResult?.reasonCode}（文本未再次改写）`,
  );

  // 2. 守卫拦截“编造数字”的增强结果
  const fabricated = await runPipeline(
    {
      requestId: 'demo-guard',
      sessionId: 'demo-session',
      turnId: 'guard-1',
      rawText: '帮我优化一下注册转化率',
      tier: 'standard',
      policy: { cloudAllowed: false, projectDisabled: false, sensitiveHit: false, subagent: false },
    },
    {
      config: testConfig({ defaultTier: 'standard' }),
      engine: {
        local: () => ({
          text: '【任务】\n帮我优化一下注册转化率\n\n【交付要求】\n- 目标：把转化率提升到 30%',
          skeleton: '',
          changes: [],
          placeholders: [],
          source: 'local',
        }),
      },
    },
  );
  console.log(
    `守卫拦截编造事实：status=${fabricated.status} reason=${fabricated.reasonCode} newFacts=${JSON.stringify(fabricated.guard.newFacts)} enhancedText=${fabricated.enhancedText ?? '（已回滚）'}`,
  );

  // 3. 宿主没有提交前拦截点：降级为斜杠命令
  const fallbackHost = new MockHost({ hookStyle: 'none', withCommands: true });
  const fallbackRuntime = createPromptEnhancer({
    ctx: fallbackHost.ctx,
    cwd: DEMO_CWD,
    stateDir: join(STATE_DIR, 'fallback'),
    layers: { profile: { defaultTier: 'standard' }, cwd: DEMO_CWD },
  });
  const passthrough = await fallbackHost.submit('帮我写个周报', { sessionId: 's2', turnId: 't1' });
  const slash = await fallbackRuntime.handleSlash('/enhance 帮我写个周报，面向团队，300 字以内');
  console.log(
    `无拦截点：submitHook=${fallbackRuntime.panelState().capabilities.submitHook} 自动增强=${passthrough.text === '帮我写个周报' ? '未发生（原文放行）' : '异常'}`,
  );
  console.log('斜杠命令输出：');
  console.log(indent(slash.output));
  const acceptedSlash = await fallbackRuntime.handleSlash('/enhance accept');
  console.log('采纳输出：');
  console.log(indent(acceptedSlash.output.split('\n').slice(0, 5).join('\n')));

  // 4. headless：结构化记录，无正文
  const headlessLines: string[] = [];
  const headlessHost = new MockHost({});
  const headlessRuntime = createPromptEnhancer({
    ctx: headlessHost.ctx,
    cwd: DEMO_CWD,
    stateDir: join(STATE_DIR, 'headless'),
    profile: 'headless',
    layers: { profile: { defaultTier: 'light' }, cwd: DEMO_CWD },
    stdout: (text) => headlessLines.push(text),
  });
  await headlessHost.submit('把这段英文翻译成中文：hello world', { sessionId: 'ci', turnId: 'batch-1' });
  console.log(`headless 记录：${headlessLines.filter((item) => item.includes('prompt_enhance')).slice(-1)[0] ?? '（无）'}`);

  // 5. 审计文件不含正文
  const auditPath = join(STATE_DIR, 'audit.jsonl');
  const audit = readFileSync(auditPath, 'utf8').trim().split('\n').slice(-1)[0] ?? '{}';
  const leaked = SAMPLES.some((sample) => audit.includes(sample.text.slice(0, 8)));
  console.log(`审计记录字段：${Object.keys(JSON.parse(audit)).join(',')}；是否包含正文片段：${leaked ? '是（异常）' : '否'}`);

  const panel = runtime.panelState();
  console.log(
    `面板：enabled=${panel.enabled} tier=${panel.tier} 来源=${JSON.stringify(panel.configSources)} 最近一轮=${panel.session?.status ?? 'none'}`,
  );

  runtime.dispose();
  fallbackRuntime.dispose();
  headlessRuntime.dispose();

  console.log(`\n演示完成。状态目录：${STATE_DIR}`);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
