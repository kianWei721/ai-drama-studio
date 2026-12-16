import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import {
  artifactReviewViewSchema, productionArtifactReviewsResponseSchema, submitArtifactReviewRequestSchema,
} from '@ai-drama-studio/contracts';
import type {
  ArtifactReviewHistoryItem, ArtifactReviewView, CostSource, Currency, MediaKind,
  ProductionArtifactReviewsResponse, SubmitArtifactReviewRequest,
} from '@ai-drama-studio/contracts';
import { inferDifficultyTier, inferMetricTaskKind } from '@ai-drama-studio/domain';
import type {
  MetricArtifactFact, MetricEpisodeFact, MetricLedgerFact, MetricShotFact, MetricTaskFact,
} from '@ai-drama-studio/domain';
import { lockCanvas, required, scoped, ScopedRepository } from './repository-scope.ts';
import {
  artifact, artifactReview, canvas, costReconciliation, episode, ledger, node, nodeBinding,
  nodeTask, production, run, scriptAnalysis, shot,
} from './schema.ts';

export class ArtifactReviewValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArtifactReviewValidationError';
  }
}

export interface SubmitArtifactReviewInput extends SubmitArtifactReviewRequest {
  productionId: string;
  artifactId: string;
  reviewedBy?: string | null;
}

export interface ProductionMetricFacts {
  episodes: MetricEpisodeFact[];
  shots: MetricShotFact[];
  tasks: MetricTaskFact[];
  artifacts: MetricArtifactFact[];
  ledgerEntries: MetricLedgerFact[];
}

export interface UpsertTaskCostReconciliationInput {
  taskId: string;
  vendorJobId?: string | null;
  currency: Currency;
  costSource: CostSource;
  estimatedCostMicros: bigint;
  actualCostMicros?: bigint | null;
  vendorBillRef?: string | null;
  reconciledBy?: string | null;
  reconciledAt?: Date | null;
}

export interface RecordActualCostReconciliationInput {
  taskId?: string;
  analysisId?: string;
  currency?: Currency;
  actualCostMicros: bigint;
  vendorBillRef: string;
  reconciledBy: string;
}

export type CostReconciliationRow = typeof costReconciliation.$inferSelect;

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

function assertCostMicros(value: bigint, label: string) {
  if (typeof value !== 'bigint' || value < 0n || value > MAX_SAFE_BIGINT) {
    throw new RangeError(`${label}必须是非负安全整数微元`);
  }
}

function inferFallbackMediaKind(input: {
  taskMediaKind?: MediaKind | null | undefined;
  artifactMediaKind?: MediaKind | null | undefined;
  slotRole?: (typeof node.$inferSelect)['slotRole'] | undefined;
  kind?: (typeof node.$inferSelect)['kind'] | undefined;
}): MediaKind {
  if (input.taskMediaKind) return input.taskMediaKind;
  if (input.artifactMediaKind) return input.artifactMediaKind;
  if (input.slotRole === 'motion') return 'video';
  if (input.slotRole === 'keyframe') return 'image';
  if (input.slotRole === 'voice') return 'audio';
  if (input.slotRole === 'script') return 'text';
  if (input.kind === 'sound') return 'audio';
  if (input.kind === 'prose' || input.kind === 'script') return 'text';
  return 'image';
}

function toReviewHistoryItem(row: typeof artifactReview.$inferSelect): ArtifactReviewHistoryItem {
  return {
    id: row.id,
    decision: row.decision,
    reworkReason: row.reworkReason,
    reworkNote: row.reworkNote,
    supersededByArtifactId: row.supersededByArtifactId,
    isCurrent: row.isCurrent,
    reviewedBy: row.reviewedBy,
    reviewedAt: row.reviewedAt.toISOString(),
  };
}

export class MetricsRepository extends ScopedRepository {
  async productionExists(productionId: string): Promise<boolean> {
    const [row] = await this.db.select({ id: production.id }).from(production)
      .where(and(scoped(production, this.scope), eq(production.id, productionId)));
    return Boolean(row);
  }

