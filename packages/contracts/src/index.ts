import { z } from 'zod';

export const REGION_CODES = ['cn', 'global'] as const;
export const regionCodeSchema = z.enum(REGION_CODES);
export type RegionCode = z.infer<typeof regionCodeSchema>;

export const runtimeProfileSchema = z.strictObject({
  region: regionCodeSchema,
  mode: z.enum(['local', 'production']),
});
export type RuntimeProfile = z.infer<typeof runtimeProfileSchema>;

export function readRuntimeProfile(env: Readonly<Record<string, string | undefined>>): RuntimeProfile {
  return runtimeProfileSchema.parse({ region: env.REGION ?? 'cn', mode: env.APP_MODE ?? 'local' });
}

export const NODE_KINDS = ['visual', 'prose', 'sound', 'frame', 'script', 'stage', 'cut', 'note'] as const;
export const NODE_INTENTS = ['produce', 'import', 'derive', 'compose', 'analyze', 'draft'] as const;
export const MEDIA_KINDS = ['image', 'video', 'audio', 'text'] as const;
export const nodeKindSchema = z.enum(NODE_KINDS);
export const nodeIntentSchema = z.enum(NODE_INTENTS);
export const mediaKindSchema = z.enum(MEDIA_KINDS);
export type NodeKind = z.infer<typeof nodeKindSchema>;
export type NodeIntent = z.infer<typeof nodeIntentSchema>;
export type MediaKind = z.infer<typeof mediaKindSchema>;

export const ALLOWED_KIND_INTENT: Readonly<Record<NodeKind, readonly NodeIntent[]>> = {
  visual: ['produce', 'import', 'derive'],
  prose: ['produce', 'import', 'analyze'],
  sound: ['produce', 'import', 'derive'],
  frame: ['draft'],
  script: ['produce', 'import', 'draft'],
  stage: ['produce'],
  cut: ['compose'],
  note: ['draft'],
};

const idSchema = z.string().min(1);
const revSchema = z.int().nonnegative();
const microsSchema = z.int().nonnegative();
const currencySchema = z.enum(['CNY', 'USD']);
export const CURRENCIES = currencySchema.options;
export type Currency = z.infer<typeof currencySchema>;

export const engineRefSchema = z.strictObject({
  engineId: z.string().regex(/^[a-z0-9][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)+$/),
  presetId: idSchema.optional(),
});
export type EngineRef = z.infer<typeof engineRefSchema>;

export const bindingSchema = z.strictObject({
  sourceNodeId: idSchema,
  targetNodeId: idSchema,
  inputSlot: idSchema,
  position: z.int().nonnegative(),
});
export type Binding = z.infer<typeof bindingSchema>;

export const executionScopeSchema = z.strictObject({
  tenantId: idSchema,
  region: regionCodeSchema,
  productionId: idSchema,
  canvasId: idSchema,
});
export type ExecutionScope = z.infer<typeof executionScopeSchema>;

export const canonicalParamsSchema = z.strictObject({
  prompt: z.string().trim().min(1).max(8_000),
  negativePrompt: z.string().max(2_000),
  aspectRatio: z.enum(['1:1', '4:3', '3:4', '16:9', '9:16']),
  resolution: z.enum(['720p', '1080p', '2160p']),
  durationSeconds: z.int().min(1).max(120),
  seed: z.int().nonnegative().max(4_294_967_295),
  referenceArtifactIds: z.array(idSchema).max(16),
  frameRate: z.union([z.literal(24), z.literal(25), z.literal(30), z.literal(60)]),
  steps: z.int().min(1).max(200),
}).partial();
export type CanonicalParams = z.infer<typeof canonicalParamsSchema>;

export const TASK_STATUSES = ['queued', 'submitted', 'running', 'retrying', 'succeeded', 'failed', 'canceled', 'skipped'] as const;
export const RUN_STATUSES = ['pending', 'planning', 'running', 'paused', 'succeeded', 'partially_failed', 'failed', 'cancelled'] as const;
export const taskStatusSchema = z.enum(TASK_STATUSES);
export const runStatusSchema = z.enum(RUN_STATUSES);
export type TaskStatus = z.infer<typeof taskStatusSchema>;
export type RunStatus = z.infer<typeof runStatusSchema>;

