/**
 * 小节标题解析：refine 的「当前规格小节」以这里为唯一入口。
 *
 * 为什么放在 core：提示词构建（rewrite）与宿主压缩校验（preview-route）都要用
 * 同一份标题；如果 core 反向 import eval，会形成 core → eval 的依赖倒挂。
 *
 * 纪律：只认显式标题行，不猜、不回退场景骨架。调用方需要兜底时自己传 schema。
 */

const MAX_HEADING_CHARS = 12;

function isHeadingLike(candidate: string): boolean {
  if (candidate.length < 2 || candidate.length > MAX_HEADING_CHARS) return false;
  // 小节标题里出现数字、句读或斜杠，多半是正文列表项而不是标题
  if (/[0-9]/.test(candidate)) return false;
  if (/[，。；、！？,.;!?/\\]/.test(candidate)) return false;
  return true;
}

/**
 * 认一行是不是小节标题。
 *
 * 三类干扰要排掉：`- 条目` 的列表项、`1. 条目` 的序号项、`交付形态：模板`
 * 这类「字段：值」行。后者虽然带冒号，但冒号后面有内容，是正文不是标题。
 */
export function headingOf(line: string): string | null {
  let text = String(line ?? '').trim();
  if (text.length === 0) return null;
  text = text.replace(/^#{1,6}\s*/, '');
  if (/^[-*•·+]\s+/u.test(text)) return null;
  if (/^\d+(?:[.)、）]|\s*[)）])\s*/u.test(text)) return null;
  text = text.replace(/\*\*/g, '').replace(/`/g, '').trim();
  const field = text.match(/^([^：:]{1,24})[：:]\s*(\S[\s\S]*)$/u);
  if (field) return null;
  const colonOnly = text.match(/^([^：:]{1,24})[：:]\s*$/u);
  const title = colonOnly ? colonOnly[1].trim() : text;
  return isHeadingLike(title) ? title : null;
}

/** 逐行扫标题，保留出现顺序并去重（模型偶尔重复输出同一小节） */
export function specHeadingTitles(text: string): string[] {
  const titles: string[] = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const title = headingOf(line);
    if (title && !titles.includes(title)) titles.push(title);
  }
  return titles;
}

/**
 * 从「A / B / C」「『A / B / C』」「“A / B / C”」里取显式小节。
 * 只接受 2–8 项、每项 2–12 字、无句读的列表；b13/b14 那种两个独立单引号不算。
 */
export function explicitSectionList(text: string): string[] {
  const raw = String(text ?? '');
  for (const pattern of [/「([^」]+)」/g, /『([^』]+)』/g, /“([^”]+)”/g]) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(raw)) !== null) {
      const items = match[1]
        .split(/[\/／]/)
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
      if (items.length < 2 || items.length > 8) continue;
      const valid = items.every(
        (item) => item.length >= 2 && item.length <= 12 && !/[，。；、！？,.;!?：:]/u.test(item),
      );
      if (valid) return items;
    }
  }
  return [];
}

/** 标题归一：去 Markdown、行首编号与尾部冒号；正文里的「标题：内容」不在这里拆。 */
export function normalizeHeading(value: string): string {
  let text = String(value ?? '').trim();
  if (text.length === 0) return '';
  text = text.replace(/^#{1,6}\s*/, '');
  text = text.replace(/\*\*/g, '').replace(/^`+|`+$/g, '').trim();
  text = text.replace(/^[-*•·+]\s+/u, '');
  text = text.replace(/^\d+(?:[.)、）]|\s*[)）])\s*/u, '');
  text = text.replace(/^[一二三四五六七八九十]+[、.)）]\s*/u, '');
  text = text.replace(/[：:]\s*$/, '').trim();
  return text;
}

/**
 * 把「标题：内容」「**标题**：内容」「1. 标题：内容」拆成两行。
 * 只拆精确命中的已知小节；同一小节只拆一次，避免正文里的「目标：…」变成第二个标题。
 */
export function normalizeInlineHeadings(text: string, sections: string[]): string {
  const wanted = new Set(sections.map(normalizeHeading).filter((title) => title.length > 0));
  if (wanted.size === 0) return String(text ?? '');
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      out.push(line);
      continue;
    }
    const inline = /^(\s*)(.*?)[：:]\s*(.*)$/u.exec(line);
    if (inline) {
      const label = normalizeHeading(inline[2]);
      const content = inline[3].trim();
      if (wanted.has(label) && !seen.has(label)) {
        seen.add(label);
        out.push(label);
        if (content.length > 0) out.push(content);
        continue;
      }
    }
    const heading = normalizeHeading(trimmed);
    if (wanted.has(heading) && !/[：:]/.test(trimmed)) {
      seen.add(heading);
      out.push(heading);
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

export type ExistingStructureKind = 'markdown_table' | 'csv' | 'outline' | 'none';

export interface ExistingStructureInfo {
  kind: ExistingStructureKind;
  /** Markdown 表头或 CSV 首行解析出的列名（无则空数组） */
  columns: string[];
  /** 已有结构原文块（Markdown 表格 / CSV 行 / 提纲行） */
  block: string;
  lineCount: number;
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim())
    .filter((cell) => cell.length > 0);
}

/**
 * B09：识别输入里已有的 Markdown 表格、CSV 数据块或显式提纲。
 * 只做结构识别，不判断任务类型，也不改动原文。
 */
export function detectExistingStructure(rawText: string): ExistingStructureInfo {
  const raw = String(rawText ?? '');
  if (raw.trim().length === 0) return { kind: 'none', columns: [], block: '', lineCount: 0 };
  const lines = raw.split(/\r?\n/);

  // 1) Markdown 表格：表头行 + 分隔行（|---|）
  for (let i = 0; i < lines.length - 1; i += 1) {
    const head = lines[i].trim();
    const sep = lines[i + 1].trim();
    if (!/^\|.*\|$/.test(head) || !/^\|?\s*:?-{3,}/.test(sep)) continue;
    const columns = splitTableRow(head);
    if (columns.length === 0) continue;
    const blockLines: string[] = [lines[i], lines[i + 1]];
    let j = i + 2;
    while (j < lines.length && /^\s*\|.*\|\s*$/.test(lines[j])) {
      blockLines.push(lines[j]);
      j += 1;
    }
    return { kind: 'markdown_table', columns, block: blockLines.join('\n'), lineCount: blockLines.length };
  }

  // 2) CSV / TSV 数据块：至少两行，字段数一致且每行都有分隔符
  for (const delimiter of [',', '\t', ';']) {
    let blockStart = -1;
    let blockCols: string[] = [];
    for (let i = 0; i <= lines.length; i += 1) {
      const line = i < lines.length ? lines[i].trim() : '';
      const cells = line.length > 0 ? line.split(delimiter).map((cell) => cell.trim()) : [];
      const isCsvLine = line.length > 0 && cells.length >= 2 && cells.every((cell) => cell.length > 0);
      if (isCsvLine && (blockStart < 0 || cells.length === blockCols.length)) {
        if (blockStart < 0) {
          blockStart = i;
          blockCols = cells;
        }
      } else {
        if (blockStart >= 0 && i - blockStart >= 2) {
          const end = i - 1;
          return {
            kind: 'csv',
            columns: blockCols,
            block: lines.slice(blockStart, end + 1).join('\n'),
            lineCount: end - blockStart + 1,
          };
        }
        blockStart = isCsvLine ? i : -1;
        blockCols = isCsvLine ? cells : [];
      }
    }
  }

  // 3) 显式提纲：标题 / 一、二、 / 1. 2. / 短横线列表，至少两行
  const outlineRe = /^\s*(?:#{1,4}\s+|(?:[一二三四五六七八九十]+|\d+)[、.)．]\s*|[-*•]\s+)\S+/;
  const outlineLines = lines.filter((line) => outlineRe.test(line));
  if (outlineLines.length >= 2) {
    const block = outlineLines.join('\n');
    const columns = outlineLines
      .map((line) => line.match(/^\s*(?:[-*•]|\d+[.)、]|[一二三四五六七八九十]+[、.])\s*(.+)$/)?.[1]?.trim() ?? '')
      .filter((item) => item.length > 0 && item.length <= 20);
    return { kind: 'outline', columns, block, lineCount: outlineLines.length };
  }

  return { kind: 'none', columns: [], block: '', lineCount: 0 };
}
