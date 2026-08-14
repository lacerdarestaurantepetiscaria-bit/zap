import type { RequestHandler } from 'express';
import { AppError, forbidden, unauthorized } from '../../core/errors.js';
import { roleHas, type Permission } from '../../../shared/permissions.js';
import { resolveSession, SESSION_COOKIE } from './service.js';

/**
 * Populates req.user when a valid session cookie is present. Does not reject —
 * `requireAuth` does that, so public routes can still see an optional user.
 */
export const attachUser: RequestHandler = (req, _res, next) => {
  const token = req.cookies?.[SESSION_COOKIE];
  if (!token) return next();
  resolveSession(token)
    .then((session) => {
      if (session) {
        req.user = session.user;
        req.sessionId = session.sessionId;
      }
      next();
    })
    .catch(next);
};

export const requireAuth: RequestHandler = (req, _res, next) => {
  if (!req.user) return next(unauthorized());
  next();
};

/**
 * Bloqueia o sistema enquanto a senha inicial não for trocada.
 *
 * A senha do seed não pode operar em produção "por descuido": até a troca, só
 * ficam acessíveis a própria identidade, a troca de senha e o logout.
 */
export const requirePasswordChanged: RequestHandler = (req, _res, next) => {
  if (!req.user?.mustChangePassword) return next();
  next(
    new AppError(
      428,
      'password_change_required',
      'Defina uma nova senha antes de usar o sistema.',
    ),
  );
};

/**
 * The real RBAC gate. Every mutating route declares the permission it needs, and
 * this runs server-side — hiding a button in the UI is never the control.
 */
export function requirePermission(...permissions: Permission[]): RequestHandler {
  return (req, _res, next) => {
    if (!req.user) return next(unauthorized());
    const missing = permissions.filter((p) => !roleHas(req.user!.role, p));
    if (missing.length) {
      return next(forbidden(`Seu perfil não permite: ${missing.join(', ')}.`));
    }
    next();
  };
}
