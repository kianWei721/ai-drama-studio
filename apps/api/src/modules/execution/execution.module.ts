import { PassThrough } from 'node:stream';
import { Body, Controller, Get, Inject, Injectable, Module, Param, Post, Query, Req, Res, StreamableFile } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { and, asc, desc, eq, inArray, notInArray } from 'drizzle-orm';
import { z } from 'zod';
import {
  ExecutionRepository, artifact, canvas, createRedisRunTokenStore, ledger, node, nodeTask, production, run, shot, tenant,
} from '@ai-drama-studio/db';
import type { Db, RepositoryScope } from '@ai-drama-studio/db';
import {
  TERMINAL_RUN_STATUSES, createRunRequestSchema, exportJobSchema, productionRunsResponseSchema,
  runDiagnosticsSchema, runProgressEventSchema, runStatusSchema, sanitizeDiagnosticText,
} from '@ai-drama-studio/contracts';
import type { CreateRunRequest, Currency, MediaKind, RunProgressEvent, RunStatus, TaskRetryMode, TaskStatus } from '@ai-drama-studio/contracts';
import { inferDifficultyTier, inferMetricTaskKind, normalizeTaskPriority } from '@ai-drama-studio/domain';
import { completedEvent, hashKey, isRunComplete, isTaskComplete, liveScope, runChannel, taskEvent } from '@ai-drama-studio/worker';
import type { ExportWork } from '@ai-drama-studio/worker';
import { apiError, found, parse, ReviewerAllowed, Studio } from '../../studio.module.ts';
import { BillingModule, Estimates } from '../billing/billing.module.ts';
import { shouldAcceptSseTaskEvent } from './sse-ordering.ts';

const estimateSchema = createRunRequestSchema.pick({ canvasId: true, scopeNodeIds: true });
const receiptSchema = z.strictObject({ digest: z.string(), runId: z.string() });
const listRunsQuerySchema = z.strictObject({
  status: runStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
});

function durationBetween(start: Date, end: Date, inFlight = false): number {
  const effectiveEnd = inFlight ? Math.max(end.getTime(), Date.now()) : end.getTime();
  return Math.max(0, effectiveEnd - start.getTime());
}

function taskRetryModeFor(runStatus: RunStatus, taskStatus: TaskStatus): TaskRetryMode {
  if (!isRunComplete(runStatus)) {
    return isTaskComplete(taskStatus) ? 'none' : 'resume_existing';
  }
  return taskStatus === 'succeeded' ? 'none' : 'new_generation';
}

function runRetryModeFor(runStatus: RunStatus, statuses: readonly TaskStatus[]): TaskRetryMode {
  if (!isRunComplete(runStatus)) return 'resume_existing';
  return statuses.some((status) => status !== 'succeeded') ? 'new_generation' : 'none';
}

async function readTaskRedisMap(redis: Studio['redis'], prefix: string, taskIds: readonly string[]): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (!taskIds.length) return result;
  try {
    const values = await redis.mget(...taskIds.map((id) => prefix + id));
    taskIds.forEach((id, index) => {
      const value = values[index];
      if (typeof value === 'string' && value.length > 0) result.set(id, value);
    });
  } catch {
    // Redis 诊断辅数据读取失败时降级为空，不阻塞核心查询。
  }
  return result;
}

@Injectable()
export class RunSubmissionService {
  constructor(
    @Inject(Studio) private readonly studio: Studio,
    @Inject(Estimates) private readonly estimates: Estimates,
  ) {}

