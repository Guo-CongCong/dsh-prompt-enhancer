import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * A02 断网测试可证明（阶段 A 第一轮，0.53.37）。
 *
 * 子进程通过 `node --import dist/test/offline/preload.js` 启动：在任何业务模块加载前，
 * preload 先清掉凭据环境变量并安装断网守卫（fetch / http / https / net / tls / dns 全部拦截）。
 * 场景只允许命中 test/fixtures/offline/0.53.37/rules.json 的固定响应，
 * 未登记请求会被记账并让场景失败；三种场景（legit / attack / leak）分别证明：
 * - legit：保存配置→模型列表→非流式生成→流式生成→等待后台健康写盘，外连尝试 0 次、替身命中 4 次；
 * - attack：8 类未登记出口全部被拦并记账，assertClean() 必然抛错；
 * - leak：未登记请求不被吞掉，进程非零退出（测试必失败）。
 */
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const OFFLINE_DIR = join(HERE, 'offline');
const PRELOAD_URL = pathToFileURL(join(OFFLINE_DIR, 'preload.js')).href;
const SCENARIO = join(OFFLINE_DIR, 'scenario.js');
const FIXTURE = join(ROOT, 'test', 'fixtures', 'offline', '0.53.37', 'rules.json');
const RESULT_PREFIX = 'OFFLINE_SCENARIO_RESULT:';
const BLOCKED_CODE = 'ESEC_OFFLINE_BLOCKED';

function baseEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of [
    'DEEPSEEK_API_KEY',
    'ARK_API_KEY',
    'MOONSHOT_API_KEY',
    'OPENAI_API_KEY',
    'DSH_PROMPT_ENHANCER_API_KEY',
    'DSH_OFFLINE_RULES',
    'DSH_OFFLINE_EVIDENCE_OUT',
  ]) {
    delete env[key];
  }
  env.DSH_PROMPT_ENHANCER_RETRY_BACKOFF_MS = '0';
  env.NO_COLOR = '1';
  return env;
}

interface LedgerLike {
  rules: string[];
  stubCalls: Array<{ rule: string; api: string; method: string; url: string }>;
  outboundAttempts: Array<{ api: string; target: string }>;
}

interface ScenarioSummary {
  rules: number;
  stubCalls: number;
  stubCallsByRule: Record<string, number>;
  outboundAttempts: number;
  outboundByApi: Record<string, number>;
}

interface ScenarioResultShape {
  mode: 'legit' | 'attack' | 'leak';
  ok: boolean;
  failures: string[];
  clean?: boolean;
  summary: ScenarioSummary;
  ledger: LedgerLike;
  expected: { upstreamModels: string[]; models: string[]; recommended: string; rewriteText: string; streamText: string };
  models: { items: string[]; recommended: string | null; count: number | null };
  rewrite: { provider: string | null; model: string | null; text: string | null };
  stream: { types: string[]; deltaText: string; doneText: string | null };
  health: { waitedMs: number; entries: number; entry: { status: string; cooling: boolean } | null };
  healthFile: { exists: boolean; status?: string | null };
  providersFile: { exists: boolean; activeIdMatches?: boolean };
  attacks: Array<{ api: string; blocked: boolean; code: string }>;
  assertCleanThrew: boolean;
  assertCleanCode: string;
}

interface ScenarioRun {
  status: number | null;
  stdout: string;
  stderr: string;
  signal: NodeJS.Signals | null;
  result: ScenarioResultShape | null;
}

function runScenario(mode: 'legit' | 'attack' | 'leak', stateDir: string, extraEnv: Record<string, string> = {}): ScenarioRun {
  const args = ['--import', PRELOAD_URL, SCENARIO];
  if (mode !== 'legit') args.push(`--${mode}`);
  const child = spawnSync(process.execPath, args, {
    env: {
      ...baseEnv(),
      DSH_OFFLINE_RULES: FIXTURE,
      DSH_PROMPT_ENHANCER_STATE_DIR: stateDir,
      ...extraEnv,
    },
    encoding: 'utf8',
    timeout: 60_000,
  });
  const stdout = child.stdout ?? '';
  const stderr = child.stderr ?? '';
  const line = stdout.split(/\r?\n/).find((item) => item.startsWith(RESULT_PREFIX));
  let result: ScenarioResultShape | null = null;
  if (line) {
    try {
      result = JSON.parse(line.slice(RESULT_PREFIX.length)) as ScenarioResultShape;
    } catch {
      result = null;
    }
  }
  return { status: child.status, stdout, stderr, signal: child.signal, result };
}

