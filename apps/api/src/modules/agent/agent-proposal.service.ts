import { Inject, Injectable } from '@nestjs/common';
import { and, eq, inArray } from 'drizzle-orm';
import {
  AgentRepository, CanvasRevConflictError, CanvasRunActiveError, StageRepository,
  canvas, ledger, membership, nodeTask, run, tenant,
} from '@ai-drama-studio/db';
import type {
  AgentBatchItemRow, AgentProposalRow, Db, RepositoryScope,
} from '@ai-drama-studio/db';
import {
  agentBatchItemViewSchema, agentPreviewResponseSchema, agentProposalViewSchema,
  commandBindingSchema, sanitizeDiagnosticText,
} from '@ai-drama-studio/contracts';
import type {
  AgentBatchItemView, AgentConfirmExecutionRequest, AgentConfirmStructureRequest,
  AgentPlanRequest, AgentPreviewResponse, AgentProposalStatus, AgentProposalView,
  AgentRecoverBatchRequest, AgentRejectProposalRequest, Binding, RunEstimate,
} from '@ai-drama-studio/contracts';
import {
  GraphCommandValidationError, canonicalizeAgentBaseState, classifyBatchItemRecovery,
} from '@ai-drama-studio/domain';
import { hashKey, liveScope, repositoryConnection } from '@ai-drama-studio/worker';
import { wireGraph, wireNode } from '../../serializers.ts';
import { apiError, found, Studio } from '../../studio.module.ts';
import type { RequestPrincipal } from '../../studio.module.ts';
import { Estimates } from '../billing/billing.module.ts';
import { RunSubmissionService } from '../execution/execution.module.ts';
import { AgentAuditService } from './agent-audit.service.ts';
import { AgentPlannerService } from './agent-planner.service.ts';
import { ToolRegistry } from './tool-registry.ts';

const PROPOSAL_TTL_MS = 15 * 60_000;

class ProposalAccessDeniedError extends Error {
  readonly code: string;
  readonly proposalId: string;
  readonly canvasId: string;
  readonly toolId: string;
  readonly toolVersion: string;
  readonly payloadSummary: Record<string, unknown>;

  constructor(params: {
    code: string;
    message: string;
    proposalId: string;
    canvasId: string;
    toolId: string;
    toolVersion: string;
    payloadSummary: Record<string, unknown>;
  }) {
    super(params.message);
    this.name = 'ProposalAccessDeniedError';
    this.code = params.code;
    this.proposalId = params.proposalId;
    this.canvasId = params.canvasId;
    this.toolId = params.toolId;
    this.toolVersion = params.toolVersion;
    this.payloadSummary = params.payloadSummary;
  }
}

function wireBatchItem(
  row: AgentBatchItemRow,
  flags?: { retryEligible?: boolean; requiresManualCheck?: boolean },
): AgentBatchItemView {
  return agentBatchItemViewSchema.parse({
    id: row.id,
    seq: row.seq,
    phase: row.phase,
    itemKind: row.itemKind,
    targetNodeId: row.targetNodeId ?? null,
    idemKey: row.idemKey,
    status: row.status,
    attemptCount: row.attemptCount,
    linkedRunId: row.linkedRunId ?? null,
    linkedTaskId: row.linkedTaskId ?? null,
    lastErrorCode: row.lastErrorCode ?? null,
    lastErrorSummary: sanitizeDiagnosticText(row.lastErrorSummary, 500),
    reconciledAt: row.reconciledAt ? row.reconciledAt.toISOString() : null,
    ...(flags?.retryEligible !== undefined ? { retryEligible: flags.retryEligible } : {}),
    ...(flags?.requiresManualCheck !== undefined ? { requiresManualCheck: flags.requiresManualCheck } : {}),
  });
}

function wireProposal(
  row: AgentProposalRow,
  items: readonly AgentBatchItemRow[],
  flagsByItemId?: ReadonlyMap<string, { retryEligible?: boolean; requiresManualCheck?: boolean }>,
): AgentProposalView {
  return agentProposalViewSchema.parse({
    id: row.id,
    productionId: row.productionId,
    canvasId: row.canvasId,
    createdBy: row.createdBy ?? null,
    createdRole: row.createdRole,
    toolId: row.toolId,
    toolVersion: row.toolVersion,
    plannerMode: row.plannerMode,
    userInstruction: row.userInstruction,
    summary: row.summary,
    baseCanvasRev: Number(row.baseCanvasRev),
    baseStateDigest: row.baseStateDigest,
    appliedCanvasRev: row.appliedCanvasRev !== null ? Number(row.appliedCanvasRev) : null,
    commands: row.commandsJson,
    preview: row.previewJson,
    executionScopeNodeIds: row.executionScopeNodeIds,
    estimatedPoints: Number(row.estimatedPoints),
    estimateCurrency: row.estimateCurrency,
    previewQuoteDigest: row.previewQuoteDigest ?? null,
    executionQuoteDigest: row.executionQuoteDigest ?? null,
    executionPoints: row.executionPoints !== null ? Number(row.executionPoints) : null,
    status: row.status,
    linkedRunId: row.linkedRunId ?? null,
    expiresAt: row.expiresAt.toISOString(),
    rejectedAt: row.rejectedAt ? row.rejectedAt.toISOString() : null,
    rejectedBy: row.rejectedBy ?? null,
    rejectionReason: row.rejectionReason ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    batchItems: items.map((item) => wireBatchItem(item, flagsByItemId?.get(item.id))),
  });
}

function summarizeProposalStatusFromItems(
  currentStatus: AgentProposalStatus,
  items: readonly { phase: string; status: string }[],
): AgentProposalStatus {
  const execItems = items.filter((item) => item.phase === 'execution');
  if (!execItems.length) return currentStatus;
  if (execItems.some((item) => item.status === 'in_flight' || item.status === 'unknown')) return 'executing';
  if (execItems.every((item) => item.status === 'completed' || item.status === 'skipped')) return 'completed';
  const failedCount = execItems.filter((item) => item.status === 'failed').length;
  const completedCount = execItems.filter((item) => item.status === 'completed').length;
  if (failedCount > 0) return completedCount > 0 ? 'partially_failed' : 'failed';
  return currentStatus;
}

@Injectable()
export class AgentProposalService {
  constructor(
    @Inject(Studio) private readonly studio: Studio,
    @Inject(Estimates) private readonly estimates: Estimates,
    @Inject(RunSubmissionService) private readonly runSubmission: RunSubmissionService,
    @Inject(ToolRegistry) private readonly registry: ToolRegistry,
    @Inject(AgentAuditService) private readonly audit: AgentAuditService,
    @Inject(AgentPlannerService) private readonly planner: AgentPlannerService,
  ) {}

