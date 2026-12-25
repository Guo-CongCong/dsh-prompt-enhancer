import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHarness, SAMPLE_DEBUG, SAMPLE_WRITING } from './helpers.js';
import { buildFingerprint } from '../src/core/build-info.js';
import { PANEL_VERSION } from '../src/runtime/panel.js';
import { VERSION } from '../src/version.js';
import { MockHost } from '../src/testing/mock-host.js';
import type { HookStyle } from '../src/testing/mock-host.js';

const HOOK_STYLES: HookStyle[] = ['registerPreSubmit', 'onBeforeSubmit', 'hooks.submit', 'middleware'];

function assertNatural(text: string, original: string): void {
  assert.notEqual(text, original);
  assert.ok(text.startsWith('你是一名'), text.slice(0, 40));
  assert.ok(text.includes(original));
}

for (const style of HOOK_STYLES) {
  test(`运行时：${style} 形态可以完成一次增强`, async () => {
    const harness = createHarness({ hostOptions: { hookStyle: style } });
    try {
      const message = await harness.host.submit(SAMPLE_WRITING, { turnId: 't1' });
      assertNatural(message.text, SAMPLE_WRITING);
      assert.equal(harness.runtime.lastResult?.status, 'success');
      assert.equal(harness.runtime.capabilities.submitHook, 'alive');
    } finally {
      harness.cleanup();
    }
  });
}

test('运行时：只替换文本，保留消息其余字段', async () => {
  const harness = createHarness();
  try {
    const message = await harness.host.submit(SAMPLE_DEBUG, { sessionId: 'session-9', turnId: 't-42' });
    assert.equal(message.sessionId, 'session-9');
    assert.equal(message.turnId, 't-42');
    assert.equal(message.origin, 'user');
    assertNatural(message.text, SAMPLE_DEBUG);
  } finally {
    harness.cleanup();
  }
});

test('运行时：同一轮重复提交保持幂等', async () => {
  const harness = createHarness();
  try {
    const first = await harness.host.submit(SAMPLE_WRITING, { sessionId: 's1', turnId: 't1' });
    assertNatural(first.text, SAMPLE_WRITING);
    const second = await harness.host.submit(SAMPLE_WRITING, { sessionId: 's1', turnId: 't1' });
    assert.equal(second.text, SAMPLE_WRITING);
    assert.equal(harness.runtime.lastResult?.reasonCode, 'duplicate');
  } finally {
    harness.cleanup();
  }
});

