import { and, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import { getDb } from '../../db/client.js';
import {
  companies,
  customers,
  orderItemModifiers,
  orderItems,
  orderStatusHistory,
  orders,
} from '../../db/schema.js';
import { badRequest, notFound, unprocessable } from '../../core/errors.js';
import { audit, emitIntegrationEvent, type Actor } from '../../core/audit.js';
import { publish } from '../../core/realtime.js';
import { logger } from '../../core/logger.js';
import { ORDER_TRANSITIONS, type OrderStatus } from '../../../shared/domain.js';
import { queueOrderPrints } from '../printing/service.js';
import { recalculateCustomer } from '../intelligence/scoring.js';
import { priceLines } from '../catalog/pricing.js';

export interface OrderItemInput {
  productId?: string | null;
  /** Only honoured for free-text items with no productId. */
  name?: string;
  quantity: number;
  notes?: string | null;
  modifierIds?: string[];
  /** Manual price override — requires `order:discount` and is ignored for AI callers. */
  unitPriceCents?: number;
}

export interface CreateOrderInput {
  customerId: string;
  conversationId?: string | null;
  items: OrderItemInput[];
  channel?: 'WHATSAPP' | 'MANUAL' | 'QUOTE';
  status?: OrderStatus;
  paymentMethod?: string | null;
  changeForCents?: number | null;
  deliveryAddress?: string | null;
  notes?: string | null;
  discountCents?: number;
  feeCents?: number;
  quoteId?: string | null;
  autoPrint?: boolean;
  /** When true, `unitPriceCents` overrides are allowed (permission-checked upstream). */
  allowPriceOverride?: boolean;
}

/**
 * Allocates the next human-facing order number.
 *
 * `UPDATE ... RETURNING` on a single counter row is atomic, so concurrent order
 * creation cannot hand out the same number twice (the UNIQUE index on
 * orders.number is the second line of defence).
 */
async function nextOrderNumber(): Promise<number> {
  const db = getDb();
  const rows = await db.execute(sql`
    INSERT INTO counters (key, value) VALUES ('order_number', 1)
    ON CONFLICT (key) DO UPDATE SET value = counters.value + 1
    RETURNING value
  `);
  const list = (rows as unknown as { rows?: { value: number }[] }).rows ?? [];
  const value = list[0]?.value;
  if (typeof value !== 'number') throw new Error('Não foi possível gerar o número do pedido.');
  return value;
}

export async function createOrder(input: CreateOrderInput, actor: Actor) {
  const db = getDb();

  if (!input.items?.length) throw badRequest('O pedido precisa de ao menos um item.');

  const [customer] = await db.select().from(customers).where(eq(customers.id, input.customerId)).limit(1);
  if (!customer) throw notFound('Cliente não encontrado.');

  /* ---- precificação: sempre pelo catálogo, nunca pelo chamador ----------- */
  interface Resolved {
    productId: string | null;
    name: string;
    productionSector: string;
    quantity: number;
    unitPriceCents: number;
    totalCents: number;
    notes: string | null;
    modifiers: { modifierId: string | null; name: string; priceCents: number; quantity: number; kind: string; groupKey: string | null }[];
    comboComponents: { name: string; quantity: number; productionSector: string }[];
  }

  const resolved: Resolved[] = [];

  // Itens com produto passam pelo motor de preços (valida variante obrigatória,
  // adicionais, combo e disponibilidade). Itens livres existem só para o operador.
  const catalogInputs = input.items.filter((i) => i.productId);
  const priced = catalogInputs.length
    ? await priceLines(
        catalogInputs.map((i) => ({
          productId: i.productId!,
          quantity: i.quantity,
          modifierIds: i.modifierIds ?? [],
          notes: i.notes ?? null,
        })),
      )
    : { lines: [], subtotalCents: 0 };

  let pricedIndex = 0;
  for (const raw of input.items) {
    if (raw.productId) {
      const line = priced.lines[pricedIndex++];
      let unitPriceCents = line.unitPriceCents;
      let totalCents = line.totalCents;

      if (raw.unitPriceCents !== undefined) {
        if (!input.allowPriceOverride) {
          throw unprocessable('Alteração manual de preço não permitida para esta origem de pedido.');
        }
        if (raw.unitPriceCents < 0) throw badRequest('Preço não pode ser negativo.');
        unitPriceCents = Math.trunc(raw.unitPriceCents);
        const addons = line.modifiers
          .filter((m) => m.kind !== 'VARIANT')
          .reduce((acc, m) => acc + m.priceCents * m.quantity, 0);
        totalCents = (unitPriceCents + addons) * line.quantity;
      }

      resolved.push({
        productId: line.productId,
        name: line.name,
        productionSector: line.productionSector,
        quantity: line.quantity,
        unitPriceCents,
        totalCents,
        notes: line.notes,
        modifiers: line.modifiers.map((m) => ({
          modifierId: m.modifierId,
          name: m.name,
          priceCents: m.priceCents,
          quantity: m.quantity,
          kind: m.kind,
          groupKey: m.groupKey,
        })),
        comboComponents: line.comboComponents,
      });
      continue;
    }

    // Item livre: sem produto, só é aceito com preço explícito autorizado.
    const quantity = Math.trunc(Number(raw.quantity));
    if (!Number.isFinite(quantity) || quantity <= 0) throw badRequest('Quantidade inválida em um dos itens.');
    if (!raw.name?.trim()) throw badRequest('Item sem produto e sem descrição.');

    let unitPriceCents = 0;
    if (raw.unitPriceCents !== undefined) {
      if (!input.allowPriceOverride) {
        throw unprocessable('Alteração manual de preço não permitida para esta origem de pedido.');
      }
      if (raw.unitPriceCents < 0) throw badRequest('Preço não pode ser negativo.');
      unitPriceCents = Math.trunc(raw.unitPriceCents);
    }

    resolved.push({
      productId: null,
      name: raw.name.trim(),
      productionSector: 'KITCHEN',
      quantity,
      unitPriceCents,
      totalCents: unitPriceCents * quantity,
      notes: raw.notes?.trim() || null,
      modifiers: [],
      comboComponents: [],
    });
  }

  const subtotalCents = resolved.reduce((acc, i) => acc + i.totalCents, 0);
  const discountCents = Math.max(0, Math.trunc(input.discountCents ?? 0));
  const feeCents = Math.max(0, Math.trunc(input.feeCents ?? 0));

  if (discountCents > subtotalCents) throw badRequest('Desconto maior que o subtotal do pedido.');

  const totalCents = subtotalCents - discountCents + feeCents;
  const status: OrderStatus = input.status ?? 'DRAFT';
  const number = await nextOrderNumber();

  const [order] = await db
    .insert(orders)
    .values({
      number,
      customerId: input.customerId,
      companyId: customer.companyId,
      conversationId: input.conversationId ?? null,
      quoteId: input.quoteId ?? null,
      status,
      channel: input.channel ?? 'MANUAL',
      createdByType: actor.type,
      createdById: actor.type === 'USER' ? (actor.id ?? null) : null,
      subtotalCents,
      discountCents,
      feeCents,
      totalCents,
      paymentMethod: input.paymentMethod ?? null,
      changeForCents: input.changeForCents ?? null,
      deliveryAddress: input.deliveryAddress ?? null,
      notes: input.notes ?? '',
      autoPrint: input.autoPrint ?? true,
      confirmedAt: status === 'CONFIRMED' ? new Date() : null,
      isDemo: customer.isDemo,
    })
    .returning();

  for (const [index, item] of resolved.entries()) {
    const [savedItem] = await db
      .insert(orderItems)
      .values({
        orderId: order.id,
        productId: item.productId,
        name: item.name,
        productionSector: item.productionSector,
        quantity: item.quantity,
        unitPriceCents: item.unitPriceCents,
        totalCents: item.totalCents,
        notes: item.notes,
        sortOrder: index,
      })
      .returning({ id: orderItems.id });

    for (const mod of item.modifiers) {
      await db.insert(orderItemModifiers).values({
        orderItemId: savedItem.id,
        modifierId: mod.modifierId,
        name: mod.name,
        priceCents: mod.priceCents,
        quantity: mod.quantity,
        kind: mod.kind,
        groupKey: mod.groupKey,
      });
    }
  }

  await db.insert(orderStatusHistory).values({
    orderId: order.id,
    fromStatus: null,
    toStatus: status,
    actorType: actor.type,
    actorId: actor.type === 'USER' ? (actor.id ?? null) : null,
    note: 'Pedido criado.',
  });

  await audit(actor, 'CREATE', 'order', order.id, { number, totalCents, channel: order.channel });
  await emitIntegrationEvent('order.created', 'order', order.id, { number, totalCents, status });
  publish('order.created', { orderId: order.id, number });

  if (status === 'CONFIRMED') {
    await onOrderConfirmed(order.id, actor);
  }

  return getOrder(order.id);
}

/** Side effects of a confirmation: CRM aggregates, scoring, and the print fan-out. */
async function onOrderConfirmed(orderId: string, actor: Actor): Promise<void> {
  const db = getDb();
  const [order] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
  if (!order) return;

  await db
    .update(customers)
    .set({
      ordersCount: sql`${customers.ordersCount} + 1`,
      lifetimeValueCents: sql`${customers.lifetimeValueCents} + ${order.totalCents}`,
      lastOrderAt: new Date(),
      firstOrderAt: sql`COALESCE(${customers.firstOrderAt}, now())`,
      status: sql`CASE WHEN ${customers.status} = 'LEAD' THEN 'CUSTOMER' ELSE ${customers.status} END`,
      updatedAt: new Date(),
    })
    .where(eq(customers.id, order.customerId));

  await recalculateCustomer(order.customerId);

  if (order.autoPrint) {
    try {
      await queueOrderPrints(orderId, actor);
    } catch (err) {
      // A printer problem must never lose a confirmed order (priority §2).
      logger.error({ err: (err as Error).message, orderId }, 'falha ao enfileirar impressão do pedido');
    }
  }

  await emitIntegrationEvent('order.confirmed', 'order', orderId, { number: order.number });
  publish('dashboard.invalidate', {});
}

export async function updateOrderStatus(
  orderId: string,
  next: OrderStatus,
  actor: Actor,
  note?: string,
): Promise<void> {
  const db = getDb();
  const [order] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
  if (!order) throw notFound('Pedido não encontrado.');

  const current = order.status as OrderStatus;
  if (current === next) return;

  const allowed = ORDER_TRANSITIONS[current] ?? [];
  if (!allowed.includes(next)) {
    throw unprocessable(`Transição inválida: ${current} → ${next}.`);
  }

  const patch: Record<string, unknown> = { status: next, updatedAt: new Date() };
  if (next === 'CONFIRMED') patch.confirmedAt = new Date();
  if (next === 'DELIVERED') patch.deliveredAt = new Date();
  if (next === 'CANCELLED') {
    patch.cancelledAt = new Date();
    patch.cancelReason = note ?? null;
  }

  await db.update(orders).set(patch).where(eq(orders.id, orderId));
  await db.insert(orderStatusHistory).values({
    orderId,
    fromStatus: current,
    toStatus: next,
    actorType: actor.type,
    actorId: actor.type === 'USER' ? (actor.id ?? null) : null,
    note: note ?? null,
  });

  await audit(actor, 'STATUS_CHANGE', 'order', orderId, { from: current, to: next, note });

  if (next === 'CONFIRMED') await onOrderConfirmed(orderId, actor);

  if (next === 'CANCELLED' && order.confirmedAt) {
    // Reverse the CRM aggregates a confirmation had applied.
    await db
      .update(customers)
      .set({
        ordersCount: sql`GREATEST(0, ${customers.ordersCount} - 1)`,
        lifetimeValueCents: sql`GREATEST(0, ${customers.lifetimeValueCents} - ${order.totalCents})`,
        updatedAt: new Date(),
      })
      .where(eq(customers.id, order.customerId));
    await recalculateCustomer(order.customerId);
  }

  await emitIntegrationEvent('order.status_changed', 'order', orderId, { from: current, to: next });
  publish('order.updated', { orderId, status: next });
  publish('dashboard.invalidate', {});
}

export async function getOrder(orderId: string) {
  const db = getDb();
  const [order] = await db
    .select({
      order: orders,
      customerName: customers.name,
      customerPhone: customers.phone,
      companyName: companies.name,
    })
    .from(orders)
    .innerJoin(customers, eq(customers.id, orders.customerId))
    .leftJoin(companies, eq(companies.id, orders.companyId))
    .where(eq(orders.id, orderId))
    .limit(1);

  if (!order) throw notFound('Pedido não encontrado.');

  const items = await db
    .select()
    .from(orderItems)
    .where(eq(orderItems.orderId, orderId))
    .orderBy(orderItems.sortOrder);

  const mods = items.length
    ? await db
        .select()
        .from(orderItemModifiers)
        .where(inArray(orderItemModifiers.orderItemId, items.map((i) => i.id)))
    : [];

  const history = await db
    .select()
    .from(orderStatusHistory)
    .where(eq(orderStatusHistory.orderId, orderId))
    .orderBy(orderStatusHistory.createdAt);

  return {
    ...order.order,
    customerName: order.customerName,
    customerPhone: order.customerPhone,
    companyName: order.companyName,
    items: items.map((i) => ({ ...i, modifiers: mods.filter((m) => m.orderItemId === i.id) })),
    history,
  };
}

export async function listOrders(filter: { status?: string; customerId?: string; since?: Date; limit?: number } = {}) {
  const db = getDb();
  const conditions = [];
  if (filter.status) conditions.push(eq(orders.status, filter.status));
  if (filter.customerId) conditions.push(eq(orders.customerId, filter.customerId));
  if (filter.since) conditions.push(gte(orders.createdAt, filter.since));

  return db
    .select({
      id: orders.id,
      number: orders.number,
      status: orders.status,
      channel: orders.channel,
      createdByType: orders.createdByType,
      totalCents: orders.totalCents,
      customerId: orders.customerId,
      customerName: customers.name,
      customerPhone: customers.phone,
      createdAt: orders.createdAt,
      confirmedAt: orders.confirmedAt,
      isDemo: orders.isDemo,
    })
    .from(orders)
    .innerJoin(customers, eq(customers.id, orders.customerId))
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(orders.createdAt))
    .limit(filter.limit ?? 100);
}
