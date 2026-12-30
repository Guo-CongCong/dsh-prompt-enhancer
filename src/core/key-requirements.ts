import type { TaskDecision } from './classify.js';
import { buildSuggestions } from './notice.js';
import { extractHardRequirements, type RequirementDirection } from './preprocess.js';
import type {
  RewriteQuestionBundle,
  RewriteQuestionKind,
  RewriteQuestionOption,
  RewriteQuestionPriority,
} from './questions.js';

export type KeyQuoteTarget = 'source' | 'constraint';
export type KeyRequirementSource = 'original' | 'constraint' | 'template';

export interface KeyRequirementGoal {
  id: 'goal';
  text: string;
  quote: string | null;
  quoteStart: number | null;
  quoteEnd: number | null;
  quoteTarget: 'source';
  source: 'original';
  autoAdded: false;
  verified: boolean;
}

export interface KeyRequirementHard {
  id: string;
  label: string;
  text: string;
  quote: string | null;
  quoteStart: number | null;
  quoteEnd: number | null;
  quoteTarget: KeyQuoteTarget;
  source: 'original' | 'constraint';
  direction: RequirementDirection;
  autoAdded: false;
  verified: boolean;
}

export interface KeyRequirementPending {
  id: string;
  label: string;
  kind: RewriteQuestionKind;
  priority: RewriteQuestionPriority;
  options: RewriteQuestionOption[];
  quote: string | null;
  quoteTarget: KeyQuoteTarget;
  source: KeyRequirementSource;
  autoAdded: boolean;
}

export interface KeyRequirementSuggestion {
  id: string;
  slot: string;
  label: string;
  hint: string;
  template: string;
  quote: null;
  verified: true;
  source: 'template';
  autoAdded: true;
}

export interface KeyRequirements {
  schemaVersion: 1;
  goal: KeyRequirementGoal;
  hardRequirements: KeyRequirementHard[];
  pendingQuestions: KeyRequirementPending[];
  suggestions: KeyRequirementSuggestion[];
}

export interface BuildKeyRequirementsInput {
  sourceText: string;
  constraintText: string;
  decision: TaskDecision;
  questionBundle: Pick<RewriteQuestionBundle, 'questions'> & Partial<Pick<RewriteQuestionBundle, 'assumptions'>>;
}

interface VerifiedQuote {
  quote: string;
  quoteStart: number;
  quoteEnd: number;
}

const OPERATION_LABELS_ZH: Record<string, string> = {
  translate: '翻译',
  develop: '开发',
  analyze: '分析',
  write: '撰写',
  research: '调研',
  reply: '回复',
  debug: '调试',
  answer: '回答',
  organize: '整理',
  clean: '清洗',
  structure: '结构化',
};

const DELIVERABLE_LABELS_ZH: Record<string, string> = {
  game_app: '游戏应用',
  crud_app: '管理系统',
  crawler: '爬虫',
  analysis_result: '分析结果',
  writing_document: '文档',
  message: '消息',
  translation: '译文',
  research_report: '调研报告',
  spreadsheet: '表格',
  software_artifact: '软件产物',
  general_answer: '回答',
};

const OPERATION_LABELS_EN: Record<string, string> = {
  translate: 'Translate',
  develop: 'Develop',
  analyze: 'Analyze',
  write: 'Write',
  research: 'Research',
  reply: 'Reply',
  debug: 'Debug',
  answer: 'Answer',
  organize: 'Organize',
  clean: 'Clean',
  structure: 'Structure',
};

const DELIVERABLE_LABELS_EN: Record<string, string> = {
  game_app: 'Game app',
  crud_app: 'CRUD app',
  crawler: 'Crawler',
  analysis_result: 'Analysis result',
  writing_document: 'Writing document',
  message: 'Message',
  translation: 'Translation',
  research_report: 'Research report',
  spreadsheet: 'Spreadsheet',
  software_artifact: 'Software artifact',
  general_answer: 'General answer',
};

/**
 * 二次校验引文区间：负数、越界、长度不符或非精确子串都 fail-closed。
 */
