import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPromptEnhancer } from '../src/plugin.js';
import { mountRealHost } from '../src/host/real-host.js';
import { SAMPLE_WRITING } from './helpers.js';

interface EventHost {
  ctx: any;
  listeners: Map<string, (...args: any[]) => any>;
  commands: Map<string, unknown>;
}

function makeEventHost(): EventHost {
  const listeners = new Map<string, (...args: any[]) => any>();
  const commands = new Map<string, unknown>();
  const ctx = {
    get(name: string) {
      if (name === 'commands') {
        return {
          register(definition: { name: string }) {
            commands.set(definition.name, definition);
            return () => commands.delete(definition.name);
          },
        };
      }
      return undefined;
    },
    on(event: string, fn: (...args: any[]) => any) {
      listeners.set(event, fn);
      return () => listeners.delete(event);
    },
  };
  return { ctx, listeners, commands };
}

interface InjectEnv {
  dir: string;
  host: EventHost;
  runtime: ReturnType<typeof createPromptEnhancer>;
  config: ReturnType<typeof createPromptEnhancer>['resolvedConfig'];
  logs: string[];
  dispose: () => void;
}

function mountInjectEnv(label: string): InjectEnv {
  const dir = mkdtempSync(join(tmpdir(), `pe-c02-${label}-`));
  const host = makeEventHost();
  const logs: string[] = [];
  const runtime = createPromptEnhancer({
    ctx: host.ctx as never,
    cwd: process.cwd(),
    stateDir: dir,
    bindAbstractHost: false,
    logger: { info: (line: string) => logs.push(line) } as never,
    layers: { profile: { interaction: { mode: 'auto' }, cloud: { enabled: true }, channel: { hostModel: true } } },
  });
  const config = runtime.resolvedConfig;
  mountRealHost({ ctx: host.ctx as never, runtime, config, log: (line: string) => logs.push(line) });
  return {
    dir,
    host,
    runtime,
    config,
    logs,
    dispose: () => {
      runtime.dispose();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function userMessage(id: string, text: string): any {
  return { id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] };
}

function makeAgent(injected: unknown[]) {
  return { inject: (notice: unknown) => injected.push(notice) };
}

function pushInbox(env: InjectEnv, options: {
  id?: string;
  text?: string;
  message?: any;
  sessionId?: string;
  agent?: { inject: (notice: unknown) => void };
}): unknown {
  const listener = env.host.listeners.get('agent/inbox/inserted');
  assert.ok(listener, 'agent/inbox/inserted 监听应存在');
  return listener.call(env.host.ctx, {
    sessionId: options.sessionId ?? 'sess-a',
    agent: options.agent ?? makeAgent([]),
    message: options.message ?? userMessage(options.id ?? 'msg-1', options.text ?? SAMPLE_WRITING),
  });
}

test('C02 非 inject 挂载后响应模式/开关实时变化；拒绝不消费去重、不注入', () => {
  const env = mountInjectEnv('live');
  try {
    assert.ok(env.host.listeners.get('agent/inbox/inserted'), 'auto 模式挂载也应注册 inbox 监听');
    const injected: unknown[] = [];
    const agent = makeAgent(injected);
    const message = userMessage('live-1', SAMPLE_WRITING);

    // 挂载时 auto：即使监听存在也不注入
    assert.equal(pushInbox(env, { sessionId: 'sess-a', agent, message }), undefined);
    assert.equal(injected.length, 0, 'auto 模式不得注入');

    // 实时切到 inject 后立即生效
    env.config.values.interactionMode = 'inject';
    assert.equal(pushInbox(env, { sessionId: 'sess-a', agent, message }), undefined);
    assert.equal(injected.length, 1, '切到 inject 后应注入一条 notice');
    const notice = injected[0] as { role?: string; source?: { kind?: string; form?: string } };
    assert.equal(notice.source?.kind, 'prompt-enhancer');
    assert.equal(notice.source?.form, 'notice');

    // 拒绝态不注入、也不消费同编号/同内容的去重键
    env.runtime.setEnabled(false);
    pushInbox(env, { sessionId: 'sess-b', agent, message: userMessage('deny-1', SAMPLE_WRITING) });
    assert.equal(injected.length, 1, '关闭态不得注入');
    assert.ok(env.logs.some((line) => line.includes('access denied entry=inject reason=runtime_off')));
    env.runtime.setEnabled(true);
    pushInbox(env, { sessionId: 'sess-b', agent, message: userMessage('deny-1', SAMPLE_WRITING) });
    assert.equal(injected.length, 2, '恢复后同一消息应可注入，证明拒绝态未消费去重键');

    // 切回 auto 后立即停止注入
    env.config.values.interactionMode = 'auto';
    pushInbox(env, { sessionId: 'sess-c', agent, message: userMessage('mode-back', SAMPLE_WRITING) });
    assert.equal(injected.length, 2, '切回 auto 后不再注入');
    env.config.values.interactionMode = 'inject';
    pushInbox(env, { sessionId: 'sess-c', agent, message: userMessage('mode-back', SAMPLE_WRITING) });
    assert.equal(injected.length, 3, '再次切到 inject 后同一消息可注入');
  } finally {
    env.dispose();
  }
});

test('C02 回调同步完成：同步阶段 0 网络、0 writeFileSync/mkdirSync；统计异步合并落盘', async () => {
  const env = mountInjectEnv('sync');
  const originalFetch = globalThis.fetch;
  const originalWrite = fs.writeFileSync;
  const originalMkdir = fs.mkdirSync;
  let fetchCalls = 0;
  let syncWrites = 0;
  let asyncWrites = 0;
  let syncing = true;
  const wrappedWrite = ((...args: Parameters<typeof fs.writeFileSync>) => {
    if (syncing) syncWrites += 1;
    else asyncWrites += 1;
    return originalWrite.apply(fs, args);
  }) as typeof fs.writeFileSync;
  const wrappedMkdir = ((...args: Parameters<typeof fs.mkdirSync>) => {
    if (syncing) syncWrites += 1;
    return originalMkdir.apply(fs, args);
  }) as typeof fs.mkdirSync;
  try {
    env.config.values.interactionMode = 'inject';
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error('不该发起网络请求');
    }) as unknown as typeof fetch;
    (fs as any).writeFileSync = wrappedWrite;
    (fs as any).mkdirSync = wrappedMkdir;
    syncBuiltinESMExports();

    const injected: unknown[] = [];
    const result = pushInbox(env, {
      sessionId: 'sync-sess',
      agent: makeAgent(injected),
      message: userMessage('sync-1', SAMPLE_WRITING),
    });
    assert.equal(result, undefined, 'inbox 回调必须同步完成');
    assert.equal(injected.length, 1, '注入应已完成');
    assert.equal(fetchCalls, 0, '回调同步阶段 0 网络');
    assert.equal(syncWrites, 0, '回调同步阶段 0 同步写盘（writeFileSync/mkdirSync）');

    syncing = false;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.ok(asyncWrites >= 1, '统计应在后续宏任务异步合并落盘');
  } finally {
    globalThis.fetch = originalFetch;
    (fs as any).writeFileSync = originalWrite;
    (fs as any).mkdirSync = originalMkdir;
    syncBuiltinESMExports();
    env.dispose();
  }
});

