/**
 * C07/C09：留存层单一真源、会话无痕内存登记与诊断脱敏。
 *
 * 本模块不读写磁盘、不发起网络请求、不记录正文。
 */
import { homedir } from 'node:os';
import { normalizePath, sha256 } from './text.js';

export type RetentionScope = 'client' | 'server-memory' | 'server-disk';
export type RetentionControl = 'session_trace' | 'persistence.enabled' | 'telemetry.enabled' | 'none';
export type RetentionClearOwner = 'client_ui' | 'session_close' | 'clear_results' | 'config' | 'none';

export interface RetentionLayer {
  id: string;
  name: string;
  location: string;
  scope: RetentionScope;
  textBearing: boolean;
  limit: string;
  control: RetentionControl;
  controlKey: string;
  clearVia: string;
  clearOwner: RetentionClearOwner;
  enabled?: boolean;
  description: string;
}

/** 10 个留存层的权威清单；客户端、服务端和文档均以此为准。 */
export const RETENTION_LAYERS: readonly RetentionLayer[] = Object.freeze([
  {
    id: 'client.versions',
    name: '客户端改写版本',
    location: '浏览器 localStorage: pe.rewriteVersions.<projectId> 与 pe.scenarioPrefs.<projectId>',
    scope: 'client',
    textBearing: true,
    limit: '每项目最多 5 条改写版本；场景偏好每项目 1 条选择标识',
    control: 'session_trace',
    controlKey: 'WINDOW_TRACE / persistence.enabled',
    clearVia: '切换无痕、清除项目版本、清除本项目偏好或清除全部文本；一并清除 pe.scenarioPrefs.<projectId>',
    clearOwner: 'client_ui',
    description: '改写版本仅保留当前项目的最近改写文本；pe.scenarioPrefs.<projectId> 只保存模板选择标识（不含原文或生成结果），随清除版本或清除全部文本一并清除；旧全局键 pe.rewriteVersions 不再读取。',
  },
  {
    id: 'results',
    name: '改写结果',
    location: '~/.dsh/prompt-enhancer/results.jsonl',
    scope: 'server-disk',
    textBearing: true,
    limit: '最多 50 条；单条 UTF-8 字节上限 16384（超限不保存、不截断）',
    control: 'persistence.enabled',
    controlKey: 'persistence.enabled + session_trace',
    clearVia: '记录页「清空记录」删除 results.jsonl',
    clearOwner: 'clear_results',
    description: '保存 /constraints 与 /rewrite* 生成结果；无痕或关闭持久化时不追加。',
  },
  {
    id: 'history',
    name: '预览历史',
    location: '内存（进程内最近 20 条）',
    scope: 'server-memory',
    textBearing: true,
    limit: '最多 20 条；单条正文最多 4000 字符',
    control: 'persistence.enabled',
    controlKey: 'persistence.enabled + session_trace',
    clearVia: '/session/close 清除窗口对应条目；进程退出清空',
    clearOwner: 'session_close',
    description: '保存 /preview 与 /constraints 的原文摘要；无痕或关闭持久化时不保留。',
  },
  {
    id: 'session',
    name: '会话与预览缓存',
    location: '内存 SessionStore / PreviewRoute 预览表 / 请求去重与会话代际',
    scope: 'server-memory',
    textBearing: true,
    limit: 'SessionStore 每会话 20 条、每批 64 条；按会话清理',
    control: 'persistence.enabled',
    controlKey: 'persistence.enabled + session_trace',
    clearVia: '/session/close 或窗口 pagehide/beforeunload 通知清理',
    clearOwner: 'session_close',
    description: '宿主提交的会话引用、预览快照与改写去重内存表；无痕不写入。',
  },
  {
    id: 'idempotency',
    name: '幂等去重表',
    location: '内存 + ~/.dsh/prompt-enhancer/idempotency.json',
    scope: 'server-disk',
    textBearing: false,
    limit: '最多 500 条；TTL 10 分钟',
    control: 'persistence.enabled',
    controlKey: 'persistence.enabled + session_trace',
    clearVia: '/session/close 清除会话条目；过期条目自动淘汰',
    clearOwner: 'session_close',
    description: '保存请求去重键与时间戳，不保存正文；无痕或关闭持久化时既不读也不写。',
  },
  {
    id: 'cloudCache',
    name: '云端草稿缓存',
    location: '内存 CloudCache（按项目/会话/规则/语言/模型/授权隔离）',
    scope: 'server-memory',
    textBearing: true,
    limit: '最多 50 条',
    control: 'persistence.enabled',
    controlKey: 'persistence.enabled + cloudCache + session_trace + 授权',
    clearVia: '授权/提供商/会话/项目变化触发失效；/session/close 按会话清除',
    clearOwner: 'session_close',
    description: '缓存已通过授权的云端改写草稿；拒绝、无痕或关闭持久化时不读不写。',
  },
  {
    id: 'feedback',
    name: '反馈统计',
    location: '~/.dsh/prompt-enhancer/feedback.jsonl',
    scope: 'server-disk',
    textBearing: true,
    limit: '按事件追加；默认仅 verdict/id/intent/tier/noop 与固定原因枚举，无正文；仅用户显式选择分享原文时该行含 sharedOriginal（≤20000 字符原文），随删除 feedback.jsonl / 清除全部文本一并清除',
    control: 'persistence.enabled',
    controlKey: 'persistence.enabled + session_trace',
    clearVia: '默认仅 verdict/id/intent/tier/noop 与固定原因枚举，无正文；仅用户显式选择分享原文时该行含 sharedOriginal（≤20000 字符原文），随删除 feedback.jsonl / 清除全部文本一并清除；无痕或关闭持久化时不追加',
    clearOwner: 'config',
    description: '默认仅记录 verdict/id/intent/tier/noop 与固定原因枚举（无正文、不保存原文）；仅当用户显式选择分享原文时才写入 sharedOriginal（≤20000 字符原文），并随删除 feedback.jsonl / 清除全部文本一并清除；无痕或关闭持久化时不追加。',
  },
  {
    id: 'audit',
    name: '访问审计',
    location: '~/.dsh/prompt-enhancer/audit.jsonl',
    scope: 'server-disk',
    textBearing: false,
    limit: '内存 200 条，按事件追加',
    control: 'telemetry.enabled',
    controlKey: 'telemetry.enabled + session_trace',
    clearVia: '手动删除 audit.jsonl',
    clearOwner: 'config',
    description: '只记录入口/动作/决策/拒绝类别与时间，不含正文或密钥；无痕会话不追加。',
  },
  {
    id: 'diagnostics',
    name: '诊断与探针',
    location: '~/.dsh/prompt-enhancer/*.json（stats.json、mount.json、client-probe.json、providers.json、model-health.json、secret.json）',
    scope: 'server-disk',
    textBearing: false,
    limit: '覆盖式快照；错误诊断仅保留分类与耗时',
    control: 'none',
    controlKey: '无痕时仅允许不含正文/密钥/真实路径的计数分类',
    clearVia: '手动删除对应诊断文件；测试通过 stateDir/probeDir 注入临时目录',
    clearOwner: 'config',
    description: '统一写入 stateDir/probeDir；不含原文、密钥、URL query 或真实路径明文。',
  },
  {
    id: 'serviceConfig',
    name: '服务配置',
    location: '~/.dsh/prompt-enhancer/providers.json 与 secret.json',
    scope: 'server-disk',
    textBearing: false,
    limit: '按配置保存；密钥仅本地存储',
    control: 'none',
    controlKey: 'provider 保存/删除/切换触发缓存失效',
    clearVia: '配置页删除 profile 或手动删除文件',
    clearOwner: 'config',
    description: '只保存模型提供商配置与本地密钥，不保存用户正文。',
  },
]);

