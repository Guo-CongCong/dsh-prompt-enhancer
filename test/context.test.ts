import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectProjectContext } from '../src/runtime/context.js';
import { guardPrompt } from '../src/core/guard.js';
import { renderPrompt } from '../src/core/render.js';
import { createHarness, SAMPLE_DEBUG } from './helpers.js';

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ctx-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('上下文：只从依赖名推断标签，不带版本号', () => {
  withTempDir((dir) => {
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({
        name: 'demo-app',
        version: '1.2.3',
        dependencies: { next: '14.2.0', react: '18.3.1', '@prisma/client': '5.0.0' },
        devDependencies: { typescript: '5.6.0', vitest: '2.1.0' },
      }),
    );
    const digest = detectProjectContext({ cwd: dir });
    assert.deepEqual(digest.stackTags?.slice(0, 4), ['Next.js', 'React', 'Prisma', 'TypeScript']);
    // 版本号、包名不能泄漏进标签
    assert.ok(!digest.stackTags?.some((tag) => /\d/.test(tag)), '标签里不应出现数字');
    assert.equal(digest.workdirKind, 'dir');
  });
});

test('上下文：无 package.json 时回落到工程文件判断', () => {
  withTempDir((dir) => {
    writeFileSync(join(dir, 'tsconfig.json'), '{}');
    writeFileSync(join(dir, 'pnpm-lock.yaml'), '');
    const digest = detectProjectContext({ cwd: dir });
    assert.deepEqual(digest.stackTags, ['TypeScript', 'pnpm']);
  });
});

test('上下文：标签数量受上限约束，框架优先于工具链', () => {
  withTempDir((dir) => {
    writeFileSync(join(dir, 'pnpm-lock.yaml'), '');
    writeFileSync(join(dir, 'tsconfig.json'), '{}');
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ dependencies: { express: '4.0.0', react: '18.0.0', zod: '3.0.0' } }),
    );
    const digest = detectProjectContext({ cwd: dir, maxTags: 3 });
    assert.equal(digest.stackTags?.length, 3);
    assert.deepEqual(digest.stackTags, ['React', 'Express', 'TypeScript']);
  });
});

test('上下文：关闭依赖探测后不再读 package.json', () => {
  withTempDir((dir) => {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { react: '18.0.0' } }));
    writeFileSync(join(dir, 'go.mod'), '');
    const digest = detectProjectContext({ cwd: dir, detectDependencies: false });
    assert.deepEqual(digest.stackTags, ['Go']);
  });
});

test('上下文：package.json 损坏时不影响增强', () => {
  withTempDir((dir) => {
    writeFileSync(join(dir, 'package.json'), '{ not json');
    writeFileSync(join(dir, 'Dockerfile'), '');
    const digest = detectProjectContext({ cwd: dir });
    assert.deepEqual(digest.stackTags, ['Docker']);
  });
});

test('上下文：标签进提示词后仍通过严格守卫（骨架包含它，不算新增事实）', () => {
  const rendered = renderPrompt({
    rawText: SAMPLE_DEBUG,
    intent: 'code_debug',
    tier: 'standard',
    language: 'zh',
    longMode: false,
    structured: false,
    style: 'natural',
    contextApproved: true,
    context: { workdirKind: 'repo', stackTags: ['TypeScript', 'Prisma'] },
  });
  assert.ok(rendered.text.includes('TypeScript'));
  const report = guardPrompt({
    original: SAMPLE_DEBUG,
    enhanced: rendered.text,
    skeleton: rendered.skeleton,
    tier: 'standard',
    language: 'zh',
    maxOutputChars: 12000,
  });
  assert.equal(report.passed, true, JSON.stringify(report));
});

test('上下文：未确认时即使检测到技术栈也不进提示词', async () => {
  const harness = createHarness({
    profile: {
      defaultTier: 'standard',
      interaction: { mode: 'auto' },
      context: { enabled: true, includeWorkdirTags: true },
    },
  });
  try {
    // 未开启 contextApproved，渲染不应包含工程句
    const message = await harness.host.submit(SAMPLE_DEBUG, { turnId: 't1' });
    assert.equal(message.text.includes('这个项目使用'), false);
  } finally {
    harness.cleanup();
  }
});
