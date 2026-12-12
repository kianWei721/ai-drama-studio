import { Body, Controller, Delete, Get, Inject, Module, Param, Patch, Post, Req } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { and, eq } from 'drizzle-orm';
import { liveScope } from '@ai-drama-studio/worker';
import { AssetRepository, PlanRepository, character } from '@ai-drama-studio/db';
import {
  createCharacterRequestSchema,
  createCharacterVariantRequestSchema,
  createLookRequestSchema,
  createPlaceRequestSchema,
  createPropRequestSchema,
} from '@ai-drama-studio/contracts';
import { DIRECTOR_PRESETS } from '@ai-drama-studio/domain';
import { z } from 'zod';
import { apiError, found, parse, Studio } from '../../studio.module.ts';

const updateCharacterSchema = z.strictObject({
  name: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(4_000).optional(),
});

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
    const artifactUrls = Object.fromEntries(artifactRows.map((row) => [row.id, '/api/blobs/' + row.blobDigest]));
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
      const existing = await assets.listArtifactsByIds(input.referenceArtifactIds);
      if (
        existing.length !== new Set(input.referenceArtifactIds).size
        || existing.some((item) => item.mediaKind !== 'image')
      ) {
        apiError(400, 'invalid_artifact', '存在无效、非图像或不属于当前租户的参考图产物');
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
      const existing = await assets.listArtifactsByIds(input.referenceArtifactIds);
      if (
        existing.length !== new Set(input.referenceArtifactIds).size
        || existing.some((item) => item.mediaKind !== 'image')
      ) {
        apiError(400, 'invalid_artifact', '存在无效、非图像或不属于当前租户的参考图产物');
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

  @Delete(':id')
  async remove(@Req() request: FastifyRequest, @Param('id') id: string) {
    const scope = await this.studio.scope(request);
    await this.studio.transaction(async db => {
      await db.select({ id: character.id }).from(character).where(and(liveScope(character, scope), eq(character.id, id))).for('update');
      const repo = new AssetRepository(db, scope);
      if ((await repo.findShotIdsUsingCharacter(id)).length) apiError(409, 'asset_in_use', '角色已绑定镜头，请先解除绑定');
      found(await repo.deleteCharacter(id), '角色');
    });
    return { deleted: true, id };
  }

  @Post(':id/variants')
  async createVariant(@Req() request: FastifyRequest, @Param('id') id: string, @Body() body: unknown) {
    const input = parse(createCharacterVariantRequestSchema, body);
    const scope = await this.studio.scope(request);
    const assets = new AssetRepository(this.studio.db, scope);
    found(await assets.getCharacter(id), '角色');
    if (input.referenceArtifactIds.length) {
      const existing = await assets.listArtifactsByIds(input.referenceArtifactIds);
      if (
        existing.length !== new Set(input.referenceArtifactIds).size
        || existing.some((item) => item.mediaKind !== 'image')
      ) {
        apiError(400, 'invalid_artifact', '存在无效、非图像或不属于当前租户的参考图产物');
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
