import { z } from 'zod';

const idSchema = z.string().trim().min(1).max(64);
const revSchema = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const positiveRevSchema = z.int().min(1).max(Number.MAX_SAFE_INTEGER);
const currencySchema = z.enum(['CNY', 'USD']);
const aspectRatioSchema = z.enum(['1:1', '4:3', '3:4', '16:9', '9:16']);
const engineIdSchema = z.string().regex(/^[a-z0-9]+(?:\.[a-z0-9-]+)+$/);
const intakeEngineRefSchema = z.strictObject({
  engineId: engineIdSchema,
  presetId: idSchema.optional(),
});
const targetDurationSecondsSchema = z.int().min(4).max(300);

export const CANDIDATE_STATUSES = ['draft', 'analyzed', 'promoted', 'archived'] as const;
export const candidateStatusSchema = z.enum(CANDIDATE_STATUSES);
export type CandidateStatus = z.infer<typeof candidateStatusSchema>;

export const ANALYSIS_STATUSES = ['succeeded', 'failed', 'rejected_schema', 'rejected_citation'] as const;
export const analysisStatusSchema = z.enum(ANALYSIS_STATUSES);
export type AnalysisStatus = z.infer<typeof analysisStatusSchema>;

export const EVIDENCE_STATUSES = ['supported', 'uncertain', 'missing_evidence'] as const;
export const evidenceStatusSchema = z.enum(EVIDENCE_STATUSES);
export type EvidenceStatus = z.infer<typeof evidenceStatusSchema>;

export const STRUCTURE_ITEM_KEYS = [
  'opening', 'goal', 'conflict', 'turning_point', 'production_challenges',
] as const;
export const structureItemKeySchema = z.enum(STRUCTURE_ITEM_KEYS);
export type StructureItemKey = z.infer<typeof structureItemKeySchema>;

export const RUBRIC_DIMENSIONS = [
  'opening_conflict', 'character_goal', 'complex_shots', 'budget_risk',
] as const;
export const rubricDimensionSchema = z.enum(RUBRIC_DIMENSIONS);
export type RubricDimension = z.infer<typeof rubricDimensionSchema>;

export const RUBRIC_RATINGS = ['clear', 'uncertain', 'missing_evidence'] as const;
export const rubricRatingSchema = z.enum(RUBRIC_RATINGS);
export type RubricRating = z.infer<typeof rubricRatingSchema>;

export const REVIEW_TARGET_KINDS = ['structure_item', 'character', 'place', 'rubric_dimension'] as const;
export const reviewTargetKindSchema = z.enum(REVIEW_TARGET_KINDS);
export type ReviewTargetKind = z.infer<typeof reviewTargetKindSchema>;

export const REVIEW_DECISION_KINDS = ['accept', 'edit', 'reject'] as const;
export const reviewDecisionKindSchema = z.enum(REVIEW_DECISION_KINDS);
export type ReviewDecisionKind = z.infer<typeof reviewDecisionKindSchema>;

// --- LLM 原始输出契约（尚未经服务端引文校验） ---

export const rawCitationSchema = z.strictObject({
  quote: z.string().trim().min(1).max(1_000),
  startOffset: z.int().nonnegative().optional(),
  endOffset: z.int().nonnegative().optional(),
});
export type RawCitation = z.infer<typeof rawCitationSchema>;

export const rawStructureItemSchema = z.strictObject({
  key: structureItemKeySchema,
  summary: z.string().trim().max(2_000),
  evidenceStatus: evidenceStatusSchema,
  missingReason: z.string().trim().max(500).optional(),
  citations: z.array(rawCitationSchema).max(8).default([]),
});
export type RawStructureItem = z.infer<typeof rawStructureItemSchema>;

export const rawCharacterExtractSchema = z.strictObject({
  entityKey: z.string().trim().min(1).max(120).optional(),
  name: z.string().trim().min(1).max(200),
  aliases: z.array(z.string().trim().min(1).max(120)).max(12).default([]),
  description: z.string().trim().max(2_000).default(''),
  citations: z.array(rawCitationSchema).max(8).default([]),
});
export type RawCharacterExtract = z.infer<typeof rawCharacterExtractSchema>;

