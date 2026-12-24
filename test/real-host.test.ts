import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPromptEnhancer } from '../src/plugin.js';
import { buildFingerprint } from '../src/core/build-info.js';
import { mountRealHost } from '../src/host/real-host.js';

interface RegisteredCommand {
  name: string;
  description: string;
  handler: (invocation: Record<string, unknown>) => Promise<{ kind: string; text?: string }>;
}

function makeRuntime(mode: 'auto' | 'preview' | 'inject' = 'auto', extra: Record<string, unknown> = {}) {
  return createPromptEnhancer({
    ctx: {},
    cwd: process.cwd(),
    stateDir: mkdtempSync(join(tmpdir(), 'pe-realhost-')),
    bindAbstractHost: false,
    layers: { profile: { defaultTier: 'standard', interaction: { mode }, ...extra } },
    telemetry: { enabled: false },
  } as never);
}

/** 模拟 dsh 真实上下文：只有 ctx.get('commands') 与 ctx.on，没有属性代理 */
function makeHost() {
  const commands = new Map<string, RegisteredCommand>();
  let listener: ((...args: unknown[]) => Promise<unknown>) | null = null;
  const ctx = {
    get(name: string) {
      if (name === 'commands') {
        return {
          register(definition: RegisteredCommand) {
            commands.set(definition.name, definition);
            return () => commands.delete(definition.name);
          },
        };
      }
      return undefined;
    },
    on(event: string, fn: (...args: unknown[]) => Promise<unknown>) {
      if (event === 'agent/pre-step') listener = fn;
      return () => {
        listener = null;
      };
    },
  };
  return { ctx, commands, getListener: () => listener };
}

const WRITING = '帮我写个周报，这周做了登录重构和修了3个bug';
const DEBUG_CASE = '订单接口 500 了，日志里是 Cannot read properties of undefined，帮我看看怎么修';
/** 12 个字符、general_qa、会被降为轻改档 */
const LIGHT_CASE = '这个方案怎么样，值得做吗';

/** 只保留事件通道的最小宿主：用于观测 inject 行为 */
function makeInjectHarness() {
  const listeners = new Map<string, (...args: unknown[]) => unknown>();
  const injected: unknown[] = [];
  const ctx = {
    get: (name: string) => (name === 'commands' ? { register: () => () => {} } : undefined),
    on: (event: string, fn: (...args: unknown[]) => unknown) => {
      listeners.set(event, fn);
      return () => listeners.delete(event);
    },
  };
  const push = (agent: { inject: (message: unknown) => void }, id: string, text: string): void => {
    listeners.get('agent/inbox/inserted')!({
      agent,
      message: { id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
    });
  };
  return { ctx, listeners, injected, push };
}

test('真实宿主：通过 ctx.get 拿到 commands 并注册斜杠命令', async () => {
  const host = makeHost();
  const runtime = makeRuntime();
  const probeDir = mkdtempSync(join(tmpdir(), 'pe-realhost-probe-'));
  try {
    const report = mountRealHost({ ctx: host.ctx, runtime, config: runtime.resolvedConfig, log: () => {}, probeDir });
    assert.equal(report.command, true, JSON.stringify(report));
    assert.equal(report.preStep, true, JSON.stringify(report));
    assert.ok(host.commands.has('enhance'));

    const handler = host.commands.get('enhance')!.handler;
    const result = await handler({ rawInput: WRITING, commandId: 'c1' });
    assert.equal(result.kind, 'success');
    assert.ok(result.text && result.text.includes('周报'));

    const build = buildFingerprint();
    const beforeMetrics = structuredClone(runtime.panelState().metrics);
    const beforeLastResult = structuredClone(runtime.lastResult);
    const beforeSnapshot = structuredClone(runtime.lastSnapshot());
    const originalSubmit = runtime.submit;
    let submitCalls = 0;
    runtime.submit = async (input) => {
      submitCalls += 1;
      return originalSubmit.call(runtime, input);
    };
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error('empty slash command must not fetch');
    }) as unknown as typeof fetch;
    let state: { kind: string; text?: string };
    try {
      state = await handler({ rawInput: '', commandId: 'c2' });
    } finally {
      globalThis.fetch = originalFetch;
      runtime.submit = originalSubmit;
    }
    assert.equal(state.kind, 'success');
    assert.ok(state.text && state.text.includes('/enhance'));
    assert.ok(state.text && state.text.includes(build.version));
    assert.ok(state.text && state.text.includes(build.buildVersion));
    assert.equal(state.text?.includes('0.1.0'), false);
    assert.equal(submitCalls, 0, '空命令不应进入模型调用链路');
    assert.equal(fetchCalls, 0, '空命令不应发起外连');
    assert.deepEqual(runtime.panelState().metrics, beforeMetrics);
    assert.deepEqual(runtime.lastResult, beforeLastResult);
    assert.deepEqual(runtime.lastSnapshot(), beforeSnapshot);
    const mount = JSON.parse(readFileSync(join(probeDir, 'mount.json'), 'utf8')) as Record<string, unknown>;
    assert.equal(mount.version, build.version);
    assert.equal(mount.buildVersion, build.buildVersion);
  } finally {
    runtime.dispose();
    rmSync(probeDir, { recursive: true, force: true });
  }
});

