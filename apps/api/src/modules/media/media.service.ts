import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { link, mkdir, open, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Inject, Injectable, StreamableFile } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { MediaRepository, UploadSessionStateError, artifact, blob } from '@ai-drama-studio/db';
import type { RepositoryScope, UploadSessionRow } from '@ai-drama-studio/db';
import { detectBlobMediaType } from '@ai-drama-studio/adapters-region';
import {
  artifactDerivativesResponseSchema, blobVariantSchema, cleanupExpiredUploadsResponseSchema,
  completeUploadResponseSchema, createUploadSessionRequestSchema, uploadChunkRequestSchema,
  uploadChunkResponseSchema, uploadSessionViewSchema,
} from '@ai-drama-studio/contracts';
import type {
  ArtifactDerivativesResponse, BlobVariant, CleanupExpiredUploadsResponse, CompleteUploadResponse,
  MediaDerivativeKind, MediaKind, UploadChunkResponse, UploadSessionView,
} from '@ai-drama-studio/contracts';
import { computeMissingChunkIndices, expectedChunkByteLength } from '@ai-drama-studio/domain';
import { deriveAndStoreArtifactMedia, derivativeKindsForMedia, liveScope } from '@ai-drama-studio/worker';
import { and, eq } from 'drizzle-orm';
import { apiError, found, parse, Studio } from '../../studio.module.ts';

const ALLOWED_MEDIA_BY_KIND: Readonly<Record<Exclude<MediaKind, 'text'>, ReadonlySet<string>>> = {
  image: new Set(['image/png', 'image/jpeg', 'image/webp']),
  video: new Set(['video/mp4']),
  audio: new Set(['audio/mp4', 'audio/wav', 'audio/mpeg']),
};

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function decodeStrictBase64(raw: string): Buffer {
  const stripped = raw.replace(/^data:[^;]+;base64,/u, '').replace(/\s+/gu, '');
  if (!stripped || !/^[A-Za-z0-9+/]*={0,2}$/u.test(stripped) || stripped.length % 4 !== 0) {
    apiError(400, 'invalid_base64', '分片 Base64 编码无效');
  }
  return Buffer.from(stripped, 'base64');
}

export function productionBlobUrl(productionId: string, digest: string, variant?: BlobVariant): string {
  const base = `/api/productions/${encodeURIComponent(productionId)}/blobs/${digest}`;
  return variant && variant !== 'original' ? `${base}?variant=${variant}` : base;
}

@Injectable()
export class MediaService {
  constructor(@Inject(Studio) private readonly studio: Studio) {}

  private stagingDir(sessionId: string): string {
    if (!/^[0-9A-Za-z_-]{1,64}$/.test(sessionId)) {
      apiError(400, 'invalid_upload_id', '上传会话编号无效');
    }
    return resolve(this.studio.config.blobRoot, '.uploads', sessionId);
  }

  private chunkPath(sessionId: string, chunkIndex: number): string {
    return join(this.stagingDir(sessionId), `part-${chunkIndex}`);
  }

  private toSessionView(row: UploadSessionRow): UploadSessionView {
    const received = [...row.receivedChunksJson].sort((a, b) => a - b);
    const missing = computeMissingChunkIndices(row.totalChunks, received);
    return uploadSessionViewSchema.parse({
      uploadId: row.id,
      productionId: row.productionId,
      filename: row.filename,
      mediaKind: row.mediaKind,
      declaredMediaType: row.declaredMediaType,
      totalBytes: row.totalBytes,
      chunkSize: row.chunkSize,
      totalChunks: row.totalChunks,
      expectedSha256: row.expectedSha256,
      status: row.status,
      receivedChunks: received,
      missingChunks: missing,
      artifactId: row.artifactId,
      blobDigest: row.blobDigest,
      url: row.blobDigest ? productionBlobUrl(row.productionId, row.blobDigest) : null,
      expiresAt: row.expiresAt.toISOString(),
      createdAt: row.createdAt.toISOString(),
    });
  }

