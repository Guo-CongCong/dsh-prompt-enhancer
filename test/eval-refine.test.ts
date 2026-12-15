import test from 'node:test';
import assert from 'node:assert/strict';
import { anchorCoverage, anchorSectionHints, countTodos, extractConstraintAnchors, extractMustKeep, judgeRefine, parseSpecOutline } from '../src/eval/refine.js';
import { measureSpecLength, trimSpecToCap } from '../src/core/rewrite.js';
import { schemaForScene } from '../src/core/spec-schema.js';

const BASELINE = [
  '交付形态：模板',
  '',
  '目标',
  '抓取竞品价格并保存为 CSV，供每周定价会使用，不采集个人数据。',
  '',
  '功能',
  '1. 输入竞品页面 URL，支持批量粘贴，单次不超过 50 条。',
  '2. 抓取商品名称、价格、抓取时间，价格保留两位小数。',
  '',
  '界面与体验',
  '命令行进度提示，失败条目单独列出并给出重试建议。',
  '',
  '数据与接口',
  '- 输出 CSV，字段固定为名称、价格、时间，UTF-8 编码。',
  '- 每天 09:00 抓取一次，失败重试 3 次，仍失败则记录原因。',
  '',
  '异常与边界',
  '- 页面结构变化时跳过该条并记录，不中断整批任务。',
  '- 网络超时 10 秒，超时按失败计数。',
  '',
  '交付',
  '一个可运行脚本、一份字段说明，以及一份运行日志样例。',
  '',
  '验收',
  '- 运行后生成 CSV，字段齐全且价格格式正确。',
  '- 连续 3 天定时运行无人工干预，失败条目有记录。',
].join('\n');

const SHORTENED = [
  '交付形态：模板',
  '',
  '目标',
  '抓取竞品价格并存为 CSV，供定价会使用。',
  '',
  '功能',
  '按 URL 批量抓取名称、价格与时间，单次不超过 50 条。',
  '',
  '界面与体验',
  '命令行进度提示，失败条目单独列出。',
  '',
  '数据与接口',
  'CSV 字段为名称、价格、时间；每天 09:00 抓取，失败重试 3 次。',
  '',
  '异常与边界',
  '页面结构变化时跳过并记录；网络超时 10 秒按失败计数。',
  '',
  '交付',
  '一个可运行脚本与字段说明。',
  '',
  '验收',
  '运行后生成字段齐全的 CSV，连续 3 天运行无需人工。',
].join('\n');

const ADDED = `${SHORTENED}\n\n必须包含\n每周五发版。`;

test('refine 判定按指令类型分开：精简看字数、增项看新条目，互不套用', () => {
  const shortened = judgeRefine({
    baselineText: BASELINE,
    resultText: SHORTENED,
    expectation: { kind: 'shorten', instruction: '更简洁，控制在 300 字内', capChars: 300, capTolerancePct: 0 },
  });
  assert.equal(shortened.pass, true, shortened.reasons.join('；'));
  assert.ok(shortened.charsDropPct >= 20, `字数只降 ${shortened.charsDropPct}%`);
  assert.equal(shortened.mustKeepHit, 1);
  assert.equal(shortened.missingSections.length, 0);

  // 同一份结果再套「增项」：新条目没出现必然失败，但不能因为字数没降就判失败。
  const addedMissing = judgeRefine({
    baselineText: BASELINE,
    resultText: SHORTENED,
    expectation: { kind: 'add', instruction: '加一条必须包含：每周五发版', addMustInclude: '每周五发版' },
  });
  assert.equal(addedMissing.pass, false);
  assert.match(addedMissing.reasons.join('；'), /新条目未出现/);
  assert.doesNotMatch(addedMissing.reasons.join('；'), /字数只降/);

  const added = judgeRefine({
    baselineText: BASELINE,
    resultText: ADDED,
    expectation: { kind: 'add', instruction: '加一条必须包含：每周五发版', addMustInclude: '每周五发版', allowGrowthPct: 10 },
  });
  assert.equal(added.addedPresent, 'literal');
  assert.equal(added.pass, true, added.reasons.join('；'));

  // 精简类不达标时要点名「补充要求没生效」，而不是笼统报错。
  const noChange = judgeRefine({
    baselineText: BASELINE,
    resultText: BASELINE,
    expectation: { kind: 'shorten', instruction: '更简洁，控制在 300 字内', minCharDropPct: 20, capChars: 300 },
  });
  assert.equal(noChange.pass, false);
  assert.equal(noChange.charsDropPct, 0);
  assert.match(noChange.reasons.join('；'), /补充要求没生效/);
});

