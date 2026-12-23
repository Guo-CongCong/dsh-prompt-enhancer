#!/usr/bin/env node
/**
 * 安装到 DeepSeek Harness 桌面端（Electron 独占的 desktop profile）。
 *
 * 为什么不用 `dsh plugin add`：CLI 对 profile 名 `desktop` 有硬编码拦截
 * （dsh/lib/args: rejectElectronProfile），任何 CLI 都改不了它。
 * 因此这里直接维护 profile 清单，再用 pnpm 落地依赖；应用重启时读取即生效。
 *
 * 用法：
 *   node scripts/install-desktop.mjs [tgz 路径]
 *   node scripts/install-desktop.mjs --uninstall
 */
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const PKG = 'dsh-prompt-enhancer';
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const here = dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = resolve(here, '..');

function defaultProfileDir() {
  return join(homedir(), '.dsh', 'profiles', 'desktop');
}

function tarString(buffer, start, length) {
  const slice = buffer.subarray(start, start + length);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? length : end).toString('utf8');
}

function tarOctal(buffer, start, length, label) {
  const text = tarString(buffer, start, length).trim();
  if (!/^[0-7]+$/.test(text)) throw new Error(`tar 头字段非法（${label}）`);
  return parseInt(text, 8);
}

function parseTar(buffer) {
  if (buffer.length === 0 || buffer.length % 512 !== 0) throw new Error('tar 长度不是 512 字节的整数倍');
  const files = new Map();
  let offset = 0;
  let sawEntry = false;
  let zeroBlocks = 0;
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512);
    let allZero = true;
    for (let index = 0; index < 512; index += 1) {
      if (header[index] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) {
      zeroBlocks += 1;
      offset += 512;
      if (zeroBlocks >= 2) break;
      continue;
    }
    zeroBlocks = 0;
    const storedChecksum = tarOctal(header, 148, 8, 'checksum');
    let checksum = 0;
    for (let index = 0; index < 512; index += 1) {
      checksum += index >= 148 && index < 156 ? 0x20 : header[index];
    }
    if (checksum !== storedChecksum) throw new Error('tar 头校验和无效');
    const name = tarString(header, 0, 100);
    const magic = tarString(header, 257, 5);
    const prefix = magic === 'ustar' ? tarString(header, 345, 155) : '';
    const fullName = (prefix ? `${prefix}/${name}` : name).replace(/^\.\//, '');
    const typeByte = header[156] === 0 ? 0x30 : header[156];
    const typeflag = String.fromCharCode(typeByte);
    const size = tarOctal(header, 124, 12, 'size');
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    const paddedEnd = dataStart + Math.ceil(size / 512) * 512;
    if (dataEnd > buffer.length || paddedEnd > buffer.length) throw new Error(`tar 条目被截断：${fullName}`);
    if (typeflag === '0') {
      sawEntry = true;
      files.set(fullName, Buffer.from(buffer.subarray(dataStart, dataEnd)));
    }
    offset = paddedEnd;
  }
  if (!sawEntry) throw new Error('tar 内没有任何文件');
  return files;
}

/**
 * 纯 Node 预校验：tgz 必须是可解压 tar，且包含目标插件必需元数据与入口。
 * 任何失败都在写 backup / manifest / vendor 之前抛出。
 */
