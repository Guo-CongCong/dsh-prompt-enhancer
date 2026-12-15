/**
 * 0.46 T4：提交/打包前的密钥扫描。
 *
 * 两类检查：
 * 1) 真实密钥：从本机 providers.json / 环境变量读取，只在内存里比对，
 *    命中时只输出「文件 + 行号」，绝不回显密钥本身；
 * 2) 通用高置信模式：sk- 长串、GitHub token、AWS key、私钥头。
 *
 * 测试夹具（sk-abcdefgh1234 等）通过 FIXTURE_PATTERN 放行，不制造噪音。
 *
 * 用法：
 *   node scripts/secret-scan.mjs            # 仓库工作区 + Git 历史
 *   node scripts/secret-scan.mjs --no-git   # 只扫工作区
 *   node scripts/secret-scan.mjs --dir <解包目录>  # 扫任意目录（tgz 解包后核对）
 *   node scripts/secret-scan.mjs --json     # 机器可读（qa 记录用）
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const REAL_PROVIDERS = resolve(ROOT, '..', '.dsh', 'prompt-enhancer', 'providers.json');
const args = new Set(process.argv.slice(2));
const JSON_OUT = args.has('--json');
const SKIP_GIT = args.has('--no-git');
const dirIndex = process.argv.indexOf('--dir');
const SCAN_DIR = dirIndex >= 0 ? resolve(String(process.argv[dirIndex + 1] ?? '')) : '';

const FIXTURE_PATTERN = /^sk-(?:abcdefgh\d+|test-[a-z0-9-]+|test-?\d+|1234567890[a-z0-9]*|deepseek-secret-\d+|kimi-secret-\d+|must-not-leak|secret-\d+|local-unreachable)$/i;
const GENERIC_PATTERNS = [
  { name: 'sk-key', pattern: /sk-[A-Za-z0-9_-]{28,}/g },
  { name: 'github-token', pattern: /gh[pousr]_[A-Za-z0-9]{30,}/g },
  { name: 'aws-key', pattern: /AKIA[0-9A-Z]{16}/g },
  { name: 'private-key', pattern: /-----BEGIN (?:RSA |OPENSSH |EC )?PRIVATE KEY-----/g },
  { name: 'bearer-token', pattern: /Bearer\s+[A-Za-z0-9._-]{30,}/g },
];

function realSecrets() {
  const secrets = new Set();
  if (existsSync(REAL_PROVIDERS)) {
    try {
      const store = JSON.parse(readFileSync(REAL_PROVIDERS, 'utf8'));
      for (const item of store.items ?? []) {
        if (typeof item.apiKey === 'string' && item.apiKey.trim().length >= 16) secrets.add(item.apiKey.trim());
      }
    } catch {
      // 读不到真实配置时仍执行通用扫描
    }
  }
  for (const name of ['ARK_API_KEY', 'MOONSHOT_API_KEY', 'DEEPSEEK_API_KEY', 'OPENAI_API_KEY']) {
    const value = process.env[name];
    if (typeof value === 'string' && value.trim().length >= 16) secrets.add(value.trim());
  }
  return [...secrets];
}

function trackedFiles() {
  const output = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' });
  return output.split('\0').filter((file) => file.length > 0);
}

/** 递归列出目录下所有普通文件（相对路径），用于扫解包后的 tgz */
function walkDir(base, prefix = '') {
  const out = [];
  for (const entry of readdirSync(join(base, prefix), { withFileTypes: true })) {
    const next = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) out.push(...walkDir(base, next));
    else if (entry.isFile()) out.push(next);
  }
  return out;
}

function scanText(text, secrets, fileName) {
  const findings = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, index) => {
    for (const secret of secrets) {
      if (secret.length >= 16 && line.includes(secret)) {
        findings.push({ file: fileName, line: index + 1, kind: 'real-secret' });
      }
    }
    for (const { name, pattern } of GENERIC_PATTERNS) {
      pattern.lastIndex = 0;
      let hit;
      while ((hit = pattern.exec(line)) !== null) {
        const value = hit[0];
        if (FIXTURE_PATTERN.test(value) || /sk-local-unreachable/.test(value)) continue;
        findings.push({ file: fileName, line: index + 1, kind: name });
      }
    }
  });
  return findings;
}

const secrets = realSecrets();
const findings = [];
const files = SCAN_DIR === '' ? trackedFiles() : walkDir(SCAN_DIR);
for (const file of files) {
  const absolute = SCAN_DIR === '' ? join(ROOT, file) : join(SCAN_DIR, file);
  const label = SCAN_DIR === '' ? file : relative(SCAN_DIR, absolute).replace(/\\/g, '/');
  try {
    if (statSync(absolute).size > 2_000_000) continue;
    findings.push(...scanText(readFileSync(absolute, 'utf8'), secrets, label));
  } catch {
    // 二进制/不可读文件跳过
  }
}

let historyScanned = false;
if (!SKIP_GIT && SCAN_DIR === '') {
  try {
    const history = execFileSync('git', ['log', '-p', '--all', '--no-color'], {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: 200 * 1024 * 1024,
    });
    historyScanned = true;
    // 历史里只比对真实密钥：老提交里的测试夹具不算泄露。
    if (secrets.length > 0) {
      const lines = history.split(/\r?\n/);
      lines.forEach((line, index) => {
        if (line.startsWith('+') && secrets.some((secret) => line.includes(secret))) {
          findings.push({ file: 'git-history', line: index + 1, kind: 'real-secret-in-history' });
        }
      });
    }
  } catch (error) {
    findings.push({ file: 'git-history', line: 0, kind: `history-scan-failed:${String(error?.message ?? error).slice(0, 80)}` });
  }
}

const deduped = [...new Map(findings.map((item) => [`${item.file}:${item.line}:${item.kind}`, item])).values()];
const report = {
  scannedFiles: files.length,
  realSecretsChecked: secrets.length,
  historyScanned,
  hits: deduped.length,
  findings: deduped.slice(0, 50),
};
if (JSON_OUT) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(
    `secret-scan: ${report.scannedFiles} 文件，真实密钥 ${report.realSecretsChecked} 条，Git 历史 ${historyScanned ? '已扫' : '跳过'}，命中 ${report.hits}`,
  );
  for (const item of report.findings) console.log(`- ${item.file}:${item.line} ${item.kind}`);
}
process.exitCode = report.hits === 0 ? 0 : 1;
