/**
 * A02 断网测试守卫（阶段 A 第一轮，0.53.37）。
 *
 * 目标：让「测试进程外连」在进程启动阶段就被阻断，并把每一次外连尝试记入账本：
 * - globalThis.fetch 命中固定夹具规则 → 返回固定响应（stubCalls 记账）；
 * - 未命中规则 → 记录一次外连尝试并抛出 OfflineBlockedError（code=ESEC_OFFLINE_BLOCKED）；
 * - http/https.request/get、net.connect/createConnection、tls.connect、dns.lookup、
 *   dns.promises.lookup 全部拦下（仅放行本机命名管道，避免误伤进程间通信）；
 * - assertClean() 在存在任何外连尝试时抛错，调用方据此让测试失败。
 *
 * 本模块只在 test/** 内使用，不进入产品构建产物（package.json.files 不含 test）。
 */
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import dns from 'node:dns';

export const OFFLINE_BLOCKED_CODE = 'ESEC_OFFLINE_BLOCKED';
export const OFFLINE_GUARD_KEY = Symbol.for('dsh.prompt-enhancer.offline-guard');

export interface OfflineRule {
  /** 规则标识，记入 stubCalls */
  id: string;
  /** HTTP 方法，大写比较 */
  method: string;
  /** 完整 URL（比较时忽略 query/hash） */
  url: string;
  /** 固定响应状态码，默认 200 */
  status?: number;
  headers?: Record<string, string>;
  /** 固定响应正文 */
  body: string;
  /** 可选：请求体必须包含该片段才命中（用于区分流式 / 非流式） */
  bodyIncludes?: string;
}

export interface OfflineAttempt {
  api: string;
  target: string;
  at: string;
}

export interface OfflineStubCall {
  rule: string;
  api: string;
  method: string;
  url: string;
  at: string;
}

export interface OfflineLedger {
  schemaVersion: 1;
  startedAt: string;
  rules: string[];
  /** 命中固定夹具、由替身返回的调用 */
  stubCalls: OfflineStubCall[];
  /** 被拦下的真实外连尝试（每一条都算作一次外连） */
  outboundAttempts: OfflineAttempt[];
}

export interface OfflineSummary {
  rules: number;
  stubCalls: number;
  stubCallsByRule: Record<string, number>;
  outboundAttempts: number;
  outboundByApi: Record<string, number>;
}

export class OfflineBlockedError extends Error {
  readonly code = OFFLINE_BLOCKED_CODE;
  readonly api: string;
  readonly target: string;

  constructor(api: string, target: string) {
    super(`offline guard blocked ${api} ${target} (${OFFLINE_BLOCKED_CODE})`);
    this.name = 'OfflineBlockedError';
    this.api = api;
    this.target = target;
  }
}

export interface OfflineGuard {
  ledger: OfflineLedger;
  restore(): void;
  assertClean(): void;
  summary(): OfflineSummary;
}

type ResponseLike = {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
  text(): Promise<string>;
  body: unknown;
};

type ResponseCtor = new (
  body: string,
  init?: { status?: number; headers?: Record<string, string> },
) => ResponseLike;

function normalizeUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return raw.split('?')[0].split('#')[0];
  }
}

function matchRule(
  rules: OfflineRule[],
  method: string,
  url: string,
  bodyText: string,
): OfflineRule | null {
  const normalized = normalizeUrl(url);
  for (const rule of rules) {
    if (String(rule.method ?? '').toUpperCase() !== method) continue;
    if (normalizeUrl(String(rule.url ?? '')) !== normalized) continue;
    if (typeof rule.bodyIncludes === 'string' && rule.bodyIncludes.length > 0) {
      if (!bodyText.includes(rule.bodyIncludes)) continue;
    }
    return rule;
  }
  return null;
}

function isPipeTarget(target: Record<string, unknown>): boolean {
  return typeof target.path === 'string' && target.path.length > 0 && target.port === undefined && target.host === undefined;
}

function isPipeString(value: string): boolean {
  return value.startsWith('\\\\.\\pipe\\') || value.endsWith('.sock');
}

function extractNetTarget(args: unknown[]): { target: string; pipe: boolean } {
  const first = args[0];
  if (Array.isArray(first)) {
    // net.connect([port, host]) 旧式数组参数
    const port = String(first[0] ?? '');
    const host = String(first[1] ?? 'localhost');
    return { target: `${host}:${port}`, pipe: false };
  }
  if (typeof first === 'string') {
    if (isPipeString(first)) return { target: first, pipe: true };
    const second = args[1];
    if (second && typeof second === 'object') {
      const opts = second as Record<string, unknown>;
      const port = opts.port === undefined ? '' : `:${String(opts.port)}`;
      return { target: `${first}${port}`, pipe: false };
    }
    return { target: first, pipe: false };
  }
  if (first && typeof first === 'object') {
    const opts = first as Record<string, unknown>;
    if (isPipeTarget(opts)) return { target: String(opts.path), pipe: true };
    const host = String(opts.host ?? opts.hostname ?? 'localhost');
    const port = opts.port === undefined ? '' : `:${String(opts.port)}`;
    return { target: `${host}${port}`, pipe: false };
  }
  return { target: 'unknown', pipe: false };
}