export function validateTgz(tgzPath) {
  const absolute = resolve(tgzPath);
  if (!existsSync(absolute)) throw new Error(`找不到安装包：${absolute}`);
  let gz;
  try {
    gz = readFileSync(absolute);
  } catch (error) {
    throw new Error(`无法读取安装包：${error?.message ?? error}`);
  }
  let tarBuffer;
  try {
    tarBuffer = gunzipSync(gz);
  } catch (error) {
    throw new Error(`安装包不是有效的 gzip 压缩包：${error?.message ?? error}`);
  }
  let files;
  try {
    files = parseTar(tarBuffer);
  } catch (error) {
    throw new Error(`安装包不是有效的 tar 包：${error?.message ?? error}`);
  }

  const packageBuffer = files.get('package/package.json');
  if (!packageBuffer) throw new Error('安装包缺少 package/package.json');
  let packageJson;
  try {
    packageJson = JSON.parse(packageBuffer.toString('utf8'));
  } catch (error) {
    throw new Error(`安装包内 package/package.json 无法解析：${error?.message ?? error}`);
  }
  if (!packageJson || typeof packageJson !== 'object' || Array.isArray(packageJson)) {
    throw new Error('安装包内 package/package.json 不是对象');
  }
  if (packageJson.name !== PKG) {
    throw new Error(`安装包名称不匹配：期望 ${PKG}，实际 ${String(packageJson.name)}`);
  }
  if (typeof packageJson.version !== 'string' || !SEMVER_RE.test(packageJson.version)) {
    throw new Error(`安装包版本非法：${String(packageJson.version)}`);
  }

  const buildInfoBuffer = files.get('package/dist/build-info.json');
  if (!buildInfoBuffer) throw new Error('安装包缺少 package/dist/build-info.json');
  let buildInfo;
  try {
    buildInfo = JSON.parse(buildInfoBuffer.toString('utf8'));
  } catch (error) {
    throw new Error(`安装包内 dist/build-info.json 无法解析：${error?.message ?? error}`);
  }
  if (!buildInfo || typeof buildInfo !== 'object' || Array.isArray(buildInfo)) {
    throw new Error('安装包内 dist/build-info.json 不是对象');
  }
  for (const field of ['version', 'buildVersion', 'gitSha', 'dirty']) {
    if (!(field in buildInfo)) throw new Error(`安装包内 dist/build-info.json 缺少字段：${field}`);
  }
  if (
    typeof buildInfo.version !== 'string' ||
    typeof buildInfo.buildVersion !== 'string' ||
    typeof buildInfo.gitSha !== 'string' ||
    typeof buildInfo.dirty !== 'boolean'
  ) {
    throw new Error('安装包内 dist/build-info.json 字段类型非法');
  }
  if (!files.has('package/dist/src/entry.js')) throw new Error('安装包缺少 package/dist/src/entry.js');

  return {
    tgz: absolute,
    packageJson,
    buildInfo: {
      version: buildInfo.version,
      buildVersion: buildInfo.buildVersion,
      gitSha: buildInfo.gitSha,
      dirty: buildInfo.dirty,
    },
  };
}

function snapshotFile(path) {
  if (!existsSync(path)) return { existed: false, bytes: null };
  return { existed: true, bytes: readFileSync(path) };
}

function restoreFileState(path, snapshot) {
  if (snapshot.existed) writeFileSync(path, snapshot.bytes);
  else if (existsSync(path)) rmSync(path, { force: true });
}