test('运行时：重启后同一轮仍然命中持久化幂等键', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'dsh-pe-persist-'));
  try {
    const first = createHarness({ stateDir });
    const enhanced = await first.host.submit(SAMPLE_WRITING, { sessionId: 's1', turnId: 't1' });
    assertNatural(enhanced.text, SAMPLE_WRITING);
    first.runtime.dispose();

    const second = createHarness({ stateDir });
    const again = await second.host.submit(SAMPLE_WRITING, { sessionId: 's1', turnId: 't1' });
    assert.equal(again.text, SAMPLE_WRITING);
    assert.equal(second.runtime.lastResult?.reasonCode, 'duplicate');
    second.runtime.dispose();
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('运行时：多会话并发提交互不串话', async () => {
  const harness = createHarness();
  try {
    const [a, b] = await Promise.all([
      harness.host.submit(SAMPLE_WRITING, { sessionId: 'session-a', turnId: 't1' }),
      harness.host.submit(SAMPLE_DEBUG, { sessionId: 'session-b', turnId: 't1' }),
    ]);
    assertNatural(a.text, SAMPLE_WRITING);
    assertNatural(b.text, SAMPLE_DEBUG);
    assert.ok(a.text.includes('周报'));
    assert.ok(b.text.includes('订单'));

    const reverted = harness.runtime.revert('session-a');
    assert.equal(reverted?.originalText, SAMPLE_WRITING);
    assert.equal(reverted?.reverted, true);
  } finally {
    harness.cleanup();
  }
});

test('运行时：agentLoop 被替换后重新注册，且只触发一次', async () => {
  const harness = createHarness({ watchdogMs: 10 });
  try {
    await harness.host.submit(SAMPLE_WRITING, { turnId: 't1' });
    harness.host.replaceAgentLoop();
    await new Promise((resolve) => setTimeout(resolve, 40));
    const after = await harness.host.submit(SAMPLE_DEBUG, { turnId: 't2' });
    assertNatural(after.text, SAMPLE_DEBUG);
    assert.equal(harness.host.handlers.length, 1);
    assert.equal(harness.runtime.healthState.reRegistered, 1);
    assert.ok(harness.runtime.healthState.reasons.includes('loop_identity_changed'));
  } finally {
    harness.cleanup();
  }
});

test('运行时：卸载后监听全部释放，重复卸载无副作用', async () => {
  const harness = createHarness();
  try {
    await harness.host.submit(SAMPLE_WRITING, { turnId: 't1' });
    assert.equal(harness.host.handlers.length, 1);
    harness.host.unmount();
    harness.host.unmount();
    assert.equal(harness.host.handlers.length, 0);
  } finally {
    harness.cleanup();
  }
});

test('运行时：热重载十次后提交一次，只增强一次', async () => {
  const host = new MockHost({});
  const stateDir = mkdtempSync(join(tmpdir(), 'dsh-pe-reload-'));
  try {
    const { createPromptEnhancer } = await import('../src/plugin.js');
    for (let index = 0; index < 10; index += 1) {
      const runtime = createPromptEnhancer({
        ctx: host.ctx,
        cwd: process.cwd(),
        stateDir,
        layers: { profile: { defaultTier: 'standard' }, cwd: process.cwd() },
      });
      runtime.dispose();
    }
    const runtime = createPromptEnhancer({
      ctx: host.ctx,
      cwd: process.cwd(),
      stateDir,
      layers: { profile: { defaultTier: 'standard' }, cwd: process.cwd() },
    });
    assert.equal(host.handlers.length, 1);
    const message = await host.submit(SAMPLE_WRITING, { turnId: 't1' });
    assertNatural(message.text, SAMPLE_WRITING);
    assert.equal(message.text.split('你是一名').length - 1, 1);
    runtime.dispose();
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('运行时：宿主没有 effect 时判定不兼容，不注册监听', async () => {
  const harness = createHarness({ hostOptions: { withEffect: false } });
  try {
    const panel = harness.runtime.panelState();
    assert.equal(panel.health.degraded, true);
    assert.ok(panel.health.reasons.includes('effect_missing'));
    assert.equal(harness.host.handlers.length, 0);
    const message = await harness.host.submit(SAMPLE_WRITING, { turnId: 't1' });
    assert.equal(message.text, SAMPLE_WRITING);
  } finally {
    harness.cleanup();
  }
});

test('运行时：sessions 缺失时仍可增强，只失去引用挂载', async () => {
  const harness = createHarness({ hostOptions: { withSessions: false } });
  try {
    const panel = harness.runtime.panelState();
    assert.equal(panel.capabilities.sessions, false);
    assert.ok(!panel.capabilities.missingRequired.includes('sessions'));
    const message = await harness.host.submit(SAMPLE_WRITING, { turnId: 't1' });
    assertNatural(message.text, SAMPLE_WRITING);
  } finally {
    harness.cleanup();
  }
});

test('运行时：子 agent 输入默认不增强', async () => {
  const harness = createHarness();
  try {
    const message = await harness.host.submit(SAMPLE_WRITING, { turnId: 't1', origin: 'subagent' });
    assert.equal(message.text, SAMPLE_WRITING);
    assert.equal(harness.runtime.lastResult?.reasonCode, 'subagent_passthrough');
  } finally {
    harness.cleanup();
  }
});

test('运行时：无拦截点时降级为斜杠命令预览', async () => {
  const harness = createHarness({ hostOptions: { hookStyle: 'none', withCommands: true } });
  try {
    assert.equal(harness.runtime.capabilities.submitHook, 'missing');
    assert.ok(harness.runtime.healthState.reasons.includes('no_submit_hook'));
    const message = await harness.host.submit(SAMPLE_WRITING, { turnId: 't1' });
    assert.equal(message.text, SAMPLE_WRITING);

    const slash = await harness.runtime.handleSlash(`/enhance ${SAMPLE_WRITING}`);
    assert.equal(slash.handled, true);
    assert.ok(slash.output.includes('已生成增强提案'));
    assert.ok(slash.output.includes('你是一名'));
    assert.equal(harness.runtime.latestPreview()?.status, 'pending');
  } finally {
    harness.cleanup();
  }
});

test('运行时：斜杠命令只出提案，不替代用户提交', async () => {
  const harness = createHarness();
  try {
    const before = harness.host.handlers.length;
    await harness.runtime.handleSlash('/enhance 帮我写个周报');
    assert.equal(harness.host.handlers.length, before);
    assert.equal(harness.runtime.lastResult?.status, 'preview');
  } finally {
    harness.cleanup();
  }
});

test('运行时：斜杠提案可预览、采纳与放弃', async () => {
  const harness = createHarness();
  try {
    await harness.runtime.handleSlash(`/enhance ${SAMPLE_WRITING}`);
    const shown = await harness.runtime.handleSlash('/enhance show');
    assert.ok(shown.output.includes('当前提案'));

    const accepted = await harness.runtime.handleSlash('/enhance accept');
    assert.ok(accepted.output.includes('已采纳'));
    assert.ok(accepted.output.includes('你是一名'));
    assert.equal(harness.runtime.latestPreview()?.status, 'accepted');
    assert.equal(harness.runtime.acceptPreview(), undefined);

    await harness.runtime.handleSlash(`/enhance ${SAMPLE_WRITING}`);
    const rejected = await harness.runtime.handleSlash('/enhance reject');
    assert.ok(rejected.output.includes('已放弃'));
    assert.equal(harness.runtime.latestPreview()?.status, 'rejected');
  } finally {
    harness.cleanup();
  }
});

test('运行时：有面板入口时默认先出提案', async () => {
  const harness = createHarness({ hostOptions: { withPanels: true } });
  try {
    const message = await harness.host.submit(SAMPLE_WRITING, { sessionId: 's1', turnId: 't1' });
    assert.equal(message.text, SAMPLE_WRITING);
    assert.equal(harness.runtime.lastResult?.status, 'preview');
    assert.equal(harness.runtime.panelState().preview?.status, 'pending');
  } finally {
    harness.cleanup();
  }
});

test('运行时：preview 模式下提交保留原文，确认后才采用', async () => {
  const harness = createHarness({ profile: { interaction: { mode: 'preview' } } });
  try {
    const message = await harness.host.submit(SAMPLE_WRITING, { sessionId: 's1', turnId: 't1' });
    assert.equal(message.text, SAMPLE_WRITING);
    assert.equal(harness.runtime.lastResult?.status, 'preview');
    const proposal = harness.runtime.latestPreview();
    assert.ok(proposal?.enhancedText.startsWith('你是一名'));
    assert.equal(harness.runtime.panelState().preview?.status, 'pending');

    const accepted = harness.runtime.acceptPreview();
    assert.equal(accepted?.status, 'accepted');
    assert.ok(accepted?.enhancedText.includes(SAMPLE_WRITING));
    assert.equal(harness.runtime.acceptPreview(), undefined);
    assert.equal(harness.runtime.panelState().metrics.previewAccepted, 1);
  } finally {
    harness.cleanup();
  }
});

test('运行时：preview 模式可放弃提案', async () => {
  const harness = createHarness({ profile: { interaction: { mode: 'preview' } } });
  try {
    await harness.host.submit(SAMPLE_WRITING, { turnId: 't1' });
    const rejected = harness.runtime.rejectPreview();
    assert.equal(rejected?.status, 'rejected');
    assert.equal(harness.runtime.acceptPreview(), undefined);
    assert.equal(harness.runtime.panelState().preview?.status, 'rejected');
  } finally {
    harness.cleanup();
  }
});

test('运行时：回退取回原文并标记快照', async () => {
  const harness = createHarness();
  try {
    await harness.host.submit(SAMPLE_WRITING, { sessionId: 's1', turnId: 't1' });
    const reverted = harness.runtime.revert();
    assert.equal(reverted?.originalText, SAMPLE_WRITING);
    assert.equal(reverted?.reverted, true);
    assert.equal(harness.runtime.lastSnapshot()?.reverted, true);
  } finally {
    harness.cleanup();
  }
});

test('运行时：面板展示配置来源、锁定项与最近结果', async () => {
  const harness = createHarness({
    profile: { defaultTier: 'light', cloud: { enabled: true } },
    project: { cloud: { enabled: false } },
  });
  try {
    await harness.host.submit(SAMPLE_WRITING, { turnId: 't1' });
    const panel = harness.runtime.panelState();
    assert.equal(panel.version, buildFingerprint().version);
    assert.equal(PANEL_VERSION, buildFingerprint().version);
    assert.equal(panel.version, VERSION);
    assert.equal(panel.tier, 'light');
    assert.equal(panel.configSources.defaultTier, 'profile');
    assert.equal(panel.configSources.cloudEnabled, 'project');
    assert.equal(panel.session?.status, 'success');
    assert.equal(panel.preview, null);
    assert.doesNotThrow(() => JSON.stringify(panel));
  } finally {
    harness.cleanup();
  }
});

test('运行时：审计记录只有六个字段且不含正文', async () => {
  const harness = createHarness();
  try {
    await harness.host.submit(SAMPLE_WRITING, { sessionId: 's1', turnId: 't1' });
    const line = readFileSync(join(harness.stateDir, 'audit.jsonl'), 'utf8').trim().split('\n').slice(-1)[0] ?? '{}';
    const record = JSON.parse(line) as Record<string, unknown>;
    assert.deepEqual(Object.keys(record).sort(), ['changeCount', 'durationMs', 'sessionHash', 'status', 'tier', 'ts']);
    assert.ok(!line.includes('周报'));
    assert.ok(!line.includes('登录重构'));
  } finally {
    harness.cleanup();
  }
});

test('运行时：headless 输出结构化记录，无正文', async () => {
  const lines: string[] = [];
  const harness = createHarness({ profileName: 'headless', stdout: (line) => lines.push(line) });
  try {
    await harness.host.submit(SAMPLE_DEBUG, { sessionId: 'ci', turnId: 'batch-1' });
    const recordLine = lines.find((item) => item.includes('"event":"prompt_enhance"'));
    assert.ok(recordLine);
    const record = JSON.parse(recordLine!) as Record<string, unknown>;
    assert.equal(record.event, 'prompt_enhance');
    assert.equal(record.status, 'success');
    assert.equal(record.text, undefined);
  } finally {
    harness.cleanup();
  }
});

test('运行时：长材料走前置说明且正文原样', async () => {
  const harness = createHarness();
  try {
    const raw = Array.from({ length: 300 }, (_, index) => `第 ${index} 行 请求超时 错误码 500 请排查`).join('\n');
    const message = await harness.host.submit(raw, { turnId: 't1' });
    assert.ok(message.text.startsWith('请阅读下面的材料'));
    assert.ok(message.text.includes(raw));
    assert.equal(harness.runtime.lastResult?.appliedTier, 'standard');
  } finally {
    harness.cleanup();
  }
});

test('运行时：sections 风格仍可用显式标签结构', async () => {
  const harness = createHarness({ profile: { style: 'sections' } });
  try {
    const message = await harness.host.submit(SAMPLE_WRITING, { turnId: 't1' });
    assert.ok(message.text.startsWith('【任务】'));
    assert.ok(message.text.includes('【交付要求】'));
    assert.ok(message.text.includes('【约束】'));
  } finally {
    harness.cleanup();
  }
});

test('运行时：已结构化输入自动降为轻改', async () => {
  const harness = createHarness();
  try {
    const raw = '我需要一个排序函数，要求：\n1. 时间复杂度 O(n log n)\n2. 稳定排序\n3. 不修改入参\n输出格式：TypeScript 代码 + 单元测试';
    const message = await harness.host.submit(raw, { turnId: 't1' });
    assert.equal(harness.runtime.lastResult?.appliedTier, 'light');
    assert.equal(message.text, `${raw}\n\n要求：先给结论；涉及改动时说明影响范围与验证方式。`);
  } finally {
    harness.cleanup();
  }
});

test('运行时：调试类走 rewrite，云结果通过守卫并标记来源', async () => {
  const harness = createHarness({
    profile: { defaultTier: 'standard', cloud: { enabled: true }, channel: { hostModel: true } },
    llm: {
      complete: async () => ({
        text: `你是一名资深工程师。\n\n${SAMPLE_DEBUG}\n\n先给结论，再说明根因与修复方案。`,
      }),
    },
  });
  try {
    const message = await harness.host.submit(SAMPLE_DEBUG, { turnId: 't1' });
    assert.equal(harness.runtime.lastResult?.source, 'cloud');
    assert.equal(harness.runtime.lastResult?.route?.mode, 'rewrite');
    assert.ok(message.text.includes('先给结论'));
  } finally {
    harness.cleanup();
  }
});

test('运行时：敏感信息命中时禁用云增强', async () => {
  let cloudCalls = 0;
  const harness = createHarness({
    // A-65：显式授权云通道，证明即使云通道获准，敏感输入仍在插件入口直接阻断
    profile: { defaultTier: 'standard', cloud: { enabled: true }, channel: { hostModel: true } },
    llm: {
      complete: async () => {
        cloudCalls += 1;
        return { text: 'should not be used' };
      },
    },
  });
  try {
    const raw = '订单接口 500 报错，配置里是 sk-abcdefghijklmnop123456，帮我排查';
    const message = await harness.host.submit(raw, { turnId: 't1' });
    assert.equal(cloudCalls, 0);
    assert.equal(message.text, raw);
    assert.equal(harness.runtime.lastResult, undefined, '敏感拦截不得写 lastResult');
    const internals = harness.runtime as unknown as {
      store: { sessionCount: () => number; history: (id: string) => readonly unknown[] };
      idem: { size: () => number };
      previews: Map<string, unknown>;
    };
    assert.equal(internals.store.sessionCount(), 0, '敏感拦截不得写 SessionStore');
    assert.equal(internals.idem.size(), 0, '敏感拦截不得写幂等存储');
    assert.equal(internals.previews.size, 0, '敏感拦截不得生成预览');
    const direct = await harness.runtime.submit({ text: raw, sessionId: 'sensitive-check', turnId: 't2' });
    assert.equal(direct.applied, false);
    assert.equal(direct.text, raw);
    assert.equal(direct.result.status, 'skipped');
    assert.equal(direct.result.reasonCode, 'sensitive_blocked');
    assert.equal(direct.result.source, 'none');
    assert.equal(direct.result.durationMs, 0);
    assert.deepEqual(direct.result.changes, []);
    assert.deepEqual(direct.result.placeholders, []);
    assert.equal(harness.runtime.lastResult, undefined, '直接 submit 敏感拦截同样保持 lastResult 未定义');
    assert.equal(internals.store.sessionCount(), 0);
    assert.equal(internals.idem.size(), 0);
  } finally {
    harness.cleanup();
  }
});

test('运行时：预览提案带行级差异、确认项与新增字数', async () => {
  const harness = createHarness({
    profile: { defaultTier: 'standard', interaction: { mode: 'preview' } },
  });
  try {
    await harness.host.submit(SAMPLE_WRITING, { sessionId: 's1', turnId: 't1' });
    const preview = harness.runtime.panelState().preview;
    assert.ok(preview, '应生成预览提案');
    assert.ok(preview.diff.length > 0, '应计算行级差异');
    assert.ok(preview.diff.some((line) => line.op === 'add'), '应至少有一条新增行');
    assert.equal(
      preview.diff.some((line) => line.op === 'remove'),
      false,
      '写作类增强只加不减，原文行不应被标记删除',
    );
    assert.ok(preview.addedChars > 0);
    assert.ok(preview.review.length > 0, '应列出需要确认的默认假设或缺口');
    assert.ok(preview.review.some((item) => item.startsWith('默认假设') || item.startsWith('待补充')));
  } finally {
    harness.cleanup();
  }
});

test('运行时：auto 模式也给出确认项，needsReview 可从结果读取', async () => {
  const harness = createHarness({
    profile: { defaultTier: 'standard', interaction: { mode: 'auto' } },
  });
  try {
    await harness.host.submit(SAMPLE_WRITING, { turnId: 't1' });
    const result = harness.runtime.lastResult;
    assert.equal(result?.status, 'success');
    assert.equal(result?.needsReview, true);
    assert.ok((result?.review ?? []).length > 0);
  } finally {
    harness.cleanup();
  }
});

test('运行时：云端引入原文没有的场景词时，进入确认项但不阻断', async () => {
  const harness = createHarness({
    profile: { defaultTier: 'standard', cloud: { enabled: true }, channel: { hostModel: true }, interaction: { mode: 'auto' } },
    llm: {
      complete: async () => ({
        text: `你是一名资深工程师。\n\n${SAMPLE_DEBUG}\n\n请结合线上日志与灰度记录给出结论。`,
      }),
    },
  });
  try {
    const message = await harness.host.submit(SAMPLE_DEBUG, { turnId: 't1' });
    const result = harness.runtime.lastResult;
    assert.equal(result?.source, 'cloud');
    assert.ok((result?.review ?? []).some((item) => item.includes('线上')), '应把新增场景词列入确认项');
    assert.ok(message.text.includes('线上'), '软信号不应阻断输出');
  } finally {
    harness.cleanup();
  }
});