test('C02 同编号最多 1 条；换编号同内容仍受内容级去重；会话隔离；非法输入不消费键', () => {
  const env = mountInjectEnv('dedup');
  try {
    env.config.values.interactionMode = 'inject';
    const injected: unknown[] = [];
    const agent = makeAgent(injected);
    const session = 'dedup-a';

    pushInbox(env, { sessionId: session, agent, message: userMessage('id-1', SAMPLE_WRITING) });
    assert.equal(injected.length, 1);
    pushInbox(env, { sessionId: session, agent, message: userMessage('id-1', '帮我写一份完全不同的周报内容，包含测试与上线安排') });
    assert.equal(injected.length, 1, '同编号最多注入 1 条');
    pushInbox(env, { sessionId: session, agent, message: userMessage('id-2', SAMPLE_WRITING) });
    assert.equal(injected.length, 1, '换编号同内容仍被内容级去重');
    pushInbox(env, { sessionId: session, agent, message: userMessage('id-3', `${SAMPLE_WRITING}\n`) });
    assert.equal(injected.length, 1, '空白差异归一后同内容仍被去重');

    pushInbox(env, { sessionId: 'dedup-b', agent, message: userMessage('id-1', SAMPLE_WRITING) });
    assert.equal(injected.length, 2, '不同会话同编号同内容互不污染');

    // 非用户 / 空白 / 敏感 / 超长：0 notice、0 注入、0 去重消费
    const noticeable = (i: number) => `帮我写周报第${i}项，这周完成登录重构并修复${i}个问题，请整理进展与风险`;
    pushInbox(env, { sessionId: session, agent, message: { id: 'non-user', role: 'assistant', source: { kind: 'user' }, content: [{ type: 'text', text: noticeable(1) }] } });
    pushInbox(env, { sessionId: session, agent, message: { id: 'non-user', role: 'user', source: { kind: 'system' }, content: [{ type: 'text', text: noticeable(1) }] } });
    pushInbox(env, { sessionId: session, agent, message: { id: 'non-user', role: 'user', source: { kind: 'user' }, content: [{ type: 'image', url: 'x' }] } });
    assert.equal(injected.length, 2, '非用户事件忽略');
    pushInbox(env, { sessionId: session, agent, message: userMessage('non-user', noticeable(1)) });
    assert.equal(injected.length, 3, '非用户事件不消费消息 ID 去重');

    pushInbox(env, { sessionId: session, agent, message: userMessage('blank-id', '   \n\t ') });
    assert.equal(injected.length, 3, '空白不生成 notice');
    pushInbox(env, { sessionId: session, agent, message: userMessage('blank-id', noticeable(2)) });
    assert.equal(injected.length, 4, '空白不消费消息 ID');

    pushInbox(env, { sessionId: session, agent, message: userMessage('sensitive-id', '帮我看看这个 sk-abcdefghijklmnop123456 为什么报错') });
    assert.equal(injected.length, 4, '敏感文本不生成 notice');
    pushInbox(env, { sessionId: session, agent, message: userMessage('sensitive-id', noticeable(3)) });
    assert.equal(injected.length, 5, '敏感拦截不消费消息 ID');

    const overlong = `帮我写周报${'内容'.repeat(env.config.values.maxInputChars)}`;
    pushInbox(env, { sessionId: session, agent, message: userMessage('long-id', overlong) });
    assert.equal(injected.length, 5, '超长文本不注入');
    pushInbox(env, { sessionId: session, agent, message: userMessage('long-id', noticeable(4)) });
    assert.equal(injected.length, 6, '超长拦截不消费消息 ID');
  } finally {
    env.dispose();
  }
});

