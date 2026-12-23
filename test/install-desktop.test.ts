import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const INSTALLER_URL = pathToFileURL(join(ROOT, 'scripts', 'install-desktop.mjs')).href;

interface BuildInfo {
  version: string;
  buildVersion: string;
  gitSha: string;
  dirty: boolean;
  [key: string]: unknown;
}

interface Candidate {
  path: string;
  packageJson: { name: string; version: string; [key: string]: unknown };
  buildInfo: BuildInfo;
}

interface RunInstallerOptions {
  cwd: string;
  env: Record<string, string | undefined>;
  stdio: string;
  shell: boolean;
}

type RunInstaller = (cmd: string, args: string[], options: RunInstallerOptions) => void;

interface InstallerModule {
  validateTgz(path: string): unknown;
  installDesktop(options: {
    tgzPath?: string;
    profileDir?: string;
    repoRoot?: string;
    runInstaller?: RunInstaller;
    log?: (line: string) => void;
    error?: (line: string) => void;
    now?: () => number;
  }): { ok: boolean; code: number; backup?: string; installedBy?: string; vendored?: string };
  uninstallDesktop(options: {
    profileDir?: string;
    log?: (line: string) => void;
    error?: (line: string) => void;
    now?: () => number;
  }): { ok: boolean; code: number; backup?: string };
}

const installer = (await import(INSTALLER_URL)) as unknown as InstallerModule;

const OTHER_VENDOR = Buffer.from('a08-other-plugin-vendor-bytes-v1');
const OTHER_LOCK = 'lockfileVersion: 9.0\nimporters:\n  .:\n    dependencies:\n      a08-other-plugin:\n        specifier: file:./vendor/a08-other-plugin-1.0.0.tgz\n';

function collector(): { log: (line: string) => void; error: (line: string) => void; logs: string[]; errors: string[] } {
  const logs: string[] = [];
  const errors: string[] = [];
  return {
    logs,
    errors,
    log: (line: string) => logs.push(line),
    error: (line: string) => errors.push(line),
  };
}

function octalField(value: number, width: number): string {
  return `${value.toString(8).padStart(width - 1, '0')}\0`;
}