export const SHOT_SIZES = ['extreme_wide', 'wide', 'full', 'medium_full', 'medium', 'medium_close', 'close', 'extreme_close', 'insert'] as const;
export const SHOT_ANGLES = ['eye_level', 'high', 'low', 'birds_eye', 'dutch', 'over_shoulder', 'pov', 'profile'] as const;
export const SHOT_STATUSES = ['draft', 'queued', 'rendering', 'ready', 'failed'] as const;
export const SHOT_SLOT_ROLES = ['script', 'keyframe', 'motion', 'voice'] as const;
export const shotSizeSchema = z.enum(SHOT_SIZES);
export const shotAngleSchema = z.enum(SHOT_ANGLES);
export const shotStatusSchema = z.enum(SHOT_STATUSES);
export const shotSlotRoleSchema = z.enum(SHOT_SLOT_ROLES);
export type ShotSize = z.infer<typeof shotSizeSchema>;
export type ShotAngle = z.infer<typeof shotAngleSchema>;
export type ShotStatus = z.infer<typeof shotStatusSchema>;
export type ShotSlotRole = z.infer<typeof shotSlotRoleSchema>;

export const shotSchema = z.strictObject({
  id: idSchema,
  episodeId: idSchema,
  position: z.int().nonnegative(),
  title: z.string().trim().min(1).max(200),
  script: z.string(),
  storyboard: z.string(),
  dialogue: z.string(),
  shotSize: shotSizeSchema,
  shotAngle: shotAngleSchema,
  durationSeconds: canonicalParamsSchema.shape.durationSeconds.unwrap(),
  status: shotStatusSchema,
  primaryArtifactId: idSchema.nullable(),
});
export type Shot = z.infer<typeof shotSchema>;

export const characterSchema = z.strictObject({
  id: idSchema,
  productionId: idSchema,
  name: z.string().trim().min(1).max(200),
  description: z.string(),
});
export type Character = z.infer<typeof characterSchema>;

export const characterVariantSchema = z.strictObject({
  id: idSchema,
  characterId: idSchema,
  name: z.string().trim().min(1).max(200),
  description: z.string(),
  referenceArtifactIds: z.array(idSchema),
});
export type CharacterVariant = z.infer<typeof characterVariantSchema>;

export const projectSummarySchema = z.strictObject({
  id: idSchema,
  tenantId: idSchema,
  region: regionCodeSchema,
  title: z.string().trim().min(1).max(200),
  episodeCount: z.int().nonnegative(),
  updatedAt: z.iso.datetime(),
});
export type ProjectSummary = z.infer<typeof projectSummarySchema>;

export const ledgerEntrySchema = z.strictObject({
  id: idSchema,
  tenantId: idSchema,
  region: regionCodeSchema,
  taskId: idSchema,
  idemKey: idSchema,
  currency: currencySchema,
  costMicros: microsSchema,
  computePoints: z.int().nonnegative(),
  createdAt: z.iso.datetime(),
});
export type LedgerEntry = Readonly<z.infer<typeof ledgerEntrySchema>>;

export const consumedRevisionSchema = z.strictObject({
  rev: revSchema,
  upstreamRevs: z.record(idSchema, revSchema),
});
export type ConsumedRevision = z.infer<typeof consumedRevisionSchema>;

export const nodeStateSchema = z.strictObject({
  rev: revSchema,
  dirty: z.boolean(),
  pinned: z.boolean(),
  consumed: consumedRevisionSchema.nullable(),
  status: shotStatusSchema,
  primaryArtifactId: idSchema.nullable(),
});
export type NodeState = z.infer<typeof nodeStateSchema>;

export const engineCapabilitySchema = z.strictObject({
  engineId: engineRefSchema.shape.engineId,
  regions: z.array(regionCodeSchema).min(1),
  mediaKind: mediaKindSchema,
  maxReferenceCount: z.int().min(0).max(16),
  pricing: z.strictObject({
    currency: currencySchema,
    computePoints: z.int().nonnegative(),
    costMicros: microsSchema,
    referenceSurcharge: z.array(z.strictObject({
      upTo: z.int().min(2).max(16),
      computePoints: z.int().nonnegative(),
      costMicros: microsSchema,
    })),
  }),
}).refine(({ maxReferenceCount, pricing }) => {
  let previous = 1;
  for (const tier of pricing.referenceSurcharge) {
    if (tier.upTo <= previous || tier.upTo > maxReferenceCount) return false;
    previous = tier.upTo;
  }
  return previous === Math.max(1, maxReferenceCount);
}, { error: '多参考图档位必须按上限递增，并覆盖最大参考图数量', path: ['pricing', 'referenceSurcharge'] });
export type EngineCapability = z.infer<typeof engineCapabilitySchema>;

