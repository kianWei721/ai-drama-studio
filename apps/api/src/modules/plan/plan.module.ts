import { Body, Controller, Get, HttpException, Inject, Module, Param, Post, Req } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { and, asc, eq, inArray, notInArray, or } from 'drizzle-orm';
import { z } from 'zod';
import { PlanRepository, StageRepository, canvas, episode, node, nodeBinding, nodeState, run, shot } from '@ai-drama-studio/db';
import type { Db, RepositoryScope } from '@ai-drama-studio/db';
import { blobDigest } from '@ai-drama-studio/adapters-region';
import type { GeneratedOutput } from '@ai-drama-studio/adapters-engine';
import { canonicalParamsSchema, exportRequestSchema, shotSchema, splitStoryRequestSchema } from '@ai-drama-studio/contracts';
import type { Binding, Shot } from '@ai-drama-studio/contracts';
import { computeShotBudget, normalizeShotDurations, projectShotToNodes } from '@ai-drama-studio/domain';
import { KEYFRAME_ENGINE, MOTION_ENGINE, SPLIT_ENGINE, hashKey, liveScope, mockShots } from '@ai-drama-studio/worker';
import { wireEpisode, wireGraph, wireShot } from '../../serializers.ts';
import { apiError, found, parse, Studio } from '../../studio.module.ts';

const productionInput = z.strictObject({
  title: shotSchema.shape.title, targetDurationSeconds: splitStoryRequestSchema.shape.targetDurationSeconds,
  aspectRatio: canonicalParamsSchema.shape.aspectRatio,
});
const splitOutput = z.strictObject({
  shots: shotSchema.pick({ title: true, script: true, storyboard: true, dialogue: true, shotSize: true,
    shotAngle: true, durationSeconds: true }).array(),
});
const primaryInput = z.strictObject({ nodeId: z.string().min(1), artifactId: shotSchema.shape.id });

async function loadProduction(db: Db, scope: RepositoryScope, id: string) {
  const plan = new PlanRepository(db, scope);
  const production = found(await plan.getProduction(id), '作品');
  const [first] = await plan.listEpisodes(id);
  const [stage] = await db.select().from(canvas).where(and(liveScope(canvas, scope), eq(canvas.productionId, id)))
    .orderBy(asc(canvas.createdAt)).limit(1);
  return { plan, production, episode: found(first, '剧集'), canvas: found(stage, '画布') };
}

@Controller('productions')
class ProductionController {
  constructor(@Inject(Studio) private readonly studio: Studio) {}

  @Post()
  async create(@Req() request: FastifyRequest, @Body() body: unknown) {
    const input = parse(productionInput, body);
    const scope = await this.studio.scope(request);
    return this.studio.transaction(async (db) => {
      const plan = new PlanRepository(db, scope);
      const production = await plan.createProduction(input.title);
      const createdEpisode = await plan.createEpisode({
        productionId: production.id, title: '第 1 集', position: 0, targetDurationMs: input.targetDurationSeconds * 1000,
      });
      const stage = await new StageRepository(db, scope).createCanvas({ productionId: production.id, title: input.title });
      if (input.aspectRatio) await this.studio.redis.set('studio:canvas-aspect:' + stage.id, input.aspectRatio);
      return {
        production: { id: production.id, title: production.title }, episode: wireEpisode(createdEpisode),
        canvas: { id: stage.id, productionId: production.id, episodeId: createdEpisode.id },
      };
    });
  }

  @Get(':id')
  async detail(@Req() request: FastifyRequest, @Param('id') id: string) {
    const scope = await this.studio.scope(request);
    const result = await loadProduction(this.studio.db, scope, id);
    const graph = found(await new StageRepository(this.studio.db, scope).getCanvas(result.canvas.id), '画布');
    return {
      production: { id, title: result.production.title }, episode: wireEpisode(result.episode),
      canvas: { id: result.canvas.id, productionId: id, episodeId: result.episode.id },
      shots: (await result.plan.listShots(result.episode.id)).map(wireShot), ...wireGraph(graph),
    };
  }