  async submitArtifactReview(input: SubmitArtifactReviewInput): Promise<ArtifactReviewView | null> {
    const parsed = submitArtifactReviewRequestSchema.parse({
      decision: input.decision,
      reworkReason: input.reworkReason ?? null,
      reworkNote: input.reworkNote ?? '',
      supersededByArtifactId: input.supersededByArtifactId ?? null,
    });

    const insertedArtifactId = await this.db.transaction(async (tx) => {
      const [prod] = await tx.select({ id: production.id }).from(production)
        .where(and(scoped(production, this.scope), eq(production.id, input.productionId)));
      if (!prod) return null;

      const [art] = await tx.select().from(artifact)
        .where(and(scoped(artifact, this.scope), eq(artifact.id, input.artifactId)));
      if (!art || !art.canvasId) return null;

      const [artCanvas] = await tx.select({ id: canvas.id, productionId: canvas.productionId }).from(canvas)
        .where(and(scoped(canvas, this.scope), eq(canvas.id, art.canvasId)));
      if (!artCanvas || artCanvas.productionId !== input.productionId) return null;

      // 锁定画布串行化同一产物版本评审，避免 is_current 部分唯一索引竞态。
      await lockCanvas(tx, this.scope, art.canvasId);

      const supersededId = parsed.supersededByArtifactId ?? null;
      if (supersededId) {
        if (supersededId === art.id) {
          throw new ArtifactReviewValidationError('替代产物不能指向当前产物自身');
        }
        const [supArt] = await tx.select({ id: artifact.id, canvasId: artifact.canvasId }).from(artifact)
          .where(and(scoped(artifact, this.scope), eq(artifact.id, supersededId)));
        if (!supArt || !supArt.canvasId) {
          throw new ArtifactReviewValidationError('替代产物不存在或未归属画布');
        }
        const [supCanvas] = await tx.select({ productionId: canvas.productionId }).from(canvas)
          .where(and(scoped(canvas, this.scope), eq(canvas.id, supArt.canvasId)));
        if (!supCanvas || supCanvas.productionId !== input.productionId) {
          throw new ArtifactReviewValidationError('替代产物不属于当前作品');
        }
      }

      await tx.update(artifactReview)
        .set({ isCurrent: false })
        .where(and(
          scoped(artifactReview, this.scope),
          eq(artifactReview.artifactId, art.id),
          eq(artifactReview.isCurrent, true),
        ));

      await tx.insert(artifactReview).values({
        ...this.scope,
        productionId: input.productionId,
        artifactId: art.id,
        decision: parsed.decision,
        reworkReason: parsed.decision === 'rework' ? (parsed.reworkReason ?? null) : null,
        reworkNote: parsed.reworkNote,
        supersededByArtifactId: supersededId,
        isCurrent: true,
        reviewedBy: input.reviewedBy ?? null,
      });

      return art.id;
    });

    if (!insertedArtifactId) return null;
    const list = await this.listProductionArtifactsWithReviews(input.productionId);
    const updated = list?.artifacts.find((item) => item.artifactId === insertedArtifactId);
    return updated ? artifactReviewViewSchema.parse(updated) : null;
  }