function extractHttpTarget(defaultProtocol: string, args: unknown[]): { method: string; target: string } {
  const first = args[0];
  if (typeof first === 'string' || first instanceof URL) {
    const target = String(first);
    const second = args[1];
    let method = 'GET';
    if (second && typeof second === 'object' && typeof second !== 'function') {
      const opts = second as Record<string, unknown>;
      if (typeof opts.method === 'string' && opts.method.length > 0) method = opts.method;
    }
    return { method: method.toUpperCase(), target };
  }
  if (first && typeof first === 'object') {
    const opts = first as Record<string, unknown>;
    const method = typeof opts.method === 'string' && opts.method.length > 0 ? opts.method.toUpperCase() : 'GET';
    if (typeof opts.href === 'string') return { method, target: opts.href };
    if (typeof opts.origin === 'string' && typeof opts.path === 'string') {
      return { method, target: `${opts.origin}${opts.path}` };
    }
    const protocol = typeof opts.protocol === 'string' && opts.protocol.length > 0 ? opts.protocol : defaultProtocol;
    const host = String(opts.hostname ?? opts.host ?? 'localhost');
    const port = opts.port === undefined ? '' : `:${String(opts.port)}`;
    const path = typeof opts.path === 'string' && opts.path.length > 0 ? opts.path : '/';
    return { method, target: `${protocol}//${host}${port}${path}` };
  }
  return { method: 'GET', target: 'unknown' };
}

/**
 * 安装断网守卫。必须在加载任何业务模块之前调用（preload 或测试入口最顶部）。
 * 已安装时再次调用会抛错，避免规则被意外覆盖。
 */
