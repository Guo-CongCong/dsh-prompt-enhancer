#!/usr/bin/env node
/**
 * 0.53.27 P0-1：把「装的哪一版」写死进构建产物。
 *
 * 版本号相同不足以区分构建：0.53.0 的旧安装与 D1 后的仓库 dist 都写 0.53.0。
 * buildVersion = <version>+<gitSha>[-dirty]；dirty 只算已跟踪改动，
 * 避免 qa/*.json、*.tgz 这类未跟踪证据把每次打包都标脏。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BUILD_INFO_SCHEMA_VERSION = 1;

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = resolve(SCRIPT_DIR, '..');

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

/**
 * @param {string} [root] 仓库根；默认脚本上一级
 * @returns {{schemaVersion:number,version:string,gitSha:string,dirty:boolean,builtAt:string,buildVersion:string}}
 */
export function collectBuildInfo(root = DEFAULT_ROOT) {
  const pkg = readJson(join(root, 'package.json'));
  const version = typeof pkg.version === 'string' ? pkg.version.trim() : '';
  if (version.length === 0) throw new Error('package.json 缺少 version');

  let gitSha = 'unknown';
  try {
    const short = git(root, ['rev-parse', '--short=7', 'HEAD']);
    if (/^[0-9a-f]{7}$/.test(short)) gitSha = short;
  } catch {
    // 非 git 环境（例如从 tgz 解包后单独重跑）：保留 unknown，让下游判失败
  }

  let dirty = false;
  try {
    // 只看已跟踪文件：未跟踪的 qa 证据 / *.tgz 不算脏
    dirty = git(root, ['status', '--porcelain', '--untracked-files=no']).length > 0;
  } catch {
    dirty = false;
  }

  return {
    schemaVersion: BUILD_INFO_SCHEMA_VERSION,
    version,
    gitSha,
    dirty,
    builtAt: new Date().toISOString(),
    buildVersion: `${version}+${gitSha}${dirty ? '-dirty' : ''}`,
  };
}

export function writeBuildInfo(root = DEFAULT_ROOT) {
  const info = collectBuildInfo(root);
  const distDir = join(root, 'dist');
  mkdirSync(distDir, { recursive: true });
  const target = join(distDir, 'build-info.json');
  writeFileSync(target, `${JSON.stringify(info, null, 2)}\n`, 'utf8');
  return { info, target };
}

const invokedDirectly =
  process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  const { info, target } = writeBuildInfo();
  process.stdout.write(`[build-info] ${info.buildVersion} → ${target}\n`);
  if (info.gitSha === 'unknown') {
    process.stderr.write('[build-info] 警告：取不到 gitSha，buildVersion 会是 +unknown，安装态必须判失败\n');
  }
}
