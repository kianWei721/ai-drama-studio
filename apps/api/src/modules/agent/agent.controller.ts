import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Req } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  agentAuditFaultRequestSchema,
  agentConfirmExecutionRequestSchema,
  agentConfirmStructureRequestSchema,
  agentPlanRequestSchema,
  agentRecoverBatchRequestSchema,
  agentRejectProposalRequestSchema,
} from '@ai-drama-studio/contracts';
import { apiError, OwnerOnly, parse, ReviewerAllowed, Studio } from '../../studio.module.ts';
import { AgentAuditService } from './agent-audit.service.ts';
import { AgentPlannerService } from './agent-planner.service.ts';
import { AgentProposalService } from './agent-proposal.service.ts';
import { ToolRegistry } from './tool-registry.ts';

const createProposalBodySchema = agentPlanRequestSchema.safeExtend({
  canvasId: z.string().trim().min(1).max(64),
});

const listProposalsQuerySchema = z.strictObject({
  canvasId: z.string().trim().min(1).max(64),
});

const listAuditQuerySchema = z.strictObject({
  canvasId: z.string().trim().min(1).max(64).optional(),
  proposalId: z.string().trim().min(1).max(64).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

@Controller('agent')
export class AgentController {
  constructor(
    @Inject(Studio) private readonly studio: Studio,
    @Inject(ToolRegistry) private readonly registry: ToolRegistry,
    @Inject(AgentAuditService) private readonly audit: AgentAuditService,
    @Inject(AgentPlannerService) private readonly planner: AgentPlannerService,
    @Inject(AgentProposalService) private readonly proposals: AgentProposalService,
  ) {}

  @Get('tools')
  async listTools(@Req() request: FastifyRequest) {
    await this.studio.resolveContext(request);
    return { tools: this.registry.listMetadata() };
  }

  @Get('audit/health')
  async auditHealth(@Req() request: FastifyRequest) {
    await this.studio.resolveContext(request);
    return this.audit.checkHealth();
  }

  @OwnerOnly()
  @Post('audit/fault')
  async toggleAuditFault(@Req() request: FastifyRequest, @Body() body: unknown) {
    if (!this.studio.localBypassAllowed) {
      apiError(404, 'not_found', '接口不存在');
    }
    await this.studio.resolveContext(request);
    const input = parse(agentAuditFaultRequestSchema, body);
    this.audit.setFaultDrill(input.unavailable, input.reason);
    return this.audit.checkHealth();
  }

  @Get('audit')
  async listAudit(@Req() request: FastifyRequest, @Query() rawQuery: Record<string, unknown>) {
    const query = parse(listAuditQuerySchema, {
      ...(rawQuery.canvasId !== undefined && rawQuery.canvasId !== '' ? { canvasId: rawQuery.canvasId } : {}),
      ...(rawQuery.proposalId !== undefined && rawQuery.proposalId !== '' ? { proposalId: rawQuery.proposalId } : {}),
      ...(rawQuery.limit !== undefined && rawQuery.limit !== '' ? { limit: rawQuery.limit } : {}),
    });
    const { scope, principal } = await this.studio.resolveContext(request);
    const logs = await this.audit.listAuditLogs(scope, principal, {
      ...(query.canvasId ? { canvasId: query.canvasId } : {}),
      ...(query.proposalId ? { proposalId: query.proposalId } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });
    return { logs };
  }

  @Get('canvases/:canvasId/context')
  async readContext(@Req() request: FastifyRequest, @Param('canvasId') canvasId: string) {
    const { scope, principal } = await this.studio.resolveContext(request);
    return this.planner.readCanvasContext(scope, principal, canvasId);
  }

  @ReviewerAllowed()
  @HttpCode(200)
  @Post('canvases/:canvasId/preview')
  async preview(
    @Req() request: FastifyRequest,
    @Param('canvasId') canvasId: string,
    @Body() body: unknown,
  ) {
    const input = parse(agentPlanRequestSchema, body);
    const { scope, principal } = await this.studio.resolveContext(request);
    return this.proposals.preview(scope, principal, canvasId, input);
  }

  @Post('proposals')
  async createProposal(@Req() request: FastifyRequest, @Body() body: unknown) {
    const parsed = parse(createProposalBodySchema, body);
    const { canvasId, ...planRequest } = parsed;
    const { scope, principal } = await this.studio.resolveContext(request);
    return this.proposals.createProposal(scope, principal, canvasId, planRequest);
  }

  @Get('proposals')
  async listProposals(@Req() request: FastifyRequest, @Query() rawQuery: Record<string, unknown>) {
    const query = parse(listProposalsQuerySchema, rawQuery);
    const scope = await this.studio.scope(request);
    return this.proposals.listProposals(scope, query.canvasId);
  }

  @Get('proposals/:proposalId')
  async getProposal(@Req() request: FastifyRequest, @Param('proposalId') proposalId: string) {
    const scope = await this.studio.scope(request);
    return this.proposals.getProposal(scope, proposalId);
  }

  @Post('proposals/:proposalId/reject')
  async rejectProposal(
    @Req() request: FastifyRequest,
    @Param('proposalId') proposalId: string,
    @Body() body: unknown,
  ) {
    const input = parse(agentRejectProposalRequestSchema, body ?? {});
    const { scope, principal } = await this.studio.resolveContext(request);
    return this.proposals.rejectProposal(scope, principal, proposalId, input);
  }

  @Post('proposals/:proposalId/confirm-structure')
  async confirmStructure(
    @Req() request: FastifyRequest,
    @Param('proposalId') proposalId: string,
    @Body() body: unknown,
  ) {
    const input = parse(agentConfirmStructureRequestSchema, body);
    const { scope, principal } = await this.studio.resolveContext(request);
    return this.proposals.confirmStructure(scope, principal, proposalId, input);
  }

  @Post('proposals/:proposalId/confirm-execution')
  async confirmExecution(
    @Req() request: FastifyRequest,
    @Param('proposalId') proposalId: string,
    @Body() body: unknown,
  ) {
    const input = parse(agentConfirmExecutionRequestSchema, body);
    const { scope, principal } = await this.studio.resolveContext(request);
    return this.proposals.confirmExecution(scope, principal, proposalId, input);
  }

  @Post('proposals/:proposalId/recover')
  async recoverBatch(
    @Req() request: FastifyRequest,
    @Param('proposalId') proposalId: string,
    @Body() body: unknown,
  ) {
    const input = parse(agentRecoverBatchRequestSchema, body);
    const { scope, principal } = await this.studio.resolveContext(request);
    return this.proposals.recoverBatch(scope, principal, proposalId, input);
  }
}
