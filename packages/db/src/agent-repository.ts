import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import type {
  AgentAuditEventKind, AgentAuditOutcome, AgentBatchItemKind, AgentBatchItemStatus,
  AgentBatchPhase, AgentPlannerMode, AgentProposalPreview, AgentProposalStatus,
  AgentProposalToolId, Currency, GraphCommand, MembershipRole,
} from '@ai-drama-studio/contracts';
import { redactAgentPayload, sanitizeDiagnosticText } from '@ai-drama-studio/contracts';
import type { Db, DbTransaction } from './database.ts';
import { required, scoped, ScopedRepository } from './repository-scope.ts';
import type { RepositoryScope } from './repository-scope.ts';
import { agentAuditLog, agentBatchItem, agentProposal } from './schema.ts';

export type AgentProposalRow = typeof agentProposal.$inferSelect;
export type AgentBatchItemRow = typeof agentBatchItem.$inferSelect;
export type AgentAuditLogRow = typeof agentAuditLog.$inferSelect;

export interface CreateAgentProposalInput {
  id?: string;
  productionId: string;
  canvasId: string;
  createdBy: string | null;
  createdRole: MembershipRole;
  toolId: AgentProposalToolId;
  toolVersion: string;
  plannerMode: AgentPlannerMode;
  userInstruction: string;
  summary: string;
  baseCanvasRev: number;
  baseStateDigest: string;
  commands: GraphCommand[];
  preview: AgentProposalPreview;
  executionScopeNodeIds: string[];
  estimatedPoints: number;
  estimateCurrency: Currency;
  previewQuoteDigest: string | null;
  expiresAt: Date;
  structureBatchIdemKey: string;
}

export interface AppendAgentAuditInput {
  proposalId?: string | null;
  canvasId?: string | null;
  actorUserId?: string | null;
  actorRole: MembershipRole;
  eventKind: AgentAuditEventKind;
  toolId?: string | null;
  toolVersion?: string | null;
  outcome: AgentAuditOutcome;
  clientTokenHash?: string | null;
  errorCode?: string | null;
  errorSummary?: string | null;
  payloadSummary?: Record<string, unknown>;
}

export interface CreateBatchItemInput {
  proposalId: string;
  canvasId: string;
  seq: number;
  phase: AgentBatchPhase;
  itemKind: AgentBatchItemKind;
  targetNodeId: string | null;
  idemKey: string;
  status?: AgentBatchItemStatus;
  linkedRunId?: string | null;
  linkedTaskId?: string | null;
}

export class AgentRepository extends ScopedRepository {
  constructor(db: Db | DbTransaction, scope: RepositoryScope) {
    super(db as Db, scope);
  }

  async createProposalWithInitialItem(input: CreateAgentProposalInput): Promise<{
    proposal: AgentProposalRow;
    items: AgentBatchItemRow[];
  }> {
    const [proposalRow] = await this.db.insert(agentProposal).values({
      ...(input.id ? { id: input.id } : {}),
      ...this.scope,
      productionId: input.productionId,
      canvasId: input.canvasId,
      createdBy: input.createdBy,
      createdRole: input.createdRole,
      toolId: input.toolId,
      toolVersion: input.toolVersion,
      plannerMode: input.plannerMode,
      userInstruction: (sanitizeDiagnosticText(input.userInstruction, 500) ?? '').slice(0, 500),
      summary: input.summary.slice(0, 500),
      baseCanvasRev: input.baseCanvasRev,
      baseStateDigest: input.baseStateDigest,
      commandsJson: input.commands,
      previewJson: input.preview,
      executionScopeNodeIds: input.executionScopeNodeIds,
      estimatedPoints: input.estimatedPoints,
      estimateCurrency: input.estimateCurrency,
      previewQuoteDigest: input.previewQuoteDigest,
      status: 'pending_structure',
      expiresAt: input.expiresAt,
    }).returning();
    const saved = required(proposalRow, '受控提案');

    const [structureItem] = await this.db.insert(agentBatchItem).values({
      ...this.scope,
      proposalId: saved.id,
      canvasId: input.canvasId,
      seq: 0,
      phase: 'structure',
      itemKind: 'canvas_command_batch',
      targetNodeId: null,
      idemKey: input.structureBatchIdemKey,
      status: input.commands.length === 0 ? 'skipped' : 'pending',
    }).returning();

    return {
      proposal: saved,
      items: [required(structureItem, '批处理结构项')],
    };
  }

  async getProposal(proposalId: string): Promise<AgentProposalRow | undefined> {
    const [row] = await this.db.select().from(agentProposal).where(and(
      scoped(agentProposal, this.scope),
      eq(agentProposal.id, proposalId),
    ));
    return row;
  }

  async lockProposal(proposalId: string): Promise<AgentProposalRow | undefined> {
    const [row] = await this.db.select().from(agentProposal).where(and(
      scoped(agentProposal, this.scope),
      eq(agentProposal.id, proposalId),
    )).for('update');
    return row;
  }

  async listProposalsByCanvas(canvasId: string, limit = 30): Promise<AgentProposalRow[]> {
    return this.db.select().from(agentProposal).where(and(
      scoped(agentProposal, this.scope),
      eq(agentProposal.canvasId, canvasId),
    )).orderBy(desc(agentProposal.createdAt), desc(agentProposal.id)).limit(limit);
  }

