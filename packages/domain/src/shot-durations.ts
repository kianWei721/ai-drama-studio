import { shotBudgetSchema } from '@ai-drama-studio/contracts';
import type { ShotBudget } from '@ai-drama-studio/contracts';

const MIN_SHOT_MS = 2_500;
const MAX_SHOT_MS = 6_000;
const RECOMMENDED_SHOT_MS = 4_000;

export function computeShotBudget(targetDurationMs: number): ShotBudget {
  shotBudgetSchema.shape.targetDurationMs.parse(targetDurationMs);
  const feasibleMin = Math.ceil(targetDurationMs / MAX_SHOT_MS);
  const feasibleMax = Math.min(120, Math.floor(targetDurationMs / MIN_SHOT_MS));
  // 允许略慢的节奏，快速切换最多比推荐值多三个镜头。
  const minShots = Math.min(feasibleMax, Math.ceil(targetDurationMs / (RECOMMENDED_SHOT_MS * 1.25)));
  const maxShots = Math.min(feasibleMax, Math.floor(targetDurationMs / RECOMMENDED_SHOT_MS) + 3);
  return {
    targetDurationMs,
    minShots: Math.max(feasibleMin, minShots),
    maxShots: Math.max(minShots, feasibleMin, maxShots),
    minShotDurationMs: MIN_SHOT_MS,
    maxShotDurationMs: MAX_SHOT_MS,
    recommendedShotDurationMs: RECOMMENDED_SHOT_MS,
  };
}

export function normalizeShotDurations<T extends { durationMs: number }>(
  shots: readonly T[],
  targetDurationMs: number,
  { minMs = MIN_SHOT_MS, maxMs = MAX_SHOT_MS }: { minMs?: number; maxMs?: number } = {},
): T[] {
  if (![targetDurationMs, minMs, maxMs].every(Number.isSafeInteger) || minMs <= 0 || maxMs < minMs) {
    throw new RangeError('时长及边界必须是有效的整数毫秒');
  }
  const weights = shots.map(({ durationMs }) => {
    if (!Number.isSafeInteger(durationMs) || durationMs <= 0) throw new RangeError('镜头权重必须是正整数毫秒');
    return BigInt(durationMs);
  });
  const target = BigInt(targetDurationMs);
  const min = BigInt(minMs);
  const max = BigInt(maxMs);
  if (target < min * BigInt(shots.length) || target > max * BigInt(shots.length)) {
    throw new RangeError('目标时长不在当前镜数的合法范围内');
  }
  if (target === min * BigInt(shots.length)) return shots.map((shot) => ({ ...shot, durationMs: minMs }));

  // 依比例缩放。每次跨过上下限时只调整仍可缩放的权重，精确求出公共比例。
  const milestones = weights.flatMap((weight) => [
    { bound: min, weight, entering: true },
    { bound: max, weight, entering: false },
  ]).sort((a, b) => {
    const difference = a.bound * b.weight - b.bound * a.weight;
    return difference < 0n ? -1 : difference > 0n ? 1 : 0;
  });
  let fixed = min * BigInt(shots.length);
  let scalable = 0n;
  for (const { bound, weight, entering } of milestones) {
    if (scalable > 0n && (target - fixed) * weight <= scalable * bound) break;
    fixed += entering ? -bound : bound;
    scalable += entering ? weight : -weight;
  }

  const scaled = weights.map((weight, index) => {
    const units = weight * (target - fixed);
    const clamped = units < min * scalable ? min * scalable : units > max * scalable ? max * scalable : units;
    return { index, duration: clamped / scalable, remainder: clamped % scalable };
  });
  const missing = Number(target - scaled.reduce((total, shot) => total + shot.duration, 0n));
  // 同余数按输入顺序分配，保证相同输入的输出稳定。
  scaled.toSorted((a, b) => a.remainder > b.remainder ? -1 : a.remainder < b.remainder ? 1 : a.index - b.index)
    .slice(0, missing).forEach((shot) => { shot.duration += 1n; });
  return shots.map((shot, index) => ({ ...shot, durationMs: Number(scaled[index]!.duration) }));
}