export function verifyQuoteSpan(rawText: string, quote: string, start: number, end: number): boolean {
  if (typeof rawText !== 'string' || typeof quote !== 'string' || quote.length === 0) return false;
  if (!Number.isInteger(start) || !Number.isInteger(end)) return false;
  if (start < 0 || end <= start || end > rawText.length) return false;
  if (end - start !== quote.length) return false;
  return rawText.slice(start, end) === quote;
}

function exactQuote(rawText: unknown, candidate: unknown): VerifiedQuote | null {
  if (typeof rawText !== 'string' || rawText.length === 0) return null;
  if (typeof candidate !== 'string' || candidate.length === 0) return null;
  if (candidate.trim().length === 0) return null;
  const start = rawText.indexOf(candidate);
  if (start < 0) return null;
  const end = start + candidate.length;
  if (!verifyQuoteSpan(rawText, candidate, start, end)) return null;
  return { quote: candidate, quoteStart: start, quoteEnd: end };
}

function firstNonEmptySentence(rawText: unknown): string | null {
  if (typeof rawText !== 'string' || rawText.length === 0) return null;
  const sentenceRe = /[^。；;！？!?\n]+(?:[。；;！？!?]|\n|$)/g;
  for (const match of rawText.matchAll(sentenceRe)) {
    const sentence = match[0].replace(/\n$/, '').trim();
    if (sentence.length > 0) return sentence;
  }
  return null;
}

function buildGoalText(decision: TaskDecision): string {
  const language = decision?.language === 'en' ? 'en' : 'zh';
  const operation = typeof decision?.operation === 'string' ? decision.operation : '';
  const deliverable = typeof decision?.deliverable === 'string' ? decision.deliverable : '';
  const operationLabel = (language === 'en' ? OPERATION_LABELS_EN : OPERATION_LABELS_ZH)[operation] ?? '';
  const deliverableLabel = (language === 'en' ? DELIVERABLE_LABELS_EN : DELIVERABLE_LABELS_ZH)[deliverable] ?? '';
  const parts = [operationLabel, deliverableLabel].filter((part) => part.length > 0);
  if (parts.length > 0) return parts.join(' · ');
  return language === 'en' ? 'Complete the task' : '完成当前任务';
}

function buildGoal(sourceText: string, decision: TaskDecision): KeyRequirementGoal {
  const sentence = firstNonEmptySentence(sourceText);
  const verifiedQuote = sentence ? exactQuote(sourceText, sentence) : null;
  return {
    id: 'goal',
    text: buildGoalText(decision),
    quote: verifiedQuote ? verifiedQuote.quote : null,
    quoteStart: verifiedQuote ? verifiedQuote.quoteStart : null,
    quoteEnd: verifiedQuote ? verifiedQuote.quoteEnd : null,
    quoteTarget: 'source',
    source: 'original',
    autoAdded: false,
    verified: Boolean(verifiedQuote),
  };
}

function buildHardRequirements(sourceText: string, constraintText: string): KeyRequirementHard[] {
  const out: KeyRequirementHard[] = [];
  const append = (rawText: string, source: 'original' | 'constraint'): void => {
    const quoteTarget: KeyQuoteTarget = source === 'constraint' ? 'constraint' : 'source';
    const extracted = extractHardRequirements(rawText, source);
    extracted.forEach((requirement, index) => {
      const candidate = String(requirement.clause || requirement.originalSentence || '').trim();
      const verifiedQuote = exactQuote(rawText, candidate);
      const text = candidate || requirement.originalSentence || requirement.clause || requirement.id;
      const labelParts = [requirement.action, requirement.object].filter(
        (part) => typeof part === 'string' && part.trim().length > 0 && part.trim() !== candidate,
      );
      const label = labelParts.length > 0 ? labelParts.join(' · ') : text;
      out.push({
        id: `hard-${source}-${index + 1}`,
        label,
        text,
        quote: verifiedQuote ? verifiedQuote.quote : null,
        quoteStart: verifiedQuote ? verifiedQuote.quoteStart : null,
        quoteEnd: verifiedQuote ? verifiedQuote.quoteEnd : null,
        quoteTarget,
        source,
        direction: requirement.direction,
        autoAdded: false,
        verified: Boolean(verifiedQuote),
      });
    });
  };
  append(sourceText, 'original');
  append(constraintText, 'constraint');
  return out;
}

