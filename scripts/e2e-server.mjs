import { spawnSync, spawn } from 'node:child_process';
import { rmSync } from 'node:fs';

/**
 * Sobe o servidor para os testes de navegador com banco e mídia próprios,
 * recriados do zero a cada execução para que os testes partam de um estado
 * conhecido sem tocar no ambiente de desenvolvimento.
 */
const PORT = process.env.E2E_PORT ?? '3100';
const env = {
  ...process.env,
  NODE_ENV: 'development',
  PORT,
  DATABASE_URL: '',
  DATA_DIR: './data/e2e/pgdata',
  MEDIA_DIR: './data/e2e/media',
  DEMO_MODE: 'true',
  SEED_DEMO: 'true',
  AI_PROVIDER: 'demo',
  LOG_LEVEL: 'error',
  SESSION_SECRET: 'e2e-secret-that-is-at-least-32-characters-long',
  CAMPAIGN_SCHEDULER_ENABLED: 'false',
  // A suíte de navegador gera muito mais tráfego que um operador humano
  // (10 páginas × 6 larguras em segundos). O limite alto aqui é configuração
  // do harness, não relaxamento da proteção em produção.
  RATE_LIMIT_MAX: '100000',
  ENV_FILE: 'scripts/e2e.env',
};

rmSync('./data/e2e', { recursive: true, force: true });

const seed = spawnSync('npx', ['tsx', 'scripts/seed.ts'], { env, stdio: 'inherit', shell: true });
if (seed.status !== 0) process.exit(seed.status ?? 1);

const server = spawn('node', ['dist/server/main.js'], { env, stdio: 'inherit', shell: false });
const stop = () => { server.kill(); process.exit(0); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
server.on('exit', (code) => process.exit(code ?? 0));