  /**
   * 在外层事务内创建 Run 与 NodeTask 并同事务冻结积分（调用方须已按 tenant → canvas 顺序加锁）。
   */
  async createInLockedTx(
    db: Db,
    scope: RepositoryScope,
    productionId: string,
    input: CreateRunRequest,
  ) {
    const { canvasId, clientToken } = input;
    const scopeNodeIds = [...input.scopeNodeIds].sort();
    const digest = hashKey({ canvasId, clientToken, scopeNodeIds });
    if (!input.quoteDigest) apiError(400, 'quote_changed', '请先获取报价');
    const receiptKey = 'studio:run-receipt:' + hashKey({ ...scope, clientToken });

    try {
      const cached = await this.studio.redis.get(receiptKey);
      if (cached) {
        const receipt = receiptSchema.parse(JSON.parse(cached));
        if (receipt.digest !== digest) apiError(409, 'idempotency_conflict', '请求幂等令牌已用于其他执行范围');
        const [saved] = await db.select().from(run).where(and(liveScope(run, scope), eq(run.id, receipt.runId), eq(run.canvasId, canvasId)));
        if (saved) {
          const tasks = await db.select().from(nodeTask).where(and(liveScope(nodeTask, scope), eq(nodeTask.runId, saved.id)));
          return { run: saved, tasks, productionId, receiptKey, digest };
        }
      }
    } catch (error) {
      if (error instanceof Error && 'getStatus' in error) throw error;
      // Redis 缓存读失败时由数据库 L2/L3 幂等键兜底。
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
      return { run: active, tasks, productionId, receiptKey, digest };
    }

    const runScopeDigest = hashKey({ scopeNodeIds, clientToken });
    const priority = normalizeTaskPriority(input.priority);
    const capabilities = this.studio.config.ports.vendorAdapterRegistry.list();
    const rows = estimate.items.map((item) => {
      const targetNode = selected.find(({ id }) => id === item.nodeId)!;
      const params = Object.fromEntries(Object.entries(targetNode.params).sort(([a], [b]) => a.localeCompare(b)));
      const incoming = graph.bindings.filter(({ targetNodeId }) => targetNodeId === targetNode.id);
      const revisions = incoming
        .map(({ sourceNodeId }) => [sourceNodeId, graph.nodes.find(({ id }) => id === sourceNodeId)?.state.rev])
        .sort(([a], [b]) => String(a).localeCompare(String(b)));
      const idemKey = hashKey({
        ...scope, canvasId, nodeId: targetNode.id, targetRev: targetNode.state.rev + 1, engineRef: targetNode.engineRef,
        paramsDigest: hashKey({ params, revisions }), runScopeDigest,
      });
      const capability = capabilities.find(({ engineId }) => engineId === targetNode.engineRef?.engineId);
      const effectiveMediaKind: MediaKind = capability?.mediaKind
        ?? (targetNode.slotRole === 'motion'
          ? 'video'
          : targetNode.slotRole === 'voice'
            ? 'audio'
            : targetNode.slotRole === 'script'
              ? 'text'
              : 'image');
      const referenceCount = Math.max(targetNode.params.referenceArtifactIds?.length ?? 0, incoming.length);
      return {
        nodeId: item.nodeId,
        idemKey,
        engineId: targetNode.engineRef?.engineId ?? null,
        mediaKind: effectiveMediaKind,
        taskKind: inferMetricTaskKind({
          kind: targetNode.kind,
          slotRole: targetNode.slotRole,
          mediaKind: effectiveMediaKind,
        }),
        difficultyTier: inferDifficultyTier({
          mediaKind: effectiveMediaKind,
          referenceCount,
          textLength: targetNode.text.length,
        }),
        priority,
        reserve: {
          idemKey: hashKey({ quoteId: idemKey, kind: 'reserve' }), computePoints: -item.computePoints,
          currency: item.currency, costMicros: costByNodeId.get(item.nodeId) ?? 0n,
        },
      };
    });
    const repository = new ExecutionRepository(db, scope, createRedisRunTokenStore(this.studio.redis));
    try {
      const created = await repository.createRun({ ...input, scopeNodeIds, tasks: rows });
      return { ...created, productionId, receiptKey, digest };
    } catch (error) {
      if (error instanceof Error && error.message.includes('幂等')) apiError(409, 'idempotency_conflict', error.message);
      if (error instanceof Error && error.message === '租户可用积分不足') apiError(409, 'insufficient_points', error.message);
      throw error;
    }
  }

  async enqueueRun(
    scope: RepositoryScope,
    productionId: string,
    canvasId: string,
    runId: string,
    receipt?: { key: string; digest: string },
    priority?: number,
  ) {
    const normalizedPriority = normalizeTaskPriority(priority);
    await this.studio.generation.add('generation', {
      scope: { ...scope, productionId, canvasId }, runId,
    }, { jobId: runId, priority: normalizedPriority, attempts: 3, backoff: { type: 'exponential', delay: 1000 } });
    if (receipt) {
      try {
        await this.studio.redis.set(receipt.key, JSON.stringify({ digest: receipt.digest, runId }), 'EX', 600);
      } catch {
        // Redis 回执写入失败由 DB L2 幂等键与活动批次复用兜底。
      }
    }
  }

