import type { IntentKind, Language, Tier } from '../types.js';
import { countFences, detectLanguage } from './text.js';
import { detectExistingStructure, type ExistingStructureKind } from './outline.js';

export interface ClassifyInput {
  text: string;
  /** 用户或配置请求的档位 */
  requestedTier: Tier;
  defaultTier: Tier;
  /** 是否已结构化（预处理结论） */
  alreadyStructured: boolean;
  /** 是否超长（长材料模式） */
  longMode: boolean;
  /** 深度档依赖 systemPrompt 注入，缺失时必须降档 */
  deepAvailable: boolean;
}

export type TaskScene =
  | 'game'
  | 'crud'
  | 'crawler'
  | 'analysis'
  | 'writing'
  | 'life'
  | 'translation'
  | 'research'
  | 'spreadsheet'
  | 'generic';

export type TaskDeliverable =
  | 'game_app'
  | 'crud_app'
  | 'crawler'
  | 'analysis_result'
  | 'writing_document'
  | 'message'
  | 'translation'
  | 'research_report'
  | 'spreadsheet'
  | 'software_artifact'
  | 'general_answer';

export type TaskOperation =
  | 'translate'
  | 'develop'
  | 'analyze'
  | 'write'
  | 'research'
  | 'reply'
  | 'debug'
  | 'answer'
  | 'organize'
  | 'clean'
  | 'structure';

export interface TaskEvidence {
  code: string;
  matched: string;
  source: 'text' | 'intent';
}

export interface TranslationTaskInfo {
  operation: 'translate';
  /** 去掉操作指令后的原文材料；找不到时回退为完整输入 */
  sourceMaterial: string;
  sourceLanguage: Language | 'unknown';
  /** 归一后的目标语言代码（en / zh / ja / ko / fr / de / es） */
  targetLanguage: string;
  /** 模板与输出使用的语言标签（如 英文 / 中文） */
  targetLabel: string;
  outputLanguage: string;
  hasSource: boolean;
}

/** B08：输入中已经明确给出的槽位，后续 templates / questions 不再重复追问 */
export interface TaskKnownFields {
  site?: string;
  period?: string;
  recipient?: string;
  /** 自然语言输出语言（如 英文 / 中文） */
  language?: string;
  /** 编程语言 / 技术栈（如 Python / React），与自然语言字段分开 */
  stack?: string;
  groupBy?: string;
  channel?: string;
}

export interface SpreadsheetConstraint {
  id: string;
  /** must：必须保留/执行；must_not：禁止/不得做某事 */
  direction: 'must' | 'must_not';
  text: string;
  source: 'original' | 'structure';
}

/** B09：表格 / 电子表格任务的结构化列、列序、派生项与约束 */
export interface SpreadsheetTaskInfo {
  operation: 'organize' | 'clean' | 'structure';
  columns: string[];
  /** 列顺序必须按原给定 */
  preserveOrder: boolean;
  /** 需要计算的派生列（如利润、利润率） */
  derivedColumns: string[];
  /** 口径未定/暂不填写的列 */
  pendingColumns: Array<{ column: string; reason: string }>;
  /** 输入已有结构类型 */
  existingStructure: ExistingStructureKind;
  /** 已有结构原文块 */
  existingBlock: string;
  /** 已有列（Markdown 表头 / CSV 首行 / 提纲项） */
  structureColumns: string[];
  /** 已有结构时只补缺漏，不叠加通用章节 */
  fillOnlyMissing: boolean;
  format: 'table' | 'csv' | 'markdown' | 'unknown';
  stack?: string;
  explanationRequested: boolean;
  constraints: SpreadsheetConstraint[];
}

export interface TaskDecision {
  schemaVersion: 1;
  sourceText: string;
  intent: IntentKind;
  scene: TaskScene;
  deliverable: TaskDeliverable;
  operation: TaskOperation;
  language: Language;
  confidence: number;
  /** 触发依据：意图规则、场景规则、动作+交付物共现或语境线索 */
  evidence: TaskEvidence[];
  translation?: TranslationTaskInfo;
  spreadsheet?: SpreadsheetTaskInfo;
  known: TaskKnownFields;
}

export interface DecideTaskOptions {
  intent?: IntentKind;
  confidence?: number;
  language?: Language;
}

export interface ClassifyResult {
  intent: IntentKind;
  confidence: number;
  language: Language;
  /** 实际生效档位（可能低于请求档位） */
  tier: Tier;
  /** 降档原因，面板可解释 */
  downgrades: string[];
  skip: boolean;
  skipReason?: 'chat_passthrough';
  /** B03：单一任务决定，后续渲染、模板、问题归一化都复用它 */
  decision: TaskDecision;
}

