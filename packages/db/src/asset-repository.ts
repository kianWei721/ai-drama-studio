import { and, asc, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import type { DirectorPresetId, MediaKind } from '@ai-drama-studio/contracts';
import {
  artifact, blob, character, characterVariant, look, place, prop, shotCast, shotCastItem,
} from './schema.ts';
import { required, scoped, ScopedRepository } from './repository-scope.ts';

export class AssetRepository extends ScopedRepository {
  async createCharacter(productionId: string, input: { name: string; description: string }) {
    const [row] = await this.db.insert(character).values({
      ...this.scope, productionId, name: input.name, description: input.description,
    }).returning();
    return required(row, '角色');
  }

  listCharacters(productionId: string) {
    return this.db.select().from(character)
      .where(and(scoped(character, this.scope), eq(character.productionId, productionId)))
      .orderBy(asc(character.createdAt));
  }

  async getCharacter(id: string) {
    const [row] = await this.db.select().from(character)
      .where(and(scoped(character, this.scope), eq(character.id, id)));
    return row;
  }

  async updateCharacter(id: string, input: { name?: string; description?: string }) {
    const [row] = await this.db.update(character).set(input)
      .where(and(scoped(character, this.scope), eq(character.id, id))).returning();
    return row;
  }

  async deleteCharacter(id: string) {
    const deletedAt = new Date();
    return this.db.transaction(async (tx) => {
      await tx.update(characterVariant).set({ deletedAt })
        .where(and(scoped(characterVariant, this.scope), eq(characterVariant.characterId, id)));
      const [row] = await tx.update(character).set({ deletedAt })
        .where(and(scoped(character, this.scope), eq(character.id, id))).returning();
      return row;
    });
  }

  async createCharacterVariant(
    characterId: string,
    input: { name: string; description: string; referenceArtifactIds: readonly string[] },
  ) {
    const [row] = await this.db.insert(characterVariant).values({
      ...this.scope,
      characterId,
      name: input.name,
      description: input.description,
      referenceArtifactIds: [...input.referenceArtifactIds],
    }).returning();
    return required(row, '角色变体');
  }

  listCharacterVariants(characterIds: readonly string[]) {
    if (characterIds.length === 0) return Promise.resolve([]);
    return this.db.select().from(characterVariant)
      .where(and(scoped(characterVariant, this.scope), inArray(characterVariant.characterId, [...characterIds])))
      .orderBy(asc(characterVariant.createdAt));
  }

  listVariantsByIds(variantIds: readonly string[]) {
    if (variantIds.length === 0) return Promise.resolve([]);
    return this.db.select().from(characterVariant)
      .where(and(scoped(characterVariant, this.scope), inArray(characterVariant.id, [...variantIds])));
  }

  async createLook(productionId: string, input: { name: string; description: string; palette: string; lighting: string }) {
    const [row] = await this.db.insert(look).values({ ...this.scope, productionId, ...input }).returning();
    return required(row, '风格');
  }

  listLooks(productionId: string) {
    return this.db.select().from(look)
      .where(and(scoped(look, this.scope), eq(look.productionId, productionId)))
      .orderBy(asc(look.createdAt));
  }

  async getLook(id: string) {
    const [row] = await this.db.select().from(look)
      .where(and(scoped(look, this.scope), eq(look.id, id)));
    return row;
  }

  async createPlace(productionId: string, input: { name: string; description: string; referenceArtifactIds: readonly string[] }) {
    const [row] = await this.db.insert(place).values({
      ...this.scope, productionId, name: input.name, description: input.description,
      referenceArtifactIds: [...input.referenceArtifactIds],
    }).returning();
    return required(row, '场景');
  }

  listPlaces(productionId: string) {
    return this.db.select().from(place)
      .where(and(scoped(place, this.scope), eq(place.productionId, productionId)))
      .orderBy(asc(place.createdAt));
  }

  async getPlace(id: string) {
    const [row] = await this.db.select().from(place)
      .where(and(scoped(place, this.scope), eq(place.id, id)));
    return row;
  }

  async createProp(productionId: string, input: { name: string; description: string; referenceArtifactIds: readonly string[] }) {
    const [row] = await this.db.insert(prop).values({
      ...this.scope, productionId, name: input.name, description: input.description,
      referenceArtifactIds: [...input.referenceArtifactIds],
    }).returning();
    return required(row, '道具');
  }

  listProps(productionId: string) {
    return this.db.select().from(prop)
      .where(and(scoped(prop, this.scope), eq(prop.productionId, productionId)))
      .orderBy(asc(prop.createdAt));
  }

  listPropsByIds(propIds: readonly string[]) {
    if (propIds.length === 0) return Promise.resolve([]);
    return this.db.select().from(prop)
      .where(and(scoped(prop, this.scope), inArray(prop.id, [...propIds])));
  }

  async createImportedArtifact(input: { digest: string; storageKey: string; mediaKind: MediaKind; mediaType: string }) {
    return this.db.transaction(async (tx) => {
      await tx.insert(blob).values({
        ...this.scope, digest: input.digest, storageKey: input.storageKey, refCount: 1,
      }).onConflictDoUpdate({
        target: [blob.tenantId, blob.region, blob.digest],
        set: { refCount: sql`${blob.refCount} + 1` },
      });
      const [row] = await tx.insert(artifact).values({
        ...this.scope,
        blobDigest: input.digest,
        mediaKind: input.mediaKind,
        mediaType: input.mediaType,
      }).returning();
      return required(row, '导入产物');
    });
  }

  async listArtifactsByIds(ids: readonly string[]) {
    if (ids.length === 0) return [];
    return this.db.select().from(artifact)
      .where(and(scoped(artifact, this.scope), inArray(artifact.id, [...ids])));
  }

  listNodeArtifacts(canvasId: string, nodeId: string) {
    return this.db.select().from(artifact)
      .where(and(
        scoped(artifact, this.scope),
        eq(artifact.canvasId, canvasId),
        eq(artifact.nodeId, nodeId),
        isNotNull(artifact.rev),
      ))
      .orderBy(desc(artifact.rev));
  }

  async saveShotCast(
    shotId: string,
    input: {
      variantIds: readonly string[];
      lookId: string | null;
      placeId: string | null;
      propIds: readonly string[];
      presetId: DirectorPresetId | null;
      promptDigest: string | null;
    },
  ) {
    return this.db.transaction(async (tx) => {
      await tx.insert(shotCast).values({
        ...this.scope,
        shotId,
        lookId: input.lookId,
        placeId: input.placeId,
        presetId: input.presetId,
        promptDigest: input.promptDigest,
      }).onConflictDoUpdate({
        target: [shotCast.tenantId, shotCast.region, shotCast.shotId],
        set: {
          lookId: input.lookId,
          placeId: input.placeId,
          presetId: input.presetId,
          promptDigest: input.promptDigest,
          deletedAt: null,
        },
      });
      await tx.delete(shotCastItem)
        .where(and(eq(shotCastItem.tenantId, this.scope.tenantId), eq(shotCastItem.region, this.scope.region), eq(shotCastItem.shotId, shotId)));
      const items: (typeof shotCastItem.$inferInsert)[] = [
        ...[...new Set(input.variantIds)].map((assetId, position) => ({
          ...this.scope, shotId, assetKind: 'character_variant', assetId, position,
        })),
        ...[...new Set(input.propIds)].map((assetId, position) => ({
          ...this.scope, shotId, assetKind: 'prop', assetId, position,
        })),
      ];
      if (items.length) await tx.insert(shotCastItem).values(items);
    });
  }

  async listShotCasts(shotIds: readonly string[]) {
    if (!shotIds.length) return [];
    const casts = await this.db.select().from(shotCast)
      .where(and(scoped(shotCast, this.scope), inArray(shotCast.shotId, [...shotIds])));
    if (!casts.length) return [];
    const items = await this.db.select().from(shotCastItem)
      .where(and(scoped(shotCastItem, this.scope), inArray(shotCastItem.shotId, casts.map((c) => c.shotId))))
      .orderBy(asc(shotCastItem.position));
    const itemsByShot = new Map<string, typeof items>();
    for (const item of items) {
      const list = itemsByShot.get(item.shotId) ?? [];
      list.push(item);
      itemsByShot.set(item.shotId, list);
    }
    return casts.map((c) => {
      const list = itemsByShot.get(c.shotId) ?? [];
      return {
        shotId: c.shotId,
        variantIds: list.filter((i) => i.assetKind === 'character_variant').map((i) => i.assetId),
        propIds: list.filter((i) => i.assetKind === 'prop').map((i) => i.assetId),
        lookId: c.lookId,
        placeId: c.placeId,
        presetId: c.presetId,
        promptDigest: c.promptDigest,
      };
    });
  }

  async getShotCast(shotId: string) {
    const [cast] = await this.listShotCasts([shotId]);
    return cast ?? null;
  }

  async findShotIdsUsingCharacter(characterId: string): Promise<string[]> {
    const variants = await this.listCharacterVariants([characterId]);
    if (!variants.length) return [];
    const rows = await this.db.select({ shotId: shotCastItem.shotId }).from(shotCastItem)
      .where(and(
        scoped(shotCastItem, this.scope),
        eq(shotCastItem.assetKind, 'character_variant'),
        inArray(shotCastItem.assetId, variants.map((v) => v.id)),
      ));
    return [...new Set(rows.map((r) => r.shotId))];
  }

  async detachCharacterFromCasts(characterId: string): Promise<string[]> {
    const variants = await this.listCharacterVariants([characterId]);
    if (!variants.length) return [];
    const variantIds = variants.map((v) => v.id);
    const removed = await this.db.delete(shotCastItem)
      .where(and(
        eq(shotCastItem.tenantId, this.scope.tenantId),
        eq(shotCastItem.region, this.scope.region),
        eq(shotCastItem.assetKind, 'character_variant'),
        inArray(shotCastItem.assetId, variantIds),
      ))
      .returning({ shotId: shotCastItem.shotId });
    return [...new Set(removed.map((r) => r.shotId))];
  }
}
