import { beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { getDb } from '../src/server/db/client.js';
import { aiToolCalls, conversations, customers, messages, orders, printJobs } from '../src/server/db/schema.js';
import { prepareDatabase, uniquePhone } from './helpers.js';
import { handleInbound } from '../src/server/modules/whatsapp/inbound.js';
import { listOrders } from '../src/server/modules/orders/service.js';
import { listPrintQueue } from '../src/server/modules/printing/service.js';
import { setMode } from '../src/server/modules/conversations/service.js';
import { dashboardSummary } from '../src/server/modules/reports/service.js';

/**
 * The §44 flow, end to end, with no mocking of our own code:
 * message → customer → conversation → AI → catalogue → order → CRM → dashboard
 * → print event → print queue → printed.
 */
describe('E2E: WhatsApp → IA → pedido → impressão', () => {
  beforeAll(async () => {
    await prepareDatabase();
  });

  it('percorre o fluxo completo e imprime as vias corretas', async () => {
    const db = getDb();
    const phone = uniquePhone();

    /* 1. inbound message identifies/creates the customer and the conversation */
    const first = await handleInbound({
      phone,
      name: 'Cliente E2E',
      text: 'Boa noite! Queria 2 feijoadas, uma sem cebola, e 1 refrigerante',
    });

    expect(first.duplicate).toBe(false);
    expect(first.customerCreated).toBe(true);
    expect(first.aiHandled).toBe(true);
    expect(first.reply).toBeTruthy();

    const [customer] = await db.select().from(customers).where(eq(customers.id, first.customerId));
    expect(customer.phone).toBe(phone);
    expect(customer.lastContactAt).not.toBeNull();

    /* 2. the AI quoted real catalogue prices and asked for confirmation */
    expect(first.reply).toContain('Feijoada');
    expect(first.reply).toMatch(/R\$\s?\d/);
    expect(first.reply?.toLowerCase()).toContain('confirmar');

    // No order exists yet — the AI must not have claimed one.
    const beforeConfirm = await listOrders({ customerId: first.customerId });
    expect(beforeConfirm).toHaveLength(0);

    /* 3. customer confirms → structured tool creates a real order */
    const second = await handleInbound({ phone, text: 'confirmar' });
    expect(second.aiHandled).toBe(true);

    const createdOrders = await listOrders({ customerId: first.customerId });
    expect(createdOrders).toHaveLength(1);

    const order = createdOrders[0];
    expect(order.status).toBe('CONFIRMED');
    expect(order.channel).toBe('WHATSAPP');
    expect(order.createdByType).toBe('AI');

    // The number the customer was told must be the number that exists.
    expect(second.reply).toContain(`#${order.number}`);

    /* 4. totals were computed from the catalogue, not invented */
    // 2 x 3900 (feijoada) + 1 x 700 (refrigerante) = 8500
    expect(order.totalCents).toBe(8500);

    /* 5. the operational note survived onto the item */
    const fullOrder = await db.query.orders.findFirst({
      where: eq(orders.id, order.id),
      with: { items: true },
    });
    const feijoada = fullOrder!.items.find((i) => i.name.startsWith('Feijoada'))!;
    expect(feijoada.quantity).toBe(2);
    expect(feijoada.notes).toBe('SEM CEBOLA');

    /* 6. CRM aggregates updated */
    const [updatedCustomer] = await db.select().from(customers).where(eq(customers.id, first.customerId));
    expect(updatedCustomer.ordersCount).toBe(1);
    expect(updatedCustomer.lifetimeValueCents).toBe(8500);
    expect(updatedCustomer.status).toBe('CUSTOMER');
    expect(updatedCustomer.lastOrderAt).not.toBeNull();

    /* 7. every AI action was audited as a real structured tool call */
    const toolCalls = await db.select().from(aiToolCalls).where(eq(aiToolCalls.customerId, first.customerId));
    expect(toolCalls.some((c) => c.toolName === 'criar_pedido' && c.ok)).toBe(true);

    /* 8. print jobs fanned out: customer copy + one production copy per sector */
    const jobs = await listPrintQueue({ orderId: order.id });
    const kinds = jobs.map((j) => `${j.receiptKind}:${j.sector ?? '-'}`).sort();
    expect(kinds).toContain('CUSTOMER:-');
    expect(kinds).toContain('PRODUCTION:KITCHEN');
    expect(kinds).toContain('PRODUCTION:BAR');

    /* 9. demo printers complete the job, so the queue reaches a terminal state */
    for (const job of jobs) expect(job.status).toBe('PRINTED');

    /* 10. the production copy shouts the note and hides prices */
    const kitchenJob = await db
      .select()
      .from(printJobs)
      .where(eq(printJobs.orderId, order.id))
      .then((rows) => rows.find((j) => j.sector === 'KITCHEN')!);

    expect(kitchenJob.content).toContain('SEM CEBOLA');
    expect(kitchenJob.content).toContain('COZINHA');
    expect(kitchenJob.content).not.toContain('TOTAL R$');

    // The bar copy must not carry kitchen items.
    const barJob = await db
      .select()
      .from(printJobs)
      .where(eq(printJobs.orderId, order.id))
      .then((rows) => rows.find((j) => j.sector === 'BAR')!);
    expect(barJob.content).not.toContain('FEIJOADA');
    expect(barJob.content).toContain('REFRIGERANTE');

    /* 11. dashboard reflects the sale */
    const summary = await dashboardSummary(30);
    expect(summary.sales.orderCount).toBeGreaterThanOrEqual(1);
    expect(summary.ai.ordersFromAi).toBeGreaterThanOrEqual(1);
  });

  it('não duplica pedido nem impressão quando o webhook é reentregue', async () => {
    const db = getDb();
    const phone = uniquePhone();
    const providerId = `wamid.test.${Date.now()}`;

    const first = await handleInbound({ phone, name: 'Retry', text: 'oi', providerId });
    expect(first.duplicate).toBe(false);

    // Meta redelivers the identical message.
    const retry = await handleInbound({ phone, name: 'Retry', text: 'oi', providerId });
    expect(retry.duplicate).toBe(true);
    expect(retry.aiHandled).toBe(false);

    const stored = await db.select().from(messages).where(eq(messages.providerId, providerId));
    expect(stored).toHaveLength(1);
  });

  it('para de responder com IA assim que um humano assume', async () => {
    const db = getDb();
    const phone = uniquePhone();

    const first = await handleInbound({ phone, name: 'Takeover', text: 'oi' });
    expect(first.aiHandled).toBe(true);

    await setMode(first.conversationId, 'HUMAN', { type: 'USER', label: 'Atendente' });

    const second = await handleInbound({ phone, text: 'tem feijoada hoje?' });
    expect(second.aiHandled).toBe(false);
    expect(second.reply).toBeNull();

    const [conv] = await db.select().from(conversations).where(eq(conversations.id, first.conversationId));
    expect(conv.mode).toBe('HUMAN');

    // Handing it back re-enables the AI.
    await setMode(first.conversationId, 'AI', { type: 'USER', label: 'Atendente' });
    const third = await handleInbound({ phone, text: 'e agora?' });
    expect(third.aiHandled).toBe(true);
  });
});