  async listProductionArtifactsWithReviews(productionId: string): Promise<ProductionArtifactReviewsResponse | null> {
    if (!(await this.productionExists(productionId))) return null;

    const canvases = await this.db.select({ id: canvas.id }).from(canvas)
      .where(and(scoped(canvas, this.scope), eq(canvas.productionId, productionId)));
    const canvasIds = canvases.map((c) => c.id);

    if (!canvasIds.length) {
      return productionArtifactReviewsResponseSchema.parse({
        productionId,
        summary: { total: 0, unreviewed: 0, candidate: 0, adopted: 0, discarded: 0, rework: 0 },
        artifacts: [],
      });
    }

    const [episodes, artifacts, nodes, bindings, tasks, runs, reviews] = await Promise.all([
      this.db.select({ id: episode.id }).from(episode)
        .where(and(scoped(episode, this.scope), eq(episode.productionId, productionId))),
      this.db.select().from(artifact)
        .where(and(scoped(artifact, this.scope), inArray(artifact.canvasId, canvasIds)))
        .orderBy(desc(artifact.createdAt), desc(artifact.id)),
      // 保留已软删自由节点的元数据以支撑历史产物复盘与指标归因。
      this.db.select().from(node)
        .where(and(
          eq(node.tenantId, this.scope.tenantId),
          eq(node.region, this.scope.region),
          inArray(node.canvasId, canvasIds),
        )),
      this.db.select({ canvasId: nodeBinding.canvasId, targetNodeId: nodeBinding.targetNodeId }).from(nodeBinding)
        .where(and(scoped(nodeBinding, this.scope), inArray(nodeBinding.canvasId, canvasIds))),
      this.db.select().from(nodeTask)
        .where(and(scoped(nodeTask, this.scope), inArray(nodeTask.canvasId, canvasIds))),
      this.db.select({ id: run.id, planJson: run.planJson }).from(run)
        .where(and(scoped(run, this.scope), inArray(run.canvasId, canvasIds))),
      this.db.select().from(artifactReview)
        .where(and(scoped(artifactReview, this.scope), eq(artifactReview.productionId, productionId)))
        .orderBy(desc(artifactReview.reviewedAt), desc(artifactReview.id)),
    ]);

    const episodeIds = episodes.map((e) => e.id);
    const shots = episodeIds.length
      ? await this.db.select().from(shot)
        .where(and(scoped(shot, this.scope), inArray(shot.episodeId, episodeIds)))
      : [];

    const shotById = new Map(shots.map((s) => [s.id, s]));
    const nodeByKey = new Map(nodes.map((n) => [`${n.canvasId}\0${n.id}`, n]));
    const taskById = new Map(tasks.map((t) => [t.id, t]));
    const runPlanByRunId = new Map(runs.map((r) => [r.id, r.planJson]));
    const bindingCountByNode = new Map<string, number>();
    for (const b of bindings) {
      const k = `${b.canvasId}\0${b.targetNodeId}`;
      bindingCountByNode.set(k, (bindingCountByNode.get(k) ?? 0) + 1);
    }

    const reviewsByArtifactId = new Map<string, (typeof artifactReview.$inferSelect)[]>();
    const successorsByArtifactId = new Map<string, Set<string>>();
    const addSuccessor = (parentId: string, childId: string) => {
      if (parentId === childId) return;
      let set = successorsByArtifactId.get(parentId);
      if (!set) {
        set = new Set();
        successorsByArtifactId.set(parentId, set);
      }
      set.add(childId);
    };

    for (const art of artifacts) {
      if (art.parentArtifactId) addSuccessor(art.parentArtifactId, art.id);
    }
    for (const rev of reviews) {
      const list = reviewsByArtifactId.get(rev.artifactId) ?? [];
      list.push(rev);
      reviewsByArtifactId.set(rev.artifactId, list);
      if (rev.supersededByArtifactId) addSuccessor(rev.artifactId, rev.supersededByArtifactId);
    }

    const summary = { total: artifacts.length, unreviewed: 0, candidate: 0, adopted: 0, discarded: 0, rework: 0 };
    const views: ArtifactReviewView[] = artifacts.map((art) => {
      const nodeKey = art.canvasId && art.nodeId ? `${art.canvasId}\0${art.nodeId}` : null;
      const nodeRow = nodeKey ? nodeByKey.get(nodeKey) : undefined;
      const taskRow = art.taskId ? taskById.get(art.taskId) : undefined;
      const planEntry = taskRow
        ? runPlanByRunId.get(taskRow.runId)?.find((entry) => entry.nodeId === taskRow.nodeId)
        : undefined;
      const shotRow = nodeRow?.sourceShotId ? shotById.get(nodeRow.sourceShotId) : undefined;
      const historyRows = reviewsByArtifactId.get(art.id) ?? [];
      const history = historyRows.map(toReviewHistoryItem);
      const currentReview = history.find((item) => item.isCurrent) ?? null;
      const displayStatus = currentReview?.decision ?? 'unreviewed';
      summary[displayStatus] += 1;

      const engineId = taskRow?.engineId
        ?? planEntry?.engineRef?.engineId
        ?? nodeRow?.engineRef?.engineId
        ?? null;
      const taskKind = taskRow?.taskKind
        ?? (nodeRow
          ? inferMetricTaskKind({ kind: nodeRow.kind, slotRole: nodeRow.slotRole, mediaKind: art.mediaKind })
          : null);
      const incomingBindings = nodeKey ? (bindingCountByNode.get(nodeKey) ?? 0) : 0;
      const paramRefs = planEntry?.params?.referenceArtifactIds?.length
        ?? nodeRow?.params?.referenceArtifactIds?.length
        ?? 0;
      const difficultyTier = taskRow?.difficultyTier
        ?? inferDifficultyTier({
          mediaKind: art.mediaKind,
          referenceCount: Math.max(paramRefs, incomingBindings),
          textLength: nodeRow?.text.length ?? 0,
        });

      return {
        artifactId: art.id,
        nodeId: art.nodeId,
        nodeTitle: nodeRow?.title ?? null,
        slotRole: nodeRow?.slotRole ?? null,
        shotId: shotRow?.id ?? null,
        shotPosition: shotRow?.position ?? null,
        shotTitle: shotRow?.title ?? null,
        rev: art.rev,
        mediaKind: art.mediaKind,
        mediaType: art.mediaType,
        blobDigest: art.blobDigest,
        engineId,
        taskKind,
        difficultyTier,
        parentArtifactId: art.parentArtifactId,
        successorArtifactIds: [...(successorsByArtifactId.get(art.id) ?? [])],
        displayStatus,
        currentReview,
        history,
        isShotPrimary: Boolean(shotRow && shotRow.primaryArtifactId === art.id),
        createdAt: art.createdAt.toISOString(),
      };
    });

    return productionArtifactReviewsResponseSchema.parse({
      productionId,
      summary,
      artifacts: views,
    });
  }