  async createUploadSession(
    scope: RepositoryScope,
    productionId: string,
    body: unknown,
    createdBy: string | null,
  ): Promise<UploadSessionView> {
    const input = parse(createUploadSessionRequestSchema, body);
    const allowedTypes = ALLOWED_MEDIA_BY_KIND[input.mediaKind];
    if (!allowedTypes.has(input.declaredMediaType)) {
      apiError(400, 'unsupported_media_type', `媒体类型 ${input.declaredMediaType} 与 ${input.mediaKind} 不匹配或不受支持`);
    }
    const totalChunks = Math.ceil(input.totalBytes / input.chunkSize);
    const expiresAt = new Date(Date.now() + input.ttlSeconds * 1_000);
    const repo = new MediaRepository(this.studio.db, scope);
    const session = found(await repo.createUploadSession({
      productionId,
      filename: input.filename,
      mediaKind: input.mediaKind,
      declaredMediaType: input.declaredMediaType,
      totalBytes: input.totalBytes,
      chunkSize: input.chunkSize,
      totalChunks,
      expectedSha256: input.expectedSha256,
      expiresAt,
      createdBy,
    }), '作品');
    await mkdir(this.stagingDir(session.id), { recursive: true });
    return this.toSessionView(session);
  }

  async getUploadSession(
    scope: RepositoryScope,
    productionId: string,
    uploadId: string,
  ): Promise<UploadSessionView> {
    const repo = new MediaRepository(this.studio.db, scope);
    const session = found(await repo.getUploadSession(productionId, uploadId), '上传会话');
    return this.toSessionView(session);
  }

  async uploadChunk(
    scope: RepositoryScope,
    productionId: string,
    uploadId: string,
    chunkIndex: number,
    body: unknown,
  ): Promise<UploadChunkResponse> {
    if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0) {
      apiError(400, 'invalid_chunk_index', '分片索引必须为非负整数');
    }
    const input = parse(uploadChunkRequestSchema, body);
    const repo = new MediaRepository(this.studio.db, scope);
    const session = found(await repo.getUploadSession(productionId, uploadId), '上传会话');

    if (session.status !== 'uploading') {
      apiError(409, 'upload_not_active', `上传会话已处于 ${session.status} 状态`);
    }
    if (session.expiresAt.getTime() <= Date.now()) {
      await repo.updateUploadSessionStatus(productionId, uploadId, 'expired');
      await rm(this.stagingDir(uploadId), { recursive: true, force: true }).catch(() => {});
      apiError(410, 'upload_expired', '分片上传会话已过期，请重新发起上传');
    }
    if (chunkIndex >= session.totalChunks) {
      apiError(400, 'invalid_chunk_index', `分片索引超出范围（0..${session.totalChunks - 1}）`);
    }

    const bytes = decodeStrictBase64(input.dataBase64);
    const expectedLen = expectedChunkByteLength(session.totalBytes, session.chunkSize, chunkIndex);
    if (bytes.byteLength !== expectedLen) {
      apiError(400, 'invalid_chunk_size', `分片 ${chunkIndex} 长度应为 ${expectedLen} 字节，实际 ${bytes.byteLength} 字节`);
    }
    const actualHash = sha256Hex(bytes);
    if (actualHash !== input.chunkSha256) {
      apiError(400, 'chunk_checksum_mismatch', `分片 ${chunkIndex} SHA-256 校验失败`);
    }

