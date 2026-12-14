import { PassThrough } from 'node:stream';
import { Body, Controller, Get, Inject, Module, Param, Post, Req, Res, StreamableFile } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { and, eq, notInArray } from 'drizzle-orm';
import { z } from 'zod';
import { ExecutionRepository, artifact, canvas, createRedisRunTokenStore, nodeTask, run, tenant } from '@ai-drama-studio/db';
import { TERMINAL_RUN_STATUSES, createRunRequestSchema, exportJobSchema, runProgressEventSchema } from '@ai-drama-studio/contracts';
import type { RunProgressEvent } from '@ai-drama-studio/contracts';
import { completedEvent, hashKey, isRunComplete, isTaskComplete, liveScope, runChannel, taskEvent } from '@ai-drama-studio/worker';
import type { ExportWork } from '@ai-drama-studio/worker';
import { apiError, found, parse, ReviewerAllowed, Studio } from '../../studio.module.ts';
import { BillingModule, Estimates } from '../billing/billing.module.ts';
import { shouldAcceptSseTaskEvent } from './sse-ordering.ts';

const estimateSchema = createRunRequestSchema.pick({ canvasId: true, scopeNodeIds: true });
const receiptSchema = z.strictObject({ digest: z.string(), runId: z.string() });

@Controller('runs')
class RunController {
  constructor(@Inject(Studio) private readonly studio: Studio, @Inject(Estimates) private readonly estimates: Estimates) {}

  @ReviewerAllowed()
  @Post('estimate')
  async estimate(@Req() request: FastifyRequest, @Body() body: unknown) {
    const input = parse(estimateSchema, body);
    const scope = await this.studio.scope(request);
    return (await this.estimates.prepare(this.studio.db, scope, input.canvasId, input.scopeNodeIds)).estimate;
  }

  @Post()
  async create(@Req() request: FastifyRequest, @Body() body: unknown) {
    const input = parse(createRunRequestSchema, body);
    const scope = await this.studio.scope(request);
    const { canvasId, clientToken } = input;
    const scopeNodeIds = [...input.scopeNodeIds].sort();
    const digest = hashKey({ canvasId, clientToken, scopeNodeIds });
    if (request.headers['idempotency-key'] !== undefined && request.headers['idempotency-key'] !== digest) {
      apiError(400, 'invalid_idempotency_key', '请求幂等头与请求内容不一致');
    }
    if (!input.quoteDigest) apiError(400, 'quote_changed', '请先获取报价');
    const receiptKey = 'studio:run-receipt:' + hashKey({ ...scope, clientToken });
    const { run: saved, tasks, productionId } = await this.studio.transaction(async (db) => {
      // 按租户、画布顺序加锁，与冻结和结算共用锁顺序。
      await db.select({ id: tenant.tenantId }).from(tenant).where(liveScope(tenant, scope)).for('update');
      const [stage] = await db.select().from(canvas).where(and(liveScope(canvas, scope), eq(canvas.id, canvasId))).for('update');
      const { productionId } = found(stage, '画布');
      const cached = await this.studio.redis.get(receiptKey);
      if (cached) {
        const receipt = receiptSchema.parse(JSON.parse(cached));
        if (receipt.digest !== digest) apiError(409, 'idempotency_conflict', '请求幂等令牌已用于其他执行范围');
        const [saved] = await db.select().from(run).where(and(liveScope(run, scope), eq(run.id, receipt.runId), eq(run.canvasId, canvasId)));
        if (saved) {
          const tasks = await db.select().from(nodeTask).where(and(liveScope(nodeTask, scope), eq(nodeTask.runId, saved.id)));
          return { run: saved, tasks, productionId };
        }
      }
      const { estimate, costByNodeId, selected, graph } = await this.estimates.prepare(db, scope, canvasId, scopeNodeIds);
      if (estimate.quoteDigest !== input.quoteDigest) apiError(409, 'quote_changed', '报价已变化，请重新确认');
      // 同租户相同范围的并发提交复用活动任务。终态后新令牌允许重试失败或取消的节点。
      const [active] = await db.select().from(run).where(and(liveScope(run, scope),
        notInArray(run.status, [...TERMINAL_RUN_STATUSES]))).limit(1);
      if (active) {
        if (active.canvasId !== canvasId || hashKey(active.scopeJson) !== hashKey(scopeNodeIds)
          || active.planJson.some(p => selected.find(n => n.id === p.nodeId)?.state.rev !== p.rev)) {
          apiError(409, 'run_active', '当前工作区已有运行中的任务');
        }
        const tasks = await db.select().from(nodeTask).where(and(liveScope(nodeTask, scope), eq(nodeTask.runId, active.id)));
        return { run: active, tasks, productionId };
      }
      const runScopeDigest = hashKey({ scopeNodeIds, clientToken });
      const rows = estimate.items.map((item) => {
        const node = selected.find(({ id }) => id === item.nodeId)!;
        const params = Object.fromEntries(Object.entries(node.params).sort(([a], [b]) => a.localeCompare(b)));
        const revisions = graph.bindings.filter(({ targetNodeId }) => targetNodeId === node.id)
          .map(({ sourceNodeId }) => [sourceNodeId, graph.nodes.find(({ id }) => id === sourceNodeId)?.state.rev])
          .sort(([a], [b]) => String(a).localeCompare(String(b)));
        const idemKey = hashKey({
          ...scope, canvasId, nodeId: node.id, targetRev: node.state.rev + 1, engineRef: node.engineRef,
          paramsDigest: hashKey({ params, revisions }), runScopeDigest,
        });
        return {
          nodeId: item.nodeId, idemKey, reserve: {
            idemKey: hashKey({ quoteId: idemKey, kind: 'reserve' }), computePoints: -item.computePoints,
            currency: item.currency, costMicros: costByNodeId.get(item.nodeId) ?? 0n,
          },
        };
      });
      const repository = new ExecutionRepository(db, scope, createRedisRunTokenStore(this.studio.redis));
      try {
        return { ...await repository.createRun({ ...input, scopeNodeIds, tasks: rows }), productionId };
      } catch (error) {
        if (error instanceof Error && error.message.includes('幂等')) apiError(409, 'idempotency_conflict', error.message);
        if (error instanceof Error && error.message === '租户可用积分不足') apiError(409, 'insufficient_points', error.message);
        throw error;
      }
    });
    // 必须先提交数据库，再投队列并尽力缓存回执。队列投递按 jobId 幂等，回执缓存失败不影响已提交任务。
    if (!isRunComplete(saved.status)) {
      await this.studio.generation.add('generation', {
        scope: { ...scope, productionId, canvasId }, runId: saved.id,
      }, { jobId: saved.id, attempts: 3, backoff: { type: 'exponential', delay: 1000 } });
    }
    try {
      await this.studio.redis.set(receiptKey, JSON.stringify({ digest, runId: saved.id }), 'EX', 600);
    } catch {
      // Redis 回执写入失败由 DB L2 幂等键与活动批次复用兜底。
    }
    return { run: { id: saved.id, status: saved.status }, tasks: tasks.map(({ id, nodeId, status, progress }) =>
      ({ id, nodeId, status, progress })) };
  }

