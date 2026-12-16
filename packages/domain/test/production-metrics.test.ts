import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  computeEpisodeMetrics, computeInternalCostReconciliationSummary, computeModelComparison,
  computeShotMetrics, inferDifficultyTier, inferMetricTaskKind,
} from '../src/index.ts';

describe('Stage 5A 生产指标与模型描述统计纯函数（F40–F41）', () => {
  test('inferMetricTaskKind 与 inferDifficultyTier 覆盖全部业务场景', () => {
    assert.equal(inferMetricTaskKind({ kind: 'visual', slotRole: 'keyframe', mediaKind: 'image' }), 'keyframe_image');
    assert.equal(inferMetricTaskKind({ kind: 'visual', slotRole: 'motion', mediaKind: 'video' }), 'motion_video');
    assert.equal(inferMetricTaskKind({ kind: 'sound', slotRole: 'voice', mediaKind: 'audio' }), 'voice_audio');
    assert.equal(inferMetricTaskKind({ kind: 'visual', slotRole: null, mediaKind: 'image' }), 'autonomous_visual');
    assert.equal(inferMetricTaskKind({ kind: 'prose', slotRole: null, mediaKind: 'text' }), 'autonomous_prose');
    assert.equal(inferMetricTaskKind({ kind: 'sound', slotRole: null, mediaKind: 'audio' }), 'autonomous_sound');

    assert.equal(inferDifficultyTier({ mediaKind: 'image', referenceCount: 0 }), 'ref_0_1');
    assert.equal(inferDifficultyTier({ mediaKind: 'image', referenceCount: 1 }), 'ref_0_1');
    assert.equal(inferDifficultyTier({ mediaKind: 'image', referenceCount: 3 }), 'ref_2_4');
    assert.equal(inferDifficultyTier({ mediaKind: 'video', referenceCount: 5 }), 'ref_5_plus');
    assert.equal(inferDifficultyTier({ mediaKind: 'text', textLength: 800 }), 'short_script');
    assert.equal(inferDifficultyTier({ mediaKind: 'text', textLength: 2_400 }), 'long_script');
  });

  test('computeShotMetrics / computeEpisodeMetrics：分币种估算/实付/退款/未知分列，有效时长为 0 时每秒点数为 null', () => {
    const episodes = [{ episodeId: 'ep1', position: 0, title: '第 1 集', targetDurationMs: 10_000 }];
    const shots = [
      { shotId: 's1', episodeId: 'ep1', position: 0, title: '镜 1', durationMs: 5_000, primaryArtifactId: 'a2' },
      { shotId: 's2', episodeId: 'ep1', position: 1, title: '镜 2（未出片）', durationMs: 4_000, primaryArtifactId: null },
    ];
    const tasks = [
      // s1: 2 笔实付结算 + 1 笔失败退款 + 1 笔在途估算
      { taskId: 't1', nodeId: 'n1', shotId: 's1', engineId: 'eng-img', taskKind: 'keyframe_image' as const, difficultyTier: 'ref_0_1' as const, status: 'succeeded' as const },
      { taskId: 't2', nodeId: 'n1', shotId: 's1', engineId: 'eng-img', taskKind: 'keyframe_image' as const, difficultyTier: 'ref_0_1' as const, status: 'succeeded' as const },
      { taskId: 't3', nodeId: 'n1', shotId: 's1', engineId: 'eng-img', taskKind: 'keyframe_image' as const, difficultyTier: 'ref_0_1' as const, status: 'failed' as const },
      { taskId: 't4', nodeId: 'n1', shotId: 's1', engineId: 'eng-img', taskKind: 'keyframe_image' as const, difficultyTier: 'ref_0_1' as const, status: 'running' as const },
      // s2: 终态未结算未退款 -> 严禁计入实付，必须进入 unknownPoints，且有效时长为 0 -> pointsPerSecond = null
      { taskId: 't5', nodeId: 'n2', shotId: 's2', engineId: 'eng-vid', taskKind: 'motion_video' as const, difficultyTier: 'ref_0_1' as const, status: 'failed' as const },
    ];
    const artifacts = [
      { artifactId: 'a1', taskId: 't1', nodeId: 'n1', shotId: 's1', engineId: 'eng-img', taskKind: 'keyframe_image' as const, difficultyTier: 'ref_0_1' as const, reviewDecision: 'rework' as const, reworkReason: 'model_defect' as const },
      { artifactId: 'a2', taskId: 't2', nodeId: 'n1', shotId: 's1', engineId: 'eng-img', taskKind: 'keyframe_image' as const, difficultyTier: 'ref_0_1' as const, reviewDecision: 'adopted' as const, reworkReason: null },
    ];
    const ledgerEntries = [
      { taskId: 't1', kind: 'reserve' as const, currency: 'CNY' as const, points: -10, settledPoints: null },
      { taskId: 't1', kind: 'settle' as const, currency: 'CNY' as const, points: 0, settledPoints: 10 },
      { taskId: 't2', kind: 'reserve' as const, currency: 'CNY' as const, points: -15, settledPoints: null },
      { taskId: 't2', kind: 'settle' as const, currency: 'CNY' as const, points: 0, settledPoints: 15 },
      { taskId: 't3', kind: 'reserve' as const, currency: 'CNY' as const, points: -10, settledPoints: null },
      { taskId: 't3', kind: 'refund' as const, currency: 'CNY' as const, points: 10, settledPoints: null },
      { taskId: 't4', kind: 'reserve' as const, currency: 'CNY' as const, points: -8, settledPoints: null },
      { taskId: 't5', kind: 'reserve' as const, currency: 'USD' as const, points: -12, settledPoints: null },
    ];

    const shotRes = computeShotMetrics({ shots, tasks, artifacts, ledgerEntries });
    assert.equal(shotRes.length, 2);
    const s1 = shotRes[0]!;
    assert.equal(s1.effectiveDurationMs, 5_000);
    assert.equal(s1.hasValidDuration, true);
    assert.equal(s1.adoptedMatchesPrimary, true);
    assert.deepEqual(s1.byCurrency, [{
      currency: 'CNY',
      estimatedPoints: 8,
      actualSettledPoints: 25,
      refundedPoints: 10,
      unknownPoints: 0,
      pointsPerSecond: 5,
    }]);

    const s2 = shotRes[1]!;
    assert.equal(s2.effectiveDurationMs, 0);
    assert.equal(s2.hasValidDuration, false);
    assert.equal(s2.adoptedMatchesPrimary, null);
    assert.deepEqual(s2.byCurrency, [{
      currency: 'USD',
      estimatedPoints: 0,
      actualSettledPoints: 0,
      refundedPoints: 0,
      unknownPoints: 12,
      pointsPerSecond: null,
    }]);

    const epRes = computeEpisodeMetrics({ episodes, shots, tasks, artifacts, ledgerEntries });
    assert.equal(epRes.length, 1);
    const ep1 = epRes[0]!;
    assert.equal(ep1.plannedDurationMs, 9_000);
    assert.equal(ep1.effectiveDurationMs, 5_000);
    assert.equal(ep1.adoptedShotCount, 1);
    assert.equal(ep1.primaryMatchedShotCount, 1);
    assert.equal(ep1.byCurrency.length, 2);
    assert.equal(ep1.byCurrency[0]?.currency, 'CNY');
    assert.equal(ep1.byCurrency[0]?.actualSettledPoints, 25);
    assert.equal(ep1.byCurrency[1]?.currency, 'USD');
    assert.equal(ep1.byCurrency[1]?.unknownPoints, 12);

    // 部分结算且未退还差额归入 unknownPoints
    const partialRes = computeShotMetrics({
      shots: [{ shotId: 'sp', episodeId: 'ep1', position: 0, title: '部分结算镜', durationMs: 5_000, primaryArtifactId: 'ap' }],
      tasks: [{ taskId: 'tp', nodeId: 'np', shotId: 'sp', engineId: 'eng-img', taskKind: 'keyframe_image', difficultyTier: 'ref_0_1', status: 'succeeded' }],
      artifacts: [],
      ledgerEntries: [
        { taskId: 'tp', kind: 'reserve', currency: 'CNY', points: -100, settledPoints: null },
        { taskId: 'tp', kind: 'settle', currency: 'CNY', points: 0, settledPoints: 60 },
      ],
    });
    assert.equal(partialRes[0]?.byCurrency[0]?.actualSettledPoints, 60);
    assert.equal(partialRes[0]?.byCurrency[0]?.unknownPoints, 40);
  });

  test('computeModelComparison：按版本去重、未审单列、技术失败不入采用率分母、分母为 0 返 null', () => {
    const tasks = [
      { taskId: 't1', nodeId: 'n1', shotId: 's1', engineId: 'eng-a', taskKind: 'keyframe_image' as const, difficultyTier: 'ref_0_1' as const, status: 'succeeded' as const },
      { taskId: 't2', nodeId: 'n1', shotId: 's1', engineId: 'eng-a', taskKind: 'keyframe_image' as const, difficultyTier: 'ref_0_1' as const, status: 'succeeded' as const },
      { taskId: 't3', nodeId: 'n1', shotId: 's1', engineId: 'eng-a', taskKind: 'keyframe_image' as const, difficultyTier: 'ref_0_1' as const, status: 'succeeded' as const },
      { taskId: 't4', nodeId: 'n1', shotId: 's1', engineId: 'eng-a', taskKind: 'keyframe_image' as const, difficultyTier: 'ref_0_1' as const, status: 'succeeded' as const },
      { taskId: 't5', nodeId: 'n1', shotId: 's1', engineId: 'eng-a', taskKind: 'keyframe_image' as const, difficultyTier: 'ref_0_1' as const, status: 'failed' as const },
      // eng-b 全部未审 -> adoptionRate 必须为 null
      { taskId: 't6', nodeId: 'n2', shotId: 's2', engineId: 'eng-b', taskKind: 'keyframe_image' as const, difficultyTier: 'ref_0_1' as const, status: 'succeeded' as const },
    ];
    const artifacts = [
      { artifactId: 'a1', taskId: 't1', nodeId: 'n1', shotId: 's1', engineId: 'eng-a', taskKind: 'keyframe_image' as const, difficultyTier: 'ref_0_1' as const, reviewDecision: 'adopted' as const, reworkReason: null },
      // 重复传入 a1，验证按 artifactId 去重
      { artifactId: 'a1', taskId: 't1', nodeId: 'n1', shotId: 's1', engineId: 'eng-a', taskKind: 'keyframe_image' as const, difficultyTier: 'ref_0_1' as const, reviewDecision: 'adopted' as const, reworkReason: null },
      { artifactId: 'a2', taskId: 't2', nodeId: 'n1', shotId: 's1', engineId: 'eng-a', taskKind: 'keyframe_image' as const, difficultyTier: 'ref_0_1' as const, reviewDecision: 'rework' as const, reworkReason: 'model_defect' as const },
      { artifactId: 'a3', taskId: 't3', nodeId: 'n1', shotId: 's1', engineId: 'eng-a', taskKind: 'keyframe_image' as const, difficultyTier: 'ref_0_1' as const, reviewDecision: 'rework' as const, reworkReason: 'technical_failure' as const },
      { artifactId: 'a4', taskId: 't4', nodeId: 'n1', shotId: 's1', engineId: 'eng-a', taskKind: 'keyframe_image' as const, difficultyTier: 'ref_0_1' as const, reviewDecision: null, reworkReason: null },
      { artifactId: 'a6', taskId: 't6', nodeId: 'n2', shotId: 's2', engineId: 'eng-b', taskKind: 'keyframe_image' as const, difficultyTier: 'ref_0_1' as const, reviewDecision: null, reworkReason: null },
    ];
    const ledgerEntries = [
      { taskId: 't1', kind: 'settle' as const, currency: 'CNY' as const, points: 0, settledPoints: 10 },
      { taskId: 't2', kind: 'settle' as const, currency: 'CNY' as const, points: 0, settledPoints: 10 },
      { taskId: 't3', kind: 'settle' as const, currency: 'CNY' as const, points: 0, settledPoints: 10 },
      { taskId: 't4', kind: 'settle' as const, currency: 'CNY' as const, points: 0, settledPoints: 10 },
      { taskId: 't6', kind: 'settle' as const, currency: 'CNY' as const, points: 0, settledPoints: 20 },
    ];

    const rows = computeModelComparison({ tasks, artifacts, ledgerEntries });
    assert.equal(rows.length, 2);
    const engA = rows.find((r) => r.engineId === 'eng-a')!;
    assert.equal(engA.sampleTasks, 5);
    assert.equal(engA.succeededArtifacts, 4);
    assert.equal(engA.taskFailedCount, 1);
    assert.equal(engA.artifactTechFailureCount, 1);
    assert.equal(engA.unreviewedCount, 1);
    assert.equal(engA.adoptedCount, 1);
    assert.equal(engA.reworkCount, 2);
    // decided = adopted(1) + discarded(0) + nonTechRework(2 - 1) = 2
    assert.equal(engA.decidedCount, 2);
    assert.equal(engA.reviewCoverageRate, 0.5);
    assert.equal(engA.adoptionRate, 0.5);
    assert.equal(engA.totalSettledPoints, 40);
    assert.equal(engA.avgPointsPerSucceededArtifact, 10);
    assert.equal('rank' in engA, false);
    assert.equal('score' in engA, false);

    const engB = rows.find((r) => r.engineId === 'eng-b')!;
    assert.equal(engB.unreviewedCount, 1);
    assert.equal(engB.decidedCount, 0);
    assert.equal(engB.reviewCoverageRate, 0);
    assert.equal(engB.adoptionRate, null);
  });

  test('computeInternalCostReconciliationSummary：未对账估算绝不计入实付微元', () => {
    const summary = computeInternalCostReconciliationSummary([
      { currency: 'CNY', costSource: 'estimated', estimatedCostMicros: 50_000n, actualCostMicros: null },
      { currency: 'CNY', costSource: 'actual_reconciled', estimatedCostMicros: 50_000n, actualCostMicros: 42_500n },
      { currency: 'CNY', costSource: 'unknown', estimatedCostMicros: 10_000n, actualCostMicros: null },
      { currency: 'USD', costSource: 'estimated', estimatedCostMicros: 90_000n, actualCostMicros: null },
    ]);
    assert.deepEqual(summary, [
      {
        currency: 'CNY',
        estimatedCount: 1,
        estimatedCostMicros: 50_000n,
        actualReconciledCount: 1,
        actualReconciledCostMicros: 42_500n,
        unknownCount: 1,
      },
      {
        currency: 'USD',
        estimatedCount: 1,
        estimatedCostMicros: 90_000n,
        actualReconciledCount: 0,
        actualReconciledCostMicros: 0n,
        unknownCount: 0,
      },
    ]);
  });
});
