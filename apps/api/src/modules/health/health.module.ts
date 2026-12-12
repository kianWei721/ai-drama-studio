import { Controller, Get, Module } from '@nestjs/common';
import { readRuntimeProfile } from '@ai-drama-studio/contracts';

@Controller('health')
class HealthController {
  private readonly profile = readRuntimeProfile(process.env);

  @Get()
  getHealth() {
    return { status: 'ok', ...this.profile };
  }
}

@Module({ controllers: [HealthController] })
export class HealthModule {}