export const publicEngineCapabilitySchema = z.strictObject({
  engineId: engineRefSchema.shape.engineId,
  regions: z.array(regionCodeSchema).min(1),
  mediaKind: mediaKindSchema,
  maxReferenceCount: z.int().min(0).max(16),
  pricing: z.strictObject({
    currency: currencySchema,
    computePoints: z.int().nonnegative(),
    referenceSurcharge: z.array(z.strictObject({
      upTo: z.int().min(2).max(16),
      computePoints: z.int().nonnegative(),
    })),
  }),
}).refine(({ maxReferenceCount, pricing }) => {
  let previous = 1;
  for (const tier of pricing.referenceSurcharge) {
    if (tier.upTo <= previous || tier.upTo > maxReferenceCount) return false;
    previous = tier.upTo;
  }
  return previous === Math.max(1, maxReferenceCount);
}, { error: '多参考图档位必须按上限递增，并覆盖最大参考图数量', path: ['pricing', 'referenceSurcharge'] });
export type PublicEngineCapability = z.infer<typeof publicEngineCapabilitySchema>;

export function toPublicEngineCapability(capability: EngineCapability): PublicEngineCapability {
  return publicEngineCapabilitySchema.parse({
    engineId: capability.engineId,
    regions: [...capability.regions],
    mediaKind: capability.mediaKind,
    maxReferenceCount: capability.maxReferenceCount,
    pricing: {
      currency: capability.pricing.currency,
      computePoints: capability.pricing.computePoints,
      referenceSurcharge: capability.pricing.referenceSurcharge.map(({ upTo, computePoints }) => ({
        upTo,
        computePoints,
      })),
    },
  });
}

export const shotBudgetSchema = z.strictObject({
  targetDurationMs: z.int().min(4_000).max(600_000),
  minShots: z.int().min(1).max(120),
  maxShots: z.int().min(1).max(120),
  minShotDurationMs: z.int().min(1_000).max(15_000),
  maxShotDurationMs: z.int().min(1_000).max(15_000),
  recommendedShotDurationMs: z.int().min(1_000).max(15_000),
});
export type ShotBudget = z.infer<typeof shotBudgetSchema>;

export const splitStoryRequestSchema = z.strictObject({
  storyText: z.string().trim().min(10).max(10_000),
  targetDurationSeconds: z.int().min(8).max(180).default(30),
  engineRef: engineRefSchema.optional(),
});
export type SplitStoryRequest = z.infer<typeof splitStoryRequestSchema>;

export const runEstimateItemSchema = z.strictObject({
  nodeId: idSchema,
  engineId: engineRefSchema.shape.engineId,
  referenceCount: z.int().min(0).max(16),
  computePoints: z.int().nonnegative(),
  currency: currencySchema,
});
export type RunEstimateItem = z.infer<typeof runEstimateItemSchema>;

export const TERMINAL_RUN_STATUSES = ['succeeded', 'partially_failed', 'failed', 'cancelled'] as const;
export const TERMINAL_TASK_STATUSES = ['succeeded', 'failed', 'canceled', 'skipped'] as const;
export const MEMBERSHIP_ROLES = ['owner', 'editor', 'reviewer'] as const;
export const membershipRoleSchema = z.enum(MEMBERSHIP_ROLES);
export type MembershipRole = z.infer<typeof membershipRoleSchema>;

export const ASPECT_RATIOS = ['1:1', '4:3', '3:4', '16:9', '9:16'] as const;
export type AspectRatio = (typeof ASPECT_RATIOS)[number];
export const ASPECT_RATIO_DIMENSIONS: Readonly<Record<AspectRatio, { readonly width: number; readonly height: number }>> = {
  '16:9': { width: 1280, height: 720 },
  '9:16': { width: 720, height: 1280 },
  '1:1': { width: 720, height: 720 },
  '4:3': { width: 960, height: 720 },
  '3:4': { width: 720, height: 960 },
};

export const runEstimateSchema = z.strictObject({
  currency: currencySchema,
  totalPoints: z.int().nonnegative(),
  quoteDigest: z.string().regex(/^[0-9a-f]{64}$/),
  items: z.array(runEstimateItemSchema),
});
export type RunEstimate = z.infer<typeof runEstimateSchema>;

export const createRunRequestSchema = z.strictObject({
  canvasId: idSchema,
  scopeNodeIds: z.array(idSchema).min(1).max(200),
  clientToken: z.string().trim().min(8).max(128),
  quoteDigest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});
