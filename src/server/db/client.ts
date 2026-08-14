import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { env } from '../config/env.js';
import * as schema from './schema.js';

/**
 * Both drivers are typed through their common `PgDatabase` base rather than a
 * union — a union of the two concrete types would collapse every method's
 * overloads (e.g. `.returning()` would appear to take no arguments).
 */
export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

/**
 * Both branches speak the same PostgreSQL dialect and run the same migrations.
 * PGlite is an actual PostgreSQL build (17.x) compiled to WASM, so behaviour —
 * transactions, constraints, uuid, jsonb, numeric — matches the server driver.
 */
let dbInstance: Db | null = null;
let pgPool: pg.Pool | null = null;
let pglite: PGlite | null = null;

export function getDb(): Db {
  if (dbInstance) return dbInstance;

  if (env.driver === 'pg') {
    pgPool = new pg.Pool({
      connectionString: env.DATABASE_URL,
      max: 10,
      idleTimeoutMillis: 30_000,
    });
    dbInstance = drizzlePg(pgPool, { schema });
  } else {
    // `:memory:` keeps test runs isolated and fast; otherwise persist to DATA_DIR.
    const dataDir = env.isTest ? 'memory://' : path.resolve(process.cwd(), env.DATA_DIR);
    if (!env.isTest) mkdirSync(dataDir, { recursive: true });
    pglite = new PGlite(dataDir);
    dbInstance = drizzlePglite(pglite, { schema });
  }

  return dbInstance;
}

/** Raw SQL escape hatch used by the migrator (multi-statement DDL). */
export async function execRaw(sqlText: string): Promise<void> {
  if (env.driver === 'pg') {
    if (!pgPool) getDb();
    await pgPool!.query(sqlText);
  } else {
    if (!pglite) getDb();
    await pglite!.exec(sqlText);
  }
}

export async function closeDb(): Promise<void> {
  if (pgPool) {
    await pgPool.end();
    pgPool = null;
  }
  if (pglite) {
    await pglite.close();
    pglite = null;
  }
  dbInstance = null;
}

export { schema };
