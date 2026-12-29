import {
  explicitSectionList,
  normalizeHeading,
  normalizeInlineHeadings,
  specHeadingTitles,
} from '../core/outline.js';
import { schemaForScene } from '../core/spec-schema.js';
import {
  dedupeDeliveryFormLines,
  deliverableWindow,
  detectDeliverableKind,
  expandHardCap,
  measureSpecLength,
  trimSpecToCap,
  trimTemplateBeforeOriginal,
  type DeliverableKind,
} from '../core/rewrite.js';
import { anchorCoverageFor, extractConstraintAnchors } from '../eval/refine.js';
import { checkDeliveryConstraints, type DeliveryCheckResult } from '../core/guard.js';
import type { TaskDecision } from '../core/classify.js';
import type { ContentIssue, ContentIssueCode, Language, RetainedProof } from '../types.js';

export interface ExpandHardeningResult {
  text: string;
  sections: string[];
  kind: DeliverableKind;
  cap: number;
  minChars: number;
  before: number;
  after: number;
  normalized: boolean;
  trimmed: boolean;
  trimFailed: boolean;
  underMin: boolean;
  /** B10：硬化/裁剪后的逐项交付校验（裁剪后必须再次比对） */
  deliveryCheck?: DeliveryCheckResult;
  /** D02：四类内容失败/裁剪问题（固定顺序；旧字段语义保持不变） */
  issues?: ContentIssue[];
  /** D02：裁剪后逐项复验的保留项安全标签 */
  retained?: RetainedProof;
  /** D02：sections 来自显式指定（true）还是场景建议（false） */
  explicitSections?: boolean;
}

export interface ExpandHardeningOptions {
  decision?: TaskDecision;
}

const ISSUE_ORDER: ContentIssueCode[] = [
  'length_overflow',
  'trim_complete_failed',
  'required_sections_missing',
  'recommended_sections_missing',
];

export function sortContentIssues(issues: ContentIssue[]): ContentIssue[] {
  const rank = (code: ContentIssueCode): number => {
    const index = ISSUE_ORDER.indexOf(code);
    return index < 0 ? 99 : index;
  };
  return [...issues].sort((a, b) => rank(a.code) - rank(b.code));
}

function sectionCoverage(text: string, sections: string[]): number {
  if (sections.length === 0) return 1;
  const titles = new Set(specHeadingTitles(text).map((title) => normalizeHeading(title)));
  const hit = sections.filter((section) => titles.has(normalizeHeading(section))).length;
  return hit / sections.length;
}

function missingSections(text: string, sections: string[]): string[] {
  const titles = new Set(specHeadingTitles(text).map((title) => normalizeHeading(title)));
  return sections.filter((section) => !titles.has(normalizeHeading(section)));
}

function normalizeDuplicateKey(value: string): string {
  return value
    .toLowerCase()
    .replace(/^\s*(?:[-*•·+]|\d+[.)、])\s*/u, '')
    .replace(/[\s\u3000]+/gu, '')
    .replace(/[\p{P}\p{S}]+/gu, '');
}

function isDedupeCandidate(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length < 4) return false;
  // 纯 CJK 无标点的等长填充行（旧 expand 夹具常见）不当作“重复说明”删除。
  if (/^[\u3400-\u9fff]+$/u.test(trimmed)) return false;
  return /[，。！？；：,.!?;:]/u.test(trimmed) || /^[-*•·+]\s+/u.test(trimmed) || /\s/.test(trimmed);
}

