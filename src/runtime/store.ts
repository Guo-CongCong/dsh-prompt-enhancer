import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { SessionSnapshot } from '../types.js';
import { sha256 } from '../core/text.js';

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

/**
 * 会话快照仓库。约束（§4.2）：不持有跨会话可变状态；对外只给不可变快照。
 * 内存快照是原文回退的兜底，宿主 sessions 不支持挂载引用时仍然可用。
 */
export class SessionStore {
  private readonly buckets = new Map<string, SessionSnapshot[]>();

  constructor(
    private readonly maxSnapshotsPerSession = 20,
    private readonly maxSessions = 64,
  ) {}

  record(snapshot: SessionSnapshot): Readonly<SessionSnapshot> {
    const frozen = deepFreeze({
      ...snapshot,
      changes: [...snapshot.changes],
      placeholders: [...snapshot.placeholders],
      guard: { ...snapshot.guard, missingSlots: [...snapshot.guard.missingSlots], newFacts: [...snapshot.guard.newFacts], failures: [...snapshot.guard.failures] },
    });
    const bucket = this.buckets.get(snapshot.sessionId) ?? [];
    if (!bucket.some((item) => item.turnId === snapshot.turnId)) {
      bucket.push(frozen);
      if (bucket.length > this.maxSnapshotsPerSession) bucket.shift();
    }
    this.buckets.set(snapshot.sessionId, bucket);
    this.evictSessions();
    return frozen;
  }

  latest(sessionId: string): SessionSnapshot | undefined {
    const bucket = this.buckets.get(sessionId);
    return bucket && bucket.length > 0 ? bucket[bucket.length - 1] : undefined;
  }

  history(sessionId: string): readonly SessionSnapshot[] {
    return this.buckets.get(sessionId) ?? [];
  }

  findByTurn(sessionId: string, turnId: string): SessionSnapshot | undefined {
    return this.buckets.get(sessionId)?.find((item) => item.turnId === turnId);
  }

  markReverted(sessionId: string, turnId?: string): SessionSnapshot | undefined {
    const bucket = this.buckets.get(sessionId);
    if (!bucket || bucket.length === 0) return undefined;
    const target = turnId ? bucket.find((item) => item.turnId === turnId) : bucket[bucket.length - 1];
    if (!target) return undefined;
    // 快照本身冻结，替换为带 reverted 标记的新快照，保持不可变语义
    const updated = deepFreeze({ ...target, reverted: true });
    const index = bucket.indexOf(target);
    if (index >= 0) bucket[index] = updated;
    return updated;
  }

  sessionCount(): number {
    return this.buckets.size;
  }

  /** C06：关闭单个会话时立即释放其快照；其它会话与 20×64 上限保持不变。 */
  clearSession(sessionId: string): number {
    const bucket = this.buckets.get(sessionId);
    if (!bucket) return 0;
    this.buckets.delete(sessionId);
    return bucket.length;
  }

  clear(): void {
    this.buckets.clear();
  }

  private evictSessions(): void {
    while (this.buckets.size > this.maxSessions) {
      const oldest = this.buckets.keys().next().value as string | undefined;
      if (!oldest) return;
      this.buckets.delete(oldest);
    }
  }
}

/**
 * 幂等仓库：键 = 会话 + 轮次 + 原文哈希。
 * 落盘只存键的哈希，不存正文（§6.1 I5）。
 */
export class IdempotencyStore {
  private readonly entries = new Map<string, number>();
  /** 运行期按会话索引指纹，支持 closeSession 清理；落盘仍只存指纹与时间 */
  private readonly sessionIndex = new Map<string, Set<string>>();
  private loaded = false;

  constructor(
    private readonly options: {
      enabled: boolean;
      path?: string | null;
      ttlMs?: number;
      maxEntries?: number;
      now?: () => number;
    },
  ) {}

  static key(sessionId: string, turnId: string, rawText: string): string {
    return `${sessionId}\u0000${turnId}\u0000${sha256(rawText)}`;
  }

