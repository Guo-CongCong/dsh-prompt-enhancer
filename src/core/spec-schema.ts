/**
 * 场景化规格骨架。
 *
 * 这里只描述「该场景最终要交给用户什么」与「正文该按哪些小节组织」，
 * 不参与场景识别，也不生成正文。提示词与前端标题集合都从这里对齐，
 * 避免两套词表各自漂移。
 */
import type { Language } from '../types.js';

export interface SpecSchema {
  deliverable: string;
  sections: string[];
}

/** 交付形态由输入是否含素材决定，不让模型自由选择。 */
export type SpecForm = 'finished' | 'template' | 'needs-source';

const FORM_LABELS: Record<SpecForm, Record<'zh' | 'en', string>> = {
  finished: { zh: '成品', en: 'Finished' },
  template: { zh: '模板', en: 'Template' },
  'needs-source': { zh: '待素材', en: 'Needs source' },
};

const FORM_RULES: Record<SpecForm, Record<'zh' | 'en', string>> = {
  finished: {
    zh: '素材齐全：直接产出可发送 / 可执行的成品，正文不出现【待补充】占位。',
    en: 'Materials are sufficient: produce the finished, ready-to-send or ready-to-run deliverable; no [TODO] placeholders in the body.',
  },
  template: {
    zh: '素材不全：产出可填模板，填完即成品；执行产出限定为 3–6 个固定段落（周报 5 段、邮件正文、生活话术），每段写 1–2 句可沿用的固定表述并至多一个占位，正文【待补充】总数≤6，未知字段集中到「需要你提供」，不要按每条进展 / 每个风险逐条留空。缺项只能写【待补充：缺什么】，不得写成 {字段名}、[字段名]、【订单号】这类占位；不得编造订单号、金额、日期或人名。',
    en: 'Materials are incomplete: produce a fillable template that becomes final once filled; limit the executed output to 3-6 fixed sections (five for a weekly report, one email body, one life-message script), each with 1-2 reusable sentences and at most one placeholder, at most 6 [TODO] placeholders in the body, and keep unknowns in "What you need to provide" instead of a placeholder per item. Missing facts may only use [TODO: what is missing], never {field}, [field] or [order number]; never invent order numbers, amounts, dates or names.',
  },
  'needs-source': {
    zh: '缺原始文本：执行产出只给≤150字待素材说明，写清需要什么、收到后怎么做；不得产出第二份规格，不得编造译文，不得写「无法生成」。注意这条约束执行产出，不是规格长度：规格本身仍要保留目标语言 / 术语 / 风格 / 格式 / 验收五段，正文不少于 200 字；「交付」段第一句必须写当前缺原文时只列原文 / 用途 / 术语三项、≤150字，第二句才写收到后怎么做。',
    en: 'Source text is missing: the executed output is only a ≤150-word needs-source note stating what is needed and what happens next; never produce a second brief, never invent a translation, and never say "cannot generate". This constrains the executed output, not the spec length: the spec itself still keeps the five sections and at least 200 characters; the Delivery section must first state the current ≤150-word three-item note and only then describe what happens after the source arrives.',
  },
};

export function specFormLabel(form: SpecForm, language: Language = 'zh'): string {
  return FORM_LABELS[form][language === 'en' ? 'en' : 'zh'];
}

export function specFormRule(form: SpecForm, language: Language = 'zh'): string {
  return FORM_RULES[form][language === 'en' ? 'en' : 'zh'];
}

/** 输入是否已经带着可执行的素材（不是只有一句需求）。 */
function hasSubstantialMaterial(rawText: string): boolean {
  const cleaned = String(rawText || '')
    .replace(/^(帮我|请|麻烦|帮忙|给我|写个|写一份|写一封|生成|做一份)\s*/u, '')
    .replace(/[。！!？?]+$/u, '')
    .trim();
  if (cleaned.length >= 80) return true;
  // 有具体数字 / 日期 / 金额 / 订单号时，短句也可能已经带素材。
  return cleaned.length >= 24 && /(\d|今天|昨天|本周|上周|本月|上月|订单号|金额|项目名|客户名)/u.test(rawText);
}

/** 翻译请求里是否真的附了原文（而不是只说「把这段翻译成…」）。 */
function hasTranslationSource(rawText: string): boolean {
  const raw = String(rawText || '').trim();
  if (raw.length >= 80) return true;
  return /[：:]\s*[^\n]{40,}/u.test(raw);
}

/**
 * 规格形态判定。写作 / 生活类缺具体事项→模板；翻译缺原文→待素材；
 * 其余场景（code / analysis / research）默认成品。scene 缺省时保持成品，
 * 兼容 0.27 的旧调用。
 */
export function detectSpecForm(rawText: string, scene?: SpecSceneInput): SpecForm {
  if (scene === 'translation') return hasTranslationSource(rawText) ? 'finished' : 'needs-source';
  if (scene === 'writing' || scene === 'life') return hasSubstantialMaterial(rawText) ? 'finished' : 'template';
  return 'finished';
}

export const SPEC_SCENES = ['code', 'writing', 'analysis', 'life', 'translation', 'research', 'spreadsheet'] as const;
export type SpecScene = (typeof SPEC_SCENES)[number];
/** 接受 TaskScene 与未知字符串；未知值统一回退 code */
export type SpecSceneInput = string;