export const rawPlaceExtractSchema = z.strictObject({
  entityKey: z.string().trim().min(1).max(120).optional(),
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2_000).default(''),
  citations: z.array(rawCitationSchema).max(8).default([]),
});
export type RawPlaceExtract = z.infer<typeof rawPlaceExtractSchema>;

export const rawRubricItemSchema = z.strictObject({
  dimension: rubricDimensionSchema,
  rating: rubricRatingSchema,
  rationale: z.string().trim().max(2_000),
  constraints: z.array(z.string().trim().min(1).max(300)).max(8).default([]),
  uncertainties: z.array(z.string().trim().min(1).max(300)).max(8).default([]),
  citations: z.array(rawCitationSchema).max(8).default([]),
});
export type RawRubricItem = z.infer<typeof rawRubricItemSchema>;

export const rawAnalysisOutputSchema = z.strictObject({
  structure: z.array(rawStructureItemSchema).min(1).max(10),
  characters: z.array(rawCharacterExtractSchema).max(50).default([]),
  places: z.array(rawPlaceExtractSchema).max(50).default([]),
  rubric: z.array(rawRubricItemSchema).min(1).max(8),
});
export type RawAnalysisOutput = z.infer<typeof rawAnalysisOutputSchema>;

// --- 服务端 G11 引文校验后的持久化结构契约 ---

export const verifiedCitationSchema = z.strictObject({
  sourceRev: positiveRevSchema,
  quote: z.string().min(1).max(1_000),
  startOffset: z.int().nonnegative(),
  endOffset: z.int().positive(),
  ambiguous: z.boolean().default(false),
});
export type VerifiedCitation = z.infer<typeof verifiedCitationSchema>;

export const rejectedCitationSchema = z.strictObject({
  targetKind: reviewTargetKindSchema,
  targetKey: z.string().min(1).max(128),
  quote: z.string().max(300),
  reason: z.enum(['empty_or_too_short', 'quote_not_found', 'invalid_offset']),
});
export type RejectedCitation = z.infer<typeof rejectedCitationSchema>;

export const verifiedStructureItemSchema = z.strictObject({
  key: structureItemKeySchema,
  summary: z.string().max(2_000),
  evidenceStatus: evidenceStatusSchema,
  missingReason: z.string().max(500).nullable(),
  citations: z.array(verifiedCitationSchema),
  downgradedFrom: evidenceStatusSchema.nullable(),
  invalidCitationDetected: z.boolean(),
});
export type VerifiedStructureItem = z.infer<typeof verifiedStructureItemSchema>;

export const verifiedCharacterExtractSchema = z.strictObject({
  entityKey: z.string().min(1).max(128),
  name: z.string().min(1).max(200),
  aliases: z.array(z.string().min(1).max(120)).max(16),
  description: z.string().max(2_000),
  citations: z.array(verifiedCitationSchema),
  invalidCitationDetected: z.boolean(),
});
export type VerifiedCharacterExtract = z.infer<typeof verifiedCharacterExtractSchema>;

export const verifiedPlaceExtractSchema = z.strictObject({
  entityKey: z.string().min(1).max(128),
  name: z.string().min(1).max(200),
  description: z.string().max(2_000),
  citations: z.array(verifiedCitationSchema),
  invalidCitationDetected: z.boolean(),
});
export type VerifiedPlaceExtract = z.infer<typeof verifiedPlaceExtractSchema>;

export const verifiedRubricItemSchema = z.strictObject({
  dimension: rubricDimensionSchema,
  rating: rubricRatingSchema,
  rationale: z.string().max(2_000),
  constraints: z.array(z.string().min(1).max(300)).max(8),
  uncertainties: z.array(z.string().min(1).max(300)).max(8),
  citations: z.array(verifiedCitationSchema),
  downgradedFrom: rubricRatingSchema.nullable(),
  invalidCitationDetected: z.boolean(),
});
export type VerifiedRubricItem = z.infer<typeof verifiedRubricItemSchema>;

export const verifiedAnalysisResultSchema = z.strictObject({
  structure: z.array(verifiedStructureItemSchema),
  characters: z.array(verifiedCharacterExtractSchema),
  places: z.array(verifiedPlaceExtractSchema),
  rubric: z.array(verifiedRubricItemSchema),
});
export type VerifiedAnalysisResult = z.infer<typeof verifiedAnalysisResultSchema>;

