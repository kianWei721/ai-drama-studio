import { setTimeout as delay } from 'node:timers/promises';
import { and, asc, eq, inArray, isNull, or } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import {
  ExecutionRepository, LedgerRepository, MediaRepository, MetricsRepository, PlanRepository,
  StageRepository, artifact, blob, ledger, nodeTask, run, tenant, createRedisRunTokenStore,
} from '@ai-drama-studio/db';
import type { Db, RepositoryScope } from '@ai-drama-studio/db';
import { blobDigest } from '@ai-drama-studio/adapters-region';
import {
  ASPECT_RATIOS, runProgressEventSchema, sanitizeDiagnosticText, TERMINAL_RUN_STATUSES, TERMINAL_TASK_STATUSES,
} from '@ai-drama-studio/contracts';
import type { AspectRatio, RunProgressEvent, RunStatus, TaskStatus, VendorErrorCode } from '@ai-drama-studio/contracts';
import { classifyVendorFailure } from '@ai-drama-studio/domain';
import type { Redis } from 'ioredis';
import { createQueueHandlers } from './handlers.ts';
import type { ExportJob, GenerationJob } from './handlers.ts';
import { deriveAndStoreArtifactMedia } from './media-proxy.ts';
import { MOTION_ENGINE, hashKey, mockMedia, runChannel } from './studio-config.ts';
import type { ExportWork, RunWork, createStudioConfig } from './studio-config.ts';
import { VendorScheduledError, VendorScheduler } from './vendor-scheduler.ts';

export function liveScope(
  table: { tenantId: AnyPgColumn; region: AnyPgColumn; deletedAt: AnyPgColumn },
  scope: RepositoryScope,
) {
  return and(eq(table.tenantId, scope.tenantId), eq(table.region, scope.region), isNull(table.deletedAt));
}

const TERMINAL_TASK_SET = new Set<string>(TERMINAL_TASK_STATUSES);
const TERMINAL_RUN_SET = new Set<string>(TERMINAL_RUN_STATUSES);

export function isTaskComplete(status: string): status is TaskStatus {
  return TERMINAL_TASK_SET.has(status);
}

export function repositoryConnection(tx: Parameters<Parameters<Db['transaction']>[0]>[0]): Db {
  // 仓储只使用查询构造器和事务接口，事务连接不暴露连接池。
  return tx as unknown as Db;
}

export function isRunComplete(status: string): status is RunStatus {
  return TERMINAL_RUN_SET.has(status);
}

function classifyWorkerErrorCode(error: unknown, errorMessage?: string): VendorErrorCode {
  if (error instanceof VendorScheduledError) return error.code;
  return classifyVendorFailure(error ?? new Error(errorMessage ?? 'job_failed')).code;
}

export function taskEvent(task: typeof nodeTask.$inferSelect, output?: typeof artifact.$inferSelect, errorMessage?: string) {
  return runProgressEventSchema.parse({
    eventType: 'task.updated', runId: task.runId, taskId: task.id, nodeId: task.nodeId,
    status: task.status, timestamp: task.updatedAt.toISOString(),
    ...(output && { artifactId: output.id, blobDigest: output.blobDigest }),
    ...(errorMessage && { errorMessage: errorMessage.slice(0, 500) }),
  });
}

export function completedEvent(runRow: typeof run.$inferSelect): RunProgressEvent {
  return {
    eventType: 'run.completed', runId: runRow.id, status: runRow.status, timestamp: runRow.updatedAt.toISOString(),
  };
}

