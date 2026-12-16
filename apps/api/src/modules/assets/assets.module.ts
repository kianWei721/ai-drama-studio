import { Body, Controller, Delete, Get, Inject, Module, Param, Patch, Post, Query, Req } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { and, asc, eq, inArray, notInArray, sql } from 'drizzle-orm';
import { hashKey, liveScope } from '@ai-drama-studio/worker';
import { AssetRepository, NodeVersionRestoreError, PlanRepository, canvas, character, node, nodeState, run, shotCast } from '@ai-drama-studio/db';
import {
  assetImpactKindSchema,
  assetImpactResponseSchema,
  canonicalParamsSchema,
  createCharacterRequestSchema,
  createCharacterVariantRequestSchema,
  createLookRequestSchema,
  createPlaceRequestSchema,
  createPropRequestSchema,
  deletedAssetsResponseSchema,
  nodeVersionsResponseSchema,
  productionAssetReferencesResponseSchema,
  restoreNodeVersionRequestSchema,
  TERMINAL_RUN_STATUSES,
} from '@ai-drama-studio/contracts';
import { composeShotPrompt, DIRECTOR_PRESETS } from '@ai-drama-studio/domain';
import type { CastSubject } from '@ai-drama-studio/domain';
import { z } from 'zod';
import { wireShot } from '../../serializers.ts';
import { apiError, found, OwnerOnly, parse, Public, Studio } from '../../studio.module.ts';
import { productionBlobUrl } from '../media/media.service.ts';

const updateCharacterSchema = z.strictObject({
  name: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(4_000).optional(),
});

@Public()
@Controller('director-presets')
class DirectorPresetsController {
  @Get()
  list() {
    return { presets: Object.values(DIRECTOR_PRESETS) };
  }
}

@Controller('productions')
class ProductionAssetsController {
  constructor(@Inject(Studio) private readonly studio: Studio) {}

  @Get(':id/assets')
  async listAll(@Req() request: FastifyRequest, @Param('id') id: string) {
    const scope = await this.studio.scope(request);
    found(await new PlanRepository(this.studio.db, scope).getProduction(id), '作品');
    const assets = new AssetRepository(this.studio.db, scope);
    const [characters, looks, places, props] = await Promise.all([
      assets.listCharacters(id),
      assets.listLooks(id),
      assets.listPlaces(id),
      assets.listProps(id),
    ]);
    const variants = await assets.listCharacterVariants(characters.map((c) => c.id));
    const allArtifactIds = [
      ...variants.flatMap((v) => v.referenceArtifactIds),
      ...places.flatMap((p) => p.referenceArtifactIds),
      ...props.flatMap((p) => p.referenceArtifactIds),
    ];
    const artifactRows = await assets.listArtifactsByIds([...new Set(allArtifactIds)]);
    const artifactUrls = Object.fromEntries(artifactRows.map((row) => [row.id, productionBlobUrl(id, row.blobDigest)]));
    const variantsByChar = new Map<string, typeof variants>();
    for (const v of variants) {
      const list = variantsByChar.get(v.characterId) ?? [];
      list.push(v);
      variantsByChar.set(v.characterId, list);
    }
    return {
      characters: characters.map((c) => ({
        id: c.id,
        productionId: c.productionId,
        name: c.name,
        description: c.description,
        variants: (variantsByChar.get(c.id) ?? []).map((v) => ({
          id: v.id,
          characterId: v.characterId,
          name: v.name,
          description: v.description,
          referenceArtifactIds: v.referenceArtifactIds,
        })),
      })),
      looks: looks.map(({ id: lookId, productionId, name, description, palette, lighting }) => ({
        id: lookId, productionId, name, description, palette, lighting,
      })),
      places: places.map(({ id: placeId, productionId, name, description, referenceArtifactIds }) => ({
        id: placeId, productionId, name, description, referenceArtifactIds,
      })),
      props: props.map(({ id: propId, productionId, name, description, referenceArtifactIds }) => ({
        id: propId, productionId, name, description, referenceArtifactIds,
      })),
      artifactUrls,
    };
  }

