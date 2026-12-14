import { Body, Controller, Get, Inject, Module, Post, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { AuthRepository, LedgerRepository } from '@ai-drama-studio/db';
import { loginRequestSchema, registerRequestSchema } from '@ai-drama-studio/contracts';
import { hashKey } from '@ai-drama-studio/worker';
import {
  apiError, extractSessionToken, parse, Public, SESSION_COOKIE_NAME, Studio,
} from '../../studio.module.ts';

function setSessionCookie(reply: FastifyReply, token: string, secure: boolean) {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    'Max-Age=604800',
    ...(secure ? ['Secure'] : []),
  ];
  reply.header('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(reply: FastifyReply, secure: boolean) {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    'Max-Age=0',
    ...(secure ? ['Secure'] : []),
  ];
  reply.header('Set-Cookie', parts.join('; '));
}

@Public()
@Controller('auth')
class AuthController {
  constructor(@Inject(Studio) private readonly studio: Studio) {}

  private registrationBonusPoints(): number {
    const raw = process.env.REGISTRATION_BONUS_POINTS;
    if (raw === undefined) return 500;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 100_000 ? parsed : 500;
  }

  private async checkLoginRateLimit(key: string) {
    const redisKey = 'studio:login-rl:' + hashKey(key);
    try {
      const count = await this.studio.redis.incr(redisKey);
      if (count === 1) await this.studio.redis.expire(redisKey, 300);
      if (count > 20) apiError(429, 'rate_limited', '登录尝试过于频繁，请稍后再试', true);
    } catch (error) {
      if (error instanceof Error && 'getStatus' in error) throw error;
      // Redis 短暂异常不阻断登录校验本身。
    }
  }

  @Post('register')
  async register(@Req() request: FastifyRequest, @Body() body: unknown, @Res({ passthrough: true }) reply: FastifyReply) {
    const input = parse(registerRequestSchema, body);
    const allowed = process.env.BETA_EMAILS?.toLowerCase().split(',').map(email => email.trim());
    if (!this.studio.localBypassAllowed && !allowed?.includes(input.email.toLowerCase())) {
      apiError(403, 'invite_required', '当前仅向受邀邮箱开放注册');
    }
    await this.checkLoginRateLimit('register:' + request.ip);
    const region = this.studio.config.profile.region;
    const auth = new AuthRepository(this.studio.db, region);
    let created: Awaited<ReturnType<AuthRepository['registerUser']>>;
    try {
      created = await auth.registerUser({
        email: input.email,
        password: input.password,
        displayName: input.displayName,
        ...(input.tenantName !== undefined && { tenantName: input.tenantName }),
        bonusPoints: this.registrationBonusPoints(),
      });
    } catch (error) {
      const pgCode = (error as { code?: string; cause?: { code?: string } } | null)?.code
        ?? (error as { cause?: { code?: string } } | null)?.cause?.code;
      if ((error instanceof Error && error.message === '该邮箱已注册') || pgCode === '23505') {
        apiError(409, 'email_exists', '该邮箱已注册');
      }
      throw error;
    }
    const { rawToken } = await auth.createSession({
      userId: created.user.id,
      tenantId: created.tenant.tenantId,
    });
    setSessionCookie(reply, rawToken, this.studio.config.profile.mode === 'production');
    return {
      user: { id: created.user.id, email: created.user.emailNormalized, displayName: created.user.displayName },
      tenant: { id: created.tenant.tenantId, name: created.tenant.name, region },
      role: created.membership.role,
      ...(!request.headers.origin && request.headers['x-studio-client'] !== 'web' && { token: rawToken }),
    };
  }

  @Post('login')
  async login(@Req() request: FastifyRequest, @Body() body: unknown, @Res({ passthrough: true }) reply: FastifyReply) {
    const input = parse(loginRequestSchema, body);
    await this.checkLoginRateLimit(`${input.email.toLowerCase()}|${request.ip ?? 'unknown'}`);
    const region = this.studio.config.profile.region;
    const auth = new AuthRepository(this.studio.db, region);
    const authenticated = await auth.authenticate(input.email, input.password);
    if (!authenticated) apiError(401, 'invalid_credentials', '邮箱或密码错误');
    const primary = authenticated.memberships[0]!;
    const { rawToken } = await auth.createSession({
      userId: authenticated.user.id,
      tenantId: primary.tenantId,
    });
    setSessionCookie(reply, rawToken, this.studio.config.profile.mode === 'production');
    return {
      user: {
        id: authenticated.user.id,
        email: authenticated.user.emailNormalized,
        displayName: authenticated.user.displayName,
      },
      tenant: { id: primary.tenantId, name: primary.tenantName, region },
      role: primary.role,
      ...(!request.headers.origin && request.headers['x-studio-client'] !== 'web' && { token: rawToken }),
    };
  }

  @Post('logout')
  async logout(@Req() request: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const { token } = extractSessionToken(request);
    if (token) {
      await new AuthRepository(this.studio.db, this.studio.config.profile.region).revokeSession(token);
    }
    clearSessionCookie(reply, this.studio.config.profile.mode === 'production');
    return { ok: true };
  }

  @Get('me')
  async me(@Req() request: FastifyRequest) {
    const { token } = extractSessionToken(request);
    if (!token && !this.studio.localBypassAllowed) {
      return {
        authenticated: false,
        localBypassAllowed: false,
        user: null,
        tenantId: null,
        region: this.studio.config.profile.region,
        role: null,
        balance: null,
      };
    }
    const { scope, principal } = await this.studio.resolveContext(request);
    const balance = await new LedgerRepository(this.studio.db, scope).getBalanceSummary();
    return {
      authenticated: !principal.isLocalBypass,
      localBypassAllowed: this.studio.localBypassAllowed,
      user: {
        id: principal.userId,
        email: principal.email,
        displayName: principal.displayName,
      },
      tenantId: scope.tenantId,
      region: scope.region,
      role: principal.role,
      balance,
    };
  }
}

@Module({ controllers: [AuthController] })
export class AuthModule {}