test('mustKeep 从基线解析：小节标题 + 必须包含条目，删段只允许删指定小节', () => {
  const keep = extractMustKeep(BASELINE);
  assert.deepEqual(keep.titles, ['目标', '功能', '界面与体验', '数据与接口', '异常与边界', '交付', '验收']);
  // 「交付形态：模板」是字段行，不是小节；「1. 输入…」是列表项，不进标题。
  assert.ok(!keep.titles.includes('交付形态'));
  assert.deepEqual(keep.mustInclude, []);

  const withMust = extractMustKeep(`${BASELINE}\n\n必须包含\n- 首段给结论\n- 不写空话；不编造数据\n`);
  assert.deepEqual(
    withMust.mustInclude.map((item) => item.text),
    ['首段给结论', '不写空话；不编造数据'],
  );

  const dropped = BASELINE.split('\n')
    .join('\n')
    .replace('界面与体验\n命令行进度提示，失败条目单独列出并给出重试建议。\n\n', '');
  const dropOk = judgeRefine({
    baselineText: BASELINE,
    resultText: dropped,
    expectation: { kind: 'drop', instruction: '去掉界面部分', dropSections: ['界面与体验'] },
  });
  assert.equal(dropOk.droppedSectionsGone, true);
  assert.equal(dropOk.pass, true, dropOk.reasons.join('；'));
  assert.equal(dropOk.expectedSections.length, 6);

  const dropIgnored = judgeRefine({
    baselineText: BASELINE,
    resultText: BASELINE,
    expectation: { kind: 'drop', instruction: '去掉界面部分', dropSections: ['界面与体验'] },
  });
  assert.equal(dropIgnored.pass, false);
  assert.match(dropIgnored.reasons.join('；'), /应删除的小节仍在/);

  // 被 300 字上限压成「目标：一句话」的行内式，不能算丢小节（0.36 真机返回就是这个形态）
  const inline = [
    '交付形态：成品',
    '目标：抓取竞品价格',
    '功能：按 URL 抓取名称与价格',
    '界面与体验：命令行进度提示',
    '数据与接口：CSV 五列，UTF-8',
    '异常与边界：超时重试，失败记日志',
    '交付：脚本与字段说明',
    '验收：pytest 通过，CSV 行数一致',
  ].join('\n');
  const inlineVerdict = judgeRefine({
    baselineText: BASELINE,
    resultText: inline,
    expectation: { kind: 'shorten', instruction: '更简洁', minCharDropPct: 0 },
  });
  assert.equal(inlineVerdict.sectionsHit, 1, inlineVerdict.reasons.join('；'));
  assert.equal(inlineVerdict.missingSections.length, 0);
  assert.equal(inlineVerdict.pass, true, inlineVerdict.reasons.join('；'));

  assert.deepEqual(parseSpecOutline('## 目标\n这里写正文内容。\n\n**验收**\n- 一条\n').titles, ['目标', '验收']);
  assert.equal(countTodos('待确认\n1. 日期\n2. 竞品名单'), 2);
  assert.equal(countTodos('正文【待补充：日期】，另见【待补充：名单】。'), 2);
});

test('约束锚点：抽数字+单位并合并全角/「个字」写法', () => {
  const anchors = extractConstraintAnchors('单次 300 字，超时 2 秒，重试 3 次；另见３００ 个字。');
  assert.deepEqual(
    anchors.filter((item) => item.kind === 'number').map((item) => item.value),
    ['300字', '2秒', '3次'],
  );
});

