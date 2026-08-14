import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '../../db/client.js';
import { users } from '../../db/schema.js';
import { env } from '../../config/env.js';
import { ah, param, parseBody } from '../../core/http.js';
import { audit } from '../../core/audit.js';
import { badRequest, notFound } from '../../core/errors.js';
import { ROLES, ROLE_PERMISSIONS, type Role } from '../../../shared/permissions.js';
import { login, logout, revokeAllSessions, SESSION_COOKIE } from './service.js';
import { hashPassword, verifyPassword } from './password.js';
import { requireAuth, requirePermission } from './middleware.js';

export const authRouter: Router = Router();

/**
 * Freio de força bruta no envio de credenciais.
 *
 * Conta apenas as tentativas QUE FALHAM. Contar também os acertos punia o uso
 * legítimo: uma equipe atrás de um único IP (NAT do escritório) esgotava a cota
 * apenas entrando no sistema, e um atendente bloqueava o outro.
 */
const loginLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: env.isTest ? 1000 : 10,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'rate_limited', message: 'Muitas tentativas de login. Aguarde alguns minutos.' },
});

const loginSchema = z.object({
  email: z.string().min(3),
  password: z.string().min(1),
});

authRouter.post(
  '/login',
  loginLimiter,
  ah(async (req, res) => {
    const body = parseBody(loginSchema, req);
    const result = await login(body.email, body.password, {
      ip: req.ip,
      userAgent: req.get('user-agent'),
    });

    res.cookie(SESSION_COOKIE, result.token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: env.isProd,
      expires: result.expiresAt,
      path: '/',
    });

    await audit({ type: 'USER', id: result.user.id, label: result.user.name }, 'LOGIN', 'user', result.user.id, {}, req.ip);

    res.json({
      user: { ...result.user, mustChangePassword: result.mustChangePassword },
      permissions: ROLE_PERMISSIONS[result.user.role],
      expiresAt: result.expiresAt.toISOString(),
      mustChangePassword: result.mustChangePassword,
    });
  }),
);

authRouter.post(
  '/logout',
  ah(async (req, res) => {
    const token = req.cookies?.[SESSION_COOKIE];
    if (req.user) {
      await audit({ type: 'USER', id: req.user.id, label: req.user.name }, 'LOGOUT', 'user', req.user.id, {}, req.ip);
    }
    await logout(token);
    res.clearCookie(SESSION_COOKIE, { path: '/' });
    res.json({ ok: true });
  }),
);

authRouter.get(
  '/me',
  requireAuth,
  ah(async (req, res) => {
    res.json({ user: req.user, permissions: ROLE_PERMISSIONS[req.user!.role] });
  }),
);

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(8).max(200),
});

/** Troca da própria senha. Também é o caminho obrigatório no primeiro acesso. */
authRouter.post(
  '/change-password',
  requireAuth,
  ah(async (req, res) => {
    const body = parseBody(changePasswordSchema, req);
    const db = getDb();

    const [row] = await db.select().from(users).where(eq(users.id, req.user!.id)).limit(1);
    if (!row) throw notFound('Usuário não encontrado.');

    if (!(await verifyPassword(body.currentPassword, row.passwordHash))) {
      throw badRequest('Senha atual incorreta.');
    }
    if (await verifyPassword(body.newPassword, row.passwordHash)) {
      throw badRequest('A nova senha precisa ser diferente da atual.');
    }

    await db
      .update(users)
      .set({
        passwordHash: await hashPassword(body.newPassword),
        mustChangePassword: false,
        passwordChangedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(users.id, req.user!.id));

    await audit({ type: 'USER', id: req.user!.id, label: req.user!.name }, 'PASSWORD_CHANGE', 'user', req.user!.id, {}, req.ip);

    // Todas as outras sessões caem; a atual é renovada logo abaixo.
    await revokeAllSessions(req.user!.id);
    const renewed = await login(row.email, body.newPassword, {
      ip: req.ip,
      userAgent: req.get('user-agent'),
    });
    res.cookie(SESSION_COOKIE, renewed.token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: env.isProd,
      expires: renewed.expiresAt,
      path: '/',
    });

    res.json({ ok: true });
  }),
);

/* ------------------------------------------------------------- user management */

authRouter.get(
  '/users',
  requireAuth,
  requirePermission('user:read'),
  ah(async (_req, res) => {
    const rows = await getDb()
      .select({
        id: users.id,
        name: users.name,
        email: users.email,
        role: users.role,
        active: users.active,
        lastLoginAt: users.lastLoginAt,
        createdAt: users.createdAt,
      })
      .from(users)
      .orderBy(users.name);
    res.json(rows);
  }),
);

const createUserSchema = z.object({
  name: z.string().min(2),
  email: z.string().email(),
  password: z.string().min(8),
  role: z.enum(ROLES),
});

authRouter.post(
  '/users',
  requireAuth,
  requirePermission('user:write'),
  ah(async (req, res) => {
    const body = parseBody(createUserSchema, req);
    const db = getDb();

    const [dup] = await db.select({ id: users.id }).from(users).where(eq(users.email, body.email)).limit(1);
    if (dup) throw badRequest('Já existe um usuário com este e-mail.');

    const [created] = await db
      .insert(users)
      .values({
        name: body.name,
        email: body.email,
        role: body.role,
        passwordHash: await hashPassword(body.password),
      })
      .returning({ id: users.id, name: users.name, email: users.email, role: users.role });

    await audit({ type: 'USER', id: req.user!.id, label: req.user!.name }, 'CREATE', 'user', created.id, {
      role: body.role,
    }, req.ip);

    res.status(201).json(created);
  }),
);

const updateUserSchema = z.object({
  name: z.string().min(2).optional(),
  role: z.enum(ROLES).optional(),
  active: z.boolean().optional(),
  password: z.string().min(8).optional(),
});

authRouter.patch(
  '/users/:id',
  requireAuth,
  requirePermission('user:write'),
  ah(async (req, res) => {
    const body = parseBody(updateUserSchema, req);
    const db = getDb();
    const [target] = await db.select().from(users).where(eq(users.id, param(req, 'id'))).limit(1);
    if (!target) throw notFound('Usuário não encontrado.');

    // Guard against locking everyone out of the installation.
    if (target.role === 'ADMIN' && (body.role !== undefined || body.active === false)) {
      const admins = await db.select({ id: users.id }).from(users).where(eq(users.role, 'ADMIN' as Role));
      const activeAdmins = admins.length;
      if (activeAdmins <= 1) throw badRequest('É necessário manter ao menos um administrador ativo.');
    }

    const patch: Record<string, unknown> = { updatedAt: new Date() };
    if (body.name !== undefined) patch.name = body.name;
    if (body.role !== undefined) patch.role = body.role;
    if (body.active !== undefined) patch.active = body.active;
    if (body.password !== undefined) patch.passwordHash = await hashPassword(body.password);

    await db.update(users).set(patch).where(eq(users.id, param(req, 'id')));

    // A role change or deactivation must not leave live sessions with stale rights.
    if (body.role !== undefined || body.active === false || body.password !== undefined) {
      await revokeAllSessions(param(req, 'id'));
    }

    await audit({ type: 'USER', id: req.user!.id, label: req.user!.name }, 'UPDATE', 'user', param(req, 'id'), {
      changed: Object.keys(body),
    }, req.ip);

    res.json({ ok: true });
  }),
);