export type CreateRunRequest = z.infer<typeof createRunRequestSchema>;

export const runProgressEventSchema = z.strictObject({
  eventType: z.enum(['task.updated', 'run.completed']),
  runId: idSchema,
  taskId: idSchema.optional(),
  nodeId: idSchema.optional(),
  status: z.union([taskStatusSchema, runStatusSchema]),
  artifactId: idSchema.nullable().optional(),
  blobDigest: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
  errorMessage: z.string().max(500).optional(),
  timestamp: z.iso.datetime(),
});
export type RunProgressEvent = z.infer<typeof runProgressEventSchema>;

export const EXPORT_MODES = ['animatic', 'render'] as const;
export const EXPORT_STATUSES = ['queued', 'running', 'succeeded', 'failed'] as const;
export const exportRequestSchema = z.strictObject({
  episodeId: idSchema,
  mode: z.enum(EXPORT_MODES).default('animatic'),
  format: z.literal('mp4_bundle').default('mp4_bundle'),
});
export type ExportRequest = z.infer<typeof exportRequestSchema>;

export const exportJobSchema = z.strictObject({
  exportId: idSchema,
  episodeId: idSchema,
  mode: z.enum(EXPORT_MODES),
  status: z.enum(EXPORT_STATUSES),
  mp4Url: z.string().optional(),
  fcpxmlUrl: z.string().optional(),
  srtUrl: z.string().optional(),
  errorMessage: z.string().optional(),
  createdAt: z.iso.datetime(),
});
export type ExportJob = z.infer<typeof exportJobSchema>;

export const DIRECTOR_PRESET_IDS = ['cinematic_close', 'lonely_wide', 'vintage_soft', 'cold_hard'] as const;
export const directorPresetIdSchema = z.enum(DIRECTOR_PRESET_IDS);
export type DirectorPresetId = z.infer<typeof directorPresetIdSchema>;

export const lookSchema = z.strictObject({
  id: idSchema,
  productionId: idSchema,
  name: z.string().trim().min(1).max(200),
  description: z.string().max(4_000),
  palette: z.string().max(500).default(''),
  lighting: z.string().max(500).default(''),
});
export type Look = z.infer<typeof lookSchema>;

export const placeSchema = z.strictObject({
  id: idSchema,
  productionId: idSchema,
  name: z.string().trim().min(1).max(200),
  description: z.string().max(4_000),
  referenceArtifactIds: z.array(idSchema).max(8),
});
export type Place = z.infer<typeof placeSchema>;

export const propSchema = z.strictObject({
  id: idSchema,
  productionId: idSchema,
  name: z.string().trim().min(1).max(200),
  description: z.string().max(4_000),
  referenceArtifactIds: z.array(idSchema).max(8),
});
export type Prop = z.infer<typeof propSchema>;

export const createCharacterRequestSchema = z.strictObject({
  name: z.string().trim().min(1).max(200),
  description: z.string().max(4_000).default(''),
});
export type CreateCharacterRequest = z.infer<typeof createCharacterRequestSchema>;

export const createCharacterVariantRequestSchema = z.strictObject({
  name: z.string().trim().min(1).max(200),
  description: z.string().max(4_000).default(''),
  referenceArtifactIds: z.array(idSchema).max(8).default([]),
});
export type CreateCharacterVariantRequest = z.infer<typeof createCharacterVariantRequestSchema>;

export const createLookRequestSchema = z.strictObject({
  name: z.string().trim().min(1).max(200),
  description: z.string().max(4_000).default(''),
  palette: z.string().max(500).default(''),
  lighting: z.string().max(500).default(''),
});
export type CreateLookRequest = z.infer<typeof createLookRequestSchema>;

export const createPlaceRequestSchema = z.strictObject({
  name: z.string().trim().min(1).max(200),
  description: z.string().max(4_000).default(''),
  referenceArtifactIds: z.array(idSchema).max(8).default([]),
});
export type CreatePlaceRequest = z.infer<typeof createPlaceRequestSchema>;

export const createPropRequestSchema = createPlaceRequestSchema;
export type CreatePropRequest = z.infer<typeof createPropRequestSchema>;

export const updateShotRequestSchema = z.strictObject({
  title: z.string().trim().min(1).max(200).optional(),
  script: z.string().max(4_000).optional(),
  storyboard: z.string().max(4_000).optional(),
  dialogue: z.string().max(2_000).optional(),
  shotSize: shotSizeSchema.optional(),
  shotAngle: shotAngleSchema.optional(),
  durationSeconds: z.int().min(1).max(120).optional(),
});
export type UpdateShotRequest = z.infer<typeof updateShotRequestSchema>;