export function createPersistentHandlers(options: {
  db: Db; redis: Redis; config: ReturnType<typeof createStudioConfig>; watermarkFontPath?: string;
  scheduler?: VendorScheduler;
}) {
  const { db, redis, config, watermarkFontPath } = options;
  const { ports, blobStore } = config;
  const handlers = createQueueHandlers(ports, { blobStore, sharedEditorialSource: true, ...(watermarkFontPath && { watermarkFontPath }) });
  const scheduler = options.scheduler ?? new VendorScheduler({ defaultOverrides: config.schedulerOverrides });
  const tokens = createRedisRunTokenStore(redis);
  async function publish(event: RunProgressEvent) {
    // 事务提交后再缓存错误、通知客户端，Redis 故障不影响结算。
    try {
      if (event.taskId && event.errorMessage) {
        const safeError = sanitizeDiagnosticText(event.errorMessage);
        if (safeError) await redis.set('studio:task-error:' + event.taskId, safeError, 'EX', 86400);
      }
      await redis.publish(runChannel(event.runId), JSON.stringify(event));
    } catch {
      console.warn('任务进度通知失败', event.runId);
    }
  }

  async function skipDownstreamTask(work: RunWork, task: typeof nodeTask.$inferSelect, reason: string) {
    const { scope } = work;
    const event = await db.transaction(async (tx) => {
      await tx.select({ id: tenant.tenantId }).from(tenant).where(liveScope(tenant, scope)).for('update');
      const transactionalDb = repositoryConnection(tx);
      const tasks = new ExecutionRepository(transactionalDb, scope, tokens);
      const billing = new LedgerRepository(transactionalDb, scope);
      const saved = await tasks.getTask(task.id);
      if (!saved) return null;
      if (isTaskComplete(saved.status)) {
        const [output] = await tx.select().from(artifact).where(and(liveScope(artifact, scope), eq(artifact.taskId, saved.id)));
        return taskEvent(saved, output);
      }
      const updated = await tasks.updateTaskStatus(saved.id, { status: 'skipped' });
      const [reserve] = await tx.select().from(ledger).where(and(
        liveScope(ledger, scope), eq(ledger.taskId, saved.id), eq(ledger.kind, 'reserve'),
      ));
      if (reserve) {
        await billing.recordLedgerEntry({
          kind: 'refund', taskId: saved.id, idemKey: hashKey({ taskId: saved.id, kind: 'refund' }),
          currency: reserve.currency, costMicros: 0n, computePoints: -reserve.computePoints,
        });
      }
      return taskEvent(updated, undefined, reason);
    });
    if (event) await publish(event);
  }

  async function execute(work: RunWork, task: typeof nodeTask.$inferSelect, frozen: typeof run.$inferSelect['planJson'][number]): Promise<TaskStatus> {
    const { scope } = work;
    const repository = new ExecutionRepository(db, scope, tokens);
    // 每个任务开始前重读最新状态，若在排队期间已被取消或已结束，直接跳过而不抛错。
    const liveTask = await repository.getTask(task.id);
    if (!liveTask) return 'failed';
    if (isTaskComplete(liveTask.status)) {
      const [output] = await db.select().from(artifact).where(and(liveScope(artifact, scope), eq(artifact.taskId, liveTask.id)));
      await publish(taskEvent(liveTask, output));
      return liveTask.status;
    }
    try {
      await publish(taskEvent(await repository.updateTaskStatus(liveTask.id, { status: 'running', progress: 1 })));
      try {
        const key = 'studio:task-attempts:' + liveTask.id;
        await redis.multi().incr(key).expire(key, 86400).exec();
      } catch {
        // 诊断重试计数写入失败不影响任务执行。
      }
    } catch (error) {
      // 若与取消接口并发竞争，重读最新终态并跳过。
      const latest = await repository.getTask(liveTask.id);
      if (latest && isTaskComplete(latest.status)) {
        await publish(taskEvent(latest));
        return latest.status;
      }
      throw error;
    }
    let generated: Awaited<ReturnType<typeof handlers.generation>> | undefined;
    const upstreamRevs: Record<string, number> = {};
    let errorMessage: string | undefined;
    let failureError: unknown;
    try {
      const graph = await new StageRepository(db, scope).getCanvas(task.canvasId);
      const storedNode = graph?.nodes.find(({ id }) => id === task.nodeId);
      const engineRef = frozen.engineRef;
      const capability = ports.vendorAdapterRegistry.list().find(({ engineId }) => engineId === engineRef?.engineId);
      if (!graph || !storedNode || !engineRef || !capability) throw new Error('节点或引擎已不可用');
      if (storedNode.state.pinned || storedNode.state.rev !== frozen.rev) throw new Error('节点已锁定或版本已变化');
      const params = { ...frozen.params };
      const incoming = graph.bindings.filter(({ targetNodeId }) => targetNodeId === task.nodeId);
      const upstream = incoming.map(({ sourceNodeId, inputSlot }) => ({
        inputSlot, node: graph.nodes.find(({ id }) => id === sourceNodeId),
      }));
      for (const { node } of upstream) {
        if (node) upstreamRevs[node.id] = node.state.rev;
      }
      const imageSource = upstream.find(({ inputSlot }) => inputSlot === 'image')?.node;
      if (engineRef.engineId === MOTION_ENGINE && !params.referenceArtifactIds?.length && imageSource?.state.primaryArtifactId) {
        params.referenceArtifactIds = [imageSource.state.primaryArtifactId];
      }
      const referenceIds = params.referenceArtifactIds ?? [];
      const references = referenceIds.length ? await db.select().from(artifact).where(and(
        liveScope(artifact, scope),
        or(
          eq(artifact.canvasId, task.canvasId),
          eq(artifact.productionId, scope.productionId),
          and(isNull(artifact.canvasId), isNull(artifact.productionId)),
        ),
        eq(artifact.mediaKind, 'image'),
        inArray(artifact.id, referenceIds),
      )) : [];
      if (references.length !== new Set(referenceIds).size) throw new Error('参考图不属于当前租户画布或已不可用');
      for (const reference of references) {
        if (reference.nodeId && reference.rev !== null) upstreamRevs[reference.nodeId] = reference.rev;
      }
      const generationInput: GenerationJob = {
        scope, engineRef, params, idemKey: task.idemKey, mediaKind: capability.mediaKind,
        referenceStorageKeys: Object.fromEntries(references.map(({ id, blobDigest }) => [id, blobDigest])),
      };
      const maxVendorAttempts = 3;
      for (let attempt = 1; attempt <= maxVendorAttempts; attempt += 1) {
        try {
          generated = await scheduler.schedule(
            { engineId: engineRef.engineId, mediaKind: capability.mediaKind, priority: liveTask.priority },
            () => handlers.generation(generationInput),
          );
          break;
        } catch (err) {
          if (err instanceof VendorScheduledError && err.retryable && attempt < maxVendorAttempts) {
            await publish(taskEvent(await repository.updateTaskStatus(liveTask.id, {
              status: 'retrying',
              errorCode: err.code,
            }), undefined, err.message));
            await delay(Math.min(2_000, 250 * 2 ** (attempt - 1)));
            await publish(taskEvent(await repository.updateTaskStatus(liveTask.id, {
              status: 'running',
              progress: Math.min(20, attempt * 5),
            })));
            continue;
          }
          throw err;
        }
      }
    } catch (error) {
      failureError = error;
      errorMessage = error instanceof Error ? error.message : '生成失败';
    }

    // 账务锁与提交执行使用相同顺序。终态、产物和账务只在整笔事务成功后可见。
    let persistedArtifact: typeof artifact.$inferSelect | undefined;
    const result = await db.transaction(async (tx) => {
      await tx.select({ id: tenant.tenantId }).from(tenant).where(liveScope(tenant, scope)).for('update');
      const transactionalDb = repositoryConnection(tx);
      const tasks = new ExecutionRepository(transactionalDb, scope, tokens);
      const billing = new LedgerRepository(transactionalDb, scope);
      const [reserve] = await tx.select().from(ledger).where(and(
        liveScope(ledger, scope), eq(ledger.taskId, task.id), eq(ledger.kind, 'reserve'),
      ));
      if (!reserve) throw new Error('任务缺少冻结流水');
      const saved = await tasks.getTask(task.id);
      if (!saved) throw new Error('节点任务不存在');
      if (isTaskComplete(saved.status)) {
        const [output] = await tx.select().from(artifact).where(and(liveScope(artifact, scope), eq(artifact.taskId, task.id)));
        return taskEvent(saved, output);
      }
      let output: typeof artifact.$inferSelect | undefined;
      if (generated) {
        try {
          output = await tasks.persistTaskOutput(task.id, {
            ...generated, blobDigest: blobDigest(generated.storageKey), rev: frozen.rev, upstreamRevs,
          });
        } catch (error) {
          if (!(error instanceof Error) || error.message !== '节点已锁定或版本已变化') throw error;
          failureError = error;
          errorMessage = error.message;
        }
      }
      if (output) {
        persistedArtifact = output;
        await billing.recordLedgerEntry({
          kind: 'settle', taskId: task.id, idemKey: hashKey({ taskId: task.id, kind: 'settle' }),
          currency: reserve.currency, costMicros: reserve.costMicros,
          computePoints: 0, settledPoints: -reserve.computePoints,
        });
        // 记录内部估算成本待对账，严禁在未核对供应商账单前标记为 actual_reconciled。
        await new MetricsRepository(transactionalDb, scope).upsertTaskCostReconciliation({
          taskId: task.id,
          vendorJobId: saved.vendorJobId ?? null,
          currency: reserve.currency,
          costSource: 'estimated',
          estimatedCostMicros: reserve.costMicros,
        });
      } else {
        await tasks.updateTaskStatus(task.id, {
          status: 'failed',
          errorCode: classifyWorkerErrorCode(failureError, errorMessage),
        });
        await billing.recordLedgerEntry({
          kind: 'refund', taskId: task.id, idemKey: hashKey({ taskId: task.id, kind: 'refund' }),
          currency: reserve.currency, costMicros: 0n, computePoints: -reserve.computePoints,
        });
      }
      return taskEvent((await tasks.getTask(task.id))!, output, errorMessage);
    });
    if (persistedArtifact) {
      // 事务释放后再尽力派生缩略图/预览代理（F43），失败写表供恢复，绝不阻塞结算与推送。
      await deriveAndStoreArtifactMedia({
        db,
        scope,
        productionId: scope.productionId,
        artifactId: persistedArtifact.id,
        blobDigest: persistedArtifact.blobDigest,
        mediaKind: persistedArtifact.mediaKind,
        mediaType: persistedArtifact.mediaType,
        blobStore,
      }).catch(() => {});
    }
    await publish(result);
    return result.status as TaskStatus;
  }

  return {
    async generation(work: RunWork) {
      const { scope, runId } = work;
      if (scope.region !== ports.region) throw new Error('作业区域与 Worker 区域不匹配');
      const [saved] = await db.select().from(run).where(and(liveScope(run, scope), eq(run.id, runId), eq(run.canvasId, scope.canvasId)));
      const graph = await new StageRepository(db, scope).getCanvas(scope.canvasId);
      if (!saved || graph?.canvas.productionId !== scope.productionId) throw new Error('执行或所属画布不存在');
      const pending = await db.select().from(nodeTask).where(and(liveScope(nodeTask, scope), eq(nodeTask.runId, runId)));
      const batchNodeIds = new Set(pending.map((item) => item.nodeId));
      const failedOrSkippedNodes = new Set<string>();
      while (pending.length) {
        const index = pending.findIndex((task) => !graph.bindings.some(({ sourceNodeId, targetNodeId }) =>
          targetNodeId === task.nodeId && pending.some((candidate) => candidate.nodeId === sourceNodeId)));
        if (index < 0) throw new Error('执行范围包含循环依赖');
        const [task] = pending.splice(index, 1);
        if (!task) continue;
        const upstreamFailed = graph.bindings.some(({ sourceNodeId, targetNodeId }) =>
          targetNodeId === task.nodeId && batchNodeIds.has(sourceNodeId) && failedOrSkippedNodes.has(sourceNodeId));
        if (upstreamFailed) {
          await skipDownstreamTask(work, task, '同批次上游节点未成功，已跳过本节点并全额退款');
          failedOrSkippedNodes.add(task.nodeId);
          continue;
        }
        const frozen = saved.planJson.find(({ nodeId }) => nodeId === task.nodeId);
        if (frozen) {
          const finalStatus = await execute(work, task, frozen);
          if (finalStatus !== 'succeeded') failedOrSkippedNodes.add(task.nodeId);
        }
      }
      const [latest] = await db.select().from(run).where(and(liveScope(run, scope), eq(run.id, runId)));
      if (latest && isRunComplete(latest.status)) await publish(completedEvent(latest));
    },
    async onGenerationFailed(work: RunWork, error: Error) {
      const { scope, runId } = work;
      const reason = (error.message || '队列执行失败').slice(0, 500);
      const events: RunProgressEvent[] = [];
      const finalRun = await db.transaction(async (tx) => {
        await tx.select({ id: tenant.tenantId }).from(tenant).where(liveScope(tenant, scope)).for('update');
        const transactionalDb = repositoryConnection(tx);
        const tasks = new ExecutionRepository(transactionalDb, scope, tokens);
        const billing = new LedgerRepository(transactionalDb, scope);
        const rows = await tx.select().from(nodeTask).where(and(liveScope(nodeTask, scope), eq(nodeTask.runId, runId)));
        for (const item of rows) {
          if (isTaskComplete(item.status)) continue;
          const updated = await tasks.updateTaskStatus(item.id, {
            status: 'failed',
            errorCode: classifyWorkerErrorCode(error, reason),
          });
          const [reserve] = await tx.select().from(ledger).where(and(
            liveScope(ledger, scope), eq(ledger.taskId, item.id), eq(ledger.kind, 'reserve'),
          ));
          if (reserve) {
            await billing.recordLedgerEntry({
              kind: 'refund', taskId: item.id, idemKey: hashKey({ taskId: item.id, kind: 'refund' }),
              currency: reserve.currency, costMicros: 0n, computePoints: -reserve.computePoints,
            });
          }
          events.push(taskEvent(updated, undefined, reason));
        }
        const [latest] = await tx.select().from(run).where(and(liveScope(run, scope), eq(run.id, runId)));
        return latest;
      });
      for (const ev of events) await publish(ev);
      if (finalRun && isRunComplete(finalRun.status)) await publish(completedEvent(finalRun));
    },
    async export(work: ExportWork) {
      const { scope, episodeId, mode, exportId } = work;
      if (scope.region !== ports.region) throw new Error('作业区域与 Worker 区域不匹配');
      const plan = new PlanRepository(db, scope);
      const production = await plan.getProduction(scope.productionId);
      const episode = await plan.getEpisode(episodeId);
      const graph = await new StageRepository(db, scope).getCanvas(scope.canvasId);
      if (!production || episode?.productionId !== production.id || graph?.canvas.productionId !== production.id) {
        throw new Error('导出的作品、剧集或画布不存在');
      }
      const shots = await plan.listShots(episodeId);
      const assets = await db.select().from(artifact).where(and(
        liveScope(artifact, scope), eq(artifact.canvasId, scope.canvasId), inArray(artifact.mediaKind, ['image', 'video']),
      )).orderBy(asc(artifact.createdAt));
      const byId = new Map(assets.map((asset) => [asset.id, asset]));
      const clips: ExportJob['clips'][number][] = [];
      for (const shot of shots) {
        const selected = shot.primaryArtifactId ? byId.get(shot.primaryArtifactId) : undefined;
        const shotNodes = graph.nodes.filter(({ sourceShotId }) => sourceShotId === shot.id);
        const outputs = shotNodes.flatMap(({ state }) => {
          const value = state.primaryArtifactId && byId.get(state.primaryArtifactId);
          return value ? [value] : [];
        });
        const video = outputs.find(({ mediaKind }) => mediaKind === 'video');
        const output = selected && (mode === 'animatic' || selected.mediaKind === 'video')
          ? selected : video ?? (mode === 'animatic' ? outputs[0] : undefined);
        if (!output && mode === 'render') throw new Error('镜头「' + shot.title + '」缺少视频产物');
        const storageKey = output?.blobDigest ?? (await blobStore.put(await mockMedia('image'))).storageKey;
        clips.push({
          shotNumber: shot.position + 1, title: shot.title, dialogue: shot.dialogue,
          durationSeconds: shot.durationMs / 1000, storageKey, mediaKind: output?.mediaKind === 'video' ? 'video' : 'image',
        });
      }
      const aspectRatio: AspectRatio = (ASPECT_RATIOS as readonly string[]).includes(episode.aspectRatio)
        ? (episode.aspectRatio as AspectRatio)
        : '16:9';
      let bundle: Awaited<ReturnType<typeof handlers.export>>;
      try {
        bundle = await handlers.export({
          scope, mode, clips, format: 'mp4_bundle', idemKey: exportId, projectTitle: production.title, aspectRatio,
        });
      } catch (error) {
        console.error('FFmpeg 导出失败', error instanceof Error ? error.name : '未知异常');
        throw new Error('导出文件生成失败，请检查素材和 FFmpeg 配置');
      }
      const files = [bundle.mp4, bundle.fcpxml, bundle.srt];
      await db.transaction(async (tx) => {
        await tx.insert(blob).values(files.map(({ digest, storageKey }) => ({ ...scope, digest, storageKey, refCount: 1 })))
          .onConflictDoNothing();
        const mediaRepo = new MediaRepository(repositoryConnection(tx), scope);
        for (const file of files) {
          await mediaRepo.grantProductionBlob(scope.productionId, file.digest, 'export');
        }
      });
      const blobBase = '/api/productions/' + encodeURIComponent(scope.productionId) + '/blobs/';
      return {
        mp4Url: blobBase + bundle.mp4.digest,
        fcpxmlUrl: blobBase + bundle.fcpxml.digest,
        srtUrl: blobBase + bundle.srt.digest,
      };
    },
  };
}
