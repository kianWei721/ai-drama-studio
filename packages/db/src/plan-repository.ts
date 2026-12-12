import { and, asc, desc, eq, isNull } from 'drizzle-orm';
import { artifact, canvas, episode, node, production, shot, tenant } from './schema.ts';
import { required, scoped, ScopedRepository } from './repository-scope.ts';

export const LOCAL_TENANT_ID = '01J00000000000000000000001';

type NewShot = Omit<typeof shot.$inferInsert, 'tenantId' | 'region' | 'episodeId' | 'primaryArtifactId'
  | 'createdAt' | 'updatedAt' | 'deletedAt' | 'durationMs'> & (
  { durationMs: number; durationSeconds?: never } | { durationSeconds: number; durationMs?: never }
);

export class PlanRepository extends ScopedRepository {
  async createTenant(name: string) {
    const [row] = await this.db.insert(tenant).values({ ...this.scope, name }).returning();
    return required(row, '租户');
  }

  async upsertLocalTenant(name = '本地开发') {
    if (this.scope.tenantId !== LOCAL_TENANT_ID) throw new Error('当前上下文不是本地默认租户');
    const [row] = await this.db.insert(tenant).values({ ...this.scope, name })
      .onConflictDoNothing().returning();
    return row ?? required(await this.getTenant(), '本地租户');
  }

  async getTenant() {
    const [row] = await this.db.select().from(tenant).where(scoped(tenant, this.scope));
    return row;
  }

  async createProduction(title: string) {
    const [row] = await this.db.insert(production).values({ ...this.scope, title }).returning();
    return required(row, '作品');
  }

  async getProduction(id: string) {
    const [row] = await this.db.select().from(production)
      .where(and(scoped(production, this.scope), eq(production.id, id)));
    return row;
  }

  listProductions(limit = 50) {
    const capped = Math.max(1, Math.min(200, Math.trunc(limit)));
    return this.db.select().from(production)
      .where(scoped(production, this.scope))
      .orderBy(desc(production.createdAt))
      .limit(capped);
  }

  async createEpisode(
    input: Pick<typeof episode.$inferInsert, 'productionId' | 'title' | 'position' | 'targetDurationMs'> & {
      aspectRatio?: string;
    },
  ) {
    const [row] = await this.db.insert(episode).values({ ...input, ...this.scope }).returning();
    return required(row, '剧集');
  }

  async getEpisode(id: string) {
    const [row] = await this.db.select().from(episode).where(and(scoped(episode, this.scope), eq(episode.id, id)));
    return row;
  }

  listEpisodes(productionId: string) {
    return this.db.select().from(episode)
      .where(and(scoped(episode, this.scope), eq(episode.productionId, productionId))).orderBy(asc(episode.position));
  }

  async createShots(episodeId: string, shots: readonly NewShot[]) {
    if (shots.length === 0) return [];
    return this.db.insert(shot).values(shots.map(({ durationSeconds, ...fields }) => ({
      ...fields, ...this.scope, episodeId, durationMs: fields.durationMs ?? durationSeconds! * 1_000,
    }))).returning();
  }

  async getShot(id: string) {
    const [row] = await this.db.select().from(shot)
      .where(and(scoped(shot, this.scope), eq(shot.id, id)));
    return row;
  }

  async updateShot(
    id: string,
    input: Partial<Pick<typeof shot.$inferInsert, 'title' | 'script' | 'storyboard' | 'dialogue' | 'shotSize' | 'shotAngle' | 'durationMs'>>,
  ) {
    const [row] = await this.db.update(shot).set(input)
      .where(and(scoped(shot, this.scope), eq(shot.id, id))).returning();
    return row;
  }

  listShots(episodeId: string) {
    return this.db.select().from(shot)
      .where(and(scoped(shot, this.scope), eq(shot.episodeId, episodeId))).orderBy(asc(shot.position));
  }

  async setShotPrimaryArtifact(shotId: string, nodeId: string, artifactId: string | null) {
    return this.db.transaction(async (tx) => {
      if (artifactId === null) {
        const [row] = await tx.update(shot).set({ primaryArtifactId: null })
          .where(and(scoped(shot, this.scope), eq(shot.id, shotId))).returning();
        return required(row, '镜头');
      }
      const [match] = await tx.select({ id: artifact.id }).from(artifact)
        .innerJoin(node, and(eq(node.tenantId, artifact.tenantId), eq(node.region, artifact.region),
          eq(node.canvasId, artifact.canvasId), eq(node.id, artifact.nodeId)))
        .innerJoin(canvas, and(eq(node.canvasId, canvas.id), isNull(canvas.deletedAt)))
        .innerJoin(episode, and(eq(episode.productionId, canvas.productionId), scoped(episode, this.scope)))
        .innerJoin(shot, and(eq(shot.id, shotId), eq(shot.episodeId, episode.id), scoped(shot, this.scope)))
        .where(and(scoped(artifact, this.scope), eq(artifact.id, artifactId), eq(node.id, nodeId),
          isNull(node.deletedAt), eq(node.sourceShotId, shotId)));
      required(match, '镜头节点产物');
      const [row] = await tx.update(shot).set({ primaryArtifactId: artifactId })
        .where(and(scoped(shot, this.scope), eq(shot.id, shotId))).returning();
      return required(row, '镜头');
    });
  }
}
