import { beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { getDb } from '../src/server/db/client.js';
import { campaignRecipients, campaigns, customers, followups, orders, quoteItems, quotes } from '../src/server/db/schema.js';
import { prepareDatabase, productByName, uniquePhone } from './helpers.js';
import { createOrder } from '../src/server/modules/orders/service.js';
import { computeScores, nextBestOffers, recalculateCustomer } from '../src/server/modules/intelligence/scoring.js';
import { buildSegment, sendCampaign } from '../src/server/modules/marketing/service.js';
import { runAutomations } from '../src/server/modules/automations/engine.js';
import { createFollowup, resolveFollowupsOnReply } from '../src/server/modules/followups/service.js';
import { executeTool } from '../src/server/modules/ai/tools.js';
import { ensureOpenConversation } from '../src/server/modules/conversations/service.js';

const SYSTEM = { type: 'SYSTEM' as const, label: 'test' };

async function makeCustomer(overrides: Record<string, unknown> = {}) {
  const [c] = await getDb()
    .insert(customers)
    .values({ name: 'Cliente Comercial', phone: uniquePhone(), ...overrides })
    .returning();
  return c;
}

describe('lead score e churn score', () => {
  beforeAll(async () => {
    await prepareDatabase();
  });

  it('explica sempre o motivo da classificação', async () => {
    const customer = await makeCustomer();
    const scores = await computeScores(customer.id);

    expect(scores.leadReasons.length).toBeGreaterThan(0);
    expect(scores.churnReasons.length).toBeGreaterThan(0);
    expect(scores.leadScore).toBeGreaterThanOrEqual(0);
    expect(scores.leadScore).toBeLessThanOrEqual(100);
  });

  it('classifica como risco alto quem passou do próprio ritmo de compra', async () => {
    const customer = await makeCustomer({
      ordersCount: 10,
      lifetimeValueCents: 100_000,
      firstOrderAt: new Date(Date.now() - 100 * 86_400_000),
      lastOrderAt: new Date(Date.now() - 90 * 86_400_000),
      lastContactAt: new Date(Date.now() - 90 * 86_400_000),
    });

    const scores = await recalculateCustomer(customer.id);
    expect(scores.churnTier).toBe('HIGH');
    expect(scores.churnReasons.join(' ')).toMatch(/dias sem comprar|intervalo/i);
  });

  it('mantém risco baixo para quem está dentro do ritmo', async () => {
    const customer = await makeCustomer({
      ordersCount: 10,
      firstOrderAt: new Date(Date.now() - 100 * 86_400_000),
      lastOrderAt: new Date(Date.now() - 5 * 86_400_000),
      lastContactAt: new Date(),
    });

    const scores = await recalculateCustomer(customer.id);
    expect(scores.churnTier).toBe('LOW');
  });

  it('sugere apenas produtos realmente disponíveis', async () => {
    const customer = await makeCustomer();
    const feijoada = await productByName('Feijoada');
    await createOrder(
      { customerId: customer.id, status: 'CONFIRMED', items: [{ productId: feijoada.id, quantity: 1 }] },
      SYSTEM,
    );

    const offers = await nextBestOffers(customer.id, 5);
    expect(offers.length).toBeGreaterThan(0);
    expect(offers.every((o) => o.reason.length > 0)).toBe(true);
    expect(offers.some((o) => o.name === 'Item Esgotado')).toBe(false);
  });
});

describe('orçamentos', () => {
  beforeAll(async () => {
    await prepareDatabase();
  });

  it('converte orçamento em pedido preservando itens e preços', async () => {
    const db = getDb();
    const customer = await makeCustomer();
    const feijoada = await productByName('Feijoada');

    const rows = await db.execute(
      sql`INSERT INTO counters (key, value) VALUES ('quote_number', 1)
          ON CONFLICT (key) DO UPDATE SET value = counters.value + 1 RETURNING value`,
    );
    const number = ((rows as unknown as { rows?: { value: number }[] }).rows ?? [])[0].value;

    const [quote] = await db
      .insert(quotes)
      .values({
        number,
        customerId: customer.id,
        status: 'ACCEPTED',
        subtotalCents: 7800,
        totalCents: 7800,
      })
      .returning();

    await db.insert(quoteItems).values({
      quoteId: quote.id,
      productId: feijoada.id,
      name: feijoada.name,
      quantity: 2,
      unitPriceCents: feijoada.priceCents,
      totalCents: feijoada.priceCents * 2,
    });

    const items = await db.select().from(quoteItems).where(eq(quoteItems.quoteId, quote.id));
    const order = await createOrder(
      {
        customerId: quote.customerId,
        quoteId: quote.id,
        channel: 'QUOTE',
        status: 'CONFIRMED',
        items: items.map((i) => ({ productId: i.productId, name: i.name, quantity: i.quantity })),
      },
      SYSTEM,
    );

    expect(order.channel).toBe('QUOTE');
    expect(order.items).toHaveLength(1);
    expect(order.items[0].quantity).toBe(2);
    expect(order.totalCents).toBe(7800);
  });
});

describe('marketing', () => {
  beforeAll(async () => {
    await prepareDatabase();
  });

  it('exclui do segmento quem não deu consentimento', async () => {
    const optedIn = await makeCustomer({ name: 'Aceita Marketing', marketingOptIn: true });
    const optedOut = await makeCustomer({ name: 'Recusa Marketing', marketingOptIn: false });

    const audience = await buildSegment('ALL');
    const ids = audience.map((a) => a.id);
    expect(ids).toContain(optedIn.id);
    expect(ids).not.toContain(optedOut.id);
  });

  it('nunca envia a mesma campanha duas vezes para o mesmo cliente', async () => {
    const db = getDb();
    await makeCustomer({ name: 'Alvo Campanha', marketingOptIn: true });

    const [campaign] = await db
      .insert(campaigns)
      .values({ name: 'Teste', segmentKey: 'ALL', body: 'Oi {{nome}}!' })
      .returning();

    const first = await sendCampaign(campaign.id, SYSTEM);
    expect(first.sent).toBeGreaterThan(0);
    expect(first.skipped).toBe(0);

    // Force a re-send of the same campaign.
    await db.update(campaigns).set({ status: 'DRAFT' }).where(eq(campaigns.id, campaign.id));
    const second = await sendCampaign(campaign.id, SYSTEM);

    expect(second.sent).toBe(0);
    expect(second.skipped).toBe(first.sent);

    const recipients = await db.select().from(campaignRecipients).where(eq(campaignRecipients.campaignId, campaign.id));
    expect(new Set(recipients.map((r) => r.customerId)).size).toBe(recipients.length);
  });

  it('substitui as variáveis da mensagem', async () => {
    const db = getDb();
    const customer = await makeCustomer({ name: 'Joana Silva', marketingOptIn: true });

    const [campaign] = await db
      .insert(campaigns)
      .values({ name: 'Variáveis', segmentKey: 'ALL', body: 'Oi {{nome}}, você tem {{pedidos}} pedidos.' })
      .returning();

    await sendCampaign(campaign.id, SYSTEM);

    const sent = await db.query.messages.findMany({ where: (m, { eq: e }) => e(m.customerId, customer.id) });
    expect(sent.some((m) => m.body.includes('Oi Joana'))).toBe(true);
    expect(sent.every((m) => !m.body.includes('{{'))).toBe(true);
  });
});

describe('automações', () => {
  beforeAll(async () => {
    await prepareDatabase();
  });

  it('cria follow-up para pedido abandonado sem duplicar em execuções repetidas', async () => {
    const db = getDb();
    const customer = await makeCustomer();
    const feijoada = await productByName('Feijoada');

    const order = await createOrder(
      { customerId: customer.id, status: 'DRAFT', items: [{ productId: feijoada.id, quantity: 1 }] },
      SYSTEM,
    );
    // Age the order past the rule threshold.
    await db
      .update(orders)
      .set({ createdAt: new Date(Date.now() - 5 * 3600_000) })
      .where(eq(orders.id, order.id));

    await runAutomations();
    const afterFirst = await db.select().from(followups).where(eq(followups.orderId, order.id));
    expect(afterFirst.length).toBe(1);

    await runAutomations();
    const afterSecond = await db.select().from(followups).where(eq(followups.orderId, order.id));
    expect(afterSecond.length).toBe(1);
  });

  it('fecha follow-ups automáticos quando o cliente responde', async () => {
    const customer = await makeCustomer();
    await createFollowup({
      customerId: customer.id,
      title: 'Retomar contato',
      createdByType: 'SYSTEM',
      dedupeKey: `teste-resposta:${customer.id}`,
    });

    const closed = await resolveFollowupsOnReply(customer.id);
    expect(closed).toBe(1);

    const remaining = await getDb()
      .select()
      .from(followups)
      .where(eq(followups.customerId, customer.id));
    expect(remaining.every((f) => f.status === 'DONE')).toBe(true);
  });
});

describe('guardas da IA', () => {
  beforeAll(async () => {
    await prepareDatabase();
  });

  it('recusa criar pedido com produto inexistente', async () => {
    const customer = await makeCustomer();
    const conversationId = await ensureOpenConversation(customer.id);

    const result = await executeTool(
      'criar_pedido',
      { itens: [{ produto_id: '00000000-0000-0000-0000-000000000000', quantidade: 1 }] },
      { customerId: customer.id, conversationId },
    );

    expect(result.ok).toBe(false);
    expect(String(result.result.erro)).toMatch(/não existe|indisponível/i);
    expect(String(result.result.instrucao)).toMatch(/NÃO foi concluída/i);
  });

  it('recusa argumentos inválidos com detalhes estruturados', async () => {
    const customer = await makeCustomer();
    const conversationId = await ensureOpenConversation(customer.id);

    const result = await executeTool('criar_pedido', { itens: [] }, { customerId: customer.id, conversationId });
    expect(result.ok).toBe(false);
    expect(result.error).toBe('validation_error');
  });

  it('só devolve produtos vendáveis no cardápio', async () => {
    const customer = await makeCustomer();
    const conversationId = await ensureOpenConversation(customer.id);

    const result = await executeTool('consultar_cardapio', {}, { customerId: customer.id, conversationId });
    expect(result.ok).toBe(true);

    const names = (result.result.produtos as { nome: string }[]).map((p) => p.nome);
    expect(names).toContain('Feijoada Completa');
    expect(names).not.toContain('Item Esgotado');
  });

  it('retorna o número real do pedido criado pela ferramenta', async () => {
    const customer = await makeCustomer();
    const conversationId = await ensureOpenConversation(customer.id);
    const feijoada = await productByName('Feijoada');

    const result = await executeTool(
      'criar_pedido',
      { itens: [{ produto_id: feijoada.id, quantidade: 1, observacao: 'SEM SAL' }] },
      { customerId: customer.id, conversationId },
    );

    expect(result.ok).toBe(true);
    const number = result.result.numero_do_pedido as number;

    const [stored] = await getDb().select().from(orders).where(eq(orders.number, number));
    expect(stored).toBeDefined();
    expect(stored.customerId).toBe(customer.id);
    expect(stored.createdByType).toBe('AI');
  });

  it('transfere para humano e pausa a IA', async () => {
    const customer = await makeCustomer();
    const conversationId = await ensureOpenConversation(customer.id);

    const result = await executeTool(
      'transferir_para_humano',
      { motivo: 'cliente pediu atendente' },
      { customerId: customer.id, conversationId },
    );

    expect(result.ok).toBe(true);
    const conv = await getDb().query.conversations.findFirst({ where: (c, { eq: e }) => e(c.id, conversationId) });
    expect(conv!.mode).toBe('HUMAN');
  });
});