test('约束锚点：抽英文标识符与引号短语，不把普通英文单词当锚点', () => {
  const anchors = extractConstraintAnchors(
    '输出 CSV 与 URL，测试用 pytest；字段名 product_name；“首段给结论”。普通英文 word 不算。',
  );
  const values = anchors.map((item) => item.value);
  for (const expected of ['CSV', 'URL', 'pytest', 'product_name', '首段给结论']) {
    assert.ok(values.includes(expected), `${expected} 未抽到：${values.join('、')}`);
  }
  assert.ok(!values.includes('word'), `普通单词误报：${values.join('、')}`);
});

test('约束锚点：覆盖率按逐字命中计算，miss 明细可读', () => {
  const coverage = anchorCoverage('必须保留 CSV；最多 300 字；重试 3 次。', '保留 CSV；300 字。');
  assert.equal(coverage.total, 3);
  assert.equal(coverage.hit, 2);
  assert.equal(coverage.coverage, 0.67);
  assert.deepEqual(coverage.missing, ['3次']);
});

test('约束锚点：删段类排除被删除小节里的锚点，避免自己扣自己覆盖率', () => {
  const baseline = '目标\nCSV\n\n界面与体验\n使用 UI 按钮\n\n验收\n3 次';
  const result = '目标\nCSV\n\n验收\n3 次';
  const all = anchorCoverage(baseline, result);
  assert.equal(all.total, 3);
  assert.equal(all.coverage, 0.67);
  assert.deepEqual(all.missing, ['UI']);
  const excluded = anchorCoverage(baseline, result, ['界面与体验']);
  assert.equal(excluded.total, 2);
  assert.equal(excluded.coverage, 1);
  assert.deepEqual(excluded.missing, []);
});

test('基线行内式兼容：schema 标题只认基线真实存在的节，不凭空造节', () => {
  const schema = schemaForScene('code', 'zh').sections;
  const inlineBaseline = [
    '交付形态：成品',
    '目标：抓取竞品价格',
    '功能：按 URL 批量抓取',
    '界面与体验：命令行进度',
    '数据与接口：CSV 五列，UTF-8',
    '异常与边界：超时重试 3 次',
    '交付：脚本与字段说明',
    '验收：pytest 通过',
  ].join('\n');
  const outline = parseSpecOutline(inlineBaseline, { fallbackTitles: schema });
  assert.equal(outline.titlesFrom, 'schema');
  assert.equal(outline.titles.length, 7);
  assert.ok(outline.titles.includes('界面与体验'));
  assert.ok(!outline.titles.includes('目标语言'), 'schema 里没出现过的节不能混进来');

  const partial = parseSpecOutline('目标：抓取\n功能：导出 CSV', { fallbackTitles: schema });
  assert.deepEqual(partial.titles, ['目标', '功能']);
  assert.equal(partial.titlesFrom, 'schema');
});

test('基线行内式兼容：judgeRefine 用 schema 回退后仍能判定行内结果', () => {
  const schema = schemaForScene('code', 'zh').sections;
  const inlineBaseline = [
    '目标：抓取竞品价格并输出 CSV',
    '功能：按 URL 批量抓取，失败重试 3 次',
    '界面与体验：命令行显示进度',
    '数据与接口：CSV 字段为名称、价格、时间',
    '异常与边界：超时重试，空结果写日志',
    '交付：脚本与字段说明',
    '验收：pytest 通过，CSV 行数一致',
  ].join('\n');
  const inlineResult = inlineBaseline.replace('目标：抓取竞品价格并输出 CSV', '目标：抓取竞品价格，输出 CSV');
  const verdict = judgeRefine({
    baselineText: inlineBaseline,
    resultText: inlineResult,
    expectation: { kind: 'shorten', instruction: '更简洁', minCharDropPct: 0 },
    fallbackTitles: schema,
  });
  assert.equal(verdict.expectedSections.length, 7);
  assert.equal(verdict.sectionsHit, 1);
  assert.equal(verdict.missingSections.length, 0);

  const heading = parseSpecOutline(BASELINE);
  assert.equal(heading.titlesFrom, 'parsed');
  assert.deepEqual(heading.titles, ['目标', '功能', '界面与体验', '数据与接口', '异常与边界', '交付', '验收']);
});

