/**
 * 真机 attach 的纯判定：不启动宿主、不杀进程，只把网络失败翻译成可读结论，
 * 并用同一份检查单回答「这次真机验收到底过没过」。
 */
import { countHanzi } from '../core/rewrite.js';

export type AttachFailureCode = 'attach_unreachable' | 'attach_timeout' | 'attach_http_error';

export interface AttachFailure {
  code: AttachFailureCode;
  detail: string;
}

function errorChain(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth += 1) {
    if (current instanceof Error) {
      parts.push(`${current.name}:${current.message}`);
      const code = (current as Error & { code?: unknown }).code;
      if (typeof code === 'string') parts.push(code);
      current = (current as Error & { cause?: unknown }).cause;
    } else {
      parts.push(String(current));
      break;
    }
  }
  return parts.join(' | ');
}

/** fetch 的连接失败在 Node 里常被包成 TypeError('fetch failed')，必须看 cause code */
export function classifyAttachFailure(error: unknown): AttachFailure {
  const detail = errorChain(error);
  if (/AbortError|TimeoutError|timed?\s*out|ETIMEDOUT/i.test(detail)) {
    return { code: 'attach_timeout', detail: detail || 'attach timeout' };
  }
  if (/ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ECONNRESET|fetch failed|connect/i.test(detail)) {
    return { code: 'attach_unreachable', detail: detail || 'attach unreachable' };
  }
  if (/HTTP\s*\d{3}|status/i.test(detail)) {
    return { code: 'attach_http_error', detail: detail || 'attach http error' };
  }
  return { code: 'attach_unreachable', detail: detail || 'attach unreachable' };
}

export interface ReleaseChecklistInput {
  expectedVersion: string;
  stateVersion?: string | null;
  mountVersion?: string | null;
  previewMounted?: boolean | null;
  expand?: { ok?: boolean; provider?: string | null; model?: string | null } | null;
  refine?: {
    ok?: boolean;
    provider?: string | null;
    model?: string | null;
    text?: string;
    autoCompressed?: string | null;
  } | null;
  verdict?: {
    pass?: boolean;
    capRespected?: boolean | null;
    capChars?: number | null;
    mustKeepHit?: number;
    sectionsHit?: number;
    anchorCoverage?: number;
    lengthUnit?: 'hanzi' | 'chars';
  } | null;
  persisted?: boolean | null;
}

export interface ReleaseCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface ReleaseChecklist {
  pass: boolean;
  checks: ReleaseCheck[];
}

/** `RELEASE` 检查单：版本、挂载、双跑、同模型、上限、约束、锚点、持久化 */
export function evaluateReleaseChecklist(input: ReleaseChecklistInput): ReleaseChecklist {
  const checks: ReleaseCheck[] = [];
  const add = (name: string, ok: boolean, detail: string): void => {
    checks.push({ name, ok, detail });
  };
  add(
    '版本一致',
    Boolean(input.expectedVersion) &&
      input.expectedVersion === input.stateVersion &&
      input.expectedVersion === input.mountVersion,
    `expected=${input.expectedVersion ?? '-'} state=${input.stateVersion ?? '-'} mount=${input.mountVersion ?? '-'}`,
  );
  add('preview 已挂载', input.previewMounted === true, `previewMounted=${String(input.previewMounted)}`);
  add('expand 成功', input.expand?.ok === true, `ok=${String(input.expand?.ok)}`);
  add('refine 成功', input.refine?.ok === true, `ok=${String(input.refine?.ok)}`);
  const sameProvider =
    Boolean(input.expand?.provider) && input.expand?.provider === input.refine?.provider;
  const sameModel = Boolean(input.expand?.model) && input.expand?.model === input.refine?.model;
  add(
    '同通道同模型',
    sameProvider && sameModel,
    `expand=${input.expand?.provider ?? '-'}/${input.expand?.model ?? '-'} refine=${input.refine?.provider ?? '-'}/${input.refine?.model ?? '-'}`,
  );
  const capChars = Number(input.verdict?.capChars ?? 0);
  const refineText = String(input.refine?.text ?? '');
  // 中文「300 字」按汉字数，不把 URL、字段名和标点算进去；英文仍按字符数。
  const measuredChars = input.verdict?.lengthUnit === 'chars' ? refineText.length : countHanzi(refineText);
  const capOk =
    (input.verdict?.capRespected === true || (capChars > 0 && measuredChars <= capChars)) &&
    input.refine?.autoCompressed !== 'failed';
  add(
    '300 字上限',
    capOk,
    `chars=${measuredChars} cap=${capChars || '-'} unit=${input.verdict?.lengthUnit ?? 'hanzi'} respected=${String(input.verdict?.capRespected)} auto=${input.refine?.autoCompressed ?? '-'}`,
  );
  const constraintsOk =
    input.verdict?.mustKeepHit === 1 &&
    Number(input.verdict?.sectionsHit ?? 0) >= 0.8;
  add(
    '小节与 mustKeep',
    constraintsOk,
    `sectionsHit=${String(input.verdict?.sectionsHit)} mustKeep=${String(input.verdict?.mustKeepHit)}`,
  );
  add(
    '约束锚点 ≥80%',
    Number(input.verdict?.anchorCoverage ?? 0) >= 0.8,
    `anchorCoverage=${String(input.verdict?.anchorCoverage)}`,
  );
  add('结果已落盘', input.persisted === true, `persisted=${String(input.persisted)}`);
  return { pass: checks.every((check) => check.ok), checks };
}

