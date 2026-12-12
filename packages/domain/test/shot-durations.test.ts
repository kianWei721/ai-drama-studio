import assert from 'node:assert/strict';
import test from 'node:test';
import { shotBudgetSchema } from '@ai-drama-studio/contracts';
import { computeShotBudget, normalizeShotDurations } from '../src/index.ts';

test('拆镜预算贴近四秒，同时覆盖整数可行边界', () => {
  for (const [total, min, max] of [[30_000, 6, 10], [60_000, 12, 18], [120_000, 24, 33]] as const) {
    const budget = shotBudgetSchema.parse(computeShotBudget(total));
    assert.deepEqual([budget.minShots, budget.maxShots], [min, max]);
  }
  for (const target of [4_000, 4_999, 6_001, 8_000, 29_999, 60_001, 120_000, 600_000]) {
    const budget = shotBudgetSchema.parse(computeShotBudget(target));
    assert.ok(budget.minShots <= budget.maxShots);
    assert.ok(budget.minShots * budget.maxShotDurationMs >= target);
    assert.ok(budget.maxShots * budget.minShotDurationMs <= target);
  }
});

test('极端短镜输入归一化后仍满足上下限和精确总时长', () => {
  for (const [total, count] of [[30_000, 7], [60_000, 17], [120_000, 33]] as const) {
    const inputs = Object.freeze(Array.from({ length: count }, (_, id) => Object.freeze({ id, durationMs: 1_000 })));
    const output = normalizeShotDurations(inputs, total);
    assert.equal(output.reduce((sum, item) => sum + item.durationMs, 0), total);
    assert.ok(output.every(({ durationMs }) => durationMs >= 2_500 && durationMs <= 6_000));
    assert.deepEqual(output.map(({ id }) => id), inputs.map(({ id }) => id));
    assert.ok(inputs.every(({ durationMs }) => durationMs === 1_000));
    assert.notEqual(output[0], inputs[0]);
    assert.deepEqual(output, normalizeShotDurations(inputs, total));
  }
});

test('线性缩放遇到上下限时重新分配，等余数按输入顺序处理', () => {
  const normalize = (weights: number[], target: number, bounds?: { minMs?: number; maxMs?: number }) =>
    normalizeShotDurations(weights.map((durationMs) => ({ durationMs })), target, bounds).map(({ durationMs }) => durationMs);
  assert.deepEqual(normalize([1, 100, 200, 10_000], 17_500), [2_500, 3_000, 6_000, 6_000]);
  assert.deepEqual(normalize([1, 1, 1], 10_001), [3_334, 3_334, 3_333]);
  assert.deepEqual(normalize([1, 2, 3], 15, { minMs: 1, maxMs: 10 }), [3, 5, 7]);
  assert.deepEqual(normalize([1, 100], 5_000), [2_500, 2_500]);
  assert.deepEqual(normalize([1, 100], 12_000), [6_000, 6_000]);
  assert.deepEqual(normalize([], 0), []);
});

test('拒绝非法时长、非法边界和不可满足的目标时长', () => {
  for (const target of [0, 3_999, 600_001, 30_000.2, Infinity]) assert.throws(() => computeShotBudget(target));
  for (const durationMs of [0, -1, NaN, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => normalizeShotDurations([{ durationMs }], 4_000), RangeError);
  }
  assert.throws(() => normalizeShotDurations([{ durationMs: 10 }], 6_001), RangeError);
  assert.throws(() => normalizeShotDurations([{ durationMs: 10 }], 2_499), RangeError);
  assert.throws(() => normalizeShotDurations([{ durationMs: 10 }], 4_000, { minMs: 5_000, maxMs: 4_000 }), RangeError);
  assert.throws(() => normalizeShotDurations([], 4_000), RangeError);
});