test('判分：addAliases 命中时报告 alias 原词且不判失败', () => {
  const result = ADDED.replace('每周五发版', '每周五发布');
  const verdict = judgeRefine({
    baselineText: BASELINE,
    resultText: result,
    expectation: {
      kind: 'add',
      instruction: '加一条必须包含：每周五发版',
      addMustInclude: '每周五发版',
      addAliases: ['每周五发布'],
      allowGrowthPct: 10,
    },
  });
  assert.equal(verdict.addedPresent, 'alias');
  assert.equal(verdict.addedMatchedAlias, '每周五发布');
  assert.equal(verdict.pass, true, verdict.reasons.join('；'));
});

test('判分：addAliases 不把无关近似写法当命中', () => {
  const verdict = judgeRefine({
    baselineText: BASELINE,
    resultText: SHORTENED,
    expectation: {
      kind: 'add',
      instruction: '加一条必须包含：每周五发版',
      addMustInclude: '每周五发版',
      addAliases: ['每周五发布'],
    },
  });
  assert.equal(verdict.addedPresent, false);
  assert.equal(verdict.addedMatchedAlias, null);
  assert.match(verdict.reasons.join('；'), /新条目未出现/);
});

test('判分：literal 命中优先于 alias，不被别名覆盖', () => {
  const verdict = judgeRefine({
    baselineText: BASELINE,
    resultText: ADDED,
    expectation: {
      kind: 'add',
      instruction: '加一条必须包含：每周五发版',
      addMustInclude: '每周五发版',
      addAliases: ['每周五发布'],
      allowGrowthPct: 10,
    },
  });
  assert.equal(verdict.addedPresent, 'literal');
  assert.equal(verdict.addedMatchedAlias, null);
});

test('锚点：纯行内式基线按标题行排除被删小节，不把后文整段吞掉', () => {
  const baseline = '目标：输出 CSV\n界面与体验：使用 UI 按钮 2 次\n验收：3 次';
  const result = '目标：输出 CSV\n验收：3 次';
  const coverage = anchorCoverage(baseline, result, ['界面与体验'], ['目标', '界面与体验', '验收']);
  assert.equal(coverage.total, 2);
  assert.equal(coverage.coverage, 1);
  assert.deepEqual(coverage.missing, []);
});

test('锚点：行内式 drop 小节里的数字不进入锚点池', () => {
  const baseline = '目标：输出 CSV\n界面与体验：使用 UI 按钮 2 次\n验收：3 次';
  const result = '目标：输出 CSV\n验收：3 次';
  const coverage = anchorCoverage(baseline, result, ['界面与体验'], ['目标', '界面与体验', '验收']);
  assert.equal(coverage.anchors.some((anchor) => anchor.value === '2次'), false);
  assert.equal(coverage.anchors.some((anchor) => anchor.value === '3次'), true);
});

test('锚点：块级标题仍按空行边界排除，行内识别不回归', () => {
  const baseline = '目标\nCSV\n\n界面与体验\n使用 UI 按钮\n\n验收\n3 次';
  const result = '目标\nCSV\n\n验收\n3 次';
  const coverage = anchorCoverage(baseline, result, ['界面与体验'], ['目标', '界面与体验', '验收']);
  assert.equal(coverage.total, 2);
  assert.equal(coverage.coverage, 1);
  assert.deepEqual(coverage.missing, []);
});

