/**
 * 真实 dsh 宿主适配层。
 *
 * 与 `contract.ts` 的抽象契约不同，这里直接对接 dsh 0.2.x 的实际服务：
 * - `ctx.commands.register()`：斜杠命令注册（dsh-commands）
 * - `agent/pre-step` 事件：每步进入前的 waterfall，可替换本轮消息（dsh-agent）
 *
 * 设计约束（与主方案一致）：
 * - 全链路 fail-open：任何异常都返回原决策，绝不阻塞用户提交
 * - 默认不改写：只有 `interactionMode === 'auto'` 才在 pre-step 替换原文
 * - 幂等：同一条消息只改写一次，避免多步循环里反复叠加
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { buildFingerprint } from '../core/build-info.js';
import { bumpIntentDistribution } from '../eval/stats.js';
import { planConstraintNoticeDetailed } from '../core/notice.js';
import { guardRequiredText } from '../core/input-guard.js';
import { mountPreviewRoute, PREVIEW_ROUTE_PREFIX } from './preview-route.js';
import { diagnosticErrorCategory, sanitizeDiagnosticText } from '../core/retention.js';
import type { PromptEnhancerRuntime } from '../plugin.js';
import type { EnhanceResult, ResolvedConfig } from '../types.js';

/** 真实 Cordis 上下文里我们需要的最小子集 */
export interface RealHostContextLike {
  // Cordis 的监听器签名随事件变化，这里只要求可调用
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on?: (event: string, listener: (...args: any[]) => any) => unknown;
  /** 取服务必须走 ctx.get：未 inject 时属性代理不存在 */
  get?: (name: string) => unknown;
  commands?: {
    register?: (definition: Record<string, unknown>) => unknown;
  };
  logger?: Record<string, (...args: unknown[]) => void>;
}

export interface RealHostReport {
  /** 斜杠命令是否注册成功 */
  command: boolean;
  /** pre-step 拦截是否挂上 */
  preStep: boolean;
  /** 预览路由是否挂上；桌面宿主抽屉依赖它 */
  previewMounted: boolean;
  /** 当前挂载失败原因；成功时清空，避免“已挂载但原因仍写 webServer 不可用” */
  previewReason: string;
  /** 最后一次失败原因；成功后仍保留，便于回放冷启动 */
  lastPreviewFailure: string;
  /** 从开始挂载到成功（或 120s 失败）的等待时长 */
  previewWaitMs: number;
  /** 实际挂载尝试次数，包含首次尝试 */
  previewTries: number;
  /** 失败原因（人类可读，写进日志与面板） */
  reasons: string[];
}

export interface RealHostOptions {
  ctx: RealHostContextLike;
  runtime: PromptEnhancerRuntime;
  config: ResolvedConfig;
  /** 状态输出，默认 process.stdout；测试可注入 */
  log?: (line: string) => void;
  /** mount.json 输出目录；自检脚本用临时目录，生产省略 */
  probeDir?: string;
  /** C07：诊断/统计目录；测试注入临时目录，缺省回落 probeDir 或生产 ~/.dsh/prompt-enhancer */
  stateDir?: string;
}

/** 重试桥只依赖 webServer 的最小注册面；与 preview-route 的内部类型解耦 */
interface RetryWebServerLike {
  register?: (route: {
    kind: 'exact';
    path: string;
    handler: (
      req: { method?: string },
      res: {
        writeHead: (status: number, headers: Record<string, string | number>) => void;
        end: (body: string) => void;
      },
    ) => unknown;
  }) => unknown;
}

/** 运行期计数：回答“钩子到底有没有被调用、改写了几次” */
const stats = {
  steps: 0,
  rewritten: 0,
  skipped: 0,
  /** inject 模式：本轮注入了几条 */
  injected: 0,
  /** 注入内容被第几个 step 认领（null 表示还没观测到） */
  injectedStep: null as number | null,
  /** 第 1 步 admitted 批次的来源序列，用于判定竞态是否抢到 */
  admittedKinds: [] as string[],
  /** 未注入的分桶计数：too_short / light_tier / chat … 回答“为什么这次没注入” */
  injectSkips: {} as Record<string, number>,
  /** intent|tier|route 的计数；只记枚举，不记正文 */
  intentDistribution: {} as Record<string, number>,
  /** 因内容重复被抑制的次数 */
  repeats: 0,
  lastReason: '',
  updatedAt: '',
};

let statsFlushPending = false;
let statsFlushTimer: ReturnType<typeof setImmediate> | null = null;
/** C07：诊断目录覆盖；生产省略时回落 ~/.dsh/prompt-enhancer，测试注入临时目录 */
let statsDirOverride: string | null = null;

function writeStatsNow(): void {
  try {
    const dir = statsDirOverride ?? join(homedir(), '.dsh', 'prompt-enhancer');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'stats.json'), JSON.stringify(stats, null, 2), 'utf8');
  } catch {
    // 诊断失败不影响插件
  }
}

/**
 * C02：回调同步阶段只更新内存计数；异步合并落盘，避免同步磁盘写阻塞 inject 时机。
 */
function writeStats(extra?: Partial<typeof stats>): void {
  if (extra) Object.assign(stats, extra);
  stats.updatedAt = new Date().toISOString();
  statsFlushPending = true;
  if (statsFlushTimer) return;
  statsFlushTimer = setImmediate(() => {
    statsFlushTimer = null;
    if (!statsFlushPending) return;
    statsFlushPending = false;
    writeStatsNow();
  });
  statsFlushTimer.unref?.();
}

