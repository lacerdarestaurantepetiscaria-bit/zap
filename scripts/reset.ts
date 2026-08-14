import { rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import { env } from '../src/server/config/env.js';

/** Destroys local state. Refuses to touch a real PostgreSQL server. */
if (env.driver === 'pg') {
  console.error('DATABASE_URL aponta para um PostgreSQL real. Este comando não apaga bancos de servidor.');
  console.error('Recrie o schema manualmente ou aponte para o PGlite embarcado.');
  process.exit(1);
}

const dir = path.resolve(process.cwd(), env.DATA_DIR);
if (existsSync(dir)) {
  rmSync(dir, { recursive: true, force: true });
  console.log(`Banco embarcado removido: ${dir}`);
} else {
  console.log('Nada para remover.');
}
console.log('Execute "npm run setup" para recriar.');