  private engineMediaKindMap() {
    return new Map(
      this.studio.config.ports.vendorAdapterRegistry.list().map((entry) => [entry.engineId, entry.mediaKind]),
    );
  }

  /**
   * 在持有 tenant/canvas 行锁的事务外统一补记权限拒绝审计，避免跨连接 FK 锁等待自死锁。
   */
  private async runTxWithDeniedAudit<T>(
    scope: RepositoryScope,
    principal: RequestPrincipal,
    work: (db: Db) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.studio.transaction(work);
    } catch (error) {
      if (error instanceof ProposalAccessDeniedError) {
        await this.audit.recordBestEffort(scope, {
          proposalId: error.proposalId,
          canvasId: error.canvasId,
          actorUserId: principal.userId,
          actorRole: principal.role,
          eventKind: 'tool_rejected',
          toolId: error.toolId,
          toolVersion: error.toolVersion,
          outcome: 'rejected',
          errorCode: error.code,
          errorSummary: error.message,
          payloadSummary: error.payloadSummary,
        });
        apiError(403, error.code, error.message);
      }
      throw error;
    }
  }

  private async assertActorCanOperateProposal(
    db: Db,
    scope: RepositoryScope,
    principal: RequestPrincipal,
    proposal: AgentProposalRow,
    toolId?: string,
  ) {
    const deny = (code: string, message: string): never => {
      throw new ProposalAccessDeniedError({
        code,
        message,
        proposalId: proposal.id,
        canvasId: proposal.canvasId,
        toolId: toolId ?? proposal.toolId,
        toolVersion: proposal.toolVersion,
        payloadSummary: { createdBy: proposal.createdBy, createdRole: proposal.createdRole },
      });
    };

    if (principal.role === 'reviewer') {
      return deny('forbidden', '只读审片角色无权操作或确认受控提案');
    }
    if (!principal.isLocalBypass && principal.userId) {
      const [member] = await db.select({ role: membership.role }).from(membership).where(and(
        liveScope(membership, scope),
        eq(membership.userId, principal.userId),
      ));
      if (!member || member.role === 'reviewer') {
        return deny('permission_changed', '当前账号权限已变更，旧提案确认已被拒绝');
      }
      if (member.role !== 'owner' && proposal.createdBy !== principal.userId) {
        return deny('forbidden', '仅提案创建者或工作区所有者可确认或取消该提案');
      }
      return;
    }
    if (!principal.isLocalBypass && principal.role !== 'owner' && proposal.createdBy !== principal.userId) {
      return deny('forbidden', '仅提案创建者或工作区所有者可确认或取消该提案');
    }
  }

  /**
   * 决策 2A：纯只读无落库预览接口，reviewer 及审计熔断期间均可安全调用。
   */
  async preview(
    scope: RepositoryScope,
    principal: RequestPrincipal,
    canvasId: string,
    request: AgentPlanRequest,
  ): Promise<AgentPreviewResponse> {
    const [compiled, auditHealth] = await Promise.all([
      this.planner.compilePlan(scope, principal, canvasId, request),
      this.audit.checkHealth(),
    ]);
    return agentPreviewResponseSchema.parse({
      dryRun: true,
      persisted: false,
      canvasId: compiled.canvasId,
      canvasRev: compiled.canvasRev,
      baseStateDigest: compiled.baseStateDigest,
      toolId: compiled.toolId,
      toolVersion: compiled.toolVersion,
      plannerMode: compiled.plannerMode,
      commands: compiled.commands,
      preview: compiled.preview,
      auditAvailable: auditHealth.available,
    });
  }

  async createProposal(
    scope: RepositoryScope,
    principal: RequestPrincipal,
    canvasId: string,
    request: AgentPlanRequest,
  ): Promise<{ proposal: AgentProposalView }> {
    if (principal.role === 'reviewer') {
      apiError(403, 'forbidden', '只读审片角色无权创建持久化提案，请使用只读预览接口');
    }
    await this.audit.assertWriteAvailable();
    const compiled = await this.planner.compilePlan(scope, principal, canvasId, request);

    const { proposal, items } = await this.studio.transaction(async (db) => {
      await db.select({ id: tenant.tenantId }).from(tenant).where(liveScope(tenant, scope)).for('update');
      const [stage] = await db.select().from(canvas)
        .where(and(liveScope(canvas, scope), eq(canvas.id, canvasId))).for('update');
      const lockedCanvas = found(stage, '画布');
      if (Number(lockedCanvas.rev) !== compiled.canvasRev) {
        apiError(409, 'canvas_rev_conflict', '提案生成期间画布已更新，请重新生成提案', false, {
          serverRev: Number(lockedCanvas.rev),
        });
      }

      const repo = new AgentRepository(db, scope);
      const expiresAt = new Date(Date.now() + PROPOSAL_TTL_MS);
      const structureBatchIdemKey = hashKey({
        scope,
        canvasId,
        baseStateDigest: compiled.baseStateDigest,
        commands: compiled.commands,
        nonce: `${Date.now()}:${Math.random()}`,
      });
      const created = await repo.createProposalWithInitialItem({
        productionId: compiled.productionId,
        canvasId: compiled.canvasId,
        createdBy: principal.userId,
        createdRole: principal.role,
        toolId: compiled.toolId,
        toolVersion: compiled.toolVersion,
        plannerMode: compiled.plannerMode,
        userInstruction: compiled.userInstruction,
        summary: compiled.preview.summary,
        baseCanvasRev: compiled.canvasRev,
        baseStateDigest: compiled.baseStateDigest,
        commands: compiled.commands,
        preview: compiled.preview,
        executionScopeNodeIds: compiled.executionScopeNodeIds,
        estimatedPoints: compiled.estimatedPoints,
        estimateCurrency: compiled.estimateCurrency,
        previewQuoteDigest: compiled.previewQuoteDigest,
        expiresAt,
        structureBatchIdemKey,
      });

      await this.audit.appendInTx(db, scope, {
        proposalId: created.proposal.id,
        canvasId: compiled.canvasId,
        actorUserId: principal.userId,
        actorRole: principal.role,
        eventKind: 'proposal_created',
        toolId: compiled.toolId,
        toolVersion: compiled.toolVersion,
        outcome: 'succeeded',
        payloadSummary: {
          plannerMode: compiled.plannerMode,
          baseCanvasRev: compiled.canvasRev,
          commandCount: compiled.commands.length,
          skippedPinnedCount: compiled.preview.skippedPinnedItems.length,
          executionNodeCount: compiled.executionScopeNodeIds.length,
          estimatedPoints: compiled.estimatedPoints,
        },
      });
      return created;
    });

    return { proposal: wireProposal(proposal, items) };
  }

  async listProposals(scope: RepositoryScope, canvasId: string): Promise<{ proposals: AgentProposalView[] }> {
    const [stage] = await this.studio.db.select({ id: canvas.id }).from(canvas)
      .where(and(liveScope(canvas, scope), eq(canvas.id, canvasId)));
    found(stage, '画布');
    const repo = new AgentRepository(this.studio.db, scope);
    const proposals = await repo.listProposalsByCanvas(canvasId, 30);
    const items = await repo.listBatchItemsByProposalIds(proposals.map((p) => p.id));
    const itemsByProposal = new Map<string, AgentBatchItemRow[]>();
    for (const item of items) {
      const list = itemsByProposal.get(item.proposalId) ?? [];
      list.push(item);
      itemsByProposal.set(item.proposalId, list);
    }
    return {
      proposals: proposals.map((p) => wireProposal(p, itemsByProposal.get(p.id) ?? [])),
    };
  }

  async getProposal(scope: RepositoryScope, proposalId: string): Promise<{ proposal: AgentProposalView }> {
    const repo = new AgentRepository(this.studio.db, scope);
    const proposal = found(await repo.getProposal(proposalId), '受控提案');
    const items = await repo.listBatchItems(proposal.id);
    return { proposal: wireProposal(proposal, items) };
  }

  async rejectProposal(
    scope: RepositoryScope,
    principal: RequestPrincipal,
    proposalId: string,
    input: AgentRejectProposalRequest,
  ): Promise<{ proposal: AgentProposalView }> {
    await this.audit.assertWriteAvailable();
    const result = await this.runTxWithDeniedAudit(scope, principal, async (db) => {
      const repo = new AgentRepository(db, scope);
      const initial = found(await repo.getProposal(proposalId), '受控提案');
      await db.select({ id: tenant.tenantId }).from(tenant).where(liveScope(tenant, scope)).for('update');
      await db.select({ id: canvas.id }).from(canvas)
        .where(and(liveScope(canvas, scope), eq(canvas.id, initial.canvasId))).for('update');
      const proposal = found(await repo.lockProposal(proposalId), '受控提案');
      await this.assertActorCanOperateProposal(db, scope, principal, proposal);

      if (proposal.status === 'rejected') {
        const items = await repo.listBatchItems(proposal.id);
        return { proposal, items };
      }
      if (proposal.status !== 'pending_structure' && proposal.status !== 'structure_applied') {
        apiError(409, 'invalid_proposal_state', `当前提案状态（${proposal.status}）不可取消`);
      }

      const nextStatus: AgentProposalStatus = proposal.status === 'pending_structure' ? 'rejected' : 'completed';
      const reason = input.reason?.trim() || (proposal.status === 'pending_structure' ? '用户取消提案（无任何画布写入）' : '用户跳过付费生成，仅保留已应用结构');
      const updated = await repo.updateProposal(proposal.id, {
        status: nextStatus,
        rejectedAt: new Date(),
        rejectedBy: principal.userId ?? principal.displayName,
        rejectionReason: reason,
      });
      const items = await repo.listBatchItems(proposal.id);
      for (const item of items) {
        if (item.status === 'pending') {
          await repo.updateBatchItem(item.id, { status: 'skipped' });
        }
      }
      await this.audit.appendInTx(db, scope, {
        proposalId: proposal.id,
        canvasId: proposal.canvasId,
        actorUserId: principal.userId,
        actorRole: principal.role,
        eventKind: 'proposal_rejected',
        toolId: proposal.toolId,
        toolVersion: proposal.toolVersion,
        outcome: 'rejected',
        payloadSummary: { previousStatus: proposal.status, nextStatus, reason },
      });
      return { proposal: updated, items: await repo.listBatchItems(proposal.id) };
    });

    return { proposal: wireProposal(result.proposal, result.items) };
  }

  /**
   * F33/F34 阶段一：确认应用结构变更。校验版本+状态摘要+权限+审计，幂等防重，落盘后重算正式付费报价。
   */
  async confirmStructure(
    scope: RepositoryScope,
    principal: RequestPrincipal,
    proposalId: string,
    rawInput: AgentConfirmStructureRequest,
  ) {
    const { metadata, input } = this.registry.resolveAndValidate<AgentConfirmStructureRequest>(
      'canvas.apply_structure_proposal',
      principal,
      rawInput,
    );
    await this.audit.assertWriteAvailable();
    const tokenHash = hashKey(input.confirmToken);

    const outcome = await this.runTxWithDeniedAudit(scope, principal, async (db) => {
      const repo = new AgentRepository(db, scope);
      const initial = found(await repo.getProposal(proposalId), '受控提案');
      await db.select({ id: tenant.tenantId }).from(tenant).where(liveScope(tenant, scope)).for('update');
      const [stageRow] = await db.select().from(canvas)
        .where(and(liveScope(canvas, scope), eq(canvas.id, initial.canvasId))).for('update');
      const lockedCanvas = found(stageRow, '画布');
      const proposal = found(await repo.lockProposal(proposalId), '受控提案');

      await this.assertActorCanOperateProposal(db, scope, principal, proposal, metadata.toolId);

      // F34 重复确认幂等回执（G01）
      if (proposal.structureConfirmToken) {
        if (proposal.structureConfirmToken === input.confirmToken) {
          await this.audit.appendInTx(db, scope, {
            proposalId: proposal.id,
            canvasId: proposal.canvasId,
            actorUserId: principal.userId,
            actorRole: principal.role,
            eventKind: 'structure_confirmed',
            toolId: metadata.toolId,
            toolVersion: metadata.version,
            outcome: 'replayed',
            clientTokenHash: tokenHash,
            payloadSummary: { appliedCanvasRev: proposal.appliedCanvasRev },
          });
          const items = await repo.listBatchItems(proposal.id);
          const graph = found(await new StageRepository(db, scope).getCanvas(proposal.canvasId), '画布');
          return { kind: 'ok' as const, replayed: true, proposal, items, graph };
        }
        await this.audit.appendInTx(db, scope, {
          proposalId: proposal.id,
          canvasId: proposal.canvasId,
          actorUserId: principal.userId,
          actorRole: principal.role,
          eventKind: 'structure_conflict',
          toolId: metadata.toolId,
          toolVersion: metadata.version,
          outcome: 'conflict',
          clientTokenHash: tokenHash,
          errorCode: 'proposal_already_consumed',
          errorSummary: '该提案结构变更已被其他确认令牌执行，禁止重复确认',
          payloadSummary: { status: proposal.status },
        });
        return {
          kind: 'conflict' as const,
          code: 'proposal_already_consumed',
          message: '该提案结构变更已被其他确认令牌执行，禁止重复确认',
          details: { status: proposal.status },
          proposal,
        };
      }

      if (proposal.status !== 'pending_structure') {
        return {
          kind: 'conflict' as const,
          code: 'invalid_proposal_state',
          message: `提案当前状态（${proposal.status}）不可确认结构变更`,
          details: { status: proposal.status },
          proposal,
        };
      }

      if (Date.now() > proposal.expiresAt.getTime()) {
        const expired = await repo.updateProposal(proposal.id, { status: 'expired' });
        await this.audit.appendInTx(db, scope, {
          proposalId: proposal.id,
          canvasId: proposal.canvasId,
          actorUserId: principal.userId,
          actorRole: principal.role,
          eventKind: 'structure_conflict',
          toolId: metadata.toolId,
          toolVersion: metadata.version,
          outcome: 'conflict',
          clientTokenHash: tokenHash,
          errorCode: 'proposal_expired',
          errorSummary: '提案已过期，已拒绝旧确认',
          payloadSummary: { expiresAt: proposal.expiresAt.toISOString() },
        });
        return {
          kind: 'expired' as const,
          proposal: expired,
        };
      }

      const stageRepo = new StageRepository(db, scope);
      const currentGraph = found(await stageRepo.getCanvas(proposal.canvasId), '画布');
      const serverRev = Number(lockedCanvas.rev);
      const currentWiredNodes = currentGraph.nodes.map(wireNode);
      const currentBindings: Binding[] = currentGraph.bindings.map(({ sourceNodeId, targetNodeId, inputSlot, position }) =>
        commandBindingSchema.parse({ sourceNodeId, targetNodeId, inputSlot, position }));
      const currentDigest = hashKey(canonicalizeAgentBaseState(serverRev, currentWiredNodes, currentBindings));

      if (serverRev !== Number(proposal.baseCanvasRev) || currentDigest !== proposal.baseStateDigest) {
        await this.audit.appendInTx(db, scope, {
          proposalId: proposal.id,
          canvasId: proposal.canvasId,
          actorUserId: principal.userId,
          actorRole: principal.role,
          eventKind: 'structure_conflict',
          toolId: metadata.toolId,
          toolVersion: metadata.version,
          outcome: 'conflict',
          clientTokenHash: tokenHash,
          errorCode: 'proposal_conflict',
          errorSummary: serverRev !== Number(proposal.baseCanvasRev)
            ? `画布版本已从 v${proposal.baseCanvasRev} 变为 v${serverRev}，已拒绝旧确认`
            : '节点版本或锁定状态已变化，已拒绝旧确认',
          payloadSummary: {
            expectedCanvasRev: Number(proposal.baseCanvasRev),
            serverRev,
            digestChanged: currentDigest !== proposal.baseStateDigest,
          },
        });
        return {
          kind: 'conflict' as const,
          code: 'proposal_conflict',
          message: serverRev !== Number(proposal.baseCanvasRev)
            ? `提案后画布版本已更新至 v${serverRev}，旧确认已拒绝，请重新生成提案`
            : '提案后节点版本、参数或锁定状态已变化，旧确认已拒绝，请重新生成提案',
          details: { serverRev, expectedCanvasRev: Number(proposal.baseCanvasRev) },
          proposal,
        };
      }

      let appliedCanvasRev = serverRev;
      if (proposal.commandsJson.length > 0) {
        try {
          const applied = await stageRepo.applyCanvasCommands(proposal.canvasId, {
            expectedCanvasRev: Number(proposal.baseCanvasRev),
            dryRun: false,
            commands: proposal.commandsJson,
            engineMediaKindById: this.engineMediaKindMap(),
          });
          appliedCanvasRev = applied.canvasRev;
        } catch (error) {
          if (error instanceof CanvasRevConflictError) {
            apiError(409, 'proposal_conflict', error.message, false, { serverRev: error.serverRev });
          }
          if (error instanceof CanvasRunActiveError) {
            apiError(409, 'run_active', error.message, true);
          }
          if (error instanceof GraphCommandValidationError) {
            apiError(error.status, error.code, error.message);
          }
          throw error;
        }
      }

      const existingItems = await repo.listBatchItems(proposal.id);
      const structureItem = existingItems.find((item) => item.seq === 0);
      if (structureItem) {
        await repo.updateBatchItem(structureItem.id, {
          status: proposal.commandsJson.length > 0 ? 'completed' : 'skipped',
          attemptCount: structureItem.attemptCount + 1,
          reconciledAt: new Date(),
        });
      }

      let nextStatus: AgentProposalStatus = 'completed';
      let executionQuoteDigest: string | null = null;
      let executionPoints: number | null = null;
      let estimateCurrency = proposal.estimateCurrency;

      if (proposal.executionScopeNodeIds.length > 0) {
        // 关键衔接：在结构落盘后的最新 DB 状态上重新计算正式 executionQuoteDigest，等待第二阶段付费确认
        const { estimate } = await this.estimates.prepare(db, scope, proposal.canvasId, proposal.executionScopeNodeIds);
        executionQuoteDigest = estimate.quoteDigest;
        executionPoints = estimate.totalPoints;
        estimateCurrency = estimate.currency;
        nextStatus = 'structure_applied';

        const executionBatchInputs = proposal.executionScopeNodeIds.map((nodeId, idx) => ({
          proposalId: proposal.id,
          canvasId: proposal.canvasId,
          seq: idx + 1,
          phase: 'execution' as const,
          itemKind: 'node_generation' as const,
          targetNodeId: nodeId,
          idemKey: hashKey({ scope, proposalId: proposal.id, seq: idx + 1, targetNodeId: nodeId }),
          status: 'pending' as const,
        }));
        await repo.insertBatchItems(executionBatchInputs);
      }

      const updatedProposal = await repo.updateProposal(proposal.id, {
        appliedCanvasRev,
        executionQuoteDigest,
        executionPoints,
        estimateCurrency,
        status: nextStatus,
        structureConfirmToken: input.confirmToken,
      });

      await this.audit.appendInTx(db, scope, {
        proposalId: proposal.id,
        canvasId: proposal.canvasId,
        actorUserId: principal.userId,
        actorRole: principal.role,
        eventKind: 'structure_confirmed',
        toolId: metadata.toolId,
        toolVersion: metadata.version,
        outcome: 'succeeded',
        clientTokenHash: tokenHash,
        payloadSummary: {
          appliedCanvasRev,
          nextStatus,
          executionNodeCount: proposal.executionScopeNodeIds.length,
          executionPoints,
        },
      });

      const updatedItems = await repo.listBatchItems(proposal.id);
      const updatedGraph = found(await stageRepo.getCanvas(proposal.canvasId), '画布');
      return { kind: 'ok' as const, replayed: false, proposal: updatedProposal, items: updatedItems, graph: updatedGraph };
    });

    if (outcome.kind === 'expired') {
      apiError(409, 'proposal_expired', '提案已过期，请基于最新画布重新生成提案');
    }
    if (outcome.kind === 'conflict') {
      apiError(409, outcome.code, outcome.message, false, outcome.details);
    }

    return {
      replayed: outcome.replayed,
      proposal: wireProposal(outcome.proposal, outcome.items),
      ...wireGraph(outcome.graph),
    };
  }

  /**
   * F33/F34 阶段二：独立付费生成确认。必须核验结构已落地、版本未漂移、正式 quoteDigest 与点数上限匹配后才冻结并建 Run。
   */
  async confirmExecution(
    scope: RepositoryScope,
    principal: RequestPrincipal,
    proposalId: string,
    rawInput: AgentConfirmExecutionRequest,
  ) {
    const { metadata, input } = this.registry.resolveAndValidate<AgentConfirmExecutionRequest>(
      'canvas.execute_generation_proposal',
      principal,
      rawInput,
    );
    await this.audit.assertWriteAvailable();
    const tokenHash = hashKey(input.confirmToken);

    const outcome = await this.runTxWithDeniedAudit(scope, principal, async (db) => {
      const repo = new AgentRepository(db, scope);
      const initial = found(await repo.getProposal(proposalId), '受控提案');
      await db.select({ id: tenant.tenantId }).from(tenant).where(liveScope(tenant, scope)).for('update');
      const [stageRow] = await db.select().from(canvas)
        .where(and(liveScope(canvas, scope), eq(canvas.id, initial.canvasId))).for('update');
      const lockedCanvas = found(stageRow, '画布');
      const proposal = found(await repo.lockProposal(proposalId), '受控提案');

      await this.assertActorCanOperateProposal(db, scope, principal, proposal, metadata.toolId);

      // 重复付费确认防重（G01/F34）
      if (proposal.executionConfirmToken) {
        if (proposal.executionConfirmToken === input.confirmToken && proposal.linkedRunId) {
          await this.audit.appendInTx(db, scope, {
            proposalId: proposal.id,
            canvasId: proposal.canvasId,
            actorUserId: principal.userId,
            actorRole: principal.role,
            eventKind: 'execution_confirmed',
            toolId: metadata.toolId,
            toolVersion: metadata.version,
            outcome: 'replayed',
            clientTokenHash: tokenHash,
            payloadSummary: { runId: proposal.linkedRunId },
          });
          const [existingRun] = await db.select({ id: run.id, status: run.status }).from(run).where(and(
            liveScope(run, scope),
            eq(run.id, proposal.linkedRunId),
          ));
          const items = await repo.listBatchItems(proposal.id);
          return {
            kind: 'replayed' as const,
            proposal,
            items,
            runId: proposal.linkedRunId,
            runStatus: existingRun?.status ?? 'running',
          };
        }
        await this.audit.appendInTx(db, scope, {
          proposalId: proposal.id,
          canvasId: proposal.canvasId,
          actorUserId: principal.userId,
          actorRole: principal.role,
          eventKind: 'execution_conflict',
          toolId: metadata.toolId,
          toolVersion: metadata.version,
          outcome: 'conflict',
          clientTokenHash: tokenHash,
          errorCode: 'proposal_already_consumed',
          errorSummary: '该提案付费执行已被其他确认令牌提交，禁止重复扣费',
          payloadSummary: { status: proposal.status, linkedRunId: proposal.linkedRunId },
        });
        return {
          kind: 'conflict' as const,
          code: 'proposal_already_consumed',
          message: '该提案付费执行已被其他确认令牌提交，禁止重复扣费',
          details: { status: proposal.status, linkedRunId: proposal.linkedRunId },
        };
      }

      if (proposal.status !== 'structure_applied' || !proposal.executionScopeNodeIds.length || !proposal.executionQuoteDigest) {
        return {
          kind: 'conflict' as const,
          code: 'invalid_proposal_state',
          message: '请先完成阶段一结构变更确认，且提案包含待生成节点后再确认付费生成',
          details: { status: proposal.status },
        };
      }

      if (Date.now() > proposal.expiresAt.getTime()) {
        await repo.updateProposal(proposal.id, { status: 'expired' });
        await this.audit.appendInTx(db, scope, {
          proposalId: proposal.id,
          canvasId: proposal.canvasId,
          actorUserId: principal.userId,
          actorRole: principal.role,
          eventKind: 'execution_conflict',
          toolId: metadata.toolId,
          toolVersion: metadata.version,
          outcome: 'conflict',
          clientTokenHash: tokenHash,
          errorCode: 'proposal_expired',
          errorSummary: '提案已过期，拒绝付费执行',
        });
        return { kind: 'expired' as const };
      }

      const serverRev = Number(lockedCanvas.rev);
      if (proposal.appliedCanvasRev === null || serverRev !== Number(proposal.appliedCanvasRev)) {
        await this.audit.appendInTx(db, scope, {
          proposalId: proposal.id,
          canvasId: proposal.canvasId,
          actorUserId: principal.userId,
          actorRole: principal.role,
          eventKind: 'execution_conflict',
          toolId: metadata.toolId,
          toolVersion: metadata.version,
          outcome: 'conflict',
          clientTokenHash: tokenHash,
          errorCode: 'proposal_conflict',
          errorSummary: `画布已从 v${proposal.appliedCanvasRev} 更新至 v${serverRev}，已拒绝旧付费确认`,
          payloadSummary: { appliedCanvasRev: proposal.appliedCanvasRev, serverRev },
        });
        return {
          kind: 'conflict' as const,
          code: 'proposal_conflict',
          message: `画布版本已变更为 v${serverRev}，付费确认已拒绝，请重新核对并提案`,
          details: { serverRev, appliedCanvasRev: proposal.appliedCanvasRev },
        };
      }

      const { estimate } = await this.estimates.prepare(db, scope, proposal.canvasId, proposal.executionScopeNodeIds);
      if (
        estimate.quoteDigest !== proposal.executionQuoteDigest
        || estimate.quoteDigest !== input.expectedQuoteDigest
        || estimate.totalPoints > input.maxAcceptedPoints
      ) {
        await this.audit.appendInTx(db, scope, {
          proposalId: proposal.id,
          canvasId: proposal.canvasId,
          actorUserId: principal.userId,
          actorRole: principal.role,
          eventKind: 'execution_conflict',
          toolId: metadata.toolId,
          toolVersion: metadata.version,
          outcome: 'conflict',
          clientTokenHash: tokenHash,
          errorCode: 'quote_changed',
          errorSummary: '报价摘要或点数上限与当前最新报价不匹配，已拒绝扣费生成',
          payloadSummary: {
            expectedPoints: input.maxAcceptedPoints,
            serverTotalPoints: estimate.totalPoints,
          },
        });
        return {
          kind: 'conflict' as const,
          code: 'quote_changed',
          message: '报价已变化或超出您确认的点数上限，已拒绝扣费执行',
          details: {
            serverQuoteDigest: estimate.quoteDigest,
            serverTotalPoints: estimate.totalPoints,
          },
        };
      }

      const runClientToken = hashKey({ scope, proposalId: proposal.id, phase: 'execution' });
      const submitted = await this.runSubmission.createInLockedTx(db, scope, proposal.productionId, {
        canvasId: proposal.canvasId,
        scopeNodeIds: proposal.executionScopeNodeIds,
        clientToken: runClientToken,
        quoteDigest: estimate.quoteDigest,
      });

      const taskByNodeId = new Map(submitted.tasks.map((t) => [t.nodeId, t]));
      const items = await repo.listBatchItems(proposal.id);
      for (const item of items) {
        if (item.phase !== 'execution' || !item.targetNodeId) continue;
        const linkedTask = taskByNodeId.get(item.targetNodeId);
        await repo.updateBatchItem(item.id, {
          status: 'in_flight',
          attemptCount: item.attemptCount + 1,
          linkedRunId: submitted.run.id,
          linkedTaskId: linkedTask?.id ?? null,
          lastErrorCode: null,
          lastErrorSummary: null,
        });
      }

      const updatedProposal = await repo.updateProposal(proposal.id, {
        status: 'executing',
        executionConfirmToken: input.confirmToken,
        linkedRunId: submitted.run.id,
        executionPoints: estimate.totalPoints,
      });

      await this.audit.appendInTx(db, scope, {
        proposalId: proposal.id,
        canvasId: proposal.canvasId,
        actorUserId: principal.userId,
        actorRole: principal.role,
        eventKind: 'execution_confirmed',
        toolId: metadata.toolId,
        toolVersion: metadata.version,
        outcome: 'succeeded',
        clientTokenHash: tokenHash,
        payloadSummary: {
          runId: submitted.run.id,
          taskCount: submitted.tasks.length,
          totalPoints: estimate.totalPoints,
          currency: estimate.currency,
        },
      });

      return {
        kind: 'created' as const,
        proposal: updatedProposal,
        items: await repo.listBatchItems(proposal.id),
        submitted,
      };
    });

    if (outcome.kind === 'expired') {
      apiError(409, 'proposal_expired', '提案已过期，请重新生成提案');
    }
    if (outcome.kind === 'conflict') {
      apiError(409, outcome.code, outcome.message, false, outcome.details);
    }
    if (outcome.kind === 'replayed') {
      return {
        replayed: true,
        proposal: wireProposal(outcome.proposal, outcome.items),
        run: { id: outcome.runId, status: outcome.runStatus },
      };
    }

    // 事务已提交冻结与任务：投递 BullMQ；若投递中断则将批处理项置为 unknown 供 F36 先查后动恢复（严禁重复扣费）
    try {
      await this.runSubmission.enqueueRun(
        scope,
        outcome.submitted.productionId,
        outcome.proposal.canvasId,
        outcome.submitted.run.id,
        { key: outcome.submitted.receiptKey, digest: outcome.submitted.digest },
      );
    } catch (error) {
      const repo = new AgentRepository(this.studio.db, scope);
      for (const item of outcome.items) {
        if (item.phase === 'execution') {
          await repo.updateBatchItem(item.id, {
            status: 'unknown',
            lastErrorCode: 'enqueue_failed',
            lastErrorSummary: '任务已冻结落库但队列投递中断，请先执行恢复核查（禁止盲目重放）',
          }).catch(() => {});
        }
      }
      apiError(
        503,
        'enqueue_failed',
        '任务与积分冻结已落库，但队列投递中断。请点击「核查真实状态」补投原任务，切勿重复发起扣费',
        true,
        {
          proposalId: outcome.proposal.id,
          runId: outcome.submitted.run.id,
          reason: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error), 160),
        },
      );
    }

    return {
      replayed: false,
      proposal: wireProposal(outcome.proposal, outcome.items),
      run: {
        id: outcome.submitted.run.id,
        status: outcome.submitted.run.status,
      },
      tasks: outcome.submitted.tasks.map(({ id, nodeId, status, progress }) => ({
        id, nodeId, status, progress,
      })),
    };
  }

  private async probeQueueStates(runIds: readonly string[]): Promise<Map<string, string | null>> {
    const queueStateByRunId = new Map<string, string | null>();
    for (const runId of new Set(runIds)) {
      try {
        const job = await this.studio.generation.getJob(runId);
        queueStateByRunId.set(runId, job ? await job.getState() : null);
      } catch {
        queueStateByRunId.set(runId, 'unknown');
      }
    }
    return queueStateByRunId;
  }

  private async evaluateItemsInLockedTx(
    db: Db,
    scope: RepositoryScope,
    proposal: AgentProposalRow,
    items: readonly AgentBatchItemRow[],
    queueStateByRunId: ReadonlyMap<string, string | null>,
  ) {
    const linkedTaskIds = items.flatMap((i) => (i.linkedTaskId ? [i.linkedTaskId] : []));
    const [taskRows, ledgerRows] = await Promise.all([
      linkedTaskIds.length
        ? db.select().from(nodeTask).where(and(
          liveScope(nodeTask, scope),
          inArray(nodeTask.id, linkedTaskIds),
        ))
        : Promise.resolve([]),
      linkedTaskIds.length
        ? db.select({ taskId: ledger.taskId, kind: ledger.kind }).from(ledger).where(and(
          liveScope(ledger, scope),
          inArray(ledger.taskId, linkedTaskIds),
        ))
        : Promise.resolve([]),
    ]);
    const taskById = new Map(taskRows.map((t) => [t.id, t]));
    const ledgerKindsByTaskId = new Map<string, Set<string>>();
    for (const entry of ledgerRows) {
      if (!entry.taskId) continue;
      const set = ledgerKindsByTaskId.get(entry.taskId) ?? new Set<string>();
      set.add(entry.kind);
      ledgerKindsByTaskId.set(entry.taskId, set);
    }

    const decisions = new Map<string, ReturnType<typeof classifyBatchItemRecovery>>();
    const runsToRequeue = new Set<string>();
    for (const item of items) {
      const task = item.linkedTaskId ? taskById.get(item.linkedTaskId) : undefined;
      const kinds = item.linkedTaskId ? ledgerKindsByTaskId.get(item.linkedTaskId) : undefined;
      const queueState = item.linkedRunId ? (queueStateByRunId.get(item.linkedRunId) ?? null) : null;
      const decision = classifyBatchItemRecovery({
        phase: item.phase,
        currentStatus: item.status,
        proposalAppliedCanvasRev: proposal.appliedCanvasRev !== null ? Number(proposal.appliedCanvasRev) : null,
        taskStatus: task?.status ?? null,
        hasReserve: Boolean(kinds?.has('reserve')),
        hasSettle: Boolean(kinds?.has('settle')),
        hasRefund: Boolean(kinds?.has('refund')),
        queueJobState: queueState,
      });
      decisions.set(item.id, decision);
      if (decision.requeueExistingRun && item.linkedRunId) {
        runsToRequeue.add(item.linkedRunId);
      }
    }
    return { decisions, runsToRequeue };
  }

  /**
   * 安全补投孤儿排队 Run：若 BullMQ 中存在同名 failed/completed 死作业先移除再按原 jobId 入队，避免静默跳过。
   */
  private async requeueExistingRunSafely(
    scope: RepositoryScope,
    productionId: string,
    canvasId: string,
    runId: string,
  ) {
    const existingJob = await this.studio.generation.getJob(runId);
    if (existingJob) {
      const state = await existingJob.getState();
      if (state === 'failed' || state === 'completed') {
        await existingJob.remove();
      } else if (state === 'waiting' || state === 'active' || state === 'delayed' || state === 'prioritized') {
        return;
      }
    }
    await this.runSubmission.enqueueRun(scope, productionId, canvasId, runId);
  }

  /**
   * F36：批处理中断后的「先查后动」恢复机制。
   * - reconcile：行锁事务内反查数据库任务/账本最新状态，收敛 completed / failed / unknown，对孤儿 queued 原任务幂等补投；
   * - retry_failed：行锁事务内二次校验零 unknown/in_flight，仅对已核实可重试失败项经报价确认后提交新局部 Run。
   */
  async recoverBatch(
    scope: RepositoryScope,
    principal: RequestPrincipal,
    proposalId: string,
    rawInput: AgentRecoverBatchRequest,
  ) {
    const { metadata, input } = this.registry.resolveAndValidate<AgentRecoverBatchRequest>(
      'canvas.recover_batch',
      principal,
      rawInput,
    );
    await this.audit.assertWriteAvailable();

    const readRepo = new AgentRepository(this.studio.db, scope);
    const initialProposal = found(await readRepo.getProposal(proposalId), '受控提案');
    const initialItems = await readRepo.listBatchItems(initialProposal.id);
    const initialRunIds = [
      ...(initialProposal.linkedRunId ? [initialProposal.linkedRunId] : []),
      ...initialItems.flatMap((i) => (i.linkedRunId ? [i.linkedRunId] : [])),
    ];
    // 先在锁外探测 BullMQ 队列态，所有 DB 状态裁决与写回均在行锁事务内重查完成，杜绝 TOCTOU 覆盖。
    const queueStateByRunId = await this.probeQueueStates(initialRunIds);

    if (input.mode === 'reconcile') {
      const reconciled = await this.runTxWithDeniedAudit(scope, principal, async (db) => {
        const txRepo = new AgentRepository(db, scope);
        await db.select({ id: tenant.tenantId }).from(tenant).where(liveScope(tenant, scope)).for('update');
        await db.select({ id: canvas.id }).from(canvas)
          .where(and(liveScope(canvas, scope), eq(canvas.id, initialProposal.canvasId))).for('update');
        const proposal = found(await txRepo.lockProposal(proposalId), '受控提案');
        await this.assertActorCanOperateProposal(db, scope, principal, proposal, metadata.toolId);
        const items = await txRepo.listBatchItems(proposal.id);
        const { decisions, runsToRequeue } = await this.evaluateItemsInLockedTx(
          db, scope, proposal, items, queueStateByRunId,
        );

        const now = new Date();
        for (const item of items) {
          const decision = decisions.get(item.id);
          if (!decision) continue;
          await txRepo.updateBatchItem(item.id, {
            status: decision.nextStatus,
            reconciledAt: now,
            ...(decision.nextStatus === 'completed' || decision.nextStatus === 'in_flight'
              ? { lastErrorCode: null, lastErrorSummary: null }
              : { lastErrorSummary: decision.reason }),
          });
        }
        const refreshedItems = await txRepo.listBatchItems(proposal.id);
        const nextProposalStatus = summarizeProposalStatusFromItems(proposal.status, refreshedItems);
        const updatedProposal = nextProposalStatus !== proposal.status
          ? await txRepo.updateProposal(proposal.id, { status: nextProposalStatus })
          : proposal;

        await this.audit.appendInTx(db, scope, {
          proposalId: proposal.id,
          canvasId: proposal.canvasId,
          actorUserId: principal.userId,
          actorRole: principal.role,
          eventKind: 'batch_recovered',
          toolId: metadata.toolId,
          toolVersion: metadata.version,
          outcome: 'succeeded',
          payloadSummary: {
            mode: 'reconcile',
            requeuedRunIds: [...runsToRequeue],
            nextProposalStatus,
            completed: refreshedItems.filter((i) => i.status === 'completed').length,
            failed: refreshedItems.filter((i) => i.status === 'failed').length,
            unknown: refreshedItems.filter((i) => i.status === 'unknown').length,
          },
        });
        return { proposal: updatedProposal, items: refreshedItems, decisions, runsToRequeue: [...runsToRequeue] };
      });

      const requeuedRunIds: string[] = [];
      for (const runId of reconciled.runsToRequeue) {
        try {
          await this.requeueExistingRunSafely(scope, reconciled.proposal.productionId, reconciled.proposal.canvasId, runId);
          requeuedRunIds.push(runId);
        } catch (error) {
          const txRepo = new AgentRepository(this.studio.db, scope);
          for (const item of reconciled.items) {
            if (item.phase === 'execution' && item.linkedRunId === runId) {
              await txRepo.updateBatchItem(item.id, {
                status: 'unknown',
                lastErrorCode: 'enqueue_failed',
                lastErrorSummary: '原排队任务补投队列失败，已标记未知状态，请稍后重试核查',
              }).catch(() => {});
            }
          }
          apiError(
            503,
            'enqueue_failed',
            '原排队任务补投队列中断，请稍后重新执行状态核查（不会重复扣费）',
            true,
            { runId, reason: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error), 160) },
          );
        }
      }

      const flagsMap = new Map(
        [...reconciled.decisions.entries()].map(([id, d]) => [id, {
          retryEligible: d.retryEligible,
          requiresManualCheck: d.requiresManualCheck,
        }]),
      );
      const hasUnknownOrActive = reconciled.items.some((i) => i.phase === 'execution' && (i.status === 'unknown' || i.status === 'in_flight'));
      const retryNodeIds = reconciled.items
        .filter((i) => i.phase === 'execution' && i.targetNodeId && reconciled.decisions.get(i.id)?.retryEligible)
        .map((i) => i.targetNodeId!);
      let retryQuote: RunEstimate | null = null;
      if (!hasUnknownOrActive && retryNodeIds.length > 0) {
        try {
          retryQuote = (await this.estimates.prepare(this.studio.db, scope, reconciled.proposal.canvasId, retryNodeIds)).estimate;
        } catch {
          retryQuote = null;
        }
      }

      return {
        mode: 'reconcile' as const,
        proposal: wireProposal(reconciled.proposal, reconciled.items, flagsMap),
        requeuedRunId: requeuedRunIds[0] ?? null,
        requeuedRunIds,
        retryQuote,
      };
    }

    // mode === 'retry_failed'：行锁事务内重新核查零 unknown/in_flight，并校验报价与确认令牌
    const retried = await this.runTxWithDeniedAudit(scope, principal, async (db) => {
      const txRepo = new AgentRepository(db, scope);
      await db.select({ id: tenant.tenantId }).from(tenant).where(liveScope(tenant, scope)).for('update');
      await db.select({ id: canvas.id }).from(canvas)
        .where(and(liveScope(canvas, scope), eq(canvas.id, initialProposal.canvasId))).for('update');
      const proposal = found(await txRepo.lockProposal(proposalId), '受控提案');
      await this.assertActorCanOperateProposal(db, scope, principal, proposal, metadata.toolId);

      const items = await txRepo.listBatchItems(proposal.id);
      const { decisions } = await this.evaluateItemsInLockedTx(db, scope, proposal, items, queueStateByRunId);

      const blockedItems = items.filter((i) => {
        if (i.phase !== 'execution') return false;
        const d = decisions.get(i.id);
        return d && (d.nextStatus === 'unknown' || d.nextStatus === 'in_flight');
      });
      if (blockedItems.length > 0) {
        apiError(409, 'recovery_blocked', '存在未知或运行中的批处理项，请先核查真实状态并等待终态，禁止盲目重放');
      }
      const retryableItems = items.filter((i) => i.phase === 'execution' && i.targetNodeId && decisions.get(i.id)?.retryEligible);
      if (!retryableItems.length) {
        apiError(409, 'nothing_to_retry', '当前没有已核实可安全重试的失败项');
      }
      if (!input.confirmToken || !input.expectedQuoteDigest || input.maxAcceptedPoints === undefined) {
        apiError(400, 'invalid_request', '重试失败项必须提供 confirmToken、expectedQuoteDigest 与 maxAcceptedPoints');
      }

      const retryNodeIds = retryableItems.map((i) => i.targetNodeId!);
      const retryTokenHash = hashKey(input.confirmToken);

      const { estimate } = await this.estimates.prepare(db, scope, proposal.canvasId, retryNodeIds);
      if (estimate.quoteDigest !== input.expectedQuoteDigest || estimate.totalPoints > input.maxAcceptedPoints) {
        apiError(409, 'quote_changed', '重试报价已变化或超出确认点数上限，请重新核查后确认', false, {
          serverQuoteDigest: estimate.quoteDigest,
          serverTotalPoints: estimate.totalPoints,
        });
      }

      const submitted = await this.runSubmission.createInLockedTx(db, scope, proposal.productionId, {
        canvasId: proposal.canvasId,
        scopeNodeIds: retryNodeIds,
        clientToken: hashKey({ scope, proposalId: proposal.id, retryToken: input.confirmToken }),
        quoteDigest: estimate.quoteDigest,
      });

      const taskByNodeId = new Map(submitted.tasks.map((t) => [t.nodeId, t]));
      for (const item of retryableItems) {
        const linkedTask = taskByNodeId.get(item.targetNodeId!);
        await txRepo.updateBatchItem(item.id, {
          status: 'in_flight',
          attemptCount: item.attemptCount + 1,
          linkedRunId: submitted.run.id,
          linkedTaskId: linkedTask?.id ?? null,
          lastErrorCode: null,
          lastErrorSummary: null,
          reconciledAt: new Date(),
        });
      }

      const updatedProposal = await txRepo.updateProposal(proposal.id, {
        status: 'executing',
        linkedRunId: submitted.run.id,
      });

      await this.audit.appendInTx(db, scope, {
        proposalId: proposal.id,
        canvasId: proposal.canvasId,
        actorUserId: principal.userId,
        actorRole: principal.role,
        eventKind: 'batch_recovered',
        toolId: metadata.toolId,
        toolVersion: metadata.version,
        outcome: 'succeeded',
        clientTokenHash: retryTokenHash,
        payloadSummary: {
          mode: 'retry_failed',
          retriedNodeCount: retryNodeIds.length,
          runId: submitted.run.id,
          totalPoints: estimate.totalPoints,
        },
      });

      return {
        proposal: updatedProposal,
        items: await txRepo.listBatchItems(proposal.id),
        retryableItemIds: retryableItems.map((i) => i.id),
        retryNodeIds,
        submitted,
      };
    });

    try {
      await this.runSubmission.enqueueRun(
        scope,
        retried.submitted.productionId,
        retried.proposal.canvasId,
        retried.submitted.run.id,
        { key: retried.submitted.receiptKey, digest: retried.submitted.digest },
      );
    } catch (error) {
      const txRepo = new AgentRepository(this.studio.db, scope);
      for (const itemId of retried.retryableItemIds) {
        await txRepo.updateBatchItem(itemId, {
          status: 'unknown',
          lastErrorCode: 'enqueue_failed',
          lastErrorSummary: '重试任务已冻结落库但队列投递中断，请先执行恢复核查（禁止盲目重放）',
        }).catch(() => {});
      }
      apiError(
        503,
        'enqueue_failed',
        '重试任务与积分冻结已落库，但队列投递中断。请点击「核查真实状态」补投原任务，切勿重复发起扣费',
        true,
        {
          proposalId: retried.proposal.id,
          runId: retried.submitted.run.id,
          reason: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error), 160),
        },
      );
    }

    return {
      mode: 'retry_failed' as const,
      proposal: wireProposal(retried.proposal, retried.items),
      run: { id: retried.submitted.run.id, status: retried.submitted.run.status },
      retriedNodeIds: retried.retryNodeIds,
    };
  }
}
