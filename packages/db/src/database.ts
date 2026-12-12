import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import type { Pool } from 'pg';
import * as schema from './schema.ts';

export function createDbPool(connectionString: string): Pool {
  return new pg.Pool({ connectionString, connectionTimeoutMillis: 5_000 });
}

export function createDb(pool: Pool) {
  return drizzle({ client: pool, schema });
}

export type Db = ReturnType<typeof createDb>;
export type DbTransaction = Parameters<Parameters<Db['transaction']>[0]>[0];

export async function bootstrapSchema(pool: Pool): Promise<void> {
  const migrationsFolder = fileURLToPath(new URL('../migrations', import.meta.url));
  const invariants = await readFile(new URL('../sql/apply-invariants.sql', import.meta.url), 'utf8');
  const client = await pool.connect();
  try {
    // 同一数据库的多个启动进程必须串行应用迁移。
    await client.query('select pg_advisory_lock(351974, 1)');
    await migrate(drizzle({ client }), { migrationsFolder });
    await client.query(invariants);
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally {
    try {
      await client.query('select pg_advisory_unlock(351974, 1)');
    } finally {
      client.release();
    }
  }
}