/**
 * C08：可清理层的元数据单一真源（id 与 RETENTION_LAYERS 对齐，另含 host 宿主层）。
 * 仅描述清理范围与归属，不改变 C07 的留存语义。
 */
export interface CleanupLayerMeta {
  id: string;
  label: string;
  owner: 'server' | 'client' | 'service' | 'host';
  preserved: boolean;
  reason?: string;
}

export const CLEANUP_LAYERS: readonly CleanupLayerMeta[] = Object.freeze([
  { id: 'results', label: '改写结果', owner: 'server', preserved: false },
  { id: 'history', label: '预览历史', owner: 'server', preserved: false },
  { id: 'session', label: '会话与预览缓存', owner: 'server', preserved: false },
  { id: 'cloudCache', label: '云端草稿缓存', owner: 'server', preserved: false },
  { id: 'idempotency', label: '幂等去重表', owner: 'server', preserved: false },
  { id: 'feedback', label: '反馈统计', owner: 'server', preserved: false },
  { id: 'audit', label: '访问审计', owner: 'server', preserved: false },
  { id: 'diagnostics', label: '诊断与探针', owner: 'server', preserved: false },
  { id: 'client.versions', label: '客户端改写版本', owner: 'client', preserved: false, reason: 'client_side_clear_required' },
  { id: 'serviceConfig', label: '服务配置', owner: 'service', preserved: true, reason: 'service_config_kept' },
  { id: 'host', label: '宿主数据', owner: 'host', preserved: true, reason: 'host_owned' },
]);

