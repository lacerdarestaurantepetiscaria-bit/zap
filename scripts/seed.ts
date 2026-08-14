import { sql } from 'drizzle-orm';
import { getDb, closeDb } from '../src/server/db/client.js';
import { runMigrations } from '../src/server/db/migrate.js';
import {
  categories,
  comboItems,
  customers,
  companies,
  modifiers,
  pipelineStages,
  printers,
  products,
  users,
} from '../src/server/db/schema.js';
import { hashPassword } from '../src/server/modules/auth/password.js';
import { env } from '../src/server/config/env.js';
import { DEFAULT_PIPELINE_STAGES } from '../src/shared/domain.js';
import { ensureAutomationsRegistered } from '../src/server/modules/automations/engine.js';
import { handleInbound } from '../src/server/modules/whatsapp/inbound.js';
import { createOrder } from '../src/server/modules/orders/service.js';
import { recalculateAll } from '../src/server/modules/intelligence/scoring.js';

/**
 * Seeds the installation.
 *
 * Baseline (users, pipeline stages, printers, automations) is always created.
 * Demo business data is created only when SEED_DEMO=true and is flagged
 * `is_demo`, so production data is never silently mixed with samples (§38).
 */

const DEMO_PASSWORD = 'odin1234';

async function seedUsers() {
  const db = getDb();
  const accounts = [
    { name: 'Administrador', email: 'admin@odin.local', role: 'ADMIN' },
    { name: 'Gerente Comercial', email: 'gerente@odin.local', role: 'MANAGER' },
    { name: 'Atendente', email: 'atendente@odin.local', role: 'AGENT' },
    { name: 'Vendedor', email: 'vendas@odin.local', role: 'SALES' },
    { name: 'Marketing', email: 'marketing@odin.local', role: 'MARKETING' },
  ];

  const passwordHash = await hashPassword(DEMO_PASSWORD);
  // Fora do modo demonstração a senha do seed é apenas provisória: o usuário é
  // obrigado a trocá-la no primeiro acesso, e o sistema recusa operar até lá.
  const mustChange = !env.DEMO_MODE;
  let created = 0;
  for (const account of accounts) {
    const inserted = await db
      .insert(users)
      .values({ ...account, passwordHash, mustChangePassword: mustChange })
      .onConflictDoNothing()
      .returning({ id: users.id });
    if (inserted.length) created += 1;
  }
  return created;
}

async function seedPipeline() {
  const db = getDb();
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
}

async function seedPrinters() {
  const db = getDb();
  const [existing] = await db.select({ count: sql<number>`count(*)::int` }).from(printers);
  if (existing.count > 0) return;

  await db.insert(printers).values([
    {
      name: 'Caixa (cliente)',
      station: 'CAIXA',
      transport: 'DEMO',
      paperWidth: 'MM80',
      sectors: [],
      receiptKinds: ['CUSTOMER', 'DELIVERY'],
    },
    {
      name: 'Cozinha',
      station: 'COZINHA',
      transport: 'DEMO',
      paperWidth: 'MM80',
      sectors: ['KITCHEN'],
      receiptKinds: ['PRODUCTION'],
    },
    {
      name: 'Chapa',
      station: 'CHAPA',
      transport: 'DEMO',
      paperWidth: 'MM58',
      sectors: ['GRILL'],
      receiptKinds: ['PRODUCTION'],
    },
    {
      name: 'Bar',
      station: 'BAR',
      transport: 'DEMO',
      paperWidth: 'MM58',
      sectors: ['BAR'],
      receiptKinds: ['PRODUCTION'],
    },
  ]);
}