/** 关键词规则：按优先级从高到低匹配，命中越靠前越具体 */
const INTENT_RULES: Array<{ intent: IntentKind; weight: number; patterns: RegExp[] }> = [
  {
    intent: 'chat',
    weight: 4,
    patterns: [/^(在吗|在么|你好|您好|hi|hello|hey|嗨|谢谢|多谢|好的|ok|okay|嗯+|收到|test|测试一下)[\s!！。.~，,？?]*$/i],
  },
  {
    intent: 'translation',
    weight: 3,
    patterns: [/翻译|翻成|翻译成|译成|译为|英文怎么说|中文怎么说|translate|translation|localize/i],
  },
  {
    intent: 'code_debug',
    weight: 2.5,
    patterns: [
      /报错|错误|异常|崩溃|不生效|没反应|排查|堆栈|断点|复现|失败|超时|内存泄漏|性能问题|白屏|控制台/,
      /\b(?:\w*(?:Error|Exception)|error|exception|stack ?trace|traceback|bug|crash|failed|undefined is not|cannot read|segfault|permission denied|EACCES)\b/i,
    ],
  },
  {
    // “补测试”里的“失败”是测试场景而不是故障现象，必须先于 code_debug 判定
    intent: 'code_change',
    weight: 3.0,
    patterns: [
      /(补|写|加|新增|补充|完善).{0,6}(单元测试|单测|测试用例|用例|集成测试|回归测试)/,
      /(单元测试|单测|测试用例).{0,10}(覆盖|补充|补齐|补全)/,
    ],
  },
  {
    intent: 'code_change',
    weight: 2.0,
    patterns: [
      /实现|新增|重构|改造|迁移|升级|加一个|写个函数|写一个函数|接口|组件|脚本|单元测试/,
      /\b(implement|refactor|migrate|upgrade|add feature|write a function|endpoint|component)\b/i,
    ],
  },
  {
    // 0.53.24：代码产物优先。`写一个…脚本/扩展` 是开发需求，不是写作；
    // 产物名词后接「文档/说明/文案/介绍/报告/方案」时这条高权重规则不命中，交回原有规则。
    intent: 'code_change',
    weight: 4.2,
    patterns: [
      /(?:做|写|编写|开发|实现|搭建|生成|制作).{0,20}(?:脚本|程序|插件|扩展|组件|接口|爬虫|网页|网站|应用|App|小程序|函数|命令|代码)(?!文档|说明|文案|介绍|报告|方案)/u,
      /(?:写|编写|生成|产出)\s*(?:一段|一个|一条)?\s*SQL\s*(?:查询|语句)/iu,
      /\bSQL\s*(?:查询|语句)\b.{0,12}(?:统计|汇总|计算|查询)/iu,
    ],
  },
  {
    // 0.53.24：`写产品介绍` / `写招聘 JD` 是写作产物，不能被 general_qa 的「介绍」抢走；
    // `介绍一下 Redis` 没有「写/撰写/起草」前缀，仍是 general_qa。
    intent: 'writing',
    weight: 3.4,
    patterns: [
      /(?:写|撰写|起草)\s*(?:一份|一篇|一个|个|段)?\s*(?:产品|服务|品牌|公司|项目|课程|活动|自我)?\s*(?:介绍|简介)/u,
      /(?:写|撰写|起草).{0,8}(?:招聘|职位描述|\bJD\b)/iu,
      // 0.53.28：`写产品需求` 是文档交付，不是通用问答；`产品需求分析` 无写作动词，仍归分析。
      /(?:写|撰写|起草)\s*(?:一份|一篇|一个|个)?\s*(?:产品|业务|系统)?\s*(?:需求文档|需求说明|需求)(?!分析|调研)/u,
    ],
  },
  {
    // “帮我做一个贪吃蛇小游戏”这类“动词 + 产物”是开发需求，不是通用问答。
    // 放在 writing 之前、general_qa 之前；裸“游戏/网页”不单独命中，避免把行业分析误判成开发。
    intent: 'code_change',
    weight: 3.2,
    patterns: [
      /(做|写|开发|实现|搭建|生成|制作|画).{0,8}(一个|个|一款|套)?\s*(小游戏|游戏|网页|网站|应用|App|小程序|脚本|程序|插件|工具|组件|页面|接口|爬虫)/u,
      /(做|开发|搭建|实现).{0,6}(管理后台|后台管理|管理系统|台账|后台)/,
      /\b(build|create|make|develop|implement|write)\b.{0,16}\b(game|app|website|web app|script|program|plugin|tool|component|page|api|crawler)\b/i,
    ],
  },
  {
    intent: 'writing',
    weight: 2.8,
    patterns: [
      /(写|拟|起草)(一封|一份|个|条)?\s*(邮件|回复|答复|话术|通知|说明)/,
      /(拟|写|起草).{0,8}(通知|说明|回复|答复|公告)/,
      /(客户|买家).{0,12}(退款|退货|少发|漏发|缺件|配件|售后)/,
      /(退款|退货|发货|物流|配件|缺件|漏发|补发|售后|订单).{0,12}(回复|答复|说明|处理|沟通|通知)/,
      /写.{0,8}(周报|日报|月报|邮件|文案|总结|提纲|讲稿|稿子|release note|changelog|postmortem|rfc)|写一?[篇份段个]|撰写|周报|日报|月报|邮件|文案|润色|改写|提纲|讲稿|稿子|总结一下|汇报|release note|changelog|postmortem|rfc|design doc/i,
      /\b(draft|rewrite|polish|newsletter|email|report|summary)\b/i,
    ],
  },
  {
    intent: 'analysis',
    weight: 2.0,
    patterns: [
      // 不用裸“数据”：会误命中“向量数据库”“数据结构”这类研究型表述
      /分析|诊断|为什么|原因|评估|对比|指标|下降|上涨|留存|转化|归因|复盘|数据分析/,
      // 表格核对不是“开发”，也不是泛问答；先识别“表/尺寸/SKU + 核对/比对/找误差”
      /(核对|比对|校验|筛查|找出|整理).{0,12}(表|数据|SKU|清单|尺寸|价格)/,
      /(表|数据|SKU|清单|尺寸|价格).{0,12}(核对|比对|校验|筛查|找出|整理)/,
      /(异常值|误差|不一致)/,
      /\b(analy[sz]e|diagnose|why|compare|evaluate|metric|funnel|retention|churn)\b/i,
    ],
  },
  {
    intent: 'research',
    weight: 1.6,
    patterns: [
      /调研|研究|竞品|选型|综述|资料|市场情况|行业|方案对比/,
      /\b(research|survey|landscape|benchmark|competitor|trade-?off)\b/i,
    ],
  },
  {
    // “行业”单独出现仍可能是分析（分析小游戏行业留存）；只有明确调研动作/选型才抬到 research。
    intent: 'research',
    weight: 3.0,
    patterns: [/调研|竞品|选型|方案对比/],
  },
  {
    intent: 'general_qa',
    weight: 1,
    patterns: [
      /是什么|什么是|如何|怎么|区别|解释|介绍|原理|为什么/,
      /\b(what is|how (do|to|does)|difference|explain|introduce)\b/i,
    ],
  },
];