function isProtectedDuplicateLine(
  line: string,
  protectedLabels: string[],
  protectedSourceKey: string,
  protectedSourceParts: string[],
): boolean {
  if (/```|~~~|`[^`]+`/.test(line)) return true;
  if (/https?:\/\/|www\./i.test(line)) return true;
  if (/\d/.test(line)) return true;
  if (/[A-Za-z][A-Za-z0-9_.-]{1,}/.test(line)) return true;
  const compact = normalizeDuplicateKey(line);
  if (compact.length >= 4 && protectedSourceKey.includes(compact)) return true;
  // 原文整句即使带前缀/引号出现在输出里，也不得作为“重复说明”删除。
  for (const sourcePart of protectedSourceParts) {
    if (sourcePart.length >= 4 && compact.includes(sourcePart)) return true;
  }
  for (const label of protectedLabels) {
    const key = normalizeDuplicateKey(label);
    if (key.length >= 2 && compact.includes(key)) return true;
  }
  return false;
}

/**
 * D02：确定性重复说明去重。只删除同一输出内规范化空白/标点后完全相同的整行/整句的首次之后出现；
 * 含数字、标识符/编号、URL、代码块或显式保留项的行/句一律不删；无重复时逐字返回原文。
 */
function dedupeRepeatedExplanation(
  text: string,
  protectedLabels: string[],
  protectedSourceKey: string,
  protectedSourceParts: string[],
): { text: string; removed: number } {
  const raw = String(text ?? '');
  const lines = raw.split(/\r?\n/);
  const seen = new Set<string>();
  const out: string[] = [];
  let removed = 0;
  let inFence = false;

  const acceptPiece = (piece: string): boolean => {
    const key = normalizeDuplicateKey(piece);
    if (!key) return true;
    if (seen.has(key)) {
      if (
        isDedupeCandidate(piece) &&
        !isProtectedDuplicateLine(piece, protectedLabels, protectedSourceKey, protectedSourceParts)
      ) {
        removed += 1;
        return false;
      }
      return true;
    }
    seen.add(key);
    return true;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^(```|~~~)/.test(trimmed)) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    if (trimmed === '') {
      out.push(line);
      continue;
    }
    const lineKey = normalizeDuplicateKey(line);
    if (lineKey && seen.has(lineKey)) {
      if (
        isDedupeCandidate(line) &&
        !isProtectedDuplicateLine(line, protectedLabels, protectedSourceKey, protectedSourceParts)
      ) {
        removed += 1;
        continue;
      }
      out.push(line);
      continue;
    }
    if (lineKey) seen.add(lineKey);

    // 同一行内重复整句：仅在句末标点切分后确有重复时重建该行。
    if (/[。！？.!?]/u.test(line)) {
      const pieces = line.match(/[^。！？.!?]+[。！？.!?]+|[^。！？.!?]+$/gu) ?? [line];
      if (pieces.length > 1) {
        const keptPieces = pieces.filter((piece) => acceptPiece(piece));
        if (keptPieces.length !== pieces.length) {
          out.push(keptPieces.join('').trimEnd());
          continue;
        }
      }
    }
    out.push(line);
  }
  return { text: removed > 0 ? out.join('\n') : raw, removed };
}

function safeLabel(value: string): string | null {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (text.length < 1 || text.length > 64) return null;
  if (/[\r\n]/.test(text)) return null;
  return text;
}

function collectRetainedLabels(
  sourceText: string,
  constraintText: string,
  sections: string[],
  presentText: string,
): string[] {
  const labels: string[] = [];
  const seen = new Set<string>();
  const push = (value: string): void => {
    const label = safeLabel(value);
    if (!label) return;
    const key = normalizeHeading(label);
    if (!key || seen.has(key)) return;
    seen.add(key);
    labels.push(label);
  };
  for (const section of sections) push(section);
  for (const anchor of extractConstraintAnchors(`${sourceText}\n${constraintText}`)) {
    // 只复验处理前已经出现在输出里的锚点；模型原本没写的源锚点由 deliveryCheck 负责。
    if (presentText.includes(anchor.value)) push(anchor.value);
  }
  return labels;
}

function verifyRetained(outText: string, labels: string[], sections: string[]): RetainedProof {
  const headingSet = new Set(specHeadingTitles(outText).map((title) => normalizeHeading(title)));
  const sectionKeys = new Set(sections.map((section) => normalizeHeading(section)));
  const kept: string[] = [];
  const lost: string[] = [];
  for (const label of labels) {
    const key = normalizeHeading(label);
    const present = sectionKeys.has(key) ? headingSet.has(key) : outText.includes(label);
    (present ? kept : lost).push(label);
  }
  return { kept, lost };
}

/**
 * expand 出口的确定性硬化：先归一行内标题，再按 200–600 / 形态窗口裁剪。
 * 只删不加；裁剪失败、低于下限或小节缺失都显式标出来，不静默交付超限文本。
 * D02：去重/裁剪后逐项复验保留项，并输出固定顺序的 contentIssues。
 */
export function hardenExpandOutput(
  text: string,
  sourceText: string,
  constraintText: string,
  scene: string,
  language: Language,
  options: ExpandHardeningOptions = {},
): ExpandHardeningResult {
  const fromSource = explicitSectionList(sourceText);
  const explicit = fromSource.length > 0 ? fromSource : explicitSectionList(constraintText);
  const explicitSections = explicit.length > 0;
  const sections = explicitSections ? explicit : schemaForScene(scene, language).sections;
  const kind = detectDeliverableKind(sourceText);
  const [formMin] = deliverableWindow(kind);
  const cap = expandHardCap(sourceText, constraintText, language);
  const minChars = Math.min(formMin, cap);
  const before = measureSpecLength(text, language);

  const deliveryFormDeduped = dedupeDeliveryFormLines(text);
  const protectedSourceKey = normalizeDuplicateKey(`${sourceText}\n${constraintText}`);
  const protectedSourceParts = [
    normalizeDuplicateKey(sourceText),
    normalizeDuplicateKey(constraintText),
  ].filter((part) => part.length >= 4);
  const preTrimLabels = collectRetainedLabels(
    sourceText,
    constraintText,
    explicitSections ? sections : [],
    deliveryFormDeduped,
  );
  const repeatedDeduped = dedupeRepeatedExplanation(
    deliveryFormDeduped,
    preTrimLabels,
    protectedSourceKey,
    protectedSourceParts,
  ).text;
  const retainedLabels = collectRetainedLabels(
    sourceText,
    constraintText,
    explicitSections ? sections : [],
    repeatedDeduped,
  );
  const normalizedText = normalizeInlineHeadings(repeatedDeduped, sections);
  const normalized = normalizedText !== repeatedDeduped;
  let outText = normalizedText;
  let after = measureSpecLength(outText, language);
  let trimmed = repeatedDeduped !== text;
  let trimFailed = false;
  let trimAttemptFailed = false;

  if (after > cap) {
    // B01：若输出里包含完整原文，先删原文之外的模板说明，避免裁剪原意。
    const protectedTrim = trimTemplateBeforeOriginal(outText, sourceText, cap, language);
    if (protectedTrim.originalPreserved && protectedTrim.text !== outText) {
      outText = protectedTrim.text;
      after = measureSpecLength(outText, language);
      trimmed = true;
    }
  }

  if (after > cap) {
    const criticalAnchors = anchorCoverageFor(
      `${sourceText}\n${constraintText}`,
      '',
      ['number', 'identifier'],
    ).anchors.map((anchor) => anchor.value);
    const result = trimSpecToCap(outText, cap, language, criticalAnchors, sections, minChars, 1);
    if (!result) {
      trimFailed = true;
      trimAttemptFailed = true;
    } else {
      trimmed = result.text !== outText;
      outText = result.text;
      after = measureSpecLength(outText, language);
      if (after > cap) {
        trimFailed = true;
        trimAttemptFailed = true;
      }
    }
  }

  const coverage = sectionCoverage(outText, sections);
  if (coverage < 0.8) trimFailed = true;
  const underMin = after < minChars;
  const retained = verifyRetained(outText, retainedLabels, sections);
  if (retained.lost.length > 0) trimFailed = true;

  const issues: ContentIssue[] = [];
  if (after > cap) {
    issues.push({
      code: 'length_overflow',
      severity: 'error',
      details: { kind, cap, actual: after },
    });
  }
  if (trimAttemptFailed || retained.lost.length > 0) {
    issues.push({
      code: 'trim_complete_failed',
      severity: 'error',
      details: {
        kind: retained.lost.length > 0 ? 'retained_lost' : kind,
        ...(retained.lost.length > 0 ? { missing: retained.lost.slice(0, 12) } : {}),
      },
    });
  }
  const missing = missingSections(outText, sections);
  if (explicitSections) {
    if (missing.length > 0) {
      issues.push({
        code: 'required_sections_missing',
        severity: 'error',
        details: { missing },
      });
    }
  } else if (coverage < 0.8) {
    issues.push({
      code: 'recommended_sections_missing',
      severity: 'warning',
      details: { missing, coverage: Math.round(coverage * 100) / 100 },
    });
  }
  const sortedIssues = sortContentIssues(issues);

  // B10：裁剪/归一行内标题之后重新逐条比对约束，结果随硬化结果一起返回
  const deliveryCheck = checkDeliveryConstraints({
    sourceText,
    finalText: outText,
    decision: options.decision,
  });
  deliveryCheck.contentIssues = sortedIssues;
  deliveryCheck.retained = retained;
  return {
    text: outText,
    sections,
    kind,
    cap,
    minChars,
    before,
    after,
    normalized,
    trimmed,
    trimFailed,
    underMin,
    deliveryCheck,
    issues: sortedIssues,
    retained,
    explicitSections,
  };
}