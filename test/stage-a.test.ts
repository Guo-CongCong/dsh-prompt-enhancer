import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION } from '../src/version.js';

/**
 * 阶段 A 第一轮（0.53.37）证据夹具的自动化校验：
 * - A01：封存基线记录与环境事实（源提交、锁文件摘要、tgz 摘要、OS/Node、宿主版本、源码构建 vs 发行安装分开、同号重发声明）；
 * - A02：断网留证的计数（legit 0 外连 / 替身 4 次；attack 8 次被拦并记账；leak 非零退出）；
 * - A04：R01–R08 夹具结构（R01 保持 PDF p13 原文 88 字符；R02–R08 按用户 2026-12-23 授权重新制定并登记变更，8/8 READY；K/P/L 离线观察留档齐全）。
 *
 * 注意：这些断言只校验已提交的留证与夹具（不依赖本机 tgz / 桌面 profile / git 状态，CI 环境也能跑）。
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const STAGE_A = join(ROOT, 'test', 'stage-a');
const EVIDENCE = join(STAGE_A, 'evidence');
const BASELINE = join(STAGE_A, 'baseline');

function normalizeLf(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

function utf8Size(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function sha256Upper(text: string): string {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex').toUpperCase();
}

/**
 * 锁文件内容校验：先把实际文本归一为 LF 再计算 size/SHA256。
 * A01 基线记录不可改；其中 package.json 记录为 LF 形式，package-lock.json 记录为
 * Windows 检出时的 CRLF 形式（1627 B / 8EFA…）。因此允许记录匹配归一 LF 或其 CRLF
 * 等价形式，但内容任一字节目变化都会导致两种摘要同时变化而失败。
 */
function assertLockfileMatches(
  record: { size: number; sha256: string },
  textLf: string,
  label: string,
): void {
  const lfSize = utf8Size(textLf);
  const lfSha = sha256Upper(textLf);
  const crlf = textLf.replace(/\n/g, '\r\n');
  const crlfSize = utf8Size(crlf);
  const crlfSha = sha256Upper(crlf);
  const matchesLf = record.size === lfSize && record.sha256 === lfSha;
  const matchesCrlf = record.size === crlfSize && record.sha256 === crlfSha;
  assert.ok(
    matchesLf || matchesCrlf,
    `${label} 锁文件内容与 A01 基线不一致：记录 ${record.size}/${record.sha256}，归一 LF ${lfSize}/${lfSha}，CRLF 等价 ${crlfSize}/${crlfSha}`,
  );
}

interface A01Record {
  schemaVersion: number;
  recordId: string;
  status: string;
  base: { tag: string; commit: string; shortCommit: string; tree: string; version: string };
  resealedSameVersionNotice: {
    occurred: boolean;
    supersededCommit: string;
    supersededTgz: { size: number; sha256: string };
    currentCommit: string;
    currentTgz: { size: number; sha256: string };
  };
  lockfile: {
    packageJson: { size: number; sha256: string; version: string };
    packageLock: { size: number; sha256: string };
  };
  artifact: {
    tgzName: string;
    size: number;
    sha256: string;
    fileCount: number;
    buildInfo: { version: string; gitSha: string; dirty: boolean; buildVersion: string };
    release: { assetSize: number; assetDigest: string; ciRunId: number; ciConclusion: string };
  };
  environment: {
    os: { version: string; build: string; ubr: number };
    node: { version: string };
    npm: string;
  };
  dshHost: { fileVersion: string; uninstallRegistry: { displayVersion: string } };
  sourceBuild: { kind: string; buildVersion: string; dirty: boolean };
  releaseInstall: {
    kind: string;
    installedBuildInfo: { buildVersion: string; dirty: boolean };
    vendorTgz: { size: number; sha256: string };
  };
  residueCleanup: { finding: string; action: string };
}

