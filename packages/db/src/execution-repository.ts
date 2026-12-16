import { createHash } from 'node:crypto';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import {
  consumedRevisionSchema, createRunRequestSchema, taskStatusSchema, TERMINAL_RUN_STATUSES, TERMINAL_TASK_STATUSES,
} from '@ai-drama-studio/contracts';
import type {
  CreateRunRequest, DifficultyTier, MediaKind, MetricTaskKind, RunStatus, ShotStatus, TaskStatus,
} from '@ai-drama-studio/contracts';
import { computeDirty } from '@ai-drama-studio/domain';
import type { Db, DbTransaction } from './database.ts';
import { appendLedgerEntry, assertLedgerReplay, lockTenant } from './ledger-repository.ts';
import type { ReserveLedgerEntry } from './ledger-repository.ts';
import { lockCanvas, required, scoped, ScopedRepository } from './repository-scope.ts';
import type { RepositoryScope } from './repository-scope.ts';
import { artifact, artifactReview, blob, canvas, ledger, node, nodeBinding, nodeState, nodeTask, productionBlob, run } from './schema.ts';

export interface RunTokenStore {
  setIfAbsent(key: string, value: string, ttlSeconds: number): Promise<boolean>;
  get(key: string): Promise<string | null>;
  delete?(key: string): Promise<void>;
}

export type TaskSubmission = {
  nodeId: string;
  idemKey: string;
  engineId?: string | null;
  mediaKind?: MediaKind | null;
  taskKind?: MetricTaskKind | null;
  difficultyTier?: DifficultyTier | null;
  priority?: number;
  reserve?: Omit<ReserveLedgerEntry, 'taskId' | 'kind'>;
};
export type RunSubmission = CreateRunRequest & { tasks: readonly TaskSubmission[] };

type TaskOutput = Pick<typeof artifact.$inferInsert, 'mediaKind' | 'mediaType' | 'blobDigest'> & {
  storageKey: string;
  rev: number;
  upstreamRevs: Record<string, number>;
};

const TERMINAL = new Set<TaskStatus>(TERMINAL_TASK_STATUSES);
const TERMINAL_RUN = new Set<RunStatus>(TERMINAL_RUN_STATUSES);

async function syncNodeStatusForTask(
  tx: DbTransaction,
  scope: RepositoryScope,
  canvasId: string,
  nodeId: string,
  status: TaskStatus,
) {
  const filter = and(stateFor(scope, canvasId, nodeId), eq(nodeState.pinned, false));
  if (status === 'queued') {
    await tx.update(nodeState).set({ status: 'queued' }).where(filter);
    return;
  }
  if (status === 'submitted' || status === 'running' || status === 'retrying') {
    await tx.update(nodeState).set({ status: 'rendering' }).where(filter);
    return;
  }
  if (status === 'failed') {
    await tx.update(nodeState).set({ status: 'failed' }).where(filter);
    return;
  }
  if (status === 'succeeded') {
    await tx.update(nodeState).set({ status: 'ready' }).where(filter);
    return;
  }
  // canceled / skipped：保留历史产物对应的 ready 状态，无历史产物时回到 draft。
  const [current] = await tx.select({ primaryArtifactId: nodeState.primaryArtifactId }).from(nodeState).where(filter);
  if (!current) return;
  const fallback: ShotStatus = current.primaryArtifactId ? 'ready' : 'draft';
  await tx.update(nodeState).set({ status: fallback }).where(filter);
}

export function summarizeRunStatus(statuses: readonly TaskStatus[]): RunStatus {
  if (!statuses.length || !statuses.every((status) => TERMINAL.has(status))) return 'running';
  const failed = statuses.filter((status) => status === 'failed').length;
  const succeeded = statuses.filter((status) => status === 'succeeded').length;
  const canceled = statuses.filter((status) => status === 'canceled').length;
  const skipped = statuses.filter((status) => status === 'skipped').length;
  if (failed > 0) return succeeded > 0 ? 'partially_failed' : 'failed';
  if (canceled > 0) return 'cancelled';
  if (skipped > 0) return 'partially_failed';
  return 'succeeded';
}