export function classifyIntent(text: string): { intent: IntentKind; confidence: number } {
  const trimmed = text.trim();
  // B04：否定句里的“不要开发后台 / 不设计数据库”不是开发请求；先遮蔽否定开发小句再判意图。
  const scoringText = maskNegatedDevelopment(trimmed);
  let best: { intent: IntentKind; score: number } = { intent: 'general_qa', score: 0 };
  for (const rule of INTENT_RULES) {
    let hits = 0;
    for (const pattern of rule.patterns) {
      if (pattern.test(scoringText)) hits += 1;
    }
    if (hits === 0) continue;
    const score = rule.weight + hits * 0.6;
    if (score > best.score) best = { intent: rule.intent, score };
  }
  // B04：明确“只做分析”的任务即使正文提到后台/订单，也保持分析意图。
  if (ANALYSIS_ONLY_RE.test(scoringText) && !positiveDevelopmentAction(scoringText) && !TRANSLATION_ACTION_RE.test(trimmed)) {
    if (best.intent !== 'analysis') {
      best = { intent: 'analysis', score: Math.max(best.score, 2.8) };
    }
  }
  // 代码围栏 + 报错特征，进一步提高 code_debug 置信度
  if (best.intent === 'code_debug' && countFences(trimmed) > 0) best.score += 0.8;
  const confidence = Math.min(0.95, 0.45 + best.score * 0.1);
  return { intent: best.intent, confidence };
}

/**
 * 选档：只降不升。
 * 设计立场是“增强越少越安全”，因此任何不确定信号都向下调整。
 */
export function selectTier(input: ClassifyInput): ClassifyResult {
  const { intent, confidence } = classifyIntent(input.text);
  const language = detectLanguage(input.text);
  const decision = decideTask(input.text, { intent, confidence, language });
  const downgrades: string[] = [];
  let tier: Tier = input.requestedTier ?? input.defaultTier;

  if (intent === 'chat') {
    return {
      intent,
      confidence,
      language,
      tier: 'light',
      downgrades,
      skip: true,
      skipReason: 'chat_passthrough',
      decision,
    };
  }

  if (tier === 'deep' && !input.deepAvailable) {
    tier = 'standard';
    downgrades.push('deep_requires_system_prompt');
  }

  if (input.longMode && tier === 'deep') {
    tier = 'standard';
    downgrades.push('long_input_cap');
  }

  // 已结构化输入：二次增强只会叠加，最多轻改（边界用例 8）
  if (input.alreadyStructured && tier !== 'light') {
    tier = 'light';
    downgrades.push('already_structured');
  }

  // 极短输入：套模板会显著放大噪声，降为轻改。
  // 例外是报错排查——这类描述天生很短（“登录接口 500 报错”），而降档会让最需要增强的场景失效。
  const compact = input.text.replace(/\s+/g, '');
  const reportShortEnough = intent === 'code_debug' && compact.length >= 12;
  if (tier !== 'light' && compact.length <= 16 && !reportShortEnough) {
    tier = 'light';
    downgrades.push('short_input');
  }

  // 单句问答且无附加约束：轻改足够
  if (tier === 'standard' && intent === 'general_qa' && compact.length <= 60) {
    tier = 'light';
    downgrades.push('simple_question');
  }

  return { intent, confidence, language, tier, downgrades, skip: false, decision };
}

