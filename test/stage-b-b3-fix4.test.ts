import test from 'node:test';
import assert from 'node:assert/strict';
import { checkDeliveryConstraints, type DeliveryCheckResult, type DeliveryVerdict } from '../src/core/guard.js';

interface DeliveryCase {
  name: string;
  source: string;
  finalText: string;
  blocked: boolean;
  verdicts: DeliveryVerdict[];
  status?: 'pass' | 'manual' | 'blocked';
  requirementId?: string;
}

function assertDeliveryCases(cases: DeliveryCase[]): void {
  for (const row of cases) {
    const result: DeliveryCheckResult = checkDeliveryConstraints(row.source, row.finalText);
    assert.equal(result.blocked, row.blocked, `${row.name}: blocked 判定不符（${JSON.stringify(result.items)}）`);
    if (row.status) {
      assert.equal(result.status, row.status, `${row.name}: status 期望 ${row.status}，实际 ${result.status}`);
    }
    if (row.blocked) {
      assert.equal(result.status, 'blocked', `${row.name}: blocked 时状态应为 blocked`);
    } else {
      assert.notEqual(result.status, 'blocked', `${row.name}: 不得为 blocked 状态`);
      assert.equal(
        result.items.some((item) => item.verdict === 'conflict' || item.verdict === 'missing'),
        false,
        `${row.name}: 不得出现 conflict/missing：${JSON.stringify(result.items)}`,
      );
    }
    const target =
      result.items.find((item) => item.requirementId === (row.requirementId ?? 'req-1')) ??
      result.items.find((item) => item.requirementId.startsWith('req-')) ??
      result.items[0];
    assert.ok(target, `${row.name}: 缺少逐条判定项`);
    assert.ok(
      row.verdicts.includes(target.verdict),
      `${row.name}: verdict 期望 ${row.verdicts.join('/')}，实际 ${target.verdict}（${JSON.stringify(target)}）`,
    );
  }
}

test('B3-fix-4 A-59 F1 “并且”并列尾句边界：同文/简述不误阻断，否定丢失仍 conflict', () => {
  assertDeliveryCases([
    {
      name: 'A-59 F1 必须保留表头，并且不要覆盖原文件→同文',
      source: '必须保留表头，并且不要覆盖原文件。',
      finalText: '必须保留表头，并且不要覆盖原文件。',
      blocked: false,
      status: 'pass',
      verdicts: ['satisfied'],
    },
    {
      name: 'A-59 F1 必须保留表头，并且不要覆盖原文件→保留表头，不要覆盖原文件',
      source: '必须保留表头，并且不要覆盖原文件。',
      finalText: '保留表头，不要覆盖原文件。',
      blocked: false,
      status: 'pass',
      verdicts: ['satisfied', 'ambiguous'],
    },
    {
      name: 'A-59 F1 必须保留表头，并且不要覆盖原文件→保留表头，可以覆盖原文件（否定丢失）',
      source: '必须保留表头，并且不要覆盖原文件。',
      finalText: '保留表头，可以覆盖原文件。',
      blocked: true,
      status: 'blocked',
      verdicts: ['conflict'],
    },
    {
      name: 'A-59 F1 必须保留表头，并且参与活动→保留表头，并参与活动',
      source: '必须保留表头，并且参与活动。',
      finalText: '保留表头，并参与活动。',
      blocked: false,
      status: 'pass',
      verdicts: ['satisfied'],
    },
    {
      name: 'A-59 F1 必须保留表头，并且参与活动→保留表头，并参加活动（同义改述转人工）',
      source: '必须保留表头，并且参与活动。',
      finalText: '保留表头，并参加活动。',
      blocked: false,
      status: 'manual',
      verdicts: ['ambiguous'],
    },
    {
      name: 'A-59 F1 必须保留表头，并且参与活动→保留表头（尾句丢失）',
      source: '必须保留表头，并且参与活动。',
      finalText: '保留表头。',
      blocked: true,
      status: 'blocked',
      verdicts: ['missing', 'conflict'],
    },
  ]);
});

test('B3-fix-4 A-59 F2 “而且”并列尾句纳入校验：丢尾句不得漏放，否定方向正确判定', () => {
  assertDeliveryCases([
    {
      name: 'A-59 F2 必须保留表头，而且参与活动→保留表头（修前漏放）',
      source: '必须保留表头，而且参与活动。',
      finalText: '保留表头。',
      blocked: true,
      status: 'blocked',
      verdicts: ['missing', 'conflict'],
    },
    {
      name: 'A-59 F2 必须保留表头，而且参与活动→同文',
      source: '必须保留表头，而且参与活动。',
      finalText: '必须保留表头，而且参与活动。',
      blocked: false,
      status: 'pass',
      verdicts: ['satisfied'],
    },
    {
      name: 'A-59 F2 必须保留表头，而且不要覆盖原文件→保留表头，可以覆盖原文件（否定丢失）',
      source: '必须保留表头，而且不要覆盖原文件。',
      finalText: '保留表头，可以覆盖原文件。',
      blocked: true,
      status: 'blocked',
      verdicts: ['conflict'],
    },
    {
      name: 'A-59 F2 必须保留表头，而且不要覆盖原文件→保留表头，不要覆盖原文件',
      source: '必须保留表头，而且不要覆盖原文件。',
      finalText: '保留表头，不要覆盖原文件。',
      blocked: false,
      status: 'pass',
      verdicts: ['satisfied', 'ambiguous'],
    },
  ]);
});