/** 真机失败只有四类：连不上、模型不可用、压不到上限、压缩丢约束。 */
export type RunFailureCode = 'attach_unreachable' | 'model_unavailable' | 'cap_failed' | 'constraints_lost';

export interface RunFailureInput {
  attachFailure?: AttachFailure | null;
  expand?: { ok?: boolean; provider?: string | null; error?: string | null } | null;
  refine?: { ok?: boolean; provider?: string | null; error?: string | null; autoCompressed?: string | null } | null;
  checklist?: ReleaseChecklist | null;
}

const MODEL_FAILURE_RE =
  /HTTP_4(?:02|29)|MISSING_CREDENTIAL|insufficient|suspended|balance|rate.?limit|no active|模型.*不可用/i;

export function classifyRunFailure(input: RunFailureInput): RunFailureCode | null {
  if (input.attachFailure) return 'attach_unreachable';
  const expand = input.expand;
  const refine = input.refine;
  if (
    !expand?.ok ||
    !refine?.ok ||
    expand.provider === 'local-template' ||
    refine.provider === 'local-template' ||
    MODEL_FAILURE_RE.test(String(expand.error ?? '')) ||
    MODEL_FAILURE_RE.test(String(refine.error ?? ''))
  ) {
    return 'model_unavailable';
  }
  const failed = (name: string): boolean =>
    input.checklist?.checks.some((check) => check.name === name && !check.ok) ?? false;
  if (failed('300 字上限')) return 'cap_failed';
  if (failed('小节与 mustKeep') || failed('约束锚点 ≥80%')) return 'constraints_lost';
  return input.checklist?.pass === true ? null : 'constraints_lost';
}

function xmlEscape(value: string): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export interface JunitInput {
  suite: string;
  checks: ReleaseCheck[];
  failure: RunFailureCode | null;
  detail?: string;
  durationMs?: number;
}

/** JUnit XML 只包 9 项检查单；失败项带 failure，CI 与本地都能直接读。 */
export function renderJunitXml(input: JunitInput): string {
  const checks = input.checks.length > 0 ? input.checks : [{ name: 'attach', ok: false, detail: input.detail ?? 'no checks' }];
  const failures = checks.filter((check) => !check.ok).length;
  const suiteFailure = input.failure ? ` failure="${xmlEscape(input.failure)}"` : '';
  const cases = checks
    .map((check) => {
      const open = `<testcase classname="${xmlEscape(input.suite)}" name="${xmlEscape(check.name)}" time="0">`;
      if (check.ok) return `${open}</testcase>`;
      const message = xmlEscape(`${input.failure ?? 'check_failed'}: ${check.detail}`);
      return `${open}<failure message="${message}">${xmlEscape(check.detail)}</failure></testcase>`;
    })
    .join('\n');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuite name="${xmlEscape(input.suite)}" tests="${checks.length}" failures="${failures}" errors="0" skipped="0" time="${((input.durationMs ?? 0) / 1000).toFixed(3)}"${suiteFailure}>`,
    cases,
    '</testsuite>',
    '',
  ].join('\n');
}
