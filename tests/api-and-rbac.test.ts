import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../src/server/app.js';
import { prepareDatabase, productByName, TEST_PASSWORD, uniquePhone } from './helpers.js';

let app: Express;

/** Logs in and returns the session cookie for a role fixture. */
async function loginAs(email: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email, password: TEST_PASSWORD });
  expect(res.status).toBe(200);
  const cookie = res.headers['set-cookie'];
  expect(cookie).toBeDefined();
  return Array.isArray(cookie) ? cookie[0] : cookie;
}

describe('API HTTP e RBAC', () => {
  beforeAll(async () => {
    await prepareDatabase();
    app = createApp();
  });

  it('expõe /health sem autenticação', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });

  it('rejeita a API sem sessão', async () => {
    const res = await request(app).get('/api/customers');
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('unauthorized');
  });

  it('rejeita credenciais inválidas sem revelar se o e-mail existe', async () => {
    const wrongPassword = await request(app)
      .post('/api/auth/login')
      .send({ email: 'admin@test.local', password: 'senha-errada' });
    const noSuchUser = await request(app)
      .post('/api/auth/login')
      .send({ email: 'ninguem@test.local', password: 'senha-errada' });

    expect(wrongPassword.status).toBe(401);
    expect(noSuchUser.status).toBe(401);
    expect(wrongPassword.body.message).toBe(noSuchUser.body.message);
  });

  it('autentica e devolve as permissões do perfil', async () => {
    const res = await request(app).post('/api/auth/login').send({ email: 'admin@test.local', password: TEST_PASSWORD });
    expect(res.status).toBe(200);
    expect(res.body.user.role).toBe('ADMIN');
    expect(res.body.permissions).toContain('user:write');

    const cookie = res.headers['set-cookie'][0];
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
  });

  it('impede que um atendente crie usuários', async () => {
    const cookie = await loginAs('agent@test.local');
    const res = await request(app)
      .post('/api/auth/users')
      .set('Cookie', cookie)
      .send({ name: 'Invasor', email: 'x@test.local', password: 'senha12345', role: 'ADMIN' });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('forbidden');
  });

  it('impede que marketing acesse pedidos', async () => {
    const cookie = await loginAs('mkt@test.local');
    const res = await request(app).get('/api/orders').set('Cookie', cookie);
    expect(res.status).toBe(403);
  });

  it('impede que um atendente aplique desconto', async () => {
    const cookie = await loginAs('agent@test.local');
    const feijoada = await productByName('Feijoada');

    const customerRes = await request(app)
      .post('/api/customers')
      .set('Cookie', cookie)
      .send({ name: 'Cliente RBAC', phone: uniquePhone() });
    expect(customerRes.status).toBe(201);

    const res = await request(app)
      .post('/api/orders')
      .set('Cookie', cookie)
      .send({
        customerId: customerRes.body.id,
        items: [{ productId: feijoada.id, quantity: 1 }],
        discount: '10,00',
      });

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/desconto/i);
  });

  it('permite que um gerente aplique desconto', async () => {
    const cookie = await loginAs('admin@test.local');
    const feijoada = await productByName('Feijoada');

    const customerRes = await request(app)
      .post('/api/customers')
      .set('Cookie', cookie)
      .send({ name: 'Cliente Desconto', phone: uniquePhone() });

    const res = await request(app)
      .post('/api/orders')
      .set('Cookie', cookie)
      .send({
        customerId: customerRes.body.id,
        items: [{ productId: feijoada.id, quantity: 1 }],
        discount: '10,00',
      });

    expect(res.status).toBe(201);
    expect(res.body.discountCents).toBe(1000);
    expect(res.body.totalCents).toBe(2900);
  });

  it('valida o corpo da requisição com erro estruturado', async () => {
    const cookie = await loginAs('admin@test.local');
    const res = await request(app).post('/api/customers').set('Cookie', cookie).send({ name: 'x' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('validation_error');
    expect(Array.isArray(res.body.issues)).toBe(true);
  });

  it('encerra a sessão no logout', async () => {
    const cookie = await loginAs('admin@test.local');
    await request(app).post('/api/auth/logout').set('Cookie', cookie).expect(200);
    const res = await request(app).get('/api/customers').set('Cookie', cookie);
    expect(res.status).toBe(401);
  });

  it('faz a busca global por nome e por número de pedido', async () => {
    const cookie = await loginAs('admin@test.local');
    const feijoada = await productByName('Feijoada');

    const customerRes = await request(app)
      .post('/api/customers')
      .set('Cookie', cookie)
      .send({ name: 'Zebedeu Busca', phone: uniquePhone() });

    const orderRes = await request(app)
      .post('/api/orders')
      .set('Cookie', cookie)
      .send({ customerId: customerRes.body.id, items: [{ productId: feijoada.id, quantity: 1 }] });

    const byName = await request(app).get('/api/search?q=Zebedeu').set('Cookie', cookie);
    expect(byName.status).toBe(200);
    expect(byName.body.customers.length).toBeGreaterThan(0);

    const byNumber = await request(app).get(`/api/search?q=${orderRes.body.number}`).set('Cookie', cookie);
    expect(byNumber.body.orders.some((o: { number: number }) => o.number === orderRes.body.number)).toBe(true);
  });

  it('gera a pré-visualização do cupom pela API', async () => {
    const cookie = await loginAs('admin@test.local');
    const feijoada = await productByName('Feijoada');
    const customerRes = await request(app)
      .post('/api/customers')
      .set('Cookie', cookie)
      .send({ name: 'Cliente Preview', phone: uniquePhone() });
    const orderRes = await request(app)
      .post('/api/orders')
      .set('Cookie', cookie)
      .send({ customerId: customerRes.body.id, items: [{ productId: feijoada.id, quantity: 1, notes: 'SEM SAL' }] });

    const res = await request(app)
      .get(`/api/print/preview/${orderRes.body.id}?kind=PRODUCTION&width=MM58&sector=KITCHEN`)
      .set('Cookie', cookie);

    expect(res.status).toBe(200);
    expect(res.body.content).toContain('SEM SAL');
  });
});

