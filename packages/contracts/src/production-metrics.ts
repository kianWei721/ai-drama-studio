import { z } from 'zod';

const idSchema = z.string().trim().min(1).max(64);
const nonNegIntSchema = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const currencySchema = z.enum(['CNY', 'USD']);
const mediaKindSchema = z.enum(['image', 'video', 'audio', 'text']);
const slotRoleSchema = z.enum(['script', 'keyframe', 'motion', 'voice']);

export const ARTIFACT_REVIEW_DECISIONS = ['candidate', 'adopted', 'discarded', 'rework'] as const;
export const artifactReviewDecisionSchema = z.enum(ARTIFACT_REVIEW_DECISIONS);
export type ArtifactReviewDecision = z.infer<typeof artifactReviewDecisionSchema>;

export const ARTIFACT_REVIEW_DISPLAY_STATUSES = ['unreviewed', ...ARTIFACT_REVIEW_DECISIONS] as const;
export const artifactReviewDisplayStatusSchema = z.enum(ARTIFACT_REVIEW_DISPLAY_STATUSES);
export type ArtifactReviewDisplayStatus = z.infer<typeof artifactReviewDisplayStatusSchema>;

export const REWORK_REASONS = [
  'model_defect',
  'requirement_change',
  'manual_choice',
  'technical_failure',
] as const;
export const reworkReasonSchema = z.enum(REWORK_REASONS);
export type ReworkReason = z.infer<typeof reworkReasonSchema>;

export const COST_SOURCES = ['estimated', 'actual_reconciled', 'unknown'] as const;
export const costSourceSchema = z.enum(COST_SOURCES);
export type CostSource = z.infer<typeof costSourceSchema>;

export const METRIC_TASK_KINDS = [
  'keyframe_image',
  'motion_video',
  'voice_audio',
  'script_split',
  'script_analysis',
  'autonomous_visual',
  'autonomous_prose',
  'autonomous_sound',
] as const;
export const metricTaskKindSchema = z.enum(METRIC_TASK_KINDS);
export type MetricTaskKind = z.infer<typeof metricTaskKindSchema>;

export const DIFFICULTY_TIERS = [
  'ref_0_1',
  'ref_2_4',
  'ref_5_plus',
  'short_script',
  'long_script',
] as const;
export const difficultyTierSchema = z.enum(DIFFICULTY_TIERS);
export type DifficultyTier = z.infer<typeof difficultyTierSchema>;

export const submitArtifactReviewRequestSchema = z.strictObject({
  decision: artifactReviewDecisionSchema,
  reworkReason: reworkReasonSchema.nullable().optional(),
  reworkNote: z.string().trim().max(500).default(''),
  supersededByArtifactId: idSchema.nullable().optional(),
}).refine(
  (v) => (v.decision === 'rework') === (v.reworkReason != null),
  { error: '仅返工（rework）决策需要且必须提供返工原因（reworkReason）' },
);
export type SubmitArtifactReviewRequest = z.infer<typeof submitArtifactReviewRequestSchema>;

export const artifactReviewHistoryItemSchema = z.strictObject({
  id: idSchema,
  decision: artifactReviewDecisionSchema,
  reworkReason: reworkReasonSchema.nullable(),
  reworkNote: z.string().max(500),
  supersededByArtifactId: idSchema.nullable(),
  isCurrent: z.boolean(),
  reviewedBy: z.string().max(120).nullable(),
  reviewedAt: z.iso.datetime(),
});
export type ArtifactReviewHistoryItem = z.infer<typeof artifactReviewHistoryItemSchema>;

export const artifactReviewViewSchema = z.strictObject({
  artifactId: idSchema,
  nodeId: idSchema.nullable(),
  nodeTitle: z.string().max(200).nullable(),
  slotRole: slotRoleSchema.nullable(),
  shotId: idSchema.nullable(),
  shotPosition: nonNegIntSchema.nullable(),
  shotTitle: z.string().max(200).nullable(),
  rev: nonNegIntSchema.nullable(),
  mediaKind: mediaKindSchema,
  mediaType: z.string().max(200),
  blobDigest: z.string().regex(/^[0-9a-f]{64}$/),
  engineId: z.string().max(128).nullable(),
  taskKind: metricTaskKindSchema.nullable(),
  difficultyTier: difficultyTierSchema.nullable(),
  parentArtifactId: idSchema.nullable(),
  successorArtifactIds: z.array(idSchema),
  displayStatus: artifactReviewDisplayStatusSchema,
  currentReview: artifactReviewHistoryItemSchema.nullable(),
  history: z.array(artifactReviewHistoryItemSchema),
  isShotPrimary: z.boolean(),
  createdAt: z.iso.datetime(),
});
export type ArtifactReviewView = z.infer<typeof artifactReviewViewSchema>;

export const productionArtifactReviewsResponseSchema = z.strictObject({
  productionId: idSchema,
  summary: z.strictObject({
    total: nonNegIntSchema,
    unreviewed: nonNegIntSchema,
    candidate: nonNegIntSchema,
    adopted: nonNegIntSchema,
    discarded: nonNegIntSchema,
    rework: nonNegIntSchema,
  }),
  artifacts: z.array(artifactReviewViewSchema),
});
export type ProductionArtifactReviewsResponse = z.infer<typeof productionArtifactReviewsResponseSchema>;