test('A02 断网夹具：固定响应规则自洽（模型列表 / 流式 / 非流式）', () => {
  const fixture = JSON.parse(readFileSync(FIXTURE, 'utf8')) as {
    schemaVersion: number;
    suite: string;
    version: string;
    baseCommit: string;
    fixtureApiKey: string;
    expectations: {
      upstreamModels: string[];
      models: string[];
      recommended: string;
      rewriteText: string;
      streamText: string;
      profileName: string;
      model: string;
      baseURL: string;
      rewriteInput: string;
    };
    rules: Array<{ id: string; method: string; url: string; bodyIncludes?: string; body: string }>;
  };
  assert.equal(fixture.schemaVersion, 1);
  assert.equal(fixture.suite, 'stage-a-offline');
  assert.equal(fixture.version, '0.53.37');
  assert.equal(fixture.baseCommit, '2624b0d048a0b938750ff68bbd3efac08bd23a8d');
  assert.ok(fixture.fixtureApiKey.startsWith('sk-test-'), '夹具 key 必须是测试替身假 key');
  assert.equal(fixture.rules.length, 3);
  assert.deepEqual(
    fixture.rules.map((rule) => rule.id),
    ['models-list', 'chat-stream', 'chat-completions'],
  );

  const modelsRule = fixture.rules[0]!;
  assert.equal(modelsRule.method, 'GET');
  assert.equal(modelsRule.url, `${fixture.expectations.baseURL}/models`);
  const modelsBody = JSON.parse(modelsRule.body) as { data: Array<{ id: string }> };
  assert.deepEqual(
    modelsBody.data.map((item) => item.id),
    fixture.expectations.upstreamModels,
  );
  // deepseek-embedding 会被产品的非聊天模型过滤掉，这里锁定过滤后的期望
  assert.deepEqual(fixture.expectations.models, ['deepseek-chat', 'deepseek-reasoner']);
  assert.equal(fixture.expectations.recommended, 'deepseek-chat');

  const streamRule = fixture.rules[1]!;
  assert.equal(streamRule.method, 'POST');
  assert.equal(streamRule.url, `${fixture.expectations.baseURL}/chat/completions`);
  assert.equal(streamRule.bodyIncludes, '"stream":true');
  assert.ok(streamRule.body.trim().endsWith('data: [DONE]'));
  const streamText = streamRule.body
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .filter((data) => data !== '[DONE]')
    .map((data) => (JSON.parse(data) as { choices: Array<{ delta: { content: string } }> }).choices[0]!.delta.content)
    .join('');
  assert.equal(streamText, fixture.expectations.streamText);

  const chatRule = fixture.rules[2]!;
  assert.equal(chatRule.method, 'POST');
  assert.equal(chatRule.url, `${fixture.expectations.baseURL}/chat/completions`);
  assert.equal(chatRule.bodyIncludes, undefined);
  const chatBody = JSON.parse(chatRule.body) as { choices: Array<{ message: { content: string } }> };
  assert.equal(chatBody.choices[0]!.message.content, fixture.expectations.rewriteText);
  assert.notEqual(fixture.expectations.rewriteText, fixture.expectations.streamText, '非流式与流式固定响应应可区分');
});

