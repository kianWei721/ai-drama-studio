import { z } from 'zod';

const idSchema = z.string().trim().min(1).max(64);
const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
const nonNegIntSchema = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const mediaKindSchema = z.enum(['image', 'video', 'audio', 'text']);
const regionCodeSchema = z.enum(['cn', 'global']);
const slotRoleSchema = z.enum(['script', 'keyframe', 'motion', 'voice']);

// F42：作品级资源授权与可续传分片上传
export const PRODUCTION_BLOB_SOURCE_KINDS = [
  'upload',
  'chunked_upload',
  'task_output',
  'proxy',
  'export',
] as const;
export const productionBlobSourceKindSchema = z.enum(PRODUCTION_BLOB_SOURCE_KINDS);
export type ProductionBlobSourceKind = z.infer<typeof productionBlobSourceKindSchema>;

export const UPLOAD_SESSION_STATUSES = ['uploading', 'completed', 'aborted', 'expired'] as const;
export const uploadSessionStatusSchema = z.enum(UPLOAD_SESSION_STATUSES);
export type UploadSessionStatus = z.infer<typeof uploadSessionStatusSchema>;

export const MAX_CHUNKED_UPLOAD_BYTES = 536_870_912; // 512 MiB
export const MIN_UPLOAD_CHUNK_SIZE = 1_024; // 1 KiB（兼容小文件与测试多片验证）
export const MAX_UPLOAD_CHUNK_SIZE = 10_485_760; // 10 MiB
export const MAX_UPLOAD_CHUNKS = 10_000;

export const createUploadSessionRequestSchema = z.strictObject({
  filename: z.string().trim().min(1).max(255),
  mediaKind: z.enum(['image', 'video', 'audio']),
  declaredMediaType: z.string().trim().min(3).max(200),
  totalBytes: z.int().min(1).max(MAX_CHUNKED_UPLOAD_BYTES),
  chunkSize: z.int().min(MIN_UPLOAD_CHUNK_SIZE).max(MAX_UPLOAD_CHUNK_SIZE).default(1_048_576),
  expectedSha256: sha256Schema,
  ttlSeconds: z.int().min(60).max(86_400).default(3_600),
}).refine(
  (v) => Math.ceil(v.totalBytes / v.chunkSize) <= MAX_UPLOAD_CHUNKS,
  { error: '分片总数超出上限（最多 10,000 片）' },
);
export type CreateUploadSessionRequest = z.infer<typeof createUploadSessionRequestSchema>;

export const uploadChunkRequestSchema = z.strictObject({
  dataBase64: z.string().min(1).max(16_000_000),
  chunkSha256: sha256Schema,
});
export type UploadChunkRequest = z.infer<typeof uploadChunkRequestSchema>;

export const uploadSessionViewSchema = z.strictObject({
  uploadId: idSchema,
  productionId: idSchema,
  filename: z.string().max(255),
  mediaKind: mediaKindSchema,
  declaredMediaType: z.string().max(200),
  totalBytes: nonNegIntSchema,
  chunkSize: nonNegIntSchema,
  totalChunks: nonNegIntSchema,
  expectedSha256: sha256Schema,
  status: uploadSessionStatusSchema,
  receivedChunks: z.array(nonNegIntSchema),
  missingChunks: z.array(nonNegIntSchema),
  artifactId: idSchema.nullable(),
  blobDigest: sha256Schema.nullable(),
  url: z.string().max(500).nullable(),
  expiresAt: z.iso.datetime(),
  createdAt: z.iso.datetime(),
});
export type UploadSessionView = z.infer<typeof uploadSessionViewSchema>;

export const uploadChunkResponseSchema = z.strictObject({
  uploadId: idSchema,
  chunkIndex: nonNegIntSchema,
  duplicate: z.boolean(),
  receivedChunks: z.array(nonNegIntSchema),
  missingChunks: z.array(nonNegIntSchema),
});
export type UploadChunkResponse = z.infer<typeof uploadChunkResponseSchema>;

export const completeUploadResponseSchema = z.strictObject({
  uploadId: idSchema,
  artifactId: idSchema,
  digest: sha256Schema,
  mediaKind: mediaKindSchema,
  mediaType: z.string().max(200),
  bytes: nonNegIntSchema,
  url: z.string().max(500),
  thumbnailUrl: z.string().max(500).nullable(),
  proxyUrl: z.string().max(500).nullable(),
});
export type CompleteUploadResponse = z.infer<typeof completeUploadResponseSchema>;

