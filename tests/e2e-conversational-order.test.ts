import { beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { getDb } from '../src/server/db/client.js';
import {
  aiToolCalls,
  auditLog,
  conversations,
  customers,
  messages,
  orderItemModifiers,
  orderItems,
  orders,
  printJobs,
} from '../src/server/db/schema.js';
import { prepareDatabase, uniquePhone } from './helpers.js';
import { seedVariantCatalog, type CatalogFixture } from './helpers-catalog.js';
import { handleInbound } from '../src/server/modules/whatsapp/inbound.js';
import { dashboardSummary } from '../src/server/modules/reports/service.js';

let fx: CatalogFixture;
void fx;

/**
 * Cenário do escopo §13, ponta a ponta e conferido no banco.
 * A IA precisa transformar linguagem natural em dados estruturados, perguntar o
 * que realmente falta, e o servidor precisa calcular tudo.
 */
describe('E2E conversacional: quentinhas com variantes', () => {
  beforeAll(async () => {
    await prepareDatabase();
    fx = await seedVariantCatalog();
  });

  it('interpreta a frase completa, valida o catálogo e cria o pedido', async () => {
    const db = getDb();
    const phone = uniquePhone();

    /* 1-5. webhook demo → cliente → conversa → mensagem → IA interpreta */
    const first = await handleInbound({
      phone,
      name: 'João da Silva',
      text:
        'Boa tarde, quero duas quentinhas. Uma grande de carne assada sem feijão com ovo ' +
        'e outra média de frango. Quero também duas Coca-Colas.',
    });

    expect(first.customerCreated).toBe(true);
    expect(first.aiHandled).toBe(true);

    const [customer] = await db.select().from(customers).where(eq(customers.id, first.customerId));
    expect(customer.name).toBe('João da Silva');

    const [conversation] = await db
      .select()
      .from(conversations)
      .where(eq(conversations.id, first.conversationId));
    expect(conversation.mode).toBe('AI');

    const stored = await db.select().from(messages).where(eq(messages.conversationId, first.conversationId));
    expect(stored.some((m) => m.direction === 'IN')).toBe(true);

    /* 6-11. a IA consultou o catálogo e validou os itens reais */
    const toolCalls = await db.select().from(aiToolCalls).where(eq(aiToolCalls.customerId, first.customerId));
    expect(toolCalls.some((c) => c.toolName === 'consultar_cardapio')).toBe(true);

    // Reconhece produto, tamanho, proteína, adicional e bebida.
    expect(first.reply).toContain('Quentinha');
    expect(first.reply).toContain('Coca-Cola');
    expect(first.reply).toMatch(/G|Grande/i);
    expect(first.reply).toContain('Carne Assada');
    expect(first.reply).toContain('Ovo');

    /* 12. nada foi criado antes da confirmação */
    const beforeConfirm = await db.select().from(orders).where(eq(orders.customerId, first.customerId));
    expect(beforeConfirm).toHaveLength(0);

    /* 13-16. confirmação cria pedido, com itens e observações persistidos */
    const second = await handleInbound({ phone, text: 'confirmar' });
    expect(second.aiHandled).toBe(true);

    const created = await db.select().from(orders).where(eq(orders.customerId, first.customerId));
    expect(created).toHaveLength(1);
    const order = created[0];

    const items = await db.select().from(orderItems).where(eq(orderItems.orderId, order.id));
    const quentinhas = items.filter((i) => i.name === 'Quentinha');
    const coca = items.find((i) => i.name === 'Coca-Cola')!;

    // Duas quentinhas distintas: a frase descreve uma grande e uma média.
    expect(quentinhas).toHaveLength(2);
    expect(coca).toBeDefined();
    expect(coca.quantity).toBe(2);

    /* 14. cálculo feito no backend, em centavos */
    const modsByItem = new Map<string, string[]>();
    for (const item of quentinhas) {
      const mods = await db
        .select()
        .from(orderItemModifiers)
        .where(eq(orderItemModifiers.orderItemId, item.id));
      modsByItem.set(item.id, mods.map((m) => m.name));
    }

    const grande = quentinhas.find((i) => modsByItem.get(i.id)!.includes('G'))!;
    const media = quentinhas.find((i) => modsByItem.get(i.id)!.includes('M'))!;

    expect(modsByItem.get(grande.id)).toContain('Carne Assada');
    expect(modsByItem.get(grande.id)).toContain('Ovo');
    expect(modsByItem.get(media.id)).toContain('Frango');

    // A observação operacional ficou na quentinha correta.
    expect(grande.notes).toBe('SEM FEIJÃO');

    // Grande: 1800 + 800 (G) + 500 (carne) = 3100 unitário; + 250 (ovo) = 3350
    expect(grande.unitPriceCents).toBe(3100);
    expect(grande.totalCents).toBe(3350);
    // Média: 1800 + 400 (M) + 0 (frango) = 2200
    expect(media.totalCents).toBe(2200);
    // Coca 700 x 2 = 1400 → total 6950
    expect(order.totalCents).toBe(3350 + 2200 + 1400);

    // O número informado ao cliente é o número real.
    expect(second.reply).toContain(`#${order.number}`);

    /* 17. impressão por setor */
    const jobs = await db.select().from(printJobs).where(eq(printJobs.orderId, order.id));
    const sectors = jobs.map((j) => j.sector).filter(Boolean);
    expect(sectors).toContain('KITCHEN');
    expect(sectors).toContain('BAR');

    const kitchen = jobs.find((j) => j.sector === 'KITCHEN')!;
    expect(kitchen.content).toContain('SEM FEIJÃO');
    expect(kitchen.content).not.toContain('COCA-COLA');

    /* 18-19. CRM e scores atualizados */
    const [updated] = await db.select().from(customers).where(eq(customers.id, first.customerId));
    expect(updated.ordersCount).toBe(1);
    expect(updated.lifetimeValueCents).toBe(6950);
    expect(updated.status).toBe('CUSTOMER');
    expect(updated.leadScore).toBeGreaterThan(0);

    /* 20. dashboard reflete a venda */
    const summary = await dashboardSummary(30);
    expect(summary.ai.ordersFromAi).toBeGreaterThanOrEqual(1);

    /* 21. auditoria */
    const logs = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.entityId, order.id));
    expect(logs.some((l) => l.action === 'CREATE' && l.actorType === 'AI')).toBe(true);
  });

  it('pergunta o que falta em vez de escolher sozinha', async () => {
    const phone = uniquePhone();

    // Sem tamanho nem proteína: a IA não pode inventar.
    const result = await handleInbound({ phone, name: 'Indeciso', text: 'quero uma quentinha' });

    expect(result.reply).toMatch(/Tamanho/i);
    expect(result.reply).toMatch(/Proteína/i);

    // Confirmar agora não deve criar pedido — falta informação obrigatória.
    await handleInbound({ phone, text: 'confirmar' });

    const db = getDb();
    const [customer] = await db.select().from(customers).where(eq(customers.phone, phone));
    const created = await db.select().from(orders).where(eq(orders.customerId, customer.id));
    expect(created).toHaveLength(0);
  });

  it('entende "quero uma quentinha grande de carne assada com ovo"', async () => {
    const phone = uniquePhone();
    await handleInbound({
      phone,
      name: 'Direto',
      text: 'Quero uma quentinha grande de carne assada com ovo.',
    });
    const confirm = await handleInbound({ phone, text: 'confirmar' });
    expect(confirm.aiHandled).toBe(true);

    const db = getDb();
    const [customer] = await db.select().from(customers).where(eq(customers.phone, phone));
    const [order] = await db.select().from(orders).where(eq(orders.customerId, customer.id));
    // 1800 + 800 (G) + 500 (carne) + 250 (ovo)
    expect(order.totalCents).toBe(3350);
  });

  it('entende "troca a Coca por Guaraná"', async () => {
    const phone = uniquePhone();
    await handleInbound({ phone, name: 'Trocador', text: 'quero uma coca-cola' });
    await handleInbound({ phone, text: 'troca a coca por guaraná' });
    const confirm = await handleInbound({ phone, text: 'confirmar' });
    expect(confirm.aiHandled).toBe(true);

    const db = getDb();
    const [customer] = await db.select().from(customers).where(eq(customers.phone, phone));
    const [order] = await db.select().from(orders).where(eq(orders.customerId, customer.id));
    const items = await db.select().from(orderItems).where(eq(orderItems.orderId, order.id));

    // O item novo entra; a substituição fica visível para o operador conferir.
    expect(items.some((i) => i.name === 'Guaraná')).toBe(true);
  });

  it('usa o histórico para "me manda duas iguais à de ontem"', async () => {
    const phone = uniquePhone();

    await handleInbound({ phone, name: 'Recorrente', text: 'quero uma quentinha média de frango' });
    await handleInbound({ phone, text: 'confirmar' });

    const repeat = await handleInbound({ phone, text: 'me manda duas iguais à de ontem' });

    // A IA consultou o histórico real em vez de adivinhar.
    const db = getDb();
    const [customer] = await db.select().from(customers).where(eq(customers.phone, phone));
    const calls = await db.select().from(aiToolCalls).where(eq(aiToolCalls.customerId, customer.id));
    expect(calls.some((c) => c.toolName === 'consultar_pedido_anterior')).toBe(true);
    expect(repeat.reply).toContain('Quentinha');
  });
});

