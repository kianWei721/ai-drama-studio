import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { MediaKind } from '@ai-drama-studio/contracts';
import {
  artifact, blob, character, characterVariant, look, place, prop,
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
}
