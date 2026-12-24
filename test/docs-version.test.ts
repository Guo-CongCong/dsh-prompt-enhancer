import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// dist/test/docs-version.test.js → 仓库根；装进 node_modules 时同样指向包根
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

const SEMVER = /^\d+\.\d+\.\d+$/;

type Category = 'tgz' | 'buildVersion' | 'current' | 'title';

interface DocVersions {
  tgz: string[];
  buildVersion: string[];
  current: string[];
  title: string[];
}

function read(rel: string): string {
  return readFileSync(join(ROOT, rel), 'utf8');
}

function expectedVersion(): string {
  const pkg = JSON.parse(read('package.json')) as { version?: unknown };
  const version = typeof pkg.version === 'string' ? pkg.version.trim() : '';
  assert.ok(SEMVER.test(version), `package.json.version 不是 x.y.z：${String(pkg.version)}`);
  return version;
}

/**
 * 历史行不进断言：版本日志（`- **0.` 开头）、标了作废的行、以及写死
 * 「继承 0.53.30」的继承说明。除此之外，文档里出现的版本串必须都等于当前版本。
 */
function isHistoryLine(line: string): boolean {
  const text = line.trim();
  if (text.startsWith('- **0.')) return true;
  if (text.includes('作废')) return true;
  if (text.includes('继承 0.53.30')) return true;
  return false;
}

/** 四类抽取共用这一个函数；反向验证也复用它，避免两套解析各说各话 */
function extractDocVersions(text: string): DocVersions {
  const found: DocVersions = { tgz: [], buildVersion: [], current: [], title: [] };
  for (const line of text.split(/\r?\n/)) {
    if (isHistoryLine(line)) continue;

    // (a) 包文件名 dsh-prompt-enhancer-<x.y.z>.tgz
    for (const m of line.matchAll(/dsh-prompt-enhancer-(\d+\.\d+\.\d+)\.tgz/g)) found.tgz.push(m[1]);

    // (b) 含 buildVersion 的行里的 <x.y.z>+<sha>
    if (line.includes('buildVersion')) {
      for (const m of line.matchAll(/(\d+\.\d+\.\d+)\+/g)) found.buildVersion.push(m[1]);
    }

    // (c) 「当前版本」「版本应为」行里的版本号
    if (line.includes('当前版本') || line.includes('版本应为')) {
      for (const m of line.matchAll(/(\d+\.\d+\.\d+)/g)) found.current.push(m[1]);
    }

    // (d) 一级标题里的 dsh-prompt-enhancer <x.y.z>
    if (/^#[^#]/.test(line)) {
      for (const m of line.matchAll(/dsh-prompt-enhancer\s+(\d+\.\d+\.\d+)/g)) found.title.push(m[1]);
    }
  }
  return found;
}

/**
 * 每类先查命中数下限（防止正则写错后空跑通过），再逐个做相等断言。
 * 任一类低于下限或出现非当前版本即抛错。
 */
function assertDocVersions(text: string, expected: string, min: Record<Category, number>, label: string): DocVersions {
  const found = extractDocVersions(text);
  for (const category of ['tgz', 'buildVersion', 'current', 'title'] as Category[]) {
    const values = found[category];
    assert.ok(
      values.length >= min[category],
      `${label}: ${category} 只命中 ${values.length} 处，少于下限 ${min[category]}`,
    );
    for (const value of values) {
      assert.equal(value, expected, `${label}: ${category} 出现 ${value}，期望 ${expected}`);
    }
  }
  return found;
}

test('README 版本串与 package.json 一致（tgz≥2、buildVersion≥2、当前版本≥1）', () => {
  const version = expectedVersion();
  const found = assertDocVersions(read('README.md'), version, { tgz: 2, buildVersion: 2, current: 1, title: 0 }, 'README.md');
  assert.ok(found.tgz.includes(version));
});

test('INSTALL 版本串与 package.json 一致（tgz≥2、buildVersion≥1、版本应为≥1、标题≥1）', () => {
  const version = expectedVersion();
  const found = assertDocVersions(
    read('INSTALL.md'),
    version,
    { tgz: 2, buildVersion: 1, current: 1, title: 1 },
    'INSTALL.md',
  );
  assert.ok(found.title.includes(version), 'INSTALL 标题没写当前版本');
});

test('README 与 INSTALL 的安装命令逐字一致', () => {
  const pick = (text: string, prefix: string): string[] =>
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith(prefix));
  for (const prefix of ['tar -xzf dsh-prompt-enhancer-', 'node package/scripts/install-desktop.mjs ']) {
    const readme = pick(read('README.md'), prefix);
    const install = pick(read('INSTALL.md'), prefix);
    assert.ok(readme.length >= 1, `README 缺少 ${prefix} 命令`);
    assert.ok(install.length >= 1, `INSTALL 缺少 ${prefix} 命令`);
    assert.deepEqual(readme, install, `两个文档的 ${prefix} 命令不一致`);
  }
});

test('README/INSTALL 除历史行外不含 0.53.31/0.53.32 旧版本串', () => {
  const version = expectedVersion();
  for (const rel of ['README.md', 'INSTALL.md']) {
    const stale = read(rel)
      .split(/\r?\n/)
      .filter((line) => !isHistoryLine(line))
      .filter((line) => /0\.53\.3[12]/.test(line));
    assert.deepEqual(stale, [], `${rel} 仍有旧版本串：\n${stale.join('\n')}`);
  }
  assert.notEqual(version, '0.53.31');
  assert.notEqual(version, '0.53.32');
});

test('反向验证：安装命令版本改回 0.53.33 时必须报错（临时文件，不动工作树）', () => {
  const version = expectedVersion();
  const targetVersion = '0.53.33';
  assert.notEqual(version, targetVersion);
  const original = read('README.md');
  const sourcePattern = new RegExp(`dsh-prompt-enhancer-${version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.tgz`, 'g');
  const tampered = original.replace(sourcePattern, `dsh-prompt-enhancer-${targetVersion}.tgz`);
  assert.notEqual(tampered, original, '反向验证没生效：README 里没找到待篡改的安装命令');

  const dir = mkdtempSync(join(tmpdir(), 'pe-docs-version-'));
  try {
    const file = join(dir, 'README.tampered.md');
    writeFileSync(file, tampered, 'utf8');
    assert.throws(
      () => assertDocVersions(readFileSync(file, 'utf8'), version, { tgz: 2, buildVersion: 2, current: 1, title: 0 }, 'README.tampered.md'),
      new RegExp(`出现 ${targetVersion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}，期望`),
    );
    // 同一份内容只要不篡改就必须通过，证明上面的抛错来自版本串而不是解析器本身
    assertDocVersions(original, version, { tgz: 2, buildVersion: 2, current: 1, title: 0 }, 'README.md');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});