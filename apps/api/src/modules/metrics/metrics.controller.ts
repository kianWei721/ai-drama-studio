import { Body, Controller, Get, Inject, Param, Post, Req } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { ReviewerAllowed, Studio } from '../../studio.module.ts';
import { MetricsService } from './metrics.service.ts';

@Controller('productions/:productionId')
export class MetricsController {
  constructor(
    @Inject(Studio) private readonly studio: Studio,
    @Inject(MetricsService) private readonly metrics: MetricsService,
  ) {}

  @Get('artifacts/reviews')
  async listArtifactReviews(
    @Req() request: FastifyRequest,
    @Param('productionId') productionId: string,
  ) {
    const scope = await this.studio.scope(request);
    return this.metrics.listArtifactReviews(scope, productionId);
  }

  @ReviewerAllowed()
  @Post('artifacts/:artifactId/review')
  async submitArtifactReview(
    @Req() request: FastifyRequest,
    @Param('productionId') productionId: string,
    @Param('artifactId') artifactId: string,
    @Body() body: unknown,
  ) {
    const { scope, principal } = await this.studio.resolveContext(request);
    const reviewedBy = principal.email ?? principal.displayName ?? null;
    return this.metrics.submitArtifactReview(scope, productionId, artifactId, body, reviewedBy);
  }

  @Get('metrics/shots')
  async getShotMetrics(
    @Req() request: FastifyRequest,
    @Param('productionId') productionId: string,
  ) {
    const scope = await this.studio.scope(request);
    return this.metrics.getShotMetrics(scope, productionId);
  }

  @Get('metrics/episodes')
  async getEpisodeMetrics(
    @Req() request: FastifyRequest,
    @Param('productionId') productionId: string,
  ) {
    const scope = await this.studio.scope(request);
    return this.metrics.getEpisodeMetrics(scope, productionId);
  }

  @Get('metrics/models')
  async getModelComparison(
    @Req() request: FastifyRequest,
    @Param('productionId') productionId: string,
  ) {
    const scope = await this.studio.scope(request);
    return this.metrics.getModelComparison(scope, productionId);
  }
}