interface A04Item {
  id: string;
  name: string;
  status: string;
  input: {
    status: string;
    raw: string | null;
    charCount: number | null;
    source: string | null;
    verbatim: boolean;
    origin?: string;
    fixedForRegression?: boolean;
    changeRecord?: string;
    missing?: string;
  };
  passCriteria: string;
  expectations: { mustKeep: string[]; mustNot: string[] };
  observations: Record<'K' | 'P' | 'L', { independentExpectation: string; rawTextStatus: string; rawTextRef: string | null }>;
  blocker: string | null;
}

interface A04ChangeRecord {
  changeId: string;
  date: string;
  authorizedBy: string;
  authorization: string;
  originalRawStatus: string;
  redefinedIds: string[];
  note: string;
}

interface A04Observation {
  schemaVersion: number;
  recordId: string;
  capturedAt: string;
  version: string;
  baseCommit: string;
  note: string;
  input: string;
  K: { result: { kind: string; text: string } };
  PL: {
    P: { ok: boolean; provider: string; sourceText: string; composedText: string };
    L: { ok: boolean; provider: string; text: string };
  };
  guard: {
    summary: { outboundAttempts: number; stubCalls: number };
    outboundAttempts: unknown[];
  };
}

const R01_RAW =
  '请分析美国站近30天的亚马逊广告报表，按活动分组，列出 CPC、CTR、ACOS 和转化率，找出高花费无订单的关键词并给出操作建议。每个活动日预算不超过5美元，不得暂停清仓款。';

const R02_R08_FIXED: Record<string, { raw: string; charCount: number }> = {
  R02: {
    raw: '请分析美国站广告后台的数据，按花费从高到低排序，列出高花费活动并给出优化建议。只做分析，不改价，也不要开发后台或设计数据库。',
    charCount: 62,
  },
  R03: {
    raw: '请把下面这句话翻译成英文：很抱歉，您的订单会延迟两天送达。只做翻译，不要改写或补充原文没有的信息。',
    charCount: 49,
  },
  R04: {
    raw: '请给买家写一封英文邮件，说明本次只能部分退款，不承诺补发；退款比例先不写，直接成文，不要再问写给谁。',
    charCount: 50,
  },
  R05: {
    raw: '请分析美国站最近 7 天的广告表现，按活动分组，并按优先级列出优化项。我还没有上传报告，先告诉我需要补充哪些报告。',
    charCount: 57,
  },
  R06: {
    raw: '请把这份销售明细整理成表格，按顺序保留日期、SKU、销售额、订单量、利润这五列。利润的计算口径还没有，先标待定。',
    charCount: 56,
  },
  R07: {
    raw: '请用 Python 读取这个 CSV 文件，保留表头，并对数据去重。',
    charCount: 34,
  },
  R08: {
    raw: '请给买家写一封英文邮件，为订单延迟两天致歉，全文最多 80 个英文单词，直接成文，不要附示例。',
    charCount: 47,
  },
};

