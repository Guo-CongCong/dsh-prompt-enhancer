import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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

  for (const [classIndex, cls] of matrix.classes.entries()) {
    assert.equal(cls.p14Page, 14);
    assert.equal(cls.p14Row, classIndex + 1);
    assert.equal(cls.sourceRow, `p14-${cls.id}`);
    assert.ok(cls.name && cls.taskText && cls.restrictionText && cls.failureCriterion);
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
  assert.equal(baseline.status, 'BASELINE_RECORDED');
  assert.equal(baseline.baseline.version, '0.53.38');
  assert.equal(baseline.baseline.gitSha, 'ac6b92c');
  assert.equal(baseline.baseline.gitShaFull, audit.baseline.commit);
  assert.equal(baseline.baseline.dirty, false);
  assert.equal(baseline.baseline.buildVersion, '0.53.38+ac6b92c');
  assert.equal(baseline.sources.auditSha256, sha256Lf(readText(join(FIXTURE_DIR, 'b0-audit.json'))));
  assert.equal(
    baseline.sources.regressionIndexSha256,
    sha256Lf(readText(join(FIXTURE_DIR, 'regression-r01-r08-index.json'))),
  );
  assert.equal(
    baseline.sources.positionMatrixSha256,
    sha256Lf(readText(join(FIXTURE_DIR, 'position-matrix.json'))),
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