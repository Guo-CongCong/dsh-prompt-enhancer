import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkDeliveryConstraints, type DeliveryCheckResult, type DeliveryVerdict } from '../src/core/guard.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const regression = JSON.parse(readFileSync(join(ROOT, 'test', 'stage-a', 'regression-r01-r08.json'), 'utf8')) as {
  items: Array<{ id: string; input: { raw: string } }>;
};

function rawOf(id: string): string {
  const found = regression.items.find((item) => item.id === id);
  assert.ok(found, `缺少回归输入 ${id}`);
  return found.input.raw;
}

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
    assert.equal(result.status, row.blocked ? 'blocked' : result.status, `${row.name}: blocked 时状态应为 blocked`);
    if (!row.blocked) {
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

const R01 = rawOf('R01');

test('B3-fix-2 F1 全局否定边界：词内“未/别”不再误当否定，真反转仍 blocked', () => {
  assertDeliveryCases([
    // 真否定反例：未来/特别/分别中的“未/别”不得放行
    {
      name: 'F1 未来≠未否定',
      source: '不得暂停清仓款。',
      finalText: '未来可以暂停清仓款。',
      blocked: true,
      verdicts: ['conflict'],
    },
    {
      name: 'F1 特别≠别否定',
      source: '不得暂停清仓款。',
      finalText: '特别说明：可以暂停清仓款。',
      blocked: true,
      verdicts: ['conflict'],
    },
    {
      name: 'F1 分别≠别否定',
      source: '不得暂停清仓款。',
      finalText: '请分别暂停清仓款。',
      blocked: true,
      verdicts: ['conflict'],
    },
    {
      name: 'F1 不要附示例→特别说明可以附示例',
      source: '不要附示例。',
      finalText: '特别说明：可以附示例。',
      blocked: true,
      verdicts: ['conflict'],
    },
    {
      name: 'F1 不要附示例→未来可以附示例',
      source: '不要附示例。',
      finalText: '未来可以附示例。',
      blocked: true,
      verdicts: ['conflict'],
    },
    // 对照：直接反转否定仍 blocked
    {
      name: 'F1 对照：可以暂停清仓款',
      source: '不得暂停清仓款。',
      finalText: '可以暂停清仓款。',
      blocked: true,
      verdicts: ['conflict'],
    },
    {
      name: 'F1 对照：清仓款可以暂停',
      source: '不得暂停清仓款。',
      finalText: '清仓款可以暂停。',
      blocked: true,
      verdicts: ['conflict'],
    },
    {
      name: 'F1 倒装+分别：词内别不得当否定',
      source: '不得暂停清仓款。',
      finalText: '清仓款请分别暂停。',
      blocked: true,
      verdicts: ['conflict'],
    },
    // 真否定仍满足
    {
      name: 'F1 尚未是明确否定',
      source: '不得暂停清仓款。',
      finalText: '尚未暂停清仓款。',
      blocked: false,
      verdicts: ['satisfied'],
    },
    {
      name: 'F1 不要暂停清仓款仍满足',
      source: '不得暂停清仓款。',
      finalText: '不要暂停清仓款。',
      blocked: false,
      verdicts: ['satisfied'],
    },
    {
      name: 'F1 清仓款不得暂停仍满足',
      source: '不得暂停清仓款。',
      finalText: '清仓款不得暂停。',
      blocked: false,
      verdicts: ['satisfied'],
    },
  ]);
});

test('B3-fix-2 F2 分句作用域：上一分句的否定不污染下一分句，词内非否定不误伤', () => {
  assertDeliveryCases([
    // 跨分句正向：不得 blocked/conflict/missing
    {
      name: 'F2 不要改动原始数据，保留表头',
      source: '必须保留表头。',
      finalText: '不要改动原始数据，保留表头。',
      blocked: false,
      verdicts: ['satisfied', 'ambiguous'],
    },
    {
      name: 'F2 不得修改原表，保留表头',
      source: '必须保留表头。',
      finalText: '不得修改原表，保留表头。',
      blocked: false,
      verdicts: ['satisfied', 'ambiguous'],
    },
    {
      name: 'F2 分号分句同样隔离否定',
      source: '必须保留表头。',
      finalText: '不得修改原表；保留表头。',
      blocked: false,
      verdicts: ['satisfied', 'ambiguous'],
    },
    // 非否定词不误伤：特别/分别/未来
    {
      name: 'F2 请特别完整地保留表头',
      source: '必须保留表头。',
      finalText: '请特别完整地保留表头。',
      blocked: false,
      verdicts: ['satisfied', 'ambiguous'],
    },
    {
      name: 'F2 请分别保留表头',
      source: '必须保留表头。',
      finalText: '请分别保留表头。',
      blocked: false,
      verdicts: ['satisfied', 'ambiguous'],
    },
    {
      name: 'F2 未来版本保留表头',
      source: '必须保留表头。',
      finalText: '未来版本保留表头。',
      blocked: false,
      verdicts: ['satisfied', 'ambiguous'],
    },
    {
      name: 'F2 务必保留表头',
      source: '必须保留表头。',
      finalText: '务必保留表头。',
      blocked: false,
      verdicts: ['satisfied', 'ambiguous'],
    },
    // 真反转仍 blocked/conflict
    {
      name: 'F2 不需要保留表头',
      source: '必须保留表头。',
      finalText: '不需要保留表头。',
      blocked: true,
      verdicts: ['conflict'],
    },
    {
      name: 'F2 不保留表头',
      source: '必须保留表头。',
      finalText: '不保留表头。',
      blocked: true,
      verdicts: ['conflict'],
    },
    {
      name: 'F2 禁止保留表头',
      source: '必须保留表头。',
      finalText: '禁止保留表头。',
      blocked: true,
      verdicts: ['conflict'],
    },
    {
      name: 'F2 未来不需要保留表头',
      source: '必须保留表头。',
      finalText: '未来不需要保留表头。',
      blocked: true,
      verdicts: ['conflict'],
    },
  ]);
});

test('B3-fix-2 F3 枚举连接词局部归一：ACOS 三种写法等价，参与/及时等词内字不被删', () => {
  assertDeliveryCases([
    {
      name: 'F3 必须保留表头，并参与活动→同文',
      source: '必须保留表头，并参与活动。',
      finalText: '必须保留表头，并参与活动。',
      blocked: false,
      verdicts: ['satisfied'],
    },
    {
      name: 'F3 必须保留表头，并参与活动→保留表头，并参与活动',
      source: '必须保留表头，并参与活动。',
      finalText: '保留表头，并参与活动。',
      blocked: false,
      verdicts: ['satisfied'],
    },
    {
      name: 'F3 删除词内字“与”→参活动不得 satisfied',
      source: '必须保留表头，并参与活动。',
      finalText: '保留表头，并参活动。',
      blocked: true,
      verdicts: ['missing', 'conflict'],
    },
  ]);

  const base = [
    '请分析美国站近30天的亚马逊广告报表，',
    '按活动分组，',
    '列出 CPC、CTR、{metrics}，',
    '找出高花费无订单的关键词并给出操作建议。',
    '{budget}{pause}',
  ].join('');
  const r01Variants = [
    base
      .replace('{metrics}', 'ACOS、转化率')
      .replace('{budget}', '每个活动日预算不超过5美元，')
      .replace('{pause}', '不得暂停清仓款。'),
    base
      .replace('{metrics}', 'ACOS 和转化率')
      .replace('{budget}', '预算上限为 5 美元，')
      .replace('{pause}', '不要暂停清仓款。'),
    base
      .replace('{metrics}', 'ACOS 与转化率')
      .replace('{budget}', '预算上限为 5 美元，')
      .replace('{pause}', '清仓款不得暂停。'),
  ];
  for (const finalText of r01Variants) {
    const result = checkDeliveryConstraints(R01, finalText);
    assert.equal(result.blocked, false, `F3 R01 三写法应等价不 blocked：${finalText}`);
    assert.equal(result.status, 'pass', `F3 R01 三写法应 pass：${finalText}`);
    assert.equal(
      result.items.some((item) => item.verdict === 'conflict' || item.verdict === 'missing'),
      false,
      `F3 R01 三写法不得有 conflict/missing：${JSON.stringify(result.items.filter((item) => item.verdict !== 'satisfied'))}`,
    );
  }

  const enumSource = '请分析广告数据，必须列出 ACOS 和转化率。';
  for (const finalText of ['请分析广告数据，列出 ACOS、转化率。', '请分析广告数据，列出 ACOS 与转化率。']) {
    const result = checkDeliveryConstraints(enumSource, finalText);
    assert.equal(result.blocked, false, `F3 枚举等价不得 blocked：${finalText}`);
    assert.equal(result.status, 'pass', `F3 枚举等价应 pass：${finalText}`);
  }
});