export const cleanupExpiredUploadsResponseSchema = z.strictObject({
  productionId: idSchema,
  expiredCount: nonNegIntSchema,
  cleanedSessionIds: z.array(idSchema),
});
export type CleanupExpiredUploadsResponse = z.infer<typeof cleanupExpiredUploadsResponseSchema>;

// F43：缩略图与代理媒体派生
export const MEDIA_DERIVATIVE_KINDS = ['thumbnail_image', 'proxy_video'] as const;
export const mediaDerivativeKindSchema = z.enum(MEDIA_DERIVATIVE_KINDS);
export type MediaDerivativeKind = z.infer<typeof mediaDerivativeKindSchema>;

export const MEDIA_DERIVATIVE_STATUSES = ['pending', 'ready', 'failed'] as const;
export const mediaDerivativeStatusSchema = z.enum(MEDIA_DERIVATIVE_STATUSES);
export type MediaDerivativeStatus = z.infer<typeof mediaDerivativeStatusSchema>;

export const BLOB_VARIANTS = ['original', 'thumbnail', 'proxy'] as const;
export const blobVariantSchema = z.enum(BLOB_VARIANTS);
export type BlobVariant = z.infer<typeof blobVariantSchema>;

export const mediaDerivativeViewSchema = z.strictObject({
  id: idSchema,
  sourceArtifactId: idSchema,
  derivativeKind: mediaDerivativeKindSchema,
  status: mediaDerivativeStatusSchema,
  blobDigest: sha256Schema.nullable(),
  mediaType: z.string().max(200).nullable(),
  width: nonNegIntSchema.nullable(),
  height: nonNegIntSchema.nullable(),
  bytes: nonNegIntSchema.nullable(),
  url: z.string().max(500).nullable(),
  errorSummary: z.string().max(500).nullable(),
  attemptCount: nonNegIntSchema,
  updatedAt: z.iso.datetime(),
});
export type MediaDerivativeView = z.infer<typeof mediaDerivativeViewSchema>;

export const artifactDerivativesResponseSchema = z.strictObject({
  productionId: idSchema,
  artifactId: idSchema,
  originalDigest: sha256Schema,
  originalUrl: z.string().max(500),
  derivatives: z.array(mediaDerivativeViewSchema),
});
export type ArtifactDerivativesResponse = z.infer<typeof artifactDerivativesResponseSchema>;

// F44：资产引用追踪、删前影响预览与历史版本找回
export const ASSET_IMPACT_KINDS = ['character', 'look', 'place', 'prop', 'artifact'] as const;
export const assetImpactKindSchema = z.enum(ASSET_IMPACT_KINDS);
export type AssetImpactKind = z.infer<typeof assetImpactKindSchema>;

export const affectedShotSummarySchema = z.strictObject({
  shotId: idSchema,
  episodeId: idSchema,
  position: nonNegIntSchema,
  title: z.string().max(200),
});
export type AffectedShotSummary = z.infer<typeof affectedShotSummarySchema>;

export const affectedNodeSummarySchema = z.strictObject({
  canvasId: idSchema,
  nodeId: idSchema,
  title: z.string().max(200),
  slotRole: slotRoleSchema.nullable(),
  pinned: z.boolean(),
});
export type AffectedNodeSummary = z.infer<typeof affectedNodeSummarySchema>;

export const assetReferenceEntrySchema = z.strictObject({
  assetKind: assetImpactKindSchema,
  assetId: idSchema,
  label: z.string().max(200),
  referenceCount: nonNegIntSchema,
  usedByShots: z.array(affectedShotSummarySchema),
  usedByNodes: z.array(affectedNodeSummarySchema),
});
export type AssetReferenceEntry = z.infer<typeof assetReferenceEntrySchema>;

export const productionAssetReferencesResponseSchema = z.strictObject({
  productionId: idSchema,
  items: z.array(assetReferenceEntrySchema),
});
export type ProductionAssetReferencesResponse = z.infer<typeof productionAssetReferencesResponseSchema>;

