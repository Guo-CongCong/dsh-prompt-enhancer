import type { TaskDecision } from './classify.js';
import type { KeyRequirementHard, KeyRequirements } from './key-requirements.js';

export type TaskBookView = 'short' | 'full';

export interface TaskBookViewText {
  text: string;
  charCount: number;
}

export interface TaskBook {
  schemaVersion: 1;
  defaultView: TaskBookView;
  complexStructure: boolean;
  short: TaskBookViewText & { source: 'local' };
  full: TaskBookViewText & { source: 'result' };
  verified: true;
}

export interface BuildTaskBookInput {
  keyRequirements?: Pick<KeyRequirements, 'goal' | 'hardRequirements' | 'pendingQuestions' | 'suggestions'> | null;
  decision?: TaskDecision | null;
  sourceText?: string;
  finalText?: string;
}

const MARKDOWN_HEADING_RE = /^\s{0,3}#{1,6}\s+\S/gm;
const NUMBERED_SECTION_RE =
  /^\s*(?:第\s*[0-9一二三四五六七八九十百]+\s*[章节部分篇]|\d+\s*[.、)]\s*\S|[一二三四五六七八九十]+\s*[、.)]\s*\S)/gm;
const EXPLICIT_STRUCTURE_RE =
  /(?:完整任务书|完整大纲|分章节|多章节|章节化|按章节|full\s+task\s+brief|multi[-\s]?section|full\s+outline|complete\s+task\s+brief)/i;

function countMatches(text: string, pattern: RegExp): number {
  const matches = text.match(pattern);
  return matches ? matches.length : 0;
}

/**
 * E02：只用显式确定性信号判断是否需要默认完整任务书。
 * 表格已有结构列、>=2 个 Markdown 标题/编号章节，或明确要求多章节/完整任务书。
 * 文本长度本身绝不是判据。
 */
export function detectComplexStructure(sourceText: string, decision?: TaskDecision | null): boolean {
  const text = typeof sourceText === 'string' ? sourceText : '';
  const structureColumns = decision?.spreadsheet?.structureColumns;
  if (Array.isArray(structureColumns) && structureColumns.length > 0) return true;
  if (countMatches(text, MARKDOWN_HEADING_RE) >= 2) return true;
  if (countMatches(text, NUMBERED_SECTION_RE) >= 2) return true;
  return EXPLICIT_STRUCTURE_RE.test(text);
}

function sourceLabel(item: KeyRequirementHard, en: boolean): string {
  if (item.source === 'constraint') return en ? 'Added this time' : '本次补充要求';
  return en ? 'Original wording' : '用户原话';
}

function buildShortText(input: BuildTaskBookInput, en: boolean): string {
  const keyRequirements = input.keyRequirements;
  const goalText =
    typeof keyRequirements?.goal?.text === 'string' && keyRequirements.goal.text.trim().length > 0
      ? keyRequirements.goal.text.trim()
      : en
        ? 'Complete the task'
        : '完成当前任务';
  const hard = Array.isArray(keyRequirements?.hardRequirements) ? keyRequirements.hardRequirements : [];
  const pending = Array.isArray(keyRequirements?.pendingQuestions) ? keyRequirements.pendingQuestions : [];
  const suggestions = Array.isArray(keyRequirements?.suggestions) ? keyRequirements.suggestions : [];
  const lines: string[] = [en ? 'Short task brief' : '【短版任务书】', `${en ? 'Goal' : '目标'}：${goalText}`];

  if (hard.length === 0) {
    lines.push(en ? 'Hard requirements: none identified' : '硬要求：未识别到明确硬要求');
  } else {
    lines.push(`${en ? 'Hard requirements' : '硬要求'}（${hard.length}）：`);
    hard.forEach((item, index) => {
      const text =
        typeof item?.text === 'string' && item.text.trim().length > 0
          ? item.text.trim()
          : typeof item?.label === 'string' && item.label.trim().length > 0
            ? item.label.trim()
            : `#${index + 1}`;
      lines.push(`- [${sourceLabel(item, en)}] ${text}`);
    });
  }

  if (pending.length > 0) {
    const labels = pending.map((item, index) => {
      const label = typeof item?.label === 'string' ? item.label.trim() : '';
      return label.length > 0 ? label : typeof item?.id === 'string' && item.id.length > 0 ? item.id : `${index + 1}`;
    });
    lines.push(
      `${en ? 'Pending questions' : '待确认项'}（${pending.length}）：${labels.join(en ? ', ' : '、')}`,
    );
  }

  if (suggestions.length > 0) {
    lines.push(
      en
        ? `Suggestions (auto suggestion — not original wording, ${suggestions.length}):`
        : `新增建议（自动建议·非原话，${suggestions.length}）：`,
    );
    suggestions.forEach((item, index) => {
      const label =
        typeof item?.label === 'string' && item.label.trim().length > 0
          ? item.label.trim()
          : typeof item?.slot === 'string' && item.slot.length > 0
            ? item.slot
            : `${index + 1}`;
      const template = typeof item?.template === 'string' ? item.template.trim() : '';
      lines.push(template.length > 0 ? `- ${label}：${template}` : `- ${label}`);
    });
  }

  return lines.join('\n');
}

/**
 * E02：构建短版/完整任务书投影。纯本地、确定性、无模型调用、不读写存储。
 * full.text 与本次成功 finalText 逐字符相等；short.text 仅由 keyRequirements 本地格式化，不截断。
 */
export function buildTaskBook(input: BuildTaskBookInput): TaskBook {
  const finalText = typeof input?.finalText === 'string' ? input.finalText : '';
  const sourceText = typeof input?.sourceText === 'string' ? input.sourceText : '';
  const decision = input?.decision && typeof input.decision === 'object' ? input.decision : null;
  const en = decision?.language === 'en';
  const complexStructure = detectComplexStructure(sourceText, decision);
  const shortText = buildShortText(input ?? {}, en);
  return {
    schemaVersion: 1,
    defaultView: complexStructure ? 'full' : 'short',
    complexStructure,
    short: {
      text: shortText,
      charCount: shortText.length,
      source: 'local',
    },
    full: {
      text: finalText,
      charCount: finalText.length,
      source: 'result',
    },
    verified: true,
  };
}