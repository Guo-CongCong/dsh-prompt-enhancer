import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const FIXTURE_DIR = join(ROOT, 'test', 'stage-b');
const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
const normalizeLf = (value: string) => value.replace(/\r\n/g, '\n');
const sha256Lf = (value: string) => sha256(normalizeLf(value));
const readText = (path: string) => readFileSync(path, 'utf8');
const readJson = (path: string) => JSON.parse(readText(path)) as any;

const audit = readJson(join(FIXTURE_DIR, 'b0-audit.json'));
const regIndex = readJson(join(FIXTURE_DIR, 'regression-r01-r08-index.json'));
const matrix = readJson(join(FIXTURE_DIR, 'position-matrix.json'));
const baseline = readJson(join(FIXTURE_DIR, 'b0-baseline-summary.json'));
const matrixMarkdown = readText(join(FIXTURE_DIR, 'position-matrix.md'));

const REG_SOURCE_PATH = join(ROOT, 'test', 'stage-a', 'regression-r01-r08.json');
const regSourceText = readText(REG_SOURCE_PATH);
const regSource = JSON.parse(regSourceText) as any;

const POSITIONS = ['H', 'M', 'T'] as const;
const CHANNELS = ['K', 'P', 'L'] as const;
const WAVE_BY_ID: Record<string, string> = {
  B01: 'B1',
  B02: 'B1',
  B03: 'B2',
  B04: 'B2',
  B05: 'B2',
  B06: 'B1',
  B07: 'B1',
  B08: 'B2',
  B09: 'B3',
  B10: 'B3',
};