  @Post(':id/characters')
  async createCharacter(@Req() request: FastifyRequest, @Param('id') id: string, @Body() body: unknown) {
    const input = parse(createCharacterRequestSchema, body);
    const scope = await this.studio.scope(request);
    found(await new PlanRepository(this.studio.db, scope).getProduction(id), '作品');
    const created = await new AssetRepository(this.studio.db, scope).createCharacter(id, input);
    return {
      character: {
        id: created.id,
        productionId: created.productionId,
        name: created.name,
        description: created.description,
        variants: [],
      },
    };
  }

  @Post(':id/looks')
  async createLook(@Req() request: FastifyRequest, @Param('id') id: string, @Body() body: unknown) {
    const input = parse(createLookRequestSchema, body);
    const scope = await this.studio.scope(request);
    found(await new PlanRepository(this.studio.db, scope).getProduction(id), '作品');
    const created = await new AssetRepository(this.studio.db, scope).createLook(id, input);
    return {
      look: {
        id: created.id,
        productionId: created.productionId,
        name: created.name,
        description: created.description,
        palette: created.palette,
        lighting: created.lighting,
      },
    };
  }

  @Post(':id/places')
  async createPlace(@Req() request: FastifyRequest, @Param('id') id: string, @Body() body: unknown) {
    const input = parse(createPlaceRequestSchema, body);
    const scope = await this.studio.scope(request);
    found(await new PlanRepository(this.studio.db, scope).getProduction(id), '作品');
    const assets = new AssetRepository(this.studio.db, scope);
    if (input.referenceArtifactIds.length) {
      const existing = await assets.listArtifactsForProductionByIds(id, input.referenceArtifactIds);
      if (
        existing.length !== new Set(input.referenceArtifactIds).size
        || existing.some((item) => item.mediaKind !== 'image')
      ) {
        apiError(400, 'invalid_artifact', '存在无效、非图像或不属于当前作品的参考图产物');
      }
    }
    const created = await assets.createPlace(id, input);
    return {
      place: {
        id: created.id,
        productionId: created.productionId,
        name: created.name,
        description: created.description,
        referenceArtifactIds: created.referenceArtifactIds,
      },
    };
  }

  @Post(':id/props')
  async createProp(@Req() request: FastifyRequest, @Param('id') id: string, @Body() body: unknown) {
    const input = parse(createPropRequestSchema, body);
    const scope = await this.studio.scope(request);
    found(await new PlanRepository(this.studio.db, scope).getProduction(id), '作品');
    const assets = new AssetRepository(this.studio.db, scope);
    if (input.referenceArtifactIds.length) {
      const existing = await assets.listArtifactsForProductionByIds(id, input.referenceArtifactIds);
      if (
        existing.length !== new Set(input.referenceArtifactIds).size
        || existing.some((item) => item.mediaKind !== 'image')
      ) {
        apiError(400, 'invalid_artifact', '存在无效、非图像或不属于当前作品的参考图产物');
      }
    }
    const created = await assets.createProp(id, input);
    return {
      prop: {
        id: created.id,
        productionId: created.productionId,
        name: created.name,
        description: created.description,
        referenceArtifactIds: created.referenceArtifactIds,
      },
    };
  }

  @Get(':id/assets/references')
  async listAssetReferences(@Req() request: FastifyRequest, @Param('id') id: string) {
    const scope = await this.studio.scope(request);
    const data = found(await new AssetRepository(this.studio.db, scope).listProductionAssetReferences(id), '作品');
    return productionAssetReferencesResponseSchema.parse(data);
  }

  @Get(':id/assets/:assetKind/:assetId/impact')
  async getAssetImpact(
    @Req() request: FastifyRequest,
    @Param('id') id: string,
    @Param('assetKind') rawKind: string,
    @Param('assetId') assetId: string,
  ) {
    const assetKind = parse(assetImpactKindSchema, rawKind);
    const scope = await this.studio.scope(request);
    const data = found(await new AssetRepository(this.studio.db, scope).getAssetImpact(id, assetKind, assetId), '资产');
    return assetImpactResponseSchema.parse(data);
  }

