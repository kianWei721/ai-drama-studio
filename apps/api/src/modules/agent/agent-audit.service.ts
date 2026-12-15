import { Inject, Injectable } from '@nestjs/common';
import type { OnApplicationShutdown } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import {
  AgentRepository, canvas, createDb, createDbPool,
} from '@ai-drama-studio/db';
import type {
  AgentAuditLogRow, AppendAgentAuditInput, Db, RepositoryScope,
} from '@ai-drama-studio/db';
import {
  agentAuditHealthSchema, agentAuditRecordViewSchema, redactAgentPayload, sanitizeDiagnosticText,
} from '@ai-drama-studio/contracts';
import type { AgentAuditHealth, AgentAuditRecordView } from '@ai-drama-studio/contracts';
import { liveScope } from '@ai-drama-studio/worker';
import { apiError, found, Studio } from '../../studio.module.ts';
import type { RequestPrincipal } from '../../studio.module.ts';

const CIRCUIT_COOLDOWN_MS = 30_000;
const PRIVILEGE_CACHE_MS = 5_000;

function wireAuditRow(row: AgentAuditLogRow): AgentAuditRecordView {
  return agentAuditRecordViewSchema.parse({
    id: row.id,
    proposalId: row.proposalId ?? null,
    canvasId: row.canvasId ?? null,
    actorUserId: row.actorUserId ?? null,
    actorRole: row.actorRole,
    eventKind: row.eventKind,
    toolId: row.toolId ?? null,
    toolVersion: row.toolVersion ?? null,
    outcome: row.outcome,
    errorCode: row.errorCode ?? null,
    errorSummary: sanitizeDiagnosticText(row.errorSummary, 500),
    payloadSummary: redactAgentPayload(row.payloadSummaryJson),
    createdAt: row.createdAt.toISOString(),
  });
}

@Injectable()
export class AgentAuditService implements OnApplicationShutdown {
  private readonly dedicatedPool: ReturnType<typeof createDbPool> | null;
  private readonly dedicatedDb: Db | null;
  private faultDrillUnavailable = false;
  private faultDrillReason: string | null = null;
  private circuitOpenedUntil = 0;
  private circuitOpenReason: string | null = null;
  private privilegeCache: { checkedAt: number; allowed: boolean; reason: string | null } | null = null;

  constructor(@Inject(Studio) private readonly studio: Studio) {
    const dedicatedUrl = process.env.AGENT_AUDIT_DATABASE_URL?.trim();
    if (dedicatedUrl) {
      this.dedicatedPool = createDbPool(dedicatedUrl);
      this.dedicatedDb = createDb(this.dedicatedPool);
    } else {
      this.dedicatedPool = null;
      this.dedicatedDb = null;
    }
  }

  async onApplicationShutdown() {
    if (this.dedicatedPool) {
      await this.dedicatedPool.end().catch(() => {});
    }
  }

  setFaultDrill(unavailable: boolean, reason?: string) {
    this.faultDrillUnavailable = unavailable;
    this.faultDrillReason = unavailable ? (reason?.trim() || '本地运维故障演练：模拟审计不可用') : null;
    if (!unavailable) {
      this.circuitOpenedUntil = 0;
      this.circuitOpenReason = null;
      this.privilegeCache = null;
    }
  }

  private async probeInsertPrivilege(): Promise<{ allowed: boolean; reason: string | null }> {
    const now = Date.now();
    if (this.privilegeCache && now - this.privilegeCache.checkedAt < PRIVILEGE_CACHE_MS) {
      return { allowed: this.privilegeCache.allowed, reason: this.privilegeCache.reason };
    }
    try {
      const probeDb = this.dedicatedDb ?? this.studio.db;
      const repo = new AgentRepository(probeDb, { tenantId: 'probe', region: this.studio.config.profile.region });
      const allowed = await repo.checkAuditInsertPrivilege();
      const result = {
        allowed,
        reason: allowed ? null : '当前数据库角色缺少 agent_audit_log 写入权限',
      };
      this.privilegeCache = { checkedAt: now, ...result };
      return result;
    } catch (error) {
      const reason = sanitizeDiagnosticText(error instanceof Error ? error.message : String(error), 180)
        ?? '审计存储探针不可达';
      this.privilegeCache = { checkedAt: now, allowed: false, reason };
      return { allowed: false, reason };
    }
  }

