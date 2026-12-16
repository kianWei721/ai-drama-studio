import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AssetsModule } from './modules/assets/assets.module.ts';
import { AuthModule } from './modules/auth/auth.module.ts';
import { PlanModule } from './modules/plan/plan.module.ts';
import { StageModule } from './modules/stage/stage.module.ts';
import { ExecutionModule } from './modules/execution/execution.module.ts';
import { BillingModule } from './modules/billing/billing.module.ts';
import { HealthModule } from './modules/health/health.module.ts';
import { IntakeModule } from './modules/intake/intake.module.ts';
import { AgentModule } from './modules/agent/agent.module.ts';
import { MetricsModule } from './modules/metrics/metrics.module.ts';
import { MediaModule } from './modules/media/media.module.ts';
import { RbacGuard, StudioModule } from './studio.module.ts';

@Module({
  imports: [
    StudioModule, AuthModule, AssetsModule, PlanModule, IntakeModule,
    StageModule, ExecutionModule, BillingModule, AgentModule, MetricsModule, MediaModule, HealthModule,
  ],
  providers: [{ provide: APP_GUARD, useClass: RbacGuard }],
})
export class AppModule {}
