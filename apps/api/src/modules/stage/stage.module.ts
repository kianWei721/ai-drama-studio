import { isDeepStrictEqual } from 'node:util';
import { Body, Controller, Get, Inject, Module, Param, Patch, Post, Query, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { and, eq, notInArray } from 'drizzle-orm';
import { z } from 'zod';
import {
  AssetRepository, CanvasRevConflictError, CanvasRunActiveError, PlanRepository, StageRepository, canvas, run, node as stageNode,
} from '@ai-drama-studio/db';
import {
  TERMINAL_RUN_STATUSES, canonicalParamsSchema, canvasCommandsRequestSchema, engineRefSchema,
} from '@ai-drama-studio/contracts';
import { GraphCommandValidationError } from '@ai-drama-studio/domain';
import { detectBlobMediaType } from '@ai-drama-studio/adapters-region';
import { deriveAndStoreArtifactMedia, liveScope } from '@ai-drama-studio/worker';
import { wireGraph, wireNode } from '../../serializers.ts';
import { apiError, found, parse, Studio } from '../../studio.module.ts';
import { MediaModule } from '../media/media.module.ts';
import { MediaService, productionBlobUrl } from '../media/media.service.ts';

const uploadImageSchema = z.strictObject({
  productionId: z.string().trim().min(1).max(64),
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
      const [stage] = await db.select({ id: canvas.id, productionId: canvas.productionId }).from(canvas)
        .where(and(liveScope(canvas, scope), eq(canvas.id, input.canvasId))).for('update');
      const lockedStage = found(stage, '画布');
      const [active] = await db.select({ id: run.id }).from(run).where(and(liveScope(run, scope),
        eq(run.canvasId, input.canvasId), notInArray(run.status, [...TERMINAL_RUN_STATUSES]))).limit(1);
      if (active) apiError(409, 'run_active', '请等待当前执行完成后再修改节点');
      if (input.params.referenceArtifactIds?.length) {
        const refRows = await new AssetRepository(db, scope).listArtifactsForProductionByIds(
          lockedStage.productionId,
          input.params.referenceArtifactIds,
        );
        if (
          refRows.length !== new Set(input.params.referenceArtifactIds).size
          || refRows.some((item) => item.mediaKind !== 'image')
        ) {
          apiError(400, 'invalid_reference', '参考图必须属于当前作品且为图像产物');
        }
      }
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
  constructor(
    @Inject(Studio) private readonly studio: Studio,
    @Inject(MediaService) private readonly media: MediaService,
  ) {}

  @Post('upload')
  async upload(@Req() request: FastifyRequest, @Body() body: unknown) {
    const { productionId, dataBase64 } = parse(uploadImageSchema, body);
    const scope = await this.studio.scope(request);
    found(await new PlanRepository(this.studio.db, scope).getProduction(productionId), '作品');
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
      productionId,
      digest: stored.digest,
      storageKey: stored.storageKey,
      mediaKind: 'image',
      mediaType,
    });
    await deriveAndStoreArtifactMedia({
      db: this.studio.db,
      scope,
      productionId,
      artifactId: imported.id,
      blobDigest: stored.digest,
      mediaKind: 'image',
      mediaType,
      blobStore: this.studio.config.blobStore,
    }).catch(() => {});
    return {
      artifactId: imported.id,
      digest: stored.digest,
      mediaType,
      bytes: stored.bytes,
      url: productionBlobUrl(productionId, stored.digest),
    };
  }

  @Get(':digest')
  async get(
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
    @Param('digest') digest: string,
    @Query('productionId') productionId?: string,
    @Query('variant') variant?: string,
  ) {
    if (!productionId?.trim()) {
      apiError(400, 'missing_production_id', '请提供 productionId 参数或改用 /api/productions/:productionId/blobs/:digest');
    }
    const scope = await this.studio.scope(request);
    return this.media.serveProductionBlob(scope, productionId.trim(), digest, variant, request, reply);
  }
}

@Controller('canvases')
class CanvasController {
  constructor(@Inject(Studio) private readonly studio: Studio) {}

  @Post(':canvasId/commands')
  async applyCommands(@Req() request: FastifyRequest, @Param('canvasId') canvasId: string, @Body() body: unknown) {
    const input = parse(canvasCommandsRequestSchema, body);
    const scope = await this.studio.scope(request);
    const [stageRow] = await this.studio.db.select({ productionId: canvas.productionId }).from(canvas)
      .where(and(liveScope(canvas, scope), eq(canvas.id, canvasId)));
    const { productionId } = found(stageRow, '画布');
    const referencedArtifactIds = [...new Set(input.commands.flatMap((cmd) => {
      if ((cmd.type === 'create_node' || cmd.type === 'update_node') && cmd.params?.referenceArtifactIds?.length) {
        return cmd.params.referenceArtifactIds;
      }
      return [];
    }))];
    if (referencedArtifactIds.length) {
      const ownedRefs = await new AssetRepository(this.studio.db, scope)
        .listArtifactsForProductionByIds(productionId, referencedArtifactIds);
      if (ownedRefs.length !== referencedArtifactIds.length || ownedRefs.some((item) => item.mediaKind !== 'image')) {
        apiError(400, 'invalid_reference', '参考图必须属于当前作品且为图像产物（已拒绝跨作品或非法产物引用）');
      }
    }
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

@Module({ imports: [MediaModule], controllers: [NodesController, CanvasController, BlobController] })
export class StageModule {}
