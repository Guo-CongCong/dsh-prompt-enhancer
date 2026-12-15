import type { DiffLine } from '../types.js';

/** 超过这个规模就退化为“整段替换”，避免在提交路径上做 O(n²) 的 DP */
const MAX_DP_CELLS = 200_000;
const MAX_LINES = 600;

function lcsDiff(a: string[], b: string[]): DiffLine[] {
  const n = a.length;
  const m = b.length;
  if (n === 0) return b.map((text) => ({ op: 'add' as const, text }));
  if (m === 0) return a.map((text) => ({ op: 'remove' as const, text }));
  if (n * m > MAX_DP_CELLS) {
    return [
      ...a.map((text) => ({ op: 'remove' as const, text })),
      ...b.map((text) => ({ op: 'add' as const, text })),
    ];
  }

  const table: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i]![j] = a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }

  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ op: 'equal', text: a[i]! });
      i += 1;
      j += 1;
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!) {
      out.push({ op: 'remove', text: a[i]! });
      i += 1;
    } else {
      out.push({ op: 'add', text: b[j]! });
      j += 1;
    }
  }
  while (i < n) out.push({ op: 'remove', text: a[i++]! });
  while (j < m) out.push({ op: 'add', text: b[j++]! });
  return out;
}

/**
 * 行级差异，供预览面板渲染。先剥离公共前后缀，再对中段做 LCS，
 * 因为增强几乎总是在原文前后加句子，整段 DP 是浪费。
 */
/** 空串表示“没有内容”，不能算作一行空行，否则会凭空产生删除记录 */
function toLines(text: string): string[] {
  return text.length === 0 ? [] : text.split('\n').slice(0, MAX_LINES);
}

export function diffLines(before: string, after: string): DiffLine[] {
  const a = toLines(before);
  const b = toLines(after);

  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA -= 1;
    endB -= 1;
  }

  const head: DiffLine[] = a.slice(0, start).map((text) => ({ op: 'equal', text }));
  const tail: DiffLine[] = a.slice(endA + 1).map((text) => ({ op: 'equal', text }));
  const mid = lcsDiff(a.slice(start, endA + 1), b.slice(start, endB + 1));
  return [...head, ...mid, ...tail];
}

export interface DiffSummary {
  added: number;
  removed: number;
  unchanged: number;
}

export function summarizeDiff(lines: DiffLine[]): DiffSummary {
  return lines.reduce<DiffSummary>(
    (acc, line) => {
      if (line.op === 'add') acc.added += 1;
      else if (line.op === 'remove') acc.removed += 1;
      else acc.unchanged += 1;
      return acc;
    },
    { added: 0, removed: 0, unchanged: 0 },
  );
}

/** 统一格式的文本 diff，headless 场景直接用这个字符串 */
export function formatDiff(lines: DiffLine[]): string {
  return lines
    .map((line) => (line.op === 'add' ? `+ ${line.text}` : line.op === 'remove' ? `- ${line.text}` : `  ${line.text}`))
    .join('\n');
}

/** 折叠后的一行：要么是真实 diff 行，要么是「中间省略 N 行」的占位 */
export interface FoldedDiffLine extends DiffLine {
  /** 折叠占位：表示此处省略了 gap 行未变内容 */
  gap?: number;
  /** 行内片段：仅 add/remove 行有，用于只高亮变更的那一段 */
  segments?: DiffSegment[];
}

export interface DiffSegment {
  text: string;
  changed: boolean;
}

/**
 * 行内片段切分：保留公共前后缀，只把中间差异标记为 changed。
 * 用于「同一行里只改了几个字」的场景，避免整行变色。
 */
export function inlineSegments(before: string, after: string): DiffSegment[] {
  let prefix = 0;
  const max = Math.min(before.length, after.length);
  while (prefix < max && before[prefix] === after[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < max - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const segments: DiffSegment[] = [
    { text: after.slice(0, prefix), changed: false },
    { text: after.slice(prefix, after.length - suffix), changed: true },
    { text: suffix > 0 ? after.slice(after.length - suffix) : '', changed: false },
  ];
  return segments.filter((item) => item.text.length > 0);
}

/**
 * 把行级 diff 压成可直接渲染的形态。
 *
 * 为什么在 host 侧做：折叠与行内高亮都是纯函数，放在这里能单测；
 * client 只按 `op` 与 `gap/segments` 渲染，不再各写一份算法。
 *
 * 规则：
 * - 纯空白的 add/remove 直接丢弃（它们只是空行，视觉噪声）；
 * - 连续未变行超过 `context * 2 + 1` 时，只保留首尾各 `context` 行，中间折成 gap；
 * - add 行与前一条 remove 行配对做行内高亮，没有配对则整行视为变更。
 */
export function foldDiff(lines: DiffLine[], context = 1): FoldedDiffLine[] {
  const cleaned = lines.filter((line) => line.op === 'equal' || line.text.trim().length > 0);
  const folded: FoldedDiffLine[] = [];

  let index = 0;
  while (index < cleaned.length) {
    const line = cleaned[index];
    if (line.op !== 'equal') {
      folded.push({ ...line });
      index += 1;
      continue;
    }
    let end = index;
    while (end < cleaned.length && cleaned[end].op === 'equal') end += 1;
    const run = end - index;
    if (run > context * 2 + 1) {
      for (let k = index; k < index + context; k += 1) folded.push({ ...cleaned[k] });
      folded.push({ op: 'equal', text: '', gap: run - context * 2 });
      for (let k = end - context; k < end; k += 1) folded.push({ ...cleaned[k] });
    } else {
      for (let k = index; k < end; k += 1) folded.push({ ...cleaned[k] });
    }
    index = end;
  }

  // 行内高亮：remove 后紧跟的同位置 add 视为一次替换，按前后缀切分
  for (let i = 0; i < folded.length; i += 1) {
    const current = folded[i];
    if (current.op !== 'add' || current.gap !== undefined) continue;
    const previous = folded[i - 1];
    if (previous && previous.op === 'remove' && previous.gap === undefined) {
      current.segments = inlineSegments(previous.text, current.text);
    }
  }

  return folded;
}
