/**
 * C03：所有生成入口共用的纯输入校验器。
 *
 * 只做确定性校验，不发请求、不读写磁盘、不记录原文。
 * 拒绝结果只带字段名、原因类别以及长度上限/实际长度；敏感命中只带字段与敏感 kind。
 */
import { findSensitiveHits } from './preprocess.js';
import type { ResolvedConfig } from '../types.js';

/** 待发送上下文序列化后的硬上限（常量，不新增配置键） */
export const CONTEXT_MAX_CHARS = 2000;

export type InputGuardCode =
  | 'empty_text'
  | 'invalid_field'
  | 'field_too_long'
  | 'composed_too_long'
  | 'sensitive_blocked';

export type InputGuardLegacyError =
  | 'empty_text'
  | 'invalid_field'
  | 'too_long'
  | 'sensitive_blocked'
  | 'refine_missing_input';

export interface InputGuardIssue {
  ok: false;
  code: InputGuardCode;
  error: InputGuardLegacyError;
  reason: string;
  field: string;
  max?: number;
  actual?: number;
  /** 敏感命中只返回 kind，不返回原文或命中片段 */
  kind?: string;
}

export interface InputGuardPass {
  ok: true;
}

export type InputGuardResult = InputGuardPass | InputGuardIssue;

/** 供路由统一转成响应/流式 error 事件；只携带 InputGuardIssue。 */
export class InputGuardError extends Error {
  readonly issue: InputGuardIssue;