test('真实宿主：pre-step 在 auto 模式下替换用户文本，且只替换一次', async () => {
  const host = makeHost();
  const runtime = makeRuntime('auto');
  try {
    mountRealHost({ ctx: host.ctx, runtime, config: runtime.resolvedConfig, log: () => {} });
    const listener = host.getListener();
    assert.ok(listener, 'pre-step 监听器应已挂载');

    const message = {
      id: 'm1',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: DEBUG_CASE }],
    };
    const decision = (await listener!(
      { messages: [message], turn: 1, step: 0 },
      async () => ({ kind: 'enter', messages: [message] }),
    )) as { kind: string; messages: Array<{ content: Array<{ text?: string }> }> };

    assert.equal(decision.kind, 'enter');
    assert.notEqual(decision.messages[0]!.content[0]!.text, DEBUG_CASE);

    // 同一消息第二次进入不再叠加
    const again = (await listener!(
      { messages: decision.messages, turn: 1, step: 1 },
      async () => ({ kind: 'enter', messages: decision.messages }),
    )) as typeof decision;
    assert.equal(again.messages[0]!.content[0]!.text, decision.messages[0]!.content[0]!.text);
  } finally {
    runtime.dispose();
  }
});

test('真实宿主：preview 模式不改写提交内容', async () => {
  const host = makeHost();
  const runtime = makeRuntime('preview');
  try {
    mountRealHost({ ctx: host.ctx, runtime, config: runtime.resolvedConfig, log: () => {} });
    const listener = host.getListener()!;
    const message = {
      id: 'm2',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: WRITING }],
    };
    const decision = (await listener(
      { messages: [message], turn: 1, step: 0 },
      async () => ({ kind: 'enter', messages: [message] }),
    )) as { messages: Array<{ content: Array<{ text?: string }> }> };
    assert.equal(decision.messages[0]!.content[0]!.text, WRITING);
  } finally {
    runtime.dispose();
  }
});

test('真实宿主：非用户消息与工具结果不动', async () => {
  const host = makeHost();
  const runtime = makeRuntime('auto');
  try {
    mountRealHost({ ctx: host.ctx, runtime, config: runtime.resolvedConfig, log: () => {} });
    const listener = host.getListener()!;
    const toolMessage = {
      id: 'm3',
      role: 'tool',
      source: { kind: 'tool' },
      content: [{ type: 'text', text: 'Error: boom' }],
    };
    const decision = (await listener(
      { messages: [toolMessage], turn: 1, step: 0 },
      async () => ({ kind: 'enter', messages: [toolMessage] }),
    )) as { messages: Array<{ content: Array<{ text?: string }> }> };
    assert.equal(decision.messages[0]!.content[0]!.text, 'Error: boom');
  } finally {
    runtime.dispose();
  }
});

test('真实宿主：下一层返回 reject 时不做任何改写', async () => {
  const host = makeHost();
  const runtime = makeRuntime('auto');
  try {
    mountRealHost({ ctx: host.ctx, runtime, config: runtime.resolvedConfig, log: () => {} });
    const listener = host.getListener()!;
    const decision = await listener({ messages: [], turn: 1, step: 0 }, async () => ({ kind: 'reject' }));
    assert.deepEqual(decision, { kind: 'reject' });
  } finally {
    runtime.dispose();
  }
});