  async listBatchItems(proposalId: string): Promise<AgentBatchItemRow[]> {
    return this.db.select().from(agentBatchItem).where(and(
      scoped(agentBatchItem, this.scope),
      eq(agentBatchItem.proposalId, proposalId),
    )).orderBy(asc(agentBatchItem.seq));
  }

  async listBatchItemsByProposalIds(proposalIds: readonly string[]): Promise<AgentBatchItemRow[]> {
    if (!proposalIds.length) return [];
    return this.db.select().from(agentBatchItem).where(and(
      scoped(agentBatchItem, this.scope),
      inArray(agentBatchItem.proposalId, [...proposalIds]),
    )).orderBy(asc(agentBatchItem.seq));
  }

  async insertBatchItems(items: readonly CreateBatchItemInput[]): Promise<AgentBatchItemRow[]> {
    if (!items.length) return [];
    return this.db.insert(agentBatchItem).values(items.map((item) => ({
      ...this.scope,
      proposalId: item.proposalId,
      canvasId: item.canvasId,
      seq: item.seq,
      phase: item.phase,
      itemKind: item.itemKind,
      targetNodeId: item.targetNodeId,
      idemKey: item.idemKey,
      status: item.status ?? 'pending',
      linkedRunId: item.linkedRunId ?? null,
      linkedTaskId: item.linkedTaskId ?? null,
    }))).returning();
  }

  async updateProposal(
    proposalId: string,
    patch: Partial<Pick<
      AgentProposalRow,
      'status' | 'appliedCanvasRev' | 'executionQuoteDigest' | 'executionPoints' | 'estimateCurrency'
      | 'structureConfirmToken' | 'executionConfirmToken' | 'linkedRunId'
      | 'rejectedAt' | 'rejectedBy' | 'rejectionReason'
    >>,
  ): Promise<AgentProposalRow> {
    const [updated] = await this.db.update(agentProposal).set(patch).where(and(
      scoped(agentProposal, this.scope),
      eq(agentProposal.id, proposalId),
    )).returning();
    return required(updated, '受控提案');
  }

  async updateBatchItem(
    itemId: string,
    patch: Partial<Pick<
      AgentBatchItemRow,
      'status' | 'attemptCount' | 'linkedRunId' | 'linkedTaskId' | 'lastErrorCode' | 'lastErrorSummary' | 'reconciledAt'
    >>,
  ): Promise<AgentBatchItemRow> {
    const [updated] = await this.db.update(agentBatchItem).set({
      ...patch,
      ...(patch.lastErrorSummary !== undefined
        ? { lastErrorSummary: sanitizeDiagnosticText(patch.lastErrorSummary, 500) }
        : {}),
    }).where(and(
      scoped(agentBatchItem, this.scope),
      eq(agentBatchItem.id, itemId),
    )).returning();
    return required(updated, '批处理项');
  }

  async appendAuditLog(input: AppendAgentAuditInput): Promise<AgentAuditLogRow> {
    const now = new Date();
    const safeSummary = redactAgentPayload(input.payloadSummary);
    const safeError = sanitizeDiagnosticText(input.errorSummary, 500);
    const [row] = await this.db.insert(agentAuditLog).values({
      ...this.scope,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      proposalId: input.proposalId ?? null,
      canvasId: input.canvasId ?? null,
      actorUserId: input.actorUserId ?? null,
      actorRole: input.actorRole,
      eventKind: input.eventKind,
      toolId: input.toolId ?? null,
      toolVersion: input.toolVersion ?? null,
      outcome: input.outcome,
      clientTokenHash: input.clientTokenHash ?? null,
      errorCode: input.errorCode ?? null,
      errorSummary: safeError,
      payloadSummaryJson: safeSummary,
    }).returning();
    return required(row, '受控助手审计日志');
  }

  async listAuditLogs(filter: {
    canvasId?: string;
    proposalId?: string;
    actorUserId?: string;
    limit?: number;
  }): Promise<AgentAuditLogRow[]> {
    const conditions = [
      eq(agentAuditLog.tenantId, this.scope.tenantId),
      eq(agentAuditLog.region, this.scope.region),
      ...(filter.canvasId ? [eq(agentAuditLog.canvasId, filter.canvasId)] : []),
      ...(filter.proposalId ? [eq(agentAuditLog.proposalId, filter.proposalId)] : []),
      ...(filter.actorUserId ? [eq(agentAuditLog.actorUserId, filter.actorUserId)] : []),
    ];
    return this.db.select().from(agentAuditLog)
      .where(and(...conditions))
      .orderBy(desc(agentAuditLog.createdAt), desc(agentAuditLog.id))
      .limit(filter.limit ?? 50);
  }

  async checkAuditInsertPrivilege(): Promise<boolean> {
    const result = await this.db.execute(sql`
      SELECT has_table_privilege(current_user, 'public.agent_audit_log', 'INSERT') AS allowed
    `);
    const rows = (result as unknown as { rows?: { allowed?: boolean }[] }).rows ?? [];
    return Boolean(rows[0]?.allowed);
  }
}
