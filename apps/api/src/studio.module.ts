import { Global, HttpException, Module } from '@nestjs/common';
import { setTimeout } from 'node:timers/promises';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { bootstrapSchema, createDb, createDbPool, LedgerRepository, LOCAL_TENANT_ID, PlanRepository } from '@ai-drama-studio/db';
import type { Db, RepositoryScope } from '@ai-drama-studio/db';
import { createStudioConfig, EXPORT_QUEUE, GENERATION_QUEUE, repositoryConnection } from '@ai-drama-studio/worker';
import type { ExportDownloads, ExportWork, RunWork } from '@ai-drama-studio/worker';
import type { FastifyRequest } from 'fastify';

export function apiError(status: number, code: string, message: string, retryable = status >= 500): never {
  throw new HttpException({ code, message, retryable }, status);
}

export function parse<T>(schema: { safeParse(input: unknown): { success: true; data: T } | { success: false } }, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) apiError(400, 'invalid_request', '请求字段不符合契约');
  return result.data;
}

export function found<T>(value: T | null | undefined, name: string): T {
  if (value == null) apiError(404, 'not_found', name + '不存在');
  return value;
}

export class Studio {
  readonly config = createStudioConfig();
  readonly pool = createDbPool(this.config.databaseUrl);
  readonly db: Db = createDb(this.pool);
  readonly redis = new Redis(this.config.redisUrl, {
    lazyConnect: true, connectTimeout: 1500, commandTimeout: 2000, maxRetriesPerRequest: 0, enableOfflineQueue: false,
  });
  readonly generation = new Queue<RunWork>(GENERATION_QUEUE, { connection: this.redis, prefix: this.config.queuePrefix });
  readonly exports = new Queue<ExportWork, ExportDownloads>(EXPORT_QUEUE, { connection: this.redis, prefix: this.config.queuePrefix });
  private localTenantSeedPromise: Promise<void> | null = null;

  constructor() {
    this.redis.on('error', (error) => console.error(error.message));
    for (const queue of [this.generation, this.exports]) queue.on('error', (error) => console.error(error.message));
  }

  async onModuleInit() {
    if (this.config.profile.mode === 'local') {
      await bootstrapSchema(this.pool);
      await this.ensureLocalTenantSeeded();
    }
  }

  private ensureLocalTenantSeeded(): Promise<void> {
    if (!this.localTenantSeedPromise) {
      const localScope: RepositoryScope = { tenantId: LOCAL_TENANT_ID, region: this.config.profile.region };
      this.localTenantSeedPromise = (async () => {
        await new PlanRepository(this.db, localScope).upsertLocalTenant();
        await new LedgerRepository(this.db, localScope).recordLedgerEntry({
          idemKey: 'local:dev-grant',
          kind: 'grant',
          currency: this.config.profile.region === 'global' ? 'USD' : 'CNY',
          computePoints: 10_000,
          costMicros: 0n,
        });
      })().catch((error) => {
        this.localTenantSeedPromise = null;
        throw error;
      });
    }
    return this.localTenantSeedPromise;
  }

  async dbHealth() {
    const timeout = new AbortController();
    try {
      await Promise.race([
        this.pool.query('select 1'),
        setTimeout(1800, undefined, { signal: timeout.signal }).then(() => { throw new Error('数据库探测超时'); }),
      ]);
    } finally {
      timeout.abort();
    }
  }

  async onApplicationShutdown() {
    try {
      await Promise.allSettled([this.generation.close(), this.exports.close()]);
    } finally {
      this.redis.disconnect();
      await this.pool.end();
    }
  }

  async scope(request: FastifyRequest): Promise<RepositoryScope> {
    const header = request.headers['x-tenant-id'];
    if (header === undefined && this.config.profile.mode !== 'local') {
      apiError(400, 'tenant_required', '请求必须包含租户');
    }
    const tenantId = header ?? LOCAL_TENANT_ID;
    if (typeof tenantId !== 'string' || !/^[0-9A-HJKMNP-TV-Z]{26}$/i.test(tenantId)) {
      apiError(400, 'invalid_tenant', '租户 ID 格式无效');
    }
    const scope = { tenantId, region: this.config.profile.region };
    const plan = new PlanRepository(this.db, scope);
    if (tenantId === LOCAL_TENANT_ID && this.config.profile.mode === 'local') {
      await this.ensureLocalTenantSeeded();
    } else {
      found(await plan.getTenant(), '租户');
    }
    return scope;
  }

  // 仓储在外层事务中使用保存点，沿用同一个数据库连接。
  transaction<T>(work: (database: Db) => Promise<T>) {
    return this.db.transaction((tx) => work(repositoryConnection(tx)));
  }
}

@Global()
@Module({ providers: [Studio], exports: [Studio] })
export class StudioModule {}
