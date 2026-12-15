/**
 * 0.53.27 P0-1：运行时读取构建指纹。
 *
 * 读的是构建产物 dist/build-info.json（由 scripts/write-build-info.mjs 生成），
 * 路径相对本模块自身解析，仓库与 node_modules 安装态都指向同一个 dist 根。
 * 文件缺失时回退 `<VERSION>+unknown`：该值视为失败，不允许出现在安装态。
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION } from '../version.js';

export interface BuildInfo {
  schemaVersion: number;
  version: string;
  gitSha: string;
  dirty: boolean;
  builtAt: string;
  buildVersion: string;
}

/** /state 与 /rewrite 对外暴露的指纹子集 */
export interface BuildFingerprint {
  version: string;
  buildVersion: string;
  gitSha: string;
  builtAt: string;
  dirty: boolean;
}

let cached: BuildInfo | null = null;

function buildInfoPath(): string {
  // dist/src/core/build-info.js → dist/build-info.json
  return join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'build-info.json');
}

export function fallbackBuildInfo(): BuildInfo {
  return {
    schemaVersion: 1,
    version: VERSION,
    gitSha: 'unknown',
    dirty: false,
    builtAt: '',
    buildVersion: `${VERSION}+unknown`,
  };
}

function normalize(raw: unknown): BuildInfo | null {
  if (raw === null || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  const version = typeof value.version === 'string' ? value.version : '';
  const buildVersion = typeof value.buildVersion === 'string' ? value.buildVersion : '';
  const gitSha = typeof value.gitSha === 'string' ? value.gitSha : '';
  if (version.length === 0 || buildVersion.length === 0) return null;
  return {
    schemaVersion: typeof value.schemaVersion === 'number' ? value.schemaVersion : 1,
    version,
    gitSha,
    dirty: value.dirty === true,
    builtAt: typeof value.builtAt === 'string' ? value.builtAt : '',
    buildVersion,
  };
}

/** 读一次并缓存；坏 JSON / 缺字段一律回退 unknown，绝不抛错拖垮 /state。 */
export function readBuildInfo(): BuildInfo {
  if (cached !== null) return cached;
  try {
    const parsed = JSON.parse(readFileSync(buildInfoPath(), 'utf8')) as unknown;
    cached = normalize(parsed) ?? fallbackBuildInfo();
  } catch {
    cached = fallbackBuildInfo();
  }
  return cached;
}

export function buildFingerprint(): BuildFingerprint {
  const info = readBuildInfo();
  return {
    version: info.version,
    buildVersion: info.buildVersion,
    gitSha: info.gitSha,
    builtAt: info.builtAt,
    dirty: info.dirty,
  };
}

/** 仅供测试：清缓存后重新读盘 */
export function resetBuildInfoCache(): void {
  cached = null;
}