  /**
   * 仅读取公开口径所需指标事实（严守 G10：账本查询显式排除 costMicros）。
   */
  async loadProductionMetricFacts(productionId: string): Promise<ProductionMetricFacts | null> {
    if (!(await this.productionExists(productionId))) return null;

    const [episodes, canvases] = await Promise.all([
      this.db.select({
        id: episode.id,
        position: episode.position,
        title: episode.title,
        targetDurationMs: episode.targetDurationMs,
      }).from(episode)
        .where(and(scoped(episode, this.scope), eq(episode.productionId, productionId)))
        .orderBy(asc(episode.position)),
      this.db.select({ id: canvas.id }).from(canvas)
        .where(and(scoped(canvas, this.scope), eq(canvas.productionId, productionId))),
    ]);

    const episodeIds = episodes.map((e) => e.id);
    const canvasIds = canvases.map((c) => c.id);

    const shots = episodeIds.length
      ? await this.db.select({
        id: shot.id,
        episodeId: shot.episodeId,
        position: shot.position,
        title: shot.title,
        durationMs: shot.durationMs,
        primaryArtifactId: shot.primaryArtifactId,
      }).from(shot)
        .where(and(scoped(shot, this.scope), inArray(shot.episodeId, episodeIds)))
        .orderBy(asc(shot.position))
      : [];

    if (!canvasIds.length) {
      return {
        episodes: episodes.map((e) => ({
          episodeId: e.id,
          position: e.position,
          title: e.title,
          targetDurationMs: e.targetDurationMs,
        })),
        shots: shots.map((s) => ({
          shotId: s.id,
          episodeId: s.episodeId,
          position: s.position,
          title: s.title,
          durationMs: s.durationMs,
          primaryArtifactId: s.primaryArtifactId,
        })),
        tasks: [],
        artifacts: [],
        ledgerEntries: [],
      };
    }

    const [nodes, bindings, runs, tasks, artifacts, currentReviews] = await Promise.all([
      // 保留已软删自由节点的元数据以支撑历史产物复盘与指标归因。
      this.db.select().from(node)
        .where(and(
          eq(node.tenantId, this.scope.tenantId),
          eq(node.region, this.scope.region),
          inArray(node.canvasId, canvasIds),
        )),
      this.db.select({ canvasId: nodeBinding.canvasId, targetNodeId: nodeBinding.targetNodeId }).from(nodeBinding)
        .where(and(scoped(nodeBinding, this.scope), inArray(nodeBinding.canvasId, canvasIds))),
      this.db.select({ id: run.id, planJson: run.planJson }).from(run)
        .where(and(scoped(run, this.scope), inArray(run.canvasId, canvasIds))),
      this.db.select().from(nodeTask)
        .where(and(scoped(nodeTask, this.scope), inArray(nodeTask.canvasId, canvasIds))),
      this.db.select().from(artifact)
        .where(and(scoped(artifact, this.scope), inArray(artifact.canvasId, canvasIds))),
      this.db.select({
        artifactId: artifactReview.artifactId,
        decision: artifactReview.decision,
        reworkReason: artifactReview.reworkReason,
      }).from(artifactReview)
        .where(and(
          scoped(artifactReview, this.scope),
          eq(artifactReview.productionId, productionId),
          eq(artifactReview.isCurrent, true),
        )),
    ]);

    const taskIds = tasks.map((t) => t.id);
    // G10：显式只投影积分与币种，绝不读取 costMicros。
    const ledgerRows = taskIds.length
      ? await this.db.select({
        taskId: ledger.taskId,
        kind: ledger.kind,
        currency: ledger.currency,
        points: ledger.computePoints,
        settledPoints: ledger.settledPoints,
      }).from(ledger)
        .where(and(
          scoped(ledger, this.scope),
          inArray(ledger.taskId, taskIds),
          inArray(ledger.kind, ['reserve', 'settle', 'refund']),
        ))
      : [];

    const nodeByKey = new Map(nodes.map((n) => [`${n.canvasId}\0${n.id}`, n]));
    const runPlanByRunId = new Map(runs.map((r) => [r.id, r.planJson]));
    const artifactByTaskId = new Map(artifacts.filter((a) => a.taskId).map((a) => [a.taskId!, a]));
    const reviewByArtifactId = new Map(currentReviews.map((r) => [r.artifactId, r]));
    const bindingCountByNode = new Map<string, number>();
    for (const b of bindings) {
      const k = `${b.canvasId}\0${b.targetNodeId}`;
      bindingCountByNode.set(k, (bindingCountByNode.get(k) ?? 0) + 1);
    }

    const taskFacts: MetricTaskFact[] = tasks.map((t) => {
      const nodeKey = `${t.canvasId}\0${t.nodeId}`;
      const nodeRow = nodeByKey.get(nodeKey);
      const planEntry = runPlanByRunId.get(t.runId)?.find((p) => p.nodeId === t.nodeId);
      const art = artifactByTaskId.get(t.id);
      const effectiveMediaKind = inferFallbackMediaKind({
        taskMediaKind: t.mediaKind,
        artifactMediaKind: art?.mediaKind,
        slotRole: nodeRow?.slotRole,
        kind: nodeRow?.kind,
      });
      const engineId = t.engineId ?? planEntry?.engineRef?.engineId ?? nodeRow?.engineRef?.engineId ?? null;
      const taskKind = t.taskKind ?? inferMetricTaskKind({
        kind: nodeRow?.kind ?? 'visual',
        slotRole: nodeRow?.slotRole ?? null,
        mediaKind: effectiveMediaKind,
      });
      const incomingBindings = bindingCountByNode.get(nodeKey) ?? 0;
      const paramRefs = planEntry?.params?.referenceArtifactIds?.length
        ?? nodeRow?.params?.referenceArtifactIds?.length
        ?? 0;
      const difficultyTier = t.difficultyTier ?? inferDifficultyTier({
        mediaKind: effectiveMediaKind,
        referenceCount: Math.max(paramRefs, incomingBindings),
        textLength: nodeRow?.text.length ?? 0,
      });
      return {
        taskId: t.id,
        nodeId: t.nodeId,
        shotId: nodeRow?.sourceShotId ?? null,
        engineId,
        taskKind,
        difficultyTier,
        status: t.status,
      };
    });

    const taskFactById = new Map(taskFacts.map((t) => [t.taskId, t]));

    const artifactFacts: MetricArtifactFact[] = artifacts.map((art) => {
      const nodeKey = art.canvasId && art.nodeId ? `${art.canvasId}\0${art.nodeId}` : null;
      const nodeRow = nodeKey ? nodeByKey.get(nodeKey) : undefined;
      const linkedTask = art.taskId ? taskFactById.get(art.taskId) : undefined;
      const review = reviewByArtifactId.get(art.id);
      const incomingBindings = nodeKey ? (bindingCountByNode.get(nodeKey) ?? 0) : 0;
      const paramRefs = nodeRow?.params?.referenceArtifactIds?.length ?? 0;
      return {
        artifactId: art.id,
        taskId: art.taskId,
        nodeId: art.nodeId,
        shotId: nodeRow?.sourceShotId ?? null,
        engineId: linkedTask?.engineId ?? nodeRow?.engineRef?.engineId ?? null,
        taskKind: linkedTask?.taskKind ?? (nodeRow
          ? inferMetricTaskKind({ kind: nodeRow.kind, slotRole: nodeRow.slotRole, mediaKind: art.mediaKind })
          : null),
        difficultyTier: linkedTask?.difficultyTier ?? inferDifficultyTier({
          mediaKind: art.mediaKind,
          referenceCount: Math.max(paramRefs, incomingBindings),
          textLength: nodeRow?.text.length ?? 0,
        }),
        reviewDecision: review?.decision ?? null,
        reworkReason: review?.reworkReason ?? null,
      };
    });

    const ledgerEntries: MetricLedgerFact[] = ledgerRows
      .filter((r): r is typeof r & { taskId: string; kind: 'reserve' | 'settle' | 'refund' } =>
        Boolean(r.taskId) && (r.kind === 'reserve' || r.kind === 'settle' || r.kind === 'refund'))
      .map((r) => ({
        taskId: r.taskId,
        kind: r.kind,
        currency: r.currency,
        points: r.points,
        settledPoints: r.settledPoints,
      }));

    return {
      episodes: episodes.map((e) => ({
        episodeId: e.id,
        position: e.position,
        title: e.title,
        targetDurationMs: e.targetDurationMs,
      })),
      shots: shots.map((s) => ({
        shotId: s.id,
        episodeId: s.episodeId,
        position: s.position,
        title: s.title,
        durationMs: s.durationMs,
        primaryArtifactId: s.primaryArtifactId,
      })),
      tasks: taskFacts,
      artifacts: artifactFacts,
      ledgerEntries,
    };
  }

