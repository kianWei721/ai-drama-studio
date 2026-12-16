import type {
  ArtifactReviewDecision, ArtifactReviewDisplayStatus, CostSource, Currency,
  CurrencyPointsBucket, DifficultyTier, EpisodeMetricView, MediaKind, MetricTaskKind,
  ModelComparisonRow, NodeKind, ReworkReason, ShotMetricView, ShotSlotRole, TaskStatus,
} from '@ai-drama-studio/contracts';

export function inferMetricTaskKind(input: {
  kind: NodeKind;
  slotRole?: ShotSlotRole | null;
  mediaKind?: MediaKind | null;
}): MetricTaskKind {
  if (input.slotRole === 'keyframe') return 'keyframe_image';
  if (input.slotRole === 'motion') return 'motion_video';
  if (input.slotRole === 'voice') return 'voice_audio';
  if (input.slotRole === 'script') return 'script_split';
  if (input.kind === 'sound' || input.mediaKind === 'audio') return 'autonomous_sound';
  if (input.kind === 'prose' || input.kind === 'script' || input.mediaKind === 'text') return 'autonomous_prose';
  return 'autonomous_visual';
}

export function inferDifficultyTier(input: {
  mediaKind: MediaKind;
  referenceCount?: number;
  textLength?: number;
}): DifficultyTier {
  if (input.mediaKind === 'text') {
    return (input.textLength ?? 0) > 1_500 ? 'long_script' : 'short_script';
  }
  const refs = Math.max(0, input.referenceCount ?? 0);
  if (refs <= 1) return 'ref_0_1';
  if (refs <= 4) return 'ref_2_4';
  return 'ref_5_plus';
}

export interface MetricShotFact {
  shotId: string;
  episodeId: string;
  position: number;
  title: string;
  durationMs: number;
  primaryArtifactId: string | null;
}

export interface MetricEpisodeFact {
  episodeId: string;
  position: number;
  title: string;
  targetDurationMs: number;
}

export interface MetricTaskFact {
  taskId: string;
  nodeId: string;
  shotId: string | null;
  engineId: string | null;
  taskKind: MetricTaskKind;
  difficultyTier: DifficultyTier;
  status: TaskStatus;
}

export interface MetricArtifactFact {
  artifactId: string;
  taskId: string | null;
  nodeId: string | null;
  shotId: string | null;
  engineId: string | null;
  taskKind: MetricTaskKind | null;
  difficultyTier: DifficultyTier | null;
  reviewDecision: ArtifactReviewDecision | null;
  reworkReason: ReworkReason | null;
}

export interface MetricLedgerFact {
  taskId: string;
  kind: 'reserve' | 'settle' | 'refund';
  currency: Currency;
  points: number;
  settledPoints: number | null;
}

const TERMINAL_TASK_STATUSES = new Set<TaskStatus>(['succeeded', 'failed', 'canceled', 'skipped']);

function roundMetric(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function accumulateTaskBuckets(
  tasks: readonly MetricTaskFact[],
  ledgerByTaskId: ReadonlyMap<string, readonly MetricLedgerFact[]>,
  effectiveDurationMs: number,
): CurrencyPointsBucket[] {
  const byCurrency = new Map<Currency, {
    estimatedPoints: number;
    actualSettledPoints: number;
    refundedPoints: number;
    unknownPoints: number;
  }>();

  const ensure = (currency: Currency) => {
    let bucket = byCurrency.get(currency);
    if (!bucket) {
      bucket = { estimatedPoints: 0, actualSettledPoints: 0, refundedPoints: 0, unknownPoints: 0 };
      byCurrency.set(currency, bucket);
    }
    return bucket;
  };

  for (const task of tasks) {
    const entries = ledgerByTaskId.get(task.taskId) ?? [];
    if (!entries.length) continue;
    const reserve = entries.find((e) => e.kind === 'reserve');
    const settle = entries.find((e) => e.kind === 'settle');
    const refund = entries.find((e) => e.kind === 'refund');
    const currency = settle?.currency ?? reserve?.currency ?? refund?.currency;
    if (!currency) continue;
    const bucket = ensure(currency);
    const reservedAbs = reserve ? Math.max(0, -reserve.points) : 0;

    if (settle) {
      const settled = Math.max(0, settle.settledPoints ?? 0);
      const refunded = refund ? Math.max(0, refund.points) : 0;
      bucket.actualSettledPoints += settled;
      if (refunded > 0) bucket.refundedPoints += refunded;
      const unrefunded = Math.max(0, reservedAbs - settled - refunded);
      if (unrefunded > 0) bucket.unknownPoints += unrefunded;
    } else if (refund) {
      bucket.refundedPoints += Math.max(0, refund.points);
    } else if (reservedAbs > 0) {
      if (TERMINAL_TASK_STATUSES.has(task.status)) {
        // 终态任务存在未结算也未退款的冻结额，严禁记为实付，单列为未知待对账
        bucket.unknownPoints += reservedAbs;
      } else {
        // 在途任务冻结点数归入估算列
        bucket.estimatedPoints += reservedAbs;
      }
    }
  }

  return [...byCurrency.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, b]) => ({
      currency,
      estimatedPoints: b.estimatedPoints,
      actualSettledPoints: b.actualSettledPoints,
      refundedPoints: b.refundedPoints,
      unknownPoints: b.unknownPoints,
      pointsPerSecond: effectiveDurationMs > 0
        ? roundMetric(b.actualSettledPoints / (effectiveDurationMs / 1_000))
        : null,
    }));
}

