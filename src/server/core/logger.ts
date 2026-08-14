import pino from 'pino';
import { env } from '../config/env.js';

export const logger = pino({
  level: env.isTest ? 'silent' : env.LOG_LEVEL,
  base: { app: 'odin-sales-hub' },
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'password',
      '*.password',
      'passwordHash',
      '*.passwordHash',
      'token',
      '*.token',
      'ANTHROPIC_API_KEY',
      'OPENAI_API_KEY',
      'WHATSAPP_ACCESS_TOKEN',
    ],
    censor: '[redacted]',
  },
  transport: env.isProd || env.isTest ? undefined : { target: 'pino/file', options: { destination: 1 } },
});