const TRANSLATION_ACTION_RE = /(?:翻译|翻成|翻译成|译成|译为|译出|译自|translate|localize)/i;
const ANALYSIS_ONLY_RE = /(?:只做|仅做|只进行|仅进行|只用于|仅用于|只用来|仅用来|只为|仅限)[^。；;！？\n]{0,6}(?:分析|统计|报表|复盘|诊断|解读|核对|审计|评估)/;
const DEVELOPMENT_ACTION_RE =
  /(?:开发|搭建|实现|制作|建立|创建|新建|重构|编写|写|做|设计)(?:一个|一套|个|款)?[^。；;！？\n]{0,18}(?:管理后台|后台管理系统|后台管理|管理系统|CRUD|增删改查|台账|后台|订单系统|订单管理|运营系统|数据管理)/i;
const GENERAL_DEV_ACTION_RE =
  /(?:开发|搭建|实现|制作|编写|写|做|重构)(?:一个|一套|个|款)?[^。；;！？\n]{0,18}(?:脚本|程序|插件|扩展|组件|接口|爬虫|网页|网站|应用|App|小程序|函数|命令|代码|页面|游戏)/i;

function maskNegatedDevelopment(text: string): string {
  return String(text ?? '').replace(
    /(?:不要|不得|不能|禁止|无需|不需要|别|不做|不进行|不再|不准|严禁|不是|不)[^。；;！？\n]{0,16}(?:开发|设计|搭建|实现|后台|数据库|代码)[^。；;！？\n]*/g,
    ' ',
  );
}

function positiveDevelopmentAction(text: string): boolean {
  const masked = maskNegatedDevelopment(text);
  return DEVELOPMENT_ACTION_RE.test(masked) || GENERAL_DEV_ACTION_RE.test(masked);
}

function isDocumentForm(rawText: string): boolean {
  return (
    /(邮件|书信|信件|信函|函件|模板|文案|报告|方案|文章|稿件|草稿)/.test(rawText) ||
    /(?:一封|一份|拟一份|写一份)[^，。；,.;！？!?]{0,16}(?:说明|公告)/.test(rawText)
  );
}

const LANGUAGE_MAP: Array<{ pattern: RegExp; code: string; zh: string; en: string }> = [
  { pattern: /英文|英语|english/i, code: 'en', zh: '英文', en: 'English' },
  { pattern: /中文|汉语|chinese/i, code: 'zh', zh: '中文', en: 'Chinese' },
  { pattern: /日文|日语|japanese/i, code: 'ja', zh: '日文', en: 'Japanese' },
  { pattern: /韩文|韩语|korean/i, code: 'ko', zh: '韩文', en: 'Korean' },
  { pattern: /法文|法语|french/i, code: 'fr', zh: '法文', en: 'French' },
  { pattern: /德文|德语|german/i, code: 'de', zh: '德文', en: 'German' },
  { pattern: /西班牙文|西班牙语|spanish/i, code: 'es', zh: '西班牙文', en: 'Spanish' },
];

function languageInfo(raw: string): { code: string; zh: string; en: string } | undefined {
  const match = LANGUAGE_MAP.find((item) => item.pattern.test(raw));
  return match ? { code: match.code, zh: match.zh, en: match.en } : undefined;
}

