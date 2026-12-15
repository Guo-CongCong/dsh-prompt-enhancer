import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyAttachFailure, classifyRunFailure, evaluateReleaseChecklist, renderJunitXml } from '../src/eval/attach.js';

test('attach 失败分类：连接拒绝报 unreachable，超时报 timeout，不能都算超时', () => {
  const refused = Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9230'), { code: 'ECONNREFUSED' }),
  });
  assert.equal(classifyAttachFailure(refused).code, 'attach_unreachable');
  assert.match(classifyAttachFailure(refused).detail, /ECONNREFUSED/);

  const timeout = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
  assert.equal(classifyAttachFailure(timeout).code, 'attach_timeout');
});

test('RELEASE 检查单：版本/双跑/同模型/上限/约束/锚点/落盘全过才 pass', () => {
  const base = {
    expectedVersion: '0.37.0',
    stateVersion: '0.37.0',
    mountVersion: '0.37.0',
    previewMounted: true,
    expand: { ok: true, provider: 'profile', model: 'kimi-k3' },
    refine: {
      ok: true,
      provider: 'profile',
      model: 'kimi-k3',
      text: `${'字'.repeat(280)}${'A'.repeat(50)}`,
      autoCompressed: 'ok',
    },
    verdict: {
      pass: true,
      capRespected: true,
      capChars: 300,
      lengthUnit: 'hanzi' as const,
      mustKeepHit: 1,
      sectionsHit: 1,
      anchorCoverage: 0.8,
    },
    persisted: true,
  };
  const passed = evaluateReleaseChecklist(base);
  assert.equal(passed.pass, true, JSON.stringify(passed.checks));
  assert.equal(passed.checks.length, 9);
  assert.match(passed.checks.find((item) => item.name === '300 字上限')?.detail ?? '', /chars=280 .*unit=hanzi/);

  const missingAnchor = evaluateReleaseChecklist({
    ...base,
    verdict: { ...base.verdict, anchorCoverage: 0.67 },
  });
  assert.equal(missingAnchor.pass, false);
  assert.equal(missingAnchor.checks.find((item) => item.name === '约束锚点 ≥80%')?.ok, false);

  const overCap = evaluateReleaseChecklist({
    ...base,
    refine: { ...base.refine, text: '字'.repeat(340), autoCompressed: 'failed' },
    verdict: { ...base.verdict, capRespected: false },
  });
  assert.equal(overCap.pass, false);
  assert.equal(overCap.checks.find((item) => item.name === '300 字上限')?.ok, false);
});

test('真机失败四分类：attach / 模型 / 上限 / 约束各有明确归口', () => {
  const base = {
    expectedVersion: '0.38.0',
    stateVersion: '0.38.0',
    mountVersion: '0.38.0',
    previewMounted: true,
    expand: { ok: true, provider: 'profile', model: 'kimi-k3' },
    refine: { ok: true, provider: 'profile', model: 'kimi-k3', text: '目标\n- 300 字', autoCompressed: 'ok' },
    verdict: { pass: true, capRespected: true, capChars: 300, mustKeepHit: 1, sectionsHit: 1, anchorCoverage: 0.9 },
    persisted: true,
  };
  const passed = evaluateReleaseChecklist(base);
  assert.equal(passed.pass, true);

  assert.equal(
    classifyRunFailure({ attachFailure: { code: 'attach_timeout', detail: 'timeout' } }),
    'attach_unreachable',
  );
  assert.equal(
    classifyRunFailure({
      expand: { ok: false, provider: 'local-template', error: 'HTTP_429 suspended due to insufficient balance' },
      refine: { ok: false, provider: 'local-template', error: 'local' },
    }),
    'model_unavailable',
  );
  assert.equal(
    classifyRunFailure({
      expand: base.expand,
      refine: base.refine,
      checklist: evaluateReleaseChecklist({
        ...base,
        refine: { ...base.refine, text: '字'.repeat(340), autoCompressed: 'failed' },
        verdict: { ...base.verdict, capRespected: false },
      }),
    }),
    'cap_failed',
  );
  assert.equal(
    classifyRunFailure({
      expand: base.expand,
      refine: base.refine,
      checklist: evaluateReleaseChecklist({ ...base, verdict: { ...base.verdict, anchorCoverage: 0.6 } }),
    }),
    'constraints_lost',
  );
  assert.equal(classifyRunFailure({ expand: base.expand, refine: base.refine, checklist: passed }), null);
});

test('JUnit XML：9 项检查单可被 CI 读取，失败项带分类', () => {
  const checklist = evaluateReleaseChecklist({
    expectedVersion: '0.38.0',
    stateVersion: '0.37.0',
    mountVersion: '0.37.0',
    previewMounted: false,
    expand: { ok: false, provider: 'local-template' },
    refine: { ok: false, provider: 'local-template', text: '字'.repeat(340), autoCompressed: 'failed' },
    verdict: { pass: false, capRespected: false, capChars: 300, mustKeepHit: 0, sectionsHit: 0, anchorCoverage: 0 },
    persisted: false,
  });
  const xml = renderJunitXml({
    suite: '0.38.0-real-host',
    checks: checklist.checks,
    failure: 'model_unavailable',
    detail: 'Kimi HTTP_429',
    durationMs: 1234,
  });
  assert.match(xml, /<testsuite name="0\.38\.0-real-host" tests="9" failures="9"/);
  assert.match(xml, /failure="model_unavailable"/);
  assert.match(xml, /<testcase classname="0\.38\.0-real-host" name="版本一致"/);
  assert.match(xml, /<failure message="model_unavailable: expected=0\.38\.0 state=0\.37\.0 mount=0\.37\.0">/);
  assert.match(xml, /<\/testsuite>\n$/);
});