export const analysisValidationSummarySchema = z.strictObject({
  schemaValid: z.boolean(),
  totalCitations: z.int().nonnegative(),
  validCitations: z.int().nonnegative(),
  rejectedCitations: z.int().nonnegative(),
  downgradedClaims: z.int().nonnegative(),
  rejectedDetails: z.array(rejectedCitationSchema).max(50),
});
export type AnalysisValidationSummary = z.infer<typeof analysisValidationSummarySchema>;

export const promotionMetaSchema = z.strictObject({
  sourceRev: positiveRevSchema,
  sourceAnalysisId: idSchema.nullable(),
  targetDurationSeconds: z.int().positive(),
  rawShotCount: z.int().positive(),
  rawDurationsSeconds: z.array(z.int().positive()),
  normalizedDurationsSeconds: z.array(z.int().positive()),
  importedCharacterCount: z.int().nonnegative(),
  importedPlaceCount: z.int().nonnegative(),
  promotedAt: z.iso.datetime(),
});
export type PromotionMeta = z.infer<typeof promotionMetaSchema>;

// --- API 请求契约 ---

const scriptContentSchema = z.string().min(10).max(50_000).refine(
  (value) => value.trim().length >= 10,
  { message: '剧本正文有效内容不能少于 10 个字符' },
);

export const createCandidateRequestSchema = z.strictObject({
  title: z.string().trim().min(1).max(200),
  content: scriptContentSchema,
  targetDurationSeconds: targetDurationSecondsSchema.default(60),
  aspectRatio: aspectRatioSchema.default('16:9'),
});
export type CreateCandidateRequest = z.infer<typeof createCandidateRequestSchema>;

export const createCandidateRevisionRequestSchema = z.strictObject({
  content: scriptContentSchema,
  targetDurationSeconds: targetDurationSecondsSchema.optional(),
  aspectRatio: aspectRatioSchema.optional(),
});
export type CreateCandidateRevisionRequest = z.infer<typeof createCandidateRevisionRequestSchema>;

export const analyzeCandidateRequestSchema = z.strictObject({
  sourceRev: positiveRevSchema.optional(),
  engineRef: intakeEngineRefSchema.optional(),
});
export type AnalyzeCandidateRequest = z.infer<typeof analyzeCandidateRequestSchema>;

export const reviewDecisionOverrideSchema = z.strictObject({
  summary: z.string().trim().max(2_000).optional(),
  evidenceStatus: evidenceStatusSchema.optional(),
  missingReason: z.string().trim().max(500).nullable().optional(),
  name: z.string().trim().min(1).max(200).optional(),
  aliases: z.array(z.string().trim().min(1).max(120)).max(16).optional(),
  mergedFromKeys: z.array(z.string().trim().min(1).max(128)).max(16).optional(),
  description: z.string().trim().max(2_000).optional(),
  rating: rubricRatingSchema.optional(),
  rationale: z.string().trim().max(2_000).optional(),
  constraints: z.array(z.string().trim().min(1).max(300)).max(8).optional(),
  uncertainties: z.array(z.string().trim().min(1).max(300)).max(8).optional(),
});
export type ReviewDecisionOverride = z.infer<typeof reviewDecisionOverrideSchema>;

export const submitReviewDecisionRequestSchema = z.strictObject({
  targetKind: reviewTargetKindSchema,
  targetKey: z.string().trim().min(1).max(128),
  decision: reviewDecisionKindSchema,
  sourceAnalysisId: idSchema.nullable().optional(),
  overridePayload: reviewDecisionOverrideSchema.nullable().optional(),
  reason: z.string().trim().max(1_000).default(''),
});
export type SubmitReviewDecisionRequest = z.infer<typeof submitReviewDecisionRequestSchema>;

export const promoteCandidateRequestSchema = z.strictObject({
  sourceRev: positiveRevSchema.optional(),
  title: z.string().trim().min(1).max(200).optional(),
  targetDurationSeconds: targetDurationSecondsSchema.optional(),
  aspectRatio: aspectRatioSchema.optional(),
  engineRef: intakeEngineRefSchema.optional(),
  importAssets: z.boolean().default(true),
});
export type PromoteCandidateRequest = z.infer<typeof promoteCandidateRequestSchema>;