  /**
   * 仅供 Worker 结算事务与内部对账 CLI 使用（严禁在公开 HTTP Controller 调用）。
   * 使用部分唯一索引原子 ON CONFLICT upsert，且永不覆盖已核对的 actual_reconciled 记录。
   */
  async upsertTaskCostReconciliation(input: UpsertTaskCostReconciliationInput): Promise<CostReconciliationRow> {
    assertCostMicros(input.estimatedCostMicros, '估算成本');
    if (input.actualCostMicros != null) assertCostMicros(input.actualCostMicros, '实付成本');
    const isActual = input.costSource === 'actual_reconciled';
    const [upserted] = await this.db.insert(costReconciliation).values({
      ...this.scope,
      taskId: input.taskId,
      analysisId: null,
      vendorJobId: input.vendorJobId ?? null,
      currency: input.currency,
      costSource: input.costSource,
      estimatedCostMicros: input.estimatedCostMicros,
      actualCostMicros: isActual ? (input.actualCostMicros ?? null) : null,
      vendorBillRef: isActual ? (input.vendorBillRef ?? null) : null,
      reconciledAt: isActual ? (input.reconciledAt ?? new Date()) : null,
      reconciledBy: isActual ? (input.reconciledBy ?? null) : null,
    }).onConflictDoUpdate({
      target: [costReconciliation.tenantId, costReconciliation.region, costReconciliation.taskId],
      targetWhere: sql`${costReconciliation.taskId} is not null and ${costReconciliation.deletedAt} is null`,
      set: {
        vendorJobId: input.vendorJobId !== undefined
          ? input.vendorJobId
          : sql`${costReconciliation.vendorJobId}`,
        currency: input.currency,
        costSource: input.costSource,
        estimatedCostMicros: input.estimatedCostMicros,
        actualCostMicros: isActual ? (input.actualCostMicros ?? null) : null,
        vendorBillRef: isActual ? (input.vendorBillRef ?? null) : null,
        reconciledAt: isActual ? (input.reconciledAt ?? new Date()) : null,
        reconciledBy: isActual ? (input.reconciledBy ?? null) : null,
        updatedAt: new Date(),
      },
      ...(isActual ? {} : { setWhere: sql`${costReconciliation.costSource} <> 'actual_reconciled'` }),
    }).returning();

    if (upserted) return upserted;
    const [existing] = await this.db.select().from(costReconciliation)
      .where(and(scoped(costReconciliation, this.scope), eq(costReconciliation.taskId, input.taskId)));
    return required(existing, '内部成本对账记录');
  }

