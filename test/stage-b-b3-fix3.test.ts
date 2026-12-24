import test from 'node:test';
import assert from 'node:assert/strict';
import { checkDeliveryConstraints, type DeliveryCheckResult, type DeliveryVerdict } from '../src/core/guard.js';

interface DeliveryCase {
  name: string;
  source: string;
  finalText: string;
  blocked: boolean;
  verdicts: DeliveryVerdict[];
  requirementId?: string;
}

function assertDeliveryCases(cases: DeliveryCase[]): void {
  for (const row of cases) {
    const result: DeliveryCheckResult = checkDeliveryConstraints(row.source, row.finalText);
    assert.equal(result.blocked, row.blocked, `${row.name}: blocked 判定不符（${JSON.stringify(result.items)}）`);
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

test('B3-fix-3 A-58 F1 并列尾句同义改述转 ambiguous，缺字/漏字与实质丢失仍 blocked', () => {
  assertDeliveryCases([
    // 同义改述：同长度、共享内容足够、非更短有序子序列；不得 blocked/conflict/missing
    {
      name: 'A-58 F1 保持原有列顺序→维持原有列顺序（完整句）',
      source: '必须保留表头，并保持原有列顺序。',
      finalText: '必须保留表头，并维持原有列顺序。',
      blocked: false,
      verdicts: ['satisfied', 'ambiguous'],
    },
    {
      name: 'A-58 F1 保持原有列顺序→维持原有列顺序（省略必须）',
      source: '必须保留表头，并保持原有列顺序。',
      finalText: '保留表头，维持原有列顺序。',
      blocked: false,
      verdicts: ['satisfied', 'ambiguous'],
    },
    {
      name: 'A-58 F1 参与活动→参加活动',
      source: '必须保留表头，并参与活动。',
      finalText: '保留表头，并参加活动。',
      blocked: false,
      verdicts: ['satisfied', 'ambiguous'],
    },
    {
      name: 'A-58 F1 核对数据→检查数据',
      source: '必须保留表头，并核对数据。',
      finalText: '保留表头，并检查数据。',
      blocked: false,
      verdicts: ['satisfied', 'ambiguous'],
    },
    {
      name: 'A-58 F1 维持原有顺序→保持原有顺序',
      source: '必须保留表头，并维持原有顺序。',
      finalText: '保留表头，并保持原有顺序。',
      blocked: false,
      verdicts: ['satisfied', 'ambiguous'],
    },
    // 缺字/漏字：短于尾句的有序子序列必须保持 blocked，不得降为 ambiguous
    {
      name: 'A-58 F1 参与活动→参活动（缺字）必须 blocked',
      source: '必须保留表头，并参与活动。',
      finalText: '保留表头，并参活动。',
      blocked: true,
      verdicts: ['missing', 'conflict'],
    },
    {
      name: 'A-58 F1 参与活动→参活动（无连接词缺字）必须 blocked',
      source: '必须保留表头，并参与活动。',
      finalText: '保留表头，参活动。',
      blocked: true,
      verdicts: ['missing', 'conflict'],
    },
    // 尾句实质内容消失：不得 ambiguous/satisfied
    {
      name: 'A-58 F1 参与活动整段丢失',
      source: '必须保留表头，并参与活动。',
      finalText: '保留表头。',
      blocked: true,
      verdicts: ['missing', 'conflict'],
    },
    {
      name: 'A-58 F1 保持原有列顺序整段丢失',
      source: '必须保留表头，并保持原有列顺序。',
      finalText: '保留表头。',
      blocked: true,
      verdicts: ['missing', 'conflict'],
    },
  ]);
});

test('B3-fix-3 A-58 F2 尾句否定方向核对：正向被否定与否定丢失均 conflict，否定保留不 blocked', () => {
  assertDeliveryCases([
    // 正向尾句被否定：conflict/blocked
    {
      name: 'A-58 F2 核对数据→不要核对数据',
      source: '必须保留表头，并核对数据。',
      finalText: '保留表头，不要核对数据。',
      blocked: true,
      verdicts: ['conflict'],
    },
    {
      name: 'A-58 F2 核对数据→禁止核对数据',
      source: '必须保留表头，并核对数据。',
      finalText: '保留表头，禁止核对数据。',
      blocked: true,
      verdicts: ['conflict'],
    },
    {
      name: 'A-58 F2 参与活动→不要参与活动',
      source: '必须保留表头，并参与活动。',
      finalText: '保留表头，不要参与活动。',
      blocked: true,
      verdicts: ['conflict'],
    },
    {
      name: 'A-58 F2 保持原有列顺序→不要保持原有列顺序',
      source: '必须保留表头，并保持原有列顺序。',
      finalText: '保留表头，不要保持原有列顺序。',
      blocked: true,
      verdicts: ['conflict'],
    },
    {
      name: 'A-58 F2 同义改述被否定：核对数据→不要检查数据',
      source: '必须保留表头，并核对数据。',
      finalText: '保留表头，不要检查数据。',
      blocked: true,
      verdicts: ['conflict'],
    },
    // 否定尾句：丢失否定 conflict/blocked，保留否定不 blocked
    {
      name: 'A-58 F2 否定尾句丢失否定',
      source: '必须保留表头，并不得暂停清仓款。',
      finalText: '保留表头，暂停清仓款。',
      blocked: true,
      verdicts: ['conflict'],
    },
    {
      name: 'A-58 F2 否定尾句保留否定',
      source: '必须保留表头，并不得暂停清仓款。',
      finalText: '保留表头，不得暂停清仓款。',
      blocked: false,
      verdicts: ['satisfied', 'ambiguous'],
    },
  ]);
});