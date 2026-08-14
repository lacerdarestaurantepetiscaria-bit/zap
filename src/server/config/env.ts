import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

/** Minimal .env loader (no dependency): first definition wins, real env vars win over the file. */
function loadDotEnv(file = '.env') {
  const full = path.resolve(process.cwd(), file);
  if (!existsSync(full)) return;
  for (const rawLine of readFileSync(full, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadDotEnv(process.env.ENV_FILE || '.env');

const bool = (def: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === '' ? def : /^(1|true|yes|on)$/i.test(v)));

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  APP_NAME: z.string().default('ODIN WhatsApp Sales Hub'),
  APP_URL: z.string().default('http://localhost:3000'),

  /**
   * Empty  -> embedded PGlite at DATA_DIR (zero-config dev/demo/test).
   * postgres://... -> real PostgreSQL server.
   * Both run the exact same schema and migrations; only the driver differs.
   */
  DATABASE_URL: z.string().optional().default(''),
  DATA_DIR: z.string().default('./data/pgdata'),
  MEDIA_DIR: z.string().default('./data/media'),

  SESSION_SECRET: z.string().default(''),
  SESSION_TTL_HOURS: z.coerce.number().int().positive().default(12),
  DEMO_MODE: bool(true),
  SEED_DEMO: bool(true),

  WHATSAPP_VERIFY_TOKEN: z.string().default(''),
  WHATSAPP_ACCESS_TOKEN: z.string().default(''),
  WHATSAPP_PHONE_NUMBER_ID: z.string().default(''),
  WHATSAPP_APP_SECRET: z.string().default(''),
  WHATSAPP_API_VERSION: z.string().default('v23.0'),
  WHATSAPP_MEDIA_DOWNLOAD: bool(true),

  AI_PROVIDER: z.enum(['anthropic', 'openai', 'demo', 'auto']).default('auto'),
  ANTHROPIC_API_KEY: z.string().default(''),
  ANTHROPIC_MODEL: z.string().default('claude-opus-5'),
  OPENAI_API_KEY: z.string().default(''),
  OPENAI_MODEL: z.string().default('gpt-4.1'),
  AI_AUTO_REPLY: bool(true),
  AI_MAX_TOOL_ROUNDS: z.coerce.number().int().min(1).max(8).default(4),

  TRANSCRIPTION_PROVIDER: z.enum(['openai', 'none']).default('none'),
  TRANSCRIPTION_MODEL: z.string().default('whisper-1'),

  CAMPAIGN_SCHEDULER_ENABLED: bool(true),
  CAMPAIGN_SCHEDULER_INTERVAL_MS: z.coerce.number().int().min(5000).default(30_000),

  PRINT_AUTO: bool(true),
  PRINT_BRIDGE_TOKEN: z.string().default(''),
  PRINT_DEFAULT_WIDTH: z.enum(['MM58', 'MM80']).default('MM80'),

  ODIN_API_URL: z.string().default(''),
  ODIN_API_TOKEN: z.string().default(''),

  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(300),
  LOG_LEVEL: z.string().default('info'),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error('Configuração inválida em .env:');
  for (const issue of parsed.error.issues) {
    console.error(`  - ${issue.path.join('.')}: ${issue.message}`);
  }
  process.exit(1);
}

const raw = parsed.data;

const isProd = raw.NODE_ENV === 'production';

if (isProd) {
  const missing: string[] = [];
  if (!raw.SESSION_SECRET || raw.SESSION_SECRET.length < 32) missing.push('SESSION_SECRET (mín. 32 caracteres)');
  if (!raw.DATABASE_URL) missing.push('DATABASE_URL (PostgreSQL é obrigatório em produção)');
  if (missing.length) {
    console.error('Variáveis obrigatórias ausentes para NODE_ENV=production:');
    for (const m of missing) console.error(`  - ${m}`);
    process.exit(1);
  }
}

export const env = {
  ...raw,
  isProd,
  isTest: raw.NODE_ENV === 'test',
  /** Dev/test fall back to a fixed dev secret so `npm run dev` needs no setup. */
  sessionSecret: raw.SESSION_SECRET || 'odin-dev-insecure-session-secret-change-me',
  driver: (raw.DATABASE_URL ? 'pg' : 'pglite') as 'pg' | 'pglite',
  whatsappConfigured: Boolean(raw.WHATSAPP_ACCESS_TOKEN && raw.WHATSAPP_PHONE_NUMBER_ID),
  aiConfigured: Boolean(raw.ANTHROPIC_API_KEY || raw.OPENAI_API_KEY),
  transcriptionConfigured: raw.TRANSCRIPTION_PROVIDER === 'openai' && Boolean(raw.OPENAI_API_KEY),
};

export type Env = typeof env;
