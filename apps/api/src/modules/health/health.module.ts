import { Controller, Get, Inject, Module, Query } from '@nestjs/common';
import { engineStatusResponseSchema, mediaKindSchema, toPublicEngineCapability } from '@ai-drama-studio/contracts';
import { parse, Public, Studio } from '../../studio.module.ts';

@Public()
@Controller()
class HealthController {
  constructor(@Inject(Studio) private readonly studio: Studio) {}

  @Get('health')
  async getHealth() {
    const [db, redis] = await Promise.allSettled([
      this.studio.dbHealth(),
      this.studio.redis.ping(),
    ]);
    return {
      ok: db.status === 'fulfilled' && redis.status === 'fulfilled',
      ...this.studio.config.profile,
      db: db.status === 'fulfilled' ? 'ok' : 'unavailable',
      redis: redis.status === 'fulfilled' ? 'ok' : 'unavailable',
    };
  }

  @Get('engines')
  listEngines(@Query('mediaKind') kind: unknown) {
    return this.studio.config.ports.vendorAdapterRegistry
      .list(kind === undefined ? undefined : parse(mediaKindSchema, kind))
      .map(toPublicEngineCapability);
  }

  @Get('engines/status')
  engineStatus() {
    return engineStatusResponseSchema.parse({
      region: this.studio.config.profile.region,
      runtimeMode: this.studio.config.profile.mode,
      fallbackPolicy: 'fail_closed_no_cross_region',
      engines: this.studio.config.engineStatuses,
    });
  }
}

@Module({ controllers: [HealthController] })
export class HealthModule {}