  async submit(
    scope: RepositoryScope,
    input: CreateRunRequest,
    idempotencyHeader?: string | string[],
  ) {
    const { canvasId, clientToken } = input;
    const scopeNodeIds = [...input.scopeNodeIds].sort();
    const digest = hashKey({ canvasId, clientToken, scopeNodeIds });
    if (idempotencyHeader !== undefined && idempotencyHeader !== digest) {
      apiError(400, 'invalid_idempotency_key', '请求幂等头与请求内容不一致');
    }
    if (!input.quoteDigest) apiError(400, 'quote_changed', '请先获取报价');

    const created = await this.studio.transaction(async (db) => {
      // 按租户、画布顺序加锁，与冻结和结算共用锁顺序。
      await db.select({ id: tenant.tenantId }).from(tenant).where(liveScope(tenant, scope)).for('update');
      const [stage] = await db.select().from(canvas).where(and(liveScope(canvas, scope), eq(canvas.id, canvasId))).for('update');
      const { productionId } = found(stage, '画布');
      return this.createInLockedTx(db, scope, productionId, input);
    });

    if (!isRunComplete(created.run.status)) {
      await this.enqueueRun(scope, created.productionId, canvasId, created.run.id, {
        key: created.receiptKey, digest: created.digest,
      }, input.priority);
    }
    return created;
  }
}

@Controller('runs')
class RunController {
  constructor(
    @Inject(Studio) private readonly studio: Studio,
    @Inject(Estimates) private readonly estimates: Estimates,
    @Inject(RunSubmissionService) private readonly runSubmission: RunSubmissionService,
  ) {}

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
    const { run: saved, tasks } = await this.runSubmission.submit(scope, input, request.headers['idempotency-key']);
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
          if (job && ['waiting', 'delayed', 'prioritized'].includes(await job.getState())) await job.remove();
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

