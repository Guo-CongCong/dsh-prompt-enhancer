import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findProjectConfig, flattenConfig, isDisabledInProject, resolveConfig } from '../src/config.js';
import { normalizePath } from '../src/core/text.js';

test('配置：层级顺序 defaults < profile < user < project < managed', () => {
  const resolved = resolveConfig({
    profile: { defaultTier: 'light', cloud: { enabled: true } },
    user: { defaultTier: 'standard' },
    project: { cloud: { enabled: false } },
    managed: { telemetry: { enabled: false } },
  });
  assert.equal(resolved.values.defaultTier, 'standard');
  assert.equal(resolved.sources.defaultTier, 'user');
  assert.equal(resolved.values.cloudEnabled, false);
  assert.equal(resolved.sources.cloudEnabled, 'project');
  assert.equal(resolved.values.telemetryEnabled, false);
  assert.equal(resolved.sources.telemetryEnabled, 'managed');
  assert.ok(resolved.lockedByPolicy.includes('telemetry.enabled'));
});

test('配置：项目级可以整体关闭', () => {
  const resolved = resolveConfig({ profile: { enabled: true }, project: { enabled: false } });
  assert.equal(resolved.values.enabled, false);
  assert.equal(resolved.sources.enabled, 'project');
});

test('配置：channel.fallback 只接受 template/error，默认 template', () => {
  assert.equal(resolveConfig({}).values.fallbackPolicy, 'template');
  const error = resolveConfig({ profile: { channel: { fallback: 'error' } } });
  assert.equal(error.values.fallbackPolicy, 'error');
  assert.equal(error.sources.fallbackPolicy, 'profile');
  const invalid = resolveConfig({ profile: { channel: { fallback: 'nope' as never } } });
  assert.equal(invalid.values.fallbackPolicy, 'template');
});

test('配置：数组整体替换，不做合并', () => {
  const resolved = resolveConfig({
    profile: { disablePaths: ['/a/**', '/b/**'] },
    project: { disablePaths: ['/c/**'] },
  });
  assert.deepEqual(resolved.values.disablePaths, ['/c/**']);
});

test('配置：disablePaths 命中当前目录即禁用', () => {
  const cwd = process.cwd();
  const resolved = resolveConfig({ project: { disablePaths: [`${normalizePath(cwd)}`] } });
  assert.equal(isDisabledInProject(resolved, cwd), true);
  assert.equal(isDisabledInProject(resolveConfig({}), cwd), false);
});

test('配置：展平保留点号键，忽略 null', () => {
  assert.deepEqual(flattenConfig({ cloud: { enabled: true, model: 'x' } }), {
    'cloud.enabled': true,
    'cloud.model': 'x',
  });
});

test('配置：从子目录向上找到项目配置', () => {
  // A03：工作目录与期望父目录都用本机路径 API 组合，不写死 POSIX / Windows 任一侧的绝对路径
  const base = join(tmpdir(), 'pe-config-project-fixture');
  const cwd = join(base, 'repo', 'packages', 'app');
  const target = join(base, 'repo', '.dsh', 'prompt-enhancer.json');
  const found = findProjectConfig(cwd, (path) => (path === target ? '{}' : null));
  assert.ok(found);
  assert.equal(found!.replace(/\\/g, '/'), target.replace(/\\/g, '/'));
});

test('配置：非法值被忽略，回落到默认', () => {
  const resolved = resolveConfig({ profile: { defaultTier: 'ultra' as never, limits: { maxInputChars: -1 } } });
  assert.equal(resolved.values.defaultTier, 'standard');
  assert.equal(resolved.values.maxInputChars, 8000);
});

test('配置：默认使用自然风格与注入模式（不改写原文）', () => {
  const resolved = resolveConfig({});
  assert.equal(resolved.values.style, 'natural');
  // 默认由 V3 两轮盲评决定：90% / 80% 胜率、跑偏 0，且 inject 不改写用户原话
  assert.equal(resolved.values.interactionMode, 'inject');
});

test('配置：风格与交互模式可分层覆盖', () => {
  const resolved = resolveConfig({
    profile: { style: 'natural' },
    project: { style: 'sections', interaction: { mode: 'preview' } },
  });
  assert.equal(resolved.values.style, 'sections');
  assert.equal(resolved.sources.style, 'project');
  assert.equal(resolved.values.interactionMode, 'preview');
  assert.equal(resolved.sources.interactionMode, 'project');
});

test('配置：非法风格回落默认', () => {
  const resolved = resolveConfig({ profile: { style: 'fancy' as never } });
  assert.equal(resolved.values.style, 'natural');
});

test('配置：云模式、重试与缓存可配置', () => {
  const defaults = resolveConfig({});
  assert.equal(defaults.values.cloudMode, 'auto');
  assert.equal(defaults.values.cloudRouting.code_debug, 'rewrite');
  assert.equal(defaults.values.cloudRouting.writing, 'slots');
  assert.equal(defaults.values.cloudRetry, 1);
  assert.equal(defaults.values.cloudCache, true);
  const custom = resolveConfig({
    project: { cloud: { enabled: true, mode: 'slots', retry: 0, cache: false } },
  });
  assert.equal(custom.values.cloudMode, 'slots');
  assert.equal(custom.values.cloudRetry, 0);
  assert.equal(custom.values.cloudCache, false);
});

test('配置：注入覆盖口径默认 standard，可显式切到 all', () => {
  assert.equal(resolveConfig({}).values.injectCoverage, 'standard');
  const all = resolveConfig({ user: { inject: { coverage: 'all' } } });
  assert.equal(all.values.injectCoverage, 'all');
  assert.equal(all.sources.injectCoverage, 'user');
});

test('配置：非法注入覆盖口径被丢弃而不是整层失效', () => {
  const resolved = resolveConfig({
    project: { inject: { coverage: 'everything' as never }, style: 'sections' },
  });
  assert.equal(resolved.values.injectCoverage, 'standard');
  // 同层其它合法键仍要生效，不能因为一个坏值丢整层
  assert.equal(resolved.values.style, 'sections');
});