// F40 公开单镜/单集点数核算（严守 G10：绝不暴露 costMicros）
export const currencyPointsBucketSchema = z.strictObject({
  currency: currencySchema,
  estimatedPoints: nonNegIntSchema,
  actualSettledPoints: nonNegIntSchema,
  refundedPoints: nonNegIntSchema,
  unknownPoints: nonNegIntSchema,
  pointsPerSecond: z.number().finite().nonnegative().nullable(),
});
export type CurrencyPointsBucket = z.infer<typeof currencyPointsBucketSchema>;

export const shotMetricViewSchema = z.strictObject({
  shotId: idSchema,
  episodeId: idSchema,
  position: nonNegIntSchema,
  title: z.string().max(200),
  plannedDurationMs: nonNegIntSchema,
  effectiveDurationMs: nonNegIntSchema,
  hasValidDuration: z.boolean(),
  primaryArtifactId: idSchema.nullable(),
  adoptedMatchesPrimary: z.boolean().nullable(),
  artifactCounts: z.strictObject({
    total: nonNegIntSchema,
    unreviewed: nonNegIntSchema,
    candidate: nonNegIntSchema,
    adopted: nonNegIntSchema,
    discarded: nonNegIntSchema,
    rework: nonNegIntSchema,
  }),
  taskCounts: z.strictObject({
    total: nonNegIntSchema,
    succeeded: nonNegIntSchema,
    failed: nonNegIntSchema,
    canceled: nonNegIntSchema,
    skipped: nonNegIntSchema,
    inFlight: nonNegIntSchema,
  }),
  byCurrency: z.array(currencyPointsBucketSchema),
});
export type ShotMetricView = z.infer<typeof shotMetricViewSchema>;

export const productionShotMetricsResponseSchema = z.strictObject({
  productionId: idSchema,
  shots: z.array(shotMetricViewSchema),
});
export type ProductionShotMetricsResponse = z.infer<typeof productionShotMetricsResponseSchema>;

export const episodeMetricViewSchema = z.strictObject({
  episodeId: idSchema,
  position: nonNegIntSchema,
  title: z.string().max(200),
  shotCount: nonNegIntSchema,
  plannedDurationMs: nonNegIntSchema,
  effectiveDurationMs: nonNegIntSchema,
  hasValidDuration: z.boolean(),
  adoptedShotCount: nonNegIntSchema,
  primaryMatchedShotCount: nonNegIntSchema,
  artifactCounts: z.strictObject({
    total: nonNegIntSchema,
    unreviewed: nonNegIntSchema,
    candidate: nonNegIntSchema,
    adopted: nonNegIntSchema,
    discarded: nonNegIntSchema,
    rework: nonNegIntSchema,
  }),
  byCurrency: z.array(currencyPointsBucketSchema),
});
export type EpisodeMetricView = z.infer<typeof episodeMetricViewSchema>;

export const productionEpisodeMetricsResponseSchema = z.strictObject({
  productionId: idSchema,
  episodes: z.array(episodeMetricViewSchema),
});
export type ProductionEpisodeMetricsResponse = z.infer<typeof productionEpisodeMetricsResponseSchema>;

// F41 模型描述统计（严禁包含排名、综合打分或 costMicros）
export const modelComparisonRowSchema = z.strictObject({
  engineId: z.string().min(1).max(128),
  taskKind: metricTaskKindSchema,
  difficultyTier: difficultyTierSchema,
  currency: currencySchema,
  sampleTasks: nonNegIntSchema,
  succeededArtifacts: nonNegIntSchema,
  taskFailedCount: nonNegIntSchema,
  artifactTechFailureCount: nonNegIntSchema,
  unreviewedCount: nonNegIntSchema,
  candidateCount: nonNegIntSchema,
  adoptedCount: nonNegIntSchema,
  discardedCount: nonNegIntSchema,
  reworkCount: nonNegIntSchema,
  decidedCount: nonNegIntSchema,
  reviewCoverageRate: z.number().finite().min(0).max(1).nullable(),
  adoptionRate: z.number().finite().min(0).max(1).nullable(),
  totalSettledPoints: nonNegIntSchema,
  avgPointsPerSucceededArtifact: z.number().finite().nonnegative().nullable(),
});
export type ModelComparisonRow = z.infer<typeof modelComparisonRowSchema>;

export const productionModelComparisonResponseSchema = z.strictObject({
  productionId: idSchema,
  descriptiveOnly: z.literal(true),
  groups: z.array(modelComparisonRowSchema),
});
export type ProductionModelComparisonResponse = z.infer<typeof productionModelComparisonResponseSchema>;

// 仅供内部运维 CLI 使用的对账汇总 Schema（严禁在任何公开 HTTP Controller 使用）
export const internalCostReconciliationBucketSchema = z.strictObject({
  currency: currencySchema,
  estimatedCount: nonNegIntSchema,
  estimatedCostMicros: z.string().regex(/^\d+$/),
  actualReconciledCount: nonNegIntSchema,
  actualReconciledCostMicros: z.string().regex(/^\d+$/),
  unknownCount: nonNegIntSchema,
});
export type InternalCostReconciliationBucket = z.infer<typeof internalCostReconciliationBucketSchema>;