  @Post(':id/split')
  async split(@Req() request: FastifyRequest, @Param('id') id: string, @Body() body: unknown) {
    const input = parse(splitStoryRequestSchema, body);
    const scope = await this.studio.scope(request);
    const result = await loadProduction(this.studio.db, scope, id);
    const { ports, blobStore } = this.studio.config;
    const engineRef = input.engineRef ?? { engineId: SPLIT_ENGINE };
    const budget = computeShotBudget(input.targetDurationSeconds * 1000);
    // 当前线协议以整数秒表达分镜，因此将镜数限制在整数秒可行区间。
    const minSeconds = Math.ceil(budget.minShotDurationMs / 1000);
    budget.maxShots = Math.min(budget.maxShots, Math.floor(input.targetDurationSeconds / minSeconds));
    if (!ports.vendorAdapterRegistry.list('text').some(({ engineId }) => engineId === engineRef.engineId)) {
      apiError(400, 'invalid_engine', '当前区域没有该拆镜引擎');
    }
    const work = {
      scope: { ...scope, productionId: id, canvasId: result.canvas.id },
      engineRef, idemKey: hashKey({ scope, id, input }), shotBudget: budget, params: { prompt: input.storyText },
    };
    const precheck = ports.compliancePipeline.precheckInput(work);
    if (precheck.status !== 'approved') apiError(precheck.status === 'unavailable' ? 503 : 422, 'precheck_failed', precheck.reason);
    let decoded: ReturnType<typeof splitOutput.safeParse>;
    try {
      let output: GeneratedOutput | undefined;
      if (canonicalParamsSchema.safeParse(work.params).success) {
        output = await ports.vendorAdapterRegistry.resolve(engineRef, 'text')?.generate(work);
      } else {
        // 故事契约容许的长度超过供应商提示词上限时，使用完整原文做确定性拆镜。
        const info = await blobStore.put(Buffer.from(JSON.stringify({ shots: mockShots(input.storyText, budget) })));
        output = { storageKey: info.storageKey, mediaType: info.mediaType, mediaKind: 'text' };
      }
      if (!output) apiError(503, 'engine_unavailable', '当前区域的拆镜引擎不可用');
      const review = await ports.compliancePipeline.reviewOutput(work.scope, output);
      if (review.status !== 'approved') apiError(422, 'review_failed', review.reason);
      decoded = splitOutput.safeParse(JSON.parse(Buffer.from(await blobStore.get(blobDigest(output.storageKey))).toString('utf8')));
    } catch (error) {
      if (error instanceof HttpException) throw error;
      apiError(502, 'split_failed', '拆镜引擎未能返回有效结果');
    }
    if (!decoded.success || decoded.data.shots.length < budget.minShots || decoded.data.shots.length > budget.maxShots) {
      apiError(502, 'invalid_shots', '拆镜结果未满足镜数预算或分镜字段契约');
    }
    const normalized = normalizeShotDurations(decoded.data.shots.map(({ durationSeconds, ...draft }) => ({
      ...draft, durationMs: durationSeconds,
    })), input.targetDurationSeconds, { minMs: minSeconds, maxMs: Math.floor(budget.maxShotDurationMs / 1000) });
    const canvasId = result.canvas.id;
    const aspectRatio = canonicalParamsSchema.shape.aspectRatio.safeParse(await this.studio.redis.get('studio:canvas-aspect:' + canvasId) ?? '16:9');
    return this.studio.transaction(async (db) => {
      const [locked] = await db.select().from(canvas).where(and(liveScope(canvas, scope), eq(canvas.id, canvasId))).for('update');
      found(locked, '画布');
      const [active] = await db.select({ id: run.id }).from(run).where(and(liveScope(run, scope), eq(run.canvasId, canvasId),
        notInArray(run.status, ['succeeded', 'partially_failed', 'failed', 'cancelled']))).limit(1);
      if (active) apiError(409, 'run_active', '请等待当前执行完成后重新拆镜');
      const plan = new PlanRepository(db, scope);
      const previous = await plan.listShots(result.episode.id);
      const previousIds = previous.map(({ id }) => id);
      if (previousIds.length) {
        const [lockedState] = await db.select({ id: nodeState.nodeId }).from(nodeState).innerJoin(node, and(
          liveScope(node, scope), eq(node.canvasId, nodeState.canvasId), eq(node.id, nodeState.nodeId),
        )).where(and(liveScope(nodeState, scope), eq(nodeState.canvasId, canvasId), eq(nodeState.pinned, true),
          inArray(node.sourceShotId, previousIds))).limit(1);
        if (lockedState) apiError(409, 'pinned_node', '请先解锁该集的受管节点');
        const deletedAt = new Date();
        const removed = await db.update(node).set({ deletedAt }).where(and(liveScope(node, scope),
          eq(node.canvasId, canvasId), inArray(node.sourceShotId, previousIds))).returning({ id: node.id });
        const ids = removed.map(({ id }) => id);
        if (ids.length) {
          await db.update(nodeBinding).set({ deletedAt }).where(and(liveScope(nodeBinding, scope), eq(nodeBinding.canvasId, canvasId),
            or(inArray(nodeBinding.sourceNodeId, ids), inArray(nodeBinding.targetNodeId, ids))));
          await db.update(nodeState).set({ deletedAt }).where(and(liveScope(nodeState, scope), eq(nodeState.canvasId, canvasId),
            inArray(nodeState.nodeId, ids)));
        }
        await db.update(shot).set({ deletedAt }).where(and(liveScope(shot, scope), inArray(shot.id, previousIds)));
      }
      await db.update(episode).set({ targetDurationMs: budget.targetDurationMs }).where(and(liveScope(episode, scope),
        eq(episode.id, result.episode.id)));
      const shots = (await plan.createShots(result.episode.id, normalized.map((entry, position) => ({
        ...entry, position, durationMs: entry.durationMs * 1000,
      })))).map(wireShot);
      const nodes = shots.flatMap((shot) => projectShotToNodes(shot, [], {
        keyframe: { engineId: KEYFRAME_ENGINE }, motion: { engineId: MOTION_ENGINE },
      }));
      const bindings: Binding[] = shots.flatMap(({ id }) => {
        const related = nodes.filter(({ sourceShotId }) => sourceShotId === id);
        const slot = (role: string) => related.find(({ slotRole }) => slotRole === role)!.id;
        return [
          { sourceNodeId: slot('script'), targetNodeId: slot('keyframe'), inputSlot: 'story', position: 0 },
          { sourceNodeId: slot('keyframe'), targetNodeId: slot('motion'), inputSlot: 'image', position: 0 },
          { sourceNodeId: slot('voice'), targetNodeId: slot('motion'), inputSlot: 'audio', position: 0 },
        ];
      });
      await new StageRepository(db, scope).saveNodesAndBindings(canvasId, nodes.map(({ state: _state, ...node }) => ({
        ...node, params: canonicalParamsSchema.parse({
          ...node.params,
          ...(node.engineRef && { prompt: node.text.trim().slice(0, 8000) || undefined }),
          ...(node.kind === 'visual' && aspectRatio.data && { aspectRatio: aspectRatio.data }),
        }),
      })), bindings);
      const stored = found(await new StageRepository(db, scope).getCanvas(canvasId), '画布');
      return { budget, shots: shots satisfies Shot[], ...wireGraph(stored) };
    });
  }