test('短规格判分：cap≤150 时上限与数字/标识符锚点都进 pass', () => {
  const baseline = '目标\n输出 CSV\n\n功能\n重试 3 次';
  const expectation = {
    kind: 'shorten' as const,
    instruction: '更简洁，控制在 40 字内',
    minCharDropPct: 0,
    capChars: 40,
    capTolerancePct: 0,
    lengthUnit: 'hanzi' as const,
    enforceCapRespected: true,
    minAnchorCoverage: 0.8,
    minCriticalAnchorCoverage: 0.8,
  };
  const good = judgeRefine({ baselineText: baseline, resultText: '目标\n输出 CSV\n\n功能\n重试 3 次', expectation });
  assert.equal(good.capRespected, true);
  assert.equal(good.pass, true, good.reasons.join('；'));

  const over = judgeRefine({
    baselineText: baseline,
    resultText: '目标\n输出 CSV\n\n功能\n重试 3 次\n\n界面与体验\n这一句只是为了把结果撑到超过四十个汉字的上限，验证门禁确实生效。',
    expectation,
  });
  assert.equal(over.capRespected, false);
  assert.equal(over.pass, false);
  assert.match(over.reasons.join('；'), /超出上限/);

  const lost = judgeRefine({ baselineText: baseline, resultText: '目标\n输出\n\n功能\n重试', expectation });
  assert.equal(lost.pass, false);
  assert.ok(lost.criticalAnchorCoverage < 0.8);
  assert.match(lost.reasons.join('；'), /数字\/标识符锚点/);
});

test('短规格判分：低上限下行内式「目标 正文」（无冒号）仍算小节保留', () => {
  const baseline = '目标：输出价格并保存到文件\n功能：失败后重试 3 次';
  const expectation = {
    kind: 'shorten' as const,
    instruction: '更简洁，控制在 40 字内',
    minCharDropPct: 0,
    capChars: 40,
    capTolerancePct: 0,
    lengthUnit: 'hanzi' as const,
    enforceCapRespected: true,
    minAnchorCoverage: 0.8,
    minCriticalAnchorCoverage: 0.8,
  };
  const inline = judgeRefine({
    baselineText: baseline,
    resultText: '目标 输出价格并保存到文件\n功能 失败后重试 3 次',
    expectation,
    fallbackTitles: ['目标', '功能'],
  });
  assert.equal(inline.pass, true, inline.reasons.join('；'));
});

test('确定性 trim：锚点已低于 80% 时仍能继续删句，不因旧门槛直接返回 null', () => {
  const spec = [
    '目标',
    '输出 CSV 文件，方便后续复核与比对',
    '',
    '功能',
    '抓取名称、价格、时间、链接，失败重试 3 次并写日志',
    '',
    '验收',
    '跑通示例页并核对字段',
  ].join('\n');
  const trimmed = trimSpecToCap(
    spec,
    30,
    'zh',
    ['CSV', '3次', 'URL', 'product_name', 'scraped_at', 'ISO', 'UTF-8', 'HTTP', 'robots', 'README'],
    ['目标', '功能', '验收'],
  );
  assert.ok(trimmed);
  assert.ok(measureSpecLength(trimmed.text, 'zh') <= 30);
  assert.ok(!/\n。/.test(trimmed.text), '不应留下只有句号的空行');
});

test('确定性 trim：删到只剩标点时不产出「。」空行', () => {
  const spec = ['目标', '这是解释说明。', '', '功能', '重试 3 次。'].join('\n');
  const trimmed = trimSpecToCap(spec, 10, 'zh', ['3次'], ['目标', '功能']);
  assert.ok(trimmed);
  assert.ok(measureSpecLength(trimmed.text, 'zh') <= 10);
  assert.ok(!/^\s*。\s*$/m.test(trimmed.text));
});

test('0.50 锚点映射：把锚点放回基线所属小节，找不到的锚点不硬塞', () => {
  const hints = anchorSectionHints(BASELINE, ['50 条', 'UTF-8', '3 次', '不存在的锚点']);
  const bySection = new Map(hints.map((hint) => [hint.section, hint.anchors]));
  assert.deepEqual(bySection.get('功能'), ['50 条']);
  assert.deepEqual(bySection.get('数据与接口'), ['UTF-8', '3 次']);
  assert.equal(hints.some((hint) => hint.anchors.includes('不存在的锚点')), false);
});

