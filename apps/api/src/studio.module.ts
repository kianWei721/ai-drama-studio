import { Global, HttpException, Inject, Injectable, Module, SetMetadata } from '@nestjs/common';
import type { CanActivate, ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { setTimeout } from 'node:timers/promises';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import {
  AuthRepository, bootstrapSchema, createDb, createDbPool, LedgerRepository, LOCAL_TENANT_ID, PlanRepository,
} from '@ai-drama-studio/db';
import type { Db, RepositoryScope } from '@ai-drama-studio/db';
import type { MembershipRole } from '@ai-drama-studio/contracts';
import { createStudioConfig, EXPORT_QUEUE, GENERATION_QUEUE, repositoryConnection } from '@ai-drama-studio/worker';
import type { ExportDownloads, ExportWork, RunWork } from '@ai-drama-studio/worker';
import type { FastifyRequest } from 'fastify';

export const SESSION_COOKIE_NAME = 'studio_session';

export type RequestPrincipal = {
  userId: string | null;
  email: string | null;
  displayName: string;
  role: MembershipRole;
  isLocalBypass: boolean;
  authVia: 'cookie' | 'bearer' | 'local_bypass';
};

export type ResolvedRequestContext = {
  scope: RepositoryScope;
  principal: RequestPrincipal;
};

const CONTEXT_SYMBOL = Symbol('studio.request.context');

export function apiError(
  status: number,
  code: string,
  message: string,
  retryable = status >= 500,
  details?: Record<string, unknown>,
): never {
  throw new HttpException({ code, message, retryable, ...(details ? { details } : {}) }, status);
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

export function extractSessionToken(request: FastifyRequest): { token: string | null; via: 'cookie' | 'bearer' | null } {
  const cookieHeader = request.headers.cookie;
  if (typeof cookieHeader === 'string' && cookieHeader.length > 0) {
    for (const part of cookieHeader.split(';')) {
      const idx = part.indexOf('=');
      if (idx <= 0) continue;
      const key = part.slice(0, idx).trim();
      if (key === SESSION_COOKIE_NAME) {
        const val = part.slice(idx + 1).trim();
        if (val) return { token: val, via: 'cookie' };
      }
    }
  }
  const auth = request.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    const val = auth.slice(7).trim();
    if (val) return { token: val, via: 'bearer' };
  }
  return { token: null, via: null };
}

function isCsrfSafe(request: FastifyRequest): boolean {
  const method = request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
  if (!request.headers.origin && request.headers['x-studio-client'] === 'web') return true;
  const origin = request.headers.origin;
  const host = request.headers.host;
  if (typeof origin === 'string' && typeof host === 'string') {
    try {
      const parsed = new URL(origin);
      if (parsed.host === host) return true;
    } catch {
      return false;
    }
  }
  return false;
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

  get localBypassAllowed(): boolean {
    return this.config.profile.mode === 'local' && process.env.NODE_ENV !== 'production';
  }

  async onModuleInit() {
    if (this.localBypassAllowed) {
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

  async resolveContext(request: FastifyRequest): Promise<ResolvedRequestContext> {
    const cached = (request as unknown as Record<symbol, ResolvedRequestContext | undefined>)[CONTEXT_SYMBOL];
    if (cached) return cached;

    const { token, via } = extractSessionToken(request);
    if (token && via) {
      if (via === 'cookie' && !isCsrfSafe(request)) {
        apiError(403, 'csrf_failed', '跨站请求被拒绝');
      }
      const session = await new AuthRepository(this.db, this.config.profile.region).resolveSession(token);
      if (!session) apiError(401, 'unauthorized', '登录会话无效或已过期');
      const ctx: ResolvedRequestContext = {
        // scope 仅保留 (tenantId, region)，严禁掺入 userId/role 破坏同租户幂等键。
        scope: { tenantId: session.tenantId, region: session.region },
        principal: {
          userId: session.userId,
          email: session.email,
          displayName: session.displayName,
          role: session.role,
          isLocalBypass: false,
          authVia: via,
        },
      };
      (request as unknown as Record<symbol, ResolvedRequestContext>)[CONTEXT_SYMBOL] = ctx;
      return ctx;
    }

    if (!this.localBypassAllowed) {
      // 非 local 模式下彻底忽略 x-tenant-id 头，必须凭有效会话访问。
      apiError(401, 'unauthorized', '请先登录');
    }
    const rawHost = typeof request.headers.host === 'string' ? request.headers.host : '';
    const hostname = rawHost.startsWith('[') ? rawHost.slice(0, rawHost.indexOf(']') + 1) : (rawHost.split(':')[0] ?? '');
    if (rawHost && !['127.0.0.1', 'localhost', '[::1]', '::1'].includes(hostname.toLowerCase())) {
      apiError(403, 'invalid_host', '本地免登模式仅允许回环主机头访问');
    }

    const scope: RepositoryScope = { tenantId: LOCAL_TENANT_ID, region: this.config.profile.region };
    await this.ensureLocalTenantSeeded();
    const ctx: ResolvedRequestContext = {
      scope,
      principal: {
        userId: null,
        email: null,
        displayName: '本地开发租户',
        role: 'owner',
        isLocalBypass: true,
        authVia: 'local_bypass',
      },
    };
    (request as unknown as Record<symbol, ResolvedRequestContext>)[CONTEXT_SYMBOL] = ctx;
    return ctx;
  }

  async scope(request: FastifyRequest): Promise<RepositoryScope> {
    return (await this.resolveContext(request)).scope;
  }

  // 仓储在外层事务中使用保存点，沿用同一个数据库连接。
  transaction<T>(work: (database: Db) => Promise<T>) {
    return this.db.transaction((tx) => work(repositoryConnection(tx)));
  }
}

const PUBLIC_ROUTE_KEY = 'studio:public';
const REVIEWER_ALLOWED_KEY = 'studio:reviewer_allowed';
const OWNER_ONLY_KEY = 'studio:owner_only';

export const Public = () => SetMetadata(PUBLIC_ROUTE_KEY, true);
export const ReviewerAllowed = () => SetMetadata(REVIEWER_ALLOWED_KEY, true);
export const OwnerOnly = () => SetMetadata(OWNER_ONLY_KEY, true);

@Injectable()
export class RbacGuard implements CanActivate {
  constructor(
    @Inject(Studio) private readonly studio: Studio,
    @Inject(Reflector) private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<FastifyRequest>();
    if (request.headers.origin && !isCsrfSafe(request)) apiError(403, 'csrf_failed', '跨站请求被拒绝');
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC_ROUTE_KEY, targets)) return true;

    const { principal } = await this.studio.resolveContext(request);
    const method = request.method.toUpperCase();
    const reviewerAllowed = method === 'POST'
      && Boolean(this.reflector.getAllAndOverride<boolean>(REVIEWER_ALLOWED_KEY, targets));
    const isReadOnly = method === 'GET' || method === 'HEAD' || method === 'OPTIONS' || reviewerAllowed;
    if (!isReadOnly && principal.role === 'reviewer') {
      apiError(403, 'forbidden', '只读审片角色无权修改资源或发起扣费生成');
    }
    if (this.reflector.getAllAndOverride<boolean>(OWNER_ONLY_KEY, targets) && principal.role !== 'owner') {
      apiError(403, 'forbidden', '仅工作区所有者可执行该管理操作');
    }
    return true;
  }
}

@Global()
@Module({ providers: [Studio, RbacGuard], exports: [Studio, RbacGuard] })
export class StudioModule {}
