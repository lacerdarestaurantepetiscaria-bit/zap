import { createServer } from 'node:http';
import { env } from './config/env.js';
import { logger } from './core/logger.js';
import { createApp } from './app.js';
import { getDb, closeDb } from './db/client.js';
import { runMigrations } from './db/migrate.js';
import { attachRealtime, closeRealtime } from './core/realtime.js';
import { ensureAutomationsRegistered, runAutomations } from './modules/automations/engine.js';
import { runCampaignScheduler } from './modules/marketing/scheduler.js';

async function main() {
  // Migrations run at boot so a fresh clone never needs manual table creation (§42).
  const migrations = await runMigrations();
  if (migrations.applied.length) {
    logger.info({ applied: migrations.applied }, 'migrations aplicadas na inicialização');
  }
  await ensureAutomationsRegistered();

  const app = createApp();
  const server = createServer(app);
  attachRealtime(server);

  // Periodic automation sweep. In-process on purpose: a single deployable unit is
  // easier to run and operate than a separate worker, and the rules are cheap.
  const automationTimer = setInterval(
    () => {
      runAutomations().catch((err) => logger.error({ err: err.message }, 'falha no ciclo de automações'));
    },
    15 * 60_000,
  );
  automationTimer.unref();

  // Scheduler de campanhas no mesmo processo. A idempotência está no banco
  // (índice único por campanha+cliente e trava por campanha), então um restart
  // no meio de um envio retoma sem reenviar para quem já recebeu.
  const campaignTimer = setInterval(() => {
    runCampaignScheduler().catch((err) =>
      logger.error({ err: err.message }, 'falha no ciclo de campanhas'),
    );
  }, env.CAMPAIGN_SCHEDULER_INTERVAL_MS);
  campaignTimer.unref();
  if (!env.CAMPAIGN_SCHEDULER_ENABLED) clearInterval(campaignTimer);

  server.listen(env.PORT, () => {
    logger.info(
      {
        port: env.PORT,
        database: env.driver === 'pg' ? 'PostgreSQL' : 'PGlite (embarcado)',
        demoMode: env.DEMO_MODE,
      },
      `${env.APP_NAME} disponível em http://localhost:${env.PORT}`,
    );
  });

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'encerrando aplicação');
    clearInterval(automationTimer);
    clearInterval(campaignTimer);
    await closeRealtime();
    server.close();
    await closeDb();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

// Touch the DB early so a misconfigured DATABASE_URL fails at boot, not mid-request.
getDb();

main().catch((err) => {
  logger.error({ err: err.message, stack: err.stack }, 'falha fatal na inicialização');
  process.exit(1);
});