// 0.53.14：150 字任务的当前规格常是 5 节（不是 generic 7 节）。
// 压缩校验必须拿这 5 节当基线，否则「换成 7 节骨架」会被判成结构完整。
const SPEC5 = [
  '目标',
  '把周会要点整理成一页可转发的会议纪要，读的人不用听录音也知道结论。',
  '结构',
  '会议主题与时间、参会人、议题结论、待办事项四段；待办逐条写负责人与截止时间。',
  '风格',
  '书面语，短句，结论先行；每条不超过两行，不用口语词。',
  '边界',
  '只记录会上明确说过的内容，不补推测；有争议的点标注“待确认”，不写成决议。',
  '交付',
  'Markdown 文本，标题用二级标题，可直接粘进群里；文件名按日期加主题命名。',
].join('\n');

const GENERIC7 = [
  '目标',
  '周会要点整理成一页会议纪要，读者不看录音也知道结论。',
  '范围',
  '覆盖周会全部议题，不含会后补充内容。',
  '功能',
  '整理主题、参会人、结论与待办，待办带负责人和截止时间。',
  '界面与体验',
  'Markdown 二级标题，段落简短，可直接转发。',
  '数据与接口',
  '输出纯文本，不接外部系统。',
  '异常与边界',
  '有争议的内容标注待确认，不写成决议。',
  '交付',
  'Markdown 文本，文件名按日期加主题命名。',
].join('\n');

const SPEC5_TITLES = ['目标', '结构', '风格', '边界', '交付'];
const GENERIC7_TITLES = ['目标', '范围', '功能', '界面与体验', '数据与接口', '异常与边界', '交付'];

function shortVerdict(resultText: string) {
  return judgeRefine({
    baselineText: SPEC5,
    resultText,
    expectation: {
      kind: 'shorten',
      instruction: '更简洁，控制在 150 字内',
      minCharDropPct: 20,
      capChars: 150,
      capTolerancePct: 0,
      lengthUnit: 'hanzi',
      enforceCapRespected: true,
    },
    // 故意传入 generic 7 节：基线有标题时 fallback 不应覆盖当前规格
    fallbackTitles: GENERIC7_TITLES,
  });
}

test('refine 压缩基线：当前规格 5 节被换成 generic 7 节时必须失败', () => {
  assert.deepEqual(SPEC5_TITLES, ['目标', '结构', '风格', '边界', '交付']);
  assert.ok(measureSpecLength(SPEC5, 'zh') > measureSpecLength(GENERIC7, 'zh'));
  const verdict = shortVerdict(GENERIC7);
  assert.equal(verdict.sectionsHit, 0.4);
  assert.deepEqual(verdict.missingSections, ['结构', '风格', '边界']);
  assert.equal(verdict.pass, false, verdict.reasons.join('；'));
});

test('refine 压缩基线：保留当前规格 5 节时校验通过', () => {
  const kept = [
    '目标',
    '周会要点整理成一页会议纪要，读者不看录音也知道结论。',
    '结构',
    '主题时间、参会人、议题结论、待办四段；待办带负责人和截止时间。',
    '风格',
    '书面语，短句，结论先行，每条不超过两行。',
    '边界',
    '只记明确说过的内容，有争议标“待确认”，不写成决议。',
    '交付',
    'Markdown 文本，二级标题，可直接粘进群里。',
  ].join('\n');
  const verdict = shortVerdict(kept);
  assert.equal(verdict.sectionsHit, 1);
  assert.equal(verdict.pass, true, verdict.reasons.join('；'));
});

test('refine 压缩基线：4/5 时 sectionsHit 达 0.8，但硬性缺节仍判失败', () => {
  // 文档 3.5 期望 4/5「通过」；当前 judgeRefine 还有一条硬门槛
  // `missingSections.length > 0` 即失败，0.8 因此不是最终放行条件。
  // 本轮按 §3.4/§8 不放宽 judge，先把差异固化在测试里。
  const missingDelivery = SPEC5.replace(/\n交付\n[^\n]+$/, '');
  const verdict = shortVerdict(missingDelivery);
  assert.equal(verdict.sectionsHit, 0.8);
  assert.deepEqual(verdict.missingSections, ['交付']);
  assert.equal(verdict.pass, false, verdict.reasons.join('；'));
});