export function installOfflineGuard(rules: OfflineRule[]): OfflineGuard {
  const holder = globalThis as unknown as Record<symbol, unknown>;
  if (holder[OFFLINE_GUARD_KEY]) throw new Error('offline guard already installed');

  const responseCtor = (globalThis as unknown as { Response?: ResponseCtor }).Response;
  if (typeof responseCtor !== 'function') throw new Error('offline guard requires global Response (Node 18+)');

  const ledger: OfflineLedger = {
    schemaVersion: 1,
    startedAt: new Date().toISOString(),
    rules: rules.map((rule) => String(rule.id)),
    stubCalls: [],
    outboundAttempts: [],
  };

  const block = (api: string, target: string): never => {
    ledger.outboundAttempts.push({ api, target, at: new Date().toISOString() });
    throw new OfflineBlockedError(api, target);
  };

  const makeResponse = (rule: OfflineRule): ResponseLike => {
    const headers: Record<string, string> = {
      'content-type': 'application/json; charset=utf-8',
      ...(rule.headers ?? {}),
    };
    return new responseCtor(String(rule.body ?? ''), {
      status: typeof rule.status === 'number' ? rule.status : 200,
      headers,
    });
  };

  // ---- 保留原始实现，restore() 时还原 ----
  const originalFetch = globalThis.fetch;
  const originalHttpRequest = http.request;
  const originalHttpGet = http.get;
  const originalHttpsRequest = https.request;
  const originalHttpsGet = https.get;
  const originalNetConnect = net.connect;
  const originalNetCreateConnection = net.createConnection;
  const originalTlsConnect = tls.connect;
  const originalDnsLookup = dns.lookup;
  const originalDnsPromisesLookup = dns.promises.lookup;

  // ---- globalThis.fetch ----
  const fetchStub = async (input: unknown, init?: unknown): Promise<unknown> => {
    const requestUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : String((input as { url?: unknown } | null)?.url ?? input);
    const initRecord = init && typeof init === 'object' ? (init as Record<string, unknown>) : undefined;
    const methodRaw =
      initRecord && typeof initRecord.method === 'string' && initRecord.method.length > 0
        ? initRecord.method
        : input && typeof input === 'object' && typeof (input as { method?: unknown }).method === 'string'
          ? String((input as { method?: string }).method)
          : 'GET';
    const method = methodRaw.toUpperCase();
    let bodyText = '';
    const rawBody = initRecord?.body;
    if (typeof rawBody === 'string') bodyText = rawBody;
    else if (rawBody instanceof Uint8Array) bodyText = Buffer.from(rawBody).toString('utf8');
    else if (rawBody !== undefined && rawBody !== null) bodyText = String(rawBody);

    const matched = matchRule(rules, method, requestUrl, bodyText);
    if (matched) {
      ledger.stubCalls.push({
        rule: matched.id,
        api: 'fetch',
        method,
        url: normalizeUrl(requestUrl),
        at: new Date().toISOString(),
      });
      return makeResponse(matched);
    }
    return block('fetch', `${method} ${normalizeUrl(requestUrl)}`);
  };
  globalThis.fetch = fetchStub as unknown as typeof fetch;

  // ---- http / https ----
  const patchedHttpRequest = (...args: unknown[]): never => {
    const { method, target } = extractHttpTarget('http:', args);
    return block('http.request', `${method} ${target}`);
  };
  const patchedHttpGet = (...args: unknown[]): never => {
    const { target } = extractHttpTarget('http:', args);
    return block('http.get', `GET ${target}`);
  };
  const patchedHttpsRequest = (...args: unknown[]): never => {
    const { method, target } = extractHttpTarget('https:', args);
    return block('https.request', `${method} ${target}`);
  };
  const patchedHttpsGet = (...args: unknown[]): never => {
    const { target } = extractHttpTarget('https:', args);
    return block('https.get', `GET ${target}`);
  };
  http.request = patchedHttpRequest as unknown as typeof http.request;
  http.get = patchedHttpGet as unknown as typeof http.get;
  https.request = patchedHttpsRequest as unknown as typeof https.request;
  https.get = patchedHttpsGet as unknown as typeof https.get;

  // ---- net / tls（放行本机命名管道） ----
  const patchedNetConnect = (...args: unknown[]): unknown => {
    const { target, pipe } = extractNetTarget(args);
    if (pipe) return (originalNetConnect as (...a: unknown[]) => unknown).apply(net, args);
    return block('net.connect', target);
  };
  const patchedNetCreateConnection = (...args: unknown[]): unknown => {
    const { target, pipe } = extractNetTarget(args);
    if (pipe) return (originalNetCreateConnection as (...a: unknown[]) => unknown).apply(net, args);
    return block('net.createConnection', target);
  };
  const patchedTlsConnect = (...args: unknown[]): unknown => {
    const { target, pipe } = extractNetTarget(args);
    if (pipe) return (originalTlsConnect as (...a: unknown[]) => unknown).apply(tls, args);
    return block('tls.connect', target);
  };
  net.connect = patchedNetConnect as unknown as typeof net.connect;
  net.createConnection = patchedNetCreateConnection as unknown as typeof net.createConnection;
  tls.connect = patchedTlsConnect as unknown as typeof tls.connect;

  // ---- dns.lookup（回调式） ----
  const patchedDnsLookup = (...args: unknown[]): void => {
    const hostname = String(args[0] ?? '');
    const maybeCallback = typeof args[args.length - 1] === 'function' ? (args[args.length - 1] as (...a: unknown[]) => void) : undefined;
    ledger.outboundAttempts.push({ api: 'dns.lookup', target: hostname, at: new Date().toISOString() });
    const error = new OfflineBlockedError('dns.lookup', hostname);
    if (maybeCallback) {
      process.nextTick(() => maybeCallback(error));
      return;
    }
    throw error;
  };
  dns.lookup = patchedDnsLookup as unknown as typeof dns.lookup;

  // ---- dns.promises.lookup ----
  const patchedDnsPromisesLookup = (...args: unknown[]): Promise<never> => {
    const hostname = String(args[0] ?? '');
    ledger.outboundAttempts.push({ api: 'dns.promises.lookup', target: hostname, at: new Date().toISOString() });
    return Promise.reject(new OfflineBlockedError('dns.promises.lookup', hostname));
  };
  dns.promises.lookup = patchedDnsPromisesLookup as unknown as typeof dns.promises.lookup;

  const summary = (): OfflineSummary => {
    const byRule: Record<string, number> = {};
    for (const call of ledger.stubCalls) byRule[call.rule] = (byRule[call.rule] ?? 0) + 1;
    const byApi: Record<string, number> = {};
    for (const attempt of ledger.outboundAttempts) byApi[attempt.api] = (byApi[attempt.api] ?? 0) + 1;
    return {
      rules: ledger.rules.length,
      stubCalls: ledger.stubCalls.length,
      stubCallsByRule: byRule,
      outboundAttempts: ledger.outboundAttempts.length,
      outboundByApi: byApi,
    };
  };

  const guard: OfflineGuard = {
    ledger,
    summary,
    restore(): void {
      globalThis.fetch = originalFetch;
      http.request = originalHttpRequest;
      http.get = originalHttpGet;
      https.request = originalHttpsRequest;
      https.get = originalHttpsGet;
      net.connect = originalNetConnect;
      net.createConnection = originalNetCreateConnection;
      tls.connect = originalTlsConnect;
      dns.lookup = originalDnsLookup;
      dns.promises.lookup = originalDnsPromisesLookup;
      delete holder[OFFLINE_GUARD_KEY];
    },
    assertClean(): void {
      if (ledger.outboundAttempts.length === 0) return;
      const sample = ledger.outboundAttempts
        .slice(0, 5)
        .map((item) => `${item.api} ${item.target}`)
        .join('; ');
      throw new OfflineBlockedError(
        'assertClean',
        `${ledger.outboundAttempts.length} unregistered outbound attempt(s): ${sample}`,
      );
    },
  };

  holder[OFFLINE_GUARD_KEY] = guard;
  return guard;
}

export function getOfflineGuard(): OfflineGuard | undefined {
  const holder = globalThis as unknown as Record<symbol, unknown>;
  return holder[OFFLINE_GUARD_KEY] as OfflineGuard | undefined;
}