  @Post(':id/export')
  async export(@Req() request: FastifyRequest, @Param('id') id: string, @Body() body: unknown) {
    const input = parse(exportRequestSchema, body);
    const scope = await this.studio.scope(request);
    const result = await loadProduction(this.studio.db, scope, id);
    const requestedEpisode = await result.plan.getEpisode(input.episodeId);
    if (requestedEpisode?.productionId !== id) apiError(404, 'not_found', '剧集不存在');
    if (!(await result.plan.listShots(input.episodeId)).length) apiError(409, 'no_shots', '请先完成拆镜');
    const exportId = run.id.defaultFn?.();
    if (typeof exportId !== 'string') throw new Error('无法生成导出任务编号');
    const createdAt = new Date().toISOString();
    await this.studio.exports.add('export', {
      scope: { ...scope, productionId: id, canvasId: result.canvas.id },
      exportId, episodeId: input.episodeId, mode: input.mode, createdAt,
    }, { jobId: exportId });
    return { exportJob: { exportId, episodeId: input.episodeId, mode: input.mode, status: 'queued', createdAt } };
  }
}

@Controller('shots')
class ShotsController {
  constructor(@Inject(Studio) private readonly studio: Studio) {}

  @Post(':shotId/primary')
  async primary(@Req() request: FastifyRequest, @Param('shotId') shotId: string, @Body() body: unknown) {
    const { nodeId, artifactId } = parse(primaryInput, body);
    const scope = await this.studio.scope(request);
    try {
      return { shot: wireShot(await new PlanRepository(this.studio.db, scope).setShotPrimaryArtifact(shotId, nodeId, artifactId)) };
    } catch (error) {
      if (error instanceof Error && error.message.endsWith('不存在')) apiError(404, 'not_found', error.message);
      throw error;
    }
  }
}

@Module({ controllers: [ProductionController, ShotsController] })
export class PlanModule {}