  @Get(':id/nodes/:nodeId/versions')
  async listNodeVersions(
    @Req() request: FastifyRequest,
    @Param('id') id: string,
    @Param('nodeId') nodeId: string,
  ) {
    const scope = await this.studio.scope(request);
    const data = found(await new AssetRepository(this.studio.db, scope).listNodeVersions(id, nodeId), '节点');
    return nodeVersionsResponseSchema.parse(data);
  }

  @Post(':id/nodes/:nodeId/versions/:artifactId/restore')
  async restoreNodeVersion(
    @Req() request: FastifyRequest,
    @Param('id') id: string,
    @Param('nodeId') nodeId: string,
    @Param('artifactId') artifactId: string,
    @Body() body: unknown,
  ) {
    const input = body === undefined ? { syncShotPrimary: false } : parse(restoreNodeVersionRequestSchema, body);
    const scope = await this.studio.scope(request);
    try {
      const data = found(
        await new AssetRepository(this.studio.db, scope).restoreNodeVersion(id, nodeId, artifactId, input.syncShotPrimary),
        '节点历史版本',
      );
      return nodeVersionsResponseSchema.parse(data);
    } catch (error) {
      if (error instanceof NodeVersionRestoreError) {
        apiError(error.status, error.code, error.message);
      }
      throw error;
    }
  }

  @Get(':id/assets/deleted')
  async listDeletedAssets(@Req() request: FastifyRequest, @Param('id') id: string) {
    const scope = await this.studio.scope(request);
    const data = found(await new AssetRepository(this.studio.db, scope).listDeletedCharacters(id), '作品');
    return deletedAssetsResponseSchema.parse(data);
  }

  @OwnerOnly()
  @Post(':id/assets/characters/:characterId/restore')
  async restoreCharacter(
    @Req() request: FastifyRequest,
    @Param('id') id: string,
    @Param('characterId') characterId: string,
  ) {
    const scope = await this.studio.scope(request);
    const restored = found(
      await new AssetRepository(this.studio.db, scope).restoreDeletedCharacter(id, characterId),
      '已删除角色',
    );
    return {
      restored: true,
      character: {
        id: restored.id,
        productionId: restored.productionId,
        name: restored.name,
        description: restored.description,
      },
    };
  }
}

@Controller('characters')
class CharactersController {
  constructor(@Inject(Studio) private readonly studio: Studio) {}

  @Patch(':id')
  async update(@Req() request: FastifyRequest, @Param('id') id: string, @Body() body: unknown) {
    const input = parse(updateCharacterSchema, body);
    const scope = await this.studio.scope(request);
    const updated = found(
      await new AssetRepository(this.studio.db, scope).updateCharacter(id, {
        ...(input.name !== undefined && { name: input.name }),
        ...(input.description !== undefined && { description: input.description }),
      }),
      '角色',
    );
    return {
      character: {
        id: updated.id,
        productionId: updated.productionId,
        name: updated.name,
        description: updated.description,
      },
    };
  }

