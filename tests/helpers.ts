import { sql } from 'drizzle-orm';
import { getDb } from '../src/server/db/client.js';
import { runMigrations } from '../src/server/db/migrate.js';
import { categories, modifiers, pipelineStages, printers, products, users } from '../src/server/db/schema.js';
import { hashPassword } from '../src/server/modules/auth/password.js';
import { DEFAULT_PIPELINE_STAGES } from '../src/shared/domain.js';
import { ensureAutomationsRegistered } from '../src/server/modules/automations/engine.js';

export const TEST_PASSWORD = 'test1234';

let prepared = false;

/** Migrates and seeds the minimum fixture set once per test process. */
export async function prepareDatabase() {
  if (prepared) return;
  await runMigrations();
  const db = getDb();

  const passwordHash = await hashPassword(TEST_PASSWORD);
  await db
    .insert(users)
    .values([
      { name: 'Admin Teste', email: 'admin@test.local', role: 'ADMIN', passwordHash },
      { name: 'Atendente Teste', email: 'agent@test.local', role: 'AGENT', passwordHash },
      { name: 'Marketing Teste', email: 'mkt@test.local', role: 'MARKETING', passwordHash },
    ])
    .onConflictDoNothing();

  for (const [index, stage] of DEFAULT_PIPELINE_STAGES.entries()) {
    await db
      .insert(pipelineStages)
      .values({
        key: stage.key,
        label: stage.label,
        sortOrder: index,
        defaultProbability: stage.probability,
        isWon: stage.key === 'WON',
        isLost: stage.key === 'LOST',
      })
      .onConflictDoNothing({ target: pipelineStages.key });
  }

  const [productCount] = await db.select({ count: sql<number>`count(*)::int` }).from(products);
  if (productCount.count === 0) {
    const [category] = await db.insert(categories).values({ name: 'Pratos' }).returning();
    const inserted = await db
      .insert(products)
      .values([
        { name: 'Feijoada Completa', categoryId: category.id, priceCents: 3900, productionSector: 'KITCHEN' },
        { name: 'Contra-Filé Acebolado', categoryId: category.id, priceCents: 4500, productionSector: 'GRILL' },
        { name: 'Refrigerante Lata', categoryId: category.id, priceCents: 700, productionSector: 'BAR' },
        { name: 'Item Esgotado', categoryId: category.id, priceCents: 1000, available: false },
      ])
      .returning();
    await db.insert(modifiers).values({
      productId: inserted[0].id,
      name: 'Torresmo extra',
      priceCents: 600,
    });
  }

  const [printerCount] = await db.select({ count: sql<number>`count(*)::int` }).from(printers);
  if (printerCount.count === 0) {
    await db.insert(printers).values([
      { name: 'Caixa', station: 'CAIXA', transport: 'DEMO', paperWidth: 'MM80', sectors: [], receiptKinds: ['CUSTOMER'] },
      { name: 'Cozinha', station: 'COZINHA', transport: 'DEMO', paperWidth: 'MM80', sectors: ['KITCHEN'], receiptKinds: ['PRODUCTION'] },
      { name: 'Chapa', station: 'CHAPA', transport: 'DEMO', paperWidth: 'MM58', sectors: ['GRILL'], receiptKinds: ['PRODUCTION'] },
    ]);
  }

  await ensureAutomationsRegistered();
  prepared = true;
}

export async function productByName(name: string) {
  const db = getDb();
  const rows = await db.select().from(products);
  const found = rows.find((p) => p.name.startsWith(name));
  if (!found) throw new Error(`Produto de teste não encontrado: ${name}`);
  return found;
}

/** Unique phone per test so suites never collide on the customers.phone index. */
let phoneSeq = 0;
export function uniquePhone(): string {
  phoneSeq += 1;
  return `5521${String(900000000 + phoneSeq).slice(0, 9)}`;
}
