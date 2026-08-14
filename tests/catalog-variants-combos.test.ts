import { beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { getDb } from '../src/server/db/client.js';
import { customers, orderItemModifiers, orderItems, printJobs } from '../src/server/db/schema.js';
import { prepareDatabase, uniquePhone } from './helpers.js';
import { seedVariantCatalog, setAvailability, type CatalogFixture } from './helpers-catalog.js';
import { priceLines } from '../src/server/modules/catalog/pricing.js';
import { createOrder, getOrder } from '../src/server/modules/orders/service.js';

const SYSTEM = { type: 'SYSTEM' as const, label: 'test' };
let fx: CatalogFixture;

async function makeCustomer() {
  const [c] = await getDb().insert(customers).values({ name: 'Cliente Combo', phone: uniquePhone() }).returning();
  return c;
}

describe('variantes e adicionais', () => {
  beforeAll(async () => {
    await prepareDatabase();
    fx = await seedVariantCatalog();
  });

  it('soma preço base + variante + adicional, tudo em centavos', async () => {
    // Quentinha 1800 + G 800 + Carne Assada 500 + Ovo 250 = 3350
    const result = await priceLines([
      {
        productId: fx.quentinhaId,
        quantity: 1,
        modifierIds: [fx.options['tamanho:G'], fx.options['proteina:Carne Assada'], fx.options['adicionais:Ovo']],
      },
    ]);

    expect(result.lines[0].unitPriceCents).toBe(3100); // base + variantes
    expect(result.lines[0].totalCents).toBe(3350); // + adicional
    expect(result.subtotalCents).toBe(3350);
  });

  it('multiplica corretamente pela quantidade', async () => {
    const result = await priceLines([
      {
        productId: fx.quentinhaId,
        quantity: 3,
        modifierIds: [fx.options['tamanho:M'], fx.options['proteina:Frango']],
      },
    ]);
    // (1800 + 400 + 0) * 3
    expect(result.subtotalCents).toBe(6600);
  });

  it('recusa item sem a escolha obrigatória de tamanho', async () => {
    await expect(
      priceLines([
        { productId: fx.quentinhaId, quantity: 1, modifierIds: [fx.options['proteina:Frango']] },
      ]),
    ).rejects.toThrow(/exige uma escolha/i);
  });

  it('recusa item sem a escolha obrigatória de proteína', async () => {
    await expect(
      priceLines([{ productId: fx.quentinhaId, quantity: 1, modifierIds: [fx.options['tamanho:P']] }]),
    ).rejects.toThrow(/exige uma escolha/i);
  });

  it('recusa duas variantes do mesmo grupo de escolha única', async () => {
    await expect(
      priceLines([
        {
          productId: fx.quentinhaId,
          quantity: 1,
          modifierIds: [fx.options['tamanho:P'], fx.options['tamanho:G'], fx.options['proteina:Frango']],
        },
      ]),
    ).rejects.toThrow(/no máximo 1 escolha/i);
  });

  it('recusa opção que pertence a outro produto', async () => {
    await expect(
      priceLines([{ productId: fx.cocaId, quantity: 1, modifierIds: [fx.options['tamanho:G']] }]),
    ).rejects.toThrow(/não pertence a este produto/i);
  });

  it('persiste variante e adicional distinguindo o tipo', async () => {
    const customer = await makeCustomer();
    const order = await createOrder(
      {
        customerId: customer.id,
        status: 'CONFIRMED',
        items: [
          {
            productId: fx.quentinhaId,
            quantity: 1,
            modifierIds: [fx.options['tamanho:G'], fx.options['proteina:Pernil'], fx.options['adicionais:Farofa Extra']],
          },
        ],
      },
      SYSTEM,
    );

    const full = await getOrder(order.id);
    const mods = full.items[0].modifiers;

    expect(mods).toHaveLength(3);
    expect(mods.filter((m) => m.kind === 'VARIANT')).toHaveLength(2);
    expect(mods.filter((m) => m.kind === 'ADDON')).toHaveLength(1);
    // 1800 + 800 (G) + 300 (pernil) + 300 (farofa)
    expect(full.totalCents).toBe(3200);
  });
});

describe('combos', () => {
  beforeAll(async () => {
    await prepareDatabase();
    fx = await seedVariantCatalog();
  });

  it('usa o preço do combo, não a soma dos componentes', async () => {
    const result = await priceLines([{ productId: fx.comboId, quantity: 1 }]);
    // Componentes somariam 1800 + 700 + 1200 = 3700; o combo custa 3200.
    expect(result.subtotalCents).toBe(3200);
    expect(result.lines[0].comboComponents).toHaveLength(3);
  });

  it('expõe os componentes com seu setor de produção', async () => {
    const result = await priceLines([{ productId: fx.comboId, quantity: 1 }]);
    const sectors = result.lines[0].comboComponents.map((c) => c.productionSector);
    expect(sectors).toContain('KITCHEN');
    expect(sectors).toContain('BAR');
  });

  it('recusa combo quando um componente fica indisponível', async () => {
    await setAvailability(fx.cocaId, false);
    try {
      await expect(priceLines([{ productId: fx.comboId, quantity: 1 }])).rejects.toThrow(/indisponível/i);
    } finally {
      await setAvailability(fx.cocaId, true);
    }
  });

  it('cria pedido de combo e gera impressão', async () => {
    const customer = await makeCustomer();
    const order = await createOrder(
      { customerId: customer.id, status: 'CONFIRMED', items: [{ productId: fx.comboId, quantity: 2 }] },
      SYSTEM,
    );

    expect(order.totalCents).toBe(6400);

    const jobs = await getDb().select().from(printJobs).where(eq(printJobs.orderId, order.id));
    expect(jobs.length).toBeGreaterThan(0);
  });
});

describe('preço é sempre do servidor', () => {
  beforeAll(async () => {
    await prepareDatabase();
    fx = await seedVariantCatalog();
  });

  it('ignora qualquer preço enviado pela IA', async () => {
    const customer = await makeCustomer();

    // A origem IA não pode sobrescrever preço: allowPriceOverride = false.
    await expect(
      createOrder(
        {
          customerId: customer.id,
          items: [
            {
              productId: fx.quentinhaId,
              quantity: 1,
              modifierIds: [fx.options['tamanho:P'], fx.options['proteina:Frango']],
              unitPriceCents: 1,
            },
          ],
          allowPriceOverride: false,
        },
        { type: 'AI', label: 'Atendente IA' },
      ),
    ).rejects.toThrow(/não permitida/i);
  });

  it('mantém o preço do catálogo mesmo se o item vier sem preço', async () => {
    const customer = await makeCustomer();
    const order = await createOrder(
      {
        customerId: customer.id,
        status: 'CONFIRMED',
        items: [
          {
            productId: fx.quentinhaId,
            quantity: 1,
            modifierIds: [fx.options['tamanho:P'], fx.options['proteina:Frango']],
          },
        ],
      },
      { type: 'AI', label: 'Atendente IA' },
    );

    const [item] = await getDb().select().from(orderItems).where(eq(orderItems.orderId, order.id));
    expect(item.unitPriceCents).toBe(1800);
    expect(order.totalCents).toBe(1800);
  });

  it('grava o preço da variante vindo do banco, não do chamador', async () => {
    const customer = await makeCustomer();
    const order = await createOrder(
      {
        customerId: customer.id,
        status: 'CONFIRMED',
        items: [
          {
            productId: fx.quentinhaId,
            quantity: 1,
            modifierIds: [fx.options['tamanho:G'], fx.options['proteina:Frango']],
          },
        ],
      },
      SYSTEM,
    );

    const [item] = await getDb().select().from(orderItems).where(eq(orderItems.orderId, order.id));
    const mods = await getDb()
      .select()
      .from(orderItemModifiers)
      .where(eq(orderItemModifiers.orderItemId, item.id));

    const tamanho = mods.find((m) => m.name === 'G')!;
    expect(tamanho.priceCents).toBe(800);
    expect(item.unitPriceCents).toBe(2600);
  });
});
