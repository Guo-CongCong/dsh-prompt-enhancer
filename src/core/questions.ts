/**
 * 改写结果里的「待补充」归一化。
 *
 * 0.10 之前这件事由前端 `extractTodos()` 用正则猜；截图里的
 * 「标签 = 候选」「11 项问题墙」「其他被当成值」都来自那一步。
 * 从 0.11 起，问题模型归服务端：本模块把模型文本 / 本地模板统一成
 * 有类型、有优先级、可被 UI 直接渲染的 questions。
 */

export type RewriteQuestionKind = 'choice' | 'boolean' | 'text';
export type RewriteQuestionPriority = 'blocking' | 'defaultable';

export interface RewriteQuestionOption {
  value: string;
  label: string;
}

export interface RewriteQuestion {
  id: string;
  /** 首条占位符原文；兼容旧客户端 */
  raw: string;
  /** 同一主题的全部占位符原文，替换时要一起换掉 */
  raws: string[];
  label: string;
  kind: RewriteQuestionKind;
  options: RewriteQuestionOption[];
  priority: RewriteQuestionPriority;
  /** 允许自由输入（例如技术栈的「其他」） */
  allowOther: boolean;
  section?: string;
  default?: string;
  reason?: string;
}

export interface RewriteAssumption {
  id: string;
  label: string;
  value: string;
}

export interface RewriteQuestionBundle {
  questions: RewriteQuestion[];
  assumptions: RewriteAssumption[];
}

export interface NormalizeQuestionsOptions {
  /** B03/B08：复用单一任务决定与已知字段，不再自行猜场景或追问已给信息 */
  decision?: import('./classify.js').TaskDecision;
  known?: import('./classify.js').TaskKnownFields;
}

const SECTION_TITLES = new Set([
  '目标', '功能', '界面与体验', '界面', '交付', '验收', '要求', '需求',
  '读者', '结构', '必须包含', '篇幅', '语气', '数据范围', '分析维度',
  '输出', '合规', '需要提供', '沟通要点', '边界与异常', '技术栈',
  '原始材料', '目标语言',
  'Goal', 'Features', 'UI', 'Delivery', 'Acceptance', 'Requirements',
  'Reader', 'Structure', 'Must include', 'Length', 'Tone', 'Scope',
  'Dimensions', 'Output', 'Compliance', 'Provide', 'Message', 'Edge cases', 'Stack',
  'Source material', 'Target language',
]);

const TODO_RE = /【待补充：([^】\]]*)(?:】|\])/g;

