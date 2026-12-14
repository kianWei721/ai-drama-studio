import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { Body, Controller, Get, HttpException, Inject, Module, Param, Post, Query, Req } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { RegionRoutingError } from '@ai-drama-studio/adapters-engine';
import type { VendorAdapter } from '@ai-drama-studio/adapters-engine';
import {
  AssetRepository, IntakeRepository, PlanRepository, StageRepository,
  canvas, scriptRevision,
} from '@ai-drama-studio/db';
import type { Db, RepositoryScope } from '@ai-drama-studio/db';
import {
  RUBRIC_DIMENSIONS, STRUCTURE_ITEM_KEYS,
  analyzeCandidateRequestSchema, candidateListItemSchema, compareCandidatesResponseSchema,
  createCandidateRequestSchema, createCandidateRevisionRequestSchema,
  promoteCandidateRequestSchema, publicScriptAnalysisRecordSchema,
  reviewDecisionViewSchema, sanitizeDiagnosticText, scriptRevisionViewSchema,
  submitReviewDecisionRequestSchema,
} from '@ai-drama-studio/contracts';
import type {
  PromotionMeta, PublicScriptAnalysisRecord, RubricDimension, RubricRating,
} from '@ai-drama-studio/contracts';
import { mergeAnalysisWithDecisions, verifyScriptAnalysis } from '@ai-drama-studio/domain';
import { SPLIT_ENGINE, hashKey, liveScope, repositoryConnection } from '@ai-drama-studio/worker';
import { wireEpisode } from '../../serializers.ts';
import { apiError, found, parse, ReviewerAllowed, Studio } from '../../studio.module.ts';
import { PlanModule, StorySplitService } from '../plan/plan.module.ts';

export const ANALYSIS_TEMPLATE_VERSION = 'intake_analysis.v1';

const ANALYSIS_SYSTEM_PROMPT = [
  '你是专业的短剧剧本结构与制作评估分析助手。请严格根据 <SCRIPT_SOURCE> 内的原文内容，返回唯一一个合法 JSON 对象，不得附带 Markdown 代码块或多余文字。',
  '硬性规则：',
  '1. 仅输出声明字段：structure（数组）、characters（数组）、places（数组）、rubric（数组）。严禁输出爆款概率、打分或预测字段。',
  `2. structure 覆盖 5 项 key：${STRUCTURE_ITEM_KEYS.join('、')}；每项含 key、summary、evidenceStatus（supported|uncertain|missing_evidence）、missingReason（可选）、citations（数组，每项含 quote）。`,
  '3. characters 每项含 name、aliases（别名数组）、description、citations；places 每项含 name、description、citations。',
  `4. rubric 覆盖 4 个维度 dimension：${RUBRIC_DIMENSIONS.join('、')}；每项含 dimension、rating（clear|uncertain|missing_evidence）、rationale、constraints（制作约束数组）、uncertainties（不确定项数组）、citations。`,
  '5. 所有 citations[].quote 必须逐字摘自 <SCRIPT_SOURCE> 原文，禁止改写、拼接或编造；原文没有直接证据时必须将 evidenceStatus/rating 标为 missing_evidence 或 uncertain。',
].join('\n');

const detailQuerySchema = z.strictObject({
  rev: z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
});

const compareQuerySchema = z.strictObject({
  ids: z.string().trim().min(1),
});

function wirePublicAnalysis(
  row: Awaited<ReturnType<IntakeRepository['getPublicAnalysis']>> & {},
  candidateRev: number,
): PublicScriptAnalysisRecord {
  return publicScriptAnalysisRecordSchema.parse({
    id: row.id,
    candidateId: row.candidateId,
    sourceRev: Number(row.sourceRev),
    dirty: Number(row.sourceRev) !== candidateRev,
    status: row.status,
    engineId: row.engineId,
    templateVersion: row.templateVersion,
    latencyMs: row.latencyMs,
    promptTokens: row.promptTokens ?? null,
    completionTokens: row.completionTokens ?? null,
    totalTokens: row.totalTokens ?? null,
    currency: row.currency,
    points: Number(row.points),
    validationSummary: row.validationSummaryJson,
    result: row.resultJson ?? null,
    errorSummary: row.errorSummary ?? null,
    createdAt: row.createdAt.toISOString(),
  });
}