function isPlaceholderRaw(raw: string): boolean {
  return /【\s*待补充\s*[：:]/.test(raw) || /\[\s*TODO\s*:/i.test(raw);
}

function buildPendingQuestions(
  questionBundle: Pick<RewriteQuestionBundle, 'questions'>,
  sourceText: string,
  constraintText: string,
): KeyRequirementPending[] {
  const questions = Array.isArray(questionBundle?.questions) ? questionBundle.questions : [];
  return questions.map((question, index) => {
    const raw = typeof question?.raw === 'string' ? question.raw : '';
    let hit: { quote: string; quoteTarget: KeyQuoteTarget } | null = null;
    // 占位符 raw（【待补充：…】/[TODO: …]）是输出模板，不是用户原文，绝不能冒充 quote。
    if (raw.length > 0 && !isPlaceholderRaw(raw)) {
      const sourceHit = exactQuote(sourceText, raw);
      if (sourceHit) {
        hit = { quote: sourceHit.quote, quoteTarget: 'source' };
      } else {
        const constraintHit = exactQuote(constraintText, raw);
        if (constraintHit) hit = { quote: constraintHit.quote, quoteTarget: 'constraint' };
      }
    }
    const hasHit = hit !== null;
    const source: KeyRequirementSource = hasHit
      ? hit!.quoteTarget === 'constraint'
        ? 'constraint'
        : 'original'
      : 'template';
    return {
      id: typeof question?.id === 'string' && question.id.length > 0 ? question.id : `question-${index + 1}`,
      label:
        typeof question?.label === 'string' && question.label.length > 0
          ? question.label
          : raw.length > 0 && !isPlaceholderRaw(raw)
            ? raw
            : `待确认 ${index + 1}`,
      kind: question?.kind === 'choice' || question?.kind === 'boolean' ? question.kind : 'text',
      priority: question?.priority === 'blocking' ? 'blocking' : 'defaultable',
      options: Array.isArray(question?.options)
        ? question.options.map((option) => ({
            value: String(option?.value ?? ''),
            label: String(option?.label ?? ''),
          }))
        : [],
      quote: hasHit ? hit!.quote : null,
      quoteTarget: hasHit ? hit!.quoteTarget : 'source',
      source,
      autoAdded: !hasHit,
    };
  });
}

function buildKeySuggestions(decision: TaskDecision): KeyRequirementSuggestion[] {
  const scene = decision?.scene && typeof decision.scene === 'string' ? decision.scene : 'generic';
  const language = decision?.language === 'en' ? 'en' : 'zh';
  return buildSuggestions(scene, language).map((suggestion, index) => ({
    id: `suggestion-${index + 1}-${suggestion.slot}`,
    slot: suggestion.slot,
    label: suggestion.label,
    hint: suggestion.hint,
    template: suggestion.template,
    quote: null,
    verified: true,
    source: 'template',
    autoAdded: true,
  }));
}

/**
 * E01：构建预览顶部关键要求。纯本地、无模型调用、不读写任何存储。
 * 所有 quote 都经过 exact substring + 区间边界二次校验，失败即 fail-closed。
 */
export function buildKeyRequirements(input: BuildKeyRequirementsInput): KeyRequirements {
  const sourceText = typeof input?.sourceText === 'string' ? input.sourceText : '';
  const constraintText = typeof input?.constraintText === 'string' ? input.constraintText : '';
  const decision =
    input?.decision && typeof input.decision === 'object'
      ? input.decision
      : ({ language: 'zh', scene: 'generic' } as TaskDecision);
  const questionBundle =
    input?.questionBundle && Array.isArray(input.questionBundle.questions)
      ? input.questionBundle
      : ({ questions: [] } as Pick<RewriteQuestionBundle, 'questions'>);
  return {
    schemaVersion: 1,
    goal: buildGoal(sourceText, decision),
    hardRequirements: buildHardRequirements(sourceText, constraintText),
    pendingQuestions: buildPendingQuestions(questionBundle, sourceText, constraintText),
    suggestions: buildKeySuggestions(decision),
  };
}