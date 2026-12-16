import { and, desc, eq, inArray, lt, or, sql } from 'drizzle-orm';
import type {
  MediaDerivativeKind, MediaDerivativeStatus, MediaKind, ProductionBlobSourceKind,
  UploadSessionStatus,
} from '@ai-drama-studio/contracts';
import { required, scoped, ScopedRepository } from './repository-scope.ts';
import {
  artifact, blob, canvas, character, characterVariant, mediaDerivative, place, production,
  productionBlob, prop, uploadSession,
} from './schema.ts';

export type UploadSessionRow = typeof uploadSession.$inferSelect;
export type MediaDerivativeRow = typeof mediaDerivative.$inferSelect;

export class UploadSessionStateError extends Error {
  readonly code: 'upload_not_active' | 'upload_expired';
  readonly status: 409 | 410;

  constructor(code: 'upload_not_active' | 'upload_expired', status: 409 | 410, message: string) {
    super(message);
    this.name = 'UploadSessionStateError';
    this.code = code;
    this.status = status;
  }
}

export class MediaRepository extends ScopedRepository {
  async productionExists(productionId: string): Promise<boolean> {
    const [row] = await this.db.select({ id: production.id }).from(production)
      .where(and(scoped(production, this.scope), eq(production.id, productionId)));
    return Boolean(row);
  }

  async grantProductionBlob(
    productionId: string,
    blobDigest: string,
    sourceKind: ProductionBlobSourceKind,
  ): Promise<void> {
    await this.db.insert(productionBlob).values({
      ...this.scope,
      productionId,
      blobDigest,
      sourceKind,
    }).onConflictDoUpdate({
      target: [productionBlob.tenantId, productionBlob.region, productionBlob.productionId, productionBlob.blobDigest],
      set: { deletedAt: null, updatedAt: new Date() },
    });
  }

  /**
   * 校验某 digest 是否归属于指定作品（支持显式 production_blob 授权及兼容历史画布产物）。
   * 跨租户、跨区域或跨作品均返回 false（上层统一转 404 not_found）。
   */
  async hasProductionBlobAccess(productionId: string, digest: string): Promise<boolean> {
    const [granted] = await this.db.select({ digest: productionBlob.blobDigest }).from(productionBlob)
      .where(and(
        scoped(productionBlob, this.scope),
        eq(productionBlob.productionId, productionId),
        eq(productionBlob.blobDigest, digest),
      ))
      .limit(1);
    if (granted) return true;

    // 兼容 0007 迁移前已生成的历史产物（通过 canvas.productionId 或 artifact.productionId 归属）
    const [legacyDirect] = await this.db.select({ id: artifact.id }).from(artifact)
      .where(and(
        scoped(artifact, this.scope),
        eq(artifact.blobDigest, digest),
        eq(artifact.productionId, productionId),
      ))
      .limit(1);
    if (legacyDirect) return true;

    const [legacyCanvas] = await this.db.select({ id: artifact.id }).from(artifact)
      .innerJoin(canvas, and(
        scoped(canvas, this.scope),
        eq(canvas.id, artifact.canvasId),
        eq(canvas.productionId, productionId),
      ))
      .where(and(scoped(artifact, this.scope), eq(artifact.blobDigest, digest)))
      .limit(1);
    if (legacyCanvas) return true;

    // 兼容 0007 迁移前上传并绑定到角色变体/场景/道具的历史参考图（artifact.production_id IS NULL 且 canvas_id IS NULL）
    const legacyArtifacts = await this.db.select({ id: artifact.id }).from(artifact)
      .where(and(
        scoped(artifact, this.scope),
        eq(artifact.blobDigest, digest),
        sql`${artifact.productionId} is null`,
        sql`${artifact.canvasId} is null`,
      ));
    if (!legacyArtifacts.length) return false;
    const legacyIds = legacyArtifacts.map((a) => a.id);

    const legacyIdArraySql = sql`ARRAY[${sql.join(legacyIds.map((id) => sql`${id}`), sql`, `)}]::text[]`;

    const [legacyVariant] = await this.db.select({ id: characterVariant.id }).from(characterVariant)
      .innerJoin(character, and(
        scoped(character, this.scope),
        eq(character.id, characterVariant.characterId),
        eq(character.productionId, productionId),
      ))
      .where(and(
        scoped(characterVariant, this.scope),
        sql`${characterVariant.referenceArtifactIds} && ${legacyIdArraySql}`,
      ))
      .limit(1);
    if (legacyVariant) return true;

    const [legacyPlace] = await this.db.select({ id: place.id }).from(place)
      .where(and(
        scoped(place, this.scope),
        eq(place.productionId, productionId),
        sql`${place.referenceArtifactIds} && ${legacyIdArraySql}`,
      ))
      .limit(1);
    if (legacyPlace) return true;

    const [legacyProp] = await this.db.select({ id: prop.id }).from(prop)
      .where(and(
        scoped(prop, this.scope),
        eq(prop.productionId, productionId),
        sql`${prop.referenceArtifactIds} && ${legacyIdArraySql}`,
      ))
      .limit(1);
    return Boolean(legacyProp);
  }