// --- 公开响应契约（严禁暴露 costMicros · G10） ---

export const publicScriptAnalysisRecordSchema = z.strictObject({
  id: idSchema,
  candidateId: idSchema,
  sourceRev: positiveRevSchema,
  dirty: z.boolean(),
  status: analysisStatusSchema,
  engineId: engineIdSchema,
  templateVersion: z.string().min(1).max(64),
  latencyMs: z.int().nonnegative(),
  promptTokens: z.int().nonnegative().nullable(),
  completionTokens: z.int().nonnegative().nullable(),
  totalTokens: z.int().nonnegative().nullable(),
  currency: currencySchema,
  points: z.int().nonnegative(),
  validationSummary: analysisValidationSummarySchema,
  result: verifiedAnalysisResultSchema.nullable(),
  errorSummary: z.string().max(500).nullable(),
  createdAt: z.iso.datetime(),
});
export type PublicScriptAnalysisRecord = z.infer<typeof publicScriptAnalysisRecordSchema>;

export const scriptRevisionViewSchema = z.strictObject({
  id: idSchema,
  candidateId: idSchema,
  rev: positiveRevSchema,
  content: z.string(),
  contentDigest: z.string().regex(/^[0-9a-f]{64}$/),
  targetDurationSeconds: z.int().positive(),
  aspectRatio: aspectRatioSchema,
  promotedProductionId: idSchema.nullable(),
  promotionMeta: promotionMetaSchema.nullable(),
  createdAt: z.iso.datetime(),
});
export type ScriptRevisionView = z.infer<typeof scriptRevisionViewSchema>;

export const reviewDecisionViewSchema = z.strictObject({
  id: idSchema,
  candidateId: idSchema,
  targetKind: reviewTargetKindSchema,
  targetKey: z.string().min(1).max(128),
  decision: reviewDecisionKindSchema,
  sourceAnalysisId: idSchema.nullable(),
  sourceRev: positiveRevSchema,
  dirty: z.boolean(),
  originalSnapshot: z.record(z.string(), z.unknown()).nullable(),
  overridePayload: reviewDecisionOverrideSchema.nullable(),
  reason: z.string().max(1_000),
  decidedBy: z.string().nullable(),
  createdAt: z.iso.datetime(),
});
export type ReviewDecisionView = z.infer<typeof reviewDecisionViewSchema>;

export const candidateListItemSchema = z.strictObject({
  id: idSchema,
  title: z.string().min(1).max(200),
  rev: positiveRevSchema,
  status: candidateStatusSchema,
  activeAnalysisId: idSchema.nullable(),
  activeAnalysisRev: revSchema.nullable(),
  dirty: z.boolean(),
  promotedProductionId: idSchema.nullable(),
  rubricRatings: z.record(rubricDimensionSchema, rubricRatingSchema).nullable(),
  updatedAt: z.iso.datetime(),
});
export type CandidateListItem = z.infer<typeof candidateListItemSchema>;

export const compareCandidateEntrySchema = z.strictObject({
  candidateId: idSchema,
  title: z.string().min(1).max(200),
  rev: positiveRevSchema,
  status: candidateStatusSchema,
  activeAnalysisId: idSchema.nullable(),
  sourceRev: revSchema.nullable(),
  dirty: z.boolean(),
  promotedProductionId: idSchema.nullable(),
  rubric: z.array(verifiedRubricItemSchema.extend({
    reviewDecision: reviewDecisionKindSchema.nullable(),
    reviewReason: z.string().max(1_000).nullable(),
    reviewDirty: z.boolean(),
  })),
  characterCount: z.int().nonnegative(),
  placeCount: z.int().nonnegative(),
  productionChallenges: verifiedStructureItemSchema.extend({
    reviewDecision: reviewDecisionKindSchema.nullable(),
    reviewReason: z.string().max(1_000).nullable(),
  }).nullable(),
});
export type CompareCandidateEntry = z.infer<typeof compareCandidateEntrySchema>;

export const compareCandidatesResponseSchema = z.strictObject({
  candidates: z.array(compareCandidateEntrySchema),
});
export type CompareCandidatesResponse = z.infer<typeof compareCandidatesResponseSchema>;
