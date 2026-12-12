import { Module } from '@nestjs/common';
import { AssetsModule } from './modules/assets/assets.module.ts';
import { PlanModule } from './modules/plan/plan.module.ts';
import { StageModule } from './modules/stage/stage.module.ts';
import { ExecutionModule } from './modules/execution/execution.module.ts';
import { BillingModule } from './modules/billing/billing.module.ts';
import { HealthModule } from './modules/health/health.module.ts';
import { StudioModule } from './studio.module.ts';

@Module({ imports: [StudioModule, AssetsModule, PlanModule, StageModule, ExecutionModule, BillingModule, HealthModule] })
export class AppModule {}