  async createUploadSession(input: {
    productionId: string;
    filename: string;
    mediaKind: MediaKind;
    declaredMediaType: string;
    totalBytes: number;
    chunkSize: number;
    totalChunks: number;
    expectedSha256: string;
    expiresAt: Date;
    createdBy?: string | null;
  }): Promise<UploadSessionRow | null> {
    if (!(await this.productionExists(input.productionId))) return null;
    const [row] = await this.db.insert(uploadSession).values({
      ...this.scope,
      productionId: input.productionId,
      filename: input.filename,
      mediaKind: input.mediaKind,
      declaredMediaType: input.declaredMediaType,
      totalBytes: input.totalBytes,
      chunkSize: input.chunkSize,
      totalChunks: input.totalChunks,
      expectedSha256: input.expectedSha256,
      status: 'uploading',
      receivedChunksJson: [],
      expiresAt: input.expiresAt,
      createdBy: input.createdBy ?? null,
    }).returning();
    return required(row, '分片上传会话');
  }

  async getUploadSession(productionId: string, uploadId: string): Promise<UploadSessionRow | null> {
    const [row] = await this.db.select().from(uploadSession)
      .where(and(
        scoped(uploadSession, this.scope),
        eq(uploadSession.productionId, productionId),
        eq(uploadSession.id, uploadId),
      ));
    return row ?? null;
  }

  async recordReceivedChunk(
    productionId: string,
    uploadId: string,
    chunkIndex: number,
  ): Promise<{ session: UploadSessionRow; duplicate: boolean } | null> {
    return this.db.transaction(async (tx) => {
      const [row] = await tx.select().from(uploadSession)
        .where(and(
          scoped(uploadSession, this.scope),
          eq(uploadSession.productionId, productionId),
          eq(uploadSession.id, uploadId),
        ))
        .for('update');
      if (!row) return null;
      if (row.status !== 'uploading') {
        throw new UploadSessionStateError('upload_not_active', 409, `上传会话已处于 ${row.status} 状态`);
      }
      if (row.expiresAt.getTime() <= Date.now()) {
        await tx.update(uploadSession)
          .set({ status: 'expired', updatedAt: new Date() })
          .where(and(scoped(uploadSession, this.scope), eq(uploadSession.id, uploadId)));
        throw new UploadSessionStateError('upload_expired', 410, '分片上传会话已过期，请重新发起上传');
      }
      const existing = new Set(row.receivedChunksJson);
      const duplicate = existing.has(chunkIndex);
      if (duplicate) return { session: row, duplicate: true };
      existing.add(chunkIndex);
      const next = [...existing].sort((a, b) => a - b);
      const [updated] = await tx.update(uploadSession)
        .set({ receivedChunksJson: next, updatedAt: new Date() })
        .where(and(scoped(uploadSession, this.scope), eq(uploadSession.id, uploadId)))
        .returning();
      return { session: required(updated, '分片上传会话'), duplicate: false };
    });
  }

