import { and, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import { getDb } from '../../db/client.js';
import { customers, messages, opportunities, orderItems, orders, products } from '../../db/schema.js';
import { churnTier, leadTier, type ChurnTier, type LeadTier } from '../../../shared/domain.js';

const DAY = 86_400_000;

export interface ScoreResult {
  leadScore: number;
  leadTier: LeadTier;
  leadReasons: string[];
  churnScore: number;
  churnTier: ChurnTier;
  churnReasons: string[];
}

/**
 * Deterministic, explainable scoring.
 *
 * Every component states the reason it contributed, because §12/§24 require the
 * classification to justify itself — and a rule the team can read is worth more
 * here than an opaque model nobody can audit.
 */
export async function computeScores(customerId: string): Promise<ScoreResult> {
  const db = getDb();

  const [customer] = await db.select().from(customers).where(eq(customers.id, customerId)).limit(1);
  if (!customer) throw new Error('Cliente não encontrado para cálculo de score.');

  const now = Date.now();
  const daysSince = (d: Date | null) => (d ? Math.floor((now - d.getTime()) / DAY) : null);

  const [msgStats] = await db
    .select({
      total: sql<number>`count(*)::int`,
      inbound: sql<number>`count(*) filter (where ${messages.direction} = 'IN')::int`,
      last30: sql<number>`count(*) filter (where ${messages.createdAt} > now() - interval '30 days')::int`,
      lastInboundAt: sql<Date | null>`max(${messages.createdAt}) filter (where ${messages.direction} = 'IN')`,
    })
    .from(messages)
    .where(eq(messages.customerId, customerId));

  const [oppStats] = await db
    .select({
      openCount: sql<number>`count(*) filter (where ${opportunities.closedAt} is null)::int`,
      openValue: sql<number>`coalesce(sum(${opportunities.valueCents}) filter (where ${opportunities.closedAt} is null), 0)::int`,
    })
    .from(opportunities)
    .where(eq(opportunities.customerId, customerId));

  const daysSinceOrder = daysSince(customer.lastOrderAt);
  const daysSinceContact = daysSince(customer.lastContactAt);
  const ordersCount = customer.ordersCount;

  /* ------------------------------------------------------------ lead score */
  const leadReasons: string[] = [];
  let lead = 0;

  const engagement = Math.min(20, (msgStats?.inbound ?? 0) * 2);
  if (engagement > 0) {
    lead += engagement;
    leadReasons.push(`${msgStats?.inbound ?? 0} mensagens recebidas do cliente (+${engagement})`);
  }

  const recentActivity = Math.min(15, (msgStats?.last30 ?? 0));
  if (recentActivity > 0) {
    lead += recentActivity;
    leadReasons.push(`${msgStats?.last30 ?? 0} interações nos últimos 30 dias (+${recentActivity})`);
  }

  const frequency = Math.min(20, ordersCount * 2);
  if (frequency > 0) {
    lead += frequency;
    leadReasons.push(`${ordersCount} pedidos no histórico (+${frequency})`);
  }

  const valueScore = Math.min(20, Math.round(customer.lifetimeValueCents / 100 / 250));
  if (valueScore > 0) {
    lead += valueScore;
    leadReasons.push(`Valor histórico acumulado (+${valueScore})`);
  }

  const pipelineScore = Math.min(15, Math.round((oppStats?.openValue ?? 0) / 100 / 2000));
  if (pipelineScore > 0) {
    lead += pipelineScore;
    leadReasons.push(`Oportunidade aberta relevante em negociação (+${pipelineScore})`);
  }

  if (customer.companyId) {
    lead += 8;
    leadReasons.push('Cliente corporativo, potencial de volume (+8)');
  }

  if (daysSinceContact !== null && daysSinceContact <= 2) {
    lead += 10;
    leadReasons.push('Contato muito recente, cliente ativo agora (+10)');
  } else if (daysSinceContact !== null && daysSinceContact > 30) {
    lead -= 10;
    leadReasons.push(`Sem contato há ${daysSinceContact} dias (-10)`);
  }

  if (!leadReasons.length) leadReasons.push('Sem histórico suficiente para pontuar.');

  const leadScore = clamp(lead);

  /* ----------------------------------------------------------- churn score */
  const churnReasons: string[] = [];
  let churn = 0;

  if (ordersCount < 2) {
    churn = 10;
    churnReasons.push('Histórico curto demais para avaliar risco com confiança.');
  } else {
    // Compare current silence against this customer's own buying rhythm.
    const tenureDays = customer.firstOrderAt ? Math.max(1, Math.floor((now - customer.firstOrderAt.getTime()) / DAY)) : null;
    const avgInterval = tenureDays ? Math.max(1, Math.round(tenureDays / ordersCount)) : null;

    if (daysSinceOrder !== null && avgInterval) {
      const ratio = daysSinceOrder / avgInterval;
      if (ratio >= 3) {
        churn += 55;
        churnReasons.push(
          `Compra a cada ~${avgInterval} dias, mas está há ${daysSinceOrder} dias sem comprar (+55)`,
        );
      } else if (ratio >= 2) {
        churn += 35;
        churnReasons.push(`Atraso de ${Math.round(ratio * 100 - 100)}% sobre o intervalo habitual (+35)`);
      } else if (ratio >= 1.3) {
        churn += 18;
        churnReasons.push(`Levemente acima do intervalo habitual de compra (+18)`);
      } else {
        churnReasons.push('Dentro do ritmo habitual de compra.');
      }
    } else if (daysSinceOrder !== null && daysSinceOrder > 45) {
      churn += 40;
      churnReasons.push(`Sem comprar há ${daysSinceOrder} dias (+40)`);
    }

    if (daysSinceContact !== null && daysSinceContact > 45) {
      churn += 20;
      churnReasons.push(`Sem qualquer contato há ${daysSinceContact} dias (+20)`);
    }

    if ((msgStats?.last30 ?? 0) === 0) {
      churn += 15;
      churnReasons.push('Nenhuma interação no último mês (+15)');
    }

    if (customer.lifetimeValueCents > 100_000) {
      churn += 5;
      churnReasons.push('Cliente de alto valor: risco tem impacto maior (+5)');
    }
  }

  const churnScore = clamp(churn);

  return {
    leadScore,
    leadTier: leadTier(leadScore),
    leadReasons,
    churnScore,
    churnTier: churnTier(churnScore),
    churnReasons,
  };
}

export async function recalculateCustomer(customerId: string): Promise<ScoreResult> {
  const scores = await computeScores(customerId);
  await getDb()
    .update(customers)
    .set({
      leadScore: scores.leadScore,
      leadScoreReasons: scores.leadReasons,
      churnScore: scores.churnScore,
      churnScoreReasons: scores.churnReasons,
      updatedAt: new Date(),
    })
    .where(eq(customers.id, customerId));
  return scores;
}

export async function recalculateAll(): Promise<number> {
  const rows = await getDb().select({ id: customers.id }).from(customers);
  for (const row of rows) await recalculateCustomer(row.id);
  return rows.length;
}

function clamp(n: number): number {
  return Math.max(0, Math.min(100, Math.round(n)));
}

/* ------------------------------------------------------- next best offer */

export interface Offer {
  productId: string;
  name: string;
  priceCents: number;
  reason: string;
  confidence: 'ALTA' | 'MÉDIA' | 'BAIXA';
}

/**
 * Recommendation engine (§19). Ordered by evidence strength: what this customer
 * actually rebuys, then what pairs with it across all orders, then house
 * favourites. Only ever returns products that are currently sellable.
 */
export async function nextBestOffers(customerId: string, limit = 4): Promise<Offer[]> {
  const db = getDb();

  const history = await db
    .select({
      productId: orderItems.productId,
      name: orderItems.name,
      qty: sql<number>`sum(${orderItems.quantity})::int`,
      lastAt: sql<Date>`max(${orders.createdAt})`,
    })
    .from(orderItems)
    .innerJoin(orders, eq(orders.id, orderItems.orderId))
    .where(and(eq(orders.customerId, customerId), sql`${orders.status} <> 'CANCELLED'`))
    .groupBy(orderItems.productId, orderItems.name)
    .orderBy(desc(sql`sum(${orderItems.quantity})`));

  const owned = new Set(history.map((h) => h.productId).filter(Boolean) as string[]);

  const sellable = await db
    .select()
    .from(products)
    .where(and(eq(products.active, true), eq(products.available, true)));
  const sellableById = new Map(sellable.map((p) => [p.id, p]));

  const offers: Offer[] = [];
  const push = (productId: string, reason: string, confidence: Offer['confidence']) => {
    if (offers.some((o) => o.productId === productId)) return;
    const p = sellableById.get(productId);
    if (!p) return;
    offers.push({ productId, name: p.name, priceCents: p.priceCents, reason, confidence });
  };

  // 1. Favourite this customer has not ordered recently.
  const favourite = history[0];
  if (favourite?.productId && sellableById.has(favourite.productId)) {
    const days = Math.floor((Date.now() - new Date(favourite.lastAt).getTime()) / DAY);
    if (days >= 7) {
      push(favourite.productId, `Produto favorito do cliente, sem pedir há ${days} dias`, 'ALTA');
    }
  }

  // 2. Products frequently bought together with what this customer already buys.
  if (owned.size) {
    // Orders (from anyone) that contain at least one product this customer buys...
    const cohort = await db
      .selectDistinct({ orderId: orderItems.orderId })
      .from(orderItems)
      .where(inArray(orderItems.productId, [...owned]))
      .limit(500);

    if (cohort.length) {
      // ...and what else those orders contained.
      const pairs = await db
        .select({
          productId: orderItems.productId,
          together: sql<number>`count(distinct ${orderItems.orderId})::int`,
        })
        .from(orderItems)
        .where(
          and(
            inArray(orderItems.orderId, cohort.map((c) => c.orderId)),
            sql`${orderItems.productId} IS NOT NULL`,
          ),
        )
        .groupBy(orderItems.productId)
        .orderBy(desc(sql`count(distinct ${orderItems.orderId})`))
        .limit(10);

      for (const pair of pairs) {
        if (!pair.productId || owned.has(pair.productId)) continue;
        if (pair.together < 2) continue;
        push(pair.productId, `Combina com o que este cliente costuma pedir (${pair.together} pedidos)`, 'MÉDIA');
      }
    }
  }

  // 3. Complements declared on the catalogue via upsell tags.
  for (const productId of owned) {
    const base = sellableById.get(productId);
    for (const tag of base?.upsellTags ?? []) {
      const match = sellable.find(
        (p) => !owned.has(p.id) && p.name.toLowerCase().includes(tag.toLowerCase()),
      );
      if (match) push(match.id, `Complemento sugerido para ${base?.name}`, 'MÉDIA');
    }
  }

  // 4. House best-sellers, so a brand-new customer still gets a suggestion.
  if (offers.length < limit) {
    const top = await db
      .select({ productId: orderItems.productId, qty: sql<number>`sum(${orderItems.quantity})::int` })
      .from(orderItems)
      .innerJoin(orders, eq(orders.id, orderItems.orderId))
      .where(and(sql`${orders.status} <> 'CANCELLED'`, gte(orders.createdAt, new Date(Date.now() - 90 * DAY))))
      .groupBy(orderItems.productId)
      .orderBy(desc(sql`sum(${orderItems.quantity})`))
      .limit(8);

    for (const t of top) {
      if (!t.productId || owned.has(t.productId)) continue;
      push(t.productId, 'Um dos itens mais pedidos da casa', 'BAIXA');
    }
  }

  // 5. Last resort: any sellable item the customer has never taken. Without this
  // a new installation (no sales history yet) would show an empty panel.
  if (offers.length < limit) {
    for (const p of sellable) {
      if (owned.has(p.id)) continue;
      push(p.id, 'Disponível no cardápio de hoje', 'BAIXA');
      if (offers.length >= limit) break;
    }
  }

  return offers.slice(0, limit);
}