export const bindShotCastRequestSchema = z.strictObject({
  variantIds: z.array(idSchema).max(4).default([]),
  lookId: idSchema.nullable().optional(),
  placeId: idSchema.nullable().optional(),
  propIds: z.array(idSchema).max(4).optional(),
  presetId: directorPresetIdSchema.nullable().optional(),
});
export type BindShotCastRequest = z.infer<typeof bindShotCastRequestSchema>;

export const SHOT_CAST_ITEM_KINDS = ['character_variant', 'prop'] as const;
export type ShotCastItemKind = (typeof SHOT_CAST_ITEM_KINDS)[number];

export const registerRequestSchema = z.strictObject({
  email: z.string().trim().email().max(254),
  password: z.string().min(8).max(128),
  displayName: z.string().trim().min(1).max(120),
  tenantName: z.string().trim().min(1).max(200).optional(),
});
export type RegisterRequest = z.infer<typeof registerRequestSchema>;

export const loginRequestSchema = z.strictObject({
  email: z.string().trim().email().max(254),
  password: z.string().min(1).max(128),
});
export type LoginRequest = z.infer<typeof loginRequestSchema>;

export const devTopupRequestSchema = z.strictObject({
  computePoints: z.int().min(1).max(100_000),
  idemKey: z.string().trim().min(4).max(128),
});
export type DevTopupRequest = z.infer<typeof devTopupRequestSchema>;

export const TASK_RETRY_MODES = ['resume_existing', 'new_generation', 'none'] as const;
export const taskRetryModeSchema = z.enum(TASK_RETRY_MODES);
export type TaskRetryMode = z.infer<typeof taskRetryModeSchema>;

