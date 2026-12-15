import type { IntentKind, Language, Tier } from '../types.js';
import { countFences, detectLanguage } from './text.js';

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
  let best: { intent: IntentKind; score: number } = { intent: 'general_qa', score: 0 };
  for (const rule of INTENT_RULES) {
    let hits = 0;
    for (const pattern of rule.patterns) {
      if (pattern.test(trimmed)) hits += 1;
    }
    if (hits === 0) continue;
    const score = rule.weight + hits * 0.6;
    if (score > best.score) best = { intent: rule.intent, score };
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

  return { intent, confidence, language, tier, downgrades, skip: false };
}