  @OwnerOnly()
  @Delete(':id')
  async remove(@Req() request: FastifyRequest, @Param('id') id: string, @Query('force') force?: string) {
    const scope = await this.studio.scope(request);
    const forceDetach = force === 'true';
    const detachedShotIds = await this.studio.transaction(async (db) => {
      const repo = new AssetRepository(db, scope);
      const existing = found(await repo.getCharacter(id), '角色');
      const [stageRow] = await db.select().from(canvas)
        .where(and(liveScope(canvas, scope), eq(canvas.productionId, existing.productionId)))
        .orderBy(asc(canvas.createdAt)).limit(1).for('update');
      if (stageRow && forceDetach) {
        const [active] = await db.select({ id: run.id }).from(run)
          .where(and(liveScope(run, scope), eq(run.canvasId, stageRow.id),
            notInArray(run.status, [...TERMINAL_RUN_STATUSES]))).limit(1);
        if (active) apiError(409, 'run_active', '请等待当前执行完成后再强制删除角色');
      }
      await db.select({ id: character.id }).from(character)
        .where(and(liveScope(character, scope), eq(character.id, id))).for('update');
      const usedShotIds = await repo.findShotIdsUsingCharacter(id);
      if (usedShotIds.length && !forceDetach) {
        apiError(409, 'asset_in_use', '角色已绑定镜头，请先解除绑定或传 force=true 强制解除');
      }
      let detached: string[] = [];
      const removedVariants = usedShotIds.length && forceDetach ? await repo.listCharacterVariants([id]) : [];
      const removedRefIds = new Set(removedVariants.flatMap((v) => v.referenceArtifactIds));
      if (usedShotIds.length && forceDetach) {
        detached = await repo.detachCharacterFromCasts(id);
      }
      found(await repo.deleteCharacter(id), '角色');
      if (stageRow && detached.length) {
        const plan = new PlanRepository(db, scope);
        const remainingChars = await repo.listCharacters(existing.productionId);
        const charMap = new Map(remainingChars.map((c) => [c.id, c]));
        let mutatedCanvasNodes = false;
        for (const shotId of detached) {
          const shotRow = await plan.getShot(shotId);
          const binding = await repo.getShotCast(shotId);
          const remainingVariants = binding?.variantIds.length ? await repo.listVariantsByIds(binding.variantIds) : [];
          const cast: CastSubject[] = [];
          const remainingRefIds: string[] = [];
          if (binding) {
            for (const v of remainingVariants.sort((a, b) => binding.variantIds.indexOf(a.id) - binding.variantIds.indexOf(b.id))) {
              const c = charMap.get(v.characterId);
              if (!c) continue;
              cast.push({
                characterName: c.name,
                characterDescription: c.description,
                variantName: v.name,
                variantDescription: v.description,
              });
              remainingRefIds.push(...v.referenceArtifactIds);
            }
          }
          const selectedLook = (binding?.lookId ? await repo.getLook(binding.lookId) : null) ?? null;
          const selectedPlace = (binding?.placeId ? await repo.getPlace(binding.placeId) : null) ?? null;
          const selectedProps = binding?.propIds.length ? await repo.listPropsByIds(binding.propIds) : [];
          if (selectedPlace) remainingRefIds.push(...selectedPlace.referenceArtifactIds);
          for (const item of selectedProps) remainingRefIds.push(...item.referenceArtifactIds);
          const remainingRefSet = new Set(remainingRefIds);
          const wiredShot = shotRow ? wireShot(shotRow) : null;
          const nextImagePrompt = wiredShot ? composeShotPrompt({
            shot: wiredShot, cast, look: selectedLook, place: selectedPlace, props: selectedProps,
            presetId: binding?.presetId ?? null, mediaKind: 'image',
          }) : null;
          const nextVideoPrompt = wiredShot ? composeShotPrompt({
            shot: wiredShot, cast, look: selectedLook, place: selectedPlace, props: selectedProps,
            presetId: binding?.presetId ?? null, mediaKind: 'video', isDraftVideo: true,
          }) : null;

          const affectedRows = await db.select({
            id: node.id,
            slotRole: node.slotRole,
            params: node.params,
            pinned: nodeState.pinned,
          }).from(node)
            .innerJoin(nodeState, and(
              liveScope(nodeState, scope),
              eq(nodeState.canvasId, node.canvasId),
              eq(nodeState.nodeId, node.id),
            ))
            .where(and(
              liveScope(node, scope),
              eq(node.canvasId, stageRow.id),
              eq(node.sourceShotId, shotId),
              inArray(node.slotRole, ['keyframe', 'motion']),
            ));

          let nextImageSlice = binding?.promptDigest?.slice(0, 32) ?? '';
          let nextVideoSlice = binding?.promptDigest?.slice(32, 64) ?? '';
          for (const row of affectedRows) {
            if (row.pinned) {
              await db.update(nodeState).set({ dirty: true }).where(and(
                liveScope(nodeState, scope),
                eq(nodeState.canvasId, stageRow.id),
                eq(nodeState.nodeId, row.id),
              ));
              continue;
            }
            const parsedParams = canonicalParamsSchema.parse(row.params ?? {});
            const currentRefs = parsedParams.referenceArtifactIds ?? [];
            const filteredRefs = currentRefs.filter((refId) => !removedRefIds.has(refId) || remainingRefSet.has(refId));
            const refsChanged = filteredRefs.length !== currentRefs.length;

            const isKeyframe = row.slotRole === 'keyframe';
            const recomposed = isKeyframe ? nextImagePrompt : nextVideoPrompt;
            const offset = isKeyframe ? 0 : 32;
            const managed = Boolean(
              recomposed && binding?.promptDigest?.length === 64
              && binding.promptDigest.slice(offset, offset + 32) === hashKey(parsedParams.prompt ?? '').slice(0, 32),
            );
            const nextPrompt = managed && recomposed ? recomposed.slice(0, 8000) : parsedParams.prompt;
            const promptChanged = nextPrompt !== parsedParams.prompt;

            if (refsChanged || promptChanged) {
              const { referenceArtifactIds: _oldRefs, ...restParams } = parsedParams;
              const nextParams = canonicalParamsSchema.parse({
                ...restParams,
                ...(nextPrompt !== undefined && { prompt: nextPrompt }),
                ...(filteredRefs.length > 0 && { referenceArtifactIds: filteredRefs }),
              });
              const [bumped] = await db.update(nodeState)
                .set({ rev: sql`${nodeState.rev} + 1`, dirty: true, status: 'draft' })
                .where(and(
                  liveScope(nodeState, scope),
                  eq(nodeState.canvasId, stageRow.id),
                  eq(nodeState.nodeId, row.id),
                  eq(nodeState.pinned, false),
                ))
                .returning({ rev: nodeState.rev });
              if (!bumped) {
                await db.update(nodeState).set({ dirty: true }).where(and(
                  liveScope(nodeState, scope),
                  eq(nodeState.canvasId, stageRow.id),
                  eq(nodeState.nodeId, row.id),
                ));
                continue;
              }
              await db.update(node).set({ params: nextParams }).where(and(
                liveScope(node, scope),
                eq(node.canvasId, stageRow.id),
                eq(node.id, row.id),
              ));
              mutatedCanvasNodes = true;
              if (managed && recomposed) {
                const slice = hashKey(recomposed.slice(0, 8000)).slice(0, 32);
                if (isKeyframe) nextImageSlice = slice;
                else nextVideoSlice = slice;
              }
            } else {
              await db.update(nodeState).set({ dirty: true }).where(and(
                liveScope(nodeState, scope),
                eq(nodeState.canvasId, stageRow.id),
                eq(nodeState.nodeId, row.id),
              ));
            }
          }
          if (binding && (nextImageSlice + nextVideoSlice).length === 64
            && (nextImageSlice + nextVideoSlice) !== binding.promptDigest) {
            await db.update(shotCast)
              .set({ promptDigest: nextImageSlice + nextVideoSlice })
              .where(and(liveScope(shotCast, scope), eq(shotCast.shotId, shotId)));
          }
        }
        if (mutatedCanvasNodes) {
          await db.update(canvas).set({ rev: sql`${canvas.rev} + 1` })
            .where(and(liveScope(canvas, scope), eq(canvas.id, stageRow.id)));
        }
      }
      return detached;
    });
    return { deleted: true, id, detachedShotIds };
  }

  @Post(':id/variants')
  async createVariant(@Req() request: FastifyRequest, @Param('id') id: string, @Body() body: unknown) {
    const input = parse(createCharacterVariantRequestSchema, body);
    const scope = await this.studio.scope(request);
    const assets = new AssetRepository(this.studio.db, scope);
    const charRow = found(await assets.getCharacter(id), '角色');
    if (input.referenceArtifactIds.length) {
      const existing = await assets.listArtifactsForProductionByIds(charRow.productionId, input.referenceArtifactIds);
      if (
        existing.length !== new Set(input.referenceArtifactIds).size
        || existing.some((item) => item.mediaKind !== 'image')
      ) {
        apiError(400, 'invalid_artifact', '存在无效、非图像或不属于当前作品的参考图产物');
      }
    }
    const created = await assets.createCharacterVariant(id, input);
    return {
      variant: {
        id: created.id,
        characterId: created.characterId,
        name: created.name,
        description: created.description,
        referenceArtifactIds: created.referenceArtifactIds,
      },
    };
  }
}

@Module({ controllers: [DirectorPresetsController, ProductionAssetsController, CharactersController] })
export class AssetsModule {}