  async completeUploadSession(input: {
    productionId: string;
    uploadId: string;
    digest: string;
    storageKey: string;
    mediaKind: MediaKind;
    mediaType: string;
  }): Promise<{ session: UploadSessionRow; artifactId: string } | null> {
    return this.db.transaction(async (tx) => {
      const [row] = await tx.select().from(uploadSession)
        .where(and(
          scoped(uploadSession, this.scope),
          eq(uploadSession.productionId, input.productionId),
          eq(uploadSession.id, input.uploadId),
        ))
        .for('update');
      if (!row) return null;
      if (row.status === 'completed' && row.artifactId) {
        return { session: row, artifactId: row.artifactId };
      }
      if (row.status !== 'uploading') {
        throw new UploadSessionStateError('upload_not_active', 409, `上传会话已处于 ${row.status} 状态`);
      }
      if (row.expiresAt.getTime() <= Date.now()) {
        await tx.update(uploadSession)
          .set({ status: 'expired', updatedAt: new Date() })
          .where(and(scoped(uploadSession, this.scope), eq(uploadSession.id, row.id)));
        throw new UploadSessionStateError('upload_expired', 410, '分片上传会话已过期，请重新发起上传');
      }
      await tx.insert(blob).values({
        ...this.scope,
        digest: input.digest,
        storageKey: input.storageKey,
        refCount: 1,
      }).onConflictDoUpdate({
        target: [blob.tenantId, blob.region, blob.digest],
        set: { refCount: sql`${blob.refCount} + 1` },
      });
      await tx.insert(productionBlob).values({
        ...this.scope,
        productionId: input.productionId,
        blobDigest: input.digest,
        sourceKind: 'chunked_upload',
      }).onConflictDoUpdate({
        target: [productionBlob.tenantId, productionBlob.region, productionBlob.productionId, productionBlob.blobDigest],
        set: { deletedAt: null, updatedAt: new Date() },
      });
      const [insertedArt] = await tx.insert(artifact).values({
        ...this.scope,
        productionId: input.productionId,
        blobDigest: input.digest,
        mediaKind: input.mediaKind,
        mediaType: input.mediaType,
      }).returning();
      const art = required(insertedArt, '上传产物');
      const [updated] = await tx.update(uploadSession).set({
        status: 'completed',
        artifactId: art.id,
        blobDigest: input.digest,
        updatedAt: new Date(),
      }).where(and(scoped(uploadSession, this.scope), eq(uploadSession.id, row.id))).returning();
      return { session: required(updated, '分片上传会话'), artifactId: art.id };
    });
  }

  async updateUploadSessionStatus(
    productionId: string,
    uploadId: string,
    status: Exclude<UploadSessionStatus, 'completed'>,
  ): Promise<UploadSessionRow | null> {
    const [updated] = await this.db.update(uploadSession)
      .set({ status, updatedAt: new Date() })
      .where(and(
        scoped(uploadSession, this.scope),
        eq(uploadSession.productionId, productionId),
        eq(uploadSession.id, uploadId),
        eq(uploadSession.status, 'uploading'),
      ))
      .returning();
    return updated ?? null;
  }

  async expireStaleUploadSessions(productionId: string, now: Date = new Date()): Promise<UploadSessionRow[]> {
    return this.db.update(uploadSession)
      .set({ status: 'expired', updatedAt: now })
      .where(and(
        scoped(uploadSession, this.scope),
        eq(uploadSession.productionId, productionId),
        eq(uploadSession.status, 'uploading'),
        lt(uploadSession.expiresAt, now),
      ))
      .returning();
  }

  async getArtifactInProduction(productionId: string, artifactId: string) {
    const [art] = await this.db.select().from(artifact)
      .where(and(scoped(artifact, this.scope), eq(artifact.id, artifactId)));
    if (!art) return null;
    if (art.productionId === productionId) return art;
    if (art.canvasId) {
      const [c] = await this.db.select({ productionId: canvas.productionId }).from(canvas)
        .where(and(scoped(canvas, this.scope), eq(canvas.id, art.canvasId)));
      if (c?.productionId === productionId) return art;
    }
    return null;
  }