function countArtifactsByReview(artifacts: readonly MetricArtifactFact[]) {
  const counts = { total: artifacts.length, unreviewed: 0, candidate: 0, adopted: 0, discarded: 0, rework: 0 };
  for (const art of artifacts) {
    const status: ArtifactReviewDisplayStatus = art.reviewDecision ?? 'unreviewed';
    counts[status] += 1;
  }
  return counts;
}

export function computeShotMetrics(input: {
  shots: readonly MetricShotFact[];
  tasks: readonly MetricTaskFact[];
  artifacts: readonly MetricArtifactFact[];
  ledgerEntries: readonly MetricLedgerFact[];
}): ShotMetricView[] {
  const ledgerByTaskId = new Map<string, MetricLedgerFact[]>();
  for (const entry of input.ledgerEntries) {
    const list = ledgerByTaskId.get(entry.taskId) ?? [];
    list.push(entry);
    ledgerByTaskId.set(entry.taskId, list);
  }

  const tasksByShot = new Map<string, MetricTaskFact[]>();
  for (const task of input.tasks) {
    if (!task.shotId) continue;
    const list = tasksByShot.get(task.shotId) ?? [];
    list.push(task);
    tasksByShot.set(task.shotId, list);
  }

  const artifactsByShot = new Map<string, MetricArtifactFact[]>();
  for (const art of input.artifacts) {
    if (!art.shotId) continue;
    const list = artifactsByShot.get(art.shotId) ?? [];
    list.push(art);
    artifactsByShot.set(art.shotId, list);
  }

  return [...input.shots]
    .sort((a, b) => a.position - b.position)
    .map((shot) => {
      const shotTasks = tasksByShot.get(shot.shotId) ?? [];
      const shotArtifacts = artifactsByShot.get(shot.shotId) ?? [];
      const artifactCounts = countArtifactsByReview(shotArtifacts);
      const adoptedIds = new Set(
        shotArtifacts.filter((a) => a.reviewDecision === 'adopted').map((a) => a.artifactId),
      );
      const hasEffectiveOutput = Boolean(shot.primaryArtifactId) || adoptedIds.size > 0;
      const effectiveDurationMs = hasEffectiveOutput && shot.durationMs > 0 ? shot.durationMs : 0;
      const adoptedMatchesPrimary = shot.primaryArtifactId
        ? adoptedIds.has(shot.primaryArtifactId)
        : (adoptedIds.size > 0 ? false : null);

      const taskCounts = { total: shotTasks.length, succeeded: 0, failed: 0, canceled: 0, skipped: 0, inFlight: 0 };
      for (const t of shotTasks) {
        if (t.status === 'succeeded') taskCounts.succeeded += 1;
        else if (t.status === 'failed') taskCounts.failed += 1;
        else if (t.status === 'canceled') taskCounts.canceled += 1;
        else if (t.status === 'skipped') taskCounts.skipped += 1;
        else taskCounts.inFlight += 1;
      }

      return {
        shotId: shot.shotId,
        episodeId: shot.episodeId,
        position: shot.position,
        title: shot.title,
        plannedDurationMs: Math.max(0, shot.durationMs),
        effectiveDurationMs,
        hasValidDuration: effectiveDurationMs > 0,
        primaryArtifactId: shot.primaryArtifactId,
        adoptedMatchesPrimary,
        artifactCounts,
        taskCounts,
        byCurrency: accumulateTaskBuckets(shotTasks, ledgerByTaskId, effectiveDurationMs),
      };
    });
}