    const targetPath = this.chunkPath(uploadId, chunkIndex);
    await mkdir(this.stagingDir(uploadId), { recursive: true });
    const tmpPath = join(this.stagingDir(uploadId), `.part-${chunkIndex}-${randomUUID()}.tmp`);
    await writeFile(tmpPath, bytes, { flag: 'wx' });
    let diskDuplicate = false;
    try {
      // 使用原子 link 发布分片，绝不静默覆盖并发写入的同名分片。
      await link(tmpPath, targetPath);
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code !== 'EEXIST') throw error;
      const existingBytes = await readFile(targetPath);
      if (sha256Hex(existingBytes) !== actualHash) {
        apiError(409, 'chunk_conflict', `分片 ${chunkIndex} 已存在且内容不一致`);
      }
      diskDuplicate = true;
    } finally {
      await unlink(tmpPath).catch(() => {});
    }

    let recorded: Awaited<ReturnType<MediaRepository['recordReceivedChunk']>>;
    try {
      recorded = await repo.recordReceivedChunk(productionId, uploadId, chunkIndex);
    } catch (error) {
      if (error instanceof UploadSessionStateError) {
        await rm(this.stagingDir(uploadId), { recursive: true, force: true }).catch(() => {});
        apiError(error.status, error.code, error.message);
      }
      throw error;
    }
    const confirmed = found(recorded, '上传会话');
    const received = [...confirmed.session.receivedChunksJson].sort((a, b) => a - b);
    return uploadChunkResponseSchema.parse({
      uploadId,
      chunkIndex,
      duplicate: confirmed.duplicate || diskDuplicate,
      receivedChunks: received,
      missingChunks: computeMissingChunkIndices(confirmed.session.totalChunks, received),
    });
  }

  async completeUploadSession(
    scope: RepositoryScope,
    productionId: string,
    uploadId: string,
  ): Promise<CompleteUploadResponse> {
    const repo = new MediaRepository(this.studio.db, scope);
    const session = found(await repo.getUploadSession(productionId, uploadId), '上传会话');

    if (session.status === 'completed' && session.artifactId && session.blobDigest) {
      const [artRow] = await this.studio.db.select({ mediaType: artifact.mediaType }).from(artifact)
        .where(and(liveScope(artifact, scope), eq(artifact.id, session.artifactId)));
      const derivatives = await repo.listArtifactDerivatives(productionId, session.artifactId);
      const hasThumb = derivatives.some((d) => d.derivativeKind === 'thumbnail_image' && d.status === 'ready');
      const hasProxy = derivatives.some((d) => d.derivativeKind === 'proxy_video' && d.status === 'ready');
      return completeUploadResponseSchema.parse({
        uploadId: session.id,
        artifactId: session.artifactId,
        digest: session.blobDigest,
        mediaKind: session.mediaKind,
        mediaType: artRow?.mediaType ?? session.declaredMediaType,
        bytes: session.totalBytes,
        url: productionBlobUrl(productionId, session.blobDigest),
        thumbnailUrl: hasThumb ? productionBlobUrl(productionId, session.blobDigest, 'thumbnail') : null,
        proxyUrl: hasProxy ? productionBlobUrl(productionId, session.blobDigest, 'proxy') : null,
      });
    }

    if (session.status !== 'uploading') {
      apiError(409, 'upload_not_active', `上传会话已处于 ${session.status} 状态`);
    }
    if (session.expiresAt.getTime() <= Date.now()) {
      await repo.updateUploadSessionStatus(productionId, uploadId, 'expired');
      await rm(this.stagingDir(uploadId), { recursive: true, force: true }).catch(() => {});
      apiError(410, 'upload_expired', '分片上传会话已过期，请重新发起上传');
    }

    const missing = computeMissingChunkIndices(session.totalChunks, session.receivedChunksJson);
    if (missing.length > 0) {
      apiError(400, 'incomplete_upload', `仍有 ${missing.length} 个分片未上传`, false, { missingChunks: missing });
    }

    // 流式顺序拼装分片至临时文件，边写边计算 SHA-256 与嗅探前 1 KiB 魔数，避免 512 MiB 文件整份入堆内存。
    const assembledPath = join(this.stagingDir(uploadId), `.assembled-${randomUUID()}.tmp`);
    const hash = createHash('sha256');
    const headChunks: Buffer[] = [];
    let headLen = 0;
    let totalLen = 0;
    try {
      const out = createWriteStream(assembledPath, { flags: 'wx' });
      try {
        for (let i = 0; i < session.totalChunks; i += 1) {
          const partPath = this.chunkPath(uploadId, i);
          let hasPart = false;
          try {
            for await (const chunk of createReadStream(partPath)) {
              hasPart = true;
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              hash.update(buf);
              totalLen += buf.byteLength;
              if (headLen < 1024) {
                const take = Math.min(1024 - headLen, buf.byteLength);
                headChunks.push(buf.subarray(0, take));
                headLen += take;
              }
              if (!out.write(buf)) {
                await new Promise<void>((resolveWrite, rejectWrite) => {
                  out.once('drain', resolveWrite);
                  out.once('error', rejectWrite);
                });
              }
            }
          } catch (error) {
            if ((error as { code?: string } | null)?.code === 'ENOENT') {
              apiError(400, 'incomplete_upload', `分片 ${i} 文件缺失，请重新上传该分片`, false, { missingChunks: [i] });
            }
            throw error;
          }
          if (!hasPart) {
            apiError(400, 'incomplete_upload', `分片 ${i} 内容为空，请重新上传该分片`, false, { missingChunks: [i] });
          }
        }
        await new Promise<void>((resolveEnd, rejectEnd) => {
          out.once('finish', resolveEnd);
          out.once('error', rejectEnd);
          out.end();
        });
      } catch (error) {
        out.destroy();
        throw error;
      }

      if (totalLen !== session.totalBytes) {
        apiError(400, 'checksum_mismatch', `合并后文件总大小 ${totalLen} 与声明 ${session.totalBytes} 不一致`);
      }
      const actualDigest = hash.digest('hex');
      if (actualDigest !== session.expectedSha256) {
        apiError(400, 'checksum_mismatch', '合并后整文件 SHA-256 与预期摘要不一致');
      }

      const sniffedType = detectBlobMediaType(Buffer.concat(headChunks, headLen));
      const allowed = session.mediaKind === 'text' ? null : ALLOWED_MEDIA_BY_KIND[session.mediaKind];
      if (!allowed || !allowed.has(sniffedType)) {
        apiError(400, 'unsupported_media_type', `文件真实魔数类型 ${sniffedType} 不符合声明类型 ${session.mediaKind}`);
      }

      const stored = this.studio.config.blobStore.putFile
        ? await this.studio.config.blobStore.putFile(assembledPath)
        : await this.studio.config.blobStore.put(await readFile(assembledPath));

      let completed: Awaited<ReturnType<MediaRepository['completeUploadSession']>>;
      try {
        completed = await repo.completeUploadSession({
          productionId,
          uploadId,
          digest: stored.digest,
          storageKey: stored.storageKey,
          mediaKind: session.mediaKind,
          mediaType: sniffedType,
        });
      } catch (error) {
        if (error instanceof UploadSessionStateError) {
          await rm(this.stagingDir(uploadId), { recursive: true, force: true }).catch(() => {});
          apiError(error.status, error.code, error.message);
        }
        throw error;
      }
      const finalized = found(completed, '上传会话');

      await rm(this.stagingDir(uploadId), { recursive: true, force: true }).catch(() => {});

      // F43：尽力派生缩略图/预览代理，失败记录在 media_derivative 供重试，不阻断上传完成。
      const derived = await deriveAndStoreArtifactMedia({
        db: this.studio.db,
        scope,
        productionId,
        artifactId: finalized.artifactId,
        blobDigest: stored.digest,
        mediaKind: session.mediaKind,
        mediaType: sniffedType,
        blobStore: this.studio.config.blobStore,
      }).catch(() => []);

      const hasThumb = derived.some((d) => d.derivativeKind === 'thumbnail_image' && d.status === 'ready');
      const hasProxy = derived.some((d) => d.derivativeKind === 'proxy_video' && d.status === 'ready');

      return completeUploadResponseSchema.parse({
        uploadId: finalized.session.id,
        artifactId: finalized.artifactId,
        digest: stored.digest,
        mediaKind: session.mediaKind,
        mediaType: sniffedType,
        bytes: stored.bytes,
        url: productionBlobUrl(productionId, stored.digest),
        thumbnailUrl: hasThumb ? productionBlobUrl(productionId, stored.digest, 'thumbnail') : null,
        proxyUrl: hasProxy ? productionBlobUrl(productionId, stored.digest, 'proxy') : null,
      });
    } finally {
      await unlink(assembledPath).catch(() => {});
    }
  }

  async abortUploadSession(
    scope: RepositoryScope,
    productionId: string,
    uploadId: string,
  ): Promise<{ aborted: true; uploadId: string }> {
    const repo = new MediaRepository(this.studio.db, scope);
    const session = found(await repo.getUploadSession(productionId, uploadId), '上传会话');
    if (session.status === 'uploading') {
      await repo.updateUploadSessionStatus(productionId, uploadId, 'aborted');
    }
    await rm(this.stagingDir(uploadId), { recursive: true, force: true }).catch(() => {});
    return { aborted: true, uploadId };
  }

  async cleanupExpiredUploads(
    scope: RepositoryScope,
    productionId: string,
  ): Promise<CleanupExpiredUploadsResponse> {
    const repo = new MediaRepository(this.studio.db, scope);
    if (!(await repo.productionExists(productionId))) found(null, '作品');
    const expired = await repo.expireStaleUploadSessions(productionId);
    for (const item of expired) {
      await rm(this.stagingDir(item.id), { recursive: true, force: true }).catch(() => {});
    }
    return cleanupExpiredUploadsResponseSchema.parse({
      productionId,
      expiredCount: expired.length,
      cleanedSessionIds: expired.map((e) => e.id),
    });
  }

  async listArtifactDerivatives(
    scope: RepositoryScope,
    productionId: string,
    artifactId: string,
  ): Promise<ArtifactDerivativesResponse> {
    const repo = new MediaRepository(this.studio.db, scope);
    const art = found(await repo.getArtifactInProduction(productionId, artifactId), '产物');
    const rows = await repo.listArtifactDerivatives(productionId, art.id);
    return artifactDerivativesResponseSchema.parse({
      productionId,
      artifactId: art.id,
      originalDigest: art.blobDigest,
      originalUrl: productionBlobUrl(productionId, art.blobDigest),
      derivatives: rows.map((row) => ({
        id: row.id,
        sourceArtifactId: row.sourceArtifactId,
        derivativeKind: row.derivativeKind,
        status: row.status,
        blobDigest: row.blobDigest,
        mediaType: row.mediaType,
        width: row.width,
        height: row.height,
        bytes: row.bytes,
        url: row.status === 'ready'
          ? productionBlobUrl(productionId, art.blobDigest, row.derivativeKind === 'thumbnail_image' ? 'thumbnail' : 'proxy')
          : null,
        errorSummary: row.errorSummary,
        attemptCount: row.attemptCount,
        updatedAt: row.updatedAt.toISOString(),
      })),
    });
  }

  async retryArtifactDerivatives(
    scope: RepositoryScope,
    productionId: string,
    artifactId: string,
    kinds?: readonly MediaDerivativeKind[],
  ): Promise<ArtifactDerivativesResponse> {
    const repo = new MediaRepository(this.studio.db, scope);
    const art = found(await repo.getArtifactInProduction(productionId, artifactId), '产物');
    const supported = new Set(derivativeKindsForMedia(art.mediaKind));
    if (kinds?.length) {
      const unsupported = kinds.filter((k) => !supported.has(k));
      if (unsupported.length) {
        apiError(400, 'invalid_request', `产物媒体类型 ${art.mediaKind} 不支持派生 ${unsupported.join(', ')}`);
      }
    }
    await deriveAndStoreArtifactMedia({
      db: this.studio.db,
      scope,
      productionId,
      artifactId: art.id,
      blobDigest: art.blobDigest,
      mediaKind: art.mediaKind,
      mediaType: art.mediaType,
      blobStore: this.studio.config.blobStore,
      ...(kinds?.length ? { kinds } : {}),
    });
    return this.listArtifactDerivatives(scope, productionId, artifactId);
  }

  /**
   * 作品级资源鉴权与流式返回（F42/F43 & 决策 6A：跨作品或跨租户统一返回 404 not_found）。
   */
  async serveProductionBlob(
    scope: RepositoryScope,
    productionId: string,
    digest: string,
    rawVariant: unknown,
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<StreamableFile> {
    if (!/^[0-9a-f]{64}$/.test(digest)) apiError(400, 'invalid_digest', 'Blob 摘要格式无效');
    const variant: BlobVariant = rawVariant === undefined || rawVariant === ''
      ? 'original'
      : parse(blobVariantSchema, rawVariant);

    const repo = new MediaRepository(this.studio.db, scope);
    const allowed = await repo.hasProductionBlobAccess(productionId, digest);
    if (!allowed) apiError(404, 'not_found', '产物文件不存在');

    let targetDigest = digest;
    let servedVariant: BlobVariant = 'original';
    if (variant === 'thumbnail' || variant === 'proxy') {
      const kind: MediaDerivativeKind = variant === 'thumbnail' ? 'thumbnail_image' : 'proxy_video';
      const derived = await repo.findReadyDerivativeDigest(productionId, digest, kind);
      if (derived && await this.studio.config.blobStore.exists(derived.blobDigest)) {
        targetDigest = derived.blobDigest;
        servedVariant = variant;
      }
    }

    const [row] = await this.studio.db.select({ digest: blob.digest }).from(blob)
      .where(and(liveScope(blob, scope), eq(blob.digest, targetDigest)));
    if (!row || !(await this.studio.config.blobStore.exists(targetDigest))) {
      apiError(404, 'not_found', '产物文件不存在');
    }

    const file = await open(resolve(this.studio.config.blobRoot, targetDigest.slice(0, 2), targetDigest), 'r');
    try {
      const { size } = await file.stat();
      const header = Buffer.alloc(Math.min(size, 1024));
      await file.read(header, 0, header.length, 0);
      const mediaType = detectBlobMediaType(header);
      reply.header('Accept-Ranges', 'bytes');
      reply.header('Cache-Control', 'private, no-cache');
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.header('X-Media-Variant', servedVariant);
      if (mediaType === 'video/mp4') reply.header('Content-Disposition', 'inline; filename="output.mp4"');
      if (mediaType === 'audio/mp4') reply.header('Content-Disposition', 'inline; filename="output.m4a"');
      if (mediaType === 'application/xml' || mediaType === 'application/x-subrip') {
        const filename = mediaType === 'application/xml' ? 'output.fcpxml' : 'output.srt';
        reply.header('Content-Disposition', 'attachment; filename="' + filename + '"');
      }
      if (!request.headers.range) {
        return new StreamableFile(file.createReadStream({ start: 0 }), { type: mediaType, length: size });
      }
      const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range);
      const start = range?.[1] ? Number(range[1]) : Math.max(0, size - Number(range?.[2]));
      const end = range?.[1] && range[2] ? Math.min(size - 1, Number(range[2])) : size - 1;
      if (!range || !(range[1] || range[2]) || !Number.isSafeInteger(start) || start > end) {
        reply.header('Content-Range', 'bytes */' + size);
        apiError(416, 'invalid_range', '文件字节范围无效');
      }
      reply.code(206).header('Content-Range', 'bytes ' + start + '-' + end + '/' + size);
      return new StreamableFile(file.createReadStream({ start, end }), { type: mediaType, length: end - start + 1 });
    } catch (error) {
      await file.close();
      throw error;
    }
  }
}