function resolveObservationRef(ref: string): unknown {
  const hashIndex = ref.indexOf('#');
  assert.ok(hashIndex > 0, `留档引用缺少 JSON 路径：#${ref}`);
  const file = ref.slice(0, hashIndex);
  const pointer = ref.slice(hashIndex + 1);
  assert.ok(existsSync(join(EVIDENCE, file)), `留档文件不存在：${file}`);
  const parsed: unknown = JSON.parse(readFileSync(join(EVIDENCE, file), 'utf8'));
  let current: unknown = parsed;
  for (const segment of pointer.split('.')) {
    assert.ok(
      current !== null && typeof current === 'object' && segment in current,
      `留档引用路径不存在：${ref}`,
    );
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

test('A01 留证：基线与现场实测记录自洽，且包摘要与仓库锁文件一致', () => {
  const record = JSON.parse(readFileSync(join(STAGE_A, 'A01-baseline.json'), 'utf8')) as A01Record;
  assert.equal(record.schemaVersion, 1);
  assert.equal(record.recordId, 'A01');
  assert.equal(record.status, 'PASS');
  assert.equal(record.base.tag, 'v0.53.37');
  assert.equal(record.base.version, '0.53.37');
  assert.match(record.base.commit, /^[0-9a-f]{40}$/);
  assert.match(record.base.tree, /^[0-9a-f]{40}$/);
  assert.equal(record.base.shortCommit, record.base.commit.slice(0, 7));

  // 同号重发：旧 d432705 / 446,005 B 已作废，不追溯；当前以 2624b0d / 451,618 B 为准
  assert.equal(record.resealedSameVersionNotice.occurred, true);
  assert.equal(record.resealedSameVersionNotice.supersededCommit, 'd432705e43d1db1fb5367a7076ba5932291691d7');
  assert.equal(record.resealedSameVersionNotice.supersededTgz.size, 446005);
  assert.equal(record.resealedSameVersionNotice.supersededTgz.sha256.length, 64);
  assert.equal(record.resealedSameVersionNotice.currentCommit, record.base.commit);
  assert.equal(record.resealedSameVersionNotice.currentTgz.size, 451618);
  assert.equal(record.resealedSameVersionNotice.currentTgz.sha256, record.artifact.sha256);

  // 0.53.38 门禁：A01 原记录不改；先用冻结的 0.53.37 基线夹具校验原摘要，再校验当前仓库仅版本字段变化
  const pkgPath = join(ROOT, 'package.json');
  const lockPath = join(ROOT, 'package-lock.json');
  const baselineMeta = JSON.parse(readFileSync(join(BASELINE, 'meta.json'), 'utf8')) as {
    sourceCommit: string;
    sourceVersion: string;
    normalization: string;
    files: Record<'package.json' | 'package-lock.json', { size: number; sha256: string }>;
  };
  assert.equal(baselineMeta.sourceCommit, '69e4e9703615864f9daefc125047bd7b090045fa');
  assert.equal(baselineMeta.sourceVersion, '0.53.37');
  assert.match(baselineMeta.normalization, /LF/);
  const baselinePkgLf = normalizeLf(readFileSync(join(BASELINE, 'package.json'), 'utf8'));
  const baselineLockLf = normalizeLf(readFileSync(join(BASELINE, 'package-lock.json'), 'utf8'));
  assert.equal(utf8Size(baselinePkgLf), baselineMeta.files['package.json'].size);
  assert.equal(sha256Upper(baselinePkgLf), baselineMeta.files['package.json'].sha256);
  assert.equal(utf8Size(baselineLockLf), baselineMeta.files['package-lock.json'].size);
  assert.equal(sha256Upper(baselineLockLf), baselineMeta.files['package-lock.json'].sha256);
  assertLockfileMatches(record.lockfile.packageJson, baselinePkgLf, 'baseline/package.json');
  assertLockfileMatches(record.lockfile.packageLock, baselineLockLf, 'baseline/package-lock.json');
  assert.equal(record.lockfile.packageJson.version, '0.53.37');

  const pkgCurrentLf = normalizeLf(readFileSync(pkgPath, 'utf8'));
  const lockCurrentLf = normalizeLf(readFileSync(lockPath, 'utf8'));
  const pkgVersionOccurrences = pkgCurrentLf.split(VERSION).length - 1;
  const lockVersionOccurrences = lockCurrentLf.split(VERSION).length - 1;
  assert.equal(pkgVersionOccurrences, 1, `package.json 中 ${VERSION} 必须恰出现 1 次（仅版本字段）`);
  assert.equal(lockVersionOccurrences, 2, `package-lock.json 中 ${VERSION} 必须恰出现 2 次（顶层与 packages[""]）`);
  const pkgRestoredLf = pkgCurrentLf.replace(new RegExp(VERSION.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), '0.53.37');
  const lockRestoredLf = lockCurrentLf.replace(new RegExp(VERSION.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), '0.53.37');
  assert.equal(pkgRestoredLf, baselinePkgLf, 'package.json 除版本字段外不得偏离 0.53.37 基线');
  assert.equal(lockRestoredLf, baselineLockLf, 'package-lock.json 除两处版本字段外不得偏离 0.53.37 基线');
  const pkgCurrent = JSON.parse(pkgCurrentLf) as { version: string };
  const lockCurrent = JSON.parse(lockCurrentLf) as { version: string; packages: Record<string, { version?: string }> };
  assert.equal(pkgCurrent.version, VERSION);
  assert.equal(lockCurrent.version, VERSION);
  assert.equal(lockCurrent.packages['']?.version, VERSION);

  // 制品与构建指纹
  assert.equal(record.artifact.tgzName, 'dsh-prompt-enhancer-0.53.37.tgz');
  assert.equal(record.artifact.size, 451618);
  assert.equal(record.artifact.sha256, 'C600DE2B085B2428BC84CB5A5A96703D78FAEC0A47E68811094DBA2DC8A44935');
  assert.equal(record.artifact.fileCount, 149);
  assert.equal(record.artifact.buildInfo.buildVersion, '0.53.37+2624b0d');
  assert.equal(record.artifact.buildInfo.dirty, false);
  assert.equal(record.artifact.release.assetSize, record.artifact.size);
  assert.equal(record.artifact.release.assetDigest, `sha256:${record.artifact.sha256.toLowerCase()}`);
  assert.equal(record.artifact.release.ciRunId, 50749416205);
  assert.equal(record.artifact.release.ciConclusion, 'success');

  // 现场环境与答疑快照不同：以实测为准（宿主 0.3.0-rc.4，不是 0.2.x）
  assert.equal(record.environment.node.version, 'v22.23.2');
  assert.equal(record.environment.npm, '10.9.8');
  assert.equal(record.environment.os.version, '10.0.22631');
  assert.equal(record.environment.os.build, '22631');
  assert.equal(record.environment.os.ubr, 4602);
  assert.equal(record.dshHost.fileVersion, '0.3.0-rc.4');
  assert.equal(record.dshHost.uninstallRegistry.displayVersion, '0.3.0-rc.4');

  // 源码构建与发行安装分开登记，且同源同指纹
  assert.notEqual(record.sourceBuild.kind, record.releaseInstall.kind);
  assert.equal(record.sourceBuild.buildVersion, '0.53.37+2624b0d');
  assert.equal(record.sourceBuild.dirty, false);
  assert.equal(record.releaseInstall.installedBuildInfo.buildVersion, '0.53.37+2624b0d');
  assert.equal(record.releaseInstall.installedBuildInfo.dirty, false);
  assert.equal(record.releaseInstall.vendorTgz.size, record.artifact.size);
  assert.equal(record.releaseInstall.vendorTgz.sha256, record.artifact.sha256);

  assert.ok(record.residueCleanup.finding.includes('149'), '残留 package/ 应记录 149 文件');
  assert.ok(record.residueCleanup.action.length > 0);
});

test('A01 锁文件校验：CRLF 归一后尺寸与 SHA256 一致，单字节改动仍导致摘要不同', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'pe-stage-a-crlf-'));
  try {
    const contentLf = '{\n  "version": "0.53.37"\n}\n';
    const lfFile = join(tempDir, 'lock-lf.json');
    const crlfFile = join(tempDir, 'lock-crlf.json');
    writeFileSync(lfFile, contentLf, 'utf8');
    writeFileSync(crlfFile, contentLf.replace(/\n/g, '\r\n'), 'utf8');

    const lfNormalized = normalizeLf(readFileSync(lfFile, 'utf8'));
    const crlfNormalized = normalizeLf(readFileSync(crlfFile, 'utf8'));
    assert.equal(utf8Size(crlfNormalized), utf8Size(lfNormalized), '归一后尺寸应一致');
    assert.equal(sha256Upper(crlfNormalized), sha256Upper(lfNormalized), '归一后 SHA256 应一致');
    assert.notEqual(readFileSync(crlfFile).length, readFileSync(lfFile).length, '原始文件的换行字节应不同');

    const mutatedFile = join(tempDir, 'lock-lf-mutated.json');
    const mutatedBytes = Buffer.from(readFileSync(lfFile));
    const digitIndex = mutatedBytes.indexOf('0'.charCodeAt(0));
    assert.ok(digitIndex >= 0);
    mutatedBytes[digitIndex] = '1'.charCodeAt(0);
    writeFileSync(mutatedFile, mutatedBytes);
    const mutatedNormalized = normalizeLf(readFileSync(mutatedFile, 'utf8'));
    assert.notEqual(sha256Upper(mutatedNormalized), sha256Upper(lfNormalized), '单字节内容改动必须导致 SHA256 不同');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('A02 留证：legit 0 外连 / 替身 4 次，attack 8 类全拦且外连记账 8 次，leak 非零退出', () => {
  const legit = JSON.parse(readFileSync(join(EVIDENCE, 'A02-legit.json'), 'utf8')) as {
    ok: boolean;
    clean: boolean;
    failures: string[];
    summary: { stubCalls: number; stubCallsByRule: Record<string, number>; outboundAttempts: number };
    ledger: { outboundAttempts: unknown[]; stubCalls: unknown[] };
    rewrite: { provider: string; text: string };
    stream: { deltaText: string; doneText: string };
    health: { entry: { status: string; cooling: boolean } };
    healthFile: { exists: boolean; status: string };
  };
  assert.equal(legit.ok, true);
  assert.equal(legit.clean, true);
  assert.deepEqual(legit.failures, []);
  assert.equal(legit.summary.outboundAttempts, 0);
  assert.equal(legit.summary.stubCalls, 4);
  assert.deepEqual(legit.summary.stubCallsByRule, { 'models-list': 2, 'chat-completions': 1, 'chat-stream': 1 });
  assert.equal(legit.ledger.outboundAttempts.length, 0);
  assert.equal(legit.ledger.stubCalls.length, 4);
  assert.equal(legit.rewrite.provider, 'profile');
  assert.equal(legit.stream.deltaText, legit.stream.doneText);
  assert.equal(legit.health.entry.status, 'ok');
  assert.equal(legit.health.entry.cooling, false);
  assert.equal(legit.healthFile.exists, true);
  assert.equal(legit.healthFile.status, 'ok');

  const attack = JSON.parse(readFileSync(join(EVIDENCE, 'A02-attack.json'), 'utf8')) as {
    ok: boolean;
    failures: string[];
    attacks: Array<{ api: string; blocked: boolean; code: string }>;
    summary: { outboundAttempts: number; stubCalls: number };
    assertCleanThrew: boolean;
    assertCleanCode: string;
    ledger: { outboundAttempts: unknown[] };
  };
  assert.equal(attack.ok, true);
  assert.deepEqual(attack.failures, []);
  assert.equal(attack.attacks.length, 8);
  for (const item of attack.attacks) {
    assert.equal(item.blocked, true, `${item.api} 应被拦截`);
    assert.equal(item.code, 'ESEC_OFFLINE_BLOCKED');
  }
  assert.equal(attack.summary.outboundAttempts, 8);
  assert.equal(attack.summary.stubCalls, 0);
  assert.equal(attack.ledger.outboundAttempts.length, 8);
  assert.equal(attack.assertCleanThrew, true);
  assert.equal(attack.assertCleanCode, 'ESEC_OFFLINE_BLOCKED');

  const leak = readFileSync(join(EVIDENCE, 'A02-leak.txt'), 'utf8');
  assert.ok(leak.includes('exit_code=1'), 'leak 场景应记录非零退出码');
  assert.ok(leak.includes('ESEC_OFFLINE_BLOCKED'));
  assert.ok(leak.includes('offline guard blocked fetch'));
});

test('A04 夹具：R01 原文不变，R02–R08 重新制定登记并留档 8 题 K/P/L 离线观察', () => {
  const record = JSON.parse(readFileSync(join(STAGE_A, 'regression-r01-r08.json'), 'utf8')) as {
    schemaVersion: number;
    recordId: string;
    status: string;
    statusDetail: string;
    baseline: { version: string; commit: string };
    blockerSummary: {
      missingRawInputIds: string[];
      neededFrom?: string;
      rule?: string;
      resolution?: string;
    };
    changeRecord: A04ChangeRecord;
    items: A04Item[];
  };
  assert.equal(record.schemaVersion, 1);
  assert.equal(record.recordId, 'A04');
  assert.equal(record.status, 'PASS');
  assert.equal(
    record.statusDetail,
    'R01 为 PDF p13 原文；R02–R08 按用户 2026-12-23 授权重新制定并登记变更，非历史原文；8/8 READY',
  );
  assert.equal(record.baseline.version, '0.53.37');
  assert.equal(record.baseline.commit, '2624b0d048a0b938750ff68bbd3efac08bd23a8d');

  assert.deepEqual(
    record.items.map((item) => item.id),
    ['R01', 'R02', 'R03', 'R04', 'R05', 'R06', 'R07', 'R08'],
  );

  // 顶层旧阻断口径已清理，并登记 A04 授权重定义变更
  assert.deepEqual(record.blockerSummary.missingRawInputIds, []);
  assert.ok(record.blockerSummary.resolution, 'blockerSummary 应包含 resolution 说明');
  assert.ok(record.blockerSummary.resolution!.includes('2026-12-23'));
  assert.ok(record.blockerSummary.resolution!.includes('A04-CHANGE-2026-12-23'));
  assert.ok(!/缺失|禁止编造/.test(record.statusDetail), 'statusDetail 不应保留旧阻断口径');
  assert.ok(
    !/缺失|禁止编造/.test(JSON.stringify(record.blockerSummary)),
    'blockerSummary 不应保留旧阻断口径',
  );

  const change = record.changeRecord;
  assert.equal(change.changeId, 'A04-CHANGE-2026-12-23');
  assert.equal(change.date, '2026-12-23');
  assert.equal(change.authorizedBy, '用户');
  assert.equal(change.authorization, '原始正文确实已经丢失，允许重新制定 R02–R08 输入并登记变更');
  assert.equal(change.originalRawStatus, 'LOST');
  assert.deepEqual(change.redefinedIds, ['R02', 'R03', 'R04', 'R05', 'R06', 'R07', 'R08']);
  assert.equal(new Set(change.redefinedIds).size, change.redefinedIds.length, 'redefinedIds 不得重复');
  assert.ok(change.note.includes('非历史原文'));
  assert.ok(change.note.includes('R01'));
  assert.ok(change.note.includes('阶段 A 固定回归'));

  const r01 = record.items[0]!;
  assert.equal(r01.status, 'READY');
  assert.equal(r01.input.status, 'READY');
  assert.equal(r01.input.raw, R01_RAW);
  assert.equal(r01.input.raw!.length, 88);
  assert.equal(r01.input.charCount, 88);
  assert.equal(r01.input.verbatim, true);
  assert.equal(r01.input.source, 'PDF p13「R01 原始输入 · 88 个字符」');
  assert.equal(r01.input.origin, undefined);
  assert.equal(r01.blocker, null);
  assert.ok(r01.passCriteria.includes('清仓款禁停'));
  assert.ok(r01.passCriteria.includes('每活动每天最多 5 美元'));
  assert.ok(r01.expectations.mustKeep.length >= 6);
  assert.ok(r01.expectations.mustNot.length >= 4);

  // R02–R08：按用户 2026-12-23 授权重新制定，非历史原文，全部 READY
  for (const item of record.items.slice(1)) {
    const fixed = R02_R08_FIXED[item.id];
    assert.ok(fixed, `${item.id} 应有固定文本定义`);
    assert.equal(item.status, 'READY', `${item.id} 应为 READY`);
    assert.equal(item.input.status, 'READY');
    assert.equal(item.input.raw, fixed.raw, `${item.id} 固定文本不得改字`);
    assert.equal(item.input.raw!.length, fixed.charCount, `${item.id} 字符数应与登记一致`);
    assert.equal(item.input.charCount, fixed.charCount);
    assert.equal(item.input.source, '用户 2026-12-23 授权重新制定（非历史原文）');
    assert.equal(item.input.verbatim, false);
    assert.equal(item.input.origin, 'redefined');
    assert.equal(item.input.fixedForRegression, true);
    assert.equal(item.input.changeRecord, change.changeId);
    assert.ok(!('missing' in item.input), `${item.id} 不应保留旧 missing 阻断字段`);
    assert.equal(item.blocker, null);
    assert.ok(item.passCriteria.length > 0);
    assert.ok(item.expectations.mustKeep.length > 0);
    assert.ok(item.expectations.mustNot.length > 0);
  }

  // 8 题 observations 引用与对应留档文件全部可解析
  for (const item of record.items) {
    const observationFile = `A04-${item.id}-KPL-observation.json`;
    const observationPath = join(EVIDENCE, observationFile);
    assert.ok(existsSync(observationPath), `${item.id} 离线 K/P/L 观察留档应存在`);
    const observation = JSON.parse(readFileSync(observationPath, 'utf8')) as A04Observation;
    assert.equal(observation.schemaVersion, 1);
    assert.equal(observation.recordId, `A04-${item.id}-KPL-observation`);
    assert.equal(observation.version, '0.53.37');
    assert.equal(observation.baseCommit, '2624b0d048a0b938750ff68bbd3efac08bd23a8d');
    assert.ok(observation.note.includes('不是独立预期'));
    assert.ok(observation.note.includes('不得用于更新正确答案'));
    assert.equal(observation.input, item.input.raw);
    assert.equal(observation.guard.summary.outboundAttempts, 0, `${item.id} 观察应 0 外连`);
    assert.equal(observation.guard.summary.stubCalls, 0, `${item.id} 观察不应命中模型替身`);
    assert.equal(observation.guard.outboundAttempts.length, 0);
    assert.ok(observation.K.result.text.length > 0, `${item.id} K 正文应非空`);
    assert.equal(observation.PL.P.ok, true);
    assert.ok(observation.PL.P.composedText.length > 0, `${item.id} P composedText 应非空`);
    assert.equal(observation.PL.P.sourceText, item.input.raw);
    assert.equal(observation.PL.L.ok, true);
    assert.equal(observation.PL.L.provider, 'local-template', `${item.id} L 来源应为 local-template`);
    assert.ok(observation.PL.L.text.length > 0, `${item.id} L 正文应非空`);

    for (const key of ['K', 'P', 'L'] as const) {
      const entry = item.observations[key];
      assert.equal(entry.rawTextStatus, 'CAPTURED_OFFLINE_BASELINE', `${item.id} ${key} 应已留档`);
      assert.ok(entry.rawTextRef, `${item.id} ${key} 应有 rawTextRef`);
      assert.ok(
        entry.rawTextRef!.startsWith(`${observationFile}#`),
        `${item.id} ${key} rawTextRef 应指向本题留档文件`,
      );
      const resolved = resolveObservationRef(entry.rawTextRef!);
      assert.equal(typeof resolved, 'string');
      assert.ok((resolved as string).length > 0, `${item.id} ${key} 引用正文应非空`);
      assert.ok(entry.independentExpectation.length > 0);
    }
  }

  assert.ok(r01.observations.K.rawTextRef!.startsWith('A04-R01-KPL-observation.json#'));
  const observationText = JSON.stringify(record);
  assert.ok(observationText.includes('80 个英文单词'));
  assert.ok(observationText.includes('只做分析，不改价'));

  const doc = readFileSync(join(STAGE_A, 'A04-regression.md'), 'utf8');
  assert.ok(doc.includes('**PASS**'));
  assert.ok(doc.includes('A04-CHANGE-2026-12-23'));
  assert.ok(!doc.includes('BLOCKED'));
  for (const fixed of Object.values(R02_R08_FIXED)) {
    assert.ok(doc.includes(fixed.raw), 'A04-regression.md 应同步逐题固定文本');
  }
});