test('A02 断网场景（legit）：先装替身再保存配置，保存不探测，模型列表/生成/流式均用固定响应，0 外连、替身 3 次、后台健康写盘完成', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-offline-legit-'));
  try {
    const run = runScenario('legit', dir);
    assert.equal(run.status, 0, `legit 场景应以 0 退出，signal=${String(run.signal)}\nstderr=${run.stderr}\nstdout=${run.stdout}`);
    assert.ok(run.result, '应输出 OFFLINE_SCENARIO_RESULT');
    const result = run.result!;
    assert.equal(result.mode, 'legit');
    assert.deepEqual(result.failures, []);
    assert.equal(result.ok, true);
    assert.equal(result.clean, true);
    assert.equal(result.summary!.outboundAttempts, 0);
    assert.equal(result.summary!.stubCalls, 3);
    assert.deepEqual(result.summary!.stubCallsByRule, {
      'models-list': 1,
      'chat-completions': 1,
      'chat-stream': 1,
    });
    assert.deepEqual(result.models, {
      items: ['deepseek-chat', 'deepseek-reasoner'],
      recommended: 'deepseek-chat',
      count: 2,
    });
    assert.deepEqual(result.rewrite, {
      provider: 'profile',
      model: 'deepseek-chat',
      text: result.expected!.rewriteText,
    });
    const stream = result.stream as { types: string[]; deltaText: string; doneText: string };
    assert.ok(stream.types.includes('open'));
    assert.ok(stream.types.includes('phase'));
    assert.ok(stream.types.includes('delta'));
    assert.ok(stream.types.includes('done'));
    assert.ok(!stream.types.includes('error'));
    assert.equal(stream.deltaText, result.expected!.streamText);
    assert.equal(stream.doneText, result.expected!.streamText);
    const health = result.health as { entry: { status: string; cooling: boolean } };
    assert.equal(health.entry.status, 'ok');
    assert.equal(health.entry.cooling, false);
    assert.equal(result.healthFile!.exists, true);
    assert.equal(result.healthFile!.status, 'ok');
    assert.equal(result.providersFile!.exists, true);
    assert.equal(result.providersFile!.activeIdMatches, true);

    const ledger = result.ledger;
    assert.deepEqual(ledger.outboundAttempts, []);
    assert.equal(ledger.stubCalls.length, 3);
    for (const call of ledger.stubCalls) {
      assert.equal(call.api, 'fetch');
      assert.ok(
        ['https://api.deepseek.com/models', 'https://api.deepseek.com/chat/completions'].includes(call.url),
        `替身只应打固定 URL，实际 ${call.url}`,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A02 断网场景（attack）：8 类未登记出口全部被拦并记账 8 次，assertClean() 抛错', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-offline-attack-'));
  try {
    const run = runScenario('attack', dir);
    assert.equal(run.status, 0, `attack 场景应以 0 退出，signal=${String(run.signal)}\nstderr=${run.stderr}\nstdout=${run.stdout}`);
    assert.ok(run.result, '应输出 OFFLINE_SCENARIO_RESULT');
    const result = run.result!;
    assert.equal(result.mode, 'attack');
    assert.deepEqual(result.failures, []);
    assert.equal(result.ok, true);
    const attacks = result.attacks as Array<{ api: string; blocked: boolean; code: string }>;
    assert.equal(attacks.length, 8);
    for (const attack of attacks) {
      assert.equal(attack.blocked, true, `${attack.api} 应被拦截`);
      assert.equal(attack.code, BLOCKED_CODE, `${attack.api} 错误码应为 ${BLOCKED_CODE}`);
    }
    assert.ok(
      attacks.some((item) => item.api === 'fetch-unregistered-endpoint' && item.blocked),
      '已登记 host 上的未登记端点也必须被拦（不能按 host 放行）',
    );
    assert.equal(result.summary!.outboundAttempts, 8);
    assert.equal(result.summary!.stubCalls, 0);
    assert.equal(result.assertCleanThrew, true);
    assert.equal(result.assertCleanCode, BLOCKED_CODE);
    const ledger = result.ledger;
    assert.equal(ledger.outboundAttempts.length, 8);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A02 断网场景（leak）：未登记外连不被吞掉，进程非零退出', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-offline-leak-'));
  try {
    const run = runScenario('leak', dir);
    assert.notEqual(run.status, 0, 'leak 场景必须以非零退出码失败');
    const output = `${run.stdout}\n${run.stderr}`;
    assert.ok(output.includes(BLOCKED_CODE), `输出应包含 ${BLOCKED_CODE}：${output.slice(0, 600)}`);
    assert.ok(output.includes('offline guard blocked fetch'), '应说明是断网守卫拦截了 fetch');
    assert.ok(!run.stdout.includes('LEAK_UNEXPECTED_RESPONSE'), '不得真的拿到任何响应');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A02 断网预加载：缺少规则文件时 fail-closed（进程非零退出，场景不执行）', () => {
  const env = baseEnv();
  env.DSH_PROMPT_ENHANCER_STATE_DIR = mkdtempSync(join(tmpdir(), 'pe-offline-norules-'));
  try {
    const child = spawnSync(process.execPath, ['--import', PRELOAD_URL, SCENARIO], {
      env,
      encoding: 'utf8',
      timeout: 30_000,
    });
    assert.notEqual(child.status, 0, '缺规则时 preload 应让进程失败');
    assert.ok(!(child.stdout ?? '').includes(RESULT_PREFIX), 'preload 失败后不应继续执行场景');
    assert.ok(`${child.stderr ?? ''}${child.stdout ?? ''}`.includes('DSH_OFFLINE_RULES'), '应提示缺少 DSH_OFFLINE_RULES');
  } finally {
    rmSync(env.DSH_PROMPT_ENHANCER_STATE_DIR, { recursive: true, force: true });
  }
});