  async upsertMediaDerivative(input: {
    productionId: string;
    sourceArtifactId: string;
    derivativeKind: MediaDerivativeKind;
    status: MediaDerivativeStatus;
    blobDigest?: string | null;
    storageKey?: string | null;
    mediaType?: string | null;
    width?: number | null;
    height?: number | null;
    bytes?: number | null;
    errorSummary?: string | null;
  }): Promise<MediaDerivativeRow> {
    return this.db.transaction(async (tx) => {
      const isReady = input.status === 'ready';
      if (isReady && input.blobDigest && input.storageKey) {
        await tx.insert(blob).values({
          ...this.scope,
          digest: input.blobDigest,
          storageKey: input.storageKey,
          refCount: 1,
        }).onConflictDoUpdate({
          target: [blob.tenantId, blob.region, blob.digest],
          set: { refCount: sql`${blob.refCount} + 1` },
        });
        await tx.insert(productionBlob).values({
          ...this.scope,
          productionId: input.productionId,
          blobDigest: input.blobDigest,
          sourceKind: 'proxy',
        }).onConflictDoUpdate({
          target: [productionBlob.tenantId, productionBlob.region, productionBlob.productionId, productionBlob.blobDigest],
          set: { deletedAt: null, updatedAt: new Date() },
        });
      }

      const now = new Date();
      const [row] = await tx.insert(mediaDerivative).values({
        ...this.scope,
        productionId: input.productionId,
        sourceArtifactId: input.sourceArtifactId,
        derivativeKind: input.derivativeKind,
        status: input.status,
        blobDigest: isReady ? (input.blobDigest ?? null) : null,
        mediaType: isReady ? (input.mediaType ?? null) : null,
        width: isReady ? (input.width ?? null) : null,
        height: isReady ? (input.height ?? null) : null,
        bytes: isReady ? (input.bytes ?? null) : null,
        errorSummary: isReady ? null : (input.errorSummary ?? null),
        attemptCount: 1,
      }).onConflictDoUpdate({
        target: [
          mediaDerivative.tenantId,
          mediaDerivative.region,
          mediaDerivative.sourceArtifactId,
          mediaDerivative.derivativeKind,
        ],
        targetWhere: sql`${mediaDerivative.deletedAt} is null`,
        set: {
          status: input.status,
          blobDigest: isReady ? (input.blobDigest ?? null) : null,
          mediaType: isReady ? (input.mediaType ?? null) : null,
          width: isReady ? (input.width ?? null) : null,
          height: isReady ? (input.height ?? null) : null,
          bytes: isReady ? (input.bytes ?? null) : null,
          errorSummary: isReady ? null : (input.errorSummary ?? null),
          attemptCount: sql`${mediaDerivative.attemptCount} + 1`,
          updatedAt: now,
        },
      }).returning();
      return required(row, '派生媒体记录');
    });
  }

  async listArtifactDerivatives(productionId: string, sourceArtifactId: string): Promise<MediaDerivativeRow[]> {
    return this.db.select().from(mediaDerivative)
      .where(and(
        scoped(mediaDerivative, this.scope),
        eq(mediaDerivative.productionId, productionId),
        eq(mediaDerivative.sourceArtifactId, sourceArtifactId),
      ))
      .orderBy(desc(mediaDerivative.updatedAt));
  }

  async listReadyDerivativesForArtifacts(
    productionId: string,
    artifactIds: readonly string[],
  ): Promise<MediaDerivativeRow[]> {
    if (!artifactIds.length) return [];
    return this.db.select().from(mediaDerivative)
      .where(and(
        scoped(mediaDerivative, this.scope),
        eq(mediaDerivative.productionId, productionId),
        eq(mediaDerivative.status, 'ready'),
        inArray(mediaDerivative.sourceArtifactId, [...artifactIds]),
      ));
  }

  async findReadyDerivativeDigest(
    productionId: string,
    originalDigest: string,
    derivativeKind: MediaDerivativeKind,
  ): Promise<{ blobDigest: string; mediaType: string } | null> {
    const [row] = await this.db.select({
      blobDigest: mediaDerivative.blobDigest,
      mediaType: mediaDerivative.mediaType,
    }).from(mediaDerivative)
      .innerJoin(artifact, and(
        scoped(artifact, this.scope),
        eq(artifact.id, mediaDerivative.sourceArtifactId),
        eq(artifact.blobDigest, originalDigest),
      ))
      .where(and(
        scoped(mediaDerivative, this.scope),
        eq(mediaDerivative.productionId, productionId),
        eq(mediaDerivative.derivativeKind, derivativeKind),
        eq(mediaDerivative.status, 'ready'),
      ))
      .orderBy(desc(mediaDerivative.updatedAt))
      .limit(1);
    if (!row?.blobDigest || !row.mediaType) return null;
    return { blobDigest: row.blobDigest, mediaType: row.mediaType };
  }

  /**
   * 校验参考图列表均归属同一作品且为指定媒体类型（严防跨作品引用）。
   */
  async listArtifactsInProductionByIds(productionId: string, ids: readonly string[]) {
    if (!ids.length) return [];
    const uniqueIds = [...new Set(ids)];
    const rows = await this.db.select({
      art: artifact,
      canvasProdId: canvas.productionId,
    }).from(artifact)
      .leftJoin(canvas, and(scoped(canvas, this.scope), eq(canvas.id, artifact.canvasId)))
      .where(and(
        scoped(artifact, this.scope),
        inArray(artifact.id, uniqueIds),
        or(eq(artifact.productionId, productionId), eq(canvas.productionId, productionId)),
      ));
    return rows.map((r) => r.art);
  }
}
