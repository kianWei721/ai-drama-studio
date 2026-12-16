import { Inject, Injectable } from '@nestjs/common';
import { ArtifactReviewValidationError, MetricsRepository } from '@ai-drama-studio/db';
import type { RepositoryScope } from '@ai-drama-studio/db';
import {
  artifactReviewViewSchema, productionArtifactReviewsResponseSchema,
  productionEpisodeMetricsResponseSchema, productionModelComparisonResponseSchema,
  productionShotMetricsResponseSchema, submitArtifactReviewRequestSchema,
} from '@ai-drama-studio/contracts';
import type {
  ArtifactReviewView, Currency, ProductionArtifactReviewsResponse,
  ProductionEpisodeMetricsResponse, ProductionModelComparisonResponse,
  ProductionShotMetricsResponse,
} from '@ai-drama-studio/contracts';
import {
  computeEpisodeMetrics, computeModelComparison, computeShotMetrics,
} from '@ai-drama-studio/domain';
import { apiError, found, parse, Studio } from '../../studio.module.ts';

@Injectable()
export class MetricsService {
  constructor(@Inject(Studio) private readonly studio: Studio) {}

  private defaultCurrency(): Currency {
    return this.studio.config.ports.vendorAdapterRegistry.list()[0]?.pricing.currency ?? 'CNY';
  }

  async listArtifactReviews(
    scope: RepositoryScope,
    productionId: string,
  ): Promise<ProductionArtifactReviewsResponse> {
    const repo = new MetricsRepository(this.studio.db, scope);
    const data = found(await repo.listProductionArtifactsWithReviews(productionId), '作品');
    return productionArtifactReviewsResponseSchema.parse(data);
  }

  async submitArtifactReview(
    scope: RepositoryScope,
    productionId: string,
    artifactId: string,
    body: unknown,
    reviewedBy: string | null,
  ): Promise<ArtifactReviewView> {
    const input = parse(submitArtifactReviewRequestSchema, body);
    const repo = new MetricsRepository(this.studio.db, scope);
    try {
      const updated = await repo.submitArtifactReview({
        productionId,
        artifactId,
        decision: input.decision,
        reworkReason: input.reworkReason ?? null,
        reworkNote: input.reworkNote,
        supersededByArtifactId: input.supersededByArtifactId ?? null,
        reviewedBy,
      });
      return artifactReviewViewSchema.parse(found(updated, '产物'));
    } catch (error) {
      if (error instanceof ArtifactReviewValidationError) {
        apiError(400, 'invalid_review', error.message);
      }
      throw error;
    }
  }

  async getShotMetrics(
    scope: RepositoryScope,
    productionId: string,
  ): Promise<ProductionShotMetricsResponse> {
    const repo = new MetricsRepository(this.studio.db, scope);
    const facts = found(await repo.loadProductionMetricFacts(productionId), '作品');
    const shots = computeShotMetrics({
      shots: facts.shots,
      tasks: facts.tasks,
      artifacts: facts.artifacts,
      ledgerEntries: facts.ledgerEntries,
    });
    return productionShotMetricsResponseSchema.parse({ productionId, shots });
  }

  async getEpisodeMetrics(
    scope: RepositoryScope,
    productionId: string,
  ): Promise<ProductionEpisodeMetricsResponse> {
    const repo = new MetricsRepository(this.studio.db, scope);
    const facts = found(await repo.loadProductionMetricFacts(productionId), '作品');
    const episodes = computeEpisodeMetrics({
      episodes: facts.episodes,
      shots: facts.shots,
      tasks: facts.tasks,
      artifacts: facts.artifacts,
      ledgerEntries: facts.ledgerEntries,
    });
    return productionEpisodeMetricsResponseSchema.parse({ productionId, episodes });
  }

  async getModelComparison(
    scope: RepositoryScope,
    productionId: string,
  ): Promise<ProductionModelComparisonResponse> {
    const repo = new MetricsRepository(this.studio.db, scope);
    const facts = found(await repo.loadProductionMetricFacts(productionId), '作品');
    const groups = computeModelComparison({
      tasks: facts.tasks,
      artifacts: facts.artifacts,
      ledgerEntries: facts.ledgerEntries,
      defaultCurrency: this.defaultCurrency(),
    });
    return productionModelComparisonResponseSchema.parse({
      productionId,
      descriptiveOnly: true,
      groups,
    });
  }
}
