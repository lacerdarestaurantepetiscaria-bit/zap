import { beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { getDb } from '../src/server/db/client.js';
import { customers, printJobs } from '../src/server/db/schema.js';
import { prepareDatabase, productByName, uniquePhone } from './helpers.js';
import { createOrder, getOrder, updateOrderStatus } from '../src/server/modules/orders/service.js';
import { previewReceipt, queueOrderPrints, queuePrintJob } from '../src/server/modules/printing/service.js';
import { renderReceipt } from '../src/server/modules/printing/receipt.js';

const SYSTEM = { type: 'SYSTEM' as const, label: 'test' };

async function makeCustomer(name = 'Cliente Pedido') {
  const [c] = await getDb().insert(customers).values({ name, phone: uniquePhone() }).returning();
  return c;
}

describe('pedidos', () => {
  beforeAll(async () => {
    await prepareDatabase();
  });

  it('calcula totais a partir do catálogo, incluindo adicionais', async () => {
    const customer = await makeCustomer();
    const feijoada = await productByName('Feijoada');
    const modifierId = (await getDb().query.modifiers.findFirst())!.id;

    const order = await createOrder(
      {
        customerId: customer.id,
        status: 'CONFIRMED',
        items: [{ productId: feijoada.id, quantity: 2, modifierIds: [modifierId] }],
      },
      SYSTEM,
    );

    // (3900 + 600) * 2
    expect(order.subtotalCents).toBe(9000);
    expect(order.totalCents).toBe(9000);
  });

  it('recusa preço inventado quando a origem não pode sobrescrever', async () => {
    const customer = await makeCustomer();
    const feijoada = await productByName('Feijoada');

    await expect(
      createOrder(
        {
          customerId: customer.id,
          items: [{ productId: feijoada.id, quantity: 1, unitPriceCents: 1 }],
          allowPriceOverride: false,
        },
        SYSTEM,
      ),
    ).rejects.toThrow(/não permitida/i);
  });

  it('recusa produto indisponível', async () => {
    const customer = await makeCustomer();
    const esgotado = await productByName('Item Esgotado');

    await expect(
      createOrder({ customerId: customer.id, items: [{ productId: esgotado.id, quantity: 1 }] }, SYSTEM),
    ).rejects.toThrow(/indisponível/i);
  });

  it('recusa desconto maior que o subtotal', async () => {
    const customer = await makeCustomer();
    const feijoada = await productByName('Feijoada');

    await expect(
      createOrder(
        { customerId: customer.id, items: [{ productId: feijoada.id, quantity: 1 }], discountCents: 999_999 },
        SYSTEM,
      ),
    ).rejects.toThrow(/desconto/i);
  });

  it('gera números de pedido únicos e sequenciais sob concorrência', async () => {
    const customer = await makeCustomer();
    const feijoada = await productByName('Feijoada');

    const created = await Promise.all(
      Array.from({ length: 5 }).map(() =>
        createOrder({ customerId: customer.id, items: [{ productId: feijoada.id, quantity: 1 }] }, SYSTEM),
      ),
    );

    const numbers = created.map((o) => o.number);
    expect(new Set(numbers).size).toBe(numbers.length);
  });

  it('bloqueia transição de status inválida', async () => {
    const customer = await makeCustomer();
    const feijoada = await productByName('Feijoada');
    const order = await createOrder(
      { customerId: customer.id, status: 'DRAFT', items: [{ productId: feijoada.id, quantity: 1 }] },
      SYSTEM,
    );

    await expect(updateOrderStatus(order.id, 'DELIVERED', SYSTEM)).rejects.toThrow(/Transição inválida/);

    await updateOrderStatus(order.id, 'CONFIRMED', SYSTEM);
    await updateOrderStatus(order.id, 'PREPARING', SYSTEM);
    const updated = await getOrder(order.id);
    expect(updated.status).toBe('PREPARING');
    expect(updated.history.length).toBeGreaterThanOrEqual(3);
  });

  it('reverte os agregados do CRM ao cancelar um pedido confirmado', async () => {
    const db = getDb();
    const customer = await makeCustomer();
    const feijoada = await productByName('Feijoada');

    const order = await createOrder(
      { customerId: customer.id, status: 'CONFIRMED', items: [{ productId: feijoada.id, quantity: 1 }] },
      SYSTEM,
    );

    const [afterCreate] = await db.select().from(customers).where(eq(customers.id, customer.id));
    expect(afterCreate.ordersCount).toBe(1);
    expect(afterCreate.lifetimeValueCents).toBe(3900);

    await updateOrderStatus(order.id, 'CANCELLED', SYSTEM, 'cliente desistiu');

    const [afterCancel] = await db.select().from(customers).where(eq(customers.id, customer.id));
    expect(afterCancel.ordersCount).toBe(0);
    expect(afterCancel.lifetimeValueCents).toBe(0);
  });
});

describe('impressão', () => {
  beforeAll(async () => {
    await prepareDatabase();
  });

  it('nunca enfileira a mesma via automática duas vezes', async () => {
    const customer = await makeCustomer();
    const feijoada = await productByName('Feijoada');
    const order = await createOrder(
      { customerId: customer.id, status: 'CONFIRMED', items: [{ productId: feijoada.id, quantity: 1 }] },
      SYSTEM,
    );

    const before = await getDb().select().from(printJobs).where(eq(printJobs.orderId, order.id));

    // Re-running the automatic fan-out must be a no-op.
    const again = await queueOrderPrints(order.id, SYSTEM);
    expect(again.every((j) => j.duplicate)).toBe(true);

    const after = await getDb().select().from(printJobs).where(eq(printJobs.orderId, order.id));
    expect(after.length).toBe(before.length);
  });

  it('permite reimpressão sem colidir com a via automática', async () => {
    const customer = await makeCustomer();
    const feijoada = await productByName('Feijoada');
    const order = await createOrder(
      { customerId: customer.id, status: 'CONFIRMED', items: [{ productId: feijoada.id, quantity: 1 }] },
      SYSTEM,
    );

    const before = await getDb().select().from(printJobs).where(eq(printJobs.orderId, order.id));
    const reprints = await queueOrderPrints(order.id, SYSTEM, { isReprint: true });

    expect(reprints.every((j) => !j.duplicate)).toBe(true);
    const after = await getDb().select().from(printJobs).where(eq(printJobs.orderId, order.id));
    expect(after.length).toBeGreaterThan(before.length);
    expect(after.filter((j) => j.isReprint).length).toBeGreaterThan(0);
  });

  it('não gera via de produção para um setor sem itens', async () => {
    const customer = await makeCustomer();
    const refri = await productByName('Refrigerante');
    const order = await createOrder(
      { customerId: customer.id, status: 'CONFIRMED', items: [{ productId: refri.id, quantity: 1 }] },
      SYSTEM,
    );

    const jobs = await getDb().select().from(printJobs).where(eq(printJobs.orderId, order.id));
    const sectors = jobs.map((j) => j.sector).filter(Boolean);
    expect(sectors).toContain('BAR');
    expect(sectors).not.toContain('KITCHEN');

    const skipped = await queuePrintJob(order.id, { kind: 'PRODUCTION', sector: 'KITCHEN', actor: SYSTEM });
    expect(skipped.status).toBe('SKIPPED');
  });

  it('respeita a largura do papel de 58 e 80 mm', async () => {
    const customer = await makeCustomer();
    const feijoada = await productByName('Feijoada');
    const order = await createOrder(
      { customerId: customer.id, status: 'CONFIRMED', items: [{ productId: feijoada.id, quantity: 1 }] },
      SYSTEM,
    );

    const narrow = await previewReceipt(order.id, 'CUSTOMER', 'MM58');
    const wide = await previewReceipt(order.id, 'CUSTOMER', 'MM80');

    const widest = (text: string) => Math.max(...text.split('\n').map((l) => l.length));
    expect(widest(narrow)).toBeLessThanOrEqual(32);
    expect(widest(wide)).toBeLessThanOrEqual(48);
    expect(narrow).toContain(`PEDIDO #${order.number}`);
  });
});

describe('renderização do cupom', () => {
  const base = {
    establishment: 'Restaurante Teste',
    orderNumber: 42,
    createdAt: new Date('2026-08-13T19:30:00Z'),
    channel: 'WHATSAPP',
    status: 'CONFIRMED',
    customerName: 'Maria Oliveira',
    customerPhone: '5521999887766',
    subtotalCents: 8500,
    discountCents: 500,
    feeCents: 700,
    totalCents: 8700,
    paymentMethod: 'Dinheiro',
    changeForCents: 10000,
    notes: 'Tocar a campainha',
    items: [
      {
        name: 'Feijoada Completa',
        quantity: 2,
        unitPriceCents: 3900,
        totalCents: 7800,
        notes: 'SEM CEBOLA',
        productionSector: 'KITCHEN',
        modifiers: [{ name: 'Torresmo extra', quantity: 1, priceCents: 600 }],
      },
    ],
  };

  it('mostra dinheiro e troco na via do cliente', () => {
    const text = renderReceipt(base, { kind: 'CUSTOMER', width: 'MM80' });
    expect(text).toContain('TOTAL');
    expect(text).toContain('Troco para');
    expect(text).toContain('Levar troco');
    expect(text).toContain('Maria Oliveira');
  });

  it('destaca a observação e omite preços na via de produção', () => {
    const text = renderReceipt(base, { kind: 'PRODUCTION', width: 'MM80', sector: 'KITCHEN' });
    expect(text).toContain('>> SEM CEBOLA <<');
    expect(text).toContain('OBSERVACAO DO CLIENTE');
    expect(text).not.toContain('Subtotal');
    expect(text).toContain('TOTAL DE ITENS: 2');
  });

  it('marca reimpressão e modo demonstração', () => {
    const text = renderReceipt({ ...base, isDemo: true }, { kind: 'CUSTOMER', width: 'MM58', isReprint: true });
    expect(text).toContain('** REIMPRESSAO **');
    expect(text).toContain('MODO DEMONSTRACAO');
  });
});