  @Get(':runId/diagnostics')
  async diagnostics(@Req() request: FastifyRequest, @Param('runId') runId: string) {
    const scope = await this.studio.scope(request);
    const snapshot = await this.studio.db.transaction(async (tx) => {
      const [runRow] = await tx.select().from(run).where(and(liveScope(run, scope), eq(run.id, runId)));
      const savedRun = found(runRow, '执行');
      const [stageRow] = await tx.select({ id: canvas.id, productionId: canvas.productionId }).from(canvas)
        .where(and(liveScope(canvas, scope), eq(canvas.id, savedRun.canvasId)));
      const stage = found(stageRow, '画布');
      const taskRows = await tx.select().from(nodeTask)
        .where(and(liveScope(nodeTask, scope), eq(nodeTask.runId, savedRun.id)))
        .orderBy(asc(nodeTask.createdAt), asc(nodeTask.id));
      const nodeIds = [...new Set(taskRows.map((row) => row.nodeId))];
      const taskIds = taskRows.map((row) => row.id);
      const nodeRows = nodeIds.length
        ? await tx.select({
          id: node.id, title: node.title, slotRole: node.slotRole, sourceShotId: node.sourceShotId, engineRef: node.engineRef,
        }).from(node).where(and(liveScope(node, scope), eq(node.canvasId, savedRun.canvasId), inArray(node.id, nodeIds)))
        : [];
      const shotIds = [...new Set(nodeRows.flatMap((row) => (row.sourceShotId ? [row.sourceShotId] : [])))];
      const shotRows = shotIds.length
        ? await tx.select({ id: shot.id, position: shot.position, title: shot.title }).from(shot)
          .where(and(liveScope(shot, scope), inArray(shot.id, shotIds)))
          .orderBy(asc(shot.position))
        : [];
      const artifactRows = taskIds.length
        ? await tx.select({
          id: artifact.id, taskId: artifact.taskId, rev: artifact.rev, mediaKind: artifact.mediaKind,
          mediaType: artifact.mediaType, blobDigest: artifact.blobDigest, createdAt: artifact.createdAt,
        }).from(artifact).where(and(liveScope(artifact, scope), inArray(artifact.taskId, taskIds)))
        : [];
      // 严格仅查公开账本列，禁止读取 costMicros 与 idemKey。
      const ledgerRows = taskIds.length
        ? await tx.select({
          taskId: ledger.taskId, kind: ledger.kind, computePoints: ledger.computePoints,
          settledPoints: ledger.settledPoints, currency: ledger.currency, createdAt: ledger.createdAt,
        }).from(ledger).where(and(liveScope(ledger, scope), inArray(ledger.taskId, taskIds)))
          .orderBy(asc(ledger.createdAt))
        : [];
      return { savedRun, stage, taskRows, nodeRows, shotRows, artifactRows, ledgerRows };
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });

    const taskIds = snapshot.taskRows.map((row) => row.id);
    const errorTaskIds = snapshot.taskRows
      .filter((row) => row.status === 'failed' || row.status === 'skipped')
      .map((row) => row.id);
    const [errorMap, attemptMap] = await Promise.all([
      readTaskRedisMap(this.studio.redis, 'studio:task-error:', errorTaskIds),
      readTaskRedisMap(this.studio.redis, 'studio:task-attempts:', taskIds),
    ]);

    const nodeById = new Map(snapshot.nodeRows.map((row) => [row.id, row]));
    const shotById = new Map(snapshot.shotRows.map((row) => [row.id, row]));
    const planByNodeId = new Map(snapshot.savedRun.planJson.map((item) => [item.nodeId, item]));
    const artifactByTaskId = new Map(snapshot.artifactRows.flatMap((row) => (row.taskId ? [[row.taskId, row] as const] : [])));
    const ledgerByTaskId = new Map<string, typeof snapshot.ledgerRows>();
    for (const row of snapshot.ledgerRows) {
      if (!row.taskId) continue;
      const list = ledgerByTaskId.get(row.taskId) ?? [];
      list.push(row);
      ledgerByTaskId.set(row.taskId, list);
    }

    let reservedPoints = 0;
    let settledPoints = 0;
    let refundedPoints = 0;
    let currency: Currency = this.studio.config.ports.vendorAdapterRegistry.list()[0]?.pricing.currency ?? 'CNY';
    for (const entry of snapshot.ledgerRows) {
      currency = entry.currency;
      if (entry.kind === 'reserve') reservedPoints += Math.max(0, -entry.computePoints);
      if (entry.kind === 'settle') settledPoints += entry.settledPoints ?? 0;
      if (entry.kind === 'refund') refundedPoints += Math.max(0, entry.computePoints);
    }

    const tasks = snapshot.taskRows.map((taskRow) => {
      const nodeRow = nodeById.get(taskRow.nodeId);
      const shotRow = nodeRow?.sourceShotId ? shotById.get(nodeRow.sourceShotId) : undefined;
      const planItem = planByNodeId.get(taskRow.nodeId);
      const art = artifactByTaskId.get(taskRow.id);
      const entries = ledgerByTaskId.get(taskRow.id) ?? [];
      const rawAttempts = attemptMap.get(taskRow.id);
      const parsedAttempts = rawAttempts ? Number(rawAttempts) : NaN;
      const inferredAttempts = ['queued', 'canceled', 'skipped'].includes(taskRow.status) ? 0 : 1;
      const attempts = Number.isInteger(parsedAttempts) && parsedAttempts >= 0 ? parsedAttempts : inferredAttempts;
      return {
        taskId: taskRow.id,
        nodeId: taskRow.nodeId,
        nodeTitle: nodeRow?.title ?? taskRow.nodeId,
        slotRole: nodeRow?.slotRole ?? null,
        shotId: shotRow?.id ?? null,
        shotTitle: shotRow?.title ?? null,
        engineId: planItem?.engineRef?.engineId ?? nodeRow?.engineRef?.engineId ?? null,
        targetRev: planItem ? planItem.rev + 1 : null,
        promptLength: planItem?.params.prompt?.length ?? 0,
        referenceCount: planItem?.params.referenceArtifactIds?.length ?? 0,
        status: taskRow.status,
        progress: taskRow.progress,
        attempts,
        retryCount: Math.max(0, attempts - 1),
        errorSummary: sanitizeDiagnosticText(errorMap.get(taskRow.id)),
        createdAt: taskRow.createdAt.toISOString(),
        updatedAt: taskRow.updatedAt.toISOString(),
        durationMs: durationBetween(taskRow.createdAt, taskRow.updatedAt, !isTaskComplete(taskRow.status)),
        artifact: art ? {
          artifactId: art.id,
          rev: art.rev,
          mediaKind: art.mediaKind,
          mediaType: art.mediaType,
          blobDigest: art.blobDigest,
          createdAt: art.createdAt.toISOString(),
        } : null,
        ledger: entries.map((entry) => ({
          kind: entry.kind,
          points: entry.computePoints,
          settledPoints: entry.settledPoints,
          currency: entry.currency,
          createdAt: entry.createdAt.toISOString(),
        })),
      };
    });

    return runDiagnosticsSchema.parse({
      runId: snapshot.savedRun.id,
      productionId: snapshot.stage.productionId,
      canvasId: snapshot.savedRun.canvasId,
      status: snapshot.savedRun.status,
      retryMode: runRetryModeFor(snapshot.savedRun.status, snapshot.taskRows.map((row) => row.status)),
      createdAt: snapshot.savedRun.createdAt.toISOString(),
      updatedAt: snapshot.savedRun.updatedAt.toISOString(),
      durationMs: durationBetween(snapshot.savedRun.createdAt, snapshot.savedRun.updatedAt, !isRunComplete(snapshot.savedRun.status)),
      redacted: true,
      billingSummary: { currency, reservedPoints, settledPoints, refundedPoints },
      affectedShots: snapshot.shotRows.map((row) => ({ shotId: row.id, position: row.position, title: row.title })),
      tasks,
    });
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

@Controller('productions')
class ProductionRunsController {
  constructor(@Inject(Studio) private readonly studio: Studio) {}

  @Get(':id/runs')
  async list(@Req() request: FastifyRequest, @Param('id') productionId: string, @Query() rawQuery: Record<string, unknown>) {
    const query = parse(listRunsQuerySchema, {
      ...(rawQuery.status !== undefined && rawQuery.status !== '' && { status: rawQuery.status }),
      ...(rawQuery.limit !== undefined && rawQuery.limit !== '' && { limit: rawQuery.limit }),
    });
    const scope = await this.studio.scope(request);
    const limit = query.limit ?? 20;
    const snapshot = await this.studio.db.transaction(async (tx) => {
      const [prod] = await tx.select({ id: production.id }).from(production)
        .where(and(liveScope(production, scope), eq(production.id, productionId)));
      found(prod, '作品');
      const canvases = await tx.select({ id: canvas.id }).from(canvas)
        .where(and(liveScope(canvas, scope), eq(canvas.productionId, productionId)));
      const canvasIds = canvases.map((row) => row.id);
      if (!canvasIds.length) return { runRows: [], taskRows: [], nodeRows: [], shotRows: [] };
      const runRows = await tx.select().from(run).where(and(
        liveScope(run, scope),
        inArray(run.canvasId, canvasIds),
        ...(query.status ? [eq(run.status, query.status)] : []),
      )).orderBy(desc(run.createdAt), desc(run.id)).limit(limit);
      if (!runRows.length) return { runRows, taskRows: [], nodeRows: [], shotRows: [] };
      const runIds = runRows.map((row) => row.id);
      const taskRows = await tx.select().from(nodeTask)
        .where(and(liveScope(nodeTask, scope), inArray(nodeTask.runId, runIds)))
        .orderBy(asc(nodeTask.createdAt), asc(nodeTask.id));
      const nodeIds = [...new Set(taskRows.map((row) => row.nodeId))];
      const nodeRows = nodeIds.length
        ? await tx.select({
          id: node.id, canvasId: node.canvasId, title: node.title, slotRole: node.slotRole,
          sourceShotId: node.sourceShotId, engineRef: node.engineRef,
        }).from(node).where(and(liveScope(node, scope), inArray(node.canvasId, canvasIds), inArray(node.id, nodeIds)))
        : [];
      const shotIds = [...new Set(nodeRows.flatMap((row) => (row.sourceShotId ? [row.sourceShotId] : [])))];
      const shotRows = shotIds.length
        ? await tx.select({ id: shot.id, position: shot.position, title: shot.title }).from(shot)
          .where(and(liveScope(shot, scope), inArray(shot.id, shotIds)))
          .orderBy(asc(shot.position))
        : [];
      return { runRows, taskRows, nodeRows, shotRows };
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });

    const errorTaskIds = snapshot.taskRows
      .filter((row) => row.status === 'failed' || row.status === 'skipped')
      .map((row) => row.id);
    const errorMap = await readTaskRedisMap(this.studio.redis, 'studio:task-error:', errorTaskIds);

    const nodeByKey = new Map(snapshot.nodeRows.map((row) => [`${row.canvasId}:${row.id}`, row]));
    const shotById = new Map(snapshot.shotRows.map((row) => [row.id, row]));
    const tasksByRunId = new Map<string, typeof snapshot.taskRows>();
    for (const row of snapshot.taskRows) {
      const list = tasksByRunId.get(row.runId) ?? [];
      list.push(row);
      tasksByRunId.set(row.runId, list);
    }

    const runs = snapshot.runRows.map((runRow) => {
      const tasks = tasksByRunId.get(runRow.id) ?? [];
      const planByNodeId = new Map(runRow.planJson.map((item) => [item.nodeId, item]));
      const summary = { total: tasks.length, queued: 0, running: 0, succeeded: 0, failed: 0, canceled: 0, skipped: 0 };
      const affectedShotMap = new Map<string, { shotId: string; position: number; title: string }>();
      const taskViews = tasks.map((taskRow) => {
        if (taskRow.status === 'queued') summary.queued += 1;
        else if (taskRow.status === 'submitted' || taskRow.status === 'running' || taskRow.status === 'retrying') summary.running += 1;
        else if (taskRow.status === 'succeeded') summary.succeeded += 1;
        else if (taskRow.status === 'failed') summary.failed += 1;
        else if (taskRow.status === 'canceled') summary.canceled += 1;
        else if (taskRow.status === 'skipped') summary.skipped += 1;
        const nodeRow = nodeByKey.get(`${runRow.canvasId}:${taskRow.nodeId}`);
        const shotRow = nodeRow?.sourceShotId ? shotById.get(nodeRow.sourceShotId) : undefined;
        if (shotRow) affectedShotMap.set(shotRow.id, { shotId: shotRow.id, position: shotRow.position, title: shotRow.title });
        const planItem = planByNodeId.get(taskRow.nodeId);
        return {
          taskId: taskRow.id,
          nodeId: taskRow.nodeId,
          nodeTitle: nodeRow?.title ?? taskRow.nodeId,
          slotRole: nodeRow?.slotRole ?? null,
          shotId: shotRow?.id ?? null,
          shotTitle: shotRow?.title ?? null,
          engineId: planItem?.engineRef?.engineId ?? nodeRow?.engineRef?.engineId ?? null,
          status: taskRow.status,
          progress: taskRow.progress,
          errorSummary: sanitizeDiagnosticText(errorMap.get(taskRow.id)),
          retryMode: taskRetryModeFor(runRow.status, taskRow.status),
          createdAt: taskRow.createdAt.toISOString(),
          updatedAt: taskRow.updatedAt.toISOString(),
          durationMs: durationBetween(taskRow.createdAt, taskRow.updatedAt, !isTaskComplete(taskRow.status)),
        };
      });
      const affectedShots = [...affectedShotMap.values()].sort((a, b) => a.position - b.position);
      return {
        runId: runRow.id,
        canvasId: runRow.canvasId,
        status: runRow.status,
        retryMode: runRetryModeFor(runRow.status, tasks.map((row) => row.status)),
        createdAt: runRow.createdAt.toISOString(),
        updatedAt: runRow.updatedAt.toISOString(),
        durationMs: durationBetween(runRow.createdAt, runRow.updatedAt, !isRunComplete(runRow.status)),
        summary,
        affectedShots,
        tasks: taskViews,
      };
    });

    return productionRunsResponseSchema.parse({ productionId, runs });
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

@Module({
  imports: [BillingModule],
  controllers: [RunController, ProductionRunsController, ExportController],
  providers: [RunSubmissionService],
  exports: [RunSubmissionService],
})
export class ExecutionModule {}
