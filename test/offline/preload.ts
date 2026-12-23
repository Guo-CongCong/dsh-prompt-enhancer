/**
 * A02 断网预加载入口：`node --import <dist/test/offline/preload.js> <scenario.js>`。
 *
 * 在业务模块（preview-route 等）被加载之前：
 * 1. 清掉可能存在的真实凭据环境变量（只删除，不读取、不打印、不落盘）；
 * 2. 从 DSH_OFFLINE_RULES 指向的夹具 JSON 读取固定响应规则；
 * 3. 安装断网守卫：所有未登记的外连在发起处被阻断并记账。
 *
 * 缺少规则文件时直接抛错，让测试进程非零退出（fail-closed），不允许「悄悄不设防」。
 */
import { readFileSync } from 'node:fs';
import { installOfflineGuard, type OfflineRule } from './guard.js';

const CREDENTIAL_ENV_KEYS = [
  'DEEPSEEK_API_KEY',
  'ARK_API_KEY',
  'MOONSHOT_API_KEY',
  'OPENAI_API_KEY',
  'DSH_PROMPT_ENHANCER_API_KEY',
];
for (const key of CREDENTIAL_ENV_KEYS) delete process.env[key];

const rulesPath = process.env.DSH_OFFLINE_RULES ?? '';
if (rulesPath.length === 0) {
  throw new Error('offline preload requires DSH_OFFLINE_RULES pointing to a rules fixture');
}

const parsed = JSON.parse(readFileSync(rulesPath, 'utf8')) as { rules?: unknown };
if (!Array.isArray(parsed.rules) || parsed.rules.length === 0) {
  throw new Error(`offline preload: rules fixture has no rules: ${rulesPath}`);
}

installOfflineGuard(parsed.rules as OfflineRule[]);