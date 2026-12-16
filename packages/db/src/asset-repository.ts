import { and, asc, desc, eq, inArray, isNotNull, notInArray, or, sql } from 'drizzle-orm';
import { TERMINAL_RUN_STATUSES } from '@ai-drama-studio/contracts';
import type {
  AssetImpactKind, AssetImpactResponse, AssetReferenceEntry, DeletedAssetsResponse,
  DirectorPresetId, MediaKind, NodeVersionsResponse, ProductionAssetReferencesResponse,
} from '@ai-drama-studio/contracts';
import {
  artifact, blob, canvas, character, characterVariant, episode, look, mediaDerivative, node,
  nodeState, place, production, productionBlob, prop, run, shot, shotCast, shotCastItem,
} from './schema.ts';
import { lockCanvas, required, scoped, ScopedRepository } from './repository-scope.ts';

export class NodeVersionRestoreError extends Error {
  readonly code: 'run_active' | 'pinned_node' | 'invalid_media_kind';
  readonly status: 400 | 409;

  constructor(code: 'run_active' | 'pinned_node' | 'invalid_media_kind', status: 400 | 409, message: string) {
    super(message);
    this.name = 'NodeVersionRestoreError';
    this.code = code;
    this.status = status;
  }
}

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

  async createImportedArtifact(input: {
    productionId?: string | null;
    digest: string;
    storageKey: string;
    mediaKind: MediaKind;
    mediaType: string;
  }) {
    return this.db.transaction(async (tx) => {
      await tx.insert(blob).values({
        ...this.scope, digest: input.digest, storageKey: input.storageKey, refCount: 1,
      }).onConflictDoUpdate({
        target: [blob.tenantId, blob.region, blob.digest],
        set: { refCount: sql`${blob.refCount} + 1` },
      });
      if (input.productionId) {
        await tx.insert(productionBlob).values({
          ...this.scope,
          productionId: input.productionId,
          blobDigest: input.digest,
          sourceKind: 'upload',
        }).onConflictDoUpdate({
          target: [productionBlob.tenantId, productionBlob.region, productionBlob.productionId, productionBlob.blobDigest],
          set: { deletedAt: null, updatedAt: new Date() },
        });
      }
      const [row] = await tx.insert(artifact).values({
        ...this.scope,
        productionId: input.productionId ?? null,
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

  /**
   * F44：跨镜与画布节点资产引用追踪（角色/风格/场景/道具/上传参考图）。
   */
  async listProductionAssetReferences(productionId: string): Promise<ProductionAssetReferencesResponse | null> {
    const [prod] = await this.db.select({ id: production.id }).from(production)
      .where(and(scoped(production, this.scope), eq(production.id, productionId)));
    if (!prod) return null;

    const [episodes, canvases, characters, looks, places, props, uploadedArtifacts] = await Promise.all([
      this.db.select({ id: episode.id }).from(episode)
        .where(and(scoped(episode, this.scope), eq(episode.productionId, productionId))),
      this.db.select({ id: canvas.id }).from(canvas)
        .where(and(scoped(canvas, this.scope), eq(canvas.productionId, productionId))),
      this.listCharacters(productionId),
      this.listLooks(productionId),
      this.listPlaces(productionId),
      this.listProps(productionId),
      this.db.select().from(artifact)
        .where(and(scoped(artifact, this.scope), eq(artifact.productionId, productionId), sql`${artifact.canvasId} is null`))
        .orderBy(desc(artifact.createdAt)),
    ]);

    const episodeIds = episodes.map((e) => e.id);
    const canvasIds = canvases.map((c) => c.id);
    const [shots, variants, nodeRows] = await Promise.all([
      episodeIds.length
        ? this.db.select({
          id: shot.id, episodeId: shot.episodeId, position: shot.position, title: shot.title,
        }).from(shot).where(and(scoped(shot, this.scope), inArray(shot.episodeId, episodeIds)))
          .orderBy(asc(shot.position))
        : Promise.resolve([]),
      this.listCharacterVariants(characters.map((c) => c.id)),
      canvasIds.length
        ? this.db.select({
          canvasId: node.canvasId,
          nodeId: node.id,
          sourceShotId: node.sourceShotId,
          title: node.title,
          slotRole: node.slotRole,
          params: node.params,
          pinned: nodeState.pinned,
        }).from(node)
          .innerJoin(nodeState, and(
            scoped(nodeState, this.scope),
            eq(nodeState.canvasId, node.canvasId),
            eq(nodeState.nodeId, node.id),
          ))
          .where(and(scoped(node, this.scope), inArray(node.canvasId, canvasIds)))
        : Promise.resolve([]),
    ]);

    const shotById = new Map(shots.map((s) => [s.id, s]));
    const shotCasts = await this.listShotCasts(shots.map((s) => s.id));
    const variantToChar = new Map(variants.map((v) => [v.id, v.characterId]));

    const toShotSummary = (shotId: string) => {
      const s = shotById.get(shotId);
      return s ? { shotId: s.id, episodeId: s.episodeId, position: s.position, title: s.title } : null;
    };

    const items: AssetReferenceEntry[] = [];

    for (const c of characters) {
      const charVariants = variants.filter((v) => v.characterId === c.id);
      const charRefArtIds = new Set(charVariants.flatMap((v) => v.referenceArtifactIds));
      const shotIds = new Set<string>();
      for (const sc of shotCasts) {
        if (sc.variantIds.some((vid) => variantToChar.get(vid) === c.id)) shotIds.add(sc.shotId);
      }
      const usedByNodes = nodeRows
        .filter((n) => (n.sourceShotId && shotIds.has(n.sourceShotId))
          || (n.params.referenceArtifactIds ?? []).some((aid) => charRefArtIds.has(aid)))
        .map((n) => ({
          canvasId: n.canvasId, nodeId: n.nodeId, title: n.title, slotRole: n.slotRole, pinned: n.pinned,
        }));
      const usedByShots = [...shotIds].map(toShotSummary).filter((x): x is NonNullable<typeof x> => Boolean(x));
      items.push({
        assetKind: 'character',
        assetId: c.id,
        label: c.name,
        referenceCount: usedByShots.length + usedByNodes.length,
        usedByShots,
        usedByNodes,
      });
    }

    for (const l of looks) {
      const shotIds = new Set(shotCasts.filter((sc) => sc.lookId === l.id).map((sc) => sc.shotId));
      const usedByShots = [...shotIds].map(toShotSummary).filter((x): x is NonNullable<typeof x> => Boolean(x));
      const usedByNodes = nodeRows
        .filter((n) => n.sourceShotId && shotIds.has(n.sourceShotId))
        .map((n) => ({
          canvasId: n.canvasId, nodeId: n.nodeId, title: n.title, slotRole: n.slotRole, pinned: n.pinned,
        }));
      items.push({
        assetKind: 'look',
        assetId: l.id,
        label: l.name,
        referenceCount: usedByShots.length + usedByNodes.length,
        usedByShots,
        usedByNodes,
      });
    }

    for (const p of places) {
      const refSet = new Set(p.referenceArtifactIds);
      const shotIds = new Set(shotCasts.filter((sc) => sc.placeId === p.id).map((sc) => sc.shotId));
      const usedByShots = [...shotIds].map(toShotSummary).filter((x): x is NonNullable<typeof x> => Boolean(x));
      const usedByNodes = nodeRows
        .filter((n) => (n.sourceShotId && shotIds.has(n.sourceShotId))
          || (n.params.referenceArtifactIds ?? []).some((aid) => refSet.has(aid)))
        .map((n) => ({
          canvasId: n.canvasId, nodeId: n.nodeId, title: n.title, slotRole: n.slotRole, pinned: n.pinned,
        }));
      items.push({
        assetKind: 'place',
        assetId: p.id,
        label: p.name,
        referenceCount: usedByShots.length + usedByNodes.length,
        usedByShots,
        usedByNodes,
      });
    }

    for (const pr of props) {
      const refSet = new Set(pr.referenceArtifactIds);
      const shotIds = new Set(shotCasts.filter((sc) => sc.propIds.includes(pr.id)).map((sc) => sc.shotId));
      const usedByShots = [...shotIds].map(toShotSummary).filter((x): x is NonNullable<typeof x> => Boolean(x));
      const usedByNodes = nodeRows
        .filter((n) => (n.sourceShotId && shotIds.has(n.sourceShotId))
          || (n.params.referenceArtifactIds ?? []).some((aid) => refSet.has(aid)))
        .map((n) => ({
          canvasId: n.canvasId, nodeId: n.nodeId, title: n.title, slotRole: n.slotRole, pinned: n.pinned,
        }));
      items.push({
        assetKind: 'prop',
        assetId: pr.id,
        label: pr.name,
        referenceCount: usedByShots.length + usedByNodes.length,
        usedByShots,
        usedByNodes,
      });
    }

    for (const art of uploadedArtifacts) {
      const usedByNodes = nodeRows
        .filter((n) => (n.params.referenceArtifactIds ?? []).includes(art.id))
        .map((n) => ({
          canvasId: n.canvasId, nodeId: n.nodeId, title: n.title, slotRole: n.slotRole, pinned: n.pinned,
        }));
      const shotIds = new Set<string>();
      for (const n of usedByNodes) {
        const matched = nodeRows.find((r) => r.canvasId === n.canvasId && r.nodeId === n.nodeId);
        if (matched?.sourceShotId) shotIds.add(matched.sourceShotId);
      }
      const usedByShots = [...shotIds].map(toShotSummary).filter((x): x is NonNullable<typeof x> => Boolean(x));
      items.push({
        assetKind: 'artifact',
        assetId: art.id,
        label: `${art.mediaKind}:${art.blobDigest.slice(0, 8)}`,
        referenceCount: usedByShots.length + usedByNodes.length,
        usedByShots,
        usedByNodes,
      });
    }

    return { productionId, items };
  }

  async getAssetImpact(
    productionId: string,
    assetKind: AssetImpactKind,
    assetId: string,
  ): Promise<AssetImpactResponse | null> {
    const refs = await this.listProductionAssetReferences(productionId);
    if (!refs) return null;
    const entry = refs.items.find((item) => item.assetKind === assetKind && item.assetId === assetId);
    if (!entry) return null;
    return {
      productionId,
      assetKind: entry.assetKind,
      assetId: entry.assetId,
      label: entry.label,
      canDeleteWithoutForce: entry.usedByShots.length === 0 && entry.usedByNodes.length === 0,
      affectedShots: entry.usedByShots,
      affectedNodes: entry.usedByNodes,
    };
  }

  /**
   * F44：节点历史版本列表与无损恢复。
   */
  async listNodeVersions(productionId: string, nodeId: string): Promise<NodeVersionsResponse | null> {
    const [prod] = await this.db.select({ id: production.id }).from(production)
      .where(and(scoped(production, this.scope), eq(production.id, productionId)));
    if (!prod) return null;

    const [nodeRow] = await this.db.select({
      canvasId: node.canvasId,
      nodeId: node.id,
      sourceShotId: node.sourceShotId,
      pinned: nodeState.pinned,
      primaryArtifactId: nodeState.primaryArtifactId,
    }).from(node)
      .innerJoin(canvas, and(
        scoped(canvas, this.scope),
        eq(canvas.id, node.canvasId),
        eq(canvas.productionId, productionId),
      ))
      .innerJoin(nodeState, and(
        scoped(nodeState, this.scope),
        eq(nodeState.canvasId, node.canvasId),
        eq(nodeState.nodeId, node.id),
      ))
      .where(and(scoped(node, this.scope), eq(node.id, nodeId)))
      .limit(1);
    if (!nodeRow) return null;

    const [artifacts, shotRow] = await Promise.all([
      this.listNodeArtifacts(nodeRow.canvasId, nodeRow.nodeId),
      nodeRow.sourceShotId
        ? this.db.select({ primaryArtifactId: shot.primaryArtifactId }).from(shot)
          .where(and(scoped(shot, this.scope), eq(shot.id, nodeRow.sourceShotId)))
          .then((rows) => rows[0] ?? null)
        : Promise.resolve(null),
    ]);

    const artifactIds = artifacts.map((a) => a.id);
    const derivatives = artifactIds.length
      ? await this.db.select().from(mediaDerivative)
        .where(and(
          scoped(mediaDerivative, this.scope),
          eq(mediaDerivative.productionId, productionId),
          eq(mediaDerivative.status, 'ready'),
          inArray(mediaDerivative.sourceArtifactId, artifactIds),
        ))
      : [];
    const derivByArtifact = new Map<string, { thumb?: string; proxy?: string }>();
    for (const d of derivatives) {
      const entry = derivByArtifact.get(d.sourceArtifactId) ?? {};
      if (d.derivativeKind === 'thumbnail_image' && d.blobDigest) entry.thumb = d.blobDigest;
      if (d.derivativeKind === 'proxy_video' && d.blobDigest) entry.proxy = d.blobDigest;
      derivByArtifact.set(d.sourceArtifactId, entry);
    }

    return {
      productionId,
      canvasId: nodeRow.canvasId,
      nodeId: nodeRow.nodeId,
      sourceShotId: nodeRow.sourceShotId,
      pinned: nodeRow.pinned,
      versions: artifacts.map((art) => {
        const deriv = derivByArtifact.get(art.id);
        const baseUrl = `/api/productions/${encodeURIComponent(productionId)}/blobs/${art.blobDigest}`;
        return {
          artifactId: art.id,
          rev: art.rev ?? 0,
          parentArtifactId: art.parentArtifactId,
          mediaKind: art.mediaKind,
          mediaType: art.mediaType,
          blobDigest: art.blobDigest,
          originalUrl: baseUrl,
          thumbnailUrl: deriv?.thumb ? `${baseUrl}?variant=thumbnail` : null,
          proxyUrl: deriv?.proxy ? `${baseUrl}?variant=proxy` : null,
          isNodePrimary: nodeRow.primaryArtifactId === art.id,
          isShotPrimary: Boolean(shotRow && shotRow.primaryArtifactId === art.id),
          createdAt: art.createdAt.toISOString(),
        };
      }),
    };
  }

  async restoreNodeVersion(
    productionId: string,
    nodeId: string,
    artifactId: string,
    syncShotPrimary = false,
  ): Promise<NodeVersionsResponse | null> {
    const ok = await this.db.transaction(async (tx) => {
      const [nodeRow] = await tx.select({
        canvasId: node.canvasId,
        nodeId: node.id,
        sourceShotId: node.sourceShotId,
      }).from(node)
        .innerJoin(canvas, and(
          scoped(canvas, this.scope),
          eq(canvas.id, node.canvasId),
          eq(canvas.productionId, productionId),
        ))
        .where(and(scoped(node, this.scope), eq(node.id, nodeId)))
        .limit(1);
      if (!nodeRow) return false;

      await lockCanvas(tx, this.scope, nodeRow.canvasId);

      const [activeRun] = await tx.select({ id: run.id }).from(run)
        .where(and(
          scoped(run, this.scope),
          eq(run.canvasId, nodeRow.canvasId),
          notInArray(run.status, [...TERMINAL_RUN_STATUSES]),
        ))
        .limit(1);
      if (activeRun) {
        throw new NodeVersionRestoreError('run_active', 409, '请等待当前画布执行完成后再恢复节点历史版本');
      }

      const [stateRow] = await tx.select({ pinned: nodeState.pinned }).from(nodeState)
        .where(and(
          scoped(nodeState, this.scope),
          eq(nodeState.canvasId, nodeRow.canvasId),
          eq(nodeState.nodeId, nodeRow.nodeId),
        ));
      if (!stateRow) return false;
      if (stateRow.pinned) {
        throw new NodeVersionRestoreError('pinned_node', 409, '已锁定节点禁止恢复或覆盖历史版本');
      }

      const [targetArt] = await tx.select({ id: artifact.id, mediaKind: artifact.mediaKind }).from(artifact)
        .where(and(
          scoped(artifact, this.scope),
          eq(artifact.id, artifactId),
          eq(artifact.canvasId, nodeRow.canvasId),
          eq(artifact.nodeId, nodeRow.nodeId),
        ));
      if (!targetArt) return false;

      if (syncShotPrimary && targetArt.mediaKind !== 'image' && targetArt.mediaKind !== 'video') {
        throw new NodeVersionRestoreError('invalid_media_kind', 400, '仅图像或视频产物可设为镜头视觉主产物');
      }

      await tx.update(nodeState)
        .set({ primaryArtifactId: targetArt.id, status: 'ready' })
        .where(and(
          scoped(nodeState, this.scope),
          eq(nodeState.canvasId, nodeRow.canvasId),
          eq(nodeState.nodeId, nodeRow.nodeId),
        ));

      if (syncShotPrimary && nodeRow.sourceShotId) {
        await tx.update(shot)
          .set({ primaryArtifactId: targetArt.id })
          .where(and(scoped(shot, this.scope), eq(shot.id, nodeRow.sourceShotId)));
      }
      return true;
    });

    if (!ok) return null;
    return this.listNodeVersions(productionId, nodeId);
  }

  async listDeletedCharacters(productionId: string): Promise<DeletedAssetsResponse | null> {
    const [prod] = await this.db.select({ id: production.id }).from(production)
      .where(and(scoped(production, this.scope), eq(production.id, productionId)));
    if (!prod) return null;

    const deletedChars = await this.db.select().from(character)
      .where(and(
        eq(character.tenantId, this.scope.tenantId),
        eq(character.region, this.scope.region),
        eq(character.productionId, productionId),
        isNotNull(character.deletedAt),
      ))
      .orderBy(desc(character.deletedAt));

    const charIds = deletedChars.map((c) => c.id);
    const variants = charIds.length
      ? await this.db.select({ characterId: characterVariant.characterId }).from(characterVariant)
        .where(and(
          eq(characterVariant.tenantId, this.scope.tenantId),
          eq(characterVariant.region, this.scope.region),
          inArray(characterVariant.characterId, charIds),
        ))
      : [];
    const variantCountByChar = new Map<string, number>();
    for (const v of variants) {
      variantCountByChar.set(v.characterId, (variantCountByChar.get(v.characterId) ?? 0) + 1);
    }

    return {
      productionId,
      characters: deletedChars.map((c) => ({
        id: c.id,
        productionId: c.productionId,
        name: c.name,
        description: c.description,
        deletedAt: c.deletedAt!.toISOString(),
        variantCount: variantCountByChar.get(c.id) ?? 0,
      })),
    };
  }

  async restoreDeletedCharacter(productionId: string, characterId: string) {
    return this.db.transaction(async (tx) => {
      const [restored] = await tx.update(character)
        .set({ deletedAt: null, updatedAt: new Date() })
        .where(and(
          eq(character.tenantId, this.scope.tenantId),
          eq(character.region, this.scope.region),
          eq(character.productionId, productionId),
          eq(character.id, characterId),
          isNotNull(character.deletedAt),
        ))
        .returning();
      if (!restored) return null;
      await tx.update(characterVariant)
        .set({ deletedAt: null, updatedAt: new Date() })
        .where(and(
          eq(characterVariant.tenantId, this.scope.tenantId),
          eq(characterVariant.region, this.scope.region),
          eq(characterVariant.characterId, characterId),
          isNotNull(characterVariant.deletedAt),
        ));
      return restored;
    });
  }

  /**
   * 校验传入的参考图产物列表均属于指定作品（支持 artifact.production_id 或所属画布 production_id）。
   */
  async listArtifactsForProductionByIds(productionId: string, ids: readonly string[]) {
    if (!ids.length) return [];
    const uniqueIds = [...new Set(ids)];
    const rows = await this.db.select({ art: artifact }).from(artifact)
      .leftJoin(canvas, and(scoped(canvas, this.scope), eq(canvas.id, artifact.canvasId)))
      .where(and(
        scoped(artifact, this.scope),
        inArray(artifact.id, uniqueIds),
        or(eq(artifact.productionId, productionId), eq(canvas.productionId, productionId)),
      ));
    return rows.map((r) => r.art);
  }
}
