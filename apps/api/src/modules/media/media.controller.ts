import {
  Body, Controller, Delete, Get, Inject, Param, Post, Put, Query, Req, Res,
} from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { mediaDerivativeKindSchema } from '@ai-drama-studio/contracts';
import { OwnerOnly, parse, Studio } from '../../studio.module.ts';
import { MediaService } from './media.service.ts';

const retryDerivativesBodySchema = z.strictObject({
  kinds: z.array(mediaDerivativeKindSchema).min(1).max(2).optional(),
}).optional();

@Controller('productions/:productionId')
export class MediaController {
  constructor(
    @Inject(Studio) private readonly studio: Studio,
    @Inject(MediaService) private readonly media: MediaService,
  ) {}

  @Post('uploads')
  async createUpload(
    @Req() request: FastifyRequest,
    @Param('productionId') productionId: string,
    @Body() body: unknown,
  ) {
    const { scope, principal } = await this.studio.resolveContext(request);
    return this.media.createUploadSession(scope, productionId, body, principal.email ?? principal.displayName ?? null);
  }

  @Get('uploads/:uploadId')
  async getUpload(
    @Req() request: FastifyRequest,
    @Param('productionId') productionId: string,
    @Param('uploadId') uploadId: string,
  ) {
    const scope = await this.studio.scope(request);
    return this.media.getUploadSession(scope, productionId, uploadId);
  }

  @Put('uploads/:uploadId/chunks/:chunkIndex')
  async uploadChunk(
    @Req() request: FastifyRequest,
    @Param('productionId') productionId: string,
    @Param('uploadId') uploadId: string,
    @Param('chunkIndex') rawChunkIndex: string,
    @Body() body: unknown,
  ) {
    const scope = await this.studio.scope(request);
    const chunkIndex = /^\d+$/.test(rawChunkIndex) ? Number(rawChunkIndex) : -1;
    return this.media.uploadChunk(scope, productionId, uploadId, chunkIndex, body);
  }

  @Post('uploads/:uploadId/complete')
  async completeUpload(
    @Req() request: FastifyRequest,
    @Param('productionId') productionId: string,
    @Param('uploadId') uploadId: string,
  ) {
    const scope = await this.studio.scope(request);
    return this.media.completeUploadSession(scope, productionId, uploadId);
  }

  @Delete('uploads/:uploadId')
  async abortUpload(
    @Req() request: FastifyRequest,
    @Param('productionId') productionId: string,
    @Param('uploadId') uploadId: string,
  ) {
    const scope = await this.studio.scope(request);
    return this.media.abortUploadSession(scope, productionId, uploadId);
  }

  @OwnerOnly()
  @Post('uploads/cleanup-expired')
  async cleanupExpired(
    @Req() request: FastifyRequest,
    @Param('productionId') productionId: string,
  ) {
    const scope = await this.studio.scope(request);
    return this.media.cleanupExpiredUploads(scope, productionId);
  }

  @Get('blobs/:digest')
  async getProductionBlob(
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
    @Param('productionId') productionId: string,
    @Param('digest') digest: string,
    @Query('variant') variant?: string,
  ) {
    const scope = await this.studio.scope(request);
    return this.media.serveProductionBlob(scope, productionId, digest, variant, request, reply);
  }

  @Get('artifacts/:artifactId/derivatives')
  async listDerivatives(
    @Req() request: FastifyRequest,
    @Param('productionId') productionId: string,
    @Param('artifactId') artifactId: string,
  ) {
    const scope = await this.studio.scope(request);
    return this.media.listArtifactDerivatives(scope, productionId, artifactId);
  }

  @Post('artifacts/:artifactId/derivatives/retry')
  async retryDerivatives(
    @Req() request: FastifyRequest,
    @Param('productionId') productionId: string,
    @Param('artifactId') artifactId: string,
    @Body() body: unknown,
  ) {
    const scope = await this.studio.scope(request);
    const parsed = body === undefined ? undefined : parse(retryDerivativesBodySchema, body);
    return this.media.retryArtifactDerivatives(scope, productionId, artifactId, parsed?.kinds);
  }
}
