/**
 * Smoke test against a RUNNING server (default http://localhost:3000).
 *
 * Unlike the unit/integration suites this drives the real HTTP surface of a real
 * process, so it catches wiring problems the in-process tests cannot: route
 * mounting, static file serving, cookies over the wire, and the boot sequence.
 *
 *   npm start &   (or npm run dev)
 *   npm run smoke
 */

const BASE = process.env.SMOKE_URL ?? 'http://localhost:3000';
const EMAIL = process.env.SMOKE_EMAIL ?? 'admin@odin.local';
const PASSWORD = process.env.SMOKE_PASSWORD ?? 'odin1234';

let passed = 0;
let failed = 0;
let cookie = '';

async function step(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  ✗ ${name}\n      ${(err as Error).message}`);
  }
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function call(path: string, init: RequestInit = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body, headers: res.headers };
}

async function main() {
  console.log(`\nSmoke test — ${BASE}\n`);

  await step('servidor responde em /health', async () => {
    const res = await call('/health');
    assert(res.status === 200, `esperado 200, recebido ${res.status}`);
    assert(res.body.ok === true, 'health não retornou ok');
  });

  await step('API protegida rejeita acesso anônimo', async () => {
    const res = await call('/api/customers');
    assert(res.status === 401, `esperado 401, recebido ${res.status}`);
  });

  await step('login funciona e devolve cookie de sessão', async () => {
    const res = await call('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
    });
    assert(res.status === 200, `login falhou (${res.status}): ${JSON.stringify(res.body)}`);
    const setCookie = res.headers.get('set-cookie');
    assert(setCookie, 'nenhum cookie de sessão recebido');
    cookie = setCookie.split(';')[0];
    assert(Array.isArray(res.body.permissions), 'permissões não retornadas');
  });

  await step('dashboard responde com dados reais', async () => {
    const res = await call('/api/dashboard?days=30');
    assert(res.status === 200, `esperado 200, recebido ${res.status}`);
    assert(typeof res.body.sales.periodCents === 'number', 'dashboard sem métricas de vendas');
  });

  let productId = '';
  let variantProductId = '';
  await step('cardápio retorna produtos vendáveis', async () => {
    const res = await call('/api/catalog/products');
    assert(res.status === 200, `esperado 200, recebido ${res.status}`);
    const sellable = res.body.filter((p: any) => p.active && p.available);
    assert(sellable.length > 0, 'nenhum produto disponível — rode "npm run db:seed"');

    // Para o pedido simples, escolhe um item SEM escolha obrigatória.
    const simple = sellable.find((p: any) => !p.modifiers.some((m: any) => m.isRequired));
    assert(simple, 'nenhum produto sem variante obrigatória no catálogo');
    productId = simple.id;

    const withVariant = sellable.find((p: any) => p.modifiers.some((m: any) => m.isRequired));
    variantProductId = withVariant?.id ?? '';
  });

  const phone = `5521${Math.floor(900000000 + Math.random() * 89999999)}`;
  await step('fluxo WhatsApp → IA responde e identifica o cliente', async () => {
    const res = await call('/api/conversations/simulate-inbound', {
      method: 'POST',
      body: JSON.stringify({ phone, name: 'Cliente Smoke', text: 'quero 1 feijoada' }),
    });
    assert(res.status === 200, `esperado 200, recebido ${res.status}: ${JSON.stringify(res.body)}`);
    assert(res.body.customerId, 'cliente não foi identificado/criado');
    assert(res.body.aiHandled === true, 'a IA não respondeu');
  });

  let orderId = '';
  let orderNumber = 0;
  await step('confirmação cria um pedido real', async () => {
    const res = await call('/api/conversations/simulate-inbound', {
      method: 'POST',
      body: JSON.stringify({ phone, text: 'confirmar' }),
    });
    assert(res.status === 200, `esperado 200, recebido ${res.status}`);

    const orders = await call('/api/orders');
    const mine = orders.body.filter((o: any) => o.customerPhone === phone);
    assert(mine.length === 1, `esperado 1 pedido para o cliente, encontrado ${mine.length}`);
    orderId = mine[0].id;
    orderNumber = mine[0].number;
    assert(mine[0].createdByType === 'AI', 'pedido não foi atribuído à IA');
    assert(res.body.reply.includes(`#${orderNumber}`), 'a IA não informou o número real do pedido');
  });

  await step('pedido gerou vias de impressão', async () => {
    const res = await call(`/api/print/jobs?orderId=${orderId}`);
    assert(res.status === 200, `esperado 200, recebido ${res.status}`);
    assert(res.body.length > 0, 'nenhuma via de impressão foi gerada');
    assert(
      res.body.some((j: any) => j.receiptKind === 'CUSTOMER'),
      'via do cliente não foi gerada',
    );
    assert(
      res.body.some((j: any) => j.receiptKind === 'PRODUCTION'),
      'via de produção não foi gerada',
    );
  });

  await step('pré-visualização do cupom é renderizada', async () => {
    const res = await call(`/api/print/preview/${orderId}?kind=CUSTOMER&width=MM80`);
    assert(res.status === 200, `esperado 200, recebido ${res.status}`);
    assert(res.body.content.includes(`PEDIDO #${orderNumber}`), 'cupom não contém o número do pedido');
  });

  await step('busca global encontra o pedido pelo número', async () => {
    const res = await call(`/api/search?q=${orderNumber}`);
    assert(res.status === 200, `esperado 200, recebido ${res.status}`);
    assert(
      res.body.orders.some((o: any) => o.number === orderNumber),
      'pedido não encontrado na busca',
    );
  });

  await step('pedido avança de status', async () => {
    const res = await call(`/api/orders/${orderId}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ status: 'PREPARING' }),
    });
    assert(res.status === 200, `esperado 200, recebido ${res.status}: ${JSON.stringify(res.body)}`);
  });

  await step('pedido manual pela interface também gera impressão', async () => {
    const customer = await call('/api/customers', {
      method: 'POST',
      body: JSON.stringify({ name: 'Cliente Manual Smoke', phone: `5521${Math.floor(900000000 + Math.random() * 89999999)}` }),
    });
    assert(customer.status === 201, `criação de cliente falhou (${customer.status})`);

    const manual = await call('/api/orders', {
      method: 'POST',
      body: JSON.stringify({
        customerId: customer.body.id,
        items: [{ productId, quantity: 1, notes: 'SEM SAL' }],
        status: 'CONFIRMED',
      }),
    });
    assert(manual.status === 201, `pedido manual falhou (${manual.status}): ${JSON.stringify(manual.body)}`);

    const jobs = await call(`/api/print/jobs?orderId=${manual.body.id}`);
    assert(jobs.body.length > 0, 'pedido manual não gerou via de impressão');
  });

  await step('pedido com variante obrigatória é recusado sem a escolha', async () => {
    if (!variantProductId) return;

    const customer = await call('/api/customers', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Cliente Variante Smoke',
        phone: `5521${Math.floor(900000000 + Math.random() * 89999999)}`,
      }),
    });

    const res = await call('/api/orders', {
      method: 'POST',
      body: JSON.stringify({
        customerId: customer.body.id,
        items: [{ productId: variantProductId, quantity: 1 }],
        status: 'CONFIRMED',
      }),
    });

    assert(res.status === 422, `esperado 422, recebido ${res.status}`);
    assert(
      String(res.body.message).includes('exige uma escolha'),
      `mensagem inesperada: ${res.body.message}`,
    );
  });

  await step('relatórios respondem', async () => {
    const res = await call('/api/reports/revenue?days=30');
    assert(res.status === 200, `esperado 200, recebido ${res.status}`);
    assert(Array.isArray(res.body.byProduct), 'relatório sem produtos');
  });

  await step('automações executam sem erro', async () => {
    const res = await call('/api/automations/run', { method: 'POST' });
    assert(res.status === 200, `esperado 200, recebido ${res.status}`);
    assert(Array.isArray(res.body.summaries), 'resumo de automações ausente');
  });

  await step('status do sistema informa o modo de operação', async () => {
    const res = await call('/api/system/status');
    assert(res.status === 200, `esperado 200, recebido ${res.status}`);
    assert(res.body.ai.provider, 'provedor de IA não informado');
  });

  console.log(`\n${passed} passaram, ${failed} falharam\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('\nSmoke test abortado:', err.message);
  console.error('O servidor está rodando? Use "npm run dev" ou "npm start" antes.\n');
  process.exit(1);
});