export const RETENTION_NOTICE =
  '本插件会在本机保存有限的改写版本、结果、历史、会话缓存、幂等键、反馈统计、审计与诊断信息；' +
  '反馈默认只保存原因分类/计数，不保存原文，仅用户显式选择分享原文时才写入并随删除 feedback.jsonl 或清除全部文本清除；' +
  '项目级场景偏好只保存模板选择标识，不含原文或生成结果，随清除版本或清除全部文本清除；' +
  '可在面板打开「无痕」立即清空当前窗口的改写版本并停止新增正文留存，' +
  '可在记录页清空 results.jsonl，/session/close 会清理本窗口的服务端临时态，' +
  '也可手动删除 ~/.dsh/prompt-enhancer/ 下对应文件。';

export const RETENTION_FIRST_USE_HINT =
  '首次使用说明：' +
  RETENTION_NOTICE +
  ' 关闭 persistence.enabled 会停止全部服务端正文层与客户端版本留存；audit 仍仅由 telemetry.enabled 控制。';

export interface RetentionInfo {
  ok: true;
  layers: readonly RetentionLayer[];
  notice: string;
  firstUseNotice: string;
  persistenceEnabled: boolean;
  telemetryEnabled: boolean;
  traceNotice: string;
  clearSummary: string[];
}

export function buildRetentionInfo(options: {
  persistenceEnabled: boolean;
  telemetryEnabled: boolean;
}): RetentionInfo {
  return {
    ok: true,
    layers: RETENTION_LAYERS.map((layer) => ({
      ...layer,
      enabled:
        layer.id === 'audit'
          ? options.telemetryEnabled
          : layer.id === 'diagnostics' || layer.id === 'serviceConfig'
            ? true
            : options.persistenceEnabled,
    })),
    notice: RETENTION_NOTICE,
    firstUseNotice: RETENTION_FIRST_USE_HINT,
    persistenceEnabled: options.persistenceEnabled,
    telemetryEnabled: options.telemetryEnabled,
    traceNotice: '会话无痕仅保存在内存，不写磁盘或 localStorage；关闭、/session/close 或窗口卸载后自动清除。',
    clearSummary: RETENTION_LAYERS.map((layer) => `${layer.name}：${layer.clearVia}`),
  };
}

/** C09：项目 ID 仅取规范化 cwd 的 SHA-256 前 16 位，不返回原始路径。 */
export function projectIdForCwd(cwd: string): string {
  const normalized = normalizePath(String(cwd ?? '').trim());
  return sha256(normalized).slice(0, 16);
}

export interface SessionTraceWindow {
  trace: boolean;
  hostSessionId?: string;
  hostExplicit: boolean;
  boundWasFallback: boolean;
}

export interface TraceSetResult {
  ok: true;
  sessionId: string;
  trace: boolean;
  hostSessionId: string | null;
  hostBound: boolean;
  releasedHostSessionId?: string | null;
}

export interface HostSessionObservation {
  hostSessionId: string;
  autoExtended: boolean;
  windowSessionId?: string;
  hostBound: boolean;
}

/**
 * 会话无痕内存登记表。
 *
 * - 窗口本身与其绑定的宿主机 sessionId 都进入 trace 集合；
 * - 仅当恰好一个开启无痕的窗口且绑定为空/旧 fallback 时，观测到新宿主 sessionId 才自动延伸；
 * - 任何状态都不落盘、不写 localStorage。
 */
export class SessionTraceRegistry {
  private readonly windows = new Map<string, SessionTraceWindow>();
  private hostSessionId: string | undefined;
  private fallbackHostSessionId: string | undefined;
  private lastAutoExtension: { windowSessionId: string; hostSessionId: string } | null = null;