test('C02 上限淘汰（200 条/会话、16 条 notice、32 会话）与 closeSession 清理', () => {
  const env = mountInjectEnv('limits');
  try {
    env.config.values.interactionMode = 'inject';
    const injected: unknown[] = [];
    const agent = makeAgent(injected);
    const textAt = (i: number) => `帮我写周报第${i}项，这周完成登录重构并修复${i}个问题，请整理进展与风险`;

    for (let i = 0; i < 201; i += 1) {
      pushInbox(env, { sessionId: 'limit-200', agent, message: userMessage(`limit-msg-${i}`, textAt(i)) });
    }
    assert.equal(injected.length, 201, '201 条唯一输入都应注入');
    pushInbox(env, { sessionId: 'limit-200', agent, message: userMessage('limit-msg-0', textAt(0)) });
    assert.equal(injected.length, 202, '超过每会话 200 条后最早的消息 ID 被淘汰');

    // 内容级窗口 16 条：第 17 条后最早内容被淘汰，可用新编号再次注入
    const beforeNotice = injected.length;
    for (let i = 0; i < 17; i += 1) {
      pushInbox(env, { sessionId: 'limit-notice', agent, message: userMessage(`n-${i}`, textAt(1000 + i)) });
    }
    assert.equal(injected.length, beforeNotice + 17);
    pushInbox(env, { sessionId: 'limit-notice', agent, message: userMessage('n-again', textAt(1000)) });
    assert.equal(injected.length, beforeNotice + 18, 'recentNotices 16 条上限应淘汰最早内容指纹');

    // closeSession 释放该会话的去重与 notice 窗口，返回计数摘要且不含正文
    const summary = env.runtime.closeSession('limit-notice');
    assert.ok((summary.injectDedup ?? 0) >= 1, 'closeSession 应清理并统计 injectDedup');
    assert.ok((summary.recentNotices ?? 0) >= 1, 'closeSession 应清理 recentNotices');
    assert.equal(typeof summary.preStepDedup, 'number');
    const serialized = JSON.stringify(summary);
    assert.equal(serialized.includes('帮我写'), false, '清理摘要不得包含正文');
    pushInbox(env, { sessionId: 'limit-notice', agent, message: userMessage('n-0', textAt(1000)) });
    assert.equal(injected.length, beforeNotice + 19, '关闭会话后同编号同内容可再次注入');

    // 32 个会话桶 LRU：第 33 个会话后最早会话桶被淘汰，最新会话仍保留
    for (let i = 0; i < 32; i += 1) {
      pushInbox(env, { sessionId: `bucket-${i}`, agent, message: userMessage('b-msg', textAt(2000 + i)) });
    }
    const beforeEvict = injected.length;
    pushInbox(env, { sessionId: 'bucket-32', agent, message: userMessage('b-msg', textAt(2032)) });
    assert.equal(injected.length, beforeEvict + 1);
    pushInbox(env, { sessionId: 'bucket-0', agent, message: userMessage('b-msg', textAt(2000)) });
    assert.equal(injected.length, beforeEvict + 2, '32 会话桶应淘汰最久未使用的会话（bucket-0）');
    pushInbox(env, { sessionId: 'bucket-31', agent, message: userMessage('b-msg', textAt(2031)) });
    assert.equal(injected.length, beforeEvict + 2, '仍保留的会话去重继续生效');
  } finally {
    env.dispose();
  }
});