describe('mídia recebida pelo WhatsApp', () => {
  beforeAll(async () => {
    await prepareDatabase();
    await seedVariantCatalog();
  });

  it('armazena imagem recebida e vincula à mensagem', async () => {
    const db = getDb();
    const phone = uniquePhone();

    const result = await handleInbound({
      phone,
      name: 'Cliente Imagem',
      text: '[imagem recebida]',
      kind: 'image',
      providerMediaId: `media-img-${Date.now()}`,
      mediaMime: 'image/jpeg',
    });

    expect(result.mediaAssetId).toBeTruthy();

    const [asset] = await db.execute(
      sql`SELECT kind, mime_type, size_bytes, storage_path, is_demo FROM media_assets WHERE id = ${result.mediaAssetId}`,
    ).then((r) => ((r as unknown as { rows?: any[] }).rows ?? []));

    expect(asset.kind).toBe('image');
    expect(Number(asset.size_bytes)).toBeGreaterThan(0);
    // Caminho é sempre relativo — nunca absoluto.
    expect(String(asset.storage_path).startsWith('/')).toBe(false);
    expect(asset.is_demo).toBe(true);
  });

  it('áudio sem transcrição configurada não quebra o atendimento', async () => {
    const db = getDb();
    const phone = uniquePhone();

    const result = await handleInbound({
      phone,
      name: 'Cliente Áudio',
      text: '[áudio recebido]',
      kind: 'audio',
      providerMediaId: `media-audio-${Date.now()}`,
      mediaMime: 'audio/ogg',
      durationSeconds: 7,
    });

    expect(result.mediaAssetId).toBeTruthy();
    expect(result.transcriptionStatus).toBe('NOT_CONFIGURED');

    const stored = await db.select().from(messages).where(eq(messages.customerId, result.customerId));
    const audio = stored.find((m) => m.kind === 'audio')!;
    expect(audio.transcriptionStatus).toBe('NOT_CONFIGURED');
    expect(audio.body).toContain('TRANSCRIÇÃO NÃO CONFIGURADA');

    // O cliente recebe um pedido de texto — a IA não inventa o conteúdo do áudio.
    expect(result.reply).toMatch(/escrever em texto/i);
  });
});