function clean(value: string): string {
  return String(value || '')
    .replace(/^[\s\-*•·]+/u, '')
    .replace(/[\s\]]+$/u, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeHeading(line: string): string | null {
  const cleaned = clean(line)
    .replace(/^[#>*\-\u00b7\u2022]+\s*/u, '')
    .replace(/\*\*/g, '')
    .trim();
  const match = cleaned.match(/^([^：:]{1,16})(?:[：:]\s*(.*))?$/u);
  if (!match) return null;
  const title = match[1].trim();
  return SECTION_TITLES.has(title) ? title : null;
}

function sectionAt(text: string, index: number): string | undefined {
  const before = text.slice(0, Math.max(0, index));
  const lines = before.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const heading = normalizeHeading(lines[i] || '');
    if (heading) return heading;
  }
  return undefined;
}

function hash(value: string): string {
  let h = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

function topicKey(label: string): string {
  const text = clean(label).toLowerCase();
  // 先处理有明确语义的主题，避免「暂停功能验收」被归到验收
  if (/暂停/u.test(text)) return 'pause';
  if (/最高分|本地保存|本地存储/u.test(text)) return 'highscore';
  if (/目标设备|棋盘|移动端|适配|设备/u.test(text)) return 'device';
  if (/技术栈|技术选型|编程语言|开发语言|实现方式|技术框架/u.test(text)) return 'stack';
  if (/写给谁|收件人|目标读者|读者|受众|写给/u.test(text)) return 'recipient';
  if (/目标语言|输出语言|译文语言|翻译成什么语言/u.test(text)) return 'language';
  if (/时间区间|时间范围|周期|日期范围|统计周期/u.test(text)) return 'period';
  if (/拆分维度|分析维度|按什么拆|分组维度|分组/u.test(text)) return 'dimension';
  if (/站点|哪个市场|目标市场/u.test(text)) return 'site';
  if (/操作方式/u.test(text)) return 'operation';
  if (/视觉|配色|主题|风格/u.test(text)) return 'visual';
  if (/交付形态|运行方式|交付|运行/u.test(text)) return 'delivery';
  if (/验收|完成标准|怎样算完成|完成/u.test(text)) return 'acceptance';

  const key = text
    .replace(/^(是否需要|是否|要不要|能不能|能否|需不需要|需要)\s*/u, '')
    .replace(/^(如果|若)\s*/u, '')
    .replace(/(则)?验收.*$/u, '')
    .replace(/(功能|验收|标准|支持|设置|保存|本地|适配|移动端|目标|方式|选项|包含|检测)/gu, '')
    .replace(/[^\p{L}\p{N}]/gu, '');
  return key.length > 0 ? key : clean(label).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

function inferScene(text: string): string {
  if (/爬虫|抓取|采集|scrap|crawl/i.test(text)) return 'crawler';
  if (/贪吃蛇|小游戏|游戏|game/i.test(text)) return 'game';
  if (/页面|网站|网页|前端|React|Vue/i.test(text)) return 'web';
  if (/接口|API|登录|报错|500|bug|修复/i.test(text)) return 'code';
  return 'generic';
}

function defaultFor(label: string, scene: string, hint = ''): string | undefined {
  if (/验收|完成标准|怎样算完成/u.test(label)) {
    const suggested = hint.replace(/^(例如|比如|例[:：]?|如)\s*/u, '').trim();
    if (suggested.length > 0 && suggested.length <= 40) return suggested;
    return scene === 'crawler' ? '成功抓取 100 条且无重复' : '连续完成 5 轮不中断，分数与结束状态正确';
  }

  if (scene === 'crawler') {
    const rules: Array<[RegExp, string]> = [
      [/技术栈|技术选型/u, 'Python + requests / BeautifulSoup'],
      [/存储方式|存储|保存/u, 'CSV 文件'],
      [/操作方式/u, '命令行，手动触发'],
      [/交付形态|交付|运行方式/u, '单个 Python 脚本'],
      [/目标设备|设备/u, '桌面浏览器 / 本地终端'],
      [/视觉|配色|主题|风格/u, '简洁深色终端风格'],
    ];
    for (const [pattern, value] of rules) if (pattern.test(label)) return value;
  }

  const rules: Array<[RegExp, string]> = [
    [/技术栈|技术选型/u, '原生 Canvas（单文件）'],
    [/交付形态/u, '单个 HTML 文件'],
    [/运行方式/u, '直接双击打开'],
    [/操作方式/u, '键盘方向键 / WASD'],
    [/视觉|配色|主题|风格/u, '简洁像素风，深色背景'],
    [/移动端|适配/u, '桌面优先，暂不适配移动端'],
    [/最高分|本地保存/u, '是，使用 localStorage'],
    [/暂停/u, '支持暂停 / 继续'],
    [/目标棋盘|目标设备|设备/u, '桌面浏览器，固定棋盘 20×20'],
  ];
  for (const [pattern, value] of rules) {
    if (pattern.test(label)) return value;
  }
  return undefined;
}

function isBlocking(label: string, kind: RewriteQuestionKind): boolean {
  if (kind === 'text' && /数据源|字段|范围|权限|接口/u.test(label)) return true;
  return /技术栈|技术选型|数据源|字段|存储方式|权限|接口|目标平台/u.test(label);
}

function knownCoversTopic(key: string, known?: import('./classify.js').TaskKnownFields): boolean {
  if (!known) return false;
  if (key === 'recipient') return Boolean(known.recipient);
  if (key === 'period') return Boolean(known.period);
  if (key === 'dimension') return Boolean(known.groupBy);
  if (key === 'site') return Boolean(known.site);
  if (key === 'language') return Boolean(known.language);
  if (key === 'stack') return Boolean(known.stack);
  return false;
}

/** 把一段改写文本里的【待补充：…】收成结构化问题 */
export function normalizeRewriteQuestions(
  text: string,
  scene?: string,
  options?: NormalizeQuestionsOptions,
): RewriteQuestionBundle {
  const source = String(text || '');
  const activeScene = options?.decision?.scene ?? scene ?? inferScene(source);
  const known = options?.known ?? options?.decision?.known;
  const questions: RewriteQuestion[] = [];
  const assumptions: RewriteAssumption[] = [];
  const seen = new Map<string, RewriteQuestion>();

  for (const match of source.matchAll(TODO_RE)) {
    const raw = match[0];
    const index = match.index ?? 0;
    const inner = clean(match[1] || '');
    if (inner.length === 0) continue;

    let label = inner;
    let valuePart = inner;

    const colon = inner.match(/^([^：:]+)[：:]\s*(.*)$/u);
    const paren = inner.match(/^([^（(]+)[（(]([^）)]*)[）)]$/u);
    const comma = inner.match(/^([^，,；;]+)[，,；;]\s*(.*)$/u);

    if (colon) {
      label = clean(colon[1]);
      valuePart = clean(colon[2]);
    } else if (paren) {
      label = clean(paren[1]);
      valuePart = clean(paren[2]);
    } else if (comma) {
      label = clean(comma[1]);
      valuePart = clean(comma[2]);
    } else {
      const before = source.slice(Math.max(0, index - 30), index);
      const context = before.match(/([^\n：:]{1,16})[：:]\s*$/u);
      if (context) label = clean(context[1]);
    }

    const booleanSource = /是否需要|是否|要不要|能不能|能否|需不需要/u.test(inner);
    let kind: RewriteQuestionKind = 'text';
    let options: RewriteQuestionOption[] = [];
    let allowOther = false;

    if (booleanSource && !/[\/|]/u.test(valuePart)) {
      kind = 'boolean';
      label = label
        .replace(/^(是否需要|是否|要不要|能不能|能否|需不需要)\s*/u, '')
        .replace(/(及是否|以及是否)/u, ' / ')
        .trim() || '待确认';
      options = [
        { value: '是', label: '是' },
        { value: '否', label: '否' },
      ];
    } else {
      const rawOptions = valuePart
        .replace(/^如\s*/u, '')
        .split(/[\/|]/u)
        .map(clean)
        .filter((item) => item.length > 0);
      const usable = rawOptions.filter((item) => item !== '其他' && item !== '自定义' && item !== label);
      allowOther = rawOptions.some((item) => item === '其他' || item === '自定义');

      const looksLikeAspects = /视觉|风格|配色|主题/u.test(label) && usable.some((item) => /配色|主题|风格|布局/u.test(item));
      if (usable.length >= 2 && usable.every((item) => item.length <= 16) && !looksLikeAspects) {
        kind = 'choice';
        options = usable.slice(0, 3).map((item) => ({ value: item, label: item }));
      }
    }

    label = clean(label)
      .replace(/^(若|如果)\s*/u, '')
      .replace(/(则)?验收.*$/u, (matchText) => (matchText.startsWith('则') ? '' : matchText))
      .trim();
    if (label.length === 0) label = '待确认';
    if (label.length > 18) label = `${label.slice(0, 17)}…`;

    const key = topicKey(label);
    // B08：输入里已经给出的字段不再追问（只在有 decision/known 时生效，兼容旧调用）
    if (knownCoversTopic(key, known)) continue;
    const existing = seen.get(key);
    if (existing) {
      // 同一主题的重复占位：保留第一条 raw，其余 raw 记在 raws 里一起替换
      if (!existing.raws.includes(raw)) existing.raws.push(raw);
      if (existing.priority === 'defaultable' && isBlocking(label, kind)) existing.priority = 'blocking';

      if (key === 'device') {
        existing.label = '目标设备与适配';
        existing.kind = 'text';
        existing.options = [];
        existing.allowOther = false;
        existing.default = '桌面浏览器，固定棋盘 20×20（暂不适配移动端）';
      } else if (key === 'delivery') {
        existing.label = '交付与运行';
        existing.kind = 'text';
        existing.options = [];
        existing.allowOther = false;
        existing.default = activeScene === 'crawler' ? '单个 Python 脚本，命令行运行' : '单个 HTML 文件，直接双击打开';
      } else if (key === 'acceptance') {
        existing.label = '验收标准';
        existing.kind = 'text';
        existing.options = [];
        existing.allowOther = false;
      } else if (key === 'pause') {
        existing.label = '暂停';
        existing.kind = 'boolean';
        existing.options = [
          { value: '是', label: '是' },
          { value: '否', label: '否' },
        ];
      } else if (key === 'highscore') {
        existing.label = '最高分与本地保存';
        existing.kind = 'boolean';
        existing.options = [
          { value: '是', label: '是' },
          { value: '否', label: '否' },
        ];
      } else if (existing.kind === 'text' && kind === 'choice' && existing.options.length === 0) {
        existing.kind = 'choice';
        existing.options = options;
      }
      continue;
    }

    const priority: RewriteQuestionPriority = isBlocking(label, kind) ? 'blocking' : 'defaultable';
    const defaultValue = priority === 'defaultable' ? defaultFor(label, activeScene, valuePart) : undefined;
    const question: RewriteQuestion = {
      id: `q_${hash(key)}`,
      raw,
      raws: [raw],
      label,
      kind,
      options,
      priority,
      allowOther,
      section: sectionAt(source, index),
      default: defaultValue,
    };
    questions.push(question);
    seen.set(key, question);
  }

  // 合并后的默认项统一回填，避免前面推入的假设与最终 label 不一致
  for (const question of questions) {
    if (question.priority === 'defaultable' && question.default && !assumptions.some((item) => item.id === question.id)) {
      assumptions.push({ id: question.id, label: question.label, value: question.default });
    }
  }

  return { questions, assumptions };
}

/** 只算需要用户确认的主问题：阻塞项优先，默认项降级；B08 默认最多先问 2 项 */
export function primaryQuestions(questions: RewriteQuestion[], limit = 2): RewriteQuestion[] {
  const blocking = questions.filter((q) => q.priority === 'blocking');
  const defaultable = questions.filter((q) => q.priority === 'defaultable');
  return [...blocking, ...defaultable].slice(0, Math.max(1, limit));
}
