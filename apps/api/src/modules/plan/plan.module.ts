import { Body, Controller, Get, HttpException, Inject, Injectable, Module, Param, Patch, Post, Req } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { and, asc, eq, inArray, isNotNull, isNull, notInArray, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  AssetRepository, PlanRepository, StageRepository, artifact, character, canvas, episode, node, nodeBinding, nodeState, run, shot, shotCast, shotCastItem,
} from '@ai-drama-studio/db';
import type { Db, RepositoryScope } from '@ai-drama-studio/db';
import { blobDigest } from '@ai-drama-studio/adapters-region';
import type { GeneratedOutput } from '@ai-drama-studio/adapters-engine';
import {
  TERMINAL_RUN_STATUSES, bindShotCastRequestSchema, canonicalParamsSchema, exportRequestSchema, shotSchema,
  splitStoryRequestSchema, updateShotRequestSchema,
} from '@ai-drama-studio/contracts';
import type { Binding, EngineRef, Shot, ShotBudget } from '@ai-drama-studio/contracts';
import {
  composeShotPrompt, computeShotBudget, normalizeShotDurations, projectShotToNodes,
} from '@ai-drama-studio/domain';
import type { CastSubject } from '@ai-drama-studio/domain';
import { KEYFRAME_ENGINE, MOTION_ENGINE, SPLIT_ENGINE, hashKey, liveScope, mockShots, repositoryConnection } from '@ai-drama-studio/worker';
import { wireEpisode, wireGraph, wireNode, wireShot } from '../../serializers.ts';
import { apiError, found, parse, Studio } from '../../studio.module.ts';

const productionInput = z.strictObject({
  title: shotSchema.shape.title, targetDurationSeconds: splitStoryRequestSchema.shape.targetDurationSeconds,
  aspectRatio: canonicalParamsSchema.shape.aspectRatio,
});
const splitOutput = z.strictObject({
  shots: shotSchema.pick({ title: true, script: true, storyboard: true, dialogue: true, shotSize: true,
    shotAngle: true, durationSeconds: true }).array(),
});
const primaryInput = z.strictObject({ nodeId: z.string().min(1), artifactId: shotSchema.shape.id.nullable() });

async function loadProduction(db: Db, scope: RepositoryScope, id: string) {
  const plan = new PlanRepository(db, scope);
  const production = found(await plan.getProduction(id), '作品');
  const [first] = await plan.listEpisodes(id);
  const [stage] = await db.select().from(canvas).where(and(liveScope(canvas, scope), eq(canvas.productionId, id)))
    .orderBy(asc(canvas.createdAt)).limit(1);
  return { plan, production, episode: found(first, '剧集'), canvas: found(stage, '画布') };
}

export interface PreparedStorySplit {
  budget: ShotBudget;
  rawShotCount: number;
  rawDurationsSeconds: number[];
  normalizedDurationsSeconds: number[];
  normalizedShots: (Omit<z.infer<typeof splitOutput>['shots'][number], 'durationSeconds'> & { durationMs: number })[];
}

@Injectable()
export class StorySplitService {
  constructor(@Inject(Studio) private readonly studio: Studio) {}