function tarHeader(name: string, size: number): Buffer {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, 'utf8');
  header.write(octalField(0o644, 8), 100, 8, 'ascii');
  header.write(octalField(0, 8), 108, 8, 'ascii');
  header.write(octalField(0, 8), 116, 8, 'ascii');
  header.write(octalField(size, 12), 124, 12, 'ascii');
  header.write(octalField(0, 12), 136, 12, 'ascii');
  header.fill(0x20, 148, 156);
  header[156] = 0x30; // regular file
  header.write('ustar', 257, 5, 'ascii');
  header[262] = 0;
  header.write('00', 263, 2, 'ascii');
  let checksum = 0;
  for (let index = 0; index < 512; index += 1) checksum += header[index];
  header.write(checksum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function buildTar(files: Map<string, Buffer>): Buffer {
  const chunks: Buffer[] = [];
  for (const [name, content] of files) {
    assert.ok(Buffer.byteLength(name) <= 100, `test tar name too long: ${name}`);
    chunks.push(tarHeader(name, content.length));
    chunks.push(content);
    const padding = (512 - (content.length % 512)) % 512;
    if (padding > 0) chunks.push(Buffer.alloc(padding, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(chunks);
}

function makeCandidate(
  dir: string,
  fileName: string,
  overrides: { version?: string; name?: string; buildVersion?: string; gitSha?: string; dirty?: boolean } = {},
): Candidate {
  const version = overrides.version ?? '0.53.38';
  const gitSha = overrides.gitSha ?? 'abcdef1';
  const dirty = overrides.dirty ?? false;
  const packageJson = {
    name: overrides.name ?? 'dsh-prompt-enhancer',
    version,
    type: 'module',
    main: './dist/src/entry.js',
  };
  const buildInfo: BuildInfo = {
    schemaVersion: 1,
    version,
    gitSha,
    dirty,
    builtAt: '2026-12-23T00:00:00.000Z',
    buildVersion: overrides.buildVersion ?? `${version}+${gitSha}${dirty ? '-dirty' : ''}`,
  };
  const files = new Map<string, Buffer>();
  files.set('package/package.json', Buffer.from(`${JSON.stringify(packageJson, null, 2)}\n`, 'utf8'));
  files.set('package/dist/build-info.json', Buffer.from(`${JSON.stringify(buildInfo, null, 2)}\n`, 'utf8'));
  files.set('package/dist/src/entry.js', Buffer.from('export default { name: "test" };\n', 'utf8'));
  mkdirSync(dir, { recursive: true });
  const path = join(dir, fileName);
  writeFileSync(path, gzipSync(buildTar(files)));
  return { path, packageJson, buildInfo };
}

function writeInstalled(
  profileDir: string,
  data: {
    packageJson: unknown;
    buildInfo: unknown;
    entryText?: string | null;
  },
): void {
  const installedDir = join(profileDir, 'node_modules', 'dsh-prompt-enhancer');
  mkdirSync(join(installedDir, 'dist', 'src'), { recursive: true });
  writeFileSync(join(installedDir, 'package.json'), `${JSON.stringify(data.packageJson, null, 2)}\n`);
  writeFileSync(join(installedDir, 'dist', 'build-info.json'), `${JSON.stringify(data.buildInfo, null, 2)}\n`);
  const entryPath = join(installedDir, 'dist', 'src', 'entry.js');
  if (data.entryText === null) {
    if (existsSync(entryPath)) rmSync(entryPath, { force: true });
  } else {
    writeFileSync(entryPath, data.entryText ?? 'export default { name: "installed" };\n');
  }
}

interface ProfileSetup {
  profileDir: string;
  manifestPath: string;
  lockPath: string;
  vendorDir: string;
  targetVendorPath: string;
  manifestText: string;
  lockText: string;
}

function setupProfile(
  root: string,
  options: {
    includeCandidate?: boolean;
    vendorCandidateBytes?: Buffer;
    lockText?: string;
    oldInstalled?: { version?: string; buildInfo?: BuildInfo; omitEntry?: boolean };
  } = {},
): ProfileSetup {
  const profileDir = join(root, '.dsh', 'profiles', 'desktop');
  const vendorDir = join(profileDir, 'vendor');
  mkdirSync(vendorDir, { recursive: true });
  mkdirSync(join(profileDir, 'node_modules', 'a08-other-plugin'), { recursive: true });
  writeFileSync(join(vendorDir, 'a08-other-plugin-1.0.0.tgz'), OTHER_VENDOR);
  writeFileSync(
    join(profileDir, 'node_modules', 'a08-other-plugin', 'package.json'),
    `${JSON.stringify({ name: 'a08-other-plugin', version: '1.0.0' }, null, 2)}\n`,
  );
  const targetVendorPath = join(vendorDir, 'dsh-prompt-enhancer-0.53.37.tgz');
  if (options.vendorCandidateBytes) writeFileSync(targetVendorPath, options.vendorCandidateBytes);
  const manifest = {
    name: 'dsh-desktop-profile',
    private: true,
    version: '0.0.0',
    dependencies: {
      'a08-other-plugin': 'file:./vendor/a08-other-plugin-1.0.0.tgz',
    } as Record<string, string>,
    dsh: { profile: { bundles: ['a08-other-plugin'] as string[] } },
  };
  if (options.includeCandidate) {
    manifest.dependencies['dsh-prompt-enhancer'] = `file:${targetVendorPath.replace(/\\/g, '/')}`;
    manifest.dsh.profile.bundles.push('dsh-prompt-enhancer');
  }
  const manifestPath = join(profileDir, 'package.json');
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  writeFileSync(manifestPath, manifestText);
  const lockPath = join(profileDir, 'pnpm-lock.yaml');
  const lockText = options.lockText ?? OTHER_LOCK;
  writeFileSync(lockPath, lockText);
  if (options.oldInstalled) {
    const oldVersion = options.oldInstalled.version ?? '0.53.37';
    const oldBuildInfo: BuildInfo = options.oldInstalled.buildInfo ?? {
      schemaVersion: 1,
      version: oldVersion,
      gitSha: 'eef0b7c',
      dirty: false,
      builtAt: '2026-12-23T00:00:00.000Z',
      buildVersion: `${oldVersion}+eef0b7c`,
    };
    writeInstalled(profileDir, {
      packageJson: { name: 'dsh-prompt-enhancer', version: oldVersion, main: './dist/src/entry.js' },
      buildInfo: oldBuildInfo,
      entryText: options.oldInstalled.omitEntry ? null : 'export default { name: "old" };\n',
    });
  }
  return { profileDir, manifestPath, lockPath, vendorDir, targetVendorPath, manifestText, lockText };
}

function installBackups(profileDir: string): string[] {
  return readdirSync(profileDir)
    .filter((name) => name.startsWith('package.json.bak-install-'))
    .sort();
}

test('安装脚本：非法 tgz 在变更前被拒，不生成备份、不改 manifest/lock/vendor', () => {
  const root = mkdtempSync(join(tmpdir(), 'pe-install-invalid-'));
  try {
    const profile = setupProfile(root);
    const badDir = join(root, 'bad');
    mkdirSync(badDir, { recursive: true });
    const badPath = join(badDir, 'dsh-prompt-enhancer-0.53.38-bad.tgz');
    writeFileSync(badPath, 'not a gzip or tar file');
    const out = collector();
    const result = installer.installDesktop({
      tgzPath: badPath,
      profileDir: profile.profileDir,
      log: out.log,
      error: out.error,
      now: () => 1000,
    });
    assert.notEqual(result.code, 0);
    assert.equal(result.ok, false);
    assert.equal(readFileSync(profile.manifestPath, 'utf8'), profile.manifestText);
    assert.equal(readFileSync(profile.lockPath, 'utf8'), profile.lockText);
    assert.deepEqual(readFileSync(join(profile.vendorDir, 'a08-other-plugin-1.0.0.tgz')), OTHER_VENDOR);
    assert.deepEqual(
      readdirSync(profile.vendorDir).sort(),
      ['a08-other-plugin-1.0.0.tgz'],
    );
    assert.equal(installBackups(profile.profileDir).length, 0);
    assert.ok(out.errors.join('\n').includes('安装包校验失败'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('安装脚本：所有安装器失败时精确回滚 manifest、lock、vendor，其他插件保留', () => {
  const root = mkdtempSync(join(tmpdir(), 'pe-install-rollback-'));
  try {
    const profile = setupProfile(root);
    const candidate = makeCandidate(join(root, 'pack'), 'dsh-prompt-enhancer-0.53.38.tgz');
    const calls: string[] = [];
    const out = collector();
    const runInstaller: RunInstaller = (cmd, _args, options) => {
      calls.push(cmd);
      writeFileSync(join(options.cwd, 'pnpm-lock.yaml'), `corrupted-by-${cmd}\n`);
      throw new Error(`${cmd} failed in test`);
    };
    const result = installer.installDesktop({
      tgzPath: candidate.path,
      profileDir: profile.profileDir,
      runInstaller,
      log: out.log,
      error: out.error,
      now: () => 1001,
    });
    assert.notEqual(result.code, 0);
    assert.equal(result.ok, false);
    assert.deepEqual(calls, ['pnpm', 'corepack']);
    assert.equal(readFileSync(profile.manifestPath, 'utf8'), profile.manifestText);
    assert.equal(readFileSync(profile.lockPath, 'utf8'), profile.lockText);
    assert.deepEqual(
      readdirSync(profile.vendorDir).sort(),
      ['a08-other-plugin-1.0.0.tgz'],
    );
    assert.deepEqual(readFileSync(join(profile.vendorDir, 'a08-other-plugin-1.0.0.tgz')), OTHER_VENDOR);
    assert.ok(existsSync(join(profile.profileDir, 'node_modules', 'a08-other-plugin', 'package.json')));
    assert.equal(installBackups(profile.profileDir).length, 1);
    assert.equal(
      readFileSync(join(profile.profileDir, installBackups(profile.profileDir)[0]), 'utf8'),
      profile.manifestText,
    );
    assert.ok(out.errors.join('\n').includes('已回滚'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('安装脚本：安装器退出 0 但 entry.js 缺失时不得判成功，继续下一档并最终回滚', () => {
  const root = mkdtempSync(join(tmpdir(), 'pe-install-noentry-'));
  try {
    const profile = setupProfile(root);
    const candidate = makeCandidate(join(root, 'pack'), 'dsh-prompt-enhancer-0.53.38.tgz');
    const calls: string[] = [];
    const out = collector();
    const runInstaller: RunInstaller = (cmd) => {
      calls.push(cmd);
      // 退出 0（不抛错），但不写入任何 node_modules 文件
    };
    const result = installer.installDesktop({
      tgzPath: candidate.path,
      profileDir: profile.profileDir,
      runInstaller,
      log: out.log,
      error: out.error,
      now: () => 1002,
    });
    assert.notEqual(result.code, 0);
    assert.equal(result.ok, false);
    assert.deepEqual(calls, ['pnpm', 'corepack']);
    assert.equal(readFileSync(profile.manifestPath, 'utf8'), profile.manifestText);
    assert.equal(readFileSync(profile.lockPath, 'utf8'), profile.lockText);
    assert.deepEqual(readdirSync(profile.vendorDir).sort(), ['a08-other-plugin-1.0.0.tgz']);
    assert.ok(out.errors.join('\n').includes('安装结果核验失败'));
    assert.ok(out.errors.join('\n').includes('entry.js'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('安装脚本：旧 node_modules 残留 entry 但 package.json 与候选包不匹配时不得判成功', () => {
  const root = mkdtempSync(join(tmpdir(), 'pe-install-oldpkg-'));
  try {
    const profile = setupProfile(root, {
      oldInstalled: { version: '0.53.37' },
    });
    const candidate = makeCandidate(join(root, 'pack'), 'dsh-prompt-enhancer-0.53.38.tgz');
    const oldPackagePath = join(profile.profileDir, 'node_modules', 'dsh-prompt-enhancer', 'package.json');
    const oldPackageBytes = readFileSync(oldPackagePath);
    const out = collector();
    let callCount = 0;
    const runInstaller: RunInstaller = () => {
      callCount += 1;
      // 退出 0，但不替换旧 node_modules 残留
    };
    const result = installer.installDesktop({
      tgzPath: candidate.path,
      profileDir: profile.profileDir,
      runInstaller,
      log: out.log,
      error: out.error,
      now: () => 1003,
    });
    assert.notEqual(result.code, 0);
    assert.equal(callCount, 2);
    assert.equal(readFileSync(profile.manifestPath, 'utf8'), profile.manifestText);
    assert.equal(readFileSync(profile.lockPath, 'utf8'), profile.lockText);
    assert.deepEqual(readdirSync(profile.vendorDir).sort(), ['a08-other-plugin-1.0.0.tgz']);
    assert.deepEqual(readFileSync(oldPackagePath), oldPackageBytes);
    assert.ok(out.errors.join('\n').includes('package.json 与候选包不一致'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('安装脚本：旧 node_modules 残留 entry、package.json 版本相同但 build-info 不匹配时不得判成功', () => {
  const root = mkdtempSync(join(tmpdir(), 'pe-install-oldbuild-'));
  try {
    const profile = setupProfile(root, {
      oldInstalled: {
        version: '0.53.38',
        buildInfo: {
          schemaVersion: 1,
          version: '0.53.38',
          gitSha: 'old0000',
          dirty: false,
          builtAt: '2026-12-23T00:00:00.000Z',
          buildVersion: '0.53.38+old0000',
        },
      },
    });
    const candidate = makeCandidate(join(root, 'pack'), 'dsh-prompt-enhancer-0.53.38.tgz');
    const oldBuildInfoPath = join(profile.profileDir, 'node_modules', 'dsh-prompt-enhancer', 'dist', 'build-info.json');
    const oldBuildInfoBytes = readFileSync(oldBuildInfoPath);
    const out = collector();
    let callCount = 0;
    const runInstaller: RunInstaller = () => {
      callCount += 1;
    };
    const result = installer.installDesktop({
      tgzPath: candidate.path,
      profileDir: profile.profileDir,
      runInstaller,
      log: out.log,
      error: out.error,
      now: () => 1004,
    });
    assert.notEqual(result.code, 0);
    assert.equal(callCount, 2);
    assert.equal(readFileSync(profile.manifestPath, 'utf8'), profile.manifestText);
    assert.equal(readFileSync(profile.lockPath, 'utf8'), profile.lockText);
    assert.deepEqual(readdirSync(profile.vendorDir).sort(), ['a08-other-plugin-1.0.0.tgz']);
    assert.deepEqual(readFileSync(oldBuildInfoPath), oldBuildInfoBytes);
    assert.ok(out.errors.join('\n').includes('build-info'));
    assert.ok(out.errors.join('\n').includes('不一致'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('安装脚本：同名坏包预校验拒绝且不覆盖原 vendor 字节', () => {
  const root = mkdtempSync(join(tmpdir(), 'pe-install-samebad-'));
  try {
    const originalVendor = Buffer.from('original-installed-candidate-vendor-bytes');
    const profile = setupProfile(root, {
      includeCandidate: true,
      vendorCandidateBytes: originalVendor,
    });
    const badDir = join(root, 'bad');
    mkdirSync(badDir, { recursive: true });
    const badPath = join(badDir, 'dsh-prompt-enhancer-0.53.37.tgz');
    writeFileSync(badPath, 'same name but not a valid tgz');
    const out = collector();
    const result = installer.installDesktop({
      tgzPath: badPath,
      profileDir: profile.profileDir,
      log: out.log,
      error: out.error,
      now: () => 1005,
    });
    assert.notEqual(result.code, 0);
    assert.equal(readFileSync(profile.manifestPath, 'utf8'), profile.manifestText);
    assert.equal(readFileSync(profile.lockPath, 'utf8'), profile.lockText);
    assert.deepEqual(readFileSync(profile.targetVendorPath), originalVendor);
    assert.equal(installBackups(profile.profileDir).length, 0);
    assert.ok(existsSync(join(profile.profileDir, 'node_modules', 'a08-other-plugin', 'package.json')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('安装脚本：同名有效候选包 + 安装器失败时恢复原 vendor 字节', () => {
  const root = mkdtempSync(join(tmpdir(), 'pe-install-samevalid-'));
  try {
    const originalVendor = Buffer.from('original-installed-candidate-vendor-bytes-v1');
    const profile = setupProfile(root, {
      includeCandidate: true,
      vendorCandidateBytes: originalVendor,
    });
    const candidate = makeCandidate(join(root, 'pack'), 'dsh-prompt-enhancer-0.53.37.tgz', {
      version: '0.53.37',
      gitSha: '1234567',
    });
    const candidateBytes = readFileSync(candidate.path);
    assert.notDeepEqual(candidateBytes, originalVendor);
    const out = collector();
    const runInstaller: RunInstaller = (_cmd, _args, options) => {
      writeFileSync(join(options.cwd, 'pnpm-lock.yaml'), 'corrupted-lock\n');
      throw new Error('installer failed');
    };
    const result = installer.installDesktop({
      tgzPath: candidate.path,
      profileDir: profile.profileDir,
      runInstaller,
      log: out.log,
      error: out.error,
      now: () => 1006,
    });
    assert.notEqual(result.code, 0);
    assert.equal(readFileSync(profile.manifestPath, 'utf8'), profile.manifestText);
    assert.equal(readFileSync(profile.lockPath, 'utf8'), profile.lockText);
    assert.deepEqual(readFileSync(profile.targetVendorPath), originalVendor);
    assert.deepEqual(readdirSync(profile.vendorDir).sort(), [
      'a08-other-plugin-1.0.0.tgz',
      'dsh-prompt-enhancer-0.53.37.tgz',
    ]);
    assert.equal(readFileSync(profile.targetVendorPath).length, originalVendor.length);
    assert.equal(installBackups(profile.profileDir).length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('安装脚本：成功安装写入 vendor/manifest/bundle，核验已装元数据且不使用 npx', () => {
  const root = mkdtempSync(join(tmpdir(), 'pe-install-success-'));
  try {
    const profile = setupProfile(root);
    const candidate = makeCandidate(join(root, 'pack'), 'dsh-prompt-enhancer-0.53.38.tgz');
    const calls: Array<{ cmd: string; args: string[]; env: Record<string, string | undefined> }> = [];
    const out = collector();
    const runInstaller: RunInstaller = (cmd, args, options) => {
      calls.push({ cmd, args, env: { ...options.env } });
      if (cmd === 'pnpm') throw new Error('pnpm unavailable in test');
      if (cmd === 'corepack') {
        writeInstalled(options.cwd, {
          packageJson: candidate.packageJson,
          buildInfo: candidate.buildInfo,
          entryText: 'export default { name: "installed" };\n',
        });
      }
    };
    const result = installer.installDesktop({
      tgzPath: candidate.path,
      profileDir: profile.profileDir,
      runInstaller,
      log: out.log,
      error: out.error,
      now: () => 1007,
    });
    assert.equal(result.code, 0);
    assert.equal(result.ok, true);
    assert.equal(result.installedBy, 'corepack');
    assert.equal(calls.length, 2);
    assert.deepEqual(calls.map((call) => call.cmd), ['pnpm', 'corepack']);
    assert.deepEqual(calls[1].args, ['pnpm', 'install']);
    assert.equal(calls.every((call) => call.cmd !== 'npx'), true);
    assert.equal(calls[0].env.CI, 'true');
    assert.equal(calls[0].env.COREPACK_ENABLE_DOWNLOAD_PROMPT, '0');
    assert.equal(calls[0].env.pnpm_config_frozen_lockfile, 'false');
    const manifest = JSON.parse(readFileSync(profile.manifestPath, 'utf8'));
    assert.deepEqual(Object.keys(manifest.dependencies).sort(), ['a08-other-plugin', 'dsh-prompt-enhancer']);
    assert.deepEqual(manifest.dsh.profile.bundles, ['a08-other-plugin', 'dsh-prompt-enhancer']);
    const expectedVendor = join(profile.vendorDir, 'dsh-prompt-enhancer-0.53.38.tgz');
    assert.equal(manifest.dependencies['dsh-prompt-enhancer'], `file:${expectedVendor.replace(/\\/g, '/')}`);
    assert.deepEqual(readFileSync(expectedVendor), readFileSync(candidate.path));
    assert.deepEqual(readFileSync(join(profile.vendorDir, 'a08-other-plugin-1.0.0.tgz')), OTHER_VENDOR);
    const installedDir = join(profile.profileDir, 'node_modules', 'dsh-prompt-enhancer');
    assert.ok(existsSync(join(installedDir, 'dist', 'src', 'entry.js')));
    assert.deepEqual(JSON.parse(readFileSync(join(installedDir, 'package.json'), 'utf8')).name, 'dsh-prompt-enhancer');
    assert.deepEqual(JSON.parse(readFileSync(join(installedDir, 'package.json'), 'utf8')).version, '0.53.38');
    const installedBuildInfo = JSON.parse(readFileSync(join(installedDir, 'dist', 'build-info.json'), 'utf8'));
    assert.equal(installedBuildInfo.version, candidate.buildInfo.version);
    assert.equal(installedBuildInfo.buildVersion, candidate.buildInfo.buildVersion);
    assert.equal(installedBuildInfo.gitSha, candidate.buildInfo.gitSha);
    assert.equal(installedBuildInfo.dirty, candidate.buildInfo.dirty);
    assert.ok(existsSync(join(profile.profileDir, 'node_modules', 'a08-other-plugin', 'package.json')));
    const backups = installBackups(profile.profileDir);
    assert.equal(backups.length, 1);
    assert.equal(readFileSync(join(profile.profileDir, backups[0]), 'utf8'), profile.manifestText);
    assert.ok(out.logs.join('\n').includes('依赖已落地：entry.js 存在'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('卸载脚本：备份 manifest，只移除目标依赖与 bundle，保留其他插件与 vendor', () => {
  const root = mkdtempSync(join(tmpdir(), 'pe-install-uninstall-'));
  try {
    const profile = setupProfile(root, {
      includeCandidate: true,
      vendorCandidateBytes: Buffer.from('installed-candidate-vendor-bytes'),
    });
    const out = collector();
    const result = installer.uninstallDesktop({
      profileDir: profile.profileDir,
      log: out.log,
      error: out.error,
      now: () => 1008,
    });
    assert.equal(result.code, 0);
    assert.equal(result.ok, true);
    const backups = readdirSync(profile.profileDir).filter((name) => name.startsWith('package.json.bak-uninstall-'));
    assert.equal(backups.length, 1);
    assert.equal(readFileSync(join(profile.profileDir, backups[0]), 'utf8'), profile.manifestText);
    const manifest = JSON.parse(readFileSync(profile.manifestPath, 'utf8'));
    assert.deepEqual(Object.keys(manifest.dependencies), ['a08-other-plugin']);
    assert.deepEqual(manifest.dsh.profile.bundles, ['a08-other-plugin']);
    assert.deepEqual(readdirSync(profile.vendorDir).sort(), [
      'a08-other-plugin-1.0.0.tgz',
      'dsh-prompt-enhancer-0.53.37.tgz',
    ]);
    assert.deepEqual(readFileSync(join(profile.vendorDir, 'a08-other-plugin-1.0.0.tgz')), OTHER_VENDOR);
    assert.ok(existsSync(join(profile.profileDir, 'node_modules', 'a08-other-plugin', 'package.json')));
    assert.ok(out.logs.join('\n').includes('已从清单移除 dsh-prompt-enhancer'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});