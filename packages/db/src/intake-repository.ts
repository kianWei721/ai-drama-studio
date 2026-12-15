import { createHash } from 'node:crypto';
import { and, asc, desc, eq, inArray, isNull } from 'drizzle-orm';
import type {
  AnalysisStatus, AnalysisValidationSummary, CandidateStatus, Currency, PromotionMeta,
  ReviewDecisionKind, ReviewDecisionOverride, ReviewTargetKind, VerifiedAnalysisResult,
} from '@ai-drama-studio/contracts';
import {
  scriptAnalysis, scriptCandidate, scriptReviewDecision, scriptRevision,
} from './schema.ts';
import { required, scoped, ScopedRepository } from './repository-scope.ts';

export function normalizeScriptContent(raw: string): string {
  return raw.replace(/\r\n?/gu, '\n');
}

export function hashScriptContent(normalized: string): string {
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}

export interface CreateCandidateInput {
  title: string;
  content: string;
  targetDurationMs?: number;
  aspectRatio?: string;
  createdBy?: string | null;
}

export interface AddRevisionInput {
  content: string;
  targetDurationMs?: number;
  aspectRatio?: string;
  createdBy?: string | null;
}

export interface RecordAnalysisInput {
  candidateId: string;
  sourceRev: number;
  status: AnalysisStatus;
  engineId: string;
  templateVersion: string;
  latencyMs: number;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  currency: Currency;
  points: number;
  costMicros: bigint;
  validationSummary: AnalysisValidationSummary;
  result: VerifiedAnalysisResult | null;
  errorSummary: string | null;
}

export interface SubmitDecisionInput {
  candidateId: string;
  targetKind: ReviewTargetKind;
  targetKey: string;
  decision: ReviewDecisionKind;
  sourceAnalysisId: string | null;
  sourceRev: number;
  originalSnapshot: Record<string, unknown> | null;
  overridePayload: ReviewDecisionOverride | null;
  reason: string;
  decidedBy: string | null;
}

const PUBLIC_ANALYSIS_COLUMNS = {
  id: scriptAnalysis.id,
  candidateId: scriptAnalysis.candidateId,
  sourceRev: scriptAnalysis.sourceRev,
  status: scriptAnalysis.status,
  engineId: scriptAnalysis.engineId,
  templateVersion: scriptAnalysis.templateVersion,
  latencyMs: scriptAnalysis.latencyMs,
  promptTokens: scriptAnalysis.promptTokens,
  completionTokens: scriptAnalysis.completionTokens,
  totalTokens: scriptAnalysis.totalTokens,
  currency: scriptAnalysis.currency,
  points: scriptAnalysis.points,
  validationSummaryJson: scriptAnalysis.validationSummaryJson,
  resultJson: scriptAnalysis.resultJson,
  errorSummary: scriptAnalysis.errorSummary,
  createdAt: scriptAnalysis.createdAt,
};

export class IntakeRepository extends ScopedRepository {
  async createCandidate(input: CreateCandidateInput) {
    const normalized = normalizeScriptContent(input.content);
    const contentDigest = hashScriptContent(normalized);
    return this.db.transaction(async (tx) => {
      const [candidate] = await tx.insert(scriptCandidate).values({
        ...this.scope,
        title: input.title,
        rev: 1,
        status: 'draft',
      }).returning();
      const savedCandidate = required(candidate, '候选剧本');
      const [revision] = await tx.insert(scriptRevision).values({
        ...this.scope,
        candidateId: savedCandidate.id,
        rev: 1,
        content: normalized,
        contentDigest,
        targetDurationMs: input.targetDurationMs ?? 60_000,
        aspectRatio: input.aspectRatio ?? '16:9',
        createdBy: input.createdBy ?? null,
      }).returning();
      return { candidate: savedCandidate, revision: required(revision, '剧本版本') };
    });
  }

  async getCandidate(id: string) {
    const [row] = await this.db.select().from(scriptCandidate)
      .where(and(scoped(scriptCandidate, this.scope), eq(scriptCandidate.id, id)));
    return row;
  }

  listCandidates(limit = 50) {
    const capped = Math.max(1, Math.min(200, Math.trunc(limit)));
    return this.db.select().from(scriptCandidate)
      .where(scoped(scriptCandidate, this.scope))
      .orderBy(desc(scriptCandidate.updatedAt), desc(scriptCandidate.createdAt))
      .limit(capped);
  }

  listCandidatesByIds(ids: readonly string[]) {
    if (!ids.length) return Promise.resolve([]);
    return this.db.select().from(scriptCandidate)
      .where(and(scoped(scriptCandidate, this.scope), inArray(scriptCandidate.id, [...ids])));
  }