test('C02 auto 模式 inbox 静默：不写 stats.json、不记 inject 拒绝日志；切到 inject 后保持原拒绝/注入行为', async () => {
  const env = mountInjectEnv('auto-silent');
  const originalWrite = fs.writeFileSync;
  const originalMkdir = fs.mkdirSync;
  let statsWrites = 0;
  const wrappedWrite = ((...args: Parameters<typeof fs.writeFileSync>) => {
    if (String(args[0]).endsWith('stats.json')) statsWrites += 1;
    return originalWrite.apply(fs, args);
  }) as typeof fs.writeFileSync;
  const wrappedMkdir = ((...args: Parameters<typeof fs.mkdirSync>) => originalMkdir.apply(fs, args)) as typeof fs.mkdirSync;
  const flushImmediate = () => new Promise<void>((resolve) => setImmediate(resolve));
  try {
    (fs as any).writeFileSync = wrappedWrite;
    (fs as any).mkdirSync = wrappedMkdir;
    syncBuiltinESMExports();
    const injected: unknown[] = [];
    const agent = makeAgent(injected);
    const statsPath = join(env.dir, 'stats.json');
    const deniedLines = () => env.logs.filter((line) => line.includes('access denied entry=inject')).length;

    // 1) 默认 auto + runtime 开启：push + await setImmediate 后无注入、无统计写盘
    assert.equal(env.config.values.interactionMode, 'auto');
    assert.equal(
      pushInbox(env, { sessionId: 'auto-sess', agent, message: userMessage('auto-1', SAMPLE_WRITING) }),
      undefined,
    );
    await flushImmediate();
    assert.equal(injected.length, 0, 'auto 模式不得注入');
    assert.equal(fs.existsSync(statsPath), false, 'auto 模式不得在临时 stateDir 生成 stats.json');
    assert.equal(statsWrites, 0, 'auto 模式不得触发 stats.json 异步写盘');
    assert.equal(deniedLines(), 0, 'auto 模式不得记录 inject 拒绝日志');

    // 2) auto + runtime 关闭：仍静默，不记 access denied entry=inject，不写统计
    env.runtime.setEnabled(false);
    pushInbox(env, { sessionId: 'auto-sess', agent, message: userMessage('auto-2', SAMPLE_WRITING) });
    await flushImmediate();
    assert.equal(injected.length, 0, 'auto 关闭态不得注入');
    assert.equal(deniedLines(), 0, 'auto 关闭态不得记录 access denied entry=inject');
    assert.equal(statsWrites, 0, 'auto 关闭态不得触发 stats.json 写盘');
    assert.equal(fs.existsSync(statsPath), false, 'auto 关闭态不得生成 stats.json');

    // 3) 切到 inject 且关闭：按原行为拒绝、记日志、不注入
    env.config.values.interactionMode = 'inject';
    pushInbox(env, { sessionId: 'auto-sess', agent, message: userMessage('auto-2', SAMPLE_WRITING) });
    assert.equal(injected.length, 0, 'inject+关闭态不得注入');
    assert.ok(env.logs.some((line) => line.includes('access denied entry=inject reason=runtime_off')));
    await flushImmediate();

    // 4) inject 且开启：按原行为注入并异步落盘统计
    env.runtime.setEnabled(true);
    pushInbox(env, { sessionId: 'auto-sess', agent, message: userMessage('auto-2', SAMPLE_WRITING) });
    assert.equal(injected.length, 1, 'inject+开启态应注入一条 notice');
    await flushImmediate();
    assert.ok(statsWrites >= 1, 'inject 模式统计仍应触发 stats.json 写盘');

    // 5) 切回 auto：再次静默，不新增注入、拒绝日志或统计写盘
    const writesAfterInject = statsWrites;
    const deniedAfterInject = deniedLines();
    env.config.values.interactionMode = 'auto';
    pushInbox(env, { sessionId: 'auto-sess', agent, message: userMessage('auto-3', SAMPLE_WRITING) });
    await flushImmediate();
    assert.equal(injected.length, 1, '切回 auto 后不得继续注入');
    assert.equal(statsWrites, writesAfterInject, '切回 auto 后不得新增 stats.json 写盘');
    assert.equal(deniedLines(), deniedAfterInject, '切回 auto 后不得新增 inject 拒绝日志');
    assert.equal(fs.existsSync(statsPath), false, '临时 stateDir 始终不生成 stats.json');
  } finally {
    (fs as any).writeFileSync = originalWrite;
    (fs as any).mkdirSync = originalMkdir;
    syncBuiltinESMExports();
    env.dispose();
  }
});