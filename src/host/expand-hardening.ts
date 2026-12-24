import {
  explicitSectionList,
  normalizeHeading,
  normalizeInlineHeadings,
  specHeadingTitles,
} from '../core/outline.js';
import { schemaForScene } from '../core/spec-schema.js';
import {
  deliverableWindow,
  detectDeliverableKind,
  expandHardCap,
  measureSpecLength,
  trimSpecToCap,
  trimTemplateBeforeOriginal,
  type DeliverableKind,
} from '../core/rewrite.js';
import { anchorCoverageFor } from '../eval/refine.js';
import { checkDeliveryConstraints, type DeliveryCheckResult } from '../core/guard.js';
import type { TaskDecision } from '../core/classify.js';
import type { Language } from '../types.js';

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
}

export interface ExpandHardeningOptions {
  decision?: TaskDecision;
}

function sectionCoverage(text: string, sections: string[]): number {
  if (sections.length === 0) return 1;
  const titles = new Set(specHeadingTitles(text).map((title) => normalizeHeading(title)));
  const hit = sections.filter((section) => titles.has(normalizeHeading(section))).length;
  return hit / sections.length;
}

/**
 * expand 出口的确定性硬化：先归一行内标题，再按 200–600 / 形态窗口裁剪。
 * 只删不加；裁剪失败、低于下限或小节缺失都显式标出来，不静默交付超限文本。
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
  const sections = explicit.length > 0 ? explicit : schemaForScene(scene, language).sections;
  const kind = detectDeliverableKind(sourceText);
  const [formMin] = deliverableWindow(kind);
  const cap = expandHardCap(sourceText, constraintText, language);
  const minChars = Math.min(formMin, cap);
  const before = measureSpecLength(text, language);

  const normalizedText = normalizeInlineHeadings(text, sections);
  const normalized = normalizedText !== text;
  let outText = normalizedText;
  let after = measureSpecLength(outText, language);
  let trimmed = false;
  let trimFailed = false;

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
    } else {
      trimmed = result.text !== outText;
      outText = result.text;
      after = measureSpecLength(outText, language);
      if (after > cap) trimFailed = true;
    }
  }

  if (sectionCoverage(outText, sections) < 0.8) trimFailed = true;
  const underMin = after < minChars;
  // B10：裁剪/归一行内标题之后重新逐条比对约束，结果随硬化结果一起返回
  const deliveryCheck = checkDeliveryConstraints({
    sourceText,
    finalText: outText,
    decision: options.decision,
  });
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
  };
}