const REDACT_RULES: readonly [RegExp, string][] = [
  [/([a-z][a-z0-9+.-]*:\/\/)([^@\s/]+)@/giu, '$1[REDACTED]@'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/giu, '$1 [REDACTED]'],
  [/\b(?:sk|ark|ak|pk|ghp|gho|glpat)-[A-Za-z0-9._-]{6,}\b/giu, '[REDACTED_KEY]'],
  [/([?&](?:token|access_?token|refresh_?token|key|api_?key|secret|signature|sig|auth|password|passwd|session_?id)=)[^&\s]+/giu, '$1[REDACTED]'],
  [/(["']?cookie["']?\s*[:=]\s*["'])[^"'\r\n]+(["'])/giu, '$1[REDACTED]$2'],
  [/\b(cookie\s*[:=]\s*)(?:[^\s;,=]+=[^\s;,]+(?:\s*;\s*[^\s;,=]+=[^\s;,]+)*|[^\s,;]+)/giu, '$1[REDACTED]'],
  [/((?:["'])(?:api_?key|x-api-key|secret|password|passwd|authorization|token|access_?token|refresh_?token|session_?id)(?:["'])\s*[:=]\s*(?:["']))(?!(?:Bearer|Basic)\s+\[REDACTED\])[^"'\r\n]+(["'])/giu, '$1[REDACTED]$2'],
  [/\b((?:api_?key|x-api-key|secret|password|passwd|authorization|token|access_?token|refresh_?token|session_?id)\s*[:=]\s*)(?!(?:Bearer|Basic)\s+\[REDACTED\])[^\s,;}'"`]+/giu, '$1[REDACTED]'],
  [/\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|localhost|[a-z0-9-]+\.internal)(?::\d{1,5})?\b/giu, '[REDACTED_HOST]'],
  [/[A-Za-z]:\\[^\s'"`,;)]+/gu, '[REDACTED_PATH]'],
  [/(^|[\s'"`(])\/(?:var|etc|home|Users|tmp|opt|srv|root|app|mnt|data|proc|sys|usr|Library|Volumes)\/[^\s'"`,;)]+/gu, '$1[REDACTED_PATH]'],
];

export function sanitizeDiagnosticText(raw: string | null | undefined, maxLength = 200): string | null {
  if (!raw) return null;
  let cleaned = raw.replace(/\r?\n/gu, ' ').replace(/\s+/gu, ' ').trim();
  if (!cleaned) return null;
  for (const [pattern, replacement] of REDACT_RULES) {
    cleaned = cleaned.replace(pattern, replacement);
  }
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength - 1)}…` : cleaned;
}

export const runAffectedShotSchema = z.strictObject({
  shotId: idSchema,
  position: z.int().nonnegative(),
  title: z.string().min(1).max(200),
});
export type RunAffectedShot = z.infer<typeof runAffectedShotSchema>;

export const runTaskViewSchema = z.strictObject({
  taskId: idSchema,
  nodeId: idSchema,
  nodeTitle: z.string().min(1).max(200),
  slotRole: shotSlotRoleSchema.nullable(),
  shotId: idSchema.nullable(),
  shotTitle: z.string().max(200).nullable(),
  engineId: engineRefSchema.shape.engineId.nullable(),
  status: taskStatusSchema,
  progress: z.int().min(0).max(100),
  errorSummary: z.string().max(200).nullable(),
  retryMode: taskRetryModeSchema,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  durationMs: z.int().nonnegative(),
});
export type RunTaskView = z.infer<typeof runTaskViewSchema>;

export const productionRunViewSchema = z.strictObject({
  runId: idSchema,
  canvasId: idSchema,
  status: runStatusSchema,
  retryMode: taskRetryModeSchema,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  durationMs: z.int().nonnegative(),
  summary: z.strictObject({
    total: z.int().nonnegative(),
    queued: z.int().nonnegative(),
    running: z.int().nonnegative(),
    succeeded: z.int().nonnegative(),
    failed: z.int().nonnegative(),
    canceled: z.int().nonnegative(),
    skipped: z.int().nonnegative(),
  }),
  affectedShots: z.array(runAffectedShotSchema),
  tasks: z.array(runTaskViewSchema),
});
export type ProductionRunView = z.infer<typeof productionRunViewSchema>;

export const productionRunsResponseSchema = z.strictObject({
  productionId: idSchema,
  runs: z.array(productionRunViewSchema),
});
export type ProductionRunsResponse = z.infer<typeof productionRunsResponseSchema>;

export const runDiagnosticLedgerItemSchema = z.strictObject({
  kind: z.enum(['reserve', 'settle', 'refund', 'grant', 'expire']),
  points: z.int(),
  settledPoints: z.int().nonnegative().nullable(),
  currency: currencySchema,
  createdAt: z.iso.datetime(),
});
export type RunDiagnosticLedgerItem = z.infer<typeof runDiagnosticLedgerItemSchema>;

export const runDiagnosticArtifactSchema = z.strictObject({
  artifactId: idSchema,
  rev: revSchema.nullable(),
  mediaKind: mediaKindSchema,
  mediaType: z.string().min(1).max(200),
  blobDigest: z.string().regex(/^[0-9a-f]{64}$/),
  createdAt: z.iso.datetime(),
});
export type RunDiagnosticArtifact = z.infer<typeof runDiagnosticArtifactSchema>;

export const runDiagnosticTaskSchema = z.strictObject({
  taskId: idSchema,
  nodeId: idSchema,
  nodeTitle: z.string().min(1).max(200),
  slotRole: shotSlotRoleSchema.nullable(),
  shotId: idSchema.nullable(),
  shotTitle: z.string().max(200).nullable(),
  engineId: engineRefSchema.shape.engineId.nullable(),
  targetRev: revSchema.nullable(),
  promptLength: z.int().nonnegative(),
  referenceCount: z.int().min(0).max(16),
  status: taskStatusSchema,
  progress: z.int().min(0).max(100),
  attempts: z.int().nonnegative(),
  retryCount: z.int().nonnegative(),
  errorSummary: z.string().max(200).nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  durationMs: z.int().nonnegative(),
  artifact: runDiagnosticArtifactSchema.nullable(),
  ledger: z.array(runDiagnosticLedgerItemSchema),
});
export type RunDiagnosticTask = z.infer<typeof runDiagnosticTaskSchema>;

export const runDiagnosticsSchema = z.strictObject({
  runId: idSchema,
  productionId: idSchema,
  canvasId: idSchema,
  status: runStatusSchema,
  retryMode: taskRetryModeSchema,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  durationMs: z.int().nonnegative(),
  redacted: z.literal(true),
  billingSummary: z.strictObject({
    currency: currencySchema,
    reservedPoints: z.int().nonnegative(),
    settledPoints: z.int().nonnegative(),
    refundedPoints: z.int().nonnegative(),
  }),
  affectedShots: z.array(runAffectedShotSchema),
  tasks: z.array(runDiagnosticTaskSchema),
});
export type RunDiagnostics = z.infer<typeof runDiagnosticsSchema>;

export * from './intake.ts';
export * from './canvas-commands.ts';
