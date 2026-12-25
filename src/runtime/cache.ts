import type { DraftCache, LocalDraft } from '../core/pipeline.js';

/** C09：缓存结构版本；旧结构条目直接丢弃，不跨升级复用。 */
export const CLOUD_CACHE_SCHEMA = 2;

export interface CloudCacheMeta {
  projectId?: string;
  sessionId?: string;
}

interface CacheEntry {
  schema: number;
  draft: LocalDraft;
  projectId: string;
  sessionId: string;
}

/**
 * 云端结果的进程内 LRU 缓存。
 * 只缓存“已通过守卫”的结果，键由 pipeline 计算；命中时直接复用，减少延迟与成本。
 */
export class CloudCache implements DraftCache {
  private readonly entries = new Map<string, CacheEntry>();
  private hits = 0;
  private misses = 0;
  /** 失效代际：每次全量/按 scope 清除都会递增 */
  public epoch = 0;

  constructor(private readonly maxEntries = 50) {}

  get(key: string): LocalDraft | undefined {
    const record = this.entries.get(key);
    if (!record || record.schema !== CLOUD_CACHE_SCHEMA || !record.draft) {
      if (record) this.entries.delete(key);
      this.misses += 1;
      return undefined;
    }
    this.hits += 1;
    // 命中后移到队尾，维持 LRU
    this.entries.delete(key);
    this.entries.set(key, record);
    return record.draft;
  }

  set(key: string, draft: LocalDraft, meta?: CloudCacheMeta): void {
    const entry: CacheEntry = {
      schema: CLOUD_CACHE_SCHEMA,
      draft,
      projectId: String(meta?.projectId ?? ''),
      sessionId: String(meta?.sessionId ?? ''),
    };
    this.entries.delete(key);
    this.entries.set(key, entry);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (!oldest) break;
      this.entries.delete(oldest);
    }
  }

  clearScope(scope: { projectId?: string; sessionId?: string } = {}): number {
    const projectId = scope.projectId === undefined ? undefined : String(scope.projectId ?? '').trim();
    const sessionId = scope.sessionId === undefined ? undefined : String(scope.sessionId ?? '').trim();
    let removed = 0;
    for (const [key, entry] of [...this.entries.entries()]) {
      if (projectId !== undefined && entry.projectId !== projectId) continue;
      if (sessionId !== undefined && entry.sessionId !== sessionId) continue;
      this.entries.delete(key);
      removed += 1;
    }
    this.epoch += 1;
    return removed;
  }

  stats(): { size: number; hits: number; misses: number; epoch: number; schema: number } {
    return {
      size: this.entries.size,
      hits: this.hits,
      misses: this.misses,
      epoch: this.epoch,
      schema: CLOUD_CACHE_SCHEMA,
    };
  }

  clear(): void {
    this.entries.clear();
    this.hits = 0;
    this.misses = 0;
    this.epoch += 1;
  }
}