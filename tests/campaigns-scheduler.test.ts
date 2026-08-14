import { beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { getDb } from '../src/server/db/client.js';
import { campaignRecipients, campaigns, customers, messages, orders } from '../src/server/db/schema.js';
import { prepareDatabase, productByName, uniquePhone } from './helpers.js';
import {
  dispatchCampaignBatch,
  materializeAudience,
  runCampaignScheduler,
  scheduleCampaign,
  setCampaignStatus,
} from '../src/server/modules/marketing/scheduler.js';
import { resolveAudience } from '../src/server/modules/marketing/segments.js';
import { createOrder } from '../src/server/modules/orders/service.js';

const SYSTEM = { type: 'SYSTEM' as const, label: 'test' };

async function makeCampaign(overrides: Record<string, unknown> = {}) {
  const [c] = await getDb()
    .insert(campaigns)
    .values({
      name: `Campanha ${Date.now()}-${Math.random()}`,
      segmentKey: 'ALL',
      body: 'Oi {{nome}}, temos novidade!',
      ratePerMinute: 600,
      ...overrides,
    })
    .returning();
  return c;
}

async function makeCustomer(overrides: Record<string, unknown> = {}) {
  const [c] = await getDb()
    .insert(customers)
    .values({ name: 'Alvo Campanha', phone: uniquePhone(), ...overrides })
    .returning();
  return c;
}

describe('agendamento de campanhas', () => {
  beforeAll(async () => {
    await prepareDatabase();
  });

  it('agenda e o scheduler dispara quando chega a hora', async () => {
    await makeCustomer({ name: 'Cliente Agendado' });
    const campaign = await makeCampaign();

    // Agendada para o passado: o próximo ciclo deve pegá-la.
    await scheduleCampaign(campaign.id, { scheduledAt: new Date(Date.now() - 1000) }, SYSTEM);

    const results = await runCampaignScheduler();
    const mine = results.find((r) => r.campaignId === campaign.id);

    expect(mine).toBeDefined();
    expect(mine!.sent).toBeGreaterThan(0);

    const [after] = await getDb().select().from(campaigns).where(eq(campaigns.id, campaign.id));
    expect(['RUNNING', 'COMPLETED']).toContain(after.status);
  });

  it('não dispara antes da hora agendada', async () => {
    await makeCustomer();
    const campaign = await makeCampaign();
    await scheduleCampaign(campaign.id, { scheduledAt: new Date(Date.now() + 3600_000) }, SYSTEM);

    const results = await runCampaignScheduler();
    expect(results.find((r) => r.campaignId === campaign.id)).toBeUndefined();

    const recipients = await getDb()
      .select()
      .from(campaignRecipients)
      .where(eq(campaignRecipients.campaignId, campaign.id));
    expect(recipients).toHaveLength(0);
  });

  it('NÃO reenvia para quem já recebeu, mesmo simulando restart', async () => {
    await makeCustomer({ name: 'Cliente Restart' });
    const campaign = await makeCampaign();
    await scheduleCampaign(campaign.id, { scheduledAt: new Date(Date.now() - 1000) }, SYSTEM);

    const first = await dispatchCampaignBatch(campaign.id);
    expect(first.sent).toBeGreaterThan(0);

    const sentAfterFirst = await getDb()
      .select({ count: sql<number>`count(*)::int` })
      .from(campaignRecipients)
      .where(eq(campaignRecipients.campaignId, campaign.id));

    // Simula restart: campanha volta para RUNNING e o ciclo roda de novo.
    await getDb()
      .update(campaigns)
      .set({ status: 'RUNNING', lockedAt: null, lockedBy: null })
      .where(eq(campaigns.id, campaign.id));

    const second = await dispatchCampaignBatch(campaign.id);
    expect(second.sent).toBe(0);

    const sentAfterSecond = await getDb()
      .select({ count: sql<number>`count(*)::int` })
      .from(campaignRecipients)
      .where(eq(campaignRecipients.campaignId, campaign.id));

    expect(sentAfterSecond[0].count).toBe(sentAfterFirst[0].count);
  });

  it('materializar público duas vezes não duplica destinatário', async () => {
    await makeCustomer();
    const campaign = await makeCampaign();

    const first = await materializeAudience(campaign.id);
    const second = await materializeAudience(campaign.id);

    expect(first).toBeGreaterThan(0);
    expect(second).toBe(0);

    const rows = await getDb()
      .select()
      .from(campaignRecipients)
      .where(eq(campaignRecipients.campaignId, campaign.id));
    expect(new Set(rows.map((r) => r.customerId)).size).toBe(rows.length);
  });

  it('pausa impede envio e retomada volta a enviar', async () => {
    await makeCustomer();
    const campaign = await makeCampaign();
    await scheduleCampaign(campaign.id, { scheduledAt: new Date(Date.now() - 1000) }, SYSTEM);

    await setCampaignStatus(campaign.id, 'PAUSED', SYSTEM);
    const paused = await dispatchCampaignBatch(campaign.id);
    expect(paused.sent).toBe(0);
    expect(paused.status).toBe('PAUSED');

    await setCampaignStatus(campaign.id, 'SCHEDULED', SYSTEM);
    const resumed = await dispatchCampaignBatch(campaign.id);
    expect(resumed.sent).toBeGreaterThan(0);
  });

  it('cancelamento é terminal', async () => {
    const campaign = await makeCampaign();
    await setCampaignStatus(campaign.id, 'CANCELLED', SYSTEM);

    await expect(setCampaignStatus(campaign.id, 'SCHEDULED', SYSTEM)).rejects.toThrow(/CANCELLED/);
  });

  it('respeita o limite de destinatários', async () => {
    for (let i = 0; i < 4; i += 1) await makeCustomer();
    const campaign = await makeCampaign({ maxRecipients: 2 });
    await materializeAudience(campaign.id);

    const rows = await getDb()
      .select()
      .from(campaignRecipients)
      .where(eq(campaignRecipients.campaignId, campaign.id));
    expect(rows.length).toBeLessThanOrEqual(2);
  });

  it('respeita o rate limit no tamanho do lote', async () => {
    for (let i = 0; i < 6; i += 1) await makeCustomer();
    // 2/min com ciclo de 30s ⇒ lote de 1.
    const campaign = await makeCampaign({ ratePerMinute: 2 });
    await scheduleCampaign(campaign.id, { scheduledAt: new Date(Date.now() - 1000) }, SYSTEM);

    const batch = await dispatchCampaignBatch(campaign.id);
    expect(batch.processed).toBeLessThanOrEqual(1);
    expect(batch.remaining).toBeGreaterThan(0);
  });

  it('substitui variáveis e grava a mensagem na conversa', async () => {
    const customer = await makeCustomer({ name: 'Marta Souza' });
    const campaign = await makeCampaign({ body: 'Oi {{nome}}! Você tem {{pedidos}} pedidos.' });
    await scheduleCampaign(campaign.id, { scheduledAt: new Date(Date.now() - 1000) }, SYSTEM);
    await dispatchCampaignBatch(campaign.id);

    const sent = await getDb().select().from(messages).where(eq(messages.customerId, customer.id));
    expect(sent.some((m) => m.body.includes('Oi Marta'))).toBe(true);
    expect(sent.every((m) => !m.body.includes('{{'))).toBe(true);
  });
});

describe('segmentação dinâmica', () => {
  beforeAll(async () => {
    await prepareDatabase();
  });

  it('combina várias condições com AND', async () => {
    const feijoada = await productByName('Feijoada');

    const alvo = await makeCustomer({ name: 'Alvo Combinado', leadScore: 80 });
    await createOrder(
      { customerId: alvo.id, status: 'CONFIRMED', items: [{ productId: feijoada.id, quantity: 2 }] },
      SYSTEM,
    );
    // Empurra a última compra para trás para satisfazer "sem comprar há 14 dias".
    await getDb()
      .update(customers)
      .set({ lastOrderAt: new Date(Date.now() - 20 * 86_400_000), leadScore: 80 })
      .where(eq(customers.id, alvo.id));

    const foraDoAlvo = await makeCustomer({ name: 'Fora do Alvo', leadScore: 10 });

    const audience = await resolveAudience('ALL', {
      conditions: [
        { type: 'no_purchase_days', days: 14 },
        { type: 'avg_ticket', op: 'gt', valueCents: 2500 },
        { type: 'lead_score', op: 'gt', value: 60 },
      ],
    });

    const ids = audience.map((a) => a.id);
    expect(ids).toContain(alvo.id);
    expect(ids).not.toContain(foraDoAlvo.id);
  });

  it('filtra por produto comprado', async () => {
    const feijoada = await productByName('Feijoada');
    const comprou = await makeCustomer({ name: 'Comprou Feijoada' });
    const naoComprou = await makeCustomer({ name: 'Não Comprou' });

    await createOrder(
      { customerId: comprou.id, status: 'CONFIRMED', items: [{ productId: feijoada.id, quantity: 1 }] },
      SYSTEM,
    );

    const audience = await resolveAudience('ALL', {
      conditions: [{ type: 'bought_product', productId: feijoada.id }],
    });

    const ids = audience.map((a) => a.id);
    expect(ids).toContain(comprou.id);
    expect(ids).not.toContain(naoComprou.id);
  });

  it('filtra por bairro do endereço', async () => {
    const db = getDb();
    const cliente = await makeCustomer({ name: 'Do Bairro' });
    await db.execute(
      sql`INSERT INTO addresses (customer_id, street, district) VALUES (${cliente.id}, 'Rua A', 'Centro')`,
    );
    const outro = await makeCustomer({ name: 'Outro Bairro' });

    const audience = await resolveAudience('ALL', { conditions: [{ type: 'district', value: 'centro' }] });
    const ids = audience.map((a) => a.id);
    expect(ids).toContain(cliente.id);
    expect(ids).not.toContain(outro.id);
  });

  it('nunca inclui quem recusou marketing, mesmo com condições amplas', async () => {
    const recusou = await makeCustomer({ name: 'Recusou', marketingOptIn: false, leadScore: 100 });

    const audience = await resolveAudience('ALL', {
      conditions: [{ type: 'lead_score', op: 'gt', value: 1 }],
    });
    expect(audience.map((a) => a.id)).not.toContain(recusou.id);
  });

  it('filtra por aniversariantes do mês', async () => {
    const db = getDb();
    const mes = new Date().getUTCMonth() + 1;
    const aniversariante = await makeCustomer({ name: 'Aniversariante' });
    await db.execute(
      sql`UPDATE customers SET birth_date = make_date(1990, ${mes}, 15) WHERE id = ${aniversariante.id}`,
    );
    const semData = await makeCustomer({ name: 'Sem Data' });

    const audience = await resolveAudience('ALL', { conditions: [{ type: 'birthday_month' }] });
    const ids = audience.map((a) => a.id);
    expect(ids).toContain(aniversariante.id);
    expect(ids).not.toContain(semData.id);
  });

  it('filtra corporativos e converte presets clássicos', async () => {
    const db = getDb();
    const [empresa] = await db.execute(
      sql`INSERT INTO companies (name) VALUES ('Construtora XYZ') RETURNING id`,
    ).then((r) => ((r as unknown as { rows?: any[] }).rows ?? []));

    const corporativo = await makeCustomer({ name: 'Corporativo', companyId: empresa.id });
    const pessoa = await makeCustomer({ name: 'Pessoa Física' });

    const audience = await resolveAudience('CORPORATE', null);
    const ids = audience.map((a) => a.id);
    expect(ids).toContain(corporativo.id);
    expect(ids).not.toContain(pessoa.id);
  });
});

describe('conversão atribuída à campanha', () => {
  beforeAll(async () => {
    await prepareDatabase();
  });

  it('registra o destinatário como enviado e permite medir conversão depois', async () => {
    const feijoada = await productByName('Feijoada');
    const customer = await makeCustomer({ name: 'Converteu' });
    const campaign = await makeCampaign();

    await scheduleCampaign(campaign.id, { scheduledAt: new Date(Date.now() - 1000) }, SYSTEM);
    await dispatchCampaignBatch(campaign.id);

    const [recipient] = await getDb()
      .select()
      .from(campaignRecipients)
      .where(eq(campaignRecipients.customerId, customer.id));

    expect(recipient.status).toBe('SENT');
    expect(recipient.sentAt).not.toBeNull();

    const order = await createOrder(
      { customerId: customer.id, status: 'CONFIRMED', items: [{ productId: feijoada.id, quantity: 1 }] },
      SYSTEM,
    );

    await getDb()
      .update(campaignRecipients)
      .set({ convertedOrderId: order.id })
      .where(eq(campaignRecipients.id, recipient.id));

    const [updated] = await getDb()
      .select()
      .from(campaignRecipients)
      .where(eq(campaignRecipients.id, recipient.id));
    expect(updated.convertedOrderId).toBe(order.id);

    const [persisted] = await getDb().select().from(orders).where(eq(orders.id, order.id));
    expect(persisted).toBeDefined();
  });
});