export function computeEpisodeMetrics(input: {
  episodes: readonly MetricEpisodeFact[];
  shots: readonly MetricShotFact[];
  tasks: readonly MetricTaskFact[];
  artifacts: readonly MetricArtifactFact[];
  ledgerEntries: readonly MetricLedgerFact[];
}): EpisodeMetricView[] {
  const shotMetrics = computeShotMetrics({
    shots: input.shots,
    tasks: input.tasks,
    artifacts: input.artifacts,
    ledgerEntries: input.ledgerEntries,
  });
  const shotToEpisode = new Map(input.shots.map((s) => [s.shotId, s.episodeId]));
  const ledgerByTaskId = new Map<string, MetricLedgerFact[]>();
  for (const entry of input.ledgerEntries) {
    const list = ledgerByTaskId.get(entry.taskId) ?? [];
    list.push(entry);
    ledgerByTaskId.set(entry.taskId, list);
  }

  return [...input.episodes]
    .sort((a, b) => a.position - b.position)
    .map((ep) => {
      const epShots = shotMetrics.filter((s) => s.episodeId === ep.episodeId);
      const epTasks = input.tasks.filter((t) => (t.shotId ? shotToEpisode.get(t.shotId) === ep.episodeId : input.episodes.length === 1));
      const epArtifacts = input.artifacts.filter((a) => (a.shotId ? shotToEpisode.get(a.shotId) === ep.episodeId : input.episodes.length === 1));
      const plannedDurationMs = epShots.reduce((sum, s) => sum + s.plannedDurationMs, 0);
      const effectiveDurationMs = epShots.reduce((sum, s) => sum + s.effectiveDurationMs, 0);
      const adoptedShotCount = epShots.filter((s) => s.artifactCounts.adopted > 0).length;
      const primaryMatchedShotCount = epShots.filter((s) => s.adoptedMatchesPrimary === true).length;

      return {
        episodeId: ep.episodeId,
        position: ep.position,
        title: ep.title,
        shotCount: epShots.length,
        plannedDurationMs,
        effectiveDurationMs,
        hasValidDuration: effectiveDurationMs > 0,
        adoptedShotCount,
        primaryMatchedShotCount,
        artifactCounts: countArtifactsByReview(epArtifacts),
        byCurrency: accumulateTaskBuckets(epTasks, ledgerByTaskId, effectiveDurationMs),
      };
    });
}

/**
 * F41 模型描述统计对比：按 (engineId, taskKind, difficultyTier, currency) 分组，按产物版本去重。
 * 审核覆盖率 = 已作决定版本数 / 成功产出数；采用率 = 采用版本数 / 已作决定版本数；技术失败另计；分母为 0 返 null。
 * 本期仅做描述统计，严禁输出排名或打分。
 */
