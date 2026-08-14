import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { eq } from 'drizzle-orm';
import { getDb } from '../src/server/db/client.js';
import { users } from '../src/server/db/schema.js';
import { createApp } from '../src/server/app.js';
import { prepareDatabase, TEST_PASSWORD } from './helpers.js';
import { hashPassword } from '../src/server/modules/auth/password.js';

let app: Express;

/**
 * Senha provisória do seed não pode operar o sistema "por descuido": até a troca,
 * a API inteira responde 428 e só a troca de senha fica acessível.
 */
describe('política de senha inicial', () => {
  beforeAll(async () => {
    await prepareDatabase();
    app = createApp();

    await getDb()
      .insert(users)
      .values({
        name: 'Usuário Provisório',
        email: 'provisorio@test.local',
        role: 'ADMIN',
        passwordHash: await hashPassword(TEST_PASSWORD),
        mustChangePassword: true,
      })
      .onConflictDoNothing();
  });

  async function loginProvisional(): Promise<{ cookie: string; body: any }> {
    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: 'provisorio@test.local', password: TEST_PASSWORD });
    expect(res.status).toBe(200);
    return { cookie: res.headers['set-cookie'][0], body: res.body };
  }

  it('login informa que a senha precisa ser trocada', async () => {
    const { body } = await loginProvisional();
    expect(body.mustChangePassword).toBe(true);
  });

  it('bloqueia a API inteira até a troca', async () => {
    const { cookie } = await loginProvisional();

    for (const path of ['/api/customers', '/api/orders', '/api/dashboard']) {
      const res = await request(app).get(path).set('Cookie', cookie);
      expect(res.status).toBe(428);
      expect(res.body.error).toBe('password_change_required');
    }
  });

  it('permite consultar a própria identidade mesmo bloqueado', async () => {
    const { cookie } = await loginProvisional();
    const res = await request(app).get('/api/auth/me').set('Cookie', cookie);
    expect(res.status).toBe(200);
  });

  it('recusa troca com senha atual errada', async () => {
    const { cookie } = await loginProvisional();
    const res = await request(app)
      .post('/api/auth/change-password')
      .set('Cookie', cookie)
      .send({ currentPassword: 'errada', newPassword: 'senhanova123' });

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/senha atual/i);
  });

  it('recusa nova senha igual à atual', async () => {
    const { cookie } = await loginProvisional();
    const res = await request(app)
      .post('/api/auth/change-password')
      .set('Cookie', cookie)
      .send({ currentPassword: TEST_PASSWORD, newPassword: TEST_PASSWORD });

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/diferente/i);
  });

  it('recusa senha curta', async () => {
    const { cookie } = await loginProvisional();
    const res = await request(app)
      .post('/api/auth/change-password')
      .set('Cookie', cookie)
      .send({ currentPassword: TEST_PASSWORD, newPassword: '123' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('validation_error');
  });

  it('após a troca, libera o sistema e a senha antiga deixa de valer', async () => {
    const { cookie } = await loginProvisional();
    const novaSenha = 'senha-forte-2026';

    const change = await request(app)
      .post('/api/auth/change-password')
      .set('Cookie', cookie)
      .send({ currentPassword: TEST_PASSWORD, newPassword: novaSenha });
    expect(change.status).toBe(200);

    // A sessão devolvida pela troca já opera normalmente.
    const renewed = change.headers['set-cookie'][0];
    const ok = await request(app).get('/api/customers').set('Cookie', renewed);
    expect(ok.status).toBe(200);

    // A senha antiga não autentica mais.
    const oldLogin = await request(app)
      .post('/api/auth/login')
      .send({ email: 'provisorio@test.local', password: TEST_PASSWORD });
    expect(oldLogin.status).toBe(401);

    // A nova autentica e não exige mais troca.
    const newLogin = await request(app)
      .post('/api/auth/login')
      .send({ email: 'provisorio@test.local', password: novaSenha });
    expect(newLogin.status).toBe(200);
    expect(newLogin.body.mustChangePassword).toBe(false);

    const [row] = await getDb().select().from(users).where(eq(users.email, 'provisorio@test.local'));
    expect(row.mustChangePassword).toBe(false);
    expect(row.passwordChangedAt).not.toBeNull();
  });

  it('usuário sem pendência opera normalmente', async () => {
    const login = await request(app)
      .post('/api/auth/login')
      .send({ email: 'admin@test.local', password: TEST_PASSWORD });
    const cookie = login.headers['set-cookie'][0];

    const res = await request(app).get('/api/customers').set('Cookie', cookie);
    expect(res.status).toBe(200);
  });
});
