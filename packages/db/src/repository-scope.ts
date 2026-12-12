import { and, eq, isNull } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import type { RegionCode } from '@ai-drama-studio/contracts';
import { canvas } from './schema.ts';
import type { Db, DbTransaction } from './database.ts';

export type RepositoryScope = Readonly<{ tenantId: string; region: RegionCode }>;

export function scoped(
  table: { tenantId: AnyPgColumn; region: AnyPgColumn; deletedAt: AnyPgColumn },
  scope: RepositoryScope,
) {
  return and(eq(table.tenantId, scope.tenantId), eq(table.region, scope.region), isNull(table.deletedAt));
}

export function required<T>(row: T | undefined, entity: string): T {
  if (row === undefined) throw new Error(`${entity}不存在`);
  return row;
}

export class ScopedRepository {
  protected readonly db: Db;
  protected readonly scope: RepositoryScope;

  constructor(db: Db, scope: RepositoryScope) {
    this.db = db;
    this.scope = { tenantId: scope.tenantId, region: scope.region };
  }
}

export async function lockCanvas(tx: DbTransaction, scope: RepositoryScope, canvasId: string) {
  const [row] = await tx.select().from(canvas).where(and(scoped(canvas, scope), eq(canvas.id, canvasId))).for('update');
  return required(row, '画布');
}