  @Post(':runId/cancel')
  async cancel(@Req() request: FastifyRequest, @Param('runId') runId: string) {
    const scope = await this.studio.scope(request);
    const repo = new ExecutionRepository(this.studio.db, scope, createRedisRunTokenStore(this.studio.redis));
    const result = found(await repo.cancelQueuedTasks(runId, taskId => hashKey({ taskId, kind: 'refund' })), '执行');
    if (result.changed) {
      if (isRunComplete(result.run.status)) {
        try {
          const job = await this.studio.generation.getJob(runId);
          if (job && ['waiting', 'delayed'].includes(await job.getState())) await job.remove();
        } catch {
          // 清理排队作业失败不影响数据库终态与退款。
        }
      }
      const events = result.canceledTasks.map(task => taskEvent(task));
      if (isRunComplete(result.run.status)) events.push(completedEvent(result.run));
      await Promise.allSettled(events.map(event => this.studio.redis.publish(runChannel(runId), JSON.stringify(event))));
    }
    return { run: { id: runId, status: result.run.status }, canceledCount: result.canceledTasks.length };
  }

  @Get(':runId/events')
  async events(@Req() request: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply, @Param('runId') runId: string) {
    const scope = await this.studio.scope(request);
    const db = this.studio.db;
    const scopeFilter = and(liveScope(run, scope), eq(run.id, runId));
    const [existing] = await db.select({ id: run.id }).from(run).where(scopeFilter);
    found(existing, '执行');
    const subscriber = this.studio.redis.duplicate({ enableOfflineQueue: true, retryStrategy: () => null });
    const stream = new PassThrough();
    const channel = runChannel(runId);
    let buffering = true;
    let subscriberClosed = false;
    const buffer: RunProgressEvent[] = [];
    const lastByTask = new Map<string, RunProgressEvent>();
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let completed = false;

    const clearHeartbeat = () => {
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = undefined;
      }
    };
    const finishStream = () => {
      clearHeartbeat();
      subscriber.disconnect();
      if (!stream.writableEnded && !stream.destroyed) stream.end();
    };
    const dispose = () => {
      clearHeartbeat();
      subscriber.disconnect();
      if (!stream.destroyed) stream.destroy();
    };
    reply.raw.once('close', dispose);
    stream.once('close', () => {
      clearHeartbeat();
      subscriber.disconnect();
    });
    stream.on('error', dispose);
    const onSubscriberLost = () => {
      subscriberClosed = true;
      if (!buffering) finishStream();
    };
    subscriber.on('error', onSubscriberLost);
    subscriber.on('end', onSubscriberLost);