function sha256(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function stateFor(scope: RepositoryScope, canvasId: string, nodeId: string) {
  return and(scoped(nodeState, scope), eq(nodeState.canvasId, canvasId), eq(nodeState.nodeId, nodeId));
}

export async function updateRunStatus(tx: DbTransaction, scope: RepositoryScope, runId: string) {
  const tasks = await tx.select({ status: nodeTask.status }).from(nodeTask)
    .where(and(scoped(nodeTask, scope), eq(nodeTask.runId, runId)));
  const status = summarizeRunStatus(tasks.map(({ status }) => status));
  const [updated] = await tx.update(run).set({ status })
    .where(and(scoped(run, scope), eq(run.id, runId))).returning();
  return updated;
}

export class ExecutionRepository extends ScopedRepository {
  private readonly runTokens: RunTokenStore;

  constructor(db: Db, scope: RepositoryScope, runTokens: RunTokenStore) {
    super(db, scope);
    this.runTokens = runTokens;
  }

  async createRun(input: RunSubmission) {
    const { tasks: submitted, ...request } = input;
    const { canvasId, scopeNodeIds, clientToken } = createRunRequestSchema.parse(request);
    const ordered = [...scopeNodeIds].sort();
    const byNode = new Map(submitted.map((task) => [task.nodeId, task]));
    if (new Set(ordered).size !== ordered.length || ordered.length !== submitted.length || byNode.size !== ordered.length
      || ordered.some((nodeId) => !byNode.get(nodeId)?.idemKey.trim())
      || new Set(submitted.map(({ idemKey }) => idemKey)).size !== ordered.length) {
      throw new Error('每个显式范围节点必须具有独立且非空的任务幂等键');
    }
    const requested = ordered.map((nodeId) => byNode.get(nodeId)!);
    const tokenKey = `run:${sha256(JSON.stringify([this.scope.region, this.scope.tenantId, clientToken]))}`;
    const requestDigest = sha256(JSON.stringify([canvasId, requested.map(({ nodeId, idemKey, reserve }) => [
      nodeId, idemKey, reserve && [reserve.idemKey, reserve.currency, reserve.computePoints, String(reserve.costMicros)],
    ])]));
    const claimed = await this.runTokens.setIfAbsent(tokenKey, requestDigest, 600);
    if (!claimed && await this.runTokens.get(tokenKey) !== requestDigest) throw new Error('请求幂等令牌已用于其他执行范围');

    try {
      return await this.db.transaction(async (tx) => {
        // 幂等键以租户为边界。先锁租户再锁画布，冻结与建任务在同一事务。
        await lockTenant(tx, this.scope);
        const existing = await tx.select().from(nodeTask).where(and(scoped(nodeTask, this.scope),
          inArray(nodeTask.idemKey, requested.map(({ idemKey }) => idemKey))));
        if (existing.length) {
          const existingRun = required(existing[0], '节点任务').runId;
          const [stored] = await tx.select().from(run).where(and(scoped(run, this.scope), eq(run.id, existingRun)));
          const savedRun = required(stored, '执行');
          if (savedRun.canvasId !== canvasId || savedRun.scopeJson.length !== ordered.length || existing.length !== ordered.length
            || existing.some((task) => task.runId !== existingRun || byNode.get(task.nodeId)?.idemKey !== task.idemKey)) {
            throw new Error('任务幂等键已用于其他执行范围');
          }
          const existingByKey = new Map(existing.map((task) => [task.idemKey, task]));
          const tasks = requested.map(({ idemKey }) => existingByKey.get(idemKey)!);
          for (const task of tasks) {
            const reserve = byNode.get(task.nodeId)?.reserve;
            if (reserve) {
              await assertLedgerReplay(tx, this.scope, { ...reserve, kind: 'reserve', taskId: task.id });
            }
          }
          return { run: savedRun, tasks };
        }

        await lockCanvas(tx, this.scope, canvasId);
        const selected = await tx.select({ id: node.id, engineRef: node.engineRef, params: node.params, rev: nodeState.rev, pinned: nodeState.pinned })
          .from(node).innerJoin(nodeState, and(scoped(nodeState, this.scope), eq(nodeState.nodeId, node.id), eq(nodeState.canvasId, node.canvasId)))
          .where(and(scoped(node, this.scope), eq(node.canvasId, canvasId), inArray(node.id, ordered)));
        if (selected.length !== ordered.length || selected.some(({ pinned }) => pinned)) {
          throw new Error('执行范围包含无效或已锁定节点');
        }
        const selectedById = new Map(selected.map((data) => [data.id, data]));
        const planJson = requested.map(({ nodeId, idemKey }) => {
          const { rev, engineRef, params } = selectedById.get(nodeId)!;
          return { nodeId, idemKey, rev, engineRef, params };
        });
        const [saved] = await tx.insert(run).values({ ...this.scope, canvasId, scopeJson: ordered, planJson }).returning();
        const savedRun = required(saved, '执行');
        const tasks = await tx.insert(nodeTask).values(requested.map((item) => {
          const selectedNode = selectedById.get(item.nodeId)!;
          return {
            ...this.scope,
            canvasId,
            runId: savedRun.id,
            nodeId: item.nodeId,
            idemKey: item.idemKey,
            engineId: item.engineId ?? selectedNode.engineRef?.engineId ?? null,
            mediaKind: item.mediaKind ?? null,
            taskKind: item.taskKind ?? null,
            difficultyTier: item.difficultyTier ?? null,
            priority: item.priority ?? 5,
          };
        })).returning();
        for (const task of tasks) {
          const reserve = byNode.get(task.nodeId)?.reserve;
          if (reserve) await appendLedgerEntry(tx, this.scope, { ...reserve, kind: 'reserve', taskId: task.id });
          await syncNodeStatusForTask(tx, this.scope, canvasId, task.nodeId, 'queued');
        }
        return { run: savedRun, tasks };
      });
    } catch (error) {
      if (claimed) {
        await this.runTokens.delete?.(tokenKey).catch(() => {});
      }
      throw error;
    }
  }

  getTask(id: string) {
    return this.findTask(this.db, id);
  }

  private async findTask(db: Db | DbTransaction, id: string) {
    const [task] = await db.select().from(nodeTask).where(and(scoped(nodeTask, this.scope), eq(nodeTask.id, id)));
    return task;
  }

  private async withLockedTask<T>(id: string, work: (tx: DbTransaction, task: typeof nodeTask.$inferSelect) => Promise<T>) {
    return this.db.transaction(async (tx) => {
      const task = required(await this.findTask(tx, id), '节点任务');
      await lockCanvas(tx, this.scope, task.canvasId);
      return work(tx, required(await this.findTask(tx, id), '节点任务'));
    });
  }

  updateTaskStatus(
    id: string,
    input: { status: TaskStatus; progress?: number; vendorJobId?: string; errorCode?: string | null },
  ) {
    const status = taskStatusSchema.parse(input.status);
    return this.withLockedTask(id, async (tx, task) => {
      if (TERMINAL.has(task.status)) {
        if (task.status !== status) throw new Error('不能改写已结束任务的状态');
        return task;
      }
      const now = new Date();
      const enteringRunning = status === 'running' && task.status !== 'running';
      const [row] = await tx.update(nodeTask).set({
        status,
        ...(input.progress !== undefined && { progress: input.progress }),
        ...(input.vendorJobId !== undefined && { vendorJobId: input.vendorJobId }),
        ...(input.errorCode !== undefined && { errorCode: input.errorCode }),
        ...(enteringRunning && {
          attemptCount: task.attemptCount + 1,
          startedAt: task.startedAt ?? now,
        }),
        ...(TERMINAL.has(status) && { endedAt: task.endedAt ?? now }),
      }).where(and(scoped(nodeTask, this.scope), eq(nodeTask.id, id))).returning();
      await syncNodeStatusForTask(tx, this.scope, task.canvasId, task.nodeId, status);
      await updateRunStatus(tx, this.scope, task.runId);
      return required(row, '节点任务');
    });
  }

  persistTaskOutput(taskId: string, output: TaskOutput) {
    return this.withLockedTask(taskId, async (tx, task) => {
      const [previous] = await tx.select().from(artifact)
        .where(and(scoped(artifact, this.scope), eq(artifact.taskId, task.id)));
      if (previous) {
        if (previous.blobDigest !== output.blobDigest || previous.mediaKind !== output.mediaKind
          || previous.mediaType !== output.mediaType) throw new Error('任务已保存其他产物');
        return previous;
      }
      if (TERMINAL.has(task.status) && task.status !== 'succeeded') throw new Error('任务无法保存产物');
      const [savedRun] = await tx.select({ plan: run.planJson }).from(run)
        .where(and(scoped(run, this.scope), eq(run.id, task.runId)));
      const plan = required(savedRun?.plan.find(({ nodeId }) => nodeId === task.nodeId), '执行计划');
      const filter = stateFor(this.scope, task.canvasId, task.nodeId);
      const [row] = await tx.select().from(nodeState).where(filter);
      const state = required(row, '节点状态');
      if (state.pinned || state.rev !== output.rev || state.rev !== plan.rev) throw new Error('节点已锁定或版本已变化');
      const rev = state.rev + 1;
      const consumed = consumedRevisionSchema.parse({ rev, upstreamRevs: output.upstreamRevs });

      let prevArtifactId: string | null = null;
      if (state.primaryArtifactId) {
        const [primaryArt] = await tx.select({ id: artifact.id }).from(artifact)
          .where(and(
            scoped(artifact, this.scope),
            eq(artifact.canvasId, task.canvasId),
            eq(artifact.nodeId, task.nodeId),
            eq(artifact.id, state.primaryArtifactId),
          ));
        prevArtifactId = primaryArt?.id ?? null;
      }
      if (!prevArtifactId) {
        const [latestArt] = await tx.select({ id: artifact.id }).from(artifact)
          .where(and(
            scoped(artifact, this.scope),
            eq(artifact.canvasId, task.canvasId),
            eq(artifact.nodeId, task.nodeId),
          ))
          .orderBy(desc(artifact.rev))
          .limit(1);
        prevArtifactId = latestArt?.id ?? null;
      }

      const [stageRow] = await tx.select({ productionId: canvas.productionId }).from(canvas)
        .where(and(scoped(canvas, this.scope), eq(canvas.id, task.canvasId)));
      const productionId = stageRow?.productionId ?? null;

      const upstream = await tx.select({ id: nodeBinding.sourceNodeId, rev: nodeState.rev }).from(nodeBinding)
        .leftJoin(nodeState, and(scoped(nodeState, this.scope), eq(nodeState.canvasId, nodeBinding.canvasId),
          eq(nodeState.nodeId, nodeBinding.sourceNodeId)))
        .where(and(scoped(nodeBinding, this.scope), eq(nodeBinding.canvasId, task.canvasId), eq(nodeBinding.targetNodeId, task.nodeId)));
      await tx.insert(blob).values({
        ...this.scope, digest: output.blobDigest, storageKey: output.storageKey, refCount: 1,
      }).onConflictDoUpdate({
        target: [blob.tenantId, blob.region, blob.digest], set: { refCount: sql`${blob.refCount} + 1` },
      });
      if (productionId) {
        await tx.insert(productionBlob).values({
          ...this.scope, productionId, blobDigest: output.blobDigest, sourceKind: 'task_output',
        }).onConflictDoUpdate({
          target: [productionBlob.tenantId, productionBlob.region, productionBlob.productionId, productionBlob.blobDigest],
          set: { deletedAt: null, updatedAt: new Date() },
        });
      }
      const [inserted] = await tx.insert(artifact).values({
        ...this.scope,
        productionId,
        taskId,
        canvasId: task.canvasId,
        nodeId: task.nodeId,
        rev,
        parentArtifactId: prevArtifactId,
        blobDigest: output.blobDigest,
        mediaKind: output.mediaKind,
        mediaType: output.mediaType,
      }).returning();
      const result = required(inserted, '产物');

      if (prevArtifactId) {
        // 若前驱版本当前处于 rework 且尚未挂接替代版本，则自动回填替代链。
        await tx.update(artifactReview)
          .set({ supersededByArtifactId: result.id })
          .where(and(
            scoped(artifactReview, this.scope),
            eq(artifactReview.artifactId, prevArtifactId),
            eq(artifactReview.isCurrent, true),
            eq(artifactReview.decision, 'rework'),
            sql`${artifactReview.supersededByArtifactId} is null`,
          ));
      }

      const now = new Date();
      await tx.update(nodeState).set({
        rev, consumed, primaryArtifactId: result.id, status: 'ready',
        dirty: computeDirty({ rev, consumed }, Object.fromEntries(upstream.map(({ id, rev }) => [id, rev]))),
      }).where(filter);
      await tx.update(nodeTask).set({
        status: 'succeeded',
        progress: 100,
        startedAt: task.startedAt ?? now,
        endedAt: task.endedAt ?? now,
        attemptCount: Math.max(1, task.attemptCount),
      }).where(and(scoped(nodeTask, this.scope), eq(nodeTask.id, task.id)));
      await updateRunStatus(tx, this.scope, task.runId);
      return result;
    });
  }

  // 仅取消排队中（queued）任务，运行中任务保持完成并正常结算；先锁租户再锁画布保证与创建/结算锁序一致。
  cancelQueuedTasks(runId: string, refundIdemKeyForTask: (taskId: string) => string) {
    return this.db.transaction(async (tx) => {
      await lockTenant(tx, this.scope);
      const [existingRun] = await tx.select().from(run)
        .where(and(scoped(run, this.scope), eq(run.id, runId)));
      if (!existingRun) return null;
      await lockCanvas(tx, this.scope, existingRun.canvasId);

      const tasks = await tx.select().from(nodeTask)
        .where(and(scoped(nodeTask, this.scope), eq(nodeTask.runId, runId)));
      const canceledTasks: (typeof nodeTask.$inferSelect)[] = [];

      for (const task of tasks) {
        if (task.status !== 'queued') continue;
        const [updatedTask] = await tx.update(nodeTask).set({ status: 'canceled', endedAt: new Date() })
          .where(and(scoped(nodeTask, this.scope), eq(nodeTask.id, task.id), eq(nodeTask.status, 'queued')))
          .returning();
        if (!updatedTask) continue;
        canceledTasks.push(updatedTask);
        await syncNodeStatusForTask(tx, this.scope, existingRun.canvasId, task.nodeId, 'canceled');

        const [reserve] = await tx.select().from(ledger)
          .where(and(scoped(ledger, this.scope), eq(ledger.taskId, task.id), eq(ledger.kind, 'reserve')));
        if (reserve) {
          await appendLedgerEntry(tx, this.scope, {
            idemKey: refundIdemKeyForTask(task.id),
            kind: 'refund',
            taskId: task.id,
            currency: reserve.currency,
            computePoints: -reserve.computePoints,
            costMicros: 0n,
          });
        }
      }

      const allTasks = await tx.select().from(nodeTask)
        .where(and(scoped(nodeTask, this.scope), eq(nodeTask.runId, runId)));
      if (canceledTasks.length === 0 && TERMINAL_RUN.has(existingRun.status)) {
        return { run: existingRun, canceledTasks, allTasks, changed: false };
      }
      const nextStatus = summarizeRunStatus(allTasks.map(({ status }) => status));
      if (canceledTasks.length === 0 && nextStatus === existingRun.status) {
        return { run: existingRun, canceledTasks, allTasks, changed: false };
      }
      const refreshedRun = required(await updateRunStatus(tx, this.scope, runId), '执行');
      return { run: refreshedRun, canceledTasks, allTasks, changed: true };
    });
  }
}
