import { existsSync } from 'node:fs';
import path from 'node:path';
import express, { type Express, type Request } from 'express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { env } from './config/env.js';
import { errorHandler, notFoundHandler } from './core/http.js';
import { attachUser } from './modules/auth/middleware.js';
import { authRouter } from './modules/auth/routes.js';
import { apiRouter, bridgeRouter } from './routes/api.js';
import { integrationRouter } from './routes/integration.js';
import { webhookRouter } from './modules/whatsapp/routes.js';
import { resolveProviderName } from './modules/ai/provider.js';

export function createApp(): Express {
  const app = express();

  app.set('trust proxy', 1);

  app.use(
    helmet({
      contentSecurityPolicy: env.isProd
        ? {
            directives: {
              defaultSrc: ["'self'"],
              scriptSrc: ["'self'"],
              styleSrc: ["'self'", "'unsafe-inline'"],
              imgSrc: ["'self'", 'data:', 'https:'],
              connectSrc: ["'self'", 'ws:', 'wss:'],
            },
          }
        : false,
      crossOriginEmbedderPolicy: false,
    }),
  );

  // The webhook signature is computed over the exact bytes Meta sent, so the raw
  // body must be captured before JSON parsing rewrites it.
  app.use(
    express.json({
      limit: '2mb',
      verify: (req: Request & { rawBody?: Buffer }, _res, buf) => {
        req.rawBody = Buffer.from(buf);
      },
    }),
  );
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));
  app.use(cookieParser());

  app.use(
    rateLimit({
      windowMs: env.RATE_LIMIT_WINDOW_MS,
      max: env.isTest ? 100_000 : env.RATE_LIMIT_MAX,
      standardHeaders: true,
      legacyHeaders: false,
      // Meta's webhook must never be throttled away.
      skip: (req) => req.path.startsWith('/webhooks/'),
    }),
  );

  /*
   * Respostas de API nunca podem ser cacheadas pelo navegador.
   *
   * Sem estes cabeçalhos, um GET sem `Cache-Control` é cacheado
   * heuristicamente: a lista de conversas e a fila de impressão continuavam
   * mostrando dados antigos até um recarregamento manual.
   */
  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    next();
  });

  app.use(attachUser);

  app.get('/health', (_req, res) => {
    res.json({
      ok: true,
      app: env.APP_NAME,
      time: new Date().toISOString(),
      demoMode: env.DEMO_MODE,
      database: env.driver,
      whatsapp: env.whatsappConfigured,
      ai: resolveProviderName(),
    });
  });

  app.use('/webhooks', webhookRouter);
  app.use('/api/auth', authRouter);

  // These must be mounted before the '/api' router: it applies `requireAuth` to
  // everything under its prefix, and Express matches mounts in order — so a
  // broader '/api' registered first would shadow them and reject their own
  // token-based authentication with a 401.
  app.use('/api/print-bridge', bridgeRouter);
  app.use('/api/v1/integration', integrationRouter);

  app.use('/api', apiRouter);

  // Built SPA (production). In dev, Vite serves the frontend and proxies here.
  const publicDir = path.resolve(process.cwd(), 'dist/public');
  if (existsSync(publicDir)) {
    app.use(express.static(publicDir, { index: false, maxAge: '1h' }));
    app.get(/^\/(?!api|webhooks|health).*/, (_req, res) => {
      res.sendFile(path.join(publicDir, 'index.html'));
    });
  }

  app.use(notFoundHandler());
  app.use(errorHandler());

  return app;
}