describe('webhook do WhatsApp', () => {
  beforeAll(async () => {
    await prepareDatabase();
    app = createApp();
  });

  it('responde ao handshake apenas com o token correto', async () => {
    const ok = await request(app).get(
      '/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=verify-token-de-teste&hub.challenge=12345',
    );
    expect(ok.status).toBe(200);
    expect(ok.text).toBe('12345');

    const bad = await request(app).get(
      '/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=errado&hub.challenge=12345',
    );
    expect(bad.status).toBe(403);
  });

  it('aceita e processa um payload real da Meta', async () => {
    const phone = uniquePhone();
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: '1',
          changes: [
            {
              value: {
                messaging_product: 'whatsapp',
                contacts: [{ profile: { name: 'Cliente Webhook' }, wa_id: phone }],
                messages: [
                  {
                    from: phone,
                    id: `wamid.${Date.now()}`,
                    timestamp: String(Math.floor(Date.now() / 1000)),
                    type: 'text',
                    text: { body: 'qual o cardápio?' },
                  },
                ],
              },
              field: 'messages',
            },
          ],
        },
      ],
    };

    const res = await request(app).post('/webhooks/whatsapp').send(payload);
    expect(res.status).toBe(200);

    // Processing continues after the ack; give it a moment then verify.
    await new Promise((r) => setTimeout(r, 800));

    const cookie = await loginAs('admin@test.local');
    const conversations = await request(app).get('/api/conversations').set('Cookie', cookie);
    expect(conversations.body.some((c: { customerPhone: string }) => c.customerPhone === phone)).toBe(true);
  });
});

describe('API de integração ODIN', () => {
  beforeAll(async () => {
    await prepareDatabase();
    app = createApp();
  });

  it('rejeita requisição sem o token de integração', async () => {
    const res = await request(app).get('/api/v1/integration/health');
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('unauthorized');
  });

  it('rejeita um token de integração incorreto', async () => {
    const res = await request(app).get('/api/v1/integration/health').set('Authorization', 'Bearer token-errado');
    expect(res.status).toBe(401);
  });

  it('responde com o token correto e pagina por cursor', async () => {
    const ok = await request(app)
      .get('/api/v1/integration/health')
      .set('Authorization', 'Bearer token-integracao-teste');
    expect(ok.status).toBe(200);
    expect(ok.body.version).toBe('v1');

    const customers = await request(app)
      .get('/api/v1/integration/customers?limit=5')
      .set('Authorization', 'Bearer token-integracao-teste');
    expect(customers.status).toBe(200);
    expect(Array.isArray(customers.body.data)).toBe(true);
    expect(customers.body).toHaveProperty('nextCursor');
  });

  it('aplica idempotência no mapeamento de ids', async () => {
    const cookie = await loginAs('admin@test.local');
    const created = await request(app)
      .post('/api/customers')
      .set('Cookie', cookie)
      .send({ name: 'Cliente Idempotente', phone: uniquePhone() });

    const key = `idem-${Date.now()}`;
    const first = await request(app)
      .post('/api/v1/integration/mappings')
      .set('Authorization', 'Bearer token-integracao-teste')
      .set('Idempotency-Key', key)
      .send({ entity: 'customer', id: created.body.id, odinId: 'ODIN-123' });

    const replay = await request(app)
      .post('/api/v1/integration/mappings')
      .set('Authorization', 'Bearer token-integracao-teste')
      .set('Idempotency-Key', key)
      .send({ entity: 'customer', id: created.body.id, odinId: 'ODIN-OUTRO' });

    expect(first.status).toBe(200);
    expect(first.body.odinId).toBe('ODIN-123');
    // The replay must return the original response, not apply the new value.
    expect(replay.body).toEqual(first.body);
  });
});