  async getRevision(candidateId: string, rev: number) {
    const [row] = await this.db.select().from(scriptRevision)
      .where(and(
        scoped(scriptRevision, this.scope),
        eq(scriptRevision.candidateId, candidateId),
        eq(scriptRevision.rev, rev),
      ));
    return row;
  }

  listRevisions(candidateId: string) {
    return this.db.select().from(scriptRevision)
      .where(and(scoped(scriptRevision, this.scope), eq(scriptRevision.candidateId, candidateId)))
      .orderBy(desc(scriptRevision.rev));
  }

  async addRevision(candidateId: string, input: AddRevisionInput) {
    const normalized = normalizeScriptContent(input.content);
    const contentDigest = hashScriptContent(normalized);
    return this.db.transaction(async (tx) => {
      const [locked] = await tx.select().from(scriptCandidate)
        .where(and(scoped(scriptCandidate, this.scope), eq(scriptCandidate.id, candidateId)))
        .for('update');
      const current = required(locked, '候选剧本');
      const [latest] = await tx.select().from(scriptRevision)
        .where(and(
          scoped(scriptRevision, this.scope),
          eq(scriptRevision.candidateId, candidateId),
          eq(scriptRevision.rev, current.rev),
        ));
      const latestRev = required(latest, '剧本版本');
      const nextDuration = input.targetDurationMs ?? latestRev.targetDurationMs;
      const nextAspect = input.aspectRatio ?? latestRev.aspectRatio;
      // 内容、时长和画幅完全一致时幂等返回当前 rev，不产生空升版。
      if (latestRev.contentDigest === contentDigest
        && latestRev.targetDurationMs === nextDuration
        && latestRev.aspectRatio === nextAspect) {
        return { candidate: current, revision: latestRev, created: false };
      }
      const nextRev = Number(current.rev) + 1;
      const [inserted] = await tx.insert(scriptRevision).values({
        ...this.scope,
        candidateId,
        rev: nextRev,
        content: normalized,
        contentDigest,
        targetDurationMs: nextDuration,
        aspectRatio: nextAspect,
        createdBy: input.createdBy ?? null,
      }).returning();
      const [updatedCandidate] = await tx.update(scriptCandidate)
        .set({ rev: nextRev })
        .where(and(scoped(scriptCandidate, this.scope), eq(scriptCandidate.id, candidateId)))
        .returning();
      return {
        candidate: required(updatedCandidate, '候选剧本'),
        revision: required(inserted, '剧本版本'),
        created: true,
      };
    });
  }

  async recordAnalysis(input: RecordAnalysisInput) {
    return this.db.transaction(async (tx) => {
      const [locked] = await tx.select().from(scriptCandidate)
        .where(and(scoped(scriptCandidate, this.scope), eq(scriptCandidate.id, input.candidateId)))
        .for('update');
      const current = required(locked, '候选剧本');

      const [saved] = await tx.insert(scriptAnalysis).values({
        ...this.scope,
        candidateId: input.candidateId,
        sourceRev: input.sourceRev,
        status: input.status,
        engineId: input.engineId,
        templateVersion: input.templateVersion,
        latencyMs: Math.max(0, Math.trunc(input.latencyMs)),
        promptTokens: input.promptTokens,
        completionTokens: input.completionTokens,
        totalTokens: input.totalTokens,
        currency: input.currency,
        points: Math.max(0, Math.trunc(input.points)),
        costMicros: input.costMicros,
        validationSummaryJson: input.validationSummary,
        resultJson: input.status === 'succeeded' ? input.result : null,
        errorSummary: input.errorSummary,
      }).returning(PUBLIC_ANALYSIS_COLUMNS);
      const analysis = required(saved, '剧本分析记录');

      // 仅当校验成功且结果有效，且不低于当前活跃分析的 sourceRev 时才推进 activeAnalysisId，
      // 防止慢请求乱序或历史版本重跑把最新有效分析回退为旧版本（F09/F11）。
      let nextCandidate = current;
      if (input.status === 'succeeded' && input.result !== null) {
        let shouldPromoteActive = true;
        if (current.activeAnalysisId) {
          const [currentActive] = await tx.select({ sourceRev: scriptAnalysis.sourceRev })
            .from(scriptAnalysis)
            .where(and(scoped(scriptAnalysis, this.scope), eq(scriptAnalysis.id, current.activeAnalysisId)));
          if (currentActive && input.sourceRev < Number(currentActive.sourceRev)) {
            shouldPromoteActive = false;
          }
        }
        if (shouldPromoteActive) {
          const nextStatus: CandidateStatus = current.status === 'draft' ? 'analyzed' : current.status;
          const [updated] = await tx.update(scriptCandidate)
            .set({ activeAnalysisId: analysis.id, status: nextStatus })
            .where(and(scoped(scriptCandidate, this.scope), eq(scriptCandidate.id, input.candidateId)))
            .returning();
          nextCandidate = required(updated, '候选剧本');
        }
      }
      return { candidate: nextCandidate, analysis };
    });
  }

