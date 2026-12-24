import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findProjectConfig } from '../src/config.js';

/**
 * A03 跨平台路径夹具（阶段 A 第一轮，0.53.37）。
 *
 * 只改测试夹具，不改生产路径解析行为（src/config.ts 的 findProjectConfig 保持原样）：
 * - 通用用例：工作目录与期望父目录都用本机 path API 组合，Windows / POSIX 都能跑；
 * - 显式 Windows 语义用例：只在 Windows 运行，锁定盘符路径逐层上溯、在盘符根终止、不跨到相对路径。
 */

test('路径夹具（本机路径组合）：工作目录与期望父目录都由本机 path API 组合，逐层向上命中', () => {
  const base = join(tmpdir(), 'pe-config-paths-fixture');
  const cwd = join(base, 'repo', 'packages', 'app');
  const expected = join(base, 'repo', '.dsh', 'prompt-enhancer.json');
  const visited: string[] = [];
  const found = findProjectConfig(cwd, (path) => {
    visited.push(path);
    return path === expected ? '{}' : null;
  });
  assert.equal(found, expected);
  assert.deepEqual(visited, [
    join(cwd, '.dsh', 'prompt-enhancer.json'),
    join(base, 'repo', 'packages', '.dsh', 'prompt-enhancer.json'),
    expected,
  ]);
  // 找不到时回到 null，不抛错
  assert.equal(findProjectConfig(cwd, () => null), null);
});

test(
  '路径夹具（显式 Windows 路径语义）：盘符路径逐层上溯并在盘符根终止',
  { skip: process.platform !== 'win32' ? '仅 Windows：显式 Windows 路径语义' : false },
  () => {
    const visited: string[] = [];
    const found = findProjectConfig('C:\\repo\\packages\\app', (path) => {
      visited.push(path);
      return path.replace(/\\/g, '/') === 'C:/repo/.dsh/prompt-enhancer.json' ? '{}' : null;
    });
    assert.ok(found);
    assert.equal(found!.replace(/\\/g, '/'), 'C:/repo/.dsh/prompt-enhancer.json');
    assert.deepEqual(
      visited.map((path) => path.replace(/\\/g, '/')),
      [
        'C:/repo/packages/app/.dsh/prompt-enhancer.json',
        'C:/repo/packages/.dsh/prompt-enhancer.json',
        'C:/repo/.dsh/prompt-enhancer.json',
      ],
    );

    // 一路找不到时：在盘符根 C:\ 终止（dirname('C:\\') === 'C:\\'），不无限上溯也不变成相对路径
    const rootVisits: string[] = [];
    const none = findProjectConfig('C:\\repo', (path) => {
      rootVisits.push(path);
      return null;
    });
    assert.equal(none, null);
    assert.deepEqual(
      rootVisits.map((path) => path.replace(/\\/g, '/')),
      ['C:/repo/.dsh/prompt-enhancer.json', 'C:/.dsh/prompt-enhancer.json'],
    );
  },
);