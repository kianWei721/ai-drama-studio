import { open } from 'node:fs/promises';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Body, Controller, Get, Inject, Module, Param, Patch, Post, Query, Req, Res, StreamableFile } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { and, eq, notInArray } from 'drizzle-orm';
import { z } from 'zod';
import {
  AssetRepository, CanvasRevConflictError, CanvasRunActiveError, StageRepository, blob, canvas, run, node as stageNode,
} from '@ai-drama-studio/db';
import {
  TERMINAL_RUN_STATUSES, canonicalParamsSchema, canvasCommandsRequestSchema, engineRefSchema,
} from '@ai-drama-studio/contracts';
import { GraphCommandValidationError } from '@ai-drama-studio/domain';
import { detectBlobMediaType } from '@ai-drama-studio/adapters-region';
import { liveScope } from '@ai-drama-studio/worker';
import { wireGraph, wireNode } from '../../serializers.ts';
import { apiError, found, parse, Studio } from '../../studio.module.ts';

const uploadImageSchema = z.strictObject({
  dataBase64: z.string().min(16).max(7_200_000),
});
const ALLOWED_UPLOAD_IMAGES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

const changesSchema = z.strictObject({
  canvasId: z.string().min(1), params: canonicalParamsSchema, engineRef: engineRefSchema.optional(), pinned: z.boolean().optional(),
});

@Controller('nodes')
class NodesController {
  constructor(@Inject(Studio) private readonly studio: Studio) {}

  @Get(':nodeId/artifacts')
  async history(@Req() request: FastifyRequest, @Param('nodeId') nodeId: string, @Query('canvasId') canvasId: string) {
    const scope = await this.studio.scope(request);
    if (!canvasId) apiError(400, 'invalid_request', '缺少画布编号');
    const db = this.studio.db;
    const [existing] = await db.select({ id: stageNode.id }).from(stageNode).where(and(liveScope(stageNode, scope),
      eq(stageNode.canvasId, canvasId), eq(stageNode.id, nodeId)));
    found(existing, '节点');
    const rows = await new AssetRepository(db, scope).listNodeArtifacts(canvasId, nodeId);
    const artifacts = rows.map(({ id, rev, blobDigest, mediaKind }) => ({ id, rev, blobDigest, mediaKind }));
    return { artifacts };
  }

  @Patch(':nodeId/params')
  async patch(@Req() request: FastifyRequest, @Param('nodeId') nodeId: string, @Body() body: unknown) {
    const input = parse(changesSchema, body);
    const scope = await this.studio.scope(request);
    return this.studio.transaction(async db => {
      const [stage] = await db.select({ id: canvas.id }).from(canvas)
        .where(and(liveScope(canvas, scope), eq(canvas.id, input.canvasId))).for('update');
      found(stage, '画布');
      const [active] = await db.select({ id: run.id }).from(run).where(and(liveScope(run, scope),
        eq(run.canvasId, input.canvasId), notInArray(run.status, [...TERMINAL_RUN_STATUSES]))).limit(1);
      if (active) apiError(409, 'run_active', '请等待当前执行完成后再修改节点');
      const repo = new StageRepository(db, scope);
      const graph = found(await repo.getCanvas(input.canvasId), '画布');
      const stored = found(graph.nodes.find(({ id }) => id === nodeId), '节点');
      const paramsChanged = !isDeepStrictEqual(input.params, stored.params);
      const engineChanged = input.engineRef !== undefined && !isDeepStrictEqual(input.engineRef, stored.engineRef);
      if (engineChanged) {
        const engines = this.studio.config.ports.vendorAdapterRegistry.list();
        const chosen = engines.find(({ engineId }) => engineId === input.engineRef?.engineId);
        const previous = engines.find(({ engineId }) => engineId === stored.engineRef?.engineId);
        if (!chosen || (previous && previous.mediaKind !== chosen.mediaKind)) {
          apiError(400, 'invalid_engine', '当前区域没有与节点媒体类型匹配的引擎');
        }
      }
      try {
        const node = await repo.updateNodeParams(input.canvasId, nodeId, {
          ...(paramsChanged && { params: input.params }),
          ...(engineChanged && input.engineRef && { engineRef: input.engineRef }),
          ...(input.pinned !== undefined && { pinned: input.pinned }),
        });
        return { node: wireNode(node) };
      } catch (error) {
        if (error instanceof Error && error.message === '已锁定节点禁止覆盖内容') apiError(409, 'pinned_node', error.message);
        if (error instanceof Error && error.message.endsWith('不存在')) apiError(404, 'not_found', error.message);
        if (error instanceof Error && error.message === '引擎与节点执行方式不匹配') apiError(400, 'invalid_engine', error.message);
        throw error;
      }
    });
  }
}

