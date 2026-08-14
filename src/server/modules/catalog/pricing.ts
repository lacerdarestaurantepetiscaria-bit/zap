import { inArray, eq } from 'drizzle-orm';
import { getDb } from '../../db/client.js';
import { comboItems, modifiers, products } from '../../db/schema.js';
import { badRequest, unprocessable } from '../../core/errors.js';

/**
 * Precificação de um item de pedido.
 *
 * Este módulo é a ÚNICA fonte de preço do sistema. A IA, o atendente e o
 * orçamento passam todos por aqui, e nenhum deles envia valores — enviam apenas
 * identificadores. O total é sempre:
 *
 *   (preço do produto + variante obrigatória + adicionais) × quantidade
 *
 * Tudo em centavos inteiros.
 */

export interface PriceLineInput {
  productId: string;
  quantity: number;
  /** IDs de opções escolhidas: variantes (obrigatórias) e adicionais (opcionais). */
  modifierIds?: string[];
  notes?: string | null;
}

export interface PricedModifier {
  modifierId: string;
  name: string;
  priceCents: number;
  quantity: number;
  kind: string;
  groupKey: string;
}

export interface PricedLine {
  productId: string;
  name: string;
  productionSector: string;
  quantity: number;
  /** Preço base + variantes. Adicionais entram separados para aparecer no cupom. */
  unitPriceCents: number;
  totalCents: number;
  notes: string | null;
  modifiers: PricedModifier[];
  /** Componentes de um combo, para a via de produção. */
  comboComponents: { productId: string; name: string; quantity: number; productionSector: string }[];
}

export interface PricingResult {
  lines: PricedLine[];
  subtotalCents: number;
}

/**
 * Valida e precifica as linhas.
 *
 * Regras aplicadas aqui (e não na interface, que pode ser contornada):
 *  - produto precisa existir, estar ativo e disponível;
 *  - grupo de variante obrigatório precisa de exatamente uma escolha;
 *  - adicional precisa pertencer ao produto;
 *  - `max_select` do grupo é respeitado.
 */
export async function priceLines(inputs: PriceLineInput[]): Promise<PricingResult> {
  if (!inputs.length) throw badRequest('O pedido precisa de ao menos um item.');

  const db = getDb();
  const productIds = [...new Set(inputs.map((i) => i.productId))];

  const catalog = await db.select().from(products).where(inArray(products.id, productIds));
  const catalogById = new Map(catalog.map((p) => [p.id, p]));

  const allModifierIds = [...new Set(inputs.flatMap((i) => i.modifierIds ?? []))];
  const modifierRows = allModifierIds.length
    ? await db.select().from(modifiers).where(inArray(modifiers.id, allModifierIds))
    : [];
  const modifierById = new Map(modifierRows.map((m) => [m.id, m]));

  // Todos os grupos definidos para os produtos envolvidos — necessário para saber
  // se algum grupo obrigatório ficou sem escolha.
  const groupsByProduct = new Map<string, Map<string, { required: boolean; maxSelect: number }>>();
  if (productIds.length) {
    const allGroups = await db.select().from(modifiers).where(inArray(modifiers.productId, productIds));
    for (const g of allGroups) {
      if (!g.productId) continue;
      const map = groupsByProduct.get(g.productId) ?? new Map();
      const existing = map.get(g.groupKey);
      map.set(g.groupKey, {
        required: existing?.required || g.isRequired,
        maxSelect: Math.max(existing?.maxSelect ?? 0, g.maxSelect),
      });
      groupsByProduct.set(g.productId, map);
    }
  }

  const lines: PricedLine[] = [];

  for (const input of inputs) {
    const quantity = Math.trunc(Number(input.quantity));
    if (!Number.isFinite(quantity) || quantity <= 0) throw badRequest('Quantidade inválida em um dos itens.');

    const product = catalogById.get(input.productId);
    if (!product) throw unprocessable(`Produto ${input.productId} não existe no catálogo.`);
    if (!product.active || !product.available) {
      throw unprocessable(`"${product.name}" está indisponível e não pode ser vendido.`);
    }

    const chosen: PricedModifier[] = [];
    const chosenByGroup = new Map<string, number>();

    for (const modifierId of input.modifierIds ?? []) {
      const modifier = modifierById.get(modifierId);
      if (!modifier) throw unprocessable(`Opção ${modifierId} não existe.`);
      if (!modifier.available) throw unprocessable(`Opção "${modifier.name}" está indisponível.`);
      if (modifier.productId && modifier.productId !== input.productId) {
        throw unprocessable(`Opção "${modifier.name}" não pertence a este produto.`);
      }

      chosen.push({
        modifierId: modifier.id,
        name: modifier.name,
        priceCents: modifier.priceCents,
        quantity: 1,
        kind: modifier.kind,
        groupKey: modifier.groupKey,
      });
      chosenByGroup.set(modifier.groupKey, (chosenByGroup.get(modifier.groupKey) ?? 0) + 1);
    }

    // Grupos obrigatórios precisam de escolha — é isto que impede um pedido de
    // "quentinha" sem tamanho chegar à cozinha.
    const groups = groupsByProduct.get(input.productId);
    if (groups) {
      for (const [groupKey, rules] of groups) {
        const count = chosenByGroup.get(groupKey) ?? 0;
        if (rules.required && count === 0) {
          throw unprocessable(
            `"${product.name}" exige uma escolha em "${groupKey}". Pergunte ao cliente antes de finalizar.`,
          );
        }
        if (rules.maxSelect > 0 && count > rules.maxSelect) {
          throw unprocessable(`"${groupKey}" aceita no máximo ${rules.maxSelect} escolha(s).`);
        }
      }
    }

    // Variante altera o preço unitário; adicional é somado por unidade também,
    // mas fica visível separadamente no cupom.
    const variantCents = chosen.filter((m) => m.kind === 'VARIANT').reduce((acc, m) => acc + m.priceCents, 0);
    const addonCents = chosen.filter((m) => m.kind !== 'VARIANT').reduce((acc, m) => acc + m.priceCents * m.quantity, 0);

    const unitPriceCents = product.priceCents + variantCents;
    const totalCents = (unitPriceCents + addonCents) * quantity;

    let comboComponents: PricedLine['comboComponents'] = [];
    if (product.kind === 'COMBO') {
      const components = await db
        .select({
          productId: comboItems.productId,
          quantity: comboItems.quantity,
          name: products.name,
          productionSector: products.productionSector,
          available: products.available,
          active: products.active,
        })
        .from(comboItems)
        .innerJoin(products, eq(products.id, comboItems.productId))
        .where(eq(comboItems.comboId, product.id))
        .orderBy(comboItems.sortOrder);

      if (!components.length) throw unprocessable(`O combo "${product.name}" não tem itens configurados.`);

      const unavailable = components.find((c) => !c.available || !c.active);
      if (unavailable) {
        throw unprocessable(`O combo "${product.name}" contém "${unavailable.name}", que está indisponível.`);
      }

      comboComponents = components.map((c) => ({
        productId: c.productId,
        name: c.name,
        quantity: c.quantity,
        productionSector: c.productionSector,
      }));
    }

    lines.push({
      productId: product.id,
      name: product.name,
      productionSector: product.productionSector,
      quantity,
      unitPriceCents,
      totalCents,
      notes: input.notes?.trim() || null,
      modifiers: chosen,
      comboComponents,
    });
  }

  return { lines, subtotalCents: lines.reduce((acc, l) => acc + l.totalCents, 0) };
}