function wireRevision(row: Awaited<ReturnType<IntakeRepository['getRevision']>> & {}) {
  return scriptRevisionViewSchema.parse({
    id: row.id,
    candidateId: row.candidateId,
    rev: Number(row.rev),
    content: row.content,
    contentDigest: row.contentDigest,
    targetDurationSeconds: Math.max(1, Math.round(row.targetDurationMs / 1_000)),
    aspectRatio: row.aspectRatio,
    promotedProductionId: row.promotedProductionId ?? null,
    promotionMeta: row.promotionMetaJson ?? null,
    createdAt: row.createdAt.toISOString(),
  });
}

function wireDecision(row: Awaited<ReturnType<IntakeRepository['listActiveDecisions']>>[number], candidateRev: number) {
  return reviewDecisionViewSchema.parse({
    id: row.id,
    candidateId: row.candidateId,
    targetKind: row.targetKind,
    targetKey: row.targetKey,
    decision: row.decision,
    sourceAnalysisId: row.sourceAnalysisId ?? null,
    sourceRev: Number(row.sourceRev),
    dirty: Number(row.sourceRev) !== candidateRev,
    originalSnapshot: row.originalSnapshotJson ?? null,
    overridePayload: row.overridePayloadJson ?? null,
    reason: row.reason,
    decidedBy: row.decidedBy ?? null,
    createdAt: row.createdAt.toISOString(),
  });
}

function extractOriginalSnapshot(
  analysis: PublicScriptAnalysisRecord | null,
  targetKind: string,
  targetKey: string,
): Record<string, unknown> | null {
  const result = analysis?.result;
  if (!result) return null;
  if (targetKind === 'structure_item') {
    const hit = result.structure.find((item) => item.key === targetKey);
    return hit ? { ...hit } : null;
  }
  if (targetKind === 'character') {
    const hit = result.characters.find((item) => item.entityKey === targetKey);
    return hit ? { ...hit } : null;
  }
  if (targetKind === 'place') {
    const hit = result.places.find((item) => item.entityKey === targetKey);
    return hit ? { ...hit } : null;
  }
  if (targetKind === 'rubric_dimension') {
    const hit = result.rubric.find((item) => item.dimension === targetKey);
    return hit ? { ...hit } : null;
  }
  return null;
}

const PROMOTE_LOCK_TTL_SECONDS = 90;
const RELEASE_LOCK_LUA = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

function indexRevisionPromotions(
  revisions: readonly { candidateId: string; rev: number; promotedProductionId: string | null }[],
) {
  const latestByCandidate = new Map<string, { rev: number; promotedProductionId: string | null }>();
  const latestPromotedByCandidate = new Map<string, { rev: number; promotedProductionId: string }>();
  for (const r of revisions) {
    const rev = Number(r.rev);
    const cur = latestByCandidate.get(r.candidateId);
    if (!cur || rev > cur.rev) {
      latestByCandidate.set(r.candidateId, { rev, promotedProductionId: r.promotedProductionId });
    }
    if (r.promotedProductionId) {
      const prevPromoted = latestPromotedByCandidate.get(r.candidateId);
      if (!prevPromoted || rev > prevPromoted.rev) {
        latestPromotedByCandidate.set(r.candidateId, { rev, promotedProductionId: r.promotedProductionId });
      }
    }
  }
  return {
    promotedProductionIdFor: (candidateId: string) =>
      latestByCandidate.get(candidateId)?.promotedProductionId
      ?? latestPromotedByCandidate.get(candidateId)?.promotedProductionId
      ?? null,
  };
}

@Controller('candidates')
class IntakeController {
  constructor(
    @Inject(Studio) private readonly studio: Studio,
    @Inject(StorySplitService) private readonly splitService: StorySplitService,
  ) {}

