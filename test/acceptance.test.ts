import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyPreflight, decideAcceptance, isEvidenceFresh } from '../src/eval/acceptance.js';

function offlineGates(status = 'pass') {
  return Array.from({ length: 12 }, (_, index) => ({
    id: `offline-${index + 1}`,
    kind: 'offline' as const,
    required: true,
    status: status as 'pass' | 'fail' | 'not_run' | 'blocked' | 'stale',
  }));
}

const live = (id: string, status: 'blocked' | 'not_run' | 'pass') => ({
  id,
  kind: 'live' as const,
  required: true,
  status,
});

test('验收：离线全过 + live 外部阻断 = conditional，且 unverified 恰好四项', () => {
  const result = decideAcceptance([
    ...offlineGates(),
    live('real-host', 'blocked'),
    live('lowcap', 'blocked'),
    live('sample30', 'not_run'),
    live('github-cold', 'blocked'),
  ]);
  assert.equal(result.decision, 'conditional');
  assert.deepEqual(result.unverified, ['real-host', 'lowcap', 'sample30', 'github-cold']);
  assert.match(result.reasons.join('；'), /外部阻断/);
});

test('验收：stale 证据一票否决，不能拿旧 mtime 冒充 pass', () => {
  const gates = [...offlineGates()];
  gates[3] = { ...gates[3], status: 'stale' };
  const result = decideAcceptance([...gates, live('real-host', 'blocked'), live('lowcap', 'blocked'), live('sample30', 'not_run'), live('github-cold', 'blocked')]);
  assert.equal(result.decision, 'no_go');
  assert.match(result.reasons.join('；'), /stale/);
});

test('验收：live 产品失败 = no_go，即使离线全过', () => {
  const result = decideAcceptance([
    ...offlineGates(),
    live('real-host', 'blocked'),
    live('lowcap', 'blocked'),
    live('sample30', 'not_run'),
    { id: 'github-cold', kind: 'live', required: true, status: 'fail' },
  ]);
  assert.equal(result.decision, 'no_go');
  assert.match(result.reasons.join('；'), /live 产品失败/);
});

test('preflight 四态：no_host / no_model / model_unavailable / model_ok，且新鲜度有边界', () => {
  assert.equal(classifyPreflight({ reachable: false, stateOk: false, activeProvider: null, hasApiKey: false }).status, 'no_host');
  assert.equal(classifyPreflight({ reachable: true, stateOk: true, activeProvider: null, hasApiKey: false }).status, 'no_model');
  assert.equal(
    classifyPreflight({ reachable: true, stateOk: true, activeProvider: 'kimi-k3', hasApiKey: true, testOk: false, testError: '402' }).status,
    'model_unavailable',
  );
  assert.equal(classifyPreflight({ reachable: true, stateOk: true, activeProvider: 'kimi-k3', hasApiKey: true, testOk: true }).status, 'model_ok');
  assert.equal(isEvidenceFresh(1000, 1000), true);
  assert.equal(isEvidenceFresh(999, 1000), false);
});