export function computeModelComparison(input: {
  tasks: readonly MetricTaskFact[];
  artifacts: readonly MetricArtifactFact[];
  ledgerEntries: readonly MetricLedgerFact[];
  defaultCurrency?: Currency;
}): ModelComparisonRow[] {
  const defaultCurrency: Currency = input.defaultCurrency ?? 'CNY';
  const taskById = new Map(input.tasks.map((t) => [t.taskId, t]));
  const ledgerByTaskId = new Map<string, MetricLedgerFact[]>();
  for (const entry of input.ledgerEntries) {
    const list = ledgerByTaskId.get(entry.taskId) ?? [];
    list.push(entry);
    ledgerByTaskId.set(entry.taskId, list);
  }

  type GroupAcc = {
    engineId: string;
    taskKind: MetricTaskKind;
    difficultyTier: DifficultyTier;
    currency: Currency;
    sampleTasks: number;
    taskFailedCount: number;
    totalSettledPoints: number;
    artifactsById: Map<string, MetricArtifactFact>;
  };

  const groups = new Map<string, GroupAcc>();
  const ensure = (engineId: string, taskKind: MetricTaskKind, difficultyTier: DifficultyTier, currency: Currency) => {
    const key = `${taskKind}\0${difficultyTier}\0${engineId}\0${currency}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        engineId,
        taskKind,
        difficultyTier,
        currency,
        sampleTasks: 0,
        taskFailedCount: 0,
        totalSettledPoints: 0,
        artifactsById: new Map(),
      };
      groups.set(key, group);
    }
    return group;
  };

  const currencyForTask = (taskId: string): Currency => {
    const entries = ledgerByTaskId.get(taskId) ?? [];
    return entries.find((e) => e.kind === 'settle')?.currency
      ?? entries.find((e) => e.kind === 'reserve')?.currency
      ?? defaultCurrency;
  };

  for (const task of input.tasks) {
    if (!task.engineId) continue;
    const currency = currencyForTask(task.taskId);
    const group = ensure(task.engineId, task.taskKind, task.difficultyTier, currency);
    group.sampleTasks += 1;
    if (task.status === 'failed') group.taskFailedCount += 1;
    const settle = (ledgerByTaskId.get(task.taskId) ?? []).find((e) => e.kind === 'settle');
    if (settle) group.totalSettledPoints += Math.max(0, settle.settledPoints ?? 0);
  }

  for (const art of input.artifacts) {
    const linkedTask = art.taskId ? taskById.get(art.taskId) : undefined;
    const engineId = linkedTask?.engineId ?? art.engineId;
    const taskKind = linkedTask?.taskKind ?? art.taskKind;
    const difficultyTier = linkedTask?.difficultyTier ?? art.difficultyTier;
    if (!engineId || !taskKind || !difficultyTier) continue;
    const currency = art.taskId ? currencyForTask(art.taskId) : defaultCurrency;
    const group = ensure(engineId, taskKind, difficultyTier, currency);
    // 按产物版本去重
    if (!group.artifactsById.has(art.artifactId)) {
      group.artifactsById.set(art.artifactId, art);
    }
  }

  return [...groups.values()]
    .sort((a, b) =>
      a.taskKind.localeCompare(b.taskKind)
      || a.difficultyTier.localeCompare(b.difficultyTier)
      || a.engineId.localeCompare(b.engineId)
      || a.currency.localeCompare(b.currency))
    .map((g) => {
      const arts = [...g.artifactsById.values()];
      const succeededArtifacts = arts.length;
      let unreviewedCount = 0;
      let candidateCount = 0;
      let adoptedCount = 0;
      let discardedCount = 0;
      let reworkCount = 0;
      let artifactTechFailureCount = 0;

      for (const art of arts) {
        if (!art.reviewDecision) {
          unreviewedCount += 1;
        } else if (art.reviewDecision === 'candidate') {
          candidateCount += 1;
        } else if (art.reviewDecision === 'adopted') {
          adoptedCount += 1;
        } else if (art.reviewDecision === 'discarded') {
          discardedCount += 1;
        } else if (art.reviewDecision === 'rework') {
          reworkCount += 1;
          if (art.reworkReason === 'technical_failure') {
            artifactTechFailureCount += 1;
          }
        }
      }

      // 技术失败另计，不污染业务采用率分母
      const nonTechReworkCount = reworkCount - artifactTechFailureCount;
      const decidedCount = adoptedCount + discardedCount + nonTechReworkCount;
      const reviewCoverageRate = succeededArtifacts > 0 ? roundMetric(decidedCount / succeededArtifacts) : null;
      const adoptionRate = decidedCount > 0 ? roundMetric(adoptedCount / decidedCount) : null;
      const avgPointsPerSucceededArtifact = succeededArtifacts > 0
        ? roundMetric(g.totalSettledPoints / succeededArtifacts)
        : null;

      return {
        engineId: g.engineId,
        taskKind: g.taskKind,
        difficultyTier: g.difficultyTier,
        currency: g.currency,
        sampleTasks: g.sampleTasks,
        succeededArtifacts,
        taskFailedCount: g.taskFailedCount,
        artifactTechFailureCount,
        unreviewedCount,
        candidateCount,
        adoptedCount,
        discardedCount,
        reworkCount,
        decidedCount,
        reviewCoverageRate,
        adoptionRate,
        totalSettledPoints: g.totalSettledPoints,
        avgPointsPerSucceededArtifact,
      };
    });
}

export interface InternalCostReconciliationFact {
  currency: Currency;
  costSource: CostSource;
  estimatedCostMicros: bigint;
  actualCostMicros: bigint | null;
}

export interface InternalCostReconciliationSummaryRow {
  currency: Currency;
  estimatedCount: number;
  estimatedCostMicros: bigint;
  actualReconciledCount: number;
  actualReconciledCostMicros: bigint;
  unknownCount: number;
}

/**
 * 内部财务对账汇总（纯函数，仅供内部 CLI/对账工具使用）：
 * 估算、实付、未知严格分列，未对账记录绝不计入 actualReconciledCostMicros。
 */
export function computeInternalCostReconciliationSummary(
  rows: readonly InternalCostReconciliationFact[],
): InternalCostReconciliationSummaryRow[] {
  const map = new Map<Currency, InternalCostReconciliationSummaryRow>();
  const ensure = (currency: Currency) => {
    let row = map.get(currency);
    if (!row) {
      row = {
        currency,
        estimatedCount: 0,
        estimatedCostMicros: 0n,
        actualReconciledCount: 0,
        actualReconciledCostMicros: 0n,
        unknownCount: 0,
      };
      map.set(currency, row);
    }
    return row;
  };

  for (const item of rows) {
    const bucket = ensure(item.currency);
    if (item.costSource === 'actual_reconciled' && item.actualCostMicros !== null) {
      bucket.actualReconciledCount += 1;
      bucket.actualReconciledCostMicros += item.actualCostMicros;
    } else if (item.costSource === 'estimated') {
      bucket.estimatedCount += 1;
      bucket.estimatedCostMicros += item.estimatedCostMicros;
    } else {
      bucket.unknownCount += 1;
    }
  }

  return [...map.values()].sort((a, b) => a.currency.localeCompare(b.currency));
}
