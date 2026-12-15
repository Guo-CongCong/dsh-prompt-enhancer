import type { DraftCache, LocalDraft } from '../core/pipeline.js';

/**
 * 云端结果的进程内 LRU 缓存。
 * 只缓存“已通过守卫”的结果，键由 pipeline 计算；命中时直接复用，减少延迟与成本。
 */
export class CloudCache implements DraftCache {
  private readonly entries = new Map<string, LocalDraft>();
  private hits = 0;
  private misses = 0;

  constructor(private readonly maxEntries = 50) {}

  get(key: string): LocalDraft | undefined {
    const value = this.entries.get(key);
    if (!value) {
      this.misses += 1;
      return undefined;
    }
    this.hits += 1;
    // 命中后移到队尾，维持 LRU
    this.entries.delete(key);
    this.entries.set(key, value);
    return value;
  }

  set(key: string, draft: LocalDraft): void {
    this.entries.delete(key);
    this.entries.set(key, draft);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (!oldest) break;
      this.entries.delete(oldest);
    }
  }

  stats(): { size: number; hits: number; misses: number } {
    return { size: this.entries.size, hits: this.hits, misses: this.misses };
  }

  clear(): void {
    this.entries.clear();
    this.hits = 0;
    this.misses = 0;
  }
}
