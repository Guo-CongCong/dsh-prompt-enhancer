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
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG = 'dsh-prompt-enhancer';
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');
const profileDir = join(homedir(), '.dsh', 'profiles', 'desktop');
const manifestPath = join(profileDir, 'package.json');
const uninstall = process.argv.includes('--uninstall');
const argPath = process.argv.slice(2).find((arg) => !arg.startsWith('--'));

if (!existsSync(manifestPath)) {
  console.error(`找不到桌面端 profile：${manifestPath}`);
  console.error('请先启动一次 DeepSeek Harness，让它创建 profile。');
  process.exit(1);
}

const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
manifest.dependencies ??= {};
manifest.dsh ??= {};
manifest.dsh.profile ??= {};
manifest.dsh.profile.bundles ??= [];

if (uninstall) {
  const backup = `${manifestPath}.bak-uninstall-${Date.now()}`;
  copyFileSync(manifestPath, backup);
  delete manifest.dependencies[PKG];
  manifest.dsh.profile.bundles = manifest.dsh.profile.bundles.filter((name) => name !== PKG);
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(`已从清单移除 ${PKG}（备份：${backup}）`);
  console.log(`下一步：cd "${profileDir}" && pnpm install && 重启 DeepSeek Harness`);
  process.exit(0);
}

const pkgJson = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
const tgz = resolve(argPath ?? join(repoRoot, `${PKG}-${pkgJson.version}.tgz`));
if (!existsSync(tgz)) {
  console.error(`找不到安装包：${tgz}`);
  console.error('请先在仓库根目录执行 npm pack');
  process.exit(1);
}

const backup = `${manifestPath}.bak-install-${Date.now()}`;
copyFileSync(manifestPath, backup);
// 依赖指向 profile 内的副本，而不是仓库/下载目录里的 tgz：
// 用户删掉下载包后再跑 pnpm install 不会断链。
const vendorDir = join(profileDir, 'vendor');
mkdirSync(vendorDir, { recursive: true });
const vendored = join(vendorDir, basename(tgz));
if (resolve(vendored) !== resolve(tgz)) copyFileSync(tgz, vendored);
manifest.dependencies[PKG] = `file:${vendored.replace(/\\/g, '/')}`;
if (!manifest.dsh.profile.bundles.includes(PKG)) manifest.dsh.profile.bundles.push(PKG);
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
console.log(`已写入依赖与 bundle（备份：${backup}）`);
console.log(`已复制安装包到 ${vendored}；此后可删除原 tgz，pnpm install 仍可用。`);

const installers = [
  ['pnpm', ['install']],
  ['corepack', ['pnpm', 'install']],
  ['npx', ['--yes', 'pnpm@9', 'install']],
];
let installedBy = '';
for (const [cmd, args] of installers) {
  try {
    console.log(`在 ${profileDir} 执行 ${cmd} ${args.join(' ')} ...`);
    execFileSync(cmd, args, { cwd: profileDir, stdio: 'inherit', shell: process.platform === 'win32' });
    installedBy = cmd;
    break;
  } catch (error) {
    console.error(`  ${cmd} 不可用或执行失败：${error?.message ?? error}`);
  }
}
if (!installedBy) {
  console.error('三种安装器都失败；请手动在 profile 目录执行 pnpm install。');
  process.exit(1);
}

const installed = join(profileDir, 'node_modules', PKG, 'dist', 'src', 'entry.js');
console.log(existsSync(installed) ? '依赖已落地：entry.js 存在' : '警告：entry.js 未找到，请检查 pnpm 输出');
console.log('\n最后一步：完全退出并重新打开 DeepSeek Harness（profile 只在启动时组合，热加载无效）。');
console.log('验证：输入框敲 /enhance 你好，看是否返回提示词与状态。');
