import { execSync } from 'node:child_process';
import { existsSync, copyFileSync } from 'node:fs';
import path from 'node:path';

/** One-command environment preparation: env file, migrations, seed. */
const root = process.cwd();
const envPath = path.join(root, '.env');

console.log('ODIN WhatsApp Sales Hub — setup\n');

if (!existsSync(envPath)) {
  copyFileSync(path.join(root, '.env.example'), envPath);
  console.log('[1/3] .env criado a partir de .env.example');
} else {
  console.log('[1/3] .env já existe (mantido)');
}

const node = process.versions.node.split('.').map(Number);
if (node[0] < 20) {
  console.error(`Node.js 20+ é necessário (encontrado ${process.versions.node}).`);
  process.exit(1);
}

console.log('[2/3] aplicando migrations...');
execSync('npx tsx scripts/migrate.ts', { stdio: 'inherit' });

console.log('[3/3] populando dados iniciais...');
execSync('npx tsx scripts/seed.ts', { stdio: 'inherit' });

console.log('Pronto. Execute "npm run dev" e acesse http://localhost:5173');