async function seedCatalog() {
  const db = getDb();
  const [existing] = await db.select({ count: sql<number>`count(*)::int` }).from(products);
  if (existing.count > 0) return;

  const cats = await db
    .insert(categories)
    .values([
      { name: 'Pratos', sortOrder: 1 },
      { name: 'Grelhados', sortOrder: 2 },
      { name: 'Bebidas', sortOrder: 3 },
      { name: 'Sobremesas', sortOrder: 4 },
    ])
    .returning();

  const byName = new Map(cats.map((c) => [c.name, c.id]));

  const inserted = await db
    .insert(products)
    .values([
      { name: 'Feijoada Completa', categoryId: byName.get('Pratos'), priceCents: 3900, productionSector: 'KITCHEN', description: 'Feijoada tradicional com acompanhamentos.', upsellTags: ['refrigerante', 'pudim'], sortOrder: 1 },
      { name: 'Carne Assada', categoryId: byName.get('Pratos'), priceCents: 3200, productionSector: 'KITCHEN', description: 'Carne assada com arroz e farofa.', upsellTags: ['refrigerante'], sortOrder: 2 },
      { name: 'Frango Grelhado', categoryId: byName.get('Grelhados'), priceCents: 2900, productionSector: 'GRILL', description: 'Filé de frango grelhado com salada.', upsellTags: ['suco'], sortOrder: 3 },
      { name: 'Contra-Filé Acebolado', categoryId: byName.get('Grelhados'), priceCents: 4500, productionSector: 'GRILL', description: 'Contra-filé grelhado com cebolas.', upsellTags: ['refrigerante', 'pudim'], sortOrder: 4 },
      { name: 'Refrigerante Lata', categoryId: byName.get('Bebidas'), priceCents: 700, productionSector: 'BAR', sortOrder: 5 },
      { name: 'Suco Natural', categoryId: byName.get('Bebidas'), priceCents: 1100, productionSector: 'BAR', sortOrder: 6 },
      { name: 'Pudim de Leite', categoryId: byName.get('Sobremesas'), priceCents: 1200, productionSector: 'KITCHEN', sortOrder: 7 },
    ])
    .returning();

  const feijoada = inserted.find((p) => p.name.startsWith('Feijoada'))!;
  const contra = inserted.find((p) => p.name.startsWith('Contra'))!;

  await db.insert(modifiers).values([
    { productId: feijoada.id, name: 'Torresmo extra', priceCents: 600 },
    { productId: feijoada.id, name: 'Couve extra', priceCents: 400 },
    { productId: contra.id, name: 'Ovo frito', priceCents: 350 },
    { productId: contra.id, name: 'Fritas', priceCents: 900 },
  ]);

  /*
   * Quentinha: o caso completo com variante obrigatória (tamanho), escolha
   * obrigatória de proteína e adicionais opcionais. O preço da variante é
   * somado ao preço base pelo motor de precificação do servidor.
   */
  const [quentinha] = await db
    .insert(products)
    .values({
      name: 'Quentinha',
      categoryId: byName.get('Pratos'),
      priceCents: 1800,
      productionSector: 'KITCHEN',
      description: 'Marmita montada: escolha o tamanho e a proteína.',
      sortOrder: 0,
    })
    .returning();

  await db.insert(modifiers).values([
    // Tamanho — obrigatório, escolha única.
    { productId: quentinha.id, groupKey: 'tamanho', groupName: 'Tamanho', name: 'P', priceCents: 0, kind: 'VARIANT', isRequired: true, minSelect: 1, maxSelect: 1, sortOrder: 1 },
    { productId: quentinha.id, groupKey: 'tamanho', groupName: 'Tamanho', name: 'M', priceCents: 400, kind: 'VARIANT', isRequired: true, minSelect: 1, maxSelect: 1, sortOrder: 2 },
    { productId: quentinha.id, groupKey: 'tamanho', groupName: 'Tamanho', name: 'G', priceCents: 800, kind: 'VARIANT', isRequired: true, minSelect: 1, maxSelect: 1, sortOrder: 3 },
    // Proteína — obrigatória, escolha única.
    { productId: quentinha.id, groupKey: 'proteina', groupName: 'Proteína', name: 'Carne Assada', priceCents: 500, kind: 'VARIANT', isRequired: true, minSelect: 1, maxSelect: 1, sortOrder: 4 },
    { productId: quentinha.id, groupKey: 'proteina', groupName: 'Proteína', name: 'Frango', priceCents: 0, kind: 'VARIANT', isRequired: true, minSelect: 1, maxSelect: 1, sortOrder: 5 },
    { productId: quentinha.id, groupKey: 'proteina', groupName: 'Proteína', name: 'Pernil', priceCents: 300, kind: 'VARIANT', isRequired: true, minSelect: 1, maxSelect: 1, sortOrder: 6 },
    // Adicionais — opcionais, múltipla escolha.
    { productId: quentinha.id, groupKey: 'adicionais', groupName: 'Adicionais', name: 'Ovo', priceCents: 250, kind: 'ADDON', sortOrder: 7 },
    { productId: quentinha.id, groupKey: 'adicionais', groupName: 'Adicionais', name: 'Batata Frita', priceCents: 900, kind: 'ADDON', sortOrder: 8 },
    { productId: quentinha.id, groupKey: 'adicionais', groupName: 'Adicionais', name: 'Farofa Extra', priceCents: 300, kind: 'ADDON', sortOrder: 9 },
  ]);

  const [guarana] = await db
    .insert(products)
    .values({ name: 'Guaraná Lata', categoryId: byName.get('Bebidas'), priceCents: 700, productionSector: 'BAR', sortOrder: 10 })
    .returning();

  const cocaCola = inserted.find((p) => p.name.startsWith('Refrigerante'))!;
  const pudim = inserted.find((p) => p.name.startsWith('Pudim'))!;

  // COMBO ALMOÇO: quentinha + bebida + sobremesa, com preço próprio.
  const [combo] = await db
    .insert(products)
    .values({
      name: 'Combo Almoço',
      categoryId: byName.get('Pratos'),
      priceCents: 3200,
      kind: 'COMBO',
      productionSector: 'KITCHEN',
      description: 'Quentinha + bebida + sobremesa.',
      sortOrder: 11,
    })
    .returning();

  await db.insert(comboItems).values([
    { comboId: combo.id, productId: quentinha.id, quantity: 1, sortOrder: 0 },
    { comboId: combo.id, productId: cocaCola.id, quantity: 1, sortOrder: 1 },
    { comboId: combo.id, productId: pudim.id, quantity: 1, sortOrder: 2 },
  ]);

  void guarana;
}

