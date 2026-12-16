import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  artifactReviewViewSchema, episodeMetricViewSchema, internalCostReconciliationBucketSchema,
  modelComparisonRowSchema, productionModelComparisonResponseSchema, shotMetricViewSchema,
  submitArtifactReviewRequestSchema,
} from '../src/index.ts';

describe('Stage 5A 生产复盘与指标契约（F38–F41 & G10）', () => {
  test('submitArtifactReviewRequestSchema 强制返工原因不变式', () => {
    assert.ok(submitArtifactReviewRequestSchema.safeParse({ decision: 'adopted' }).success);
    assert.ok(submitArtifactReviewRequestSchema.safeParse({
      decision: 'rework',
      reworkReason: 'model_defect',
      reworkNote: '手部畸变',
    }).success);
    // rework 缺少 reworkReason 必拒
    assert.equal(submitArtifactReviewRequestSchema.safeParse({ decision: 'rework' }).success, false);
    // 非 rework 携带 reworkReason 必拒
    assert.equal(submitArtifactReviewRequestSchema.safeParse({
      decision: 'adopted',
      reworkReason: 'model_defect',
    }).success, false);
    // 禁止未知字段
    assert.equal(submitArtifactReviewRequestSchema.safeParse({
      decision: 'candidate',
      costMicros: 100,
    }).success, false);
  });

  test('公开指标与模型对比契约严禁暴露 costMicros、排名或打分字段（G10 & F41）', () => {
    const validShot = {
      shotId: 's1',
      episodeId: 'e1',
      position: 0,
      title: '镜 1',
      plannedDurationMs: 5000,
      effectiveDurationMs: 5000,
      hasValidDuration: true,
      primaryArtifactId: 'a1',
      adoptedMatchesPrimary: true,
      artifactCounts: { total: 1, unreviewed: 0, candidate: 0, adopted: 1, discarded: 0, rework: 0 },
      taskCounts: { total: 1, succeeded: 1, failed: 0, canceled: 0, skipped: 0, inFlight: 0 },
      byCurrency: [{
        currency: 'CNY' as const,
        estimatedPoints: 0,
        actualSettledPoints: 20,
        refundedPoints: 0,
        unknownPoints: 0,
        pointsPerSecond: 4,
      }],
    };
    assert.ok(shotMetricViewSchema.safeParse(validShot).success);
    assert.equal(shotMetricViewSchema.safeParse({ ...validShot, costMicros: 1000 }).success, false);
    assert.equal(shotMetricViewSchema.safeParse({
      ...validShot,
      byCurrency: [{ ...validShot.byCurrency[0], cost_micros: 1000 }],
    }).success, false);

    const validEpisode = {
      episodeId: 'e1',
      position: 0,
      title: '第 1 集',
      shotCount: 1,
      plannedDurationMs: 5000,
      effectiveDurationMs: 0,
      hasValidDuration: false,
      adoptedShotCount: 0,
      primaryMatchedShotCount: 0,
      artifactCounts: { total: 0, unreviewed: 0, candidate: 0, adopted: 0, discarded: 0, rework: 0 },
      byCurrency: [],
    };
    assert.ok(episodeMetricViewSchema.safeParse(validEpisode).success);
    assert.equal(episodeMetricViewSchema.safeParse({ ...validEpisode, costMicros: 0 }).success, false);

    const validModelRow = {
      engineId: 'cn.zhipu.cogview-3-flash',
      taskKind: 'keyframe_image' as const,
      difficultyTier: 'ref_0_1' as const,
      currency: 'CNY' as const,
      sampleTasks: 2,
      succeededArtifacts: 2,
      taskFailedCount: 0,
      artifactTechFailureCount: 0,
      unreviewedCount: 0,
      candidateCount: 0,
      adoptedCount: 1,
      discardedCount: 0,
      reworkCount: 1,
      decidedCount: 2,
      reviewCoverageRate: 1,
      adoptionRate: 0.5,
      totalSettledPoints: 40,
      avgPointsPerSucceededArtifact: 20,
    };
    assert.ok(modelComparisonRowSchema.safeParse(validModelRow).success);
    assert.equal(modelComparisonRowSchema.safeParse({ ...validModelRow, rank: 1 }).success, false);
    assert.equal(modelComparisonRowSchema.safeParse({ ...validModelRow, score: 95 }).success, false);
    assert.equal(modelComparisonRowSchema.safeParse({ ...validModelRow, costMicros: 500 }).success, false);

    assert.ok(productionModelComparisonResponseSchema.safeParse({
      productionId: 'p1',
      descriptiveOnly: true,
      groups: [validModelRow],
    }).success);
    assert.equal(productionModelComparisonResponseSchema.safeParse({
      productionId: 'p1',
      descriptiveOnly: false,
      groups: [validModelRow],
    }).success, false);

    assert.equal(artifactReviewViewSchema.safeParse({
      artifactId: 'a1',
      nodeId: 'n1',
      nodeTitle: '关键帧',
      slotRole: 'keyframe',
      shotId: 's1',
      shotPosition: 0,
      shotTitle: '镜 1',
      rev: 1,
      mediaKind: 'image',
      mediaType: 'image/png',
      blobDigest: 'a'.repeat(64),
      engineId: 'cn.zhipu.cogview-3-flash',
      taskKind: 'keyframe_image',
      difficultyTier: 'ref_0_1',
      parentArtifactId: null,
      successorArtifactIds: [],
      displayStatus: 'unreviewed',
      currentReview: null,
      history: [],
      isShotPrimary: false,
      createdAt: new Date().toISOString(),
      costMicros: 123,
    }).success, false);
  });

  test('内部对账汇总契约校验通过', () => {
    assert.ok(internalCostReconciliationBucketSchema.safeParse({
      currency: 'CNY',
      estimatedCount: 3,
      estimatedCostMicros: '150000',
      actualReconciledCount: 1,
      actualReconciledCostMicros: '48000',
      unknownCount: 0,
    }).success);
  });
});
