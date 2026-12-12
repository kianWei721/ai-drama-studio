import { Module } from '@nestjs/common';
import { PlanModule } from './modules/plan/plan.module.ts';
import { StageModule } from './modules/stage/stage.module.ts';
import { ExecutionModule } from './modules/execution/execution.module.ts';
import { BillingModule } from './modules/billing/billing.module.ts';
import { HealthModule } from './modules/health/health.module.ts';

@Module({ imports: [PlanModule, StageModule, ExecutionModule, BillingModule, HealthModule] })
export class AppModule {}
