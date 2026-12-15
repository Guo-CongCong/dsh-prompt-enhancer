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
