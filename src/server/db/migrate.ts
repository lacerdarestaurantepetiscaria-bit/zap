import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { sql } from 'drizzle-orm';
import { getDb, execRaw } from './client.js';
import { logger } from '../core/logger.js';

const MIGRATIONS_DIR = path.resolve(process.cwd(), 'drizzle');

/**
 * Plain-SQL migrator. Each file runs once, inside a transaction, and is recorded
 * with its checksum so an edited-after-apply migration is caught instead of
 * silently diverging. Works on both the `pg` and PGlite drivers.
 */
export async function runMigrations(): Promise<{ applied: string[]; skipped: string[] }> {
  const db = getDb();

  await execRaw(`
    CREATE TABLE IF NOT EXISTS _migrations (
      name text PRIMARY KEY,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    );
  `);

  const existing = await db.execute(sql`SELECT name, checksum FROM _migrations`);
  const rows = (existing as unknown as { rows?: { name: string; checksum: string }[] }).rows ?? [];
  const applieds = new Map(rows.map((r) => [r.name, r.checksum]));

  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const applied: string[] = [];
  const skipped: string[] = [];

  for (const file of files) {
    const body = readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    const checksum = createHash('sha256').update(body).digest('hex').slice(0, 32);
    const prev = applieds.get(file);

    if (prev) {
      if (prev !== checksum) {
        throw new Error(
          `Migration "${file}" foi alterada depois de aplicada (checksum divergente). ` +
            `Crie uma nova migration em vez de editar uma já aplicada.`,
        );
      }
      skipped.push(file);
      continue;
    }

    // BEGIN/COMMIT around the file: a failing migration leaves no partial schema.
    await execRaw(`BEGIN;\n${body}\nCOMMIT;`).catch(async (err) => {
      await execRaw('ROLLBACK;').catch(() => undefined);
      throw new Error(`Falha na migration "${file}": ${(err as Error).message}`);
    });

    await db.execute(sql`INSERT INTO _migrations (name, checksum) VALUES (${file}, ${checksum})`);
    applied.push(file);
    logger.info({ migration: file }, 'migration aplicada');
  }

  return { applied, skipped };
}