function nextBackupPath(manifestPath, kind, timestamp) {
  let candidate = `${manifestPath}.bak-${kind}-${timestamp}`;
  let suffix = 1;
  while (existsSync(candidate)) {
    candidate = `${manifestPath}.bak-${kind}-${timestamp}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

function verifyInstalled(profileDir, expected) {
  const installedDir = join(profileDir, 'node_modules', PKG);
  const entryPath = join(installedDir, 'dist', 'src', 'entry.js');
  if (!existsSync(entryPath) || !statSync(entryPath).isFile()) {
    return { ok: false, reason: `缺少 node_modules/${PKG}/dist/src/entry.js` };
  }
  const installedPackagePath = join(installedDir, 'package.json');
  if (!existsSync(installedPackagePath)) return { ok: false, reason: `缺少已装 ${PKG}/package.json` };
  let installedPackage;
  try {
    installedPackage = JSON.parse(readFileSync(installedPackagePath, 'utf8'));
  } catch (error) {
    return { ok: false, reason: `已装 package.json 无法解析：${error?.message ?? error}` };
  }
  if (
    installedPackage?.name !== expected.packageJson.name ||
    installedPackage?.version !== expected.packageJson.version
  ) {
    return {
      ok: false,
      reason: `已装 package.json 与候选包不一致（${String(installedPackage?.name)}@${String(installedPackage?.version)}）`,
    };
  }
  const installedBuildInfoPath = join(installedDir, 'dist', 'build-info.json');
  if (!existsSync(installedBuildInfoPath)) {
    return { ok: false, reason: `缺少已装 ${PKG}/dist/build-info.json` };
  }
  let installedBuildInfo;
  try {
    installedBuildInfo = JSON.parse(readFileSync(installedBuildInfoPath, 'utf8'));
  } catch (error) {
    return { ok: false, reason: `已装 build-info.json 无法解析：${error?.message ?? error}` };
  }
  for (const field of ['version', 'buildVersion', 'gitSha', 'dirty']) {
    if (installedBuildInfo?.[field] !== expected.buildInfo[field]) {
      return {
        ok: false,
        reason: `已装 build-info.${field} 与候选包不一致（${String(installedBuildInfo?.[field])} != ${String(expected.buildInfo[field])}）`,
      };
    }
  }
  return { ok: true };
}

function defaultRunInstaller(cmd, args, options) {
  execFileSync(cmd, args, options);
}

/**
 * 安装候选包：预校验 -> 快照 -> 写 manifest/vendor -> 尝试安装器并核验 -> 失败回滚。
 * 返回 { ok, code, ... }，不调用 process.exit，便于测试注入 runInstaller。
 */
export function installDesktop(options = {}) {
  const profileDir = options.profileDir ?? defaultProfileDir();
  const repoRoot = options.repoRoot ?? defaultRepoRoot;
  const runInstaller = options.runInstaller ?? defaultRunInstaller;
  const log = options.log ?? console.log;
  const error = options.error ?? console.error;
  const now = options.now ?? (() => Date.now());
  const manifestPath = join(profileDir, 'package.json');

  if (!existsSync(manifestPath)) {
    error(`找不到桌面端 profile：${manifestPath}`);
    error('请先启动一次 DeepSeek Harness，让它创建 profile。');
    return { ok: false, code: 1 };
  }

  let manifestBytes;
  let manifest;
  try {
    manifestBytes = readFileSync(manifestPath);
    manifest = JSON.parse(manifestBytes.toString('utf8'));
  } catch (err) {
    error(`桌面端 profile package.json 无法读取或解析：${err?.message ?? err}`);
    return { ok: false, code: 1 };
  }
  manifest.dependencies ??= {};
  manifest.dsh ??= {};
  manifest.dsh.profile ??= {};
  manifest.dsh.profile.bundles ??= [];

  let tgz;
  try {
    if (options.tgzPath) {
      tgz = resolve(options.tgzPath);
    } else {
      const pkgJson = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
      tgz = resolve(join(repoRoot, `${PKG}-${pkgJson.version}.tgz`));
    }
  } catch (err) {
    error(`无法确定安装包路径：${err?.message ?? err}`);
    return { ok: false, code: 1 };
  }

  // 变更前预校验：非法包不生成 backup、不改 manifest、不复制 vendor。
  let validated;
  try {
    validated = validateTgz(tgz);
  } catch (err) {
    error(`安装包校验失败：${err?.message ?? err}`);
    error('未修改桌面端 profile（manifest、pnpm-lock.yaml、vendor 均未变化）。');
    return { ok: false, code: 1 };
  }

  const lockPath = join(profileDir, 'pnpm-lock.yaml');
  const lockSnapshot = snapshotFile(lockPath);
  const vendorDir = join(profileDir, 'vendor');
  const vendored = join(vendorDir, basename(tgz));
  const vendorSnapshot = snapshotFile(vendored);
  const vendorDirExisted = existsSync(vendorDir);
  const vendorChanged = resolve(vendored) !== resolve(tgz);

  const rollback = () => {
    let failed = false;
    try {
      writeFileSync(manifestPath, manifestBytes);
    } catch (err) {
      failed = true;
      error(`回滚 manifest 失败：${err?.message ?? err}`);
    }
    try {
      restoreFileState(lockPath, lockSnapshot);
    } catch (err) {
      failed = true;
      error(`回滚 pnpm-lock.yaml 失败：${err?.message ?? err}`);
    }
    try {
      if (vendorChanged) restoreFileState(vendored, vendorSnapshot);
      if (!vendorDirExisted && existsSync(vendorDir) && readdirSync(vendorDir).length === 0) rmdirSync(vendorDir);
    } catch (err) {
      failed = true;
      error(`回滚 vendor 失败：${err?.message ?? err}`);
    }
    return !failed;
  };

  let backup;
  try {
    backup = nextBackupPath(manifestPath, 'install', now());
    copyFileSync(manifestPath, backup);
    // 依赖指向 profile 内的副本，而不是仓库/下载目录里的 tgz：
    // 用户删掉下载包后再跑 pnpm install 不会断链。
    mkdirSync(vendorDir, { recursive: true });
    if (vendorChanged) copyFileSync(tgz, vendored);
    manifest.dependencies[PKG] = `file:${vendored.replace(/\\/g, '/')}`;
    if (!manifest.dsh.profile.bundles.includes(PKG)) manifest.dsh.profile.bundles.push(PKG);
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  } catch (err) {
    error(`准备安装文件失败：${err?.message ?? err}`);
    const rolledBack = rollback();
    error(
      rolledBack
        ? '已回滚桌面端 profile（manifest、pnpm-lock.yaml、vendor 已恢复原状态）。'
        : '回滚桌面端 profile 时也发生错误，请人工检查。',
    );
    return { ok: false, code: 1, backup };
  }
  log(`已写入依赖与 bundle（备份：${backup}）`);
  log(`已复制安装包到 ${vendored}；此后可删除原 tgz，pnpm install 仍可用。`);

  const childEnv = {
    ...process.env,
    CI: 'true',
    COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
    // CI=true 时 pnpm 默认 frozen-lockfile；安装/升级会改 manifest 依赖，
    // 必须允许 pnpm 同步更新 pnpm-lock.yaml，否则新增依赖会 ERR_PNPM_OUTDATED_LOCKFILE。
    pnpm_config_frozen_lockfile: 'false',
  };
  const installers = [
    ['pnpm', ['install']],
    ['corepack', ['pnpm', 'install']],
  ];
  let installedBy = '';
  for (const [cmd, args] of installers) {
    try {
      log(`在 ${profileDir} 执行 ${cmd} ${args.join(' ')} ...`);
      runInstaller(cmd, args, {
        cwd: profileDir,
        env: childEnv,
        stdio: 'inherit',
        shell: process.platform === 'win32',
      });
    } catch (err) {
      error(`  ${cmd} 不可用或执行失败：${err?.message ?? err}`);
      continue;
    }
    const verified = verifyInstalled(profileDir, validated);
    if (verified.ok) {
      installedBy = cmd;
      break;
    }
    error(`  ${cmd} 退出码为 0，但安装结果核验失败：${verified.reason}`);
  }

  if (!installedBy) {
    const rolledBack = rollback();
    const message = rolledBack
      ? '安装失败：所有安装器均失败或安装结果核验不通过；已回滚桌面端 profile（manifest、pnpm-lock.yaml、vendor 已恢复原状态）。请检查 pnpm 输出后重试。'
      : '安装失败：所有安装器均失败或安装结果核验不通过；回滚过程发生错误，请人工检查桌面端 profile。';
    error(message);
    return { ok: false, code: 1, backup, installedBy: '' };
  }

  log('依赖已落地：entry.js 存在');
  log('\n最后一步：完全退出并重新打开 DeepSeek Harness（profile 只在启动时组合，热加载无效）。');
  log('验证：输入框敲 /enhance 你好，看是否返回提示词与状态。');
  return { ok: true, code: 0, backup, installedBy, vendored };
}

/**
 * 卸载：备份 manifest，仅移除 dsh-prompt-enhancer 依赖与 bundle；vendor 按现状保留。
 */
export function uninstallDesktop(options = {}) {
  const profileDir = options.profileDir ?? defaultProfileDir();
  const now = options.now ?? (() => Date.now());
  const log = options.log ?? console.log;
  const error = options.error ?? console.error;
  const manifestPath = join(profileDir, 'package.json');
  if (!existsSync(manifestPath)) {
    error(`找不到桌面端 profile：${manifestPath}`);
    error('请先启动一次 DeepSeek Harness，让它创建 profile。');
    return { ok: false, code: 1 };
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    error(`桌面端 profile package.json 无法解析：${err?.message ?? err}`);
    return { ok: false, code: 1 };
  }
  manifest.dependencies ??= {};
  manifest.dsh ??= {};
  manifest.dsh.profile ??= {};
  manifest.dsh.profile.bundles ??= [];

  const backup = nextBackupPath(manifestPath, 'uninstall', now());
  copyFileSync(manifestPath, backup);
  delete manifest.dependencies[PKG];
  manifest.dsh.profile.bundles = manifest.dsh.profile.bundles.filter((name) => name !== PKG);
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  log(`已从清单移除 ${PKG}（备份：${backup}）`);
  log(`下一步：cd "${profileDir}" && pnpm install && 重启 DeepSeek Harness`);
  return { ok: true, code: 0, backup };
}

const modulePath = fileURLToPath(import.meta.url);
const entryPath = process.argv[1] ? resolve(process.argv[1]) : '';
const isMain =
  entryPath !== '' &&
  (process.platform === 'win32'
    ? entryPath.toLowerCase() === modulePath.toLowerCase()
    : entryPath === modulePath);

if (isMain) {
  const args = process.argv.slice(2);
  const result = args.includes('--uninstall')
    ? uninstallDesktop()
    : installDesktop({ tgzPath: args.find((arg) => !arg.startsWith('--')) });
  process.exitCode = result.code;
}