test('refine 压缩基线：3/5 时 sectionsHit 0.6 必然失败', () => {
  const missingTwo = SPEC5.replace(/\n边界\n[^\n]+/, '').replace(/\n交付\n[^\n]+$/, '');
  const verdict = shortVerdict(missingTwo);
  assert.equal(verdict.sectionsHit, 0.6);
  assert.equal(verdict.pass, false, verdict.reasons.join('；'));
});

/**
 * 0.53.17：降幅必须与 cap 同单位。
 * 这里用两节 + 等量标点把汉字数与原始字符数固定住，避免依赖真实样本。
 */
function fixedSpec(bodyHanzi: number, pad: number, bodyHanzi2: number, pad2: number): string {
  return ['目标', `${'甲'.repeat(bodyHanzi)}${'，'.repeat(pad)}`, '', '约束', `${'乙'.repeat(bodyHanzi2)}${'，'.repeat(pad2)}`].join('\n');
}

test('0.53.17 降幅单位：原始字符 <20% 但汉字 ≥20% 必须通过', () => {
  const baseline = fixedSpec(87, 84, 87, 84); // 178 汉字 / 350 字符
  const result = fixedSpec(63, 79, 63, 80); // 130 汉字 / 293 字符
  assert.equal(baseline.length, 350);
  assert.equal(result.length, 293);

  const verdict = judgeRefine({
    baselineText: baseline,
    resultText: result,
    expectation: {
      kind: 'shorten',
      instruction: '更简洁，控制在 150 字内',
      minCharDropPct: 20,
      capChars: 150,
      capTolerancePct: 0,
      lengthUnit: 'hanzi',
      enforceCapRespected: true,
      minAnchorCoverage: 0.8,
      minCriticalAnchorCoverage: 0.8,
    },
  });

  assert.equal(verdict.charsDropPct, 27, verdict.reasons.join('；'));
  assert.equal(verdict.rawCharsDropPct, 16.3);
  assert.equal(verdict.capRespected, true);
  assert.equal(verdict.pass, true, verdict.reasons.join('；'));
});

test('0.53.17 降幅单位：汉字 <20% 但原始字符 ≥20% 必须失败', () => {
  const baseline = fixedSpec(48, 48, 48, 48); // 100 汉字 / 200 字符
  const result = fixedSpec(43, 28, 43, 28); // 90 汉字 / 150 字符
  assert.equal(baseline.length, 200);
  assert.equal(result.length, 150);

  const verdict = judgeRefine({
    baselineText: baseline,
    resultText: result,
    expectation: {
      kind: 'shorten',
      instruction: '更简洁，控制在 150 字内',
      minCharDropPct: 20,
      capChars: 150,
      capTolerancePct: 0,
      lengthUnit: 'hanzi',
      enforceCapRespected: true,
    },
  });

  assert.equal(verdict.charsDropPct, 10);
  assert.equal(verdict.rawCharsDropPct, 25);
  assert.equal(verdict.pass, false);
  const reasons = verdict.reasons.join('；');
  assert.match(reasons, /字数只降 10%/);
  assert.match(reasons, /汉字口径/);
  assert.match(reasons, /原始字符 25%/);
});

test('0.53.17 降幅单位：lengthUnit=chars 时两个降幅一致，仍按原门槛判失败', () => {
  const baseline = fixedSpec(87, 84, 87, 84);
  const result = fixedSpec(63, 79, 63, 80);

  const verdict = judgeRefine({
    baselineText: baseline,
    resultText: result,
    expectation: { kind: 'shorten', instruction: '更简洁', minCharDropPct: 20 },
  });

  assert.equal(verdict.charsDropPct, verdict.rawCharsDropPct);
  assert.equal(verdict.charsDropPct, 16.3);
  assert.equal(verdict.pass, false, verdict.reasons.join('；'));
});