@Controller('blobs')
class BlobController {
  constructor(@Inject(Studio) private readonly studio: Studio) {}

  @Post('upload')
  async upload(@Req() request: FastifyRequest, @Body() body: unknown) {
    const { dataBase64 } = parse(uploadImageSchema, body);
    const scope = await this.studio.scope(request);
    const stripped = dataBase64.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/u, '').replace(/\s+/gu, '');
    if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(stripped) || stripped.length % 4 !== 0) {
      apiError(400, 'invalid_base64', '参考图 Base64 编码无效');
    }
    const raw = Buffer.from(stripped, 'base64');
    if (raw.byteLength === 0 || raw.byteLength > MAX_UPLOAD_BYTES) {
      apiError(413, 'payload_too_large', '参考图大小必须在 1 字节至 5 MB 之间');
    }
    const mediaType = detectBlobMediaType(raw);
    if (!ALLOWED_UPLOAD_IMAGES.has(mediaType)) {
      apiError(400, 'unsupported_media_type', '仅支持 PNG、JPEG 或 WebP 格式参考图');
    }
    const stored = await this.studio.config.blobStore.put(raw);
    const imported = await new AssetRepository(this.studio.db, scope).createImportedArtifact({
      digest: stored.digest,
      storageKey: stored.storageKey,
      mediaKind: 'image',
      mediaType,
    });
    return {
      artifactId: imported.id,
      digest: stored.digest,
      mediaType,
      bytes: stored.bytes,
      url: '/api/blobs/' + stored.digest,
    };
  }

  @Get(':digest')
  async get(@Req() request: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply, @Param('digest') digest: string) {
    if (!/^[0-9a-f]{64}$/.test(digest)) apiError(400, 'invalid_digest', 'Blob 摘要格式无效');
    const scope = await this.studio.scope(request);
    const [row] = await this.studio.db.select({ digest: blob.digest }).from(blob).where(and(liveScope(blob, scope), eq(blob.digest, digest)));
    if (!row || !(await this.studio.config.blobStore.exists(digest))) apiError(404, 'not_found', '产物文件不存在');
    const file = await open(resolve(this.studio.config.blobRoot, digest.slice(0, 2), digest), 'r');
    try {
      const { size } = await file.stat();
      const header = Buffer.alloc(Math.min(size, 1024));
      await file.read(header, 0, header.length, 0);
      const mediaType = detectBlobMediaType(header);
      reply.header('Accept-Ranges', 'bytes');
      reply.header('Cache-Control', 'private, no-cache');
      reply.header('X-Content-Type-Options', 'nosniff');
      if (mediaType === 'video/mp4') reply.header('Content-Disposition', 'inline; filename="output.mp4"');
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

@Controller('canvases')
class CanvasController {
  constructor(@Inject(Studio) private readonly studio: Studio) {}

  @Post(':canvasId/commands')
  async applyCommands(@Req() request: FastifyRequest, @Param('canvasId') canvasId: string, @Body() body: unknown) {
    const input = parse(canvasCommandsRequestSchema, body);
    const scope = await this.studio.scope(request);
    const engineMediaKindById = new Map(
      this.studio.config.ports.vendorAdapterRegistry.list().map((entry) => [entry.engineId, entry.mediaKind]),
    );
    const repo = new StageRepository(this.studio.db, scope);
    try {
      const result = await repo.applyCanvasCommands(canvasId, {
        expectedCanvasRev: input.expectedCanvasRev,
        dryRun: input.dryRun,
        commands: input.commands,
        engineMediaKindById,
      });
      if (result.dryRun) {
        return result;
      }
      const updated = found(await repo.getCanvas(canvasId), '画布');
      return {
        ...result,
        ...wireGraph(updated),
      };
    } catch (error) {
      if (error instanceof CanvasRevConflictError) {
        apiError(409, 'canvas_rev_conflict', error.message, false, { serverRev: error.serverRev });
      }
      if (error instanceof CanvasRunActiveError) {
        apiError(409, 'run_active', error.message, true);
      }
      if (error instanceof GraphCommandValidationError) {
        apiError(error.status, error.code, error.message);
      }
      if (error instanceof Error && error.message.endsWith('不存在')) {
        apiError(404, 'not_found', error.message);
      }
      throw error;
    }
  }
}

@Module({ controllers: [NodesController, CanvasController, BlobController] })
export class StageModule {}