  async getPublicAnalysis(id: string) {
    const [row] = await this.db.select(PUBLIC_ANALYSIS_COLUMNS).from(scriptAnalysis)
      .where(and(scoped(scriptAnalysis, this.scope), eq(scriptAnalysis.id, id)));
    return row;
  }

  listPublicAnalyses(candidateId: string, limit = 30) {
    const capped = Math.max(1, Math.min(100, Math.trunc(limit)));
    return this.db.select(PUBLIC_ANALYSIS_COLUMNS).from(scriptAnalysis)
      .where(and(scoped(scriptAnalysis, this.scope), eq(scriptAnalysis.candidateId, candidateId)))
      .orderBy(desc(scriptAnalysis.createdAt))
      .limit(capped);
  }

  listPublicAnalysesByIds(ids: readonly string[]) {
    if (!ids.length) return Promise.resolve([]);
    return this.db.select(PUBLIC_ANALYSIS_COLUMNS).from(scriptAnalysis)
      .where(and(scoped(scriptAnalysis, this.scope), inArray(scriptAnalysis.id, [...ids])));
  }

  async submitDecision(input: SubmitDecisionInput) {
    return this.db.transaction(async (tx) => {
      const [locked] = await tx.select({ id: scriptCandidate.id }).from(scriptCandidate)
        .where(and(scoped(scriptCandidate, this.scope), eq(scriptCandidate.id, input.candidateId)))
        .for('update');
      required(locked, '候选剧本');

      if (input.sourceAnalysisId) {
        const [owned] = await tx.select({ id: scriptAnalysis.id }).from(scriptAnalysis)
          .where(and(
            scoped(scriptAnalysis, this.scope),
            eq(scriptAnalysis.id, input.sourceAnalysisId),
            eq(scriptAnalysis.candidateId, input.candidateId),
          ));
        required(owned, '所属分析记录');
      }

      const now = new Date();
      await tx.update(scriptReviewDecision)
        .set({ deletedAt: now })
        .where(and(
          scoped(scriptReviewDecision, this.scope),
          eq(scriptReviewDecision.candidateId, input.candidateId),
          eq(scriptReviewDecision.targetKind, input.targetKind),
          eq(scriptReviewDecision.targetKey, input.targetKey),
        ));

      const [inserted] = await tx.insert(scriptReviewDecision).values({
        ...this.scope,
        candidateId: input.candidateId,
        targetKind: input.targetKind,
        targetKey: input.targetKey,
        decision: input.decision,
        sourceAnalysisId: input.sourceAnalysisId,
        sourceRev: input.sourceRev,
        originalSnapshotJson: input.originalSnapshot,
        overridePayloadJson: input.overridePayload,
        reason: input.reason,
        decidedBy: input.decidedBy,
      }).returning();
      return required(inserted, '人工复核记录');
    });
  }

  listActiveDecisions(candidateId: string) {
    return this.db.select().from(scriptReviewDecision)
      .where(and(scoped(scriptReviewDecision, this.scope), eq(scriptReviewDecision.candidateId, candidateId)))
      .orderBy(asc(scriptReviewDecision.createdAt));
  }

  listActiveDecisionsByCandidateIds(candidateIds: readonly string[]) {
    if (!candidateIds.length) return Promise.resolve([]);
    return this.db.select().from(scriptReviewDecision)
      .where(and(
        scoped(scriptReviewDecision, this.scope),
        inArray(scriptReviewDecision.candidateId, [...candidateIds]),
      ))
      .orderBy(asc(scriptReviewDecision.createdAt));
  }

  async markRevisionPromoted(
    candidateId: string,
    rev: number,
    productionId: string,
    promotionMeta: PromotionMeta,
  ) {
    const [updatedRevision] = await this.db.update(scriptRevision)
      .set({ promotedProductionId: productionId, promotionMetaJson: promotionMeta })
      .where(and(
        scoped(scriptRevision, this.scope),
        eq(scriptRevision.candidateId, candidateId),
        eq(scriptRevision.rev, rev),
        isNull(scriptRevision.promotedProductionId),
      ))
      .returning();
    if (!updatedRevision) {
      throw new Error('该剧本版本已完成立项，禁止重复覆写');
    }
    await this.db.update(scriptCandidate)
      .set({ status: 'promoted' })
      .where(and(scoped(scriptCandidate, this.scope), eq(scriptCandidate.id, candidateId)));
    return updatedRevision;
  }
}