  setCurrentHostSession(sessionId?: string, fallbackSessionId?: string): void {
    const next = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (fallbackSessionId !== undefined) {
      const fb = String(fallbackSessionId ?? '').trim();
      this.fallbackHostSessionId = fb.length > 0 ? fb : undefined;
    }
    if (next.length > 0) this.hostSessionId = next;
  }

  getCurrentHostSessionId(): string | undefined {
    return this.hostSessionId;
  }

  getLastAutoExtension(): { windowSessionId: string; hostSessionId: string } | null {
    return this.lastAutoExtension;
  }

  private hasOtherTraceForHost(hostSessionId: string, exceptWindowId: string): boolean {
    for (const [windowId, entry] of this.windows) {
      if (windowId === exceptWindowId) continue;
      if (entry.trace && entry.hostSessionId === hostSessionId) return true;
    }
    return false;
  }

  isTraced(sessionId?: string): boolean {
    const id = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (id.length === 0) return false;
    for (const [windowId, entry] of this.windows) {
      if (!entry.trace) continue;
      if (windowId === id) return true;
      if (entry.hostSessionId === id) return true;
    }
    return false;
  }

  getWindow(sessionId?: string): SessionTraceWindow | undefined {
    const id = typeof sessionId === 'string' ? sessionId.trim() : '';
    return id.length > 0 ? this.windows.get(id) : undefined;
  }

  traceStateFor(sessionId?: string): {
    enabled: boolean;
    hostBound: boolean;
    hostSessionId: string | null;
    windowSessionId: string | null;
  } {
    const id = typeof sessionId === 'string' ? sessionId.trim() : '';
    const entry = id.length > 0 ? this.windows.get(id) : undefined;
    const hostSessionId = entry?.hostSessionId ?? this.hostSessionId ?? null;
    return {
      enabled: id.length > 0 ? this.isTraced(id) : false,
      hostBound: Boolean(entry?.trace && entry.hostSessionId),
      hostSessionId,
      windowSessionId: entry ? id : null,
    };
  }

  setTrace(input: {
    sessionId: string;
    trace: boolean;
    hostSessionId?: string;
    currentHostSessionId?: string;
  }): TraceSetResult {
    const sessionId = String(input.sessionId ?? '').trim();
    const explicitHost = typeof input.hostSessionId === 'string' ? input.hostSessionId.trim() : '';
    const currentHost = typeof input.currentHostSessionId === 'string' ? input.currentHostSessionId.trim() : '';
    if (currentHost.length > 0) this.hostSessionId = currentHost;

    const previous = this.windows.get(sessionId);
    if (!input.trace) {
      this.windows.delete(sessionId);
      let releasedHost = previous?.trace ? previous.hostSessionId ?? null : null;
      // 同时释放所有把该 id 当作宿主绑定的窗口，避免残留无痕范围。
      for (const entry of this.windows.values()) {
        if (entry.trace && entry.hostSessionId === sessionId) {
          entry.hostSessionId = undefined;
          entry.boundWasFallback = false;
          entry.hostExplicit = false;
          if (!releasedHost) releasedHost = sessionId;
        }
      }
      return {
        ok: true,
        sessionId,
        trace: false,
        hostSessionId: null,
        hostBound: false,
        ...(releasedHost ? { releasedHostSessionId: releasedHost } : {}),
      };
    }

    const targetHost = explicitHost || currentHost;
    const fallback = this.fallbackHostSessionId;
    const boundWasFallback = Boolean(targetHost && fallback && targetHost === fallback);
    this.windows.set(sessionId, {
      trace: true,
      ...(targetHost ? { hostSessionId: targetHost } : {}),
      hostExplicit: Boolean(explicitHost),
      boundWasFallback,
    });
    return {
      ok: true,
      sessionId,
      trace: true,
      hostSessionId: targetHost || null,
      hostBound: Boolean(targetHost),
    };
  }