function extractTranslationInfo(rawText: string): TranslationTaskInfo | undefined {
  const raw = String(rawText ?? '').trim();
  if (!TRANSLATION_ACTION_RE.test(raw)) return undefined;

  let target: { code: string; zh: string; en: string } | undefined;
  const afterAction = raw.match(
    /(?:翻译|翻|译)(?:成|为|作|到)?\s*(?:into\s+)?(英文|英语|中文|汉语|日文|日语|韩文|韩语|法文|法语|德文|德语|西班牙文|西班牙语|english|chinese|japanese|korean|french|german|spanish)/i,
  );
  if (afterAction) target = languageInfo(afterAction[1]);
  if (!target) {
    const translateInto = raw.match(/translate\b[^.\n]{0,24}\binto\s+(english|chinese|japanese|korean|french|german|spanish)/i);
    if (translateInto) target = languageInfo(translateInto[1]);
  }
  if (!target) {
    const enToZh = /英译中|英文翻译成中文|英文译成中文/.test(raw);
    const zhToEn = /中译英|中文翻译成英文|中文译成英文/.test(raw);
    if (enToZh) target = languageInfo('中文');
    else if (zhToEn) target = languageInfo('英文');
  }

  const stripInstructions = (value: string): string => value
    .replace(
      /(?:只做翻译|只交付译文|只保留译文|只输出译文|仅做翻译|仅输出译文|不要改写|不要补充|不要增删|不能自行添加|不得添加|不要添加|不能补充)[^。！？!?\n]*[。！？!?]?/g,
      ' ',
    )
    .trim();

  const colonMatch = raw.match(/[：:]\s*([\s\S]+)$/);
  let material = '';
  if (colonMatch && colonMatch.index !== undefined) {
    const afterColon = colonMatch[1].trim();
    const beforeColon = raw.slice(0, colonMatch.index);
    const afterStartsInstruction = /^(?:请)?(?:只做翻译|只交付译文|只保留译文|只输出译文|仅做翻译|仅输出译文|不要改写|不要补充|不要增删|不能自行添加|不得添加|不要添加|不能补充|请勿添加|不要额外补充)/.test(afterColon);
    if (afterStartsInstruction) {
      const rest = stripInstructions(afterColon);
      if (rest.length > 0) {
        // M 变体：指令紧贴冒号，原文材料仍在同一段后面
        material = rest;
      } else {
        // 指令在句尾（T 变体）：冒号后不是原文材料，材料在翻译动作之前
        material = beforeColon
          .replace(/(?:请)?(?:把下面[^。；;！？!?\n]*?)?(?:翻译|翻成|译成|译为|译)[^。；;！？!?:：\n]*$/u, ' ')
          .trim();
      }
    } else {
      material = stripInstructions(afterColon);
    }
  }
  if (material.length === 0) {
    const quoted = raw.match(/[“"「『]([^”"」』]{2,})[”"」』]/);
    if (quoted) material = quoted[1].trim();
  }
  if (material.length === 0) material = stripInstructions(raw);
  const targetLanguage = target?.code ?? 'zh';
  const targetLabelZh = target?.zh ?? '中文';
  const targetLabelEn = target?.en ?? 'Chinese';
  const outputLanguage = targetLabelZh;
  const sourceLanguage = detectLanguage(material);
  return {
    operation: 'translate',
    sourceMaterial: material,
    sourceLanguage,
    targetLanguage,
    targetLabel: targetLabelZh,
    outputLanguage,
    hasSource: material.length > 0 && (material !== raw || /[：:]/.test(raw)),
  };
}

/** B08：从输入抽取已知槽位；不把占位示例当作已给信息。 */
export function extractKnownFields(rawText: string): TaskKnownFields {
  const raw = String(rawText ?? '');
  const text = raw.replace(/【待补充：[^】]*】/g, ' ');
  const known: TaskKnownFields = {};

  const site = text.match(/(?:美国|加拿大|英国|德国|法国|日本|澳大利亚|澳洲|墨西哥|新加坡|印度|欧洲|北美|全球)(?:站|市场|站点)/);
  if (site) known.site = site[0];
  else {
    const siteLabel = text.match(/(?:站点|市场)\s*[：:]\s*([^\s，。；,;]{2,12})/);
    if (siteLabel) known.site = siteLabel[1];
  }

  const period = text.match(/(?:最近|近|过去|前)\s*\d+\s*(?:天|日|周|个月|月|年)/);
  if (period) known.period = period[0].trim();
  else {
    const dateRange = text.match(/\d{4}年\d{1,2}月(?:\d{1,2}日)?\s*(?:至|到|-|~)\s*\d{4}年\d{1,2}月(?:\d{1,2}日)?/);
    if (dateRange) known.period = dateRange[0];
  }

  const recipient = text.match(/(?:给|向|回复|写给|发给|通知)\s*(买家|客户|用户|老板|领导|上级|直属上级|同事|团队|新人|投资人|供应商|卖家)/);
  if (recipient) known.recipient = recipient[1];

  const targetLang = extractTranslationInfo(text)?.targetLabel;
  const lang = targetLang ? [targetLang] : text.match(/(英文|英语|中文|汉语|日文|日语|韩文|韩语|法文|法语|德文|德语|西班牙文|西班牙语)/);
  if (lang) known.language = lang[0];

  const stackPatterns: RegExp[] = [
    /(?:用|使用|基于|采用|以)\s*(Python|JavaScript|TypeScript|Node\.js|Node|Java|Golang|Go|Rust|PHP|Ruby|C\+\+|C#|React|Vue|Angular|Svelte|Django|Flask|FastAPI|Spring|Express|SQL|MySQL|PostgreSQL|MongoDB|Redis)\b/i,
    /\b(Python|JavaScript|TypeScript|Node\.js|Java|Golang|Rust|PHP|Ruby|C\+\+|C#|React|Vue|Angular|Svelte|Django|Flask|FastAPI|Spring|Express|MySQL|PostgreSQL|MongoDB|Redis)\b/i,
  ];
  for (const pattern of stackPatterns) {
    const match = text.match(pattern);
    if (match) {
      known.stack = match[1];
      break;
    }
  }

  const groupBy = text.match(/(?:按|按照)\s*([^，。；,;\n]{1,12}?)\s*(?:分组|汇总|拆分|拆开|统计)/);
  if (groupBy) known.groupBy = groupBy[1].trim();

  const channel = text.match(/(邮件正文|邮件|在线客服|客服聊天|电话|短信|站内信|消息)/);
  if (channel) known.channel = channel[1];

  return known;
}

function cleanColumnNames(input: string): string[] {
  return input
    .split(/、|\||,|，|\/|→|->/)
    .map((item) =>
      item
        .replace(/^[\s"'`“”‘’【】[\]]+/, '')
        .replace(/[\s"'`“”‘’【】[\].。；;]+$/, '')
        .trim(),
    )
    .filter((item) => item.length > 0 && item.length <= 20 && !/^(?:这|共|第)?[一二两三四五六七八九十\d]+列$/.test(item));
}

function parseColumnCount(text: string): number {
  const match = text.match(/(?:这|共)?\s*([一二两三四五六七八九十\d]+)\s*列/);
  if (!match) return 0;
  const raw = match[1];
  if (/^\d+$/.test(raw)) return Number(raw);
  const digits: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
  return digits[raw] ?? 0;
}

/**
 * B09：表格 / CSV 任务识别与列、列序、派生项、待定项提取。
 * 返回 undefined 表示不是表格/电子表格任务（普通分析、普通 CSV 读取不受影响）。
 */
export function extractSpreadsheetInfo(rawText: string): SpreadsheetTaskInfo | undefined {
  const raw = String(rawText ?? '');
  if (raw.trim().length === 0) return undefined;
  const existing = detectExistingStructure(raw);
  const tableAction =
    /(?:整理|汇总|转换|转|输出|生成|制作|做|变成|整理成)(?:成|为|一份|一张|一个)?\s*(?:表格|电子表格|数据表)/.test(raw) ||
    /(?:清洗|清理|规范化)[^。；;\n]{0,14}(?:csv|CSV|表格)/.test(raw) ||
    /(?:csv|CSV)[^。；;\n]{0,14}(?:清洗|清理|规范化)/.test(raw);
  const editExisting =
    existing.kind !== 'none' &&
    /(?:表格|CSV|csv|表头|列名|列顺序|字段)/.test(raw) &&
    /(?:整理|清洗|排序|去重|补|填|合并|保留|修改|更新|转换|转成|输出|调整|按)/.test(raw);
  if (!tableAction && !editExisting) return undefined;

  const known = extractKnownFields(raw);
  const stack = known.stack;

  // 1) 显式列名列表：按顺序保留 A、B、C 这五列 / 只保留 A、B、C 三列
  let columns: string[] = [];
  const listPatterns: RegExp[] = [
    /(?:按顺序保留|原顺序保留|只保留|保留|包含|列(?:名|顺序)?\s*(?:为|是|包括|包含)?\s*[：:]?)\s*([^。；;！!？?\n]{2,100}?)\s*(?:这|共)?\s*[一二两三四五六七八九十\d]+\s*列/,
    /(?:列名|列顺序|字段)\s*(?:为|是|包括|包含|[：:])\s*([^\n。；;]{2,80})/,
  ];
  for (const pattern of listPatterns) {
    const match = raw.match(pattern);
    if (!match) continue;
    const parsed = cleanColumnNames(match[1]);
    if (parsed.length >= 2) {
      columns = parsed;
      break;
    }
  }
  if (columns.length === 0 && (existing.kind === 'markdown_table' || existing.kind === 'csv')) {
    columns = existing.columns.filter((item) => item.length > 0);
  }

  const preserveOrder = /(?:按顺序|原顺序|顺序不变|按给定顺序|保持[^。；;\n]{0,6}顺序|依次)/.test(raw);
  const derivedColumns = columns.filter((column) =>
    /利润|毛利|转化率|点击率|ACOS|ROI|CTR|CPC|成本|费用|合计|总计/i.test(column),
  );
  const pendingColumns: Array<{ column: string; reason: string }> = [];
  for (const sentence of raw.split(/[。；;\n]/)) {
    if (!/(?:待定|还没有|尚无|暂不|先不写|未提供|未知)/.test(sentence)) continue;
    const mentioned = columns.filter((column) => sentence.includes(column));
    if (mentioned.length > 0) {
      for (const column of mentioned) pendingColumns.push({ column, reason: sentence.trim() });
    } else if (derivedColumns.length > 0) {
      pendingColumns.push({ column: derivedColumns[derivedColumns.length - 1], reason: sentence.trim() });
    }
  }
  const pendingSet = new Set(pendingColumns.map((item) => item.column));

  const constraints: SpreadsheetConstraint[] = [];
  if (columns.length > 0) {
    constraints.push({
      id: 'columns',
      direction: 'must',
      text: preserveOrder
        ? `按原顺序保留 ${columns.join('、')}（共${columns.length}列）`
        : `保留指定列：${columns.join('、')}（共${columns.length}列）`,
      source: 'original',
    });
  }
  if (preserveOrder) {
    constraints.push({ id: 'column-order', direction: 'must', text: '列顺序与给定保持一致，不调整列序', source: 'original' });
  }
  if (columns.length > 0 || existing.kind !== 'none') {
    constraints.push({
      id: 'no-extra-columns',
      direction: 'must_not',
      text: '列数、列名与顺序按给定，不额外增列或改列名',
      source: 'original',
    });
  }
  for (const column of derivedColumns) {
    constraints.push({
      id: `derived-${column}`,
      direction: 'must',
      text: pendingSet.has(column)
        ? `保留 ${column} 列；口径未明确，先标“待定”，不得猜口径或删列`
        : `保留派生列 ${column}，按给定口径计算`,
      source: 'original',
    });
  }
  if (/必须保留表头|保留表头/.test(raw)) {
    constraints.push({ id: 'keep-header', direction: 'must', text: '必须保留表头', source: 'original' });
  }
  if (/(?:禁止|不得|不要|不能)覆盖原文件|不默认原地写入/.test(raw)) {
    constraints.push({ id: 'protect-original', direction: 'must_not', text: '禁止覆盖原文件', source: 'original' });
  }
  if (/保留前导[零0]/.test(raw)) {
    constraints.push({ id: 'leading-zero', direction: 'must', text: '保留前导零', source: 'original' });
  }
  if (/生成新文件/.test(raw)) {
    constraints.push({ id: 'new-file', direction: 'must', text: '生成新文件', source: 'original' });
  }
  if (stack) {
    constraints.push({ id: 'stack', direction: 'must', text: `使用 ${stack} 处理`, source: 'original' });
  }
  if (existing.kind !== 'none') {
    constraints.push({
      id: 'preserve-existing-structure',
      direction: 'must',
      text: '保留已有表头、列顺序与已有内容，只补充缺漏',
      source: 'structure',
    });
  }

  const operation: SpreadsheetTaskInfo['operation'] = /(?:清洗|清理|规范化)/.test(raw)
    ? 'clean'
    : existing.kind !== 'none' && !tableAction
      ? 'structure'
      : 'organize';
  const format: SpreadsheetTaskInfo['format'] = /csv|csv/i.test(raw)
    ? 'csv'
    : existing.kind === 'markdown_table'
      ? 'markdown'
      : 'table';
  return {
    operation,
    columns,
    preserveOrder,
    derivedColumns,
    pendingColumns,
    existingStructure: existing.kind,
    existingBlock: existing.block,
    structureColumns: existing.columns,
    fillOnlyMissing: existing.kind !== 'none',
    format,
    ...(stack ? { stack } : {}),
    explanationRequested: /(?:简要说明|说明)/.test(raw),
    constraints,
  };
}

function deliverableFor(scene: TaskScene, intent: IntentKind): TaskDeliverable {
  switch (scene) {
    case 'game':
      return 'game_app';
    case 'crud':
      return 'crud_app';
    case 'crawler':
      return 'crawler';
    case 'analysis':
      return 'analysis_result';
    case 'spreadsheet':
      return 'spreadsheet';
    case 'writing':
      return 'writing_document';
    case 'life':
      return 'message';
    case 'translation':
      return 'translation';
    case 'research':
      return 'research_report';
    default:
      return intent === 'code_change' || intent === 'code_debug' ? 'software_artifact' : 'general_answer';
  }
}

function operationFor(scene: TaskScene, intent: IntentKind): TaskOperation {
  if (scene === 'translation' || intent === 'translation') return 'translate';
  if (scene === 'crud' || scene === 'game' || scene === 'crawler') return 'develop';
  if (scene === 'spreadsheet') return 'organize';
  if (scene === 'analysis' || intent === 'analysis') return 'analyze';
  if (scene === 'writing' || intent === 'writing') return 'write';
  if (scene === 'life') return 'reply';
  if (scene === 'research' || intent === 'research') return 'research';
  if (intent === 'code_debug') return 'debug';
  if (intent === 'code_change') return 'develop';
  return 'answer';
}

function decideScene(
  rawText: string,
  intent: IntentKind,
  translation: TranslationTaskInfo | undefined,
): { scene: TaskScene; evidence: TaskEvidence[] } {
  const evidence: TaskEvidence[] = [];
  if (intent === 'translation' || translation) {
    evidence.push({ code: 'scene.translation.operation', matched: 'translate', source: 'text' });
    return { scene: 'translation', evidence };
  }
  if (intent === 'research') {
    evidence.push({ code: 'scene.research.intent', matched: 'research', source: 'intent' });
    return { scene: 'research', evidence };
  }
  if (
    intent === 'writing' &&
    isDocumentForm(rawText) &&
    /(退款|退货|售后|补发|漏发|缺件|配件)/.test(rawText)
  ) {
    evidence.push({ code: 'scene.writing.document_form', matched: 'document+after_sales', source: 'text' });
    return { scene: 'writing', evidence };
  }
  if (intent === 'writing' && /(客户|买家).{0,12}(退款|退货|少发|漏发|缺件|配件|售后)|(补发|漏发|缺件)/.test(rawText)) {
    if (isDocumentForm(rawText)) {
      evidence.push({ code: 'scene.writing.document_form', matched: 'document', source: 'text' });
      return { scene: 'writing', evidence };
    }
    evidence.push({ code: 'scene.life.after_sales', matched: 'after_sales', source: 'text' });
    return { scene: 'life', evidence };
  }
  if (
    (intent === 'code_change' || intent === 'writing') &&
    /\bSQL\b/i.test(rawText) &&
    /(?:查询|语句|统计|汇总|select|query)/i.test(rawText)
  ) {
    evidence.push({ code: 'scene.generic.sql_deliverable', matched: 'SQL', source: 'text' });
    return { scene: 'generic', evidence };
  }

  const positive = maskNegatedDevelopment(rawText);
  const spreadsheet = extractSpreadsheetInfo(rawText);
  if (spreadsheet) {
    evidence.push({
      code: 'scene.spreadsheet.table',
      matched: `${spreadsheet.operation}:${spreadsheet.existingStructure}`,
      source: 'text',
    });
    return { scene: 'spreadsheet', evidence };
  }
  if (intent !== 'analysis') {
    const game = rawText.match(/(?:贪吃蛇|俄罗斯方块|扫雷|2048|五子棋|井字棋|小游戏|游戏|game)/i);
    const gameAction = /(?:做|写|开发|搭建|实现|制作)(?:一个|一款|套|个)?[^。；;！？\n]{0,16}(?:贪吃蛇|俄罗斯方块|扫雷|2048|五子棋|井字棋|小游戏|游戏|game)/i.test(positive);
    if (game && gameAction) {
      evidence.push({ code: 'scene.game.action+deliverable', matched: game[0], source: 'text' });
      return { scene: 'game', evidence };
    }
    const crawler = positive.match(/(?:爬虫|抓取|采集|爬取|crawler|scrape)[^。；;！？\n]{0,20}/i);
    if (crawler && /(?:做|写|开发|搭建|实现|编写|制作|建)[^。；;！？\n]{0,16}(?:爬虫|抓取|采集|爬取|crawler|scrape)/i.test(positive)) {
      evidence.push({ code: 'scene.crawler.action+deliverable', matched: crawler[0].trim(), source: 'text' });
      return { scene: 'crawler', evidence };
    }
    const crud = positive.match(DEVELOPMENT_ACTION_RE);
    if (crud) {
      evidence.push({ code: 'scene.crud.action+deliverable', matched: crud[0], source: 'text' });
      return { scene: 'crud', evidence };
    }
  } else if (DEVELOPMENT_ACTION_RE.test(positive) && !ANALYSIS_ONLY_RE.test(rawText)) {
    const crud = positive.match(DEVELOPMENT_ACTION_RE);
    if (crud) {
      evidence.push({ code: 'scene.crud.action+deliverable', matched: crud[0], source: 'text' });
      return { scene: 'crud', evidence };
    }
  }

  const analysis = rawText.match(/(分析|报表|洞察|趋势|统计|核对|比对|校验|筛查|找出.{0,8}(?:误差|异常|不一致))/);
  if (analysis) {
    evidence.push({ code: 'scene.analysis.action', matched: analysis[0], source: 'text' });
    return { scene: 'analysis', evidence };
  }
  if (intent === 'analysis') {
    evidence.push({ code: 'scene.analysis.intent', matched: 'analysis', source: 'intent' });
    return { scene: 'analysis', evidence };
  }
  const writing = rawText.match(
    /(写|撰写|起草)(一封|一份|个|条)?\s*(邮件|通知|说明|话术)|(写|撰写|起草).{0,12}(邮件|通知|说明|公告)|(写|撰写|汇报|总结|评审).{0,8}方案|周报|日报|月报|文案|稿子|提纲|讲稿|报告|总结|汇报|release note|changelog|postmortem|rfc|design doc|(写|撰写|起草)[^，。；\n]{0,20}(?:指南|手册|教程|操作指南)/i,
  );
  if (writing) {
    evidence.push({ code: 'scene.writing.action', matched: writing[0], source: 'text' });
    return { scene: 'writing', evidence };
  }
  const life = rawText.match(/(发货|退款|退货|退换|快递|物流|报销|请假|发票|催一下|催单|客服|投诉|售后|配件|缺件|少发|漏发|补发|订单(状态|号))/);
  if (life && intent !== 'code_debug' && intent !== 'code_change') {
    evidence.push({ code: 'scene.life.context', matched: life[0], source: 'text' });
    return { scene: 'life', evidence };
  }
  if (intent === 'writing') {
    evidence.push({ code: 'scene.writing.intent', matched: 'writing', source: 'intent' });
    return { scene: 'writing', evidence };
  }
  evidence.push({ code: 'scene.generic.fallback', matched: 'generic', source: 'intent' });
  return { scene: 'generic', evidence };
}

/** B03：唯一任务判定入口（意图 + 场景 + 交付物 + 触发依据）。 */
export function decideTask(text: string, options: DecideTaskOptions = {}): TaskDecision {
  const sourceText = String(text ?? '').trim();
  const computed = options.intent
    ? { intent: options.intent, confidence: options.confidence ?? 0.7 }
    : classifyIntent(sourceText);
  const intent = computed.intent;
  const confidence = options.confidence ?? computed.confidence;
  const language = options.language ?? detectLanguage(sourceText);
  const translation = intent === 'translation' || TRANSLATION_ACTION_RE.test(sourceText) ? extractTranslationInfo(sourceText) : undefined;
  const { scene, evidence } = decideScene(sourceText, intent, translation);
  const spreadsheet = scene === 'spreadsheet' ? extractSpreadsheetInfo(sourceText) : undefined;
  const known = extractKnownFields(sourceText);
  // 翻译任务的“目标语言”比正文里第一个语言词更权威（如“把下面这句英文翻译成中文”）
  if (translation?.targetLabel) known.language = translation.targetLabel;
  const allEvidence: TaskEvidence[] = [
    { code: `intent.${intent}`, matched: intent, source: 'intent' },
    ...evidence,
  ];
  return {
    schemaVersion: 1,
    sourceText,
    intent,
    scene,
    deliverable: deliverableFor(scene, intent),
    operation: spreadsheet ? spreadsheet.operation : operationFor(scene, intent),
    language,
    confidence,
    evidence: allEvidence,
    ...(translation ? { translation } : {}),
    ...(spreadsheet ? { spreadsheet } : {}),
    known,
  };
}