test('真实宿主：inject 模式不改写用户消息，只注入一条 notice', async () => {
  const runtime = makeRuntime('inject');
  try {
    const harness = makeInjectHarness();
    mountRealHost({ ctx: harness.ctx as never, runtime, config: runtime.resolvedConfig, log: () => {} });

    const inserted = harness.listeners.get('agent/inbox/inserted');
    const preStep = harness.listeners.get('agent/pre-step');
    assert.ok(inserted, 'inject 模式应监听 agent/inbox/inserted');
    assert.ok(preStep);

    const message = {
      id: 'm-inject-1',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: DEBUG_CASE }],
    };
    harness.push({ inject: (m: unknown) => harness.injected.push(m) }, 'm-inject-1', DEBUG_CASE);

    assert.equal(harness.injected.length, 1, '应注入一条 notice');
    const notice = harness.injected[0] as {
      role: string;
      content: Array<{ text: string }>;
      source: { kind: string; form: string; summary: string };
    };
    assert.equal(notice.role, 'user');
    assert.equal(notice.source.kind, 'prompt-enhancer');
    assert.equal(notice.source.form, 'notice');
    assert.ok(notice.source.summary.length > 0);
    assert.ok(notice.content[0]!.text.length > 0);
    assert.ok(Object.isFrozen(notice), 'notice 应与官方消息一样不可变');
    // 增量约束不应复述原文
    assert.equal(notice.content[0]!.text.includes(DEBUG_CASE), false);

    // pre-step：inject 模式必须原样放行
    const decision = { kind: 'enter', messages: [message] };
    const passed = await preStep({ messages: [message], turn: 1, step: 0 }, async () => decision);
    assert.deepEqual(passed, decision, 'inject 模式不得改写 admitted 批次');
  } finally {
    runtime.dispose();
  }
});

test('真实宿主：相同内容重复提交不再叠加第二条 notice，换会话仍正常注入', async () => {
  const runtime = makeRuntime('inject');
  try {
    const harness = makeInjectHarness();
    mountRealHost({ ctx: harness.ctx as never, runtime, config: runtime.resolvedConfig, log: () => {} });

    const agent = { inject: (m: unknown) => harness.injected.push(m) };
    harness.push(agent, 'm-dup-1', DEBUG_CASE);
    // 新 id、同内容：模拟客户端重试或用户连发
    harness.push(agent, 'm-dup-2', DEBUG_CASE);
    assert.equal(harness.injected.length, 1, '同内容在同会话内只注入一次');

    // 新 agent = 新会话：同样的文本仍应正常增强
    const otherSession = { inject: (m: unknown) => harness.injected.push(m) };
    harness.push(otherSession, 'm-dup-3', DEBUG_CASE);
    assert.equal(harness.injected.length, 2, '去重作用域必须按会话隔离');
  } finally {
    runtime.dispose();
  }
});

test('真实宿主：默认覆盖口径下轻改档不注入', async () => {
  const runtime = makeRuntime('inject');
  try {
    const harness = makeInjectHarness();
    mountRealHost({ ctx: harness.ctx as never, runtime, config: runtime.resolvedConfig, log: () => {} });
    harness.push({ inject: (m: unknown) => harness.injected.push(m) }, 'm-light-1', LIGHT_CASE);
    assert.equal(harness.injected.length, 0, '默认 standard 口径与 0.2.x 一致');
  } finally {
    runtime.dispose();
  }
});

test('真实宿主：coverage=all 时轻改档补一句最小约束', async () => {
  const runtime = makeRuntime('inject', { inject: { coverage: 'all' } });
  try {
    const harness = makeInjectHarness();
    mountRealHost({ ctx: harness.ctx as never, runtime, config: runtime.resolvedConfig, log: () => {} });
    harness.push({ inject: (m: unknown) => harness.injected.push(m) }, 'm-light-2', LIGHT_CASE);

    assert.equal(harness.injected.length, 1);
    const notice = harness.injected[0] as { content: Array<{ text: string }>; source: { summary: string } };
    assert.ok(notice.content[0]!.text.includes('先给结论'));
    assert.ok(notice.source.summary.includes('light'), '摘要要能区分档位，便于回放排查');
  } finally {
    runtime.dispose();
  }
});