const SCHEMAS: Record<SpecScene, Record<'zh' | 'en', SpecSchema>> = {
  code: {
    zh: {
      deliverable: '一个可运行、可验收的软件或自动化交付物（如爬虫程序或小游戏），而不是功能概念说明',
      sections: ['目标', '功能', '界面与体验', '数据与接口', '异常与边界', '交付', '验收'],
    },
    en: {
      deliverable: 'a runnable, verifiable software or automation deliverable (such as a crawler or a small game), not a concept note',
      sections: ['Goal', 'Features', 'UI & UX', 'Data & Interfaces', 'Edge Cases', 'Delivery', 'Acceptance'],
    },
  },
  writing: {
    zh: {
      deliverable: '一篇可直接发出的文本（例如周报正文、汇报稿或文案）；素材不全时降级为可填模板，而不是占位稿或制作工具',
      sections: ['目标', '读者与用途', '结构大纲', '篇幅与语气', '必须包含', '需要你提供', '交付', '验收'],
    },
    en: {
      deliverable: 'a ready-to-send text (for example a weekly report, memo, or copy); when materials are incomplete, degrade to a fillable template, not a placeholder draft or a tool for producing it',
      sections: ['Goal', 'Reader & Purpose', 'Structure Outline', 'Length & Tone', 'Must include', 'What you need to provide', 'Delivery', 'Acceptance'],
    },
  },
  analysis: {
    zh: {
      deliverable: '一份结论明确、口径可核验的分析结果，而不是分析工具或指标清单',
      sections: ['目标', '数据范围', '口径', '分析维度', '输出形式', '验收'],
    },
    en: {
      deliverable: 'an analysis result with a clear conclusion and verifiable definitions, not an analysis tool or a list of metrics',
      sections: ['Goal', 'Data Scope', 'Definitions', 'Dimensions', 'Output Format', 'Acceptance'],
    },
  },
  life: {
    zh: {
      deliverable: '一段可直接发送的沟通内容，或一份可执行的办事步骤；素材不全时降级为可填话术模板，而不是客服系统方案',
      sections: ['目标', '对象与事实', '诉求', '沟通渠道', '时限', '需要你提供', '交付', '验收'],
    },
    en: {
      deliverable: 'a ready-to-send message, or an executable set of steps; when materials are incomplete, degrade to a fillable message template, not a customer-service system plan',
      sections: ['Goal', 'Subject & Facts', 'Request', 'Channel', 'Deadline', 'What you need to provide', 'Delivery', 'Acceptance'],
    },
  },
  translation: {
    zh: {
      deliverable: '一份可直接使用的译文；缺原文时降级为≤150字的待素材说明，而不是第二份翻译要求',
      sections: ['目标语言', '术语表', '风格', '格式', '需要你提供', '交付', '验收'],
    },
    en: {
      deliverable:
        'a ready-to-use translation; when the source text is missing, degrade to a ≤150-word needs-source note instead of a second translation brief',
      sections: ['Target language', 'Glossary', 'Style', 'Format', 'What you need to provide', 'Delivery', 'Acceptance'],
    },
  },
  research: {
    zh: {
      deliverable: '一份有来源、可核验的研究结论，而不是研究平台或调研工具方案',
      sections: ['问题', '范围', '候选覆盖', '判断标准', '输出', '验收'],
    },
    en: {
      deliverable: 'a sourced, verifiable research conclusion, not a research platform or survey-tool plan',
      sections: ['Question', 'Scope', 'Candidate coverage', 'Judgment criteria', 'Output', 'Acceptance'],
    },
  },
  spreadsheet: {
    zh: {
      deliverable: '一份按给定列名、列顺序与派生口径整理好的表格或 CSV，而不是分析报告或软件工程方案',
      sections: ['表格结构', '列定义', '列顺序', '派生与待定', '交付与校验'],
    },
    en: {
      deliverable: 'a table or CSV organized with the given columns, column order and derived definitions, not an analysis report or software plan',
      sections: ['Table structure', 'Columns', 'Column order', 'Derived & pending', 'Delivery & checks'],
    },
  },
};

/**
 * 场景到骨架的映射。game / crud / crawler / generic 都属于「软件或自动化」
 * 大类；未知值按 code 处理，保证调用方永远拿到可用骨架。
 */
export function schemaForScene(scene: SpecSceneInput | undefined, language: Language = 'zh'): SpecSchema {
  let key: SpecScene = 'code';
  if (
    scene === 'writing' ||
    scene === 'analysis' ||
    scene === 'life' ||
    scene === 'translation' ||
    scene === 'research' ||
    scene === 'spreadsheet'
  ) {
    key = scene;
  }
  return SCHEMAS[key][language === 'en' ? 'en' : 'zh'];
}

/** 质量评测与标题门禁共用：拿到全部场景全部语言的标题 */
export function allSectionTitles(): string[] {
  const titles = new Set<string>();
  for (const scene of SPEC_SCENES) {
    for (const language of ['zh', 'en'] as const) {
      for (const section of SCHEMAS[scene][language].sections) titles.add(section);
    }
  }
  return [...titles];
}

export { SCHEMAS as SPEC_SCHEMAS };
