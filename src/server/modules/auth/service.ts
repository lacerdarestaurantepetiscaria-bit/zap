import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { getDb } from '../../db/client.js';
import { sessions, users } from '../../db/schema.js';
import { env } from '../../config/env.js';
import { unauthorized } from '../../core/errors.js';
import { verifyPassword } from './password.js';
import type { AuthUser } from '../../core/http.js';
import type { Role } from '../../../shared/permissions.js';

export const SESSION_COOKIE = 'odin_session';

/**
 * The cookie holds an opaque random token. Only its HMAC is stored, so a database
 * leak does not yield usable session tokens, and revocation is a single UPDATE.
 */
function tokenHash(token: string): string {
  return createHmac('sha256', env.sessionSecret).update(token).digest('hex');
}

export interface LoginResult {
  token: string;
  expiresAt: Date;
  user: AuthUser;
  mustChangePassword: boolean;
}

export async function login(
  email: string,
  password: string,
  meta: { ip?: string | null; userAgent?: string | null } = {},
): Promise<LoginResult> {
  const db = getDb();
  const [row] = await db
    .select()
    .from(users)
    .where(sql`lower(${users.email}) = lower(${email})`)
    .limit(1);

  // Always run a verification so a missing account and a wrong password cost the
  // same time — otherwise response timing enumerates valid e-mails.
  const stored = row?.passwordHash ?? 'scrypt$00$00';
  const ok = await verifyPassword(password, stored);

  if (!row || !ok || !row.active) throw unauthorized('E-mail ou senha inválidos.');

  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + env.SESSION_TTL_HOURS * 3600_000);

  await db.insert(sessions).values({
    userId: row.id,
    tokenHash: tokenHash(token),
    expiresAt,
    ip: meta.ip ?? null,
    userAgent: meta.userAgent ?? null,
  });

  await db.update(users).set({ lastLoginAt: new Date(), updatedAt: new Date() }).where(eq(users.id, row.id));

  return {
    token,
    expiresAt,
    user: { id: row.id, name: row.name, email: row.email, role: row.role as Role },
    mustChangePassword: row.mustChangePassword,
  };
}

export async function resolveSession(token: string): Promise<{ user: AuthUser; sessionId: string } | null> {
  if (!token) return null;
  const db = getDb();
  const hash = tokenHash(token);

  const [row] = await db
    .select({
      sessionId: sessions.id,
      storedHash: sessions.tokenHash,
      userId: users.id,
      name: users.name,
      email: users.email,
      role: users.role,
      active: users.active,
      mustChangePassword: users.mustChangePassword,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.tokenHash, hash), isNull(sessions.revokedAt), gt(sessions.expiresAt, new Date())))
    .limit(1);

  if (!row || !row.active) return null;

  const a = Buffer.from(row.storedHash);
  const b = Buffer.from(hash);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  return {
    sessionId: row.sessionId,
    user: {
      id: row.userId,
      name: row.name,
      email: row.email,
      role: row.role as Role,
      mustChangePassword: row.mustChangePassword,
    },
  };
}

export async function logout(token: string): Promise<void> {
  if (!token) return;
  await getDb()
    .update(sessions)
    .set({ revokedAt: new Date() })
    .where(eq(sessions.tokenHash, tokenHash(token)));
}

export async function revokeAllSessions(userId: string): Promise<void> {
  await getDb()
    .update(sessions)
    .set({ revokedAt: new Date() })
    .where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt)));
}