async function seedDemoBusiness() {
  const db = getDb();
  const [existing] = await db.select({ count: sql<number>`count(*)::int` }).from(customers);
  if (existing.count > 0) return { skipped: true, orders: 0 };

  const [company] = await db.insert(companies).values({ name: 'Construtora ABC', segment: 'Construção' }).returning();

  const demoCustomers = await db
    .insert(customers)
    .values([
      { name: 'Carlos Souza', phone: '5521999001001', companyId: company.id, status: 'PROSPECT', tags: ['corporativo'], isDemo: true },
      { name: 'Maria Oliveira', phone: '5521999001002', status: 'CUSTOMER', tags: ['vip'], isDemo: true },
      { name: 'João Lima', phone: '5521999001003', status: 'CUSTOMER', tags: ['recorrente'], isDemo: true },
      { name: 'Ana Paula', phone: '5521999001004', status: 'LEAD', isDemo: true },
    ])
    .returning();

  const catalog = await db.select().from(products);
  const pick = (name: string) => catalog.find((p) => p.name.startsWith(name))!;

  // Real orders through the real service, so totals, history, scoring and print
  // jobs are all genuinely produced rather than inserted by hand.
  let orderCount = 0;
  const plans = [
    { customer: demoCustomers[1], items: [{ p: 'Feijoada', q: 2 }, { p: 'Refrigerante', q: 2 }], note: 'SEM CEBOLA' },
    { customer: demoCustomers[1], items: [{ p: 'Feijoada', q: 1 }, { p: 'Pudim', q: 1 }], note: null },
    { customer: demoCustomers[2], items: [{ p: 'Contra-Filé', q: 1 }, { p: 'Suco', q: 1 }], note: 'SEM SALADA' },
    { customer: demoCustomers[2], items: [{ p: 'Frango', q: 2 }], note: null },
    { customer: demoCustomers[0], items: [{ p: 'Carne Assada', q: 4 }, { p: 'Refrigerante', q: 4 }], note: null },
  ];

  for (const plan of plans) {
    await createOrder(
      {
        customerId: plan.customer.id,
        channel: 'WHATSAPP',
        status: 'CONFIRMED',
        paymentMethod: 'PIX',
        notes: '',
        items: plan.items.map((i) => ({
          productId: pick(i.p).id,
          quantity: i.q,
          notes: i.p.startsWith('Feijoada') || i.p.startsWith('Contra') ? plan.note : null,
        })),
      },
      { type: 'SYSTEM', label: 'seed' },
    );
    orderCount += 1;
  }

  // A live conversation so the inbox is not empty on first login.
  await handleInbound({
    phone: '5521999001001',
    name: 'Carlos Souza',
    text: 'Boa tarde! Vocês conseguem fornecer 80 refeições por dia para a obra?',
  });
  await handleInbound({ phone: '5521999001004', name: 'Ana Paula', text: 'Oi, qual o cardápio de hoje?' });

  return { skipped: false, orders: orderCount };
}

async function main() {
  await runMigrations();

  const createdUsers = await seedUsers();
  await seedPipeline();
  await seedPrinters();
  await seedCatalog();
  await ensureAutomationsRegistered();

  let demo = { skipped: true, orders: 0 };
  if (env.SEED_DEMO) demo = await seedDemoBusiness();

  await recalculateAll();

  console.log('');
  console.log('Seed concluído.');
  console.log(`  Usuários criados: ${createdUsers}`);
  console.log(`  Dados de demonstração: ${demo.skipped ? 'já existiam (nada alterado)' : `${demo.orders} pedidos criados`}`);
  console.log('');
  if (!env.DEMO_MODE) {
    console.log('ATENÇÃO: DEMO_MODE=false — a senha inicial é provisória.');
    console.log('Cada usuário será obrigado a defini-la no primeiro acesso.');
    console.log('');
  }
  console.log('Acessos iniciais (troque a senha em produção):');
  console.log('  admin@odin.local      / odin1234   (Administrador)');
  console.log('  gerente@odin.local    / odin1234   (Gerente)');
  console.log('  atendente@odin.local  / odin1234   (Atendente)');
  console.log('  vendas@odin.local     / odin1234   (Vendas)');
  console.log('  marketing@odin.local  / odin1234   (Marketing)');
  console.log('');

  await closeDb();
}

main().catch(async (err) => {
  console.error('Falha no seed:', err);
  await closeDb().catch(() => undefined);
  process.exit(1);
});