export const assetImpactResponseSchema = z.strictObject({
  productionId: idSchema,
  assetKind: assetImpactKindSchema,
  assetId: idSchema,
  label: z.string().max(200),
  canDeleteWithoutForce: z.boolean(),
  affectedShots: z.array(affectedShotSummarySchema),
  affectedNodes: z.array(affectedNodeSummarySchema),
});
export type AssetImpactResponse = z.infer<typeof assetImpactResponseSchema>;

export const nodeVersionItemSchema = z.strictObject({
  artifactId: idSchema,
  rev: nonNegIntSchema,
  parentArtifactId: idSchema.nullable(),
  mediaKind: mediaKindSchema,
  mediaType: z.string().max(200),
  blobDigest: sha256Schema,
  originalUrl: z.string().max(500),
  thumbnailUrl: z.string().max(500).nullable(),
  proxyUrl: z.string().max(500).nullable(),
  isNodePrimary: z.boolean(),
  isShotPrimary: z.boolean(),
  createdAt: z.iso.datetime(),
});
export type NodeVersionItem = z.infer<typeof nodeVersionItemSchema>;

export const nodeVersionsResponseSchema = z.strictObject({
  productionId: idSchema,
  canvasId: idSchema,
  nodeId: idSchema,
  sourceShotId: idSchema.nullable(),
  pinned: z.boolean(),
  versions: z.array(nodeVersionItemSchema),
});
export type NodeVersionsResponse = z.infer<typeof nodeVersionsResponseSchema>;

export const restoreNodeVersionRequestSchema = z.strictObject({
  syncShotPrimary: z.boolean().default(false),
});
export type RestoreNodeVersionRequest = z.infer<typeof restoreNodeVersionRequestSchema>;

export const deletedCharacterSummarySchema = z.strictObject({
  id: idSchema,
  productionId: idSchema,
  name: z.string().max(200),
  description: z.string().max(4_000),
  deletedAt: z.iso.datetime(),
  variantCount: nonNegIntSchema,
});
export type DeletedCharacterSummary = z.infer<typeof deletedCharacterSummarySchema>;

export const deletedAssetsResponseSchema = z.strictObject({
  productionId: idSchema,
  characters: z.array(deletedCharacterSummarySchema),
});
export type DeletedAssetsResponse = z.infer<typeof deletedAssetsResponseSchema>;

// F45：供应商适配实态、限流/超时/错误分类与调度优先级（绝不暴露密钥或内部 costMicros）
export const VENDOR_ADAPTER_RUNTIME_MODES = ['live', 'mock', 'unconfigured'] as const;
export const vendorAdapterRuntimeModeSchema = z.enum(VENDOR_ADAPTER_RUNTIME_MODES);
export type VendorAdapterRuntimeMode = z.infer<typeof vendorAdapterRuntimeModeSchema>;

export const VENDOR_ERROR_CODES = [
  'rate_limited',
  'timeout',
  'upstream_down',
  'precheck_failed',
  'invalid_request',
  'auth_failed',
  'region_unavailable',
  'stale_revision',
  'invalid_reference',
  'job_failed',
] as const;
export const vendorErrorCodeSchema = z.enum(VENDOR_ERROR_CODES);
export type VendorErrorCode = z.infer<typeof vendorErrorCodeSchema>;

export const publicEngineStatusItemSchema = z.strictObject({
  engineId: z.string().min(1).max(128),
  mediaKind: mediaKindSchema,
  regions: z.array(regionCodeSchema).min(1),
  mode: vendorAdapterRuntimeModeSchema,
  fallbackPolicy: z.literal('fail_closed_no_cross_region'),
  limits: z.strictObject({
    maxConcurrent: z.int().min(1).max(100),
    rateLimitPerMinute: z.int().min(1).max(10_000),
    timeoutMs: z.int().min(1_000).max(600_000),
  }),
  note: z.string().max(300),
});
export type PublicEngineStatusItem = z.infer<typeof publicEngineStatusItemSchema>;

export const engineStatusResponseSchema = z.strictObject({
  region: regionCodeSchema,
  runtimeMode: z.enum(['local', 'production']),
  fallbackPolicy: z.literal('fail_closed_no_cross_region'),
  engines: z.array(publicEngineStatusItemSchema),
});
export type EngineStatusResponse = z.infer<typeof engineStatusResponseSchema>;
