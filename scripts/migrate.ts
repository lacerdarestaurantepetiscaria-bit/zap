import { runMigrations } from '../src/server/db/migrate.js';
import { closeDb } from '../src/server/db/client.js';
import { env } from '../src/server/config/env.js';

const result = await runMigrations();
console.log(`Driver: ${env.driver === 'pg' ? 'PostgreSQL (servidor)' : 'PGlite (embarcado)'}`);
console.log(`Migrations aplicadas: ${result.applied.length ? result.applied.join(', ') : 'nenhuma (já atualizado)'}`);
if (result.skipped.length) console.log(`Já aplicadas: ${result.skipped.length}`);
await closeDb();
