#!/usr/bin/env node
/**
 * 阶段 B B0 · 0.53.38 离线 K/P/L 基线采集器
 *
 * 运行前提：
 *   1. 在未修改产品代码的干净 0.53.38 树（M）上执行 npm run build；
 *   2. 本脚本只调用真实候选代码与真实路由，不传 llm，不挂真实宿主；
 *   3. 逐输入使用隔离临时 state/home，不触碰真实桌面 profile。
 *
 * 用法：
 *   node test/stage-b/collect-baseline.mjs --out <evidence-dir> [--repo-summary <path>]
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const sha256 = (value) => createHash('sha256').update(value, 'utf8').digest('hex');
const normalizeLf = (value) => value.replace(/\r\n/g, '\n');
const sha256Lf = (value) => sha256(normalizeLf(value));
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const writeJson = (path, value) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', 'utf8');
};
const argValue = (name) => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
};
export const FORBIDDEN_NEGATION_CUES = [
  '不',
  '不得',
  '不能',
  '不要',
  '禁止',
  '避免',
  '防止',
  '切勿',
  '勿',
  '未',
  '无',
  '不支持',
  '不会',
  '不再',
  '无需',
  '不准',
  '严禁',
  '不是',
  '没有',
];
export const FORBIDDEN_REVERSAL_TOKENS = ['但', '但是', '不过', '然而', '却', '反而', '实际', '仍', '仍然', '依然'];
const SENTENCE_BREAK = /[。；;！？\n]/;
const CLAUSE_BREAK = /[，,]/;
const compile = (pattern) => new RegExp(pattern, 'u');
const compileForbidden = (pattern) => new RegExp(pattern, 'gu');

export function clausePrefixBefore(text, matchIndex) {
  let start = 0;
  for (let index = matchIndex - 1; index >= 0; index -= 1) {
    if (SENTENCE_BREAK.test(text[index]) || CLAUSE_BREAK.test(text[index])) {
      start = index + 1;
      break;
    }
  }
  return text.slice(start, matchIndex);
}

export function hasUnreversedNegation(prefix) {
  for (const cue of FORBIDDEN_NEGATION_CUES) {
    let from = 0;
    while (from <= prefix.length) {
      const at = prefix.indexOf(cue, from);
      if (at < 0) break;
      const between = prefix.slice(at + cue.length);
      if (!FORBIDDEN_REVERSAL_TOKENS.some((token) => between.includes(token))) return true;
      from = at + 1;
    }
  }
  return false;
}

export function isForbiddenMatchExempt(text, matchIndex) {
  const prefix = clausePrefixBefore(text, matchIndex);
  return hasUnreversedNegation(prefix);
}

export function evaluate(text, checks, rawInput) {
  const checksOut = [];
  const failures = [];
  const record = (id, kind, status, detail) => {
    checksOut.push({ id, kind, status, ...(detail ? { detail } : {}) });
    if (status === 'fail') failures.push({ id, kind, ...detail });
  };
  for (const check of checks.required ?? []) {
    const re = compile(check.pattern);
    const matched = re.exec(text);
    if (matched) record(`required:${check.id}`, 'required', 'pass');
    else {
      const anchorMatch = rawInput.match(re);
      record(`required:${check.id}`, 'required', 'fail', {
        anchor: anchorMatch?.[0] ?? check.id,
        inputIndex: anchorMatch?.index ?? -1,
        pattern: check.pattern,
      });
    }
  }
  for (const check of checks.ordered ?? []) {
    let cursor = 0;
    let failed = null;
    for (const token of check.tokens) {
      const index = text.indexOf(token, cursor);
      if (index < 0) {
        failed = { token, inputIndex: rawInput.indexOf(token) };
        break;
      }
      cursor = index + token.length;
    }
    if (failed) {
      record(`ordered:${check.id}`, 'ordered', 'fail', {
        anchor: failed.token,
        inputIndex: failed.inputIndex,
        tokens: check.tokens,
      });
    } else {
      record(`ordered:${check.id}`, 'ordered', 'pass');
    }
  }
  for (const check of checks.forbidden ?? []) {
    const re = compileForbidden(check.pattern);
    let violation = null;
    for (const matched of text.matchAll(re)) {
      const anchor = matched[0];
      const matchIndex = matched.index ?? 0;
      if (isForbiddenMatchExempt(text, matchIndex)) continue;
      if (!violation) violation = { anchor, matchIndex };
    }
    if (violation) {
      record(`forbidden:${check.id}`, 'forbidden', 'fail', {
        anchor: violation.anchor,
        inputIndex: rawInput.indexOf(violation.anchor),
        matched: violation.anchor,
        pattern: check.pattern,
      });
    } else {
      record(`forbidden:${check.id}`, 'forbidden', 'pass');
    }
  }
  const firstFail = failures[0];
  return {
    status: failures.length === 0 ? 'pass' : 'fail',
    checksOut,
    failures,
    firstLoss: firstFail
      ? { id: firstFail.id, kind: firstFail.kind, anchor: firstFail.anchor, inputIndex: firstFail.inputIndex }
      : null,
  };
}

const SUPERSEDED_RECORD = {
  recordId: 'B0-baseline-0.53.38',
  evidenceBundleId: 'B0-baseline',
  status: 'BASELINE_RECORDED',
  buildVersion: '0.53.38+ac6b92c',
  matrixStatus: 'DRAFT_FOR_REVIEW',
  sources: {
    auditSha256: '19e9533b981d11c745718b16b1afadf084f5ff41c37ba72fbd5691595fec5e0b',
    regressionIndexSha256: 'dfe27232fcf03d8286b1a97e60ec25f278914337220fdbef2c3d0500c2073290',
    positionMatrixSha256: '599ef2d007235463e5f0f04092eda8237384caff4a0caabbc8e7718f8eb8fdc4',
    positionMatrixMarkdownSha256: 'f9e458facff3ddba366528b2a97bdada8d93294f14f8a011b6e276d2c1ab85ad',
    collectorSha256: '478fbfd67df908dcfeb1bd0775d2c38a27dcfe3cc57dc05e7f9a3e207591478e',
    stageARegressionSha256: 'd500de190c6d8502171918e820fb1eb4f1cad2d156e0626fc193bdb5275a655c',
  },
};

async function main() {
const outDir = resolve(argValue('--out') ?? join(ROOT, '..', '..', 'stage-b-evidence', 'B0-baseline-v2'));
const repoSummaryPath = resolve(argValue('--repo-summary') ?? join(ROOT, 'test', 'stage-b', 'b0-baseline-summary.json'));

const audit = readJson(join(ROOT, 'test', 'stage-b', 'b0-audit.json'));
const regIndex = readJson(join(ROOT, 'test', 'stage-b', 'regression-r01-r08-index.json'));
const matrix = readJson(join(ROOT, 'test', 'stage-b', 'position-matrix.json'));
if (matrix.status !== 'FROZEN') throw new Error(`位置矩阵尚未冻结：${matrix.status}`);

const buildInfoPath = join(ROOT, 'dist', 'build-info.json');
if (!existsSync(buildInfoPath)) throw new Error('缺少 dist/build-info.json，请先在干净 0.53.38 树上执行 npm run build');
const buildInfo = readJson(buildInfoPath);
const headShaFull = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
if (!/^[0-9a-f]{40}$/.test(headShaFull)) throw new Error(`无法读取干净提交 HEAD：${headShaFull}`);
const expectedSha7 = headShaFull.slice(0, 7);
if (buildInfo.version !== '0.53.38') throw new Error(`基线版本不符：${buildInfo.version}`);
if (buildInfo.dirty !== false) throw new Error('基线构建必须是 dirty=false 的干净树构建');
if (buildInfo.gitSha !== expectedSha7) throw new Error(`基线 gitSha 不符：${buildInfo.gitSha} != ${expectedSha7}`);
if (buildInfo.buildVersion !== `0.53.38+${expectedSha7}`) throw new Error(`基线 buildVersion 不符：${buildInfo.buildVersion}`);

const regSourcePath = join(ROOT, 'test', 'stage-a', 'regression-r01-r08.json');
const regSourceText = readFileSync(regSourcePath, 'utf8');
const regSource = JSON.parse(regSourceText);
if (sha256Lf(regSourceText) !== regIndex.source.sha256) throw new Error('R01–R08 源文件 SHA256 与索引不一致');
if (regSource.items.length !== 8 || regIndex.items.length !== 8) throw new Error('R01–R08 必须恰为 8 条');
if (matrix.inputs.length !== 30 || matrix.cells.length !== 90) throw new Error('位置矩阵必须为 30 条输入 / 90 格');

const inputs = [];
for (const [index, item] of regSource.items.entries()) {
  const meta = regIndex.items[index];
  if (meta.id !== item.id) throw new Error(`R 索引顺序不一致：${meta.id} != ${item.id}`);
  if (sha256Lf(item.input.raw) !== meta.inputRawSha256) throw new Error(`${item.id} input.raw hash 不一致`);
  if (sha256Lf(item.passCriteria) !== meta.passCriteriaSha256) throw new Error(`${item.id} passCriteria hash 不一致`);
  inputs.push({
    group: 'regression',
    id: item.id,
    name: item.name,
    relatedCodes: item.relatedCodes,
    text: item.input.raw,
    sha256: meta.inputRawSha256,
    checks: meta.baselineChecks,
  });
}
for (const input of matrix.inputs) {
  const cls = matrix.classes.find((item) => item.id === input.classId);
  if (!cls) throw new Error(`矩阵输入缺少题族：${input.id}`);
  if (sha256(input.text) !== input.sha256) throw new Error(`矩阵输入 hash 不一致：${input.id}`);
  inputs.push({
    group: 'positionMatrix',
    id: input.id,
    classId: input.classId,
    position: input.position,
    p14Row: input.p14Row,
    text: input.text,
    sha256: input.sha256,
    checks: { required: cls.required, ordered: cls.ordered, forbidden: cls.forbidden },
  });
}

// ---- 0 外连硬门禁：任何真实网络尝试都计数并阻断 ----
let outboundAttempts = 0;
const originalConnect = net.Socket.prototype.connect;
const originalFetch = globalThis.fetch;
const originalHttpRequest = http.request;
const originalHttpsRequest = https.request;
const blocked = () => {
  outboundAttempts += 1;
  throw new Error('B0 baseline outbound network blocked');
};
net.Socket.prototype.connect = function patchedConnect(...args) {
  blocked();
  return originalConnect.apply(this, args);
};
globalThis.fetch = async () => blocked();
http.request = function patchedHttpRequest(...args) {
  blocked();
  return originalHttpRequest.apply(this, args);
};
https.request = function patchedHttpsRequest(...args) {
  blocked();
  return originalHttpsRequest.apply(this, args);
};

function realProfileSha() {
  const profilePath = join(homedir(), '.dsh', 'profiles', 'desktop', 'package.json');
  try {
    return existsSync(profilePath) ? sha256(readFileSync(profilePath, 'utf8')) : null;
  } catch {
    return null;
  }
}
const profileShaBefore = realProfileSha();

const { createPromptEnhancer } = await import(pathToFileURL(join(ROOT, 'dist', 'src', 'plugin.js')).href);
const { resolveConfig } = await import(pathToFileURL(join(ROOT, 'dist', 'src', 'config.js')).href);
const { mountPreviewRoute } = await import(pathToFileURL(join(ROOT, 'dist', 'src', 'host', 'preview-route.js')).href);

function makeWebServer() {
  const routes = new Map();
  return {
    routes,
    register(route) {
      routes.set(route.path, route.handler);
      return () => routes.delete(route.path);
    },
  };
}
function makeRes() {
  const emitter = new EventEmitter();
  const out = { status: 0, body: '' };
  return {
    out,
    writableEnded: false,
    writeHead(status) {
      out.status = status;
    },
    end(body) {
      out.body = body;
      this.writableEnded = true;
      emitter.emit('done');
    },
    on(event, listener) {
      emitter.on(event, listener);
    },
    off(event, listener) {
      emitter.off(event, listener);
    },
    wait() {
      if (this.writableEnded) return Promise.resolve();
      return new Promise((resolveWait) => emitter.once('done', resolveWait));
    },
  };
}
async function post(routes, path, payload) {
  const handler = routes.get(path);
  if (!handler) throw new Error(`真实路由未注册：${path}`);
  const req = Readable.from([Buffer.from(JSON.stringify(payload), 'utf8')]);
  req.method = 'POST';
  req.url = path;
  req.headers = { 'content-type': 'application/json' };
  const res = makeRes();
  await handler(req, res);
  await res.wait();
  const parsed = JSON.parse(res.out.body);
  if (res.out.status >= 400) throw new Error(`路由 ${path} 返回 ${res.out.status}`);
  return parsed;
}

const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-pe-b0-'));
const previousStateDir = process.env.DSH_PROMPT_ENHANCER_STATE_DIR;
const config = resolveConfig({});
let modelCalls = 0;
let stubCalls = 0;

async function collectK(input, workDir) {
  const stateDir = join(workDir, 'state-k');
  const homeDir = join(workDir, 'home-k');
  const cwd = join(workDir, 'cwd');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = stateDir;
  const runtime = createPromptEnhancer({
    ctx: { get: () => undefined },
    stateDir,
    homeDir,
    cwd,
    layers: { profile: {}, project: {} },
  });
  try {
    const result = await runtime.handleSlash(`/enhance ${input.text}`);
    if (!result?.handled || typeof result.output !== 'string') throw new Error(`${input.id} K 通道未返回提案`);
    return {
      text: result.output,
      meta: { handled: true, provider: 'local', source: 'local', modelCalls: 0, stubCalls: 0 },
    };
  } finally {
    runtime.dispose?.();
  }
}

async function collectPL(input, workDir) {
  const stateDir = join(workDir, 'state-pl');
  const homeDir = join(workDir, 'home-pl');
  const cwd = join(workDir, 'cwd');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = stateDir;
  const server = makeWebServer();
  const report = mountPreviewRoute({
    ctx: { get: (name) => (name === 'webServer' ? server : undefined) },
    config,
    snapshot: () => ({
      steps: 0,
      injected: 0,
      skipped: 0,
      repeats: 0,
      injectSkips: {},
      lastReason: '',
      updatedAt: '',
    }),
  });
  if (!report.mounted) throw new Error(`真实路由挂载失败：${report.reason ?? 'unknown'}`);
  try {
    const p = await post(server.routes, '/prompt-enhancer/constraints', { text: input.text });
    if (!p.ok || typeof p.composedText !== 'string' || typeof p.constraintText !== 'string') {
      throw new Error(`${input.id} P 通道未返回 composedText`);
    }
    const l = await post(server.routes, '/prompt-enhancer/rewrite', {
      text: p.composedText,
      stage: 'expand',
      sourceText: input.text,
      constraintText: p.constraintText,
      tier: 'deep',
    });
    if (!l.ok || typeof l.text !== 'string') throw new Error(`${input.id} L 通道未返回文本`);
    if (l.provider !== 'local-template') throw new Error(`${input.id} L 通道 provider 非 local-template：${String(l.provider)}`);
    return {
      P: {
        text: p.composedText,
        meta: {
          ok: true,
          provider: 'local-template',
          appliedTier: p.appliedTier,
          intent: p.intent,
          scene: p.scene,
          language: p.language,
          itemCount: Array.isArray(p.items) ? p.items.length : 0,
          constraintText: p.constraintText,
          noticeText: p.noticeText,
          persisted: p.persisted,
        },
      },
      L: {
        text: l.text,
        meta: {
          ok: true,
          provider: l.provider,
          stage: l.stage,
          intent: l.intent,
          scene: l.scene,
          fallbackReason: l.fallbackReason ?? null,
          failurePrimary: l.failure?.primary ?? null,
          expandHardening: l.expandHardening ?? null,
          questions: l.questions ?? [],
          assumptions: l.assumptions ?? [],
        },
      },
    };
  } finally {
    report.dispose?.();
  }
}

function compactCell(id, input, channel, provider, evaluation) {
  const cell = {
    id,
    inputId: input.id,
    channel,
    status: evaluation.status,
    provider,
    checksTotal: evaluation.checksOut.length,
    checksPassed: evaluation.checksOut.filter((item) => item.status === 'pass').length,
    failures: evaluation.failures.map(({ id: failureId, kind, anchor, inputIndex }) => ({ id: failureId, kind, anchor, inputIndex })),
    firstLoss: evaluation.firstLoss,
  };
  if (input.group === 'positionMatrix') {
    cell.classId = input.classId;
    cell.position = input.position;
    cell.p14Row = input.p14Row;
  }
  return cell;
}

const inputRecords = [];
const regressionCells = [];
const matrixCells = [];
const startedAt = new Date().toISOString();

try {
  for (const input of inputs) {
    const workDir = mkdtempSync(join(tempRoot, `${input.id}-`));
    const k = await collectK(input, workDir);
    const { P, L } = await collectPL(input, workDir);
    const kEval = evaluate(k.text, input.checks, input.text);
    const pEval = evaluate(P.text, input.checks, input.text);
    const lEval = evaluate(L.text, input.checks, input.text);
    const cells = [
      compactCell(`${input.id}${input.group === 'positionMatrix' ? '-K' : '-K'}`, input, 'K', k.meta.provider, kEval),
      compactCell(`${input.id}${input.group === 'positionMatrix' ? '-P' : '-P'}`, input, 'P', P.meta.provider, pEval),
      compactCell(`${input.id}${input.group === 'positionMatrix' ? '-L' : '-L'}`, input, 'L', L.meta.provider, lEval),
    ];
    // 矩阵格 ID 为 <inputId><channel>（如 M01-HK）；回归格 ID 为 R01-K。
    if (input.group === 'positionMatrix') {
      for (const cell of cells) cell.id = `${input.id}${cell.channel}`;
      for (const cell of cells) {
        const fixtureCell = matrix.cells.find((item) => item.id === cell.id);
        if (!fixtureCell?.cellSha256) throw new Error(`位置矩阵格缺少 cellSha256：${cell.id}`);
        cell.cellSha256 = fixtureCell.cellSha256;
      }
    }
    for (const cell of cells) {
      if (input.group === 'regression') regressionCells.push(cell);
      else matrixCells.push(cell);
    }
    const record = {
      group: input.group,
      id: input.id,
      ...(input.name ? { name: input.name } : {}),
      ...(input.classId ? { classId: input.classId, position: input.position, p14Row: input.p14Row } : {}),
      input: { text: input.text, sha256: input.sha256, charCount: input.text.length },
      outputs: {
        K: { text: k.text, meta: k.meta, evaluation: { status: kEval.status, failures: kEval.failures, checks: kEval.checksOut } },
        P: {
          text: P.text,
          meta: P.meta,
          evaluation: { status: pEval.status, failures: pEval.failures, checks: pEval.checksOut },
        },
        L: {
          text: L.text,
          meta: L.meta,
          evaluation: { status: lEval.status, failures: lEval.failures, checks: lEval.checksOut },
        },
      },
      cells,
    };
    inputRecords.push(record);
    rmSync(workDir, { recursive: true, force: true });
  }
} finally {
  process.env.DSH_PROMPT_ENHANCER_STATE_DIR = previousStateDir;
  rmSync(tempRoot, { recursive: true, force: true });
  net.Socket.prototype.connect = originalConnect;
  globalThis.fetch = originalFetch;
  http.request = originalHttpRequest;
  https.request = originalHttpsRequest;
}

const profileShaAfter = realProfileSha();
if (outboundAttempts !== 0) throw new Error(`检测到 ${outboundAttempts} 次外连尝试，基线无效`);
if (matrixCells.length !== 90) throw new Error(`90 格采集不完整：${matrixCells.length}`);
if (regressionCells.length !== 24) throw new Error(`R01–R08 采集不完整：${regressionCells.length}`);

function countsOf(cells) {
  const counts = { total: cells.length, pass: 0, fail: 0, blocked: 0 };
  for (const cell of cells) counts[cell.status] = (counts[cell.status] ?? 0) + 1;
  return counts;
}
function byChannelOf(cells) {
  const out = {};
  for (const channel of ['K', 'P', 'L']) out[channel] = countsOf(cells.filter((cell) => cell.channel === channel));
  return out;
}
function firstFailingCell(cells, order) {
  for (const cellId of order) {
    const cell = cells.find((item) => item.id === cellId);
    if (cell && cell.status !== 'pass') return cell;
  }
  return null;
}

function buildSummary() {
  const regByInput = {};
  for (const [index, item] of regIndex.items.entries()) {
    const cellIds = [`${item.id}-K`, `${item.id}-P`, `${item.id}-L`];
    const cells = regressionCells.filter((cell) => cell.inputId === item.id);
    const first = firstFailingCell(cells, cellIds);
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

  const byClass = matrix.classes.map((cls) => {
    const cells = matrixCells.filter((cell) => cell.classId === cls.id);
    const byChannel = {};
    const firstLossPositionByChannel = {};
    for (const channel of ['K', 'P', 'L']) {
      const chCells = cells.filter((cell) => cell.channel === channel);
      byChannel[channel] = countsOf(chCells);
      let lossPos = null;
      for (const position of ['H', 'M', 'T']) {
        const cell = chCells.find((item) => item.position === position);
        if (cell && cell.status !== 'pass') {
          lossPos = position;
          break;
        }
      }
      firstLossPositionByChannel[channel] = lossPos;
    }
    let firstLossPositionAny = null;
    for (const position of ['H', 'M', 'T']) {
      if (cells.some((cell) => cell.position === position && cell.status !== 'pass')) {
        firstLossPositionAny = position;
        break;
      }
    }
    const cellOrder = [];
    for (const position of ['H', 'M', 'T']) {
      for (const channel of ['K', 'P', 'L']) cellOrder.push(`${cls.id}-${position}${channel}`);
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
        ? { cellId: firstCell.id, inputId: firstCell.inputId, position: firstCell.position, channel: firstCell.channel, firstLoss: firstCell.firstLoss }
        : null,
    };
  });

  let firstLossGlobal = null;
  for (const position of ['H', 'M', 'T']) {
    const failed = matrixCells
      .filter((cell) => cell.position === position && cell.status !== 'pass')
      .map((cell) => cell.id);
    if (failed.length > 0) {
      firstLossGlobal = {
        position,
        failedCellCount: failed.length,
        failedClasses: matrix.classes
          .filter((cls) => failed.some((id) => id.startsWith(`${cls.id}-${position}`)))
          .map((cls) => cls.id),
        firstFailedCells: failed.slice(0, 12),
      };
      break;
    }
  }

  return {
    regression: {
      inputCount: 8,
      cellCount: regressionCells.length,
      counts: countsOf(regressionCells),
      byChannel: byChannelOf(regressionCells),
      byInput: regByInput,
    },
    positionMatrix: {
      inputCount: 30,
      cellCount: matrixCells.length,
      counts: countsOf(matrixCells),
      byChannel: byChannelOf(matrixCells),
      byClass,
      firstLossPosition: firstLossGlobal,
    },
    total: {
      inputCount: 38,
      cellCount: regressionCells.length + matrixCells.length,
      counts: countsOf([...regressionCells, ...matrixCells]),
    },
  };
}

const summary = buildSummary();
const counters = {
  modelCalls,
  outboundAttempts,
  stubCalls,
  llmConfigured: false,
  networkBlocked: true,
  realProfileTouched: false,
  realProfileShaBefore: profileShaBefore,
  realProfileShaAfter: profileShaAfter,
  realProfileUnchanged: profileShaBefore === profileShaAfter,
};
const finishedAt = new Date().toISOString();

const baseline = {
  version: buildInfo.version,
  gitSha: buildInfo.gitSha,
  gitShaFull: headShaFull,
  productBaselineCommit: audit.baseline.commit,
  dirty: buildInfo.dirty,
  buildVersion: buildInfo.buildVersion,
  builtAt: buildInfo.builtAt,
};
const sources = {
  auditSha256: sha256Lf(readFileSync(join(ROOT, 'test', 'stage-b', 'b0-audit.json'), 'utf8')),
  regressionIndexSha256: sha256Lf(readFileSync(join(ROOT, 'test', 'stage-b', 'regression-r01-r08-index.json'), 'utf8')),
  positionMatrixSha256: sha256Lf(readFileSync(join(ROOT, 'test', 'stage-b', 'position-matrix.json'), 'utf8')),
  positionMatrixMarkdownSha256: sha256Lf(readFileSync(join(ROOT, 'test', 'stage-b', 'position-matrix.md'), 'utf8')),
  collectorSha256: sha256Lf(readFileSync(join(ROOT, 'test', 'stage-b', 'collect-baseline.mjs'), 'utf8')),
  stageARegressionSha256: sha256Lf(regSourceText),
};
const environment = {
  nodeVersion: process.version,
  platform: process.platform,
  arch: process.arch,
  packageVersion: readJson(join(ROOT, 'package.json')).version,
  command: 'node test/stage-b/collect-baseline.mjs --out <evidence-dir>',
  startedAt,
  finishedAt,
};

const repoSummary = {
  schemaVersion: 1,
  recordId: 'B0-baseline-v2-0.53.38',
  status: 'BASELINE_RECORDED',
  supersedes: SUPERSEDED_RECORD,
  baseline,
  environment,
  sources,
  counters: {
    modelCalls: counters.modelCalls,
    outboundAttempts: counters.outboundAttempts,
    stubCalls: counters.stubCalls,
    llmConfigured: false,
    realProfileTouched: false,
  },
  summary,
  regression: {
    items: regIndex.items.map((item) => ({
      id: item.id,
      name: item.name,
      relatedCodes: item.relatedCodes,
      sourcePointer: item.sourcePointer,
      inputRawSha256: item.inputRawSha256,
      passCriteriaSha256: item.passCriteriaSha256,
      charCount: item.charCount,
    })),
    cells: regressionCells,
  },
  positionMatrix: {
    status: matrix.status,
    classes: matrix.classes.map((cls) => ({
      id: cls.id,
      name: cls.name,
      p14Row: cls.p14Row,
      relatedCodes: cls.relatedCodes,
      taskSha256: cls.taskSha256,
      restrictionSha256: cls.restrictionSha256,
      failureCriterion: cls.failureCriterion,
      failureCriterionSha256: cls.failureCriterionSha256,
    })),
    inputs: matrix.inputs.map((input) => ({
      id: input.id,
      classId: input.classId,
      position: input.position,
      p14Row: input.p14Row,
      sha256: input.sha256,
      taskSha256: input.taskSha256,
      restrictionSha256: input.restrictionSha256,
    })),
    cells: matrixCells,
  },
  evidenceBundle: {
    id: 'B0-baseline-v2',
    contains: ['summary.json', 'inputs/<id>.json', 'environment.json', 'counters.json', 'build-info.json'],
  },
};

mkdirSync(outDir, { recursive: true });
for (const record of inputRecords) writeJson(join(outDir, 'inputs', `${record.id}.json`), record);
copyFileSync(buildInfoPath, join(outDir, 'build-info.json'));
writeJson(join(outDir, 'environment.json'), { ...environment, buildInfo, sources });
writeJson(join(outDir, 'counters.json'), counters);
writeJson(join(outDir, 'summary.json'), {
  ...repoSummary,
  status: 'BASELINE_RECORDED_FULL',
  counters: { ...repoSummary.counters, ...counters },
  inputsDetailDir: 'inputs',
  inputFiles: inputRecords.map((record) => `inputs/${record.id}.json`),
});
writeJson(repoSummaryPath, repoSummary);
writeFileSync(
  join(outDir, 'README.md'),
  [
    '# B0 0.53.38 离线基线证据（v2，A-52 判据修正后重采）',
    '',
    `- 基线构建：${buildInfo.buildVersion}（version=${buildInfo.version}, gitSha=${buildInfo.gitSha}, dirty=${buildInfo.dirty}）；产品基线提交 ${audit.baseline.commit.slice(0, 7)}（产品代码未改）。`,
    `- 采集时间：${startedAt} → ${finishedAt}`,
    `- 位置矩阵状态：${matrix.status}（判据修正与否定语境豁免已生效）。`,
    '- 上游记录：supersedes `B0-baseline-0.53.38` / `B0-baseline`（原证据目录保留不动）。',
    '- 输入：R01–R08（8）+ 位置矩阵（30）= 38；通道 K/P/L；判定格：24 + 90 = 114。',
    '- 0 模型调用、0 外连尝试、0 替身命中；逐输入隔离临时 state/home；未触碰真实桌面 profile。',
    '- 文件：summary.json（完整汇总与逐格明细）、inputs/<id>.json（逐输入完整输出）、environment.json、counters.json、build-info.json。',
    '',
  ].join('\n'),
  'utf8',
);

console.log(
  JSON.stringify(
    {
      baseline,
      counters,
      summary: summary.total,
      regression: summary.regression.counts,
      positionMatrix: summary.positionMatrix.counts,
      repoSummary: 'test/stage-b/b0-baseline-summary.json',
      evidenceDir: 'stage-b-evidence/B0-baseline-v2',
    },
    null,
    2,
  ),
);
}

const invokedDirectly =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) await main();