    function send(event: RunProgressEvent) {
      if (completed || stream.writableEnded || stream.destroyed) return;
      if (event.taskId) {
        const previous = lastByTask.get(event.taskId);
        if (!shouldAcceptSseTaskEvent(previous, event)) return;
        lastByTask.set(event.taskId, event);
      }
      const eventId = hashKey([event.eventType, event.taskId, event.status, event.timestamp]);
      stream.write('id: ' + eventId + '\nevent: ' + event.eventType + '\ndata: ' + JSON.stringify(event) + '\n\n');
      if (event.eventType === 'run.completed') {
        completed = true;
        finishStream();
      }
    }
    subscriber.on('message', (received, value) => {
      if (received !== channel) return;
      let parsed: ReturnType<typeof runProgressEventSchema.safeParse>;
      try { parsed = runProgressEventSchema.safeParse(JSON.parse(value)); } catch { return; }
      if (!parsed.success || parsed.data.runId !== runId) return;
      if (buffering) buffer.push(parsed.data);
      else send(parsed.data);
    });
    try {
      // 订阅确认后再查同一数据库快照，缓冲建连期间发布的事件。
      await subscriber.subscribe(channel);
      const { current, rows } = await db.transaction(async (tx) => {
        const [current] = await tx.select().from(run).where(scopeFilter);
        const rows = await tx.select({ task: nodeTask, output: artifact }).from(nodeTask)
          .leftJoin(artifact, and(liveScope(artifact, scope), eq(artifact.taskId, nodeTask.id)))
          .where(and(liveScope(nodeTask, scope), eq(nodeTask.runId, runId)));
        return { current: found(current, '执行'), rows };
      }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
      for (const { task, output } of rows) {
        const error = task.status === 'failed' ? await this.studio.redis.get('studio:task-error:' + task.id) : undefined;
        send(taskEvent(task, output ?? undefined, error ?? undefined));
      }
      if (isRunComplete(current.status)) send(completedEvent(current));
      buffering = false;
      for (const event of buffer) send(event);
      if (subscriberClosed && !completed) {
        finishStream();
      } else if (!completed && !stream.writableEnded && !stream.destroyed) {
        heartbeat = setInterval(() => {
          if (completed || stream.writableEnded || stream.destroyed) {
            clearHeartbeat();
            return;
          }
          stream.write(': keep-alive\n\n');
        }, 15_000);
      }
      reply.header('Cache-Control', 'no-cache, no-transform');
      reply.header('X-Accel-Buffering', 'no');
      return new StreamableFile(stream, { type: 'text/event-stream; charset=utf-8' });
    } catch (error) {
      dispose();
      throw error;
    }
  }
}

@Controller('exports')
class ExportController {
  constructor(@Inject(Studio) private readonly studio: Studio) {}

  @Get(':exportId')
  async get(@Req() request: FastifyRequest, @Param('exportId') exportId: string) {
    const scope = await this.studio.scope(request);
    const job = await this.studio.exports.getJob(exportId);
    if (!job || job.data.scope.tenantId !== scope.tenantId || job.data.scope.region !== scope.region) {
      apiError(404, 'not_found', '导出任务不存在');
    }
    const { episodeId, mode, createdAt }: ExportWork = job.data;
    const state = await job.getState();
    const status = state === 'active' ? 'running' : state === 'completed' ? 'succeeded' : state === 'failed' ? 'failed' : 'queued';
    const current = ['failed', 'succeeded'].includes(status) ? await this.studio.exports.getJob(exportId) ?? job : job;
    return exportJobSchema.parse({
      exportId, episodeId, mode, status, createdAt,
      ...(status === 'succeeded' && current.returnvalue),
      ...(status === 'failed' && { errorMessage: current.failedReason?.slice(0, 500) ?? '导出失败' }),
    });
  }
}

@Module({ imports: [BillingModule], controllers: [RunController, ExportController] })
export class ExecutionModule {}