/** 卸载时尽力把尚未合并落盘的计数刷掉；只在有 pending 时写盘。 */
function flushStatsOnUnmount(): void {
  if (!statsFlushPending) return;
  statsFlushPending = false;
  if (statsFlushTimer) {
    clearImmediate(statsFlushTimer);
    statsFlushTimer = null;
  }
  writeStatsNow();
}

/**
 * C08：清除全部插件文本时重置诊断计数并取消排队写盘，
 * 避免清理完成后被旧计时器把 stats.json 重新写回。
 */
function resetStatsForCleanup(): void {
  statsFlushPending = false;
  if (statsFlushTimer) {
    clearImmediate(statsFlushTimer);
    statsFlushTimer = null;
  }
  Object.assign(stats, {
    steps: 0,
    rewritten: 0,
    skipped: 0,
    injected: 0,
    injectedStep: null,
    admittedKinds: [],
    injectSkips: {},
    intentDistribution: {},
    repeats: 0,
    lastReason: '',
    updatedAt: '',
  });
}

/** 只记 intent/tier/route 枚举，不记录用户原文；每次真实提交记一次。 */
function recordIntentDistribution(result: EnhanceResult): void {
  const next = bumpIntentDistribution(
    stats.intentDistribution,
    result.route?.intent ?? 'unknown',
    result.appliedTier ?? 'unknown',
    result.route?.mode ?? 'none',
  );
  writeStats({ intentDistribution: next });
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

interface TextBlockLike {
  type: string;
  text?: string;
  [key: string]: unknown;
}

interface MessageLike {
  id?: string;
  role?: string;
  content?: readonly TextBlockLike[];
  source?: { kind?: string };
  [key: string]: unknown;
}

const RECENT_NOTICE_LIMIT = 16;
const NOTICE_REPEAT_WINDOW_MS = 5 * 60 * 1000;
const SESSION_BUCKET_LIMIT = 32;
const SESSION_MESSAGE_LIMIT = 200;

/** C06：挂载实例内的会话级有界去重/notice 窗口，不再使用模块级全局键。 */
interface SessionDedupBuckets {
  injectIds: Map<string, Set<string>>;
  preStepIds: Map<string, Set<string>>;
  recentNotices: Map<string, Map<string, number>>;
  agentKeys: WeakMap<object, string>;
  agentSeq: number;
  fallbackSessionId: string;
}

function createSessionBuckets(): SessionDedupBuckets {
  return {
    injectIds: new Map(),
    preStepIds: new Map(),
    recentNotices: new Map(),
    agentKeys: new WeakMap(),
    agentSeq: 0,
    fallbackSessionId: `session-${randomUUID().slice(0, 8)}`,
  };
}

function sessionHint(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  for (const field of ['sessionId', 'conversationId', 'sessionKey']) {
    const raw = record[field];
    if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim();
  }
  const session = record.session;
  if (typeof session === 'string' && session.trim().length > 0) return session.trim();
  if (session && typeof session === 'object') {
    const id = (session as Record<string, unknown>).id;
    if (typeof id === 'string' && id.trim().length > 0) return id.trim();
  }
  return undefined;
}

function agentScopeKey(
  buckets: SessionDedupBuckets,
  payload: object | undefined,
  agent: object | undefined,
  message: object | undefined,
): string {
  // 会话标识优先级：宿主 payload → agent → message；缺省时按 agent 隔离，禁止全进程共用键
  const hint = sessionHint(payload) ?? sessionHint(agent) ?? sessionHint(message);
  if (hint) return hint;
  if (agent) {
    const id = (agent as Record<string, unknown>).id;
    if (typeof id === 'string' && id.trim().length > 0) return `agent:${id.trim()}`;
    const existing = buckets.agentKeys.get(agent);
    if (existing) return existing;
    buckets.agentSeq += 1;
    const key = `agent-${buckets.agentSeq}`;
    buckets.agentKeys.set(agent, key);
    return key;
  }
  return buckets.fallbackSessionId;
}

function getSessionSet(
  map: Map<string, Set<string>>,
  sessionKey: string,
): Set<string> {
  let bucket = map.get(sessionKey);
  if (bucket) {
    // 触及即刷新 LRU 次序
    map.delete(sessionKey);
    map.set(sessionKey, bucket);
    return bucket;
  }
  bucket = new Set<string>();
  map.set(sessionKey, bucket);
  while (map.size > SESSION_BUCKET_LIMIT) {
    const oldest = map.keys().next().value as string | undefined;
    if (!oldest) break;
    map.delete(oldest);
  }
  return bucket;
}

function addSessionValue(map: Map<string, Set<string>>, sessionKey: string, value: string): void {
  const bucket = getSessionSet(map, sessionKey);
  if (bucket.has(value)) return;
  bucket.add(value);
  while (bucket.size > SESSION_MESSAGE_LIMIT) {
    const oldest = bucket.values().next().value as string | undefined;
    if (!oldest) break;
    bucket.delete(oldest);
  }
}

function hasSessionValue(map: Map<string, Set<string>>, sessionKey: string, value: string): boolean {
  const bucket = map.get(sessionKey);
  if (!bucket) return false;
  // 不存在的会话不创建空桶；命中时刷新 LRU
  if (!bucket.has(value)) return false;
  map.delete(sessionKey);
  map.set(sessionKey, bucket);
  return true;
}

function getNoticeBucket(buckets: SessionDedupBuckets, sessionKey: string): Map<string, number> {
  let bucket = buckets.recentNotices.get(sessionKey);
  if (bucket) {
    buckets.recentNotices.delete(sessionKey);
    buckets.recentNotices.set(sessionKey, bucket);
    return bucket;
  }
  bucket = new Map<string, number>();
  buckets.recentNotices.set(sessionKey, bucket);
  while (buckets.recentNotices.size > SESSION_BUCKET_LIMIT) {
    const oldest = buckets.recentNotices.keys().next().value as string | undefined;
    if (!oldest) break;
    buckets.recentNotices.delete(oldest);
  }
  return bucket;
}

function purgeNoticeBucket(bucket: Map<string, number>, now: number): void {
  for (const [key, at] of bucket) {
    if (now - at > NOTICE_REPEAT_WINDOW_MS) bucket.delete(key);
  }
}

function hasRecentNotice(buckets: SessionDedupBuckets, sessionKey: string, fingerprint: string, now = Date.now()): boolean {
  const existing = buckets.recentNotices.get(sessionKey);
  if (!existing) return false;
  purgeNoticeBucket(existing, now);
  if (existing.size === 0) {
    buckets.recentNotices.delete(sessionKey);
    return false;
  }
  const seen = existing.get(fingerprint);
  if (seen === undefined) return false;
  // 命中后刷新时间：连续重试不应该在窗口边界上突然又注入一次
  existing.delete(fingerprint);
  existing.set(fingerprint, now);
  return true;
}

function rememberRecentNotice(buckets: SessionDedupBuckets, sessionKey: string, fingerprint: string, now = Date.now()): void {
  const bucket = getNoticeBucket(buckets, sessionKey);
  purgeNoticeBucket(bucket, now);
  bucket.delete(fingerprint);
  bucket.set(fingerprint, now);
  while (bucket.size > RECENT_NOTICE_LIMIT) {
    const oldest = bucket.keys().next().value as string | undefined;
    if (!oldest) break;
    bucket.delete(oldest);
  }
}

/** 只处理纯用户文本：role=user、来源=user、至少一个文本块 */
function extractUserText(message: MessageLike): string | null {
  if (message.role !== 'user') return null;
  if (message.source?.kind !== 'user') return null;
  const blocks = Array.isArray(message.content) ? message.content : [];
  const texts = blocks.filter((block) => block?.type === 'text' && typeof block.text === 'string');
  if (texts.length === 0) return null;
  return texts.map((block) => block.text ?? '').join('\n');
}

/** 替换第一个文本块，保留图片等其它块与消息 id */
function replaceFirstTextBlock(message: MessageLike, next: string): MessageLike {
  const blocks = Array.isArray(message.content) ? [...message.content] : [];
  const index = blocks.findIndex((block) => block?.type === 'text');
  if (index < 0) return message;
  blocks[index] = { ...blocks[index], text: next };
  return { ...message, content: blocks };
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function mountRealHost(options: RealHostOptions): RealHostReport {
  const { ctx, runtime, config } = options;
  const log = options.log ?? ((line: string) => process.stdout.write(`${line}\n`));
  const report: RealHostReport = {
    command: false,
    preStep: false,
    previewMounted: false,
    previewReason: '',
    lastPreviewFailure: '',
    previewWaitMs: 0,
    previewTries: 0,
    reasons: [],
  };
  const disposers: Array<() => void> = [];
  const envStateDir =
    process.env.DSH_PROMPT_ENHANCER_STATE_DIR && process.env.DSH_PROMPT_ENHANCER_STATE_DIR.trim().length > 0
      ? process.env.DSH_PROMPT_ENHANCER_STATE_DIR.trim()
      : null;
  const stateDir = options.stateDir ?? options.probeDir ?? envStateDir ?? null;
  statsDirOverride = stateDir;
  // C08：清理诊断层时取消排队写盘并重置计数，避免旧内容回写 stats.json
  disposers.push(runtime.registerDiagnosticsCleanup(() => resetStatsForCleanup()));
  const probeDir = options.probeDir ?? options.stateDir ?? envStateDir ?? join(homedir(), '.dsh', 'prompt-enhancer');
  // C07：当前观测到的宿主 sessionId；供 /state 与 /session/trace 绑定，不落盘
  let currentHostSessionId: string | undefined;
  let previewMounted = false;
  let previewReason = '';
  let lastPreviewFailure = '';
  let previewWaitMs = 0;
  let previewTries = 0;
  let previewStartedAt = 0;
  let previewTimer: ReturnType<typeof setTimeout> | null = null;

  const writeProbe = (): void => {
    const build = buildFingerprint();
    try {
      mkdirSync(probeDir, { recursive: true });
      writeFileSync(
        join(probeDir, 'mount.json'),
        JSON.stringify(
          {
            at: new Date().toISOString(),
            version: build.version,
            // 0.53.27 P0-1：宿主未挂载 /state 时也能核对装的是哪一次构建
            buildVersion: build.buildVersion,
            gitSha: build.gitSha,
            dirty: build.dirty,
            pid: process.pid,
            command: report.command,
            preStep: report.preStep,
            reasons: report.reasons.map((reason) => sanitizeDiagnosticText(reason)),
            interactionMode: config.values.interactionMode,
            style: config.values.style,
            tier: config.values.defaultTier,
            coverage: config.values.injectCoverage,
            previewRoute: previewMounted,
            previewMounted,
            previewReason,
            lastPreviewFailure,
            previewWaitMs,
            previewTries,
            /**
             * 只报「调用模型真正需要的入口」：
             * dsh-llm 的受支持调用是 stream({provider, model, messages})，
             * prepareCall 准备调用配置，listProviders / listModels 用来选路由。
             */
            llm: (() => {
              const candidates = ['llm', 'chat', 'completion', 'model'];
              const wanted = ['stream', 'complete', 'chat', 'prepareCall', 'listProviders', 'listModels'];
              for (const name of candidates) {
                let svc: unknown;
                try {
                  svc = ctx.get?.(name);
                } catch {
                  continue;
                }
                if (svc === undefined || svc === null) continue;
                const found = wanted.filter((key) => {
                  try {
                    return typeof (svc as Record<string, unknown>)[key] === 'function';
                  } catch {
                    return false;
                  }
                });
                if (found.length > 0) {
                  // 顺带把宿主认识的 route 名列出来：provider 名不匹配是 NO_ADAPTER 的唯一原因
                  let routes = 'routes=?';
                  try {
                    const list = (svc as { listProviders?: () => unknown }).listProviders?.();
                    routes = Array.isArray(list)
                      ? `routes=[${list
                          .map((item) =>
                            typeof item === 'string'
                              ? item
                              : String((item as Record<string, unknown>)?.id ?? (item as Record<string, unknown>)?.name ?? '?'),
                          )
                          .slice(0, 4)
                          .join(',')}]`
                      : `routes=not-array(${typeof list})`;
                  } catch (error) {
                    routes = `routes=error(${String((error as Error)?.message ?? error).slice(0, 40)})`;
                  }
                  return `${name}:${found.join(',')} ${routes}`;
                }
              }
              return 'none';
            })(),
            hasCommands: typeof service<{ register?: unknown }>('commands')?.register === 'function',
            hasOn: typeof read(() => ctx.on) === 'function',
          },
          null,
          2,
        ),
        'utf8',
      );
    } catch {
      // 诊断失败不影响插件
    }
  };

  /** Cordis 在服务未就绪时读属性会抛错，逐项兜住 */
  const read = <T>(get: () => T): T | undefined => {
    try {
      return get();
    } catch {
      return undefined;
    }
  };

  /**
   * 取服务必须走 ctx.get(name)：Cordis 只在 inject 声明的服务上装属性代理，
   * 未 inject 时 `ctx.commands` 读不到（实测 hasCommands=false）。
   */
  const service = <T>(name: string): T | undefined => {
    const getter = read(() => (ctx as unknown as { get?: (n: string) => unknown }).get);
    if (typeof getter === 'function') {
      const value = read(() => getter.call(ctx, name));
      if (value) return value as T;
    }
    return read(() => (ctx as unknown as Record<string, unknown>)[name]) as T | undefined;
  };

  // ---------- 1. 斜杠命令（晚就绪，先试后轮询） ----------
  let commandDisposer: (() => void) | null = null;
  let commandTimer: ReturnType<typeof setInterval> | null = null;
  let commandTries = 0;
  const COMMAND_MAX_TRIES = 20;

  const tryRegisterCommand = (): boolean => {
    if (report.command) return true;
    const commandsServiceNow = service<{ register?: (def: Record<string, unknown>) => unknown }>('commands');
    const register = commandsServiceNow?.register;
    if (typeof register !== 'function') return false;
    try {
      const dispose = register.call(commandsServiceNow, {
        name: config.values.slashCommand,
        description: '生成提示词增强提案（预览，不自动发送）',
        // 不把 rawInput 抄进 command/run 记录：否则每跑一次都会在会话里多一段原文回显
        recordInput: false,
        input: { hint: '要增强的原文，例如：帮我写个周报，这周做了登录重构' },
        handler: async (invocation: Record<string, unknown>) => {
          const rawInput = typeof invocation.rawInput === 'string' ? invocation.rawInput : '';
          const text = rawInput.trim();
          if (text.length === 0) return { kind: 'success', text: describeState(runtime, config) };
          const sessionId = typeof invocation.commandId === 'string' ? invocation.commandId : 'command';
          const outcome = await runtime.submit({
            text,
            sessionId,
            turnId: `command-${Date.now()}`,
            apply: false,
          });
          const result = outcome.result;
          recordIntentDistribution(result);
          if (result.enhancedText && result.enhancedText.trim().length > 0) {
            const notes: string[] = [];
            if (result.placeholders.length > 0) {
              notes.push(`待补充：${result.placeholders.map((item) => item.prompt).join('、')}`);
            }
            if (result.review && result.review.length > 0) notes.push(`需要确认：${result.review.join('；')}`);
            return {
              kind: 'success',
              text: `${result.enhancedText}${notes.length > 0 ? `\n\n${notes.join('\n')}` : ''}`,
            };
          }
          return {
              kind: 'error',
              text:
                result.reasonCode === 'disabled'
                  ? `本次未增强（disabled: ${runtime.effectivePolicy().reason}），请直接使用原文。`
                  : `本次未增强（${result.reasonCode ?? result.status}），请直接使用原文。`,
            };
        },
      });
      if (typeof dispose === 'function') {
        commandDisposer = dispose as () => void;
        disposers.push(commandDisposer);
      }
      report.command = true;
      writeProbe();
      if (commandTimer) {
        clearInterval(commandTimer);
        commandTimer = null;
      }
      return true;
    } catch {
        report.reasons.push('command: register_failed');
        return false;
      }
  };

  if (!tryRegisterCommand()) {
    // commands 通常由更晚的层提供：短轮询兜住，最多 10 秒，失败不影响 pre-step
    commandTimer = setInterval(() => {
      commandTries += 1;
      if (tryRegisterCommand() || commandTries >= COMMAND_MAX_TRIES) {
        if (commandTimer) {
          clearInterval(commandTimer);
          commandTimer = null;
        }
        if (!report.command) report.reasons.push('command: ctx.commands 在 10 秒内未就绪');
      }
    }, 500);
    commandTimer.unref?.();
    disposers.push(() => {
      if (commandTimer) {
        clearInterval(commandTimer);
        commandTimer = null;
      }
    });
  }

  // ---------- 2. inject：保留原话，另注入一条 notice（实验模式） ----------
  // 必须同步执行：inject 只有在用户消息进入 inbox、驱动 claim() 之前推进 next-step，
  // 才能被本轮第 1 步认领。这里不做任何 await（notice 走纯函数，不含云端）。
  const buckets = createSessionBuckets();
  let expectAdmitted = false;
  const onEventForInject = read(() => ctx.on);

  /** C07/A-67：观测宿主 sessionId（payload/message/agent，缺省 fallback），更新无痕自动延伸。 */
  const observeHostSession = (hint: string | undefined): string => {
    const observed =
      typeof hint === 'string' && hint.trim().length > 0 ? hint.trim() : buckets.fallbackSessionId;
    currentHostSessionId = observed;
    try {
      runtime.observeHostSessionId(observed, buckets.fallbackSessionId);
    } catch {
      // fail-open：无痕登记失败不影响宿主
    }
    return observed;
  };

  /** 分桶计数：每次未注入都留一个可统计的原因（只更新内存，异步落盘） */
  const bumpInjectSkip = (reason: string): void => {
    const next = { ...stats.injectSkips };
    next[reason] = (next[reason] ?? 0) + 1;
    writeStats({ injectSkips: next, lastReason: `inject_skip:${reason}` });
  };

  const cleanupSessionBuckets = (sessionId: string): Record<string, number> => {
    const keys = new Set([sessionId, `agent:${sessionId}`]);
    let injectDedup = 0;
    let preStepDedup = 0;
    let recentNotices = 0;
    for (const key of keys) {
      const injected = buckets.injectIds.get(key);
      if (injected) {
        injectDedup += injected.size;
        buckets.injectIds.delete(key);
      }
      const preStep = buckets.preStepIds.get(key);
      if (preStep) {
        preStepDedup += preStep.size;
        buckets.preStepIds.delete(key);
      }
      const notices = buckets.recentNotices.get(key);
      if (notices) {
        recentNotices += notices.size;
        buckets.recentNotices.delete(key);
      }
    }
    return { injectDedup, preStepDedup, recentNotices };
  };
  disposers.push(runtime.registerSessionCleanup(cleanupSessionBuckets));

  // C02：注册不再依赖挂载时的 interactionMode；回调内同步读取当前模式与策略。
  if (typeof onEventForInject === 'function') {
    try {
      const dispose = onEventForInject.call(
        ctx,
        'agent/inbox/inserted',
        (payload: { agent?: { inject?: (message: unknown) => void }; message?: MessageLike; sessionId?: unknown }) => {
          try {
            // D2：非 inject 模式静默返回：不读/不记策略拒绝、不计数、不写统计、不抽取、不消费去重
            if (config.values.interactionMode !== 'inject') return;
            const agent = payload?.agent;
            const message = payload?.message;
            // A-67：在策略拒绝前先观测宿主 sessionId（仅无痕登记，不读正文）
            observeHostSession(sessionHint(payload) ?? sessionHint(agent) ?? sessionHint(message));
            if (!agent || typeof agent.inject !== 'function') return;
            // 1) inject 模式下实时策略：拒绝先于抽取/notice/去重/计数消费，只记原因类别
            const policy = runtime.effectivePolicy();
            if (!policy.allowed) {
              runtime.logAccessDenied('inject', policy);
              bumpInjectSkip(`policy_${policy.reason}`);
              return;
            }
            // 2) 抽取并校验文本：非用户事件直接忽略，不消费任何去重状态
            const text = extractUserText(message ?? {});
            if (text === null) return;
            const textGuard = guardRequiredText('text', text, config.values.maxInputChars);
            if (!textGuard.ok) {
              log(`[prompt-enhancer] input blocked entry=inject field=text reason=${textGuard.code}`);
              bumpInjectSkip(textGuard.code === 'field_too_long' ? 'too_long' : textGuard.code);
              return;
            }
            const sessionKey = agentScopeKey(buckets, payload, agent, message);
            // C07：trace 会话不读不消费消息/内容去重表
            const injectTraced = runtime.isSessionTraced(sessionKey) || runtime.isSessionTraced(currentHostSessionId);
            // 3) 消息 ID 去重（同编号最多注入 1 条）
            const id = typeof message?.id === 'string' ? message.id : '';
            if (!injectTraced && id && hasSessionValue(buckets.injectIds, sessionKey, id)) {
              bumpInjectSkip('duplicate_id');
              return;
            }
            // 4) 内容级去重（换编号同内容仍受控；此阶段只读不写入）
            const fingerprint = normalizeWhitespace(text).toLowerCase();
            if (!injectTraced && hasRecentNotice(buckets, sessionKey, fingerprint)) {
              writeStats({ repeats: stats.repeats + 1, lastReason: 'inject_repeat' });
              return;
            }
            // 5) 生成 notice
            const decision = planConstraintNoticeDetailed(text, config);
            if (!decision.plan) {
              bumpInjectSkip(decision.reason);
              return;
            }
            const plan = decision.plan;
            const notice = deepFreeze(
              structuredClone({
                id: randomUUID(),
                role: 'user',
                content: [{ type: 'text', text: plan.text }],
                // 自定义 kind + form:'notice'：模型可见，但不会被渲染成用户发言
                source: { kind: 'prompt-enhancer', form: 'notice', summary: `提示词增强 · ${plan.tier}` },
              }),
            );
            // 6) 注入成功后才消费消息/内容去重并更新内存统计
            agent.inject(notice);
            if (!injectTraced) {
              if (id) addSessionValue(buckets.injectIds, sessionKey, id);
              rememberRecentNotice(buckets, sessionKey, fingerprint);
              expectAdmitted = true;
            }
            writeStats({ injected: stats.injected + 1, lastReason: `inject:${plan.tier}` });
          } catch (error) {
            // fail-open：只记分类，不把 message/路径/正文写进诊断
            writeStats({ lastReason: `inject_failed:${diagnosticErrorCategory(error)}` });
          }
        },
      );
      if (typeof dispose === 'function') disposers.push(dispose as () => void);
    } catch {
      report.reasons.push('inject: register_failed');
    }
  }

  // ---------- 2. pre-step 拦截 ----------
  const onEvent = read(() => ctx.on);
  if (typeof onEvent === 'function') {
    try {
      const listener = async (...args: unknown[]): Promise<unknown> => {
        const payload = args[0] as
          | { messages?: readonly MessageLike[]; turn?: number; step?: number; sessionId?: unknown; session?: unknown; agent?: unknown }
          | undefined;
        const next = args[1] as (() => Promise<unknown>) | undefined;
        if (typeof next !== 'function') return undefined;
        const decision = (await next()) as { kind?: string; messages?: readonly MessageLike[] } | undefined;
        try {
          stats.steps += 1;
          // A-67：先从宿主 payload/message/agent 观测 sessionId，缺省 fallback；无痕自动延伸与后续 submit 共用此键。
          const decisionMessages = Array.isArray(decision?.messages) ? decision.messages : [];
          const observedMessageHint = decisionMessages
            .map((item) => sessionHint(item))
            .find((item) => item !== undefined);
          const observedSessionHint =
            sessionHint(payload) ??
            sessionHint(payload?.session) ??
            sessionHint(payload?.agent) ??
            observedMessageHint;
          const sessionId = observeHostSession(observedSessionHint);
          const policy = runtime.effectivePolicy();
          const mode = config.values.interactionMode;
          if (mode === 'inject') {
            if (!policy.allowed) {
              runtime.logAccessDenied('pre-step', policy);
              writeStats({ skipped: stats.skipped + 1, lastReason: `disabled:${policy.reason}` });
              return decision;
            }
            // 只观测本轮第 1 步实际认领了什么，绝不改写用户消息
            if (expectAdmitted) {
              expectAdmitted = false;
              const kinds = (Array.isArray(decision?.messages) ? decision.messages : []).map((item) =>
                String((item as MessageLike)?.source?.kind ?? 'unknown'),
              );
              writeStats({
                admittedKinds: kinds,
                injectedStep: typeof payload?.step === 'number' ? payload.step : null,
                lastReason: kinds.includes('prompt-enhancer') ? 'inject_admitted' : 'inject_missed',
              });
            }
            return decision;
          }
          if (!policy.allowed) {
            runtime.logAccessDenied('pre-step', policy);
            writeStats({ skipped: stats.skipped + 1, lastReason: `disabled:${policy.reason}` });
            return decision;
          }
          if (mode !== 'auto') {
            writeStats({ skipped: stats.skipped + 1, lastReason: `mode:${mode}` });
            return decision;
          }
          if (!decision || decision.kind !== 'enter') return decision;
          const messages = Array.isArray(decision.messages) ? decision.messages : [];
          if (messages.length === 0) return decision;

          // C06/A-67：sessionId 已在上方从宿主 payload/message/agent 观测（缺省 fallback），此处直接复用
          let changed = false;
          const nextMessages: MessageLike[] = [];
          for (const message of messages) {
            const text = extractUserText(message);
            if (text === null) {
              nextMessages.push(message);
              continue;
            }
            // C03/C06：空白/超长/敏感在入口拦截，原文不动且不消费去重键
            const textGuard = guardRequiredText('text', text, config.values.maxInputChars);
            if (!textGuard.ok) {
              log(`[prompt-enhancer] input blocked entry=pre-step field=text reason=${textGuard.code}`);
              nextMessages.push(message);
              continue;
            }
            const compact = normalizeWhitespace(text);
            if (compact.length < 12) {
              nextMessages.push(message);
              continue;
            }
            const key = message.id ?? `${payload?.turn ?? 0}:${payload?.step ?? 0}:${compact.slice(0, 64)}`;
            // C07：trace 会话不读不消费 pre-step 去重表
            const preStepTraced = runtime.isSessionTraced(sessionId);
            if (!preStepTraced && hasSessionValue(buckets.preStepIds, sessionId, key)) {
              nextMessages.push(message);
              continue;
            }
            const outcome = await runtime.submit({
              text,
              sessionId,
              turnId: key,
              apply: false,
            });
            recordIntentDistribution(outcome.result);
            const enhanced = outcome.result.enhancedText;
            const processed =
              (outcome.result.status === 'success' || outcome.result.status === 'preview') &&
              typeof enhanced === 'string' &&
              enhanced.trim().length > 0;
            // 关闭态/拒绝/异常/跳过不消费去重键
            if (!processed) {
              nextMessages.push(message);
              continue;
            }
            if (!preStepTraced) addSessionValue(buckets.preStepIds, sessionId, key);
            if (enhanced === text) {
              nextMessages.push(message);
              continue;
            }
            nextMessages.push(replaceFirstTextBlock(message, enhanced));
            changed = true;
          }
          if (!changed) {
            writeStats({ skipped: stats.skipped + 1, lastReason: 'no_user_text_in_step' });
            return decision;
          }
          writeStats({ rewritten: stats.rewritten + 1, lastReason: 'ok' });
          return { ...decision, messages: nextMessages };
        } catch (error) {
          // fail-open：预处理失败就按原决策继续；诊断只留分类/脱敏文本
          const category = diagnosticErrorCategory(error);
          writeStats({ skipped: stats.skipped + 1, lastReason: `error:${category}` });
          log(`[prompt-enhancer] pre-step 已跳过：${sanitizeDiagnosticText(category)}`);
          return decision;
        }
      };
      const dispose = onEvent.call(ctx, 'agent/pre-step', listener);
      if (typeof dispose === 'function') disposers.push(dispose as () => void);
      report.preStep = true;
    } catch {
      report.reasons.push('preStep: register_failed');
    }
  } else {
    report.reasons.push('preStep: ctx.on 不可用');
  }

  // ---------- 3. 预览路由：把「会注入什么」暴露给 client 半 ----------
  // 桌面端抽屉完全依赖 previewRoute；webServer 晚就绪时用 120s 退避窗口兜住，
  // headless 下仍把 preview 视为可选能力，不写失败原因。
  // 宿主模型服务解析一次，路由与 mount.json 探针共用同一结果
  const llmService = (() => {
    try {
      return ctx.get?.('llm');
    } catch {
      return undefined;
    }
  })();

  const PREVIEW_WINDOW_MS = 120_000;
  const PREVIEW_FAST_MS = 500;
  const PREVIEW_FAST_WINDOW_MS = 10_000;

  const syncPreviewReport = (): void => {
    report.previewMounted = previewMounted;
    report.previewReason = previewReason;
    report.lastPreviewFailure = lastPreviewFailure;
    report.previewWaitMs = previewWaitMs;
    report.previewTries = previewTries;
  };

  const clearPreviewTimer = (): void => {
    if (previewTimer) {
      clearTimeout(previewTimer);
      previewTimer = null;
    }
  };

  const mountPreview = (): boolean => {
    if (previewMounted) return true;
    const previewRoute = mountPreviewRoute({
      ctx: ctx as unknown as { get?: (name: string) => unknown },
      config,
      version: buildFingerprint().version,
      policy: () => runtime.effectivePolicy(),
      stateDir: options.stateDir ?? runtime.stateDir,
      probeDir,
      trace: runtime.traceRegistry,
      hostSessionId: () => currentHostSessionId,
      getHostSessionId: () => currentHostSessionId,
      fallbackHostSessionId: () => buckets.fallbackSessionId,
      projectId: runtime.projectId,
      cwd: runtime.cwd,
      invalidateCaches: (reason, scope) => runtime.invalidateCaches(reason, scope),
      onAccessDenied: (entry, policy) => runtime.logAccessDenied(entry, policy),
      onInputBlocked: (entry, issue) =>
        log(`[prompt-enhancer] input blocked entry=${entry} field=${issue.field} reason=${issue.code}`),
      closeSession: (sessionId) => runtime.closeSession(sessionId),
      snapshot: () => ({
        steps: stats.steps,
        injected: stats.injected,
        skipped: stats.skipped,
        repeats: stats.repeats,
        injectSkips: stats.injectSkips,
        intentDistribution: stats.intentDistribution,
        lastReason: stats.lastReason,
        updatedAt: stats.updatedAt,
      }),
      // 宿主模型服务：拿不到就降级为场景模板，不影响其余端点
      llm: llmService,
      // C08：清理桥（仅接线，不改变预览路由/C07 语义）
      cleanupBridge: {
        getEpoch: () => runtime.cleanupEpoch,
        setEpoch: (epoch: number) => runtime.setCleanupEpoch(epoch),
        cleanupSession: () => runtime.clearTextSessionForCleanup(),
        cleanupCloudCache: () => runtime.clearCloudCacheForCleanup(),
        cleanupIdempotency: () => runtime.clearIdempotencyForCleanup(),
        cleanupAudit: () => runtime.clearAuditForCleanup(),
        cleanupDiagnostics: () => runtime.cleanupDiagnosticsForCleanup(),
      },
    });
    if (previewRoute.mounted) {
      if (previewRoute.dispose) disposers.push(previewRoute.dispose);
      previewMounted = true;
      previewReason = '';
      return true;
    }
    previewReason = previewRoute.reason ?? '未挂载';
    lastPreviewFailure = previewReason;
    return false;
  };

  /** 每次 tick 都真正尝试挂载；手动重试复用同一入口，已挂则直接返回 */
  const retryPreview = (manual = false): boolean => {
    if (previewMounted) {
      syncPreviewReport();
      return true;
    }
    previewTries += 1;
    const mounted = mountPreview();
    if (mounted) {
      previewWaitMs = Math.max(0, Date.now() - previewStartedAt);
      clearPreviewTimer();
      syncPreviewReport();
      writeProbe();
      return true;
    }
    syncPreviewReport();
    // 手动重试要留下最后一次尝试的证据；自动 tick 不反复写盘
    if (manual) writeProbe();
    return false;
  };

  // 手动重试需要一个浏览器能打到的入口；主预览路由挂不上时它仍可能挂上。
  // 只注册一次，避免多次点击反复注册同名路由。
  let retryBridgeMounted = false;
  const ensureRetryBridge = (): boolean => {
    if (retryBridgeMounted) return true;
    const webServerNow = service<RetryWebServerLike>('webServer');
    if (!webServerNow || typeof webServerNow.register !== 'function') return false;
    try {
      const dispose = webServerNow.register({
        kind: 'exact',
        path: `${PREVIEW_ROUTE_PREFIX}/mount-retry`,
        handler: (req, res) => {
          if ((req.method ?? '').toUpperCase() !== 'POST') {
            res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'method not allowed' }));
            return;
          }
          const mounted = retryPreview(true);
          res.writeHead(200, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          });
          res.end(
            JSON.stringify({
              ok: true,
              mounted,
              previewMounted,
              previewWaitMs,
              previewTries,
            }),
          );
        },
      });
      if (typeof dispose === 'function') disposers.push(dispose as () => void);
      retryBridgeMounted = true;
      return true;
    } catch {
      return false;
    }
  };

  const previewDelayMs = (elapsed: number): number => {
    // 前 10s 保持 500ms，先把最常见的“晚一两秒”吃掉；之后 1→2→4s 退避
    if (elapsed < PREVIEW_FAST_WINDOW_MS) return PREVIEW_FAST_MS;
    if (elapsed < 30_000) return 1_000;
    if (elapsed < 60_000) return 2_000;
    return 4_000;
  };

  const finishPreviewWindow = (): void => {
    clearPreviewTimer();
    if (previewMounted) return;
    previewWaitMs = Math.max(0, Date.now() - previewStartedAt);
    // 桌面宿主的抽屉依赖预览路由：command 或 preStep 已就绪时失败必须留证据
    const desktopHost = report.command || report.preStep;
    if (desktopHost) {
      const reason = previewReason === 'webServer 不可用' ? 'webServer 120s 内未就绪' : previewReason || '未挂载';
      report.reasons.push(`preview: ${reason}`);
    }
    syncPreviewReport();
    writeProbe();
  };

  const schedulePreviewRetry = (): void => {
    if (previewMounted) return;
    const elapsed = Date.now() - previewStartedAt;
    if (elapsed >= PREVIEW_WINDOW_MS) {
      finishPreviewWindow();
      return;
    }
    const delay = Math.min(previewDelayMs(elapsed), PREVIEW_WINDOW_MS - elapsed);
    previewTimer = setTimeout(() => {
      previewTimer = null;
      ensureRetryBridge();
      if (retryPreview()) return;
      schedulePreviewRetry();
    }, delay);
    previewTimer.unref?.();
  };

  previewStartedAt = Date.now();
  ensureRetryBridge();
  if (!retryPreview()) {
    schedulePreviewRetry();
    disposers.push(clearPreviewTimer);
  }

  if (disposers.length > 0) runtime.attach(() => {
    for (const dispose of disposers) {
      try {
        dispose();
      } catch {
        // 卸载失败不影响宿主
      }
    }
    flushStatsOnUnmount();
  });

  log(
    `[prompt-enhancer] mounted command=${report.command} preStep=${report.preStep}` +
      (report.reasons.length > 0 ? ` reasons=${report.reasons.join(' | ')}` : ''),
  );

  writeProbe();

  return report;
}

function modeLabel(mode: string): string {
  if (mode === 'auto') return '自动改写（提交前替换，会改写对话记录）';
  if (mode === 'inject') return '注入约束（保留原话，另加一条 notice）';
  return '预览（不改写，只出提案）';
}

function describeState(runtime: PromptEnhancerRuntime, config: ResolvedConfig): string {
  const panel = runtime.panelState();
  const build = buildFingerprint();
  const capabilities = panel.capabilities as Record<string, unknown>;
  return [
    `提示词增强 v${build.version}（构建 ${build.buildVersion}）`,
    `交互模式：${modeLabel(config.values.interactionMode)}`,
    `注入覆盖：${config.values.injectCoverage === 'all' ? '全部档位（含轻改档）' : '标准档及以上'}`,
    `渲染风格：${config.values.style}`,
    `增强档位：${config.values.defaultTier}`,
    `斜杠命令：/${config.values.slashCommand} <原文>`,
    `能力：commands=${String(capabilities.commands ?? 'n/a')} preStep=${String(capabilities.submitHook ?? 'n/a')}`,
  ].join('\n');
}
