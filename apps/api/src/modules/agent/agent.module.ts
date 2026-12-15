import { Module } from '@nestjs/common';
import { BillingModule } from '../billing/billing.module.ts';
import { ExecutionModule } from '../execution/execution.module.ts';
import { AgentAuditService } from './agent-audit.service.ts';
import { AgentController } from './agent.controller.ts';
import { AgentPlannerService } from './agent-planner.service.ts';
import { AgentProposalService } from './agent-proposal.service.ts';
import { ToolRegistry } from './tool-registry.ts';

@Module({
  imports: [BillingModule, ExecutionModule],
  controllers: [AgentController],
  providers: [ToolRegistry, AgentAuditService, AgentPlannerService, AgentProposalService],
  exports: [ToolRegistry, AgentAuditService, AgentPlannerService, AgentProposalService],
})
export class AgentModule {}
