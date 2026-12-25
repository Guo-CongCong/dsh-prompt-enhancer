import { appendFileSync, mkdirSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { AuditRecord, ResultStatus, Tier } from '../types.js';
import { sha256 } from '../core/text.js';

export interface AuditInput {
  sessionId: string;
  tier: Tier;
  status: ResultStatus;
  durationMs: number;
  changeCount: number;
}

/**
 * 审计记录只回答“为什么模型理解错了”，不记录用户说了什么（§5.4）。
 * 六个字段，任何扩展都必须先过隐私评审。
 */
export class AuditSink {
  private readonly ring: AuditRecord[] = [];
  private readonly salt: string;
  private readonly clock: () => number;

  constructor(
    private readonly options: { path?: string | null; enabled: boolean; clock?: () => number; salt?: string },
  ) {
    this.clock = options.clock ?? (() => Date.now());
    this.salt = options.salt ?? randomBytes(8).toString('hex');
  }

  record(input: AuditInput): AuditRecord {
    const record: AuditRecord = {
      ts: new Date(this.clock()).toISOString(),
      sessionHash: sha256(`${this.salt}:${input.sessionId}`).slice(0, 16),
      tier: input.tier,
      status: input.status,
      durationMs: Math.max(0, Math.round(input.durationMs)),
      changeCount: input.changeCount,
    };
    this.ring.push(record);
    if (this.ring.length > 200) this.ring.shift();
    this.append(record);
    return record;
  }

  recent(limit = 20): readonly AuditRecord[] {
    return this.ring.slice(-limit);
  }

  /** C08：清空内存 ring 并删除 audit.jsonl；ENOENT 视为成功 removed:0。 */
  clear(): { removed: number; errorCode?: string } {
    this.ring.length = 0;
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

  private append(record: AuditRecord): void {
    if (!this.options.enabled || !this.options.path) return;
    try {
      mkdirSync(dirname(this.options.path), { recursive: true });
      appendFileSync(this.options.path, `${JSON.stringify(record)}\n`, 'utf8');
    } catch {
      // 审计写失败不影响主链路
    }
  }
}

/** headless profile 的结构化输出：一行一条，无正文 */
export function headlessRecordLine(record: AuditRecord): string {
  return JSON.stringify({
    event: 'prompt_enhance',
    session: record.sessionHash,
    tier: record.tier,
    status: record.status,
    ms: record.durationMs,
    changes: record.changeCount,
  });
}
