import { Controller, Get, Inject, Module, Query } from '@nestjs/common';
import { mediaKindSchema, toPublicEngineCapability } from '@ai-drama-studio/contracts';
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
}

@Module({ controllers: [HealthController] })
export class HealthModule {}
