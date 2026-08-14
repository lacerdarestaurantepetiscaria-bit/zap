import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { ZodError, type ZodTypeAny, type z } from 'zod';
import { AppError } from './errors.js';
import { logger } from './logger.js';
import type { Role } from '../../shared/permissions.js';

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  role: Role;
  mustChangePassword?: boolean;
}

declare module 'express-serve-static-core' {
  interface Request {
    user?: AuthUser;
    sessionId?: string;
  }
}

/** Wraps an async handler so rejected promises reach the error middleware. */
export function ah(fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler {
  return (req, res, next) => {
    fn(req, res, next).catch(next);
  };
}

/**
 * Express 5 types a route param as `string | string[]` (a repeated `:id` yields an
 * array). Routes want a single value, so normalise here rather than casting at
 * every call site.
 */
export function param(req: Request, name: string): string {
  const value = (req.params as Record<string, string | string[]>)[name];
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

export function parseBody<T extends ZodTypeAny>(schema: T, req: Request): z.infer<T> {
  return schema.parse(req.body ?? {});
}

export function parseQuery<T extends ZodTypeAny>(schema: T, req: Request): z.infer<T> {
  return schema.parse(req.query ?? {});
}

export function errorHandler(): (err: unknown, req: Request, res: Response, next: NextFunction) => void {
  return (err, req, res, _next) => {
    if (res.headersSent) return;

    if (err instanceof ZodError) {
      res.status(400).json({
        error: 'validation_error',
        message: 'Dados inválidos.',
        issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
      return;
    }

    if (err instanceof AppError) {
      res.status(err.status).json({ error: err.code, message: err.message, details: err.details });
      return;
    }

    const e = err as Error;
    logger.error({ err: { message: e?.message, stack: e?.stack }, path: req.path }, 'erro não tratado');
    res.status(500).json({ error: 'internal_error', message: 'Erro interno do servidor.' });
  };
}

export function notFoundHandler(): RequestHandler {
  return (req, res) => {
    res.status(404).json({ error: 'not_found', message: `Rota não encontrada: ${req.method} ${req.path}` });
  };
}