  observeHostSessionId(observed: string, fallbackSessionId?: string): HostSessionObservation {
    const next = String(observed ?? '').trim();
    if (fallbackSessionId !== undefined) {
      const fb = String(fallbackSessionId ?? '').trim();
      this.fallbackHostSessionId = fb.length > 0 ? fb : undefined;
    }
    if (next.length === 0) {
      return {
        hostSessionId: next,
        autoExtended: false,
        hostBound: false,
      };
    }
    this.hostSessionId = next;
    const activeWindows = [...this.windows.entries()].filter(([, entry]) => entry.trace);
    if (activeWindows.length !== 1) {
      this.lastAutoExtension = null;
      return {
        hostSessionId: next,
        autoExtended: false,
        hostBound: activeWindows.some(([, entry]) => entry.hostSessionId === next),
      };
    }
    const [windowId, entry] = activeWindows[0]!;
    const fallback = this.fallbackHostSessionId;
    const eligible =
      !entry.hostSessionId || entry.boundWasFallback || (fallback !== undefined && entry.hostSessionId === fallback);
    if (!eligible) {
      this.lastAutoExtension = null;
      return {
        hostSessionId: next,
        autoExtended: false,
        windowSessionId: windowId,
        hostBound: entry.hostSessionId === next,
      };
    }
    if (entry.hostSessionId === next) {
      entry.hostExplicit = false;
      entry.boundWasFallback = false;
      this.lastAutoExtension = null;
      return { hostSessionId: next, autoExtended: false, windowSessionId: windowId, hostBound: true };
    }
    entry.hostSessionId = next;
    entry.hostExplicit = false;
    entry.boundWasFallback = false;
    this.lastAutoExtension = { windowSessionId: windowId, hostSessionId: next };
    return {
      hostSessionId: next,
      autoExtended: true,
      windowSessionId: windowId,
      hostBound: true,
    };
  }

  clearSession(sessionId: string): number {
    const id = String(sessionId ?? '').trim();
    if (id.length === 0) return 0;
    let removed = 0;
    if (this.windows.delete(id)) removed += 1;
    for (const [windowId, entry] of [...this.windows.entries()]) {
      if (entry.hostSessionId === id) {
        this.windows.delete(windowId);
        removed += 1;
      }
    }
    if (removed > 0) this.lastAutoExtension = null;
    return removed;
  }

  clearAll(): void {
    this.windows.clear();
    this.lastAutoExtension = null;
  }

  snapshot(): Array<{ windowSessionId: string; trace: boolean; hostSessionId: string | null; hostBound: boolean }> {
    return [...this.windows.entries()].map(([windowSessionId, entry]) => ({
      windowSessionId,
      trace: entry.trace,
      hostSessionId: entry.hostSessionId ?? null,
      hostBound: Boolean(entry.trace && entry.hostSessionId),
    }));
  }
}

/** 诊断/错误文本脱敏：homedir→~、剥 URL query、apiKey/sk-/Bearer、折叠绝对路径并截断。 */
export function sanitizeDiagnosticText(value: unknown, options: { homeDir?: string } = {}): string {
  let text = String(value ?? '');
  try {
    const home = options.homeDir || homedir();
    if (home) {
      const forms = [home, home.replace(/\\/g, '/'), home.replace(/\//g, '\\')];
      for (const form of forms) {
        if (form.length > 1) {
          text = text.split(form).join('~');
        }
      }
    }
  } catch {
    // ignore
  }
  // URL：剥离 query/fragment，保留 scheme/host/path 形态
  text = text.replace(/\b(https?:\/\/[^\s"'<>?#]+)(?:\?[^\s"'<>#]*)?(?:#[^\s"'<>]*)?/gi, (match, base: string) => {
    return /[?#]/.test(match) ? `${base}?[redacted]` : base;
  });
  // 常见密钥形态
  text = text.replace(/\bsk-[A-Za-z0-9._-]{4,}\b/g, 'sk-[redacted]');
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, 'Bearer [redacted]');
  text = text.replace(/\b(api[_-]?key|apikey|token|secret|password)\s*[:=]\s*[^\s,;'"&]+/gi, '$1=[redacted]');
  // 绝对路径（Windows 盘符或 Unix 多段路径）统一折叠
  text = text.replace(/\b[A-Za-z]:[\\/][^\s"'<>，。;；]+/g, '~');
  text = text.replace(/(^|[\s("'=:])\/(?:[^\s"'<>，。;；/]+\/)+[^\s"'<>，。;；]*/g, '$1~');
  text = text.replace(/[\r\n\t]+/g, ' ').trim();
  if (text.length > 240) text = `${text.slice(0, 237)}...`;
  return text;
}

/** 仅保留错误分类，不夹带 message/stack/正文/路径。 */
export function diagnosticErrorCategory(error: unknown, fallback = 'error'): string {
  const raw = error && typeof error === 'object' && 'name' in error ? String((error as { name?: unknown }).name ?? '') : '';
  const safe = raw.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 48);
  return safe.length > 0 ? safe : fallback;
}