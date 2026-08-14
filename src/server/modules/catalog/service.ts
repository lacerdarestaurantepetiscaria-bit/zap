import { and, asc, eq, inArray } from 'drizzle-orm';
import { getDb } from '../../db/client.js';
import { categories, comboItems, modifiers, products } from '../../db/schema.js';

export interface CatalogProduct {
  id: string;
  name: string;
  description: string;
  categoryId: string | null;
  categoryName: string | null;
  priceCents: number;
  productionSector: string;
  available: boolean;
  active: boolean;
  upsellTags: string[];
  kind: string;
  modifiers: {
    id: string;
    name: string;
    priceCents: number;
    groupName: string;
    groupKey: string;
    kind: string;
    isRequired: boolean;
    maxSelect: number;
  }[];
  comboItems: { productId: string; name: string; quantity: number }[];
}

/**
 * The single read path the AI is allowed to use. It only ever returns products that
 * are both `active` and `available`, which is what makes "the AI can only offer
 * what actually exists" a structural property rather than a prompt instruction.
 */
export async function listSellableProducts(): Promise<CatalogProduct[]> {
  return listProducts({ onlySellable: true });
}

export async function listProducts(opts: { onlySellable?: boolean } = {}): Promise<CatalogProduct[]> {
  const db = getDb();
  const where = opts.onlySellable
    ? and(eq(products.active, true), eq(products.available, true))
    : undefined;

  const rows = await db
    .select({
      id: products.id,
      name: products.name,
      description: products.description,
      categoryId: products.categoryId,
      categoryName: categories.name,
      priceCents: products.priceCents,
      productionSector: products.productionSector,
      available: products.available,
      active: products.active,
      upsellTags: products.upsellTags,
      kind: products.kind,
      sortOrder: products.sortOrder,
    })
    .from(products)
    .leftJoin(categories, eq(categories.id, products.categoryId))
    .where(where)
    .orderBy(asc(products.sortOrder), asc(products.name));

  if (!rows.length) return [];

  const modWhere = opts.onlySellable
    ? and(inArray(modifiers.productId, rows.map((r) => r.id)), eq(modifiers.available, true))
    : inArray(modifiers.productId, rows.map((r) => r.id));

  const mods = await db
    .select({
      id: modifiers.id,
      productId: modifiers.productId,
      name: modifiers.name,
      priceCents: modifiers.priceCents,
      groupName: modifiers.groupName,
      groupKey: modifiers.groupKey,
      kind: modifiers.kind,
      isRequired: modifiers.isRequired,
      maxSelect: modifiers.maxSelect,
    })
    .from(modifiers)
    .where(modWhere)
    .orderBy(asc(modifiers.sortOrder));

  const byProduct = new Map<string, CatalogProduct['modifiers']>();
  for (const m of mods) {
    if (!m.productId) continue;
    const list = byProduct.get(m.productId) ?? [];
    list.push({
      id: m.id,
      name: m.name,
      priceCents: m.priceCents,
      groupName: m.groupName,
      groupKey: m.groupKey,
      kind: m.kind,
      isRequired: m.isRequired,
      maxSelect: m.maxSelect,
    });
    byProduct.set(m.productId, list);
  }

  // Componentes dos combos, para a interface e para a IA saberem o que contém.
  const comboRows = await db
    .select({
      comboId: comboItems.comboId,
      productId: comboItems.productId,
      quantity: comboItems.quantity,
      name: products.name,
    })
    .from(comboItems)
    .innerJoin(products, eq(products.id, comboItems.productId))
    .orderBy(asc(comboItems.sortOrder));

  const comboByParent = new Map<string, CatalogProduct['comboItems']>();
  for (const c of comboRows) {
    const list = comboByParent.get(c.comboId) ?? [];
    list.push({ productId: c.productId, name: c.name, quantity: c.quantity });
    comboByParent.set(c.comboId, list);
  }

  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    description: r.description,
    categoryId: r.categoryId,
    categoryName: r.categoryName,
    priceCents: r.priceCents,
    productionSector: r.productionSector,
    available: r.available,
    active: r.active,
    upsellTags: r.upsellTags ?? [],
    kind: r.kind,
    modifiers: byProduct.get(r.id) ?? [],
    comboItems: comboByParent.get(r.id) ?? [],
  }));
}

/** Loose name match used by the AI tool `consultar_produto`. */
export async function findProductsByTerm(term: string): Promise<CatalogProduct[]> {
  const all = await listSellableProducts();
  const needle = normalize(term);
  if (!needle) return all.slice(0, 12);

  const scored = all
    .map((p) => {
      const name = normalize(p.name);
      let score = 0;
      if (name === needle) score = 100;
      else if (name.startsWith(needle)) score = 80;
      else if (name.includes(needle)) score = 60;
      else if (needle.split(/\s+/).some((w) => w.length > 2 && name.includes(w))) score = 40;
      else if (normalize(p.description).includes(needle)) score = 20;
      return { p, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);

  return scored.slice(0, 12).map((x) => x.p);
}

function normalize(s: string): string {
  return String(s ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

export async function listCategories() {
  return getDb().select().from(categories).orderBy(asc(categories.sortOrder), asc(categories.name));
}