  has(key: string): boolean {
    // C07：persistence.enabled=false 时幂等表内存与落盘均停用
    if (!this.options.enabled) return false;
    this.ensureLoaded();
    const ts = this.entries.get(this.fingerprint(key));
    if (ts === undefined) return false;
    const ttl = this.options.ttlMs ?? 24 * 60 * 60 * 1000;
    if (this.now() - ts > ttl) {
      this.entries.delete(this.fingerprint(key));
      return false;
    }
    return true;
  }

  add(key: string): void {
    // C07：persistence.enabled=false 时不写内存索引也不落盘
    if (!this.options.enabled) return;
    this.ensureLoaded();
    const fp = this.fingerprint(key);
    this.entries.set(fp, this.now());
    const sessionId = IdempotencyStore.sessionOf(key);
    if (sessionId.length > 0) {
      let set = this.sessionIndex.get(sessionId);
      if (!set) {
        set = new Set<string>();
        this.sessionIndex.set(sessionId, set);
      }
      set.add(fp);
    }
    while (this.entries.size > (this.options.maxEntries ?? 2000)) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (!oldest) break;
      this.entries.delete(oldest);
      for (const [sid, set] of this.sessionIndex) {
        if (set.delete(oldest) && set.size === 0) this.sessionIndex.delete(sid);
      }
    }
    this.persist();
  }

  /** 仅清内存中该会话的幂等指纹；返回删除条数。 */
  clearSession(sessionId: string): number {
    this.ensureLoaded();
    const set = this.sessionIndex.get(sessionId);
    if (!set) return 0;
    let removed = 0;
    for (const fp of set) {
      if (this.entries.delete(fp)) removed += 1;
    }
    this.sessionIndex.delete(sessionId);
    if (removed > 0) this.persist();
    return removed;
  }

  private static sessionOf(key: string): string {
    const index = key.indexOf('\u0000');
    return index > 0 ? key.slice(0, index) : '';
  }

  size(): number {
    this.ensureLoaded();
    return this.entries.size;
  }

  /**
 * C08：清空全部内存条目并删除 idempotency.json（不是回写空文件），loaded=true 防止旧文件重载。
 * ENOENT 视为成功 removed:0；失败的删除错误通过 errorCode 返回，不抛异常。
 */
  clear(): { removed: number; errorCode?: string } {
    this.entries.clear();
    this.sessionIndex.clear();
    this.loaded = true;
    const path = this.options.path;
    if (!path) return { removed: 0 };
    try {
      unlinkSync(path);
      return { removed: 1 };
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code ?? '') : '';
      if (code === 'ENOENT') return { removed: 0 };
      return { removed: 0, errorCode: code || 'cleanup_failed' };
    }
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  /** 指纹必须跨进程稳定，否则重启后无法命中；存的是哈希，不可逆推原文 */
  private fingerprint(key: string): string {
    return sha256(key).slice(0, 32);
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.options.enabled || !this.options.path) return;
    try {
      const parsed = JSON.parse(readFileSync(this.options.path, 'utf8')) as { entries?: Array<{ k?: string; t?: number }> };
      for (const item of parsed.entries ?? []) {
        if (typeof item.k === 'string' && typeof item.t === 'number') this.entries.set(item.k, item.t);
      }
    } catch {
      // 首次运行或文件损坏：从空开始，不阻塞
    }
  }

  private persist(): void {
    if (!this.options.enabled || !this.options.path) return;
    try {
      mkdirSync(dirname(this.options.path), { recursive: true });
      const payload = JSON.stringify({
        version: 1,
        entries: [...this.entries.entries()].map(([k, t]) => ({ k, t })),
      });
      const tmp = `${this.options.path}.tmp`;
      writeFileSync(tmp, payload, 'utf8');
      renameSync(tmp, this.options.path);
    } catch {
      // 落盘失败只影响跨进程幂等，不影响本轮
    }
  }
}