  async checkHealth(): Promise<AgentAuditHealth> {
    const now = Date.now();
    const checkedAt = new Date(now).toISOString();

    if (process.env.AGENT_AUDIT_ENABLED === 'false') {
      return agentAuditHealthSchema.parse({
        available: false,
        circuitOpen: true,
        faultDrillEnabled: false,
        reason: '运维开关 AGENT_AUDIT_ENABLED=false 已关闭受控助手审计写入',
        checkedAt,
      });
    }
    if (this.faultDrillUnavailable) {
      return agentAuditHealthSchema.parse({
        available: false,
        circuitOpen: true,
        faultDrillEnabled: true,
        reason: this.faultDrillReason ?? '审计故障演练已开启',
        checkedAt,
      });
    }
    if (now < this.circuitOpenedUntil) {
      return agentAuditHealthSchema.parse({
        available: false,
        circuitOpen: true,
        faultDrillEnabled: false,
        reason: this.circuitOpenReason ?? '审计写入连续失败，熔断保护冷却中',
        checkedAt,
      });
    }

    const probe = await this.probeInsertPrivilege();
    if (!probe.allowed) {
      this.tripCircuit(probe.reason ?? '审计表不可写');
      return agentAuditHealthSchema.parse({
        available: false,
        circuitOpen: true,
        faultDrillEnabled: false,
        reason: probe.reason,
        checkedAt,
      });
    }

    return agentAuditHealthSchema.parse({
      available: true,
      circuitOpen: false,
      faultDrillEnabled: false,
      reason: null,
      checkedAt,
    });
  }

  private tripCircuit(reason: string) {
    this.circuitOpenedUntil = Date.now() + CIRCUIT_COOLDOWN_MS;
    this.circuitOpenReason = sanitizeDiagnosticText(reason, 180) ?? '审计写入失败已熔断';
    this.privilegeCache = null;
  }

  async assertWriteAvailable(): Promise<void> {
    const health = await this.checkHealth();
    if (!health.available) {
      apiError(
        503,
        'audit_unavailable',
        '审计系统当前不可用，已按 G13 熔断 Agent 写入操作；您仍可使用只读预览或手工编辑画布',
        true,
        { reason: health.reason, circuitOpen: health.circuitOpen },
      );
    }
  }

  /**
   * 强一致写入审计：主库默认复用业务事务 tx（审计失败则整笔业务回滚，并触发熔断开路）。
   */
  async appendInTx(tx: Db, scope: RepositoryScope, input: AppendAgentAuditInput): Promise<AgentAuditLogRow> {
    await this.assertWriteAvailable();
    const targetDb = this.dedicatedDb ?? tx;
    try {
      return await new AgentRepository(targetDb, scope).appendAuditLog(input);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.tripCircuit(msg);
      apiError(
        503,
        'audit_unavailable',
        '审计日志落库失败，已中止并回滚本次 Agent 写入操作',
        true,
        { reason: sanitizeDiagnosticText(msg, 180) },
      );
    }
  }

  /**
   * 尽力记录只读查询、越权拦截或冲突事件（独立连接写入，不影响外层业务错误响应，不放行写入）。
   */
  async recordBestEffort(scope: RepositoryScope, input: AppendAgentAuditInput): Promise<void> {
    if (process.env.AGENT_AUDIT_ENABLED === 'false' || this.faultDrillUnavailable) return;
    if (Date.now() < this.circuitOpenedUntil) return;
    const targetDb = this.dedicatedDb ?? this.studio.db;
    try {
      await new AgentRepository(targetDb, scope).appendAuditLog(input);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.tripCircuit(msg);
    }
  }

  async listAuditLogs(
    scope: RepositoryScope,
    principal: RequestPrincipal,
    query: { canvasId?: string; proposalId?: string; limit?: number },
  ): Promise<AgentAuditRecordView[]> {
    // 决策 6A：reviewer 禁查内部操作审计；editor 限查本画布或本人记录；owner 查本租户全量。
    if (principal.role === 'reviewer') {
      apiError(403, 'forbidden', '只读审片角色无权查看受控助手操作审计日志');
    }
    if (query.canvasId) {
      const [stage] = await this.studio.db.select({ id: canvas.id }).from(canvas).where(and(
        liveScope(canvas, scope),
        eq(canvas.id, query.canvasId),
      ));
      found(stage, '画布');
    }

    const db = this.dedicatedDb ?? this.studio.db;
    const repo = new AgentRepository(db, scope);
    const rows = await repo.listAuditLogs({
      ...(query.canvasId ? { canvasId: query.canvasId } : {}),
      ...(query.proposalId ? { proposalId: query.proposalId } : {}),
      ...(principal.role === 'editor' && !query.canvasId && principal.userId ? { actorUserId: principal.userId } : {}),
      limit: Math.min(Math.max(query.limit ?? 50, 1), 100),
    });
    return rows.map(wireAuditRow);
  }
}
