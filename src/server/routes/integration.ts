import { Router } from 'express';
import { z } from 'zod';
import { eq, gt, sql } from 'drizzle-orm';
import { getDb } from '../db/client.js';
import { customers, idempotencyKeys, integrationEvents, orders, products } from '../db/schema.js';
import { env } from '../config/env.js';
import { ah, parseBody, parseQuery } from '../core/http.js';
import { logger } from '../core/logger.js';

/**
 * Versioned integration API, prepared for ODIN but deliberately not coupled to it (§41).
 *
 * Nothing here calls ODIN, and no feature of the product depends on this router
 * existing. What it does provide is the contract ODIN will need: stable UUIDs,
 * `external_id` mapping, timestamp-cursor pagination, an event outbox to drain,
 * and idempotent writes.
 */
export const integrationRouter: Router = Router();

/** Shared-secret auth — this is a machine-to-machine surface, not a user session. */
integrationRouter.use((req, res, next) => {
  if (!env.ODIN_API_TOKEN) {
    res.status(503).json({
      error: 'integration_disabled',
      message: 'Defina ODIN_API_TOKEN para habilitar a API de integração.',
    });
    return;
  }
  const header = req.get('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (token !== env.ODIN_API_TOKEN) {
    res.status(401).json({ error: 'unauthorized', message: 'Token de integração inválido.' });
    return;
  }
  next();
});

integrationRouter.get('/health', (_req, res) => {
  res.json({ ok: true, version: 'v1', app: env.APP_NAME, time: new Date().toISOString() });
});

const cursorQuery = z.object({
  since: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

/** Timestamp cursor: pass the last `updatedAt` you saw to resume without gaps. */
integrationRouter.get(
  '/customers',
  ah(async (req, res) => {
    const q = parseQuery(cursorQuery, req);
    const since = q.since ? new Date(q.since) : new Date(0);
    const rows = await getDb()
      .select({
        id: customers.id,
        externalId: customers.externalId,
        odinId: customers.odinId,
        name: customers.name,
        phone: customers.phone,
        email: customers.email,
        status: customers.status,
        ordersCount: customers.ordersCount,
        lifetimeValueCents: customers.lifetimeValueCents,
        createdAt: customers.createdAt,
        updatedAt: customers.updatedAt,
      })
      .from(customers)
      .where(gt(customers.updatedAt, since))
      .orderBy(customers.updatedAt)
      .limit(q.limit);

    res.json({ data: rows, nextCursor: rows.length ? rows[rows.length - 1].updatedAt.toISOString() : null });
  }),
);

integrationRouter.get(
  '/orders',
  ah(async (req, res) => {
    const q = parseQuery(cursorQuery, req);
    const since = q.since ? new Date(q.since) : new Date(0);
    const rows = await getDb()
      .select()
      .from(orders)
      .where(gt(orders.updatedAt, since))
      .orderBy(orders.updatedAt)
      .limit(q.limit);
    res.json({ data: rows, nextCursor: rows.length ? rows[rows.length - 1].updatedAt.toISOString() : null });
  }),
);

integrationRouter.get(
  '/products',
  ah(async (req, res) => {
    const q = parseQuery(cursorQuery, req);
    const since = q.since ? new Date(q.since) : new Date(0);
    const rows = await getDb()
      .select()
      .from(products)
      .where(gt(products.updatedAt, since))
      .orderBy(products.updatedAt)
      .limit(q.limit);
    res.json({ data: rows, nextCursor: rows.length ? rows[rows.length - 1].updatedAt.toISOString() : null });
  }),
);

/** The outbox ODIN will drain once its API exists. */
integrationRouter.get(
  '/events',
  ah(async (req, res) => {
    const q = parseQuery(z.object({ status: z.string().default('PENDING'), limit: z.coerce.number().default(100) }), req);
    const rows = await getDb()
      .select()
      .from(integrationEvents)
      .where(eq(integrationEvents.status, q.status))
      .orderBy(integrationEvents.createdAt)
      .limit(Math.min(q.limit, 500));
    res.json({ data: rows });
  }),
);

integrationRouter.post(
  '/events/ack',
  ah(async (req, res) => {
    const body = parseBody(z.object({ ids: z.array(z.string().uuid()).min(1).max(500) }), req);
    await getDb()
      .update(integrationEvents)
      .set({ status: 'DELIVERED', deliveredAt: new Date() })
      .where(sql`${integrationEvents.id} = ANY(${body.ids})`);
    res.json({ ok: true, acknowledged: body.ids.length });
  }),
);

/**
 * Idempotent id mapping. ODIN calls this to stamp its own identifiers onto our
 * records; replaying the same Idempotency-Key returns the original response
 * rather than applying the change twice.
 */
integrationRouter.post(
  '/mappings',
  ah(async (req, res) => {
    const key = req.get('idempotency-key');
    const db = getDb();

    if (key) {
      const [existing] = await db.select().from(idempotencyKeys).where(eq(idempotencyKeys.key, key)).limit(1);
      if (existing) {
        res.json(existing.responseBody);
        return;
      }
    }

    const body = parseBody(
      z.object({
        entity: z.enum(['customer', 'order', 'product']),
        id: z.string().uuid(),
        odinId: z.string().min(1),
      }),
      req,
    );

    const table = body.entity === 'customer' ? customers : body.entity === 'order' ? orders : products;
    await db.update(table).set({ odinId: body.odinId, updatedAt: new Date() }).where(eq(table.id, body.id));

    const response = { ok: true, entity: body.entity, id: body.id, odinId: body.odinId };

    if (key) {
      await db
        .insert(idempotencyKeys)
        .values({ key, scope: 'integration.mappings', responseBody: response })
        .onConflictDoNothing({ target: idempotencyKeys.key });
    }

    logger.info({ entity: body.entity, id: body.id }, 'mapeamento de integração registrado');
    res.json(response);
  }),
);
