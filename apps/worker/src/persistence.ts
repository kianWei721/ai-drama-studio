import { and, asc, eq, inArray, isNull, or } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import {
  ExecutionRepository, LedgerRepository, PlanRepository, StageRepository, artifact, blob, ledger, nodeTask, run, tenant,
  createRedisRunTokenStore,
} from '@ai-drama-studio/db';
import type { Db, RepositoryScope } from '@ai-drama-studio/db';
import { blobDigest } from '@ai-drama-studio/adapters-region';
import { runProgressEventSchema } from '@ai-drama-studio/contracts';
import type { RunProgressEvent } from '@ai-drama-studio/contracts';
import type { Redis } from 'ioredis';
import { createQueueHandlers } from './handlers.ts';
import type { ExportJob, GenerationJob } from './handlers.ts';
import { MOTION_ENGINE, hashKey, mockMedia, runChannel } from './studio-config.ts';
import type { ExportWork, RunWork, createStudioConfig } from './studio-config.ts';

export function liveScope(
  table: { tenantId: AnyPgColumn; region: AnyPgColumn; deletedAt: AnyPgColumn },
  scope: RepositoryScope,
) {
  return and(eq(table.tenantId, scope.tenantId), eq(table.region, scope.region), isNull(table.deletedAt));
}

export function isTaskComplete(status: string) {
  return ['succeeded', 'failed', 'skipped', 'canceled'].includes(status);
}

export function repositoryConnection(tx: Parameters<Parameters<Db['transaction']>[0]>[0]): Db {
  // 仓储只使用查询构造器和事务接口，事务连接不暴露连接池。
  return tx as unknown as Db;
}

export function isRunComplete(status: string) {
  return ['succeeded', 'failed', 'partially_failed', 'cancelled'].includes(status);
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
}) {
  const { db, redis, config, watermarkFontPath } = options;
  const { ports, blobStore } = config;
  const handlers = createQueueHandlers(ports, { blobStore, sharedEditorialSource: true, ...(watermarkFontPath && { watermarkFontPath }) });
  const tokens = createRedisRunTokenStore(redis);
  const publish = (event: RunProgressEvent) => redis.publish(runChannel(event.runId), JSON.stringify(event));

  async function execute(work: RunWork, task: typeof nodeTask.$inferSelect, frozen: typeof run.$inferSelect['planJson'][number]) {
    const { scope } = work;
    const repository = new ExecutionRepository(db, scope, tokens);
    if (isTaskComplete(task.status)) {
      const [output] = await db.select().from(artifact).where(and(liveScope(artifact, scope), eq(artifact.taskId, task.id)));
      await publish(taskEvent(task, output));
      return;
    }
    await publish(taskEvent(await repository.updateTaskStatus(task.id, { status: 'running', progress: 1 })));
    let generated: Awaited<ReturnType<typeof handlers.generation>> | undefined;
    const upstreamRevs: Record<string, number> = {};
    let errorMessage: string | undefined;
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
        or(eq(artifact.canvasId, task.canvasId), isNull(artifact.canvasId)),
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
      generated = await handlers.generation(generationInput);
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : '生成失败';
    }

    // 账务锁与提交执行使用相同顺序。终态、产物和账务只在整笔事务成功后可见。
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
          errorMessage = error.message;
        }
      }
      if (output) {
        await billing.recordLedgerEntry({
          kind: 'settle', taskId: task.id, idemKey: hashKey({ taskId: task.id, kind: 'settle' }),
          currency: reserve.currency, costMicros: reserve.costMicros,
          computePoints: 0, settledPoints: -reserve.computePoints,
        });
      } else {
        await tasks.updateTaskStatus(task.id, { status: 'failed' });
        await billing.recordLedgerEntry({
          kind: 'refund', taskId: task.id, idemKey: hashKey({ taskId: task.id, kind: 'refund' }),
          currency: reserve.currency, costMicros: 0n, computePoints: -reserve.computePoints,
        });
        if (errorMessage) await redis.set('studio:task-error:' + task.id, errorMessage.slice(0, 500), 'EX', 86400);
      }
      return taskEvent((await tasks.getTask(task.id))!, output, errorMessage);
    });
    await publish(result);
  }

  return {
    async generation(work: RunWork) {
      const { scope, runId } = work;
      if (scope.region !== ports.region) throw new Error('作业区域与 Worker 区域不匹配');
      const [saved] = await db.select().from(run).where(and(liveScope(run, scope), eq(run.id, runId), eq(run.canvasId, scope.canvasId)));
      const graph = await new StageRepository(db, scope).getCanvas(scope.canvasId);
      if (!saved || graph?.canvas.productionId !== scope.productionId) throw new Error('执行或所属画布不存在');
      const pending = await db.select().from(nodeTask).where(and(liveScope(nodeTask, scope), eq(nodeTask.runId, runId)));
      while (pending.length) {
        const index = pending.findIndex((task) => !graph.bindings.some(({ sourceNodeId, targetNodeId }) =>
          targetNodeId === task.nodeId && pending.some((candidate) => candidate.nodeId === sourceNodeId)));
        if (index < 0) throw new Error('执行范围包含循环依赖');
        const [task] = pending.splice(index, 1);
        const frozen = saved.planJson.find(({ nodeId }) => nodeId === task!.nodeId);
        if (frozen) await execute(work, task!, frozen);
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
          const updated = await tasks.updateTaskStatus(item.id, { status: 'failed' });
          const [reserve] = await tx.select().from(ledger).where(and(
            liveScope(ledger, scope), eq(ledger.taskId, item.id), eq(ledger.kind, 'reserve'),
          ));
          if (reserve) {
            await billing.recordLedgerEntry({
              kind: 'refund', taskId: item.id, idemKey: hashKey({ taskId: item.id, kind: 'refund' }),
              currency: reserve.currency, costMicros: 0n, computePoints: -reserve.computePoints,
            });
          }
          await redis.set('studio:task-error:' + item.id, reason, 'EX', 86400);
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
          shotNumber: shot.position + 1, title: shot.title, dialogue: shot.dialogue, subtitle: shot.title,
          durationSeconds: shot.durationMs / 1000, storageKey, mediaKind: output?.mediaKind === 'video' ? 'video' : 'image',
        });
      }
      let bundle: Awaited<ReturnType<typeof handlers.export>>;
      try {
        bundle = await handlers.export({ scope, mode, clips, format: 'mp4_bundle', idemKey: exportId, projectTitle: production.title });
      } catch (error) {
        console.error('FFmpeg 导出失败', error instanceof Error ? error.name : '未知异常');
        throw new Error('导出文件生成失败，请检查素材和 FFmpeg 配置');
      }
      const files = [bundle.mp4, bundle.fcpxml, bundle.srt];
      await db.transaction(async (tx) => {
        await tx.insert(blob).values(files.map(({ digest, storageKey }) => ({ ...scope, digest, storageKey, refCount: 1 })))
          .onConflictDoNothing();
      });
      return {
        mp4Url: '/api/blobs/' + bundle.mp4.digest,
        fcpxmlUrl: '/api/blobs/' + bundle.fcpxml.digest,
        srtUrl: '/api/blobs/' + bundle.srt.digest,
      };
    },
  };
}