  constructor(issue: InputGuardIssue) {
    super(issue.error);
    this.name = 'InputGuardError';
    this.issue = issue;
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function invalidField(field: string): InputGuardIssue {
  return { ok: false, code: 'invalid_field', error: 'invalid_field', reason: 'invalid_field', field };
}

export function emptyField(field: string, legacy: InputGuardLegacyError = 'empty_text'): InputGuardIssue {
  return { ok: false, code: 'empty_text', error: legacy, reason: 'empty_text', field };
}

function tooLong(field: string, max: number, actual: number, composed = false): InputGuardIssue {
  const code: InputGuardCode = composed ? 'composed_too_long' : 'field_too_long';
  return {
    ok: false,
    code,
    error: code === 'composed_too_long' ? 'too_long' : 'too_long',
    reason: code,
    field,
    max,
    actual,
  };
}

function sensitive(field: string, text: string): InputGuardIssue | null {
  const hits = findSensitiveHits(text);
  if (hits.length === 0) return null;
  const issue: InputGuardIssue = {
    ok: false,
    code: 'sensitive_blocked',
    error: 'sensitive_blocked',
    reason: 'sensitive_blocked',
    field,
    kind: hits[0]!.kind,
  };
  return issue;
}

export function guardRequiredText(
  field: string,
  value: unknown,
  max: number,
  options: { legacyEmpty?: InputGuardLegacyError } = {},
): InputGuardResult {
  if (typeof value !== 'string') return invalidField(field);
  if (value.trim().length === 0) return emptyField(field, options.legacyEmpty ?? 'empty_text');
  if (value.length > max) return tooLong(field, max, value.length);
  const hit = sensitive(field, value);
  if (hit) return hit;
  return { ok: true };
}

export function guardOptionalText(field: string, value: unknown, max: number): InputGuardResult {
  if (value === undefined) return { ok: true };
  if (typeof value !== 'string') return invalidField(field);
  if (value.length > max) return tooLong(field, max, value.length);
  const hit = sensitive(field, value);
  if (hit) return hit;
  return { ok: true };
}

export function guardContext(context: unknown): InputGuardResult {
  if (context === undefined) return { ok: true };
  let serialized: string;
  if (typeof context === 'string') {
    serialized = context;
  } else {
    if (!isPlainObject(context) && !Array.isArray(context)) return invalidField('context');
    try {
      const encoded = JSON.stringify(context);
      if (typeof encoded !== 'string') return invalidField('context');
      serialized = encoded;
    } catch {
      return invalidField('context');
    }
  }
  if (serialized.length > CONTEXT_MAX_CHARS) {
    return tooLong('context', CONTEXT_MAX_CHARS, serialized.length);
  }
  const hit = sensitive('context', serialized);
  if (hit) return hit;
  return { ok: true };
}

export function guardOptionalId(field: string, value: unknown): InputGuardResult {
  if (value === undefined) return { ok: true };
  if (typeof value !== 'string') return invalidField(field);
  return { ok: true };
}

function maxComposedChars(config: ResolvedConfig): number {
  return config.values.maxInputChars + config.values.maxOutputChars;
}

export function guardComposedText(field: string, value: unknown, config: ResolvedConfig): InputGuardResult {
  if (typeof value !== 'string') return invalidField(field);
  const max = maxComposedChars(config);
  if (value.length > max) return tooLong(field, max, value.length, true);
  const hit = sensitive(field, value);
  if (hit) return hit;
  return { ok: true };
}

/** host submit 的纯校验：text 为源文，上限 maxInputChars。 */
export function validateSubmitInput(input: unknown, config: ResolvedConfig): InputGuardResult {
  if (!isPlainObject(input)) return invalidField('body');
  return guardRequiredText('text', input.text, config.values.maxInputChars);
}

/** POST /preview */
export function validatePreviewBody(body: unknown, config: ResolvedConfig): InputGuardResult {
  if (!isPlainObject(body)) return invalidField('body');
  const id = guardOptionalId('sessionId', body.sessionId);
  if (!id.ok) return id;
  const requestId = guardOptionalId('requestId', body.requestId);
  if (!requestId.ok) return requestId;
  const text = guardRequiredText('text', body.text, config.values.maxInputChars);
  if (!text.ok) return text;
  return guardContext(body.context);
}

/** POST /constraints */
export function validateConstraintsBody(body: unknown, config: ResolvedConfig): InputGuardResult {
  if (!isPlainObject(body)) return invalidField('body');
  const id = guardOptionalId('sessionId', body.sessionId);
  if (!id.ok) return id;
  const requestId = guardOptionalId('requestId', body.requestId);
  if (!requestId.ok) return requestId;
  const text = guardRequiredText('text', body.text, config.values.maxInputChars);
  if (!text.ok) return text;
  return guardContext(body.context);
}

/** POST /rewrite 与 /rewrite/stream 的入口校验（普通与流式共用）。 */
export function validateRewriteBody(body: unknown, config: ResolvedConfig): InputGuardResult {
  if (!isPlainObject(body)) return invalidField('body');
  for (const field of ['sessionId', 'requestId'] as const) {
    const id = guardOptionalId(field, body[field]);
    if (!id.ok) return id;
  }
  const rawStage = body.stage;
  if (rawStage !== undefined) {
    if (typeof rawStage !== 'string' || !['raw', 'expand', 'refine'].includes(rawStage)) {
      return invalidField('stage');
    }
  }
  const stage: 'raw' | 'expand' | 'refine' =
    rawStage === undefined ? 'raw' : (rawStage as 'raw' | 'expand' | 'refine');

  for (const field of ['text', 'sourceText', 'constraintText'] as const) {
    const value = body[field];
    if (value !== undefined && typeof value !== 'string') return invalidField(field);
  }
  const text = typeof body.text === 'string' ? body.text : '';
  const sourceText = typeof body.sourceText === 'string' ? body.sourceText : '';
  const constraintText = typeof body.constraintText === 'string' ? body.constraintText : '';

  if (stage === 'refine') {
    const missing =
      sourceText.trim().length === 0
        ? 'sourceText'
        : constraintText.trim().length === 0
          ? 'constraintText'
          : text.trim().length === 0
            ? 'text'
            : '';
    if (missing.length > 0) return emptyField(missing, 'refine_missing_input');
    const sourceGuard = guardRequiredText('sourceText', sourceText, config.values.maxInputChars);
    if (!sourceGuard.ok) return sourceGuard;
    const currentGuard = guardRequiredText('text', text, config.values.maxOutputChars);
    if (!currentGuard.ok) return currentGuard;
    const constraintGuard = guardRequiredText('constraintText', constraintText, config.values.maxInputChars);
    if (!constraintGuard.ok) return constraintGuard;
    return guardContext(body.context);
  }

  if (text.trim().length === 0) return emptyField('text');
  const hasExplicitSource = sourceText.trim().length > 0;
  // 源文缺省回落到 text 时只按源文校一次，不重复按当前稿计数
  const sourceGuard = hasExplicitSource
    ? guardRequiredText('sourceText', sourceText, config.values.maxInputChars)
    : guardRequiredText('text', text, config.values.maxInputChars);
  if (!sourceGuard.ok) return sourceGuard;
  if (hasExplicitSource) {
    const currentGuard = guardRequiredText('text', text, config.values.maxOutputChars);
    if (!currentGuard.ok) return currentGuard;
  }
  const constraintGuard = guardOptionalText('constraintText', constraintText, config.values.maxInputChars);
  if (!constraintGuard.ok) return constraintGuard;
  return guardContext(body.context);
}

/** 约束包最终合成串复检：长度上限 maxInputChars + maxOutputChars，且不得含敏感信息。 */
export function guardConstraintPack(
  pack: { composedText: string },
  config: ResolvedConfig,
): InputGuardResult {
  return guardComposedText('composedText', pack.composedText, config);
}

/** 改写最终 system+user 消息（含 underMin 重试追加约束后）复检。 */
export function guardRewriteMessages(
  prepared: { constraintText: string; messages: { system: string; user: string } },
  config: ResolvedConfig,
): InputGuardResult {
  const constraintGuard = guardOptionalText('constraintText', prepared.constraintText, config.values.maxInputChars);
  if (!constraintGuard.ok) return constraintGuard;
  const combined = `${prepared.messages.system}\n${prepared.messages.user}`;
  const max = maxComposedChars(config);
  if (combined.length > max) return tooLong('messages', max, combined.length, true);
  const hit = sensitive('messages', combined);
  if (hit) return hit;
  return { ok: true };
}