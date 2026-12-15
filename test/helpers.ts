import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPromptEnhancer, type PromptEnhancerRuntime } from '../src/plugin.js';
import { MockHost, type MockHostOptions } from '../src/testing/mock-host.js';
import type { LlmService } from '../src/host/contract.js';
import type { RawConfig } from '../src/types.js';
import type { Clock } from '../src/core/timeouts.js';

export interface Harness {
  host: MockHost;
  runtime: PromptEnhancerRuntime;
  stateDir: string;
  cleanup: () => void;
}

export function createHarness(options: {
  host?: MockHost;
  hostOptions?: MockHostOptions;
  profile?: RawConfig;
  project?: RawConfig;
  stateDir?: string;
  profileName?: 'web' | 'headless';
  clock?: Clock;
  llm?: LlmService;
  stdout?: (line: string) => void;
  watchdogMs?: number;
} = {}): Harness {
  const stateDir = options.stateDir ?? mkdtempSync(join(tmpdir(), 'dsh-pe-'));
  const ownsStateDir = !options.stateDir;
  const host = options.host ?? new MockHost(options.hostOptions ?? {});
  const runtime = createPromptEnhancer({
    ctx: host.ctx,
    cwd: process.cwd(),
    stateDir,
    profile: options.profileName,
    layers: {
      profile: options.profile ?? {},
      project: options.project,
      cwd: process.cwd(),
    },
    clock: options.clock,
    llm: options.llm,
    stdout: options.stdout,
    watchdogMs: options.watchdogMs,
  });
  return {
    host,
    runtime,
    stateDir,
    cleanup: () => {
      runtime.dispose();
      if (ownsStateDir) rmSync(stateDir, { recursive: true, force: true });
    },
  };
}

export const SAMPLE_WRITING = '帮我写个周报，这周做了登录重构和修了3个bug';
export const SAMPLE_DEBUG = '订单接口 500 了，日志里是 Cannot read properties of undefined，帮我看看怎么修';