  /**
   * 仅供内部运维 CLI 写入经供应商账单核对的实付微元成本。
   */
  async recordActualCostReconciliation(input: RecordActualCostReconciliationInput): Promise<CostReconciliationRow> {
    const hasTask = Boolean(input.taskId);
    const hasAnalysis = Boolean(input.analysisId);
    if (hasTask === hasAnalysis) {
      throw new Error('必须且只能指定 taskId 或 analysisId 之一');
    }
    assertCostMicros(input.actualCostMicros, '实付成本');
    const billRef = input.vendorBillRef.trim();
    if (!billRef || billRef.length > 128) throw new Error('必须提供 1–128 字符的供应商账单凭证号');
    const reconciledBy = input.reconciledBy.trim() || 'internal-cli';

    return this.db.transaction(async (tx) => {
      const now = new Date();
      if (input.taskId) {
        const [rawTaskRow] = await tx.select({ id: nodeTask.id, vendorJobId: nodeTask.vendorJobId }).from(nodeTask)
          .where(and(scoped(nodeTask, this.scope), eq(nodeTask.id, input.taskId)));
        const taskRow = required(rawTaskRow, '节点任务');
        const [existing] = await tx.select({
          currency: costReconciliation.currency,
          estimatedCostMicros: costReconciliation.estimatedCostMicros,
        }).from(costReconciliation)
          .where(and(scoped(costReconciliation, this.scope), eq(costReconciliation.taskId, input.taskId)));
        const [settleOrReserve] = await tx.select({
          currency: ledger.currency,
          costMicros: ledger.costMicros,
        }).from(ledger)
          .where(and(
            scoped(ledger, this.scope),
            eq(ledger.taskId, input.taskId),
            inArray(ledger.kind, ['settle', 'reserve']),
          ))
          .orderBy(sql`case when ${ledger.kind} = 'settle' then 0 else 1 end`, desc(ledger.createdAt))
          .limit(1);

        const inferredCurrency = existing?.currency ?? settleOrReserve?.currency;
        if (input.currency && inferredCurrency && input.currency !== inferredCurrency) {
          throw new Error(`指定币种 ${input.currency} 与任务账本币种 ${inferredCurrency} 不一致`);
        }
        const currency = inferredCurrency ?? input.currency;
        if (!currency) {
          throw new Error('任务缺少账本流水，无法推断币种，请通过 --currency 显式指定 CNY 或 USD');
        }
        const estimatedCostMicros = existing?.estimatedCostMicros ?? settleOrReserve?.costMicros ?? 0n;

        const [upserted] = await tx.insert(costReconciliation).values({
          ...this.scope,
          taskId: input.taskId,
          analysisId: null,
          vendorJobId: taskRow.vendorJobId ?? null,
          currency,
          costSource: 'actual_reconciled',
          estimatedCostMicros,
          actualCostMicros: input.actualCostMicros,
          vendorBillRef: billRef,
          reconciledAt: now,
          reconciledBy,
        }).onConflictDoUpdate({
          target: [costReconciliation.tenantId, costReconciliation.region, costReconciliation.taskId],
          targetWhere: sql`${costReconciliation.taskId} is not null and ${costReconciliation.deletedAt} is null`,
          set: {
            costSource: 'actual_reconciled',
            actualCostMicros: input.actualCostMicros,
            vendorBillRef: billRef,
            reconciledAt: now,
            reconciledBy,
            updatedAt: now,
          },
        }).returning();
        return required(upserted, '内部成本对账记录');
      }

      const analysisId = input.analysisId!;
      const [rawAnalysisRow] = await tx.select({
        id: scriptAnalysis.id,
        currency: scriptAnalysis.currency,
        costMicros: scriptAnalysis.costMicros,
      }).from(scriptAnalysis)
        .where(and(scoped(scriptAnalysis, this.scope), eq(scriptAnalysis.id, analysisId)));
      const analysisRow = required(rawAnalysisRow, '剧本分析记录');
      if (input.currency && input.currency !== analysisRow.currency) {
        throw new Error(`指定币种 ${input.currency} 与剧本分析币种 ${analysisRow.currency} 不一致`);
      }

      const [upserted] = await tx.insert(costReconciliation).values({
        ...this.scope,
        taskId: null,
        analysisId,
        vendorJobId: null,
        currency: analysisRow.currency,
        costSource: 'actual_reconciled',
        estimatedCostMicros: analysisRow.costMicros,
        actualCostMicros: input.actualCostMicros,
        vendorBillRef: billRef,
        reconciledAt: now,
        reconciledBy,
      }).onConflictDoUpdate({
        target: [costReconciliation.tenantId, costReconciliation.region, costReconciliation.analysisId],
        targetWhere: sql`${costReconciliation.analysisId} is not null and ${costReconciliation.deletedAt} is null`,
        set: {
          costSource: 'actual_reconciled',
          actualCostMicros: input.actualCostMicros,
          vendorBillRef: billRef,
          reconciledAt: now,
          reconciledBy,
          updatedAt: now,
        },
      }).returning();
      return required(upserted, '内部成本对账记录');
    });
  }

  async listInternalCostReconciliations(filters?: {
    currency?: Currency;
    costSource?: CostSource;
  }): Promise<CostReconciliationRow[]> {
    const conditions = [scoped(costReconciliation, this.scope)];
    if (filters?.currency) conditions.push(eq(costReconciliation.currency, filters.currency));
    if (filters?.costSource) conditions.push(eq(costReconciliation.costSource, filters.costSource));
    return this.db.select().from(costReconciliation)
      .where(and(...conditions))
      .orderBy(desc(costReconciliation.createdAt), desc(costReconciliation.id));
  }
}
