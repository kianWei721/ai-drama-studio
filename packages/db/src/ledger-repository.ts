import { and, desc, eq, sql } from 'drizzle-orm';
import { CURRENCIES } from '@ai-drama-studio/contracts';
import type { Currency } from '@ai-drama-studio/contracts';
import type { DbTransaction } from './database.ts';
import { required, scoped, ScopedRepository } from './repository-scope.ts';
import type { RepositoryScope } from './repository-scope.ts';
import { ledger, nodeTask, tenant } from './schema.ts';

type LedgerAmount = { idemKey: string; currency: Currency; costMicros: bigint };
export type ReserveLedgerEntry = LedgerAmount & { kind: 'reserve'; taskId: string; computePoints: number };
export type RecordLedgerInput = LedgerAmount & (
  | Omit<ReserveLedgerEntry, keyof LedgerAmount>
  | { kind: 'settle'; taskId: string; computePoints: 0; settledPoints: number }
  | { kind: 'refund'; taskId: string; computePoints: number }
  | { kind: 'grant' | 'expire'; computePoints: number }
);

export async function lockTenant(tx: DbTransaction, scope: RepositoryScope) {
  const [row] = await tx.select({ id: tenant.tenantId }).from(tenant).where(scoped(tenant, scope)).for('update');
  required(row, '租户');
}

async function findLedgerReplay(tx: DbTransaction, scope: RepositoryScope, input: RecordLedgerInput) {
  const [previous] = await tx.select().from(ledger)
    .where(and(scoped(ledger, scope), eq(ledger.idemKey, input.idemKey)));
  if (previous && (previous.taskId !== ('taskId' in input ? input.taskId : null) || previous.kind !== input.kind
    || previous.currency !== input.currency || previous.costMicros !== input.costMicros
    || previous.computePoints !== input.computePoints || previous.settledPoints !== (input.kind === 'settle' ? input.settledPoints : null))) {
    throw new Error('账本幂等键已用于其他记账请求');
  }
  return previous;
}

export async function assertLedgerReplay(tx: DbTransaction, scope: RepositoryScope, input: ReserveLedgerEntry) {
  required(await findLedgerReplay(tx, scope, input), '原冻结流水');
}

export async function appendLedgerEntry(tx: DbTransaction, scope: RepositoryScope, input: RecordLedgerInput) {
  const { idemKey, currency, costMicros, computePoints, kind } = input;
  if (!idemKey.trim() || !CURRENCIES.includes(currency) || !Number.isSafeInteger(computePoints)
    || typeof costMicros !== 'bigint' || costMicros < 0n || costMicros > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError('账本要求有效幂等键、币种和整数金额');
  }
  const taskId = 'taskId' in input ? input.taskId : null;
  const settledPoints = input.kind === 'settle' ? input.settledPoints : null;
  if ((kind === 'reserve' || kind === 'expire') ? computePoints > 0 : computePoints < 0) {
    throw new RangeError('积分增减方向与账本阶段不符');
  }
  if (kind === 'settle' && (computePoints !== 0 || !Number.isSafeInteger(settledPoints) || settledPoints! < 0)) {
    throw new RangeError('结算金额必须是非负整数，冻结时已扣减可用余额');
  }

  const previous = await findLedgerReplay(tx, scope, input);
  if (previous) return previous;
  const [account] = await tx.select({
    currency: sql<string | null>`min(${ledger.currency})`,
    balance: sql<string>`coalesce(sum(${ledger.computePoints}), 0)::text`,
  }).from(ledger).where(scoped(ledger, scope));
  if (account?.currency && account.currency !== currency) throw new Error('租户账本币种不一致');
  if (BigInt(account?.balance ?? '0') + BigInt(computePoints) < 0n) throw new Error('租户可用积分不足');

  if (input.kind === 'settle' || input.kind === 'refund') {
    const [task] = await tx.select({ status: nodeTask.status }).from(nodeTask)
      .where(and(scoped(nodeTask, scope), eq(nodeTask.id, input.taskId)));
    const { status } = required(task, '节点任务');
    const entries = await tx.select().from(ledger).where(and(scoped(ledger, scope), eq(ledger.taskId, input.taskId)));
    const reserve = required(entries.find((entry) => entry.kind === 'reserve'), '任务冻结流水');
    const frozen = -reserve.computePoints;
    if (input.kind === 'settle') {
      if (status !== 'succeeded') throw new Error('任务成功后才能结算');
      if (entries.some((entry) => entry.kind === 'settle' || entry.kind === 'refund') || input.settledPoints > frozen) {
        throw new Error('冻结金额不足、任务已结算或已退款');
      }
    } else {
      if (entries.some((entry) => entry.kind === 'refund')) {
        throw new Error('任务已完成退款，禁止重复退款');
      }
      const settled = entries.find((entry) => entry.kind === 'settle');
      if (!['failed', 'canceled', 'skipped'].includes(status) && !(status === 'succeeded' && settled)) {
        throw new Error('退款要求任务已结算或已终止');
      }
      const refundable = frozen - (settled?.settledPoints ?? 0);
      if (settled && refundable <= 0) {
        throw new Error('任务已全额结算，无需退款');
      }
      if (input.computePoints !== refundable) throw new Error('退款必须等于冻结金额的未使用部分');
    }
  }

  const [row] = await tx.insert(ledger).values({
    ...scope, idemKey, kind, taskId, currency, costMicros, computePoints, settledPoints,
  }).returning();
  return required(row, '账本流水');
}

export class LedgerRepository extends ScopedRepository {
  recordLedgerEntry(input: RecordLedgerInput) {
    return this.db.transaction(async (tx) => {
      await lockTenant(tx, this.scope);
      return appendLedgerEntry(tx, this.scope, input);
    });
  }

  async getBalanceSummary() {
    const [summary] = await this.db.select({
      currency: sql<string | null>`min(${ledger.currency})`,
      balance: sql<string>`coalesce(sum(${ledger.computePoints}), 0)::text`,
    }).from(ledger).where(scoped(ledger, this.scope));

    const [frozenRow] = await this.db.select({
      frozen: sql<string>`coalesce(sum(-${ledger.computePoints}), 0)::text`,
    }).from(ledger).where(and(
      scoped(ledger, this.scope),
      eq(ledger.kind, 'reserve'),
      sql`not exists (
        select 1 from ledger l2
        where l2.tenant_id = ${ledger.tenantId}
          and l2.region = ${ledger.region}
          and l2.task_id = ${ledger.taskId}
          and l2.kind in ('settle', 'refund')
      )`,
    ));

    const defaultCurrency: Currency = this.scope.region === 'global' ? 'USD' : 'CNY';
    return {
      currency: (summary?.currency as Currency | null) ?? defaultCurrency,
      balance: Number(summary?.balance ?? '0'),
      frozen: Number(frozenRow?.frozen ?? '0'),
    };
  }

  async listPublicEntries(limit = 50) {
    const capped = Math.max(1, Math.min(200, Math.trunc(limit)));
    const rows = await this.db.select({
      id: ledger.id,
      kind: ledger.kind,
      points: ledger.computePoints,
      settledPoints: ledger.settledPoints,
      currency: ledger.currency,
      taskId: ledger.taskId,
      createdAt: ledger.createdAt,
    }).from(ledger)
      .where(scoped(ledger, this.scope))
      .orderBy(desc(ledger.createdAt))
      .limit(capped);
    return rows.map((row) => ({
      ...row,
      createdAt: row.createdAt.toISOString(),
    }));
  }
}