  async prepareSplit(
    scope: RepositoryScope,
    input: { storyText: string; targetDurationSeconds: number; engineRef?: EngineRef | undefined },
    target: { productionId: string; canvasId: string },
  ): Promise<PreparedStorySplit> {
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
      scope: { ...scope, productionId: target.productionId, canvasId: target.canvasId },
      engineRef,
      idemKey: hashKey({ scope, target, input }),
      shotBudget: budget,
      params: { prompt: input.storyText },
    };
    const precheck = ports.compliancePipeline.precheckInput(work);
    if (precheck.status !== 'approved') {
      apiError(precheck.status === 'unavailable' ? 503 : 422, 'precheck_failed', precheck.reason);
    }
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
    const rawDurationsSeconds = decoded.data.shots.map((s) => s.durationSeconds);
    const normalizedShots = normalizeShotDurations(decoded.data.shots.map(({ durationSeconds, ...draft }) => ({
      ...draft, durationMs: durationSeconds,
    })), input.targetDurationSeconds, { minMs: minSeconds, maxMs: Math.floor(budget.maxShotDurationMs / 1000) });
    return {
      budget,
      rawShotCount: decoded.data.shots.length,
      rawDurationsSeconds,
      normalizedDurationsSeconds: normalizedShots.map((s) => s.durationMs),
      normalizedShots,
    };
  }

  async persistSplitToCanvas(
    db: Db,
    scope: RepositoryScope,
    params: {
      episodeId: string;
      canvasId: string;
      aspectRatio: string;
      prepared: PreparedStorySplit;
    },
  ) {
    const { episodeId, canvasId, prepared } = params;
    const aspectRatio = canonicalParamsSchema.shape.aspectRatio.safeParse(params.aspectRatio);
    const plan = new PlanRepository(db, scope);
    await db.update(episode).set({ targetDurationMs: prepared.budget.targetDurationMs }).where(and(liveScope(episode, scope),
      eq(episode.id, episodeId)));
    const shots = (await plan.createShots(episodeId, prepared.normalizedShots.map((entry, position) => ({
      ...entry, position, durationMs: entry.durationMs * 1000,
    })))).map(wireShot);
    const nodes = shots.flatMap((shotItem) => projectShotToNodes(shotItem, [], {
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
    await new StageRepository(db, scope).saveNodesAndBindings(canvasId, nodes.map(({ state: _state, ...nodeItem }) => ({
      ...nodeItem, params: canonicalParamsSchema.parse({
        ...nodeItem.params,
        ...(nodeItem.engineRef && { prompt: nodeItem.text.trim().slice(0, 8000) || undefined }),
        ...(nodeItem.kind === 'visual' && aspectRatio.data && { aspectRatio: aspectRatio.data }),
      }),
    })), bindings);
    const stored = found(await new StageRepository(db, scope).getCanvas(canvasId), '画布');
    return { budget: prepared.budget, shots: shots satisfies Shot[], ...wireGraph(stored) };
  }
}

@Controller('productions')
class ProductionController {
  constructor(
    @Inject(Studio) private readonly studio: Studio,
    @Inject(StorySplitService) private readonly splitService: StorySplitService,
  ) {}

  @Get()
  async list(@Req() request: FastifyRequest) {
    const scope = await this.studio.scope(request);
    const rows = await new PlanRepository(this.studio.db, scope).listProductions();
    return { productions: rows.map(({ id, title }) => ({ id, title })) };
  }

  @Post()
  async create(@Req() request: FastifyRequest, @Body() body: unknown) {
    const input = parse(productionInput, body);
    const scope = await this.studio.scope(request);
    return this.studio.transaction(async (db) => {
      const plan = new PlanRepository(db, scope);
      const production = await plan.createProduction(input.title);
      const createdEpisode = await plan.createEpisode({
        productionId: production.id, title: '第 1 集', position: 0,
        targetDurationMs: input.targetDurationSeconds * 1000,
        aspectRatio: input.aspectRatio ?? '16:9',
      });
      const stage = await new StageRepository(db, scope).createCanvas({ productionId: production.id, title: input.title });
      return {
        production: { id: production.id, title: production.title }, episode: wireEpisode(createdEpisode),
        canvas: { id: stage.id, productionId: production.id, episodeId: createdEpisode.id, rev: Number(stage.rev) },
      };
    });
  }

  @Get(':id')
  async detail(@Req() request: FastifyRequest, @Param('id') id: string) {
    const scope = await this.studio.scope(request);
    return this.studio.db.transaction(async (tx) => {
      const db = repositoryConnection(tx);
      const result = await loadProduction(db, scope, id);
      const graph = found(await new StageRepository(db, scope).getCanvas(result.canvas.id), '画布');
      const shots = (await result.plan.listShots(result.episode.id)).map(wireShot);
      const casts = await new AssetRepository(db, scope).listShotCasts(shots.map(s => s.id));
      const artifactIds = [
        ...shots.flatMap(s => s.primaryArtifactId ? [s.primaryArtifactId] : []),
        ...graph.nodes.flatMap(n => n.state.primaryArtifactId ? [n.state.primaryArtifactId] : []),
      ];
      const outputs = artifactIds.length
        ? await db.select({ mediaKind: artifact.mediaKind, nodeId: artifact.nodeId, artifactId: artifact.id, blobDigest: artifact.blobDigest })
          .from(artifact).where(and(liveScope(artifact, scope), eq(artifact.canvasId, result.canvas.id), inArray(artifact.id, artifactIds)))
        : [];
      const [active] = await db.select().from(run).where(and(liveScope(run, scope),
        eq(run.canvasId, result.canvas.id), notInArray(run.status, [...TERMINAL_RUN_STATUSES]))).limit(1);
      return {
        casts, artifacts: Object.fromEntries(outputs.flatMap(o => {
          const current = graph.nodes.find(n => n.id === o.nodeId)?.state.primaryArtifactId === o.artifactId;
          return [[o.artifactId, o], ...(current ? [[o.nodeId, o]] : [])];
        })),
        activeRun: active ? { runId: active.id, scopeNodeIds: active.scopeJson, status: active.status, demo: false } : null,
        production: { id, title: result.production.title }, episode: wireEpisode(result.episode),
        canvas: { id: result.canvas.id, productionId: id, episodeId: result.episode.id, rev: Number(graph.canvas.rev) },
        shots, ...wireGraph(graph),
      };
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  }

  @Post(':id/split')
  async split(@Req() request: FastifyRequest, @Param('id') id: string, @Body() body: unknown) {
    const input = parse(splitStoryRequestSchema, body);
    const scope = await this.studio.scope(request);
    const result = await loadProduction(this.studio.db, scope, id);
    const prepared = await this.splitService.prepareSplit(scope, input, { productionId: id, canvasId: result.canvas.id });
    const canvasId = result.canvas.id;
    return this.studio.transaction(async (db) => {
      const [locked] = await db.select().from(canvas).where(and(liveScope(canvas, scope), eq(canvas.id, canvasId))).for('update');
      found(locked, '画布');
      const [active] = await db.select({ id: run.id }).from(run).where(and(liveScope(run, scope), eq(run.canvasId, canvasId),
        notInArray(run.status, [...TERMINAL_RUN_STATUSES]))).limit(1);
      if (active) apiError(409, 'run_active', '请等待当前执行完成后重新拆镜');
      const plan = new PlanRepository(db, scope);
      const previous = await plan.listShots(result.episode.id);
      const previousIds = previous.map(({ id }) => id);
      if (previousIds.length) {
        // 仅检查和软删受管槽位节点（slotRole IS NOT NULL），绝不误删用户自主节点（G06 + 决策 2A）。
        const [lockedState] = await db.select({ id: nodeState.nodeId }).from(nodeState).innerJoin(node, and(
          liveScope(node, scope), eq(node.canvasId, nodeState.canvasId), eq(node.id, nodeState.nodeId),
        )).where(and(liveScope(nodeState, scope), eq(nodeState.canvasId, canvasId), eq(nodeState.pinned, true),
          isNotNull(node.slotRole), inArray(node.sourceShotId, previousIds))).limit(1);
        if (lockedState) apiError(409, 'pinned_node', '请先解锁该集的受管节点');
        const deletedAt = new Date();
        // 原归属旧镜头的自主节点（含已软删行，防后续 restore_nodes 复活悬空 sourceShotId）自动转为画布级自主节点（sourceShotId = null），保留节点及其内部连线与历史产物。
        await db.update(node).set({ sourceShotId: null }).where(and(
          eq(node.tenantId, scope.tenantId),
          eq(node.region, scope.region),
          eq(node.canvasId, canvasId),
          isNull(node.slotRole),
          inArray(node.sourceShotId, previousIds),
        ));
        const removed = await db.update(node).set({ deletedAt, groupId: null }).where(and(liveScope(node, scope),
          eq(node.canvasId, canvasId), isNotNull(node.slotRole), inArray(node.sourceShotId, previousIds))).returning({ id: node.id });
        const ids = removed.map(({ id }) => id);
        if (ids.length) {
          await db.update(nodeBinding).set({ deletedAt }).where(and(liveScope(nodeBinding, scope), eq(nodeBinding.canvasId, canvasId),
            or(inArray(nodeBinding.sourceNodeId, ids), inArray(nodeBinding.targetNodeId, ids))));
          await db.update(nodeState).set({ deletedAt }).where(and(liveScope(nodeState, scope), eq(nodeState.canvasId, canvasId),
            inArray(nodeState.nodeId, ids)));
        }
        for (const table of [shotCastItem, shotCast]) {
          await db.update(table).set({ deletedAt }).where(and(liveScope(table, scope), inArray(table.shotId, previousIds)));
        }
        await db.update(shot).set({ deletedAt }).where(and(liveScope(shot, scope), inArray(shot.id, previousIds)));
      }
      return this.splitService.persistSplitToCanvas(db, scope, {
        episodeId: result.episode.id,
        canvasId,
        aspectRatio: result.episode.aspectRatio,
        prepared,
      });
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

// 用两个独立的摘要片段区分首帧和视频，单独手改其中一个不会影响另一个。
function promptDigest(image: string, video: string) {
  return hashKey(image.slice(0, 8000)).slice(0, 32) + hashKey(video.slice(0, 8000)).slice(0, 32);
}

async function prepareCast(db: Db, scope: RepositoryScope, productionId: string, input: z.infer<typeof bindShotCastRequestSchema>) {
  const assets = new AssetRepository(db, scope);
  // 删除角色与绑定使用同一行锁，防止校验后角色被并发删除。
  await db.select({ id: character.id }).from(character)
    .where(and(liveScope(character, scope), eq(character.productionId, productionId))).orderBy(asc(character.id)).for('update');
  const variants = await assets.listVariantsByIds(input.variantIds);
  if (variants.length !== new Set(input.variantIds).size) {
    apiError(400, 'invalid_variant', '存在无效或不属于当前租户的角色变体');
  }
  const chars = await assets.listCharacters(productionId);
  const charMap = new Map(chars.map((c) => [c.id, c]));
  const cast: CastSubject[] = [];
  const refIds: string[] = [];
  for (const v of variants.sort((a, b) => input.variantIds.indexOf(a.id) - input.variantIds.indexOf(b.id))) {
    const c = charMap.get(v.characterId);
    if (!c) apiError(400, 'invalid_variant', '角色变体不属于当前作品');
    cast.push({
      characterName: c.name,
      characterDescription: c.description,
      variantName: v.name,
      variantDescription: v.description,
    });
    refIds.push(...v.referenceArtifactIds);
  }
  const selectedLook = input.lookId ? found(await assets.getLook(input.lookId), '风格') : null;
  if (selectedLook && selectedLook.productionId !== productionId) apiError(400, 'invalid_look', '风格不属于当前作品');
  const selectedPlace = input.placeId ? found(await assets.getPlace(input.placeId), '场景') : null;
  if (selectedPlace && selectedPlace.productionId !== productionId) apiError(400, 'invalid_place', '场景不属于当前作品');
  const selectedProps = input.propIds?.length ? await assets.listPropsByIds(input.propIds) : [];
  if (input.propIds?.length && selectedProps.length !== new Set(input.propIds).size) {
    apiError(400, 'invalid_prop', '存在无效或不属于当前租户的道具');
  }
  if (selectedProps.some((p) => p.productionId !== productionId)) apiError(400, 'invalid_prop', '道具不属于当前作品');
  if (selectedPlace) refIds.push(...selectedPlace.referenceArtifactIds);
  for (const item of selectedProps) refIds.push(...item.referenceArtifactIds);
  const uniqueRefIds = [...new Set(refIds)].slice(0, 8);

  return (wiredShot: Shot) => {
    const imagePrompt = composeShotPrompt({
      shot: wiredShot, cast, look: selectedLook, place: selectedPlace, props: selectedProps,
      presetId: input.presetId ?? null, mediaKind: 'image',
    });
    const videoPrompt = composeShotPrompt({
      shot: wiredShot, cast, look: selectedLook, place: selectedPlace, props: selectedProps,
      presetId: input.presetId ?? null, mediaKind: 'video', isDraftVideo: true,
    });

    return { imagePrompt, videoPrompt, uniqueRefIds };
  };
}

@Controller('shots')
class ShotsController {
  constructor(@Inject(Studio) private readonly studio: Studio) {}

  @Patch(':shotId')
  async update(@Req() request: FastifyRequest, @Param('shotId') shotId: string, @Body() body: unknown) {
    const input = parse(updateShotRequestSchema, body);
    const scope = await this.studio.scope(request);
    return this.studio.transaction(async (db) => {
      const plan = new PlanRepository(db, scope);
      const current = found(await plan.getShot(shotId), '镜头');
      const ep = found(await plan.getEpisode(current.episodeId), '剧集');
      const [stageRow] = await db.select().from(canvas)
        .where(and(liveScope(canvas, scope), eq(canvas.productionId, ep.productionId)))
        .orderBy(asc(canvas.createdAt)).limit(1).for('update');
      const canvasRow = found(stageRow, '画布');
      const [active] = await db.select({ id: run.id }).from(run)
        .where(and(liveScope(run, scope), eq(run.canvasId, canvasRow.id),
          notInArray(run.status, [...TERMINAL_RUN_STATUSES]))).limit(1);
      if (active) apiError(409, 'run_active', '请等待当前执行完成后再编辑镜头');
      const assets = new AssetRepository(db, scope);
      const binding = await assets.getShotCast(shotId);
      const updatedRow = found(await plan.updateShot(shotId, {
        ...(input.title !== undefined && { title: input.title }),
        ...(input.script !== undefined && { script: input.script }),
        ...(input.storyboard !== undefined && { storyboard: input.storyboard }),
        ...(input.dialogue !== undefined && { dialogue: input.dialogue }),
        ...(input.shotSize !== undefined && { shotSize: input.shotSize }),
        ...(input.shotAngle !== undefined && { shotAngle: input.shotAngle }),
        ...(input.durationSeconds !== undefined && { durationMs: input.durationSeconds * 1000 }),
      }), '镜头');
      const wiredShot = wireShot(updatedRow);
      const compose = binding && await prepareCast(db, scope, ep.productionId, binding);
      const next = compose?.(wiredShot);
      const stageRepo = new StageRepository(db, scope);
      const graph = found(await stageRepo.getCanvas(canvasRow.id), '画布');
      const existingNodes = graph.nodes.map(wireNode);
      const projected = projectShotToNodes(wiredShot, existingNodes, {
        keyframe: { engineId: KEYFRAME_ENGINE },
        motion: { engineId: MOTION_ENGINE },
      });
      const updatedManaged: typeof projected = [];
      let nextImageSlice = binding?.promptDigest?.slice(0, 32) ?? '';
      let nextVideoSlice = binding?.promptDigest?.slice(32, 64) ?? '';
      for (const nextNode of projected) {
        if (nextNode.sourceShotId !== shotId) continue;
        const prev = existingNodes.find((n) => n.id === nextNode.id);
        if (!prev) continue;
        const key = prev.slotRole === 'keyframe' ? 'imagePrompt' : prev.slotRole === 'motion' ? 'videoPrompt' : null;
        const offset = key === 'imagePrompt' ? 0 : 32;
        const managed = key && next && binding?.promptDigest?.slice(offset, offset + 32)
          === hashKey(prev.params.prompt ?? '').slice(0, 32);
        const promptChanged = managed && next[key].slice(0, 8000) !== prev.params.prompt;
        if (prev.state.pinned) {
          if ((promptChanged || nextNode.state.dirty) && !prev.state.dirty) {
            await db.update(nodeState).set({ dirty: true })
              .where(and(liveScope(nodeState, scope), eq(nodeState.canvasId, canvasRow.id), eq(nodeState.nodeId, nextNode.id)));
          }
          updatedManaged.push(promptChanged ? { ...prev, state: { ...prev.state, dirty: true } } : nextNode);
          continue;
        }
        if (promptChanged || prev.text !== nextNode.text || prev.title !== nextNode.title || prev.state.rev !== nextNode.state.rev) {
          const prevDefaultPrompt = prev.text.trim().slice(0, 8000);
          const hasCustomPrompt = (prev.slotRole === 'keyframe' || prev.slotRole === 'motion')
            && (
              (prev.params.referenceArtifactIds?.length ?? 0) > 0
              || (!!prev.params.prompt && prev.params.prompt !== prevDefaultPrompt)
            );
          const nextParams = canonicalParamsSchema.parse({
            ...nextNode.params,
            ...(managed ? { prompt: next[key].slice(0, 8000) } : nextNode.engineRef && !hasCustomPrompt
              ? { prompt: nextNode.text.trim().slice(0, 8000) || undefined }
              : {}),
          });
          const [bumped] = await db.update(nodeState)
            .set({ rev: sql`${nodeState.rev} + 1`, dirty: true, status: 'draft' })
            .where(and(
              liveScope(nodeState, scope),
              eq(nodeState.canvasId, canvasRow.id),
              eq(nodeState.nodeId, nextNode.id),
              eq(nodeState.pinned, false),
            ))
            .returning({ rev: nodeState.rev });
          if (!bumped) {
            await db.update(nodeState).set({ dirty: true })
              .where(and(liveScope(nodeState, scope), eq(nodeState.canvasId, canvasRow.id), eq(nodeState.nodeId, nextNode.id)));
            updatedManaged.push({ ...prev, state: { ...prev.state, pinned: true, dirty: true } });
            continue;
          }
          await db.update(node).set({ title: nextNode.title, text: nextNode.text, params: nextParams })
            .where(and(liveScope(node, scope), eq(node.canvasId, canvasRow.id), eq(node.id, nextNode.id)));
          if (managed && key === 'imagePrompt') nextImageSlice = hashKey(next.imagePrompt.slice(0, 8000)).slice(0, 32);
          if (managed && key === 'videoPrompt') nextVideoSlice = hashKey(next.videoPrompt.slice(0, 8000)).slice(0, 32);
          updatedManaged.push({
            ...nextNode,
            params: nextParams,
            state: { ...nextNode.state, rev: Number(bumped.rev), dirty: true, status: 'draft' },
          });
        } else {
          updatedManaged.push(prev);
        }
      }
      if (binding && next && (nextImageSlice + nextVideoSlice).length === 64
        && (nextImageSlice + nextVideoSlice) !== binding.promptDigest) {
        await assets.saveShotCast(shotId, { ...binding, promptDigest: nextImageSlice + nextVideoSlice });
      }
      await db.update(canvas).set({ rev: sql`${canvas.rev} + 1` })
        .where(and(liveScope(canvas, scope), eq(canvas.id, canvasRow.id)));
      return { shot: wiredShot, nodes: updatedManaged };
    });
  }

  @Post(':shotId/cast')
  async bindCast(@Req() request: FastifyRequest, @Param('shotId') shotId: string, @Body() body: unknown) {
    const input = parse(bindShotCastRequestSchema, body);
    const scope = await this.studio.scope(request);
    return this.studio.transaction(async (db) => {
      const plan = new PlanRepository(db, scope);
      const assets = new AssetRepository(db, scope);
      const current = found(await plan.getShot(shotId), '镜头');
      const ep = found(await plan.getEpisode(current.episodeId), '剧集');
      const [stageRow] = await db.select().from(canvas)
        .where(and(liveScope(canvas, scope), eq(canvas.productionId, ep.productionId)))
        .orderBy(asc(canvas.createdAt)).limit(1).for('update');
      const canvasRow = found(stageRow, '画布');
      const [active] = await db.select({ id: run.id }).from(run)
        .where(and(liveScope(run, scope), eq(run.canvasId, canvasRow.id),
          notInArray(run.status, [...TERMINAL_RUN_STATUSES]))).limit(1);
      if (active) apiError(409, 'run_active', '请等待当前执行完成后再绑定角色与预设');
      const wiredShot = wireShot(found(await plan.getShot(shotId), '镜头'));
      const existingCast = await assets.getShotCast(shotId);
      const compose = await prepareCast(db, scope, ep.productionId, input);
      const { imagePrompt, videoPrompt, uniqueRefIds } = compose(wiredShot);

      const stageRepo = new StageRepository(db, scope);
      const graph = found(await stageRepo.getCanvas(canvasRow.id), '画布');
      const registry = this.studio.config.ports.vendorAdapterRegistry;
      const imageCaps = registry.list('image');
      const canResolveImage = (engineId: string) => {
        try {
          return !!registry.resolve({ engineId }, 'image');
        } catch {
          return false;
        }
      };
      const targets = graph.nodes.filter((n) => n.sourceShotId === shotId && (n.slotRole === 'keyframe' || n.slotRole === 'motion'));
      const updatedNodes = [];
      let effectiveRefIds = uniqueRefIds;
      let engineSwitchedTo: string | null = null;
      let warning: string | null = null;
      const fullDigest = promptDigest(imagePrompt, videoPrompt);
      let imageSlice = existingCast?.promptDigest?.slice(0, 32) ?? fullDigest.slice(0, 32);
      let videoSlice = existingCast?.promptDigest?.slice(32, 64) ?? fullDigest.slice(32, 64);

      for (const target of targets) {
        if (target.state.pinned) {
          await db.update(nodeState).set({ dirty: true })
            .where(and(liveScope(nodeState, scope), eq(nodeState.canvasId, canvasRow.id), eq(nodeState.nodeId, target.id)));
          const refreshed = wireNode(target);
          updatedNodes.push({ ...refreshed, state: { ...refreshed.state, dirty: true } });
          continue;
        }
        const nextPrompt = target.slotRole === 'keyframe' ? imagePrompt : videoPrompt;
        let nextEngineRef = target.engineRef ?? undefined;
        let targetRefIds: string[] | undefined;

        if (target.slotRole === 'keyframe') {
          const currentCap = imageCaps.find((c) => c.engineId === target.engineRef?.engineId);
          const currentMax = currentCap?.maxReferenceCount ?? 0;
          if (uniqueRefIds.length > currentMax) {
            const preferredOrder = ['cn.volc.seedream-5-5', 'cn.volc.seedream-4-0', 'cn.volc.seedream-5-0-pro'];
            const eligible = imageCaps
              .filter((c) => c.maxReferenceCount >= uniqueRefIds.length && canResolveImage(c.engineId))
              .sort((a, b) => {
                const ia = preferredOrder.indexOf(a.engineId);
                const ib = preferredOrder.indexOf(b.engineId);
                return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
              });
            const upgraded = eligible[0];
            if (upgraded) {
              nextEngineRef = { engineId: upgraded.engineId };
              engineSwitchedTo = upgraded.engineId;
              effectiveRefIds = uniqueRefIds.slice(0, upgraded.maxReferenceCount);
            } else {
              effectiveRefIds = uniqueRefIds.slice(0, currentMax);
              warning = '当前已配置的图片引擎不支持参考图输入，已注入角色外貌提示词；配置支持参考图的引擎后可启用参考图一致性';
            }
          }
          targetRefIds = effectiveRefIds;
        }

        const nextParams = canonicalParamsSchema.parse({
          ...target.params,
          prompt: nextPrompt.slice(0, 8000),
          ...(targetRefIds !== undefined ? { referenceArtifactIds: targetRefIds } : {}),
        });
        try {
          const saved = await stageRepo.updateNodeParams(canvasRow.id, target.id, {
            params: nextParams,
            ...(nextEngineRef && nextEngineRef.engineId !== target.engineRef?.engineId ? { engineRef: nextEngineRef } : {}),
          });
          if (target.slotRole === 'keyframe') imageSlice = fullDigest.slice(0, 32);
          if (target.slotRole === 'motion') videoSlice = fullDigest.slice(32, 64);
          updatedNodes.push(wireNode(saved));
        } catch (error) {
          if (error instanceof Error && error.message === '已锁定节点禁止覆盖内容') {
            apiError(409, 'pinned_node', error.message);
          }
          throw error;
        }
      }
      await assets.saveShotCast(shotId, {
        variantIds: [...new Set(input.variantIds)], propIds: [...new Set(input.propIds ?? [])],
        presetId: input.presetId ?? null, placeId: input.placeId ?? null, lookId: input.lookId ?? null,
        promptDigest: imageSlice + videoSlice,
      });
      return {
        shotId,
        referenceArtifactIds: effectiveRefIds,
        engineSwitchedTo,
        warning,
        prompts: { image: imagePrompt, video: videoPrompt },
        nodes: updatedNodes,
      };
    });
  }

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

@Module({
  controllers: [ProductionController, ShotsController],
  providers: [StorySplitService],
  exports: [StorySplitService],
})
export class PlanModule {}