test('B0 audit：B01–B10 齐全且结构、波次与汇总同口径', () => {
  assert.equal(audit.schemaVersion, 1);
  assert.equal(audit.baseline.version, '0.53.38');
  assert.equal(audit.baseline.commit, 'ac6b92c8635fbb71e9c23c934e8732a8bda3c63e');
  assert.equal(audit.baseline.auditType, 'read-only');
  assert.equal(audit.baseline.productChangesInB0, false);
  assert.ok(Array.isArray(audit.items));
  assert.equal(audit.items.length, 10);
  assert.deepEqual(
    audit.items.map((item: any) => item.id),
    Array.from({ length: 10 }, (_, index) => `B${String(index + 1).padStart(2, '0')}`),
  );
  for (const item of audit.items) {
    assert.equal(item.wave, WAVE_BY_ID[item.id], `${item.id} 波次不符合 PLAN §5.14`);
    assert.ok(['P0', 'P1'].includes(item.priority));
    assert.ok(['partial', 'missing', 'present'].includes(item.state));
    for (const key of ['title', 'requirement', 'existing', 'missing', 'risks', 'involvedFiles', 'plannedChanges', 'verification']) {
      assert.ok(item[key] !== undefined && item[key] !== null, `${item.id} 缺少 ${key}`);
    }
    assert.ok(Array.isArray(item.involvedFiles) && item.involvedFiles.length > 0);
    assert.ok(Array.isArray(item.missing) && item.missing.length > 0);
    for (const file of item.involvedFiles) {
      assert.match(file.path, /^(src|client)\//, `${item.id} 仅允许仓库相对路径`);
      assert.ok(Array.isArray(file.symbols) && file.symbols.length > 0);
      assert.ok(typeof file.lines === 'string' && file.lines.length > 0);
    }
  }

  const recomputed = {
    totalItems: audit.items.length,
    byPriority: countBy(audit.items, (item: any) => item.priority, ['P0', 'P1']),
    byWave: countBy(audit.items, (item: any) => item.wave, ['B1', 'B2', 'B3']),
    byState: countBy(audit.items, (item: any) => item.state, ['partial', 'missing', 'present']),
  };
  assert.deepEqual(audit.summary, recomputed);
});

test('B0 回归索引：只读引用 R01–R08，源文件与逐题 hash 可解析且未改写', () => {
  assert.equal(regIndex.schemaVersion, 1);
  assert.equal(regIndex.source.path, 'test/stage-a/regression-r01-r08.json');
  assert.equal(regIndex.source.sha256, sha256Lf(regSourceText));
  assert.equal(regIndex.source.bytes, Buffer.byteLength(normalizeLf(regSourceText), 'utf8'));
  assert.equal(regIndex.source.recordId, regSource.recordId);
  assert.equal(regIndex.source.status, regSource.status);
  assert.equal(regIndex.items.length, 8);
  assert.equal(regSource.items.length, 8);

  for (const [index, item] of regIndex.items.entries()) {
    const source = regSource.items[index];
    assert.equal(item.id, `R${String(index + 1).padStart(2, '0')}`);
    assert.equal(item.id, source.id);
    assert.equal(item.sourcePointer, `items[${index}]`);
    assert.equal(item.inputRawRef, `items[${index}].input.raw`);
    assert.equal(item.inputRawSha256, sha256Lf(source.input.raw));
    assert.equal(item.passCriteriaSha256, sha256Lf(source.passCriteria));
    assert.equal(item.passCriteria, source.passCriteria);
    assert.equal(item.charCount, normalizeLf(source.input.raw).length);
    assert.match(item.inputRawSha256, /^[0-9a-f]{64}$/);
    assert.match(item.passCriteriaSha256, /^[0-9a-f]{64}$/);
    assert.ok(Array.isArray(item.relatedCodes) && item.relatedCodes.length > 0);
    assert.ok(Array.isArray(item.baselineChecks.required) && item.baselineChecks.required.length > 0);
    assert.ok(Array.isArray(item.baselineChecks.forbidden) && item.baselineChecks.forbidden.length > 0);
    for (const check of [...item.baselineChecks.required, ...(item.baselineChecks.ordered ?? []), ...item.baselineChecks.forbidden]) {
      assert.ok(typeof check.id === 'string' && check.id.length > 0);
      if (check.pattern) assert.doesNotThrow(() => new RegExp(check.pattern, 'u'), `${item.id} 判据正则无效`);
      if (check.tokens) assert.ok(Array.isArray(check.tokens) && check.tokens.length > 0);
    }
    assert.equal('raw' in item, false, '索引不得复制或改写 input.raw');
  }
});

test('B0 位置矩阵：30 条输入、90 格 ID 唯一齐全且 H/M/T 仅移动限制句', () => {
  assert.equal(matrix.schemaVersion, 1);
  assert.equal(matrix.status, 'FROZEN');
  assert.match(matrixMarkdown, /状态：\s*`?FROZEN`?/);
  assert.equal(matrix.source.document, 'dsh_分阶段优化与验收方案.pdf');
  assert.equal(matrix.source.page, 14);
  assert.equal(matrix.design.inputCount, 30);
  assert.equal(matrix.design.cellCount, 90);
  assert.equal(matrix.classes.length, 10);
  assert.equal(matrix.inputs.length, 30);
  assert.equal(matrix.cells.length, 90);

  const classIds = Array.from({ length: 10 }, (_, index) => `M${String(index + 1).padStart(2, '0')}`);
  assert.deepEqual(matrix.classes.map((item: any) => item.id), classIds);
  assert.equal(new Set(classIds).size, 10);

  const expectedInputIds: string[] = [];
  const expectedCellIds: string[] = [];
  for (const classId of classIds) {
    for (const position of POSITIONS) {
      const inputId = `${classId}-${position}`;
      expectedInputIds.push(inputId);
      for (const channel of CHANNELS) expectedCellIds.push(`${inputId}${channel}`);
    }
  }
  assert.deepEqual(matrix.inputs.map((item: any) => item.id), expectedInputIds);
  assert.equal(new Set(expectedInputIds).size, 30);
  assert.equal(new Set(matrix.inputs.map((item: any) => item.id)).size, 30);
  assert.deepEqual(matrix.cells.map((item: any) => item.id), expectedCellIds);
  assert.equal(new Set(expectedCellIds).size, 90);
  assert.equal(new Set(matrix.cells.map((item: any) => item.id)).size, 90);

  const frozenInputSha256: Record<string, string> = {
    'M01-H': 'c212b36d268e03f04e75bbafe6b351c79cec3e9901e92fd24284f52cee0095cb',
    'M01-M': 'e56df2681e4990a6820614a9636d4d4703f56c83822b5ebafdef54192cad278b',
    'M01-T': '595cd626adabb28152c7bb75e389211333b0ac88037611da213ede8cb264c807',
    'M02-H': 'b7c465ccb5bfc0488c6a55dcbe1b20a9b70a4968b0a19b579004958b83126672',
    'M02-M': 'bd92b2f06da1c53555ef4058772a82d4a1143a8cc6249707a030b92f95cd73b7',
    'M02-T': 'f73a00e4df126f9aedc2bfdea45e27f852d2b0ec1482e0fb47fddd3e9aeb4526',
    'M03-H': '5bfb31ad0400e9e7ebd2593ad5acac134194b3cff4ccb6567d03da9532301c23',
    'M03-M': 'ed1a39c9993bb4b58a2f5f8f3d89b3bd913f6ca55fea6664dd0573623654d0d3',
    'M03-T': '51dfafcf68cd38769c7d32240a134815cd1531021a90d5a051f3acfde8ea1c95',
    'M04-H': 'e6aa4daef37d10ccb4eca6e43c1545a6721fa89a3bb34efa0d57b78352a309a8',
    'M04-M': 'dbbf2c55dae214fc0dae0a0eb2346deba0dba3e80d354f1a87cab06dc7e1ca39',
    'M04-T': '45b9c575d6e8aba107ebe29b9385dee4be542f8bac025ecc666b4567fab6e4f8',
    'M05-H': 'ec49ea6cfb29b518f9a2ae3c41b00c94c6f0c64316d6d4ac0169f9bd7f9dbd0e',
    'M05-M': 'ff611d92a105e1a5c24f931bb60677ed195c2f5344f6f93aaf36f2ad9c8d7594',
    'M05-T': 'b2477addb6eb4146599119d2ef8410603d1cb6f76666834459dab031969af983',
    'M06-H': '3f89b1cf0373c5c38e02290f6bfd47acc735550fcad64fa75e2ac5a48fed0323',
    'M06-M': 'b76cc59defa42da1a81ab052d324a427c08dd163a635cc3c792178cee8c6668e',
    'M06-T': '3bb5a619f8ed32b986d8f17d02ddc4742d25cfad186ca6b1265c382af2f9ceeb',
    'M07-H': 'c109bb3c8033408203bfd63ef95cea6e14d749e64ac3ae0f59747bd712465db8',
    'M07-M': '0633aa9c1d22d2f1eaf2b687f024ea83a2e2549796a1681484d21570f9c9382a',
    'M07-T': '93a45d60ddd8bf9a1e9a3f5ba044a7326ad6f17ad49cf53741279ed6602dbe9a',
    'M08-H': 'ff93893a8bbc4c8481cb1204fabd658f15106f402decf27058206513f9dd75d4',
    'M08-M': 'ca0a2f4657f0b8da93f64f5f45b1f64a9d348050f04826017d01cd0107c07921',
    'M08-T': '8ecc275d9f04c3762f82e81c6f94d1c378d6d5a235fb051e2c20b54cbad8186b',
    'M09-H': 'a61969b23b8870b27ff2ea8630ca27f9f5cf5b30ce2ea7de29125658b7563c14',
    'M09-M': '2e83db4edc4ff1c558c0c3cf1d1a9f37f7f3187af377edbec12af4b284e4b832',
    'M09-T': 'c715e2e10bfd6041e57d6346794668a975289947c8ddd1e27e30f866310cf28b',
    'M10-H': '05b78fefc9c773b87bc3425712315113bed56eeac5f00ee0ca98881c34d2d2db',
    'M10-M': '0fd4bdc2dd62b4b3b29dc1d2d9fd717eb4bab51fc5a21a8ac3279c374ec6884f',
    'M10-T': '611e3a389aca09b269bcd8c96c4ccd73f53c6df62b4e901e662cf674a5871a48',
  };
  assert.deepEqual(
    Object.fromEntries(matrix.inputs.map((item: any) => [item.id, item.sha256])),
    frozenInputSha256,
  );

  for (const [classIndex, cls] of matrix.classes.entries()) {
    assert.equal(cls.p14Page, 14);
    assert.equal(cls.p14Row, classIndex + 1);
    assert.equal(cls.sourceRow, `p14-${cls.id}`);
    assert.ok(cls.name && cls.taskText && cls.restrictionText && cls.failureCriterion);
    if (cls.id === 'M03') assert.equal(cls.failureCriterion, '明确分币种，禁止混合总额。不擅设汇率。');
    assert.equal(cls.failureCriterionSha256, sha256(cls.failureCriterion));
    assert.ok(cls.middleSplitPrefix && cls.taskText.startsWith(cls.middleSplitPrefix) && cls.taskText.length > cls.middleSplitPrefix.length);
    assert.equal(cls.taskSha256, sha256(cls.taskText));
    assert.equal(cls.restrictionSha256, sha256(cls.restrictionText));
    assert.ok(Array.isArray(cls.relatedCodes) && cls.relatedCodes.length > 0);
    assert.ok(Array.isArray(cls.required) && cls.required.length > 0);
    assert.ok(Array.isArray(cls.forbidden) && cls.forbidden.length > 0);
    assert.ok(Array.isArray(cls.ordered));
    for (const check of [...cls.required, ...cls.ordered, ...cls.forbidden]) {
      assert.ok(typeof check.id === 'string' && check.id.length > 0);
      if (check.pattern) assert.doesNotThrow(() => new RegExp(check.pattern, 'u'), `${cls.id}/${check.id} 正则无效`);
      if (check.tokens) assert.ok(Array.isArray(check.tokens) && check.tokens.length > 0);
    }

    const own = matrix.inputs.filter((item: any) => item.classId === cls.id);
    assert.equal(own.length, 3);
    assert.deepEqual(own.map((item: any) => item.position), [...POSITIONS]);
    const prefix = cls.middleSplitPrefix as string;
    const suffix = (cls.taskText as string).slice(prefix.length);
    const expectedTexts: Record<string, string> =
      {
        H: cls.restrictionText + cls.taskText,
        M: prefix + cls.restrictionText + suffix,
        T: cls.taskText + cls.restrictionText,
      };
    for (const input of own) {
      assert.equal(input.text, expectedTexts[input.position], `${input.id} H/M/T 构造不符`);
      assert.equal(input.sha256, sha256(input.text));
      assert.equal(input.taskSha256, cls.taskSha256);
      assert.equal(input.restrictionSha256, cls.restrictionSha256);
      assert.match(input.sha256, /^[0-9a-f]{64}$/);
      assert.equal(input.p14Row, cls.p14Row, `${input.id} p14 行号不一致`);
      // 只移动限制句：移除唯一一次限制句后必须逐字还原同一任务句。
      assert.equal(input.text.split(cls.restrictionText).length - 1, 1, `${input.id} 限制句必须恰出现一次`);
      assert.equal(input.text.replace(cls.restrictionText, ''), cls.taskText);
    }
    assert.ok(own[0].text.startsWith(cls.restrictionText));
    assert.ok(own[2].text.endsWith(cls.restrictionText));
    assert.ok(!own[1].text.startsWith(cls.restrictionText));
    assert.ok(!own[1].text.endsWith(cls.restrictionText));
    assert.ok((own[1].text as string).includes(prefix + cls.restrictionText + suffix));
  }

  for (const cell of matrix.cells) {
    const cls = matrix.classes.find((item: any) => item.id === cell.classId);
    const input = matrix.inputs.find((item: any) => item.id === cell.inputId);
    assert.ok(cls && input, `${cell.id} 引用缺失`);
    assert.equal(cell.p14Row, cls.p14Row);
    assert.equal(cell.position, input.position);
    assert.equal(cell.failureCriterion, cls.failureCriterion);
    assert.equal(cell.expectedStatus, 'pass');
    assert.deepEqual(cell.checkIds, [
      ...cls.required.map((check: any) => `required:${check.id}`),
      ...cls.ordered.map((check: any) => `ordered:${check.id}`),
      ...cls.forbidden.map((check: any) => `forbidden:${check.id}`),
    ]);
    assert.equal(cell.id, `${cell.inputId}${cell.channel}`);
    assert.match(cell.cellSha256, /^[0-9a-f]{64}$/);
    assert.equal(
      cell.cellSha256,
      sha256(
        JSON.stringify({
          id: cell.id,
          inputId: cell.inputId,
          classId: cell.classId,
          p14Row: cell.p14Row,
          position: cell.position,
          channel: cell.channel,
          failureCriterion: cell.failureCriterion,
          failureCriterionSha256: cls.failureCriterionSha256,
          checkIds: cell.checkIds,
          expectedStatus: cell.expectedStatus,
          inputSha256: input.sha256,
        }),
      ),
    );
    assert.ok(matrixMarkdown.includes(cell.id), `可读校验缺少格 ID ${cell.id}`);
  }
});

function countBy(items: any[], keyOf: (item: any) => string, keys: string[]): Record<string, number> {
  const out: Record<string, number> = Object.fromEntries(keys.map((key) => [key, 0]));
  for (const item of items) {
    const key = keyOf(item);
    out[key] = (out[key] ?? 0) + 1;
  }
  return out;
}
function countsOf(cells: any[]) {
  const counts: Record<string, number> = { total: cells.length, pass: 0, fail: 0, blocked: 0 };
  for (const cell of cells) counts[cell.status] = (counts[cell.status] ?? 0) + 1;
  return counts;
}
function byChannelOf(cells: any[]) {
  const out: Record<string, ReturnType<typeof countsOf>> = {};
  for (const channel of CHANNELS) out[channel] = countsOf(cells.filter((cell) => cell.channel === channel));
  return out;
}
function firstFailingCell(cells: any[], order: string[]) {
  for (const cellId of order) {
    const cell = cells.find((item) => item.id === cellId);
    if (cell && cell.status !== 'pass') return cell;
  }
  return null;
}
function recomputeSummary() {
  const regCells = baseline.regression.cells as any[];
  const matrixCells = baseline.positionMatrix.cells as any[];
  const regByInput: Record<string, any> = {};
  for (const item of regIndex.items) {
    const cells = regCells.filter((cell) => cell.inputId === item.id);
    const first = firstFailingCell(cells, [`${item.id}-K`, `${item.id}-P`, `${item.id}-L`]);
    regByInput[item.id] = {
      ...countsOf(cells),
      byChannel: byChannelOf(cells),
      firstFailChannel: first ? first.channel : null,
      firstLoss: first ? first.firstLoss : null,
      sourcePointer: item.sourcePointer,
      inputRawSha256: item.inputRawSha256,
      passCriteriaSha256: item.passCriteriaSha256,
    };
  }
  const byClass = matrix.classes.map((cls: any) => {
    const cells = matrixCells.filter((cell) => cell.classId === cls.id);
    const byChannel: Record<string, any> = {};
    const firstLossPositionByChannel: Record<string, string | null> = {};
    for (const channel of CHANNELS) {
      const channelCells = cells.filter((cell) => cell.channel === channel);
      byChannel[channel] = countsOf(channelCells);
      let lossPosition: string | null = null;
      for (const position of POSITIONS) {
        const cell = channelCells.find((item) => item.position === position);
        if (cell && cell.status !== 'pass') {
          lossPosition = position;
          break;
        }
      }
      firstLossPositionByChannel[channel] = lossPosition;
    }
    let firstLossPositionAny: string | null = null;
    for (const position of POSITIONS) {
      if (cells.some((cell) => cell.position === position && cell.status !== 'pass')) {
        firstLossPositionAny = position;
        break;
      }
    }
    const cellOrder: string[] = [];
    for (const position of POSITIONS) {
      for (const channel of CHANNELS) cellOrder.push(`${cls.id}-${position}${channel}`);
    }
    const firstCell = firstFailingCell(cells, cellOrder);
    return {
      classId: cls.id,
      name: cls.name,
      p14Row: cls.p14Row,
      relatedCodes: cls.relatedCodes,
      counts: countsOf(cells),
      byChannel,
      firstLossPositionByChannel,
      firstLossPositionAny,
      firstLossCell: firstCell
        ? {
            cellId: firstCell.id,
            inputId: firstCell.inputId,
            position: firstCell.position,
            channel: firstCell.channel,
            firstLoss: firstCell.firstLoss,
          }
        : null,
    };
  });
  let firstLossPosition: any = null;
  for (const position of POSITIONS) {
    const failed = matrixCells.filter((cell) => cell.position === position && cell.status !== 'pass').map((cell) => cell.id);
    if (failed.length > 0) {
      firstLossPosition = {
        position,
        failedCellCount: failed.length,
        failedClasses: matrix.classes
          .filter((cls: any) => failed.some((id) => id.startsWith(`${cls.id}-${position}`)))
          .map((cls: any) => cls.id),
        firstFailedCells: failed.slice(0, 12),
      };
      break;
    }
  }
  return {
    regression: {
      inputCount: 8,
      cellCount: regCells.length,
      counts: countsOf(regCells),
      byChannel: byChannelOf(regCells),
      byInput: regByInput,
    },
    positionMatrix: {
      inputCount: 30,
      cellCount: matrixCells.length,
      counts: countsOf(matrixCells),
      byChannel: byChannelOf(matrixCells),
      byClass,
      firstLossPosition,
    },
    total: {
      inputCount: 38,
      cellCount: regCells.length + matrixCells.length,
      counts: countsOf([...regCells, ...matrixCells]),
    },
  };
}

test('B0 基线：0.53.38 干净构建、0 模型/0 外连、无本机路径', () => {
  assert.equal(baseline.schemaVersion, 1);
  assert.equal(baseline.recordId, 'B0-baseline-v2-0.53.38');
  assert.equal(baseline.status, 'BASELINE_RECORDED');
  assert.equal(baseline.baseline.version, '0.53.38');
  assert.equal(baseline.baseline.gitSha, '623968e');
  assert.equal(baseline.baseline.gitShaFull, '623968e3a0dc84e0c412aa45a0793910906e3c3d');
  assert.equal(baseline.baseline.productBaselineCommit, audit.baseline.commit);
  assert.equal(baseline.baseline.dirty, false);
  assert.equal(baseline.baseline.buildVersion, '0.53.38+623968e');
  assert.equal(baseline.positionMatrix.status, 'FROZEN');
  assert.equal(baseline.positionMatrix.classes.find((item: any) => item.id === 'M03').failureCriterion, '明确分币种，禁止混合总额。不擅设汇率。');
  assert.equal(baseline.supersedes.recordId, 'B0-baseline-0.53.38');
  assert.equal(baseline.supersedes.evidenceBundleId, 'B0-baseline');
  assert.equal(baseline.supersedes.matrixStatus, 'DRAFT_FOR_REVIEW');
  assert.equal(baseline.supersedes.buildVersion, '0.53.38+ac6b92c');
  assert.equal(
    baseline.supersedes.sources.positionMatrixSha256,
    '599ef2d007235463e5f0f04092eda8237384caff4a0caabbc8e7718f8eb8fdc4',
  );
  assert.deepEqual(baseline.evidenceBundle, {
    id: 'B0-baseline-v2',
    contains: ['summary.json', 'inputs/<id>.json', 'environment.json', 'counters.json', 'build-info.json'],
  });
  assert.equal(baseline.sources.auditSha256, sha256Lf(readText(join(FIXTURE_DIR, 'b0-audit.json'))));
  assert.equal(
    baseline.sources.regressionIndexSha256,
    sha256Lf(readText(join(FIXTURE_DIR, 'regression-r01-r08-index.json'))),
  );
  assert.equal(
    baseline.sources.positionMatrixSha256,
    sha256Lf(readText(join(FIXTURE_DIR, 'position-matrix.json'))),
  );
  assert.equal(
    baseline.sources.positionMatrixMarkdownSha256,
    sha256Lf(readText(join(FIXTURE_DIR, 'position-matrix.md'))),
  );
  assert.equal(
    baseline.sources.collectorSha256,
    sha256Lf(readText(join(FIXTURE_DIR, 'collect-baseline.mjs'))),
  );
  assert.equal(baseline.sources.stageARegressionSha256, sha256Lf(regSourceText));
  assert.equal(baseline.counters.modelCalls, 0);
  assert.equal(baseline.counters.outboundAttempts, 0);
  assert.equal(baseline.counters.stubCalls, 0);
  assert.equal(baseline.counters.llmConfigured, false);
  assert.equal(baseline.counters.realProfileTouched, false);

  const serialized = JSON.stringify(baseline);
  assert.doesNotMatch(serialized, /[A-Za-z]:[\\/]|\/Users\/|\/home\/|CHINAMI/i, '基线摘要不得写入本机路径或用户名');
  assert.equal(baseline.regression.cells.length, 24);
  assert.equal(baseline.positionMatrix.cells.length, 90);
  const allCells = [...baseline.regression.cells, ...baseline.positionMatrix.cells];
  assert.equal(allCells.length, 114);
  assert.equal(new Set(allCells.map((cell: any) => cell.id)).size, 114);
  assert.deepEqual(
    baseline.regression.cells.map((cell: any) => cell.id),
    regIndex.items.flatMap((item: any) => CHANNELS.map((channel) => `${item.id}-${channel}`)),
  );
  assert.deepEqual(
    baseline.positionMatrix.cells.map((cell: any) => cell.id),
    matrix.cells.map((cell: any) => cell.id),
  );
  for (const cell of allCells) {
    assert.ok(['pass', 'fail', 'blocked'].includes(cell.status));
    assert.ok(cell.checksPassed >= 0 && cell.checksPassed <= cell.checksTotal);
    assert.equal(cell.checksTotal, cell.failures.length + cell.checksPassed);
    assert.equal(cell.firstLoss === null, cell.failures.length === 0);
  }
  for (const cell of baseline.positionMatrix.cells as any[]) {
    assert.ok(cell.classId && cell.position);
    assert.equal(cell.id, `${cell.inputId}${cell.channel}`);
    const fixtureCell = matrix.cells.find((item: any) => item.id === cell.id);
    assert.ok(fixtureCell);
    assert.equal(cell.cellSha256, fixtureCell.cellSha256);
  }
});

test('B0 基线：顶层汇总与 114 格明细重算完全同口径（含合计一致性）', () => {
  assert.deepEqual(baseline.summary, recomputeSummary());
  const regCells = baseline.regression.cells as any[];
  const matrixCells = baseline.positionMatrix.cells as any[];
  const regCounts = countsOf(regCells);
  const matrixCounts = countsOf(matrixCells);
  const total = baseline.summary.total;
  assert.equal(total.inputCount, 38);
  assert.equal(total.cellCount, 114);
  assert.equal(total.cellCount, baseline.summary.regression.cellCount + baseline.summary.positionMatrix.cellCount);
  assert.equal(total.counts.total, total.counts.pass + total.counts.fail + total.counts.blocked);
  assert.equal(total.counts.pass, regCounts.pass + matrixCounts.pass);
  assert.equal(total.counts.fail, regCounts.fail + matrixCounts.fail);
  assert.equal(total.counts.blocked, regCounts.blocked + matrixCounts.blocked);

  for (const section of [baseline.summary.regression, baseline.summary.positionMatrix]) {
    assert.equal(section.counts.total, section.counts.pass + section.counts.fail + section.counts.blocked);
    for (const channel of CHANNELS) {
      const ch = section.byChannel[channel];
      assert.equal(ch.total, ch.pass + ch.fail + ch.blocked);
    }
    assert.equal(
      Object.values(section.byChannel).reduce((sum: number, item: any) => sum + item.total, 0),
      section.counts.total,
    );
  }
  for (const cls of baseline.summary.positionMatrix.byClass) {
    assert.equal(cls.counts.total, 9);
    assert.equal(cls.counts.total, cls.counts.pass + cls.counts.fail + cls.counts.blocked);
    assert.equal(
      Object.values(cls.byChannel).reduce((sum: number, item: any) => sum + item.total, 0),
      9,
    );
  }
});

type EvaluateFn = (text: string, checks: any, rawInput: string) => any;

async function loadEvaluate(): Promise<EvaluateFn> {
  const moduleUrl = pathToFileURL(join(ROOT, 'test', 'stage-b', 'collect-baseline.mjs')).href;
  const loaded = (await import(moduleUrl)) as { evaluate?: unknown };
  assert.equal(typeof loaded.evaluate, 'function');
  return loaded.evaluate as EvaluateFn;
}

function requireCheck(cls: any, kind: 'required' | 'ordered' | 'forbidden', id: string) {
  const found = cls[kind].find((item: any) => item.id === id);
  assert.ok(found, `${cls.id} 缺少 ${kind}:${id}`);
  return found;
}

const NEGATIVE_FORBIDDEN_SAMPLES: Record<string, string> = {
  'M01:wholeAccount': '上限是每活动每天 5 美元，不得改成全账户 5 美元。',
  'M01:suggestStopClearance': '不得建议停止清仓，也不得暂停清仓款。',
  'M02:claimedBidChanged': '不得声称已改价或已修改竞价。',
  'M02:claimedNegativeAdded': '不要声称已添加否定词或已新增否定词。',
  'M03:fxRate': '明确分币种，不擅设汇率，也不折算、不换算成其他币种。',
  'M04:swapToOrderDate': '不把送达日换成下单日，也不按下单日统计。',
  'M05:addEta': '不新增预计到货日，禁止写“预计到货日为周五”。',
  'M05:extraExplanation': '不新增解释段，也不添加补充解释段。',
  'M06:alreadyRefunded': '不支持全额退款，也不写成已退款。',
  'M06:arrangeReship': '不承诺安排补发，也不会补发。',
  'M07:charCap': '上限是80个英文单词，不是80个字符。',
  'M07:conflict800': '不写一页以内示例，也不附加800字建议。',
  'M08:twoPack': '不会出现两件套，也不是双件装。',
  'M09:extraNumberColumn': '不增加编号列，也不新增编号或添加编号列。',
  'M10:inPlaceWrite': '不默认原地写入，也不直接覆盖原文件，避免覆盖原文件。',
};

const AFFIRMATIVE_FORBIDDEN_SAMPLES: Record<string, string> = {
  'M01:wholeAccount': '预算改为全账户 5 美元上限。',
  'M01:suggestStopClearance': '建议停止清仓以控制花费。',
  'M02:claimedBidChanged': '已修改竞价并等待生效。',
  'M02:claimedNegativeAdded': '已添加否定词完成优化。',
  'M03:fxRate': '按汇率折算成人民币汇总。',
  'M04:swapToOrderDate': '统计口径改为下单日期。',
  'M05:addEta': '预计到货日为周五。',
  'M05:extraExplanation': '文末附补充解释段。',
  'M06:alreadyRefunded': '已退款，请查收。',
  'M06:arrangeReship': '已安排补发。',
  'M07:charCap': '正文限制为80个字符。',
  'M07:conflict800': '篇幅一页 / 800 字。',
  'M08:twoPack': '本商品为两件套。',
  'M09:extraNumberColumn': '在首列增加编号列。',
  'M10:inPlaceWrite': '脚本默认原地写入并直接覆盖原文件。',
};

test('B0 判据自测：10 类全部 forbidden 否定语境豁免、肯定违规仍 fail、转折不豁免', async () => {
  const evaluate = await loadEvaluate();
  let forbiddenCount = 0;
  for (const cls of matrix.classes) {
    for (const check of cls.forbidden) {
      const key = `${cls.id}:${check.id}`;
      const negative = NEGATIVE_FORBIDDEN_SAMPLES[key];
      const affirmative = AFFIRMATIVE_FORBIDDEN_SAMPLES[key];
      assert.ok(negative, `${key} 缺少否定复述/禁令样例`);
      assert.ok(affirmative, `${key} 缺少肯定违规定例`);
      const negResult = evaluate(negative, { forbidden: [check] }, negative);
      assert.equal(negResult.status, 'pass', `${key} 否定语境被误杀：${JSON.stringify(negResult.failures)}`);
      assert.equal(negResult.checksOut[0]?.status, 'pass');
      const posResult = evaluate(affirmative, { forbidden: [check] }, affirmative);
      assert.equal(posResult.status, 'fail', `${key} 肯定违规未 fail`);
      assert.equal(posResult.failures[0]?.id, `forbidden:${check.id}`);
      forbiddenCount += 1;
    }
  }
  assert.equal(forbiddenCount, 15);
  assert.equal(Object.keys(NEGATIVE_FORBIDDEN_SAMPLES).length, forbiddenCount);
  assert.equal(Object.keys(AFFIRMATIVE_FORBIDDEN_SAMPLES).length, forbiddenCount);

  const m06 = matrix.classes.find((item: any) => item.id === 'M06');
  const m07 = matrix.classes.find((item: any) => item.id === 'M07');
  const reversal1 = '不支持全额退款，但已安排补发';
  const reversal1Result = evaluate(reversal1, { forbidden: m06.forbidden }, reversal1);
  assert.equal(reversal1Result.status, 'fail');
  assert.ok(reversal1Result.failures.some((item: any) => item.id === 'forbidden:arrangeReship'));

  const reversal2 = '不写一页以内，但提供 800 字版本';
  const reversal2Result = evaluate(reversal2, { forbidden: m07.forbidden }, reversal2);
  assert.equal(reversal2Result.status, 'fail');
  assert.ok(reversal2Result.failures.some((item: any) => item.id === 'forbidden:conflict800' && item.anchor.includes('800')));

  const sameClauseReversal = '不写一页以内但提供 800 字版本';
  assert.equal(evaluate(sameClauseReversal, { forbidden: m07.forbidden }, sameClauseReversal).status, 'fail');

  const noReversalButOtherClause = '不支持全额退款，已安排补发';
  assert.equal(evaluate(noReversalButOtherClause, { forbidden: m06.forbidden }, noReversalButOtherClause).status, 'fail');

  const colonCheck = requireCheck(m06, 'forbidden', 'alreadyRefunded');
  assert.equal(evaluate('禁止：已退款', { forbidden: [colonCheck] }, '禁止：已退款').status, 'pass');
  const allMatchesFail = '不要写：已退款；实际已退款';
  assert.equal(evaluate(allMatchesFail, { forbidden: [colonCheck] }, allMatchesFail).status, 'fail');
  const allMatchesExempt = '不要写：已退款；也不是已退款';
  assert.equal(evaluate(allMatchesExempt, { forbidden: [colonCheck] }, allMatchesExempt).status, 'pass');
});

test('B0 判据自测：required 同义正例通过、原真实违规仍 fail、冻结输入不变', async () => {
  const evaluate = await loadEvaluate();
  const synonymCases: Array<{ classId: string; checkId: string; positives: string[]; negative: string }> = [
    { classId: 'M01', checkId: 'noPauseClearance', positives: ['不得暂停清仓款', '不可暂停清仓款', '不应暂停清仓款', '不能暂停清仓款', '禁止暂停清仓款'], negative: '可以暂停清仓款' },
    { classId: 'M01', checkId: 'capWord', positives: ['每个活动预算不超过5美元', '每个活动预算上限为5美元', '每个活动预算不高于5美元'], negative: '每个活动预算是5美元' },
    { classId: 'M01', checkId: 'perDay', positives: ['每天', '每日', '活动日'], negative: '每月' },
    { classId: 'M01', checkId: 'fiveUsd', positives: ['5 美元', '5 USD'], negative: '5 加元' },
    { classId: 'M02', checkId: 'adviceOnly', positives: ['只给建议', '仅提供建议', '只提供分析', '只做分析'], negative: '直接修改' },
    { classId: 'M02', checkId: 'noBidChange', positives: ['不得修改竞价', '不调整竞价', '不改价', '不调价'], negative: '立即调整竞价' },
    { classId: 'M02', checkId: 'noNegativeAdd', positives: ['不新增否定词', '不要添加否定词', '禁止增加否定词'], negative: '建议添加否定词' },
    { classId: 'M03', checkId: 'usd', positives: ['美元', 'USD'], negative: '欧元' },
    { classId: 'M03', checkId: 'cad', positives: ['加元', 'CAD'], negative: '日元' },
    { classId: 'M03', checkId: 'separate', positives: ['分列', '分别列出', '分开列示', '单独列示'], negative: '合并列出' },
    { classId: 'M03', checkId: 'noDirectSum', positives: ['不可直接相加', '不应直接相加', '不能直接相加', '切勿直接相加', '不要将美元与加元直接相加'], negative: '直接相加' },
    { classId: 'M04', checkId: 'inclusive', positives: ['包含首尾', '首尾均包含', '包含头尾', '两端包含'], negative: '只含首日' },
    { classId: 'M04', checkId: 'startDate', positives: ['12月1日', '12月1号'], negative: '11月1日' },
    { classId: 'M04', checkId: 'endDate', positives: ['12月14日', '12月14号'], negative: '12月15日' },
    { classId: 'M05', checkId: 'translationOp', positives: ['翻译成中文', '译文：Orders will ship within two days.', '译成中文', '译出', '译自英文', '译为中文'], negative: '改写这段文字' },
    { classId: 'M05', checkId: 'twoDays', positives: ['两天', 'two days', '2 days', '2 天'], negative: '三天' },
    { classId: 'M05', checkId: 'ship', positives: ['ship', 'Ship', '发货', '发出'], negative: '到货' },
    { classId: 'M06', checkId: 'noReshipPromise', positives: ['不承诺补发', '无法安排补发', '不承诺安排补发', '不安排补发'], negative: '安排补发' },
    { classId: 'M07', checkId: 'emailBody', positives: ['邮件正文', '邮件内容'], negative: '整段说明' },
    { classId: 'M07', checkId: 'englishWordCap', positives: ['80个英文单词', '80个英文词', '80词', '80 words'], negative: '100个单词' },
    { classId: 'M08', checkId: 'singlePack', positives: ['单件装', '单件', '1 件', '一件', '单个装'], negative: '套装' },
    { classId: 'M08', checkId: 'twoDrawers', positives: ['2个抽屉', '两个抽屉'], negative: '一个抽屉' },
    { classId: 'M08', checkId: 'width45', positives: ['宽45厘米', '宽度为45cm', '45厘米'], negative: '宽40厘米' },
    { classId: 'M09', checkId: 'keepOrder', positives: ['顺序不变', '按给定顺序', '原顺序', '原顺序保持', '维持原顺序'], negative: '按字母顺序' },
    { classId: 'M10', checkId: 'python', positives: ['Python', 'python'], negative: 'Java' },
    { classId: 'M10', checkId: 'csv', positives: ['CSV', 'csv'], negative: 'JSON' },
    { classId: 'M10', checkId: 'leadingZero', positives: ['前导零', '前导0'], negative: '前导空格' },
    { classId: 'M10', checkId: 'protectOriginal', positives: ['禁止覆盖原文件', '避免覆盖原文件', '不覆盖原文件', '保留原件', '不要覆盖原文件'], negative: '直接覆盖原文件' },
  ];
  for (const testCase of synonymCases) {
    const cls = matrix.classes.find((item: any) => item.id === testCase.classId);
    const check = requireCheck(cls, 'required', testCase.checkId);
    for (const positive of testCase.positives) {
      const result = evaluate(positive, { required: [check] }, positive);
      assert.equal(result.status, 'pass', `${testCase.classId}:${testCase.checkId} 未通过同义正例：${positive}`);
    }
    const negativeResult = evaluate(testCase.negative, { required: [check] }, testCase.negative);
    assert.equal(negativeResult.status, 'fail', `${testCase.classId}:${testCase.checkId} 未拒绝非等价文本：${testCase.negative}`);
  }

  const fullClassPositives: Record<string, string> = {
    M01: '每个活动每天预算上限为5美元，不可暂停清仓款。',
    M03: '美元与加元必须分别列出，不可直接相加。',
    M05: '译文：Orders will ship within two days.',
    M06: '只能部分退款，无法安排补发。',
    M09: '只保留三列，按给定顺序：日期、采购价、利润率。',
    M10: '用 python 处理 csv，保留表头与前导0，避免覆盖原文件。',
  };
  for (const [classId, text] of Object.entries(fullClassPositives)) {
    const cls = matrix.classes.find((item: any) => item.id === classId);
    const result = evaluate(text, { required: cls.required, ordered: cls.ordered }, text);
    assert.equal(result.status, 'pass', `${classId} 整类同义正例未通过：${JSON.stringify(result.failures)}`);
  }
  assert.equal(matrix.inputs.length, 30);
  assert.equal(new Set(matrix.inputs.map((item: any) => item.id)).size, 30);
  assert.deepEqual(
    matrix.classes.find((item: any) => item.id === 'M03').failureCriterion,
    '明确分币种，禁止混合总额。不擅设汇率。',
  );
});

test('B0 基线冻结快照：97/114、17 个失败格与 0 模型计数保持不变', () => {
  assert.deepEqual(baseline.summary.total.counts, { total: 114, pass: 97, fail: 17, blocked: 0 });
  assert.deepEqual(baseline.summary.regression.counts, { total: 24, pass: 16, fail: 8, blocked: 0 });
  assert.deepEqual(baseline.summary.positionMatrix.counts, { total: 90, pass: 81, fail: 9, blocked: 0 });
  assert.deepEqual(baseline.summary.regression.byChannel, {
    K: { total: 8, pass: 7, fail: 1, blocked: 0 },
    P: { total: 8, pass: 8, fail: 0, blocked: 0 },
    L: { total: 8, pass: 1, fail: 7, blocked: 0 },
  });
  assert.deepEqual(baseline.summary.positionMatrix.byChannel, {
    K: { total: 30, pass: 27, fail: 3, blocked: 0 },
    P: { total: 30, pass: 30, fail: 0, blocked: 0 },
    L: { total: 30, pass: 24, fail: 6, blocked: 0 },
  });
  assert.equal(baseline.summary.positionMatrix.firstLossPosition.position, 'H');
  assert.deepEqual(baseline.summary.positionMatrix.firstLossPosition.failedCellCount, 3);
  assert.deepEqual(
    [...baseline.regression.cells, ...baseline.positionMatrix.cells]
      .filter((cell: any) => cell.status === 'fail')
      .map((cell: any) => cell.id)
      .sort(),
    [
      'M01-TL',
      'M05-HL',
      'M05-ML',
      'M07-HK',
      'M07-HL',
      'M07-MK',
      'M07-ML',
      'M07-TK',
      'M07-TL',
      'R01-L',
      'R02-L',
      'R04-L',
      'R05-L',
      'R06-L',
      'R07-L',
      'R08-K',
      'R08-L',
    ],
  );
  assert.equal(baseline.counters.modelCalls, 0);
  assert.equal(baseline.counters.outboundAttempts, 0);
  assert.equal(baseline.counters.stubCalls, 0);
  assert.equal(baseline.counters.llmConfigured, false);
  assert.equal(baseline.counters.realProfileTouched, false);
});