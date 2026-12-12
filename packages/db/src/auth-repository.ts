import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import type { ScryptOptions } from 'node:crypto';
import { and, asc, eq, gt, isNull } from 'drizzle-orm';
import type { Currency, MembershipRole, RegionCode } from '@ai-drama-studio/contracts';
import type { Db } from './database.ts';
import { appendLedgerEntry, lockTenant } from './ledger-repository.ts';
import { required } from './repository-scope.ts';
import { appUser, membership, tenant, userSession } from './schema.ts';

function scryptAsync(password: string, salt: string, keylen: number, options: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, options, (error, derivedKey) => {
      if (error) reject(error);
      else resolve(derivedKey);
    });
  });
}
const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

// 用于未知邮箱登录时的恒定耗时比对，降低账号枚举侧信道风险。
const DUMMY_SALT = '00112233445566778899aabbccddeeff';
const DUMMY_HASH = '0'.repeat(128);

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function hashSessionToken(rawToken: string): string {
  return createHash('sha256').update(rawToken).digest('hex');
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  const derived = await scryptAsync(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt}$${derived.toString('hex')}`;
}

export async function verifyPassword(password: string, storedHash: string | null): Promise<boolean> {
  const parts = storedHash?.split('$');
  const validFormat = parts?.length === 6 && parts[0] === 'scrypt';
  const N = validFormat ? Number(parts[1]) : SCRYPT_N;
  const r = validFormat ? Number(parts[2]) : SCRYPT_R;
  const p = validFormat ? Number(parts[3]) : SCRYPT_P;
  const salt = validFormat ? parts[4]! : DUMMY_SALT;
  const expectedHex = validFormat ? parts[5]! : DUMMY_HASH;
  const expected = Buffer.from(expectedHex, 'hex');
  const derived = await scryptAsync(password, salt, expected.length || SCRYPT_KEYLEN, { N, r, p });
  const match = derived.length === expected.length && timingSafeEqual(derived, expected);
  return Boolean(validFormat && match);
}

export type SessionPrincipal = {
  sessionId: string;
  userId: string;
  email: string;
  displayName: string;
  tenantId: string;
  region: RegionCode;
  role: MembershipRole;
};

export class AuthRepository {
  private readonly db: Db;
  private readonly region: RegionCode;

  constructor(db: Db, region: RegionCode) {
    this.db = db;
    this.region = region;
  }

  async registerUser(input: {
    email: string;
    password: string;
    displayName: string;
    tenantName?: string;
    bonusPoints?: number;
    currency?: Currency;
  }) {
    const emailNormalized = normalizeEmail(input.email);
    const passwordHash = await hashPassword(input.password);
    const currency: Currency = input.currency ?? (this.region === 'global' ? 'USD' : 'CNY');
    const bonusPoints = Math.max(0, Math.trunc(input.bonusPoints ?? 0));

    return this.db.transaction(async (tx) => {
      const [existing] = await tx.select({ id: appUser.id }).from(appUser)
        .where(and(eq(appUser.region, this.region), eq(appUser.emailNormalized, emailNormalized), isNull(appUser.deletedAt)));
      if (existing) throw new Error('该邮箱已注册');

      const [createdUser] = await tx.insert(appUser).values({
        region: this.region,
        emailNormalized,
        displayName: input.displayName.trim(),
        passwordHash,
      }).returning();
      const userRow = required(createdUser, '用户');

      const [createdTenant] = await tx.insert(tenant).values({
        region: this.region,
        name: (input.tenantName?.trim() || `${userRow.displayName} 的工作室`).slice(0, 200),
      }).returning();
      const tenantRow = required(createdTenant, '租户');

      const [createdMember] = await tx.insert(membership).values({
        tenantId: tenantRow.tenantId,
        region: this.region,
        userId: userRow.id,
        role: 'owner',
      }).returning();
      const memberRow = required(createdMember, '租户成员');

      if (bonusPoints > 0) {
        const scope = { tenantId: tenantRow.tenantId, region: this.region };
        await lockTenant(tx, scope);
        await appendLedgerEntry(tx, scope, {
          idemKey: `register:bonus:${tenantRow.tenantId}`,
          kind: 'grant',
          currency,
          computePoints: bonusPoints,
          costMicros: 0n,
        });
      }

      return { user: userRow, tenant: tenantRow, membership: memberRow };
    });
  }

  async addMembership(tenantId: string, userId: string, role: MembershipRole) {
    const [row] = await this.db.insert(membership).values({
      tenantId, region: this.region, userId, role,
    }).onConflictDoUpdate({
      target: [membership.tenantId, membership.region, membership.userId],
      set: { role, deletedAt: null },
    }).returning();
    return required(row, '租户成员');
  }

  async authenticate(email: string, password: string) {
    const emailNormalized = normalizeEmail(email);
    const [userRow] = await this.db.select().from(appUser)
      .where(and(eq(appUser.region, this.region), eq(appUser.emailNormalized, emailNormalized), isNull(appUser.deletedAt)));
    const passwordOk = await verifyPassword(password, userRow?.passwordHash ?? null);
    if (!userRow || !passwordOk || userRow.status !== 'active') return null;

    const memberships = await this.db.select({
      tenantId: membership.tenantId,
      role: membership.role,
      tenantName: tenant.name,
    }).from(membership)
      .innerJoin(tenant, and(
        eq(tenant.tenantId, membership.tenantId),
        eq(tenant.region, membership.region),
        isNull(tenant.deletedAt),
      ))
      .where(and(
        eq(membership.region, this.region),
        eq(membership.userId, userRow.id),
        isNull(membership.deletedAt),
      ))
      .orderBy(asc(membership.createdAt));

    if (!memberships.length) return null;
    return { user: userRow, memberships };
  }

  async createSession(input: { userId: string; tenantId: string; ttlSeconds?: number }) {
    const rawToken = randomBytes(32).toString('hex');
    const tokenHash = hashSessionToken(rawToken);
    const expiresAt = new Date(Date.now() + (input.ttlSeconds ?? 7 * 86_400) * 1000);
    const [row] = await this.db.insert(userSession).values({
      region: this.region,
      userId: input.userId,
      tenantId: input.tenantId,
      tokenHash,
      expiresAt,
    }).returning();
    return { session: required(row, '会话'), rawToken };
  }

  async resolveSession(rawToken: string): Promise<SessionPrincipal | null> {
    if (!rawToken || rawToken.length < 32) return null;
    const tokenHash = hashSessionToken(rawToken);
    const now = new Date();
    const [row] = await this.db.select({
      sessionId: userSession.id,
      userId: appUser.id,
      email: appUser.emailNormalized,
      displayName: appUser.displayName,
      tenantId: membership.tenantId,
      region: membership.region,
      role: membership.role,
    }).from(userSession)
      .innerJoin(tenant, and(
        eq(tenant.tenantId, userSession.tenantId),
        eq(tenant.region, userSession.region),
        isNull(tenant.deletedAt),
      ))
      .innerJoin(appUser, and(
        eq(appUser.id, userSession.userId),
        eq(appUser.region, userSession.region),
        eq(appUser.status, 'active'),
        isNull(appUser.deletedAt),
      ))
      .innerJoin(membership, and(
        eq(membership.tenantId, userSession.tenantId),
        eq(membership.region, userSession.region),
        eq(membership.userId, userSession.userId),
        isNull(membership.deletedAt),
      ))
      .where(and(
        eq(userSession.region, this.region),
        eq(userSession.tokenHash, tokenHash),
        isNull(userSession.revokedAt),
        gt(userSession.expiresAt, now),
      ))
      .limit(1);
    return row ?? null;
  }

  async revokeSession(rawToken: string) {
    if (!rawToken) return;
    await this.db.update(userSession).set({ revokedAt: new Date() })
      .where(and(eq(userSession.region, this.region), eq(userSession.tokenHash, hashSessionToken(rawToken))));
  }

  async revokeAllUserSessions(userId: string) {
    await this.db.update(userSession).set({ revokedAt: new Date() })
      .where(and(eq(userSession.region, this.region), eq(userSession.userId, userId), isNull(userSession.revokedAt)));
  }
}