  @Get()
  async list(@Req() request: FastifyRequest) {
    const scope = await this.studio.scope(request);
    return this.studio.db.transaction(async (tx) => {
      const db = repositoryConnection(tx);
      const repo = new IntakeRepository(db, scope);
      const candidates = await repo.listCandidates(100);
      if (!candidates.length) return { candidates: [] };
      const candidateIds = candidates.map((c) => c.id);
      const analysisIds = candidates.flatMap((c) => (c.activeAnalysisId ? [c.activeAnalysisId] : []));
      const [analyses, revisions, decisions] = await Promise.all([
        repo.listPublicAnalysesByIds(analysisIds),
        db.select({
          candidateId: scriptRevision.candidateId,
          rev: scriptRevision.rev,
          promotedProductionId: scriptRevision.promotedProductionId,
        }).from(scriptRevision).where(and(
          liveScope(scriptRevision, scope),
          inArray(scriptRevision.candidateId, candidateIds),
        )),
        repo.listActiveDecisionsByCandidateIds(candidateIds),
      ]);
      const analysisById = new Map(analyses.map((a) => [a.id, a]));
      const { promotedProductionIdFor } = indexRevisionPromotions(revisions);
      const decisionsByCandidate = new Map<string, typeof decisions>();
      for (const d of decisions) {
        const list = decisionsByCandidate.get(d.candidateId) ?? [];
        list.push(d);
        decisionsByCandidate.set(d.candidateId, list);
      }
      return {
        candidates: candidates.map((c) => {
          const rev = Number(c.rev);
          const activeAnalysis = c.activeAnalysisId ? analysisById.get(c.activeAnalysisId) ?? null : null;
          const merged = activeAnalysis
            ? mergeAnalysisWithDecisions(
              { sourceRev: Number(activeAnalysis.sourceRev), result: activeAnalysis.resultJson ?? null },
              decisionsByCandidate.get(c.id) ?? [],
              rev,
            )
            : null;
          const rubricRatings = merged && merged.rubric.length
            ? Object.fromEntries(merged.rubric.map((r) => [r.dimension, r.rating])) as Record<RubricDimension, RubricRating>
            : null;
          return candidateListItemSchema.parse({
            id: c.id,
            title: c.title,
            rev,
            status: c.status,
            activeAnalysisId: c.activeAnalysisId ?? null,
            activeAnalysisRev: activeAnalysis ? Number(activeAnalysis.sourceRev) : null,
            dirty: activeAnalysis ? Number(activeAnalysis.sourceRev) !== rev : false,
            promotedProductionId: promotedProductionIdFor(c.id),
            rubricRatings,
            updatedAt: c.updatedAt.toISOString(),
          });
        }),
      };
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  }

  @Post()
  async create(@Req() request: FastifyRequest, @Body() body: unknown) {
    const input = parse(createCandidateRequestSchema, body);
    const { scope, principal } = await this.studio.resolveContext(request);
    const repo = new IntakeRepository(this.studio.db, scope);
    const { candidate, revision } = await repo.createCandidate({
      title: input.title,
      content: input.content,
      targetDurationMs: input.targetDurationSeconds * 1_000,
      aspectRatio: input.aspectRatio,
      createdBy: principal.userId,
    });
    return {
      candidate: {
        id: candidate.id,
        title: candidate.title,
        rev: Number(candidate.rev),
        status: candidate.status,
        activeAnalysisId: candidate.activeAnalysisId ?? null,
        dirty: false,
        createdAt: candidate.createdAt.toISOString(),
        updatedAt: candidate.updatedAt.toISOString(),
      },
      revision: wireRevision(revision),
    };
  }

  @Get('compare')
  async compare(@Req() request: FastifyRequest, @Query() rawQuery: unknown) {
    const { ids: rawIds } = parse(compareQuerySchema, rawQuery);
    const ids = [...new Set(rawIds.split(',').map((s) => s.trim()).filter(Boolean))];
    if (ids.length < 2 || ids.length > 10) {
      apiError(400, 'invalid_compare_ids', '选题对比需要传入 2 至 10 个不同的候选剧本 ID');
    }
    const scope = await this.studio.scope(request);
    return this.studio.db.transaction(async (tx) => {
      const db = repositoryConnection(tx);
      const repo = new IntakeRepository(db, scope);
      const rows = await repo.listCandidatesByIds(ids);
      if (rows.length !== ids.length) {
        apiError(404, 'not_found', '存在不存在或无权访问的候选剧本');
      }
      const rowById = new Map(rows.map((r) => [r.id, r]));
      const analysisIds = rows.flatMap((r) => (r.activeAnalysisId ? [r.activeAnalysisId] : []));
      const [analyses, revisions, decisions] = await Promise.all([
        repo.listPublicAnalysesByIds(analysisIds),
        db.select({
          candidateId: scriptRevision.candidateId,
          rev: scriptRevision.rev,
          promotedProductionId: scriptRevision.promotedProductionId,
        }).from(scriptRevision).where(and(
          liveScope(scriptRevision, scope),
          inArray(scriptRevision.candidateId, ids),
        )),
        repo.listActiveDecisionsByCandidateIds(ids),
      ]);
      const analysisById = new Map(analyses.map((a) => [a.id, a]));
      const { promotedProductionIdFor } = indexRevisionPromotions(revisions);
      const decisionsByCandidate = new Map<string, typeof decisions>();
      for (const d of decisions) {
        const list = decisionsByCandidate.get(d.candidateId) ?? [];
        list.push(d);
        decisionsByCandidate.set(d.candidateId, list);
      }
      const candidates = ids.map((id) => {
        const c = rowById.get(id)!;
        const rev = Number(c.rev);
        const active = c.activeAnalysisId ? analysisById.get(c.activeAnalysisId) ?? null : null;
        const merged = mergeAnalysisWithDecisions(
          active ? { sourceRev: Number(active.sourceRev), result: active.resultJson ?? null } : null,
          decisionsByCandidate.get(id) ?? [],
          rev,
        );
        const challenges = merged.structure.find((item) => item.key === 'production_challenges') ?? null;
        return {
          candidateId: c.id,
          title: c.title,
          rev,
          status: c.status,
          activeAnalysisId: c.activeAnalysisId ?? null,
          sourceRev: merged.sourceRev,
          dirty: merged.dirty,
          promotedProductionId: promotedProductionIdFor(id),
          rubric: merged.rubric.map(({ originalRating: _orig, ...item }) => item),
          characterCount: merged.effectiveCharacters.length,
          placeCount: merged.effectivePlaces.length,
          productionChallenges: challenges
            ? {
              key: challenges.key,
              summary: challenges.summary,
              evidenceStatus: challenges.evidenceStatus,
              missingReason: challenges.missingReason,
              citations: challenges.citations,
              downgradedFrom: challenges.downgradedFrom,
              invalidCitationDetected: challenges.invalidCitationDetected,
              reviewDecision: challenges.reviewDecision,
              reviewReason: challenges.reviewReason,
            }
            : null,
        };
      });
      return compareCandidatesResponseSchema.parse({ candidates });
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  }

  @Get(':candidateId')
  async detail(@Req() request: FastifyRequest, @Param('candidateId') candidateId: string, @Query() rawQuery: unknown) {
    const query = parse(detailQuerySchema, rawQuery);
    const scope = await this.studio.scope(request);
    return this.studio.db.transaction(async (tx) => {
      const db = repositoryConnection(tx);
      const repo = new IntakeRepository(db, scope);
      const candidate = found(await repo.getCandidate(candidateId), '候选剧本');
      const latestRev = Number(candidate.rev);
      const requestedRev = query.rev ?? latestRev;
      const [targetRevisionRow, revisions, decisions, activeAnalysisRow] = await Promise.all([
        repo.getRevision(candidateId, requestedRev),
        db.select({
          rev: scriptRevision.rev,
          contentDigest: scriptRevision.contentDigest,
          targetDurationMs: scriptRevision.targetDurationMs,
          aspectRatio: scriptRevision.aspectRatio,
          promotedProductionId: scriptRevision.promotedProductionId,
          promotionMetaJson: scriptRevision.promotionMetaJson,
          createdAt: scriptRevision.createdAt,
        }).from(scriptRevision).where(and(
          liveScope(scriptRevision, scope),
          eq(scriptRevision.candidateId, candidateId),
        )).orderBy(desc(scriptRevision.rev)),
        repo.listActiveDecisions(candidateId),
        candidate.activeAnalysisId ? repo.getPublicAnalysis(candidate.activeAnalysisId) : Promise.resolve(undefined),
      ]);
      const targetRevision = found(targetRevisionRow, '剧本版本');
      const activeAnalysis = activeAnalysisRow ? wirePublicAnalysis(activeAnalysisRow, latestRev) : null;
      const merged = mergeAnalysisWithDecisions(
        activeAnalysis ? { sourceRev: activeAnalysis.sourceRev, result: activeAnalysis.result } : null,
        decisions,
        latestRev,
      );
      return {
        candidate: {
          id: candidate.id,
          title: candidate.title,
          rev: latestRev,
          status: candidate.status,
          activeAnalysisId: candidate.activeAnalysisId ?? null,
          dirty: merged.dirty,
          createdAt: candidate.createdAt.toISOString(),
          updatedAt: candidate.updatedAt.toISOString(),
        },
        revision: wireRevision(targetRevision),
        revisions: revisions.map((r) => ({
          rev: Number(r.rev),
          contentDigest: r.contentDigest,
          targetDurationSeconds: Math.max(1, Math.round(r.targetDurationMs / 1_000)),
          aspectRatio: r.aspectRatio,
          promotedProductionId: r.promotedProductionId ?? null,
          promotionMeta: r.promotionMetaJson ?? null,
          createdAt: r.createdAt.toISOString(),
        })),
        activeAnalysis,
        merged,
        decisions: decisions.map((d) => wireDecision(d, latestRev)),
      };
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  }

  @Post(':candidateId/revisions')
  async addRevision(@Req() request: FastifyRequest, @Param('candidateId') candidateId: string, @Body() body: unknown) {
    const input = parse(createCandidateRevisionRequestSchema, body);
    const { scope, principal } = await this.studio.resolveContext(request);
    const repo = new IntakeRepository(this.studio.db, scope);
    if (!await repo.getCandidate(candidateId)) apiError(404, 'not_found', '候选剧本不存在');
    const result = await repo.addRevision(candidateId, {
      content: input.content,
      ...(input.targetDurationSeconds !== undefined ? { targetDurationMs: input.targetDurationSeconds * 1_000 } : {}),
      ...(input.aspectRatio !== undefined ? { aspectRatio: input.aspectRatio } : {}),
      createdBy: principal.userId,
    });
    return {
      created: result.created,
      candidate: {
        id: result.candidate.id,
        title: result.candidate.title,
        rev: Number(result.candidate.rev),
        status: result.candidate.status,
        activeAnalysisId: result.candidate.activeAnalysisId ?? null,
      },
      revision: wireRevision(result.revision),
    };
  }

  @Post(':candidateId/analyze')
  async analyze(@Req() request: FastifyRequest, @Param('candidateId') candidateId: string, @Body() body: unknown) {
    const input = parse(analyzeCandidateRequestSchema, body ?? {});
    const scope = await this.studio.scope(request);
    const repo = new IntakeRepository(this.studio.db, scope);
    const candidate = found(await repo.getCandidate(candidateId), '候选剧本');
    const sourceRev = input.sourceRev ?? Number(candidate.rev);
    const revision = found(await repo.getRevision(candidateId, sourceRev), '剧本版本');

    const { ports } = this.studio.config;
    const engineRef = input.engineRef ?? { engineId: SPLIT_ENGINE };
    const capability = ports.vendorAdapterRegistry.list('text').find((c) => c.engineId === engineRef.engineId);
    if (!capability) apiError(400, 'invalid_engine', '当前区域没有该文本分析引擎');
    let adapter: VendorAdapter | undefined;
    try {
      adapter = ports.vendorAdapterRegistry.resolve(engineRef, 'text');
    } catch (error) {
      if (error instanceof RegionRoutingError) {
        apiError(503, 'engine_unavailable', '当前区域的文本分析引擎不可用');
      }
      throw error;
    }
    if (!adapter?.analyzeText) apiError(503, 'engine_unavailable', '当前区域的文本分析引擎不可用');

    // 合规同步预检：先检标题，再按 8,000 字 + 128 字重叠滑动窗口覆盖正文全边界（防跨片切词绕过）。
    const precheckText = (segment: string, tag: string) => {
      const precheck = ports.compliancePipeline.precheckInput({
        scope: { ...scope, productionId: candidateId, canvasId: candidateId },
        engineRef,
        idemKey: hashKey({ scope, candidateId, sourceRev, tag }),
        params: { prompt: segment },
      });
      if (precheck.status !== 'approved') {
        apiError(precheck.status === 'unavailable' ? 503 : 422, 'precheck_failed', precheck.reason);
      }
    };
    precheckText(candidate.title, 'title');
    const chunkSize = 8_000;
    const overlap = 128;
    const step = chunkSize - overlap;
    for (let offset = 0; offset < revision.content.length; offset += step) {
      const slice = revision.content.slice(offset, offset + chunkSize);
      precheckText(slice, `content:${offset}`);
      if (offset + chunkSize >= revision.content.length) break;
    }

    const userPrompt = [
      `剧本标题：${candidate.title}`,
      `原文版本：rev ${sourceRev}`,
      `<SCRIPT_SOURCE>\n${revision.content}\n</SCRIPT_SOURCE>`,
    ].join('\n');

    const started = Date.now();
    let rawText = '';
    let latencyMs = 0;
    let promptTokens: number | null = null;
    let completionTokens: number | null = null;
    let totalTokens: number | null = null;

    try {
      const output = await adapter.analyzeText({
        scope,
        engineRef,
        templateVersion: ANALYSIS_TEMPLATE_VERSION,
        systemPrompt: ANALYSIS_SYSTEM_PROMPT,
        userPrompt,
      });
      rawText = output.rawText;
      latencyMs = output.latencyMs;
      promptTokens = output.usage.promptTokens;
      completionTokens = output.usage.completionTokens;
      totalTokens = output.usage.totalTokens;
    } catch (error) {
      latencyMs = Math.max(0, Date.now() - started);
      const safeErr = sanitizeDiagnosticText(error instanceof Error ? error.message : String(error), 400)
        ?? '文本分析引擎调用失败';
      const { candidate: nextCand, analysis } = await repo.recordAnalysis({
        candidateId,
        sourceRev,
        status: 'failed',
        engineId: capability.engineId,
        templateVersion: ANALYSIS_TEMPLATE_VERSION,
        latencyMs,
        promptTokens: null,
        completionTokens: null,
        totalTokens: null,
        currency: capability.pricing.currency,
        points: 0,
        costMicros: 0n,
        validationSummary: {
          schemaValid: false, totalCitations: 0, validCitations: 0, rejectedCitations: 0, downgradedClaims: 0, rejectedDetails: [],
        },
        result: null,
        errorSummary: safeErr,
      });
      return {
        accepted: false,
        activeAnalysisId: nextCand.activeAnalysisId ?? null,
        analysis: wirePublicAnalysis(analysis, Number(nextCand.rev)),
      };
    }

    let decoded: unknown;
    let jsonValid = true;
    try {
      decoded = JSON.parse(rawText);
    } catch {
      jsonValid = false;
    }

    const outcome = jsonValid
      ? verifyScriptAnalysis(decoded, revision.content, sourceRev)
      : {
        status: 'rejected_schema' as const,
        validationSummary: {
          schemaValid: false, totalCitations: 0, validCitations: 0, rejectedCitations: 0, downgradedClaims: 0, rejectedDetails: [],
        },
        result: null,
        errorSummary: '模型返回非合法 JSON，已拦截且未覆盖旧结果',
      };

    const { candidate: nextCand, analysis } = await repo.recordAnalysis({
      candidateId,
      sourceRev,
      status: outcome.status,
      engineId: capability.engineId,
      templateVersion: ANALYSIS_TEMPLATE_VERSION,
      latencyMs,
      promptTokens,
      completionTokens,
      totalTokens,
      currency: capability.pricing.currency,
      points: capability.pricing.computePoints,
      costMicros: BigInt(capability.pricing.costMicros),
      validationSummary: outcome.validationSummary,
      result: outcome.result,
      errorSummary: outcome.errorSummary,
    });

    return {
      accepted: outcome.status === 'succeeded',
      activeAnalysisId: nextCand.activeAnalysisId ?? null,
      analysis: wirePublicAnalysis(analysis, Number(nextCand.rev)),
    };
  }

  @Get(':candidateId/analyses')
  async listAnalyses(@Req() request: FastifyRequest, @Param('candidateId') candidateId: string) {
    const scope = await this.studio.scope(request);
    return this.studio.db.transaction(async (tx) => {
      const repo = new IntakeRepository(repositoryConnection(tx), scope);
      const candidate = found(await repo.getCandidate(candidateId), '候选剧本');
      const rev = Number(candidate.rev);
      const rows = await repo.listPublicAnalyses(candidateId, 50);
      return {
        candidateId,
        activeAnalysisId: candidate.activeAnalysisId ?? null,
        analyses: rows.map((row) => wirePublicAnalysis(row, rev)),
      };
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  }

  @ReviewerAllowed()
  @Post(':candidateId/decisions')
  async submitDecision(@Req() request: FastifyRequest, @Param('candidateId') candidateId: string, @Body() body: unknown) {
    const input = parse(submitReviewDecisionRequestSchema, body);
    const { scope, principal } = await this.studio.resolveContext(request);
    const repo = new IntakeRepository(this.studio.db, scope);
    const candidate = found(await repo.getCandidate(candidateId), '候选剧本');
    const latestRev = Number(candidate.rev);

    const requestedAnalysisId = input.sourceAnalysisId !== undefined
      ? input.sourceAnalysisId
      : (candidate.activeAnalysisId ?? null);
    let publicAnalysis: PublicScriptAnalysisRecord | null = null;
    if (requestedAnalysisId) {
      const row = await repo.getPublicAnalysis(requestedAnalysisId);
      if (!row || row.candidateId !== candidateId) {
        apiError(400, 'invalid_analysis', '指定的分析记录不存在或不属于当前候选剧本');
      }
      publicAnalysis = wirePublicAnalysis(row, latestRev);
    }

    const originalSnapshot = extractOriginalSnapshot(publicAnalysis, input.targetKind, input.targetKey);
    const saved = await repo.submitDecision({
      candidateId,
      targetKind: input.targetKind,
      targetKey: input.targetKey,
      decision: input.decision,
      sourceAnalysisId: requestedAnalysisId,
      sourceRev: publicAnalysis?.sourceRev ?? latestRev,
      originalSnapshot,
      overridePayload: input.overridePayload ?? null,
      reason: input.reason,
      decidedBy: principal.userId ?? principal.displayName,
    });

    const allDecisions = await repo.listActiveDecisions(candidateId);
    const activeRow = candidate.activeAnalysisId ? await repo.getPublicAnalysis(candidate.activeAnalysisId) : undefined;
    const merged = mergeAnalysisWithDecisions(
      activeRow ? { sourceRev: Number(activeRow.sourceRev), result: activeRow.resultJson ?? null } : null,
      allDecisions,
      latestRev,
    );

    return {
      decision: wireDecision(saved, latestRev),
      merged,
    };
  }

  @Post(':candidateId/promote')
  async promote(@Req() request: FastifyRequest, @Param('candidateId') candidateId: string, @Body() body: unknown) {
    const input = parse(promoteCandidateRequestSchema, body ?? {});
    const scope = await this.studio.scope(request);
    const repo = new IntakeRepository(this.studio.db, scope);
    const candidate = found(await repo.getCandidate(candidateId), '候选剧本');
    const sourceRev = input.sourceRev ?? Number(candidate.rev);
    const revision = found(await repo.getRevision(candidateId, sourceRev), '剧本版本');

    const loadExistingPromotion = async (db: Db, productionId: string, meta: PromotionMeta | null) => {
      const plan = new PlanRepository(db, scope);
      const prod = found(await plan.getProduction(productionId), '已立项作品');
      const [ep] = await plan.listEpisodes(productionId);
      const [stage] = await db.select().from(canvas)
        .where(and(liveScope(canvas, scope), eq(canvas.productionId, productionId)))
        .orderBy(asc(canvas.createdAt)).limit(1);
      return {
        reused: true,
        production: { id: prod.id, title: prod.title },
        episode: wireEpisode(found(ep, '剧集')),
        canvas: { id: found(stage, '画布').id, productionId: prod.id, episodeId: found(ep, '剧集').id },
        promotionMeta: meta,
      };
    };

    if (revision.promotedProductionId) {
      return loadExistingPromotion(this.studio.db, revision.promotedProductionId, revision.promotionMetaJson ?? null);
    }

    // 短 TTL Redis 防并发双击锁（Redis 故障时降级由 DB 行锁兜底幂等）。
    const lockKey = `studio:promote-lock:${hashKey({ scope, candidateId, sourceRev })}`;
    const lockToken = randomUUID();
    let lockAcquired = false;
    let redisAvailable = true;
    try {
      lockAcquired = (await this.studio.redis.set(lockKey, lockToken, 'EX', PROMOTE_LOCK_TTL_SECONDS, 'NX')) === 'OK';
    } catch {
      redisAvailable = false;
    }

    if (redisAvailable && !lockAcquired) {
      for (let attempt = 0; attempt < 15; attempt += 1) {
        await wait(200);
        const refreshed = await repo.getRevision(candidateId, sourceRev);
        if (refreshed?.promotedProductionId) {
          return loadExistingPromotion(this.studio.db, refreshed.promotedProductionId, refreshed.promotionMetaJson ?? null);
        }
        try {
          if (await this.studio.redis.set(lockKey, lockToken, 'EX', PROMOTE_LOCK_TTL_SECONDS, 'NX') === 'OK') {
            lockAcquired = true;
            break;
          }
        } catch {
          break;
        }
      }
      if (!lockAcquired) {
        const refreshed = await repo.getRevision(candidateId, sourceRev);
        if (refreshed?.promotedProductionId) {
          return loadExistingPromotion(this.studio.db, refreshed.promotedProductionId, refreshed.promotionMetaJson ?? null);
        }
        apiError(409, 'promote_in_progress', '该版本正在立项拆镜中，请稍后刷新查看', true);
      }
    }

    const targetDurationSeconds = input.targetDurationSeconds ?? Math.max(4, Math.round(revision.targetDurationMs / 1_000));
    const aspectRatio = input.aspectRatio ?? revision.aspectRatio;
    const title = input.title ?? candidate.title;

    try {
      // 在数据库事务外完成拆镜与 60s 时长归一，避免长事务占连接或失败残留空壳作品。
      const prepared = await this.splitService.prepareSplit(scope, {
        storyText: revision.content,
        targetDurationSeconds,
        ...(input.engineRef ? { engineRef: input.engineRef } : {}),
      }, { productionId: candidateId, canvasId: candidateId });

      return await this.studio.transaction(async (db) => {
        const [lockedRev] = await db.select().from(scriptRevision)
          .where(and(
            liveScope(scriptRevision, scope),
            eq(scriptRevision.candidateId, candidateId),
            eq(scriptRevision.rev, sourceRev),
          ))
          .for('update');
        const lockedRevision = found(lockedRev, '剧本版本');
        if (lockedRevision.promotedProductionId) {
          return loadExistingPromotion(db, lockedRevision.promotedProductionId, lockedRevision.promotionMetaJson ?? null);
        }

        const txIntake = new IntakeRepository(db, scope);
        const plan = new PlanRepository(db, scope);
        const stageRepo = new StageRepository(db, scope);
        const assets = new AssetRepository(db, scope);

        const createdProd = await plan.createProduction(title);
        const createdEp = await plan.createEpisode({
          productionId: createdProd.id,
          title: '第 1 集',
          position: 0,
          targetDurationMs: targetDurationSeconds * 1_000,
          aspectRatio,
        });
        const createdCanvas = await stageRepo.createCanvas({
          productionId: createdProd.id,
          title,
        });

        const splitResult = await this.splitService.persistSplitToCanvas(db, scope, {
          episodeId: createdEp.id,
          canvasId: createdCanvas.id,
          aspectRatio,
          prepared,
        });

        // 按用户决策 A3：默认将人工复核后生效的人物与场景自动写入新作品资产库。
        let importedCharacterCount = 0;
        let importedPlaceCount = 0;
        const freshCandidate = found(await txIntake.getCandidate(candidateId), '候选剧本');
        const activeAnalysisRow = freshCandidate.activeAnalysisId
          ? await txIntake.getPublicAnalysis(freshCandidate.activeAnalysisId)
          : undefined;
        if (input.importAssets) {
          const activeDecisions = await txIntake.listActiveDecisions(candidateId);
          const merged = mergeAnalysisWithDecisions(
            activeAnalysisRow
              ? { sourceRev: Number(activeAnalysisRow.sourceRev), result: activeAnalysisRow.resultJson ?? null }
              : null,
            activeDecisions,
            Number(freshCandidate.rev),
          );
          for (const ch of merged.effectiveCharacters) {
            const aliasNote = ch.aliases.length ? `别名：${ch.aliases.join('、')}` : '';
            const desc = [ch.description, aliasNote].filter(Boolean).join('；');
            await assets.createCharacter(createdProd.id, { name: ch.name, description: desc });
            importedCharacterCount += 1;
          }
          for (const pl of merged.effectivePlaces) {
            await assets.createPlace(createdProd.id, {
              name: pl.name,
              description: pl.description,
              referenceArtifactIds: [],
            });
            importedPlaceCount += 1;
          }
        }

        const promotionMeta: PromotionMeta = {
          sourceRev,
          sourceAnalysisId: freshCandidate.activeAnalysisId ?? null,
          targetDurationSeconds,
          rawShotCount: prepared.rawShotCount,
          rawDurationsSeconds: prepared.rawDurationsSeconds,
          normalizedDurationsSeconds: prepared.normalizedDurationsSeconds,
          importedCharacterCount,
          importedPlaceCount,
          promotedAt: new Date().toISOString(),
        };
        await txIntake.markRevisionPromoted(candidateId, sourceRev, createdProd.id, promotionMeta);

        return {
          reused: false,
          production: { id: createdProd.id, title: createdProd.title },
          episode: wireEpisode(createdEp),
          canvas: { id: createdCanvas.id, productionId: createdProd.id, episodeId: createdEp.id },
          promotionMeta,
          budget: splitResult.budget,
          shots: splitResult.shots,
        };
      });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw error;
    } finally {
      if (lockAcquired) {
        try {
          await this.studio.redis.eval(RELEASE_LOCK_LUA, 1, lockKey, lockToken);
        } catch {
          // 忽略释放锁失败，TTL 到期后自动释放。
        }
      }
    }
  }
}

@Module({
  imports: [PlanModule],
  controllers: [IntakeController],
})
export class IntakeModule {}
