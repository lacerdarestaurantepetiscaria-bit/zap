import { eq, sql } from 'drizzle-orm';
import { getDb } from '../src/server/db/client.js';
import { categories, comboItems, modifiers, products } from '../src/server/db/schema.js';

/**
 * Catálogo com variantes obrigatórias e combo, espelhando o exemplo do escopo
 * (Quentinha P/M/G, proteínas, adicionais, Combo Almoço).
 */
let seeded = false;

export interface CatalogFixture {
  quentinhaId: string;
  cocaId: string;
  guaranaId: string;
  pudimId: string;
  comboId: string;
  options: Record<string, string>;
}

let fixture: CatalogFixture | null = null;

export async function seedVariantCatalog(): Promise<CatalogFixture> {
  if (seeded && fixture) return fixture;
  const db = getDb();

  const [cat] = await db
    .insert(categories)
    .values({ name: 'Marmitas' })
    .returning();

  const [quentinha] = await db
    .insert(products)
    .values({
      name: 'Quentinha',
      categoryId: cat.id,
      priceCents: 1800,
      productionSector: 'KITCHEN',
    })
    .returning();

  const optionRows = await db
    .insert(modifiers)
    .values([
      { productId: quentinha.id, groupKey: 'tamanho', groupName: 'Tamanho', name: 'P', priceCents: 0, kind: 'VARIANT', isRequired: true, minSelect: 1, maxSelect: 1, sortOrder: 1 },
      { productId: quentinha.id, groupKey: 'tamanho', groupName: 'Tamanho', name: 'M', priceCents: 400, kind: 'VARIANT', isRequired: true, minSelect: 1, maxSelect: 1, sortOrder: 2 },
      { productId: quentinha.id, groupKey: 'tamanho', groupName: 'Tamanho', name: 'G', priceCents: 800, kind: 'VARIANT', isRequired: true, minSelect: 1, maxSelect: 1, sortOrder: 3 },
      { productId: quentinha.id, groupKey: 'proteina', groupName: 'Proteína', name: 'Carne Assada', priceCents: 500, kind: 'VARIANT', isRequired: true, minSelect: 1, maxSelect: 1, sortOrder: 4 },
      { productId: quentinha.id, groupKey: 'proteina', groupName: 'Proteína', name: 'Frango', priceCents: 0, kind: 'VARIANT', isRequired: true, minSelect: 1, maxSelect: 1, sortOrder: 5 },
      { productId: quentinha.id, groupKey: 'proteina', groupName: 'Proteína', name: 'Pernil', priceCents: 300, kind: 'VARIANT', isRequired: true, minSelect: 1, maxSelect: 1, sortOrder: 6 },
      { productId: quentinha.id, groupKey: 'adicionais', groupName: 'Adicionais', name: 'Ovo', priceCents: 250, kind: 'ADDON', maxSelect: 5, sortOrder: 7 },
      { productId: quentinha.id, groupKey: 'adicionais', groupName: 'Adicionais', name: 'Batata Frita', priceCents: 900, kind: 'ADDON', maxSelect: 5, sortOrder: 8 },
      { productId: quentinha.id, groupKey: 'adicionais', groupName: 'Adicionais', name: 'Farofa Extra', priceCents: 300, kind: 'ADDON', maxSelect: 5, sortOrder: 9 },
    ])
    .returning();

  const drinks = await db
    .insert(products)
    .values([
      { name: 'Coca-Cola', categoryId: cat.id, priceCents: 700, productionSector: 'BAR' },
      { name: 'Guaraná', categoryId: cat.id, priceCents: 600, productionSector: 'BAR' },
      { name: 'Pudim', categoryId: cat.id, priceCents: 1200, productionSector: 'KITCHEN' },
    ])
    .returning();

  const coca = drinks.find((d) => d.name === 'Coca-Cola')!;
  const guarana = drinks.find((d) => d.name === 'Guaraná')!;
  const pudim = drinks.find((d) => d.name === 'Pudim')!;

  const [combo] = await db
    .insert(products)
    .values({
      name: 'Combo Almoço',
      categoryId: cat.id,
      priceCents: 3200,
      kind: 'COMBO',
      productionSector: 'KITCHEN',
    })
    .returning();

  await db.insert(comboItems).values([
    { comboId: combo.id, productId: quentinha.id, quantity: 1, sortOrder: 0 },
    { comboId: combo.id, productId: coca.id, quantity: 1, sortOrder: 1 },
    { comboId: combo.id, productId: pudim.id, quantity: 1, sortOrder: 2 },
  ]);

  const options: Record<string, string> = {};
  for (const row of optionRows) options[`${row.groupKey}:${row.name}`] = row.id;

  fixture = {
    quentinhaId: quentinha.id,
    cocaId: coca.id,
    guaranaId: guarana.id,
    pudimId: pudim.id,
    comboId: combo.id,
    options,
  };
  seeded = true;
  return fixture;
}

/** Desativa um produto para exercitar as recusas de disponibilidade. */
export async function setAvailability(productId: string, available: boolean) {
  await getDb().update(products).set({ available }).where(eq(products.id, productId));
}

export async function countProducts(): Promise<number> {
  const [row] = await getDb().select({ count: sql<number>`count(*)::int` }).from(products);
  return row.count;
}
