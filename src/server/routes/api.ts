import { Router } from 'express';
import { z } from 'zod';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { getDb } from '../db/client.js';
import {
  addresses,
  auditLog,
  automations,
  campaignRecipients,
  campaigns,
  categories,
  companies,
  customers,
  comboItems,
  modifiers,
  opportunities,
  orders,
  pipelineStages,
  printers,
  products,
  quotes,
  quoteItems,
} from '../db/schema.js';
import { ah, param, parseBody, parseQuery } from '../core/http.js';
import { actorFromRequest, audit } from '../core/audit.js';
import { badRequest, notFound } from '../core/errors.js';
import { env } from '../config/env.js';
import { requireAuth, requirePasswordChanged, requirePermission } from '../modules/auth/middleware.js';
import { ORDER_STATUSES, PAPER_WIDTHS, RECEIPT_KINDS, normalizePhone, parseCents } from '../../shared/domain.js';
import {
  getMessages,
  listConversations,
  markRead,
  sendAndRecord,
  setMode,
} from '../modules/conversations/service.js';
import { handleInbound } from '../modules/whatsapp/inbound.js';
import { createOrder, getOrder, listOrders, updateOrderStatus } from '../modules/orders/service.js';
import { listCategories, listProducts } from '../modules/catalog/service.js';
import { priceLines } from '../modules/catalog/pricing.js';
import { computeScores, nextBestOffers, recalculateAll, recalculateCustomer } from '../modules/intelligence/scoring.js';
import {
  cancelJob,
  claimJobs,
  getJob,
  listPrintQueue,
  markFailed,
  markPrinted,
  previewReceipt,
  queueOrderPrints,
  queuePrintJob,
  retryJob,
} from '../modules/printing/service.js';
import { cancelFollowup, completeFollowup, createFollowup, listFollowups } from '../modules/followups/service.js';
import { runAutomations } from '../modules/automations/engine.js';
import { buildSegment, sendCampaign } from '../modules/marketing/service.js';
import {
  dispatchCampaignBatch,
  materializeAudience,
  scheduleCampaign,
  setCampaignStatus,
} from '../modules/marketing/scheduler.js';
import { describeConditions, resolveAudience, segmentDefinitionSchema } from '../modules/marketing/segments.js';
import { dashboardSummary, revenueReport, salesSeries } from '../modules/reports/service.js';
import { resolveProviderName } from '../modules/ai/provider.js';
import { getMediaAsset, readMediaFile } from '../modules/media/service.js';

export const apiRouter: Router = Router();

apiRouter.use(requireAuth);
apiRouter.use(requirePasswordChanged);

const uuid = z.string().uuid();

/* ----------------------------------------------------------------- dashboard */

apiRouter.get(
  '/dashboard',
  requirePermission('dashboard:read'),
  ah(async (req, res) => {
    const days = Number(req.query.days ?? 30);
    res.json(await dashboardSummary(Number.isFinite(days) ? days : 30));
  }),
);

apiRouter.get(
  '/dashboard/series',
  requirePermission('dashboard:read'),
  ah(async (req, res) => {
    const days = Number(req.query.days ?? 14);
    res.json(await salesSeries(Number.isFinite(days) ? days : 14));
  }),
);

/* ---------------------------------------------------------------- customers */

apiRouter.get(
  '/customers',
  requirePermission('customer:read'),
  ah(async (req, res) => {
    const search = String(req.query.search ?? '').trim().toLowerCase();
    const db = getDb();
    const rows = await db
      .select({
        id: customers.id,
        name: customers.name,
        phone: customers.phone,
        email: customers.email,
        status: customers.status,
        tags: customers.tags,
        companyName: companies.name,
        ordersCount: customers.ordersCount,
        lifetimeValueCents: customers.lifetimeValueCents,
        leadScore: customers.leadScore,
        churnScore: customers.churnScore,
        lastOrderAt: customers.lastOrderAt,
        lastContactAt: customers.lastContactAt,
        isDemo: customers.isDemo,
      })
      .from(customers)
      .leftJoin(companies, eq(companies.id, customers.companyId))
      .where(
        search
          ? sql`lower(${customers.name}) LIKE ${`%${search}%`} OR ${customers.phone} LIKE ${`%${search}%`}`
          : undefined,
      )
      .orderBy(desc(customers.updatedAt))
      .limit(300);
    res.json(rows);
  }),
);

const customerSchema = z.object({
  name: z.string().min(2),
  phone: z.string().min(8),
  email: z.string().email().optional().or(z.literal('')),
  companyName: z.string().optional(),
  tags: z.array(z.string()).optional(),
  notes: z.string().optional(),
});

apiRouter.post(
  '/customers',
  requirePermission('customer:write'),
  ah(async (req, res) => {
    const body = parseBody(customerSchema, req);
    const db = getDb();
    const phone = normalizePhone(body.phone);

    const [dup] = await db.select({ id: customers.id }).from(customers).where(eq(customers.phone, phone)).limit(1);
    if (dup) throw badRequest('Já existe um cliente com este telefone.');

    let companyId: string | null = null;
    if (body.companyName?.trim()) {
      const [company] = await db.insert(companies).values({ name: body.companyName.trim() }).returning({ id: companies.id });
      companyId = company.id;
    }

    const [created] = await db
      .insert(customers)
      .values({
        name: body.name,
        phone,
        email: body.email || null,
        companyId,
        tags: body.tags ?? [],
        notes: body.notes ?? '',
        source: 'MANUAL',
      })
      .returning();

    await audit(actorFromRequest(req), 'CREATE', 'customer', created.id, { name: body.name }, req.ip);
    res.status(201).json(created);
  }),
);

apiRouter.get(
  '/customers/:id',
  requirePermission('customer:read'),
  ah(async (req, res) => {
    const id = uuid.parse(param(req, 'id'));
    const db = getDb();

    const [customer] = await db
      .select({ customer: customers, companyName: companies.name })
      .from(customers)
      .leftJoin(companies, eq(companies.id, customers.companyId))
      .where(eq(customers.id, id))
      .limit(1);
    if (!customer) throw notFound('Cliente não encontrado.');

    const [customerOrders, customerOpportunities, customerAddresses, scores, offers] = await Promise.all([
      listOrders({ customerId: id, limit: 30 }),
      db.select().from(opportunities).where(eq(opportunities.customerId, id)).orderBy(desc(opportunities.updatedAt)),
      db.select().from(addresses).where(eq(addresses.customerId, id)),
      computeScores(id),
      nextBestOffers(id, 4),
    ]);

    const [stats] = await db
      .select({
        avgTicket: sql<number>`COALESCE(AVG(${orders.totalCents}) FILTER (WHERE ${orders.status} <> 'CANCELLED'), 0)::int`,
        firstOrderAt: sql<Date | null>`MIN(${orders.createdAt})`,
      })
      .from(orders)
      .where(eq(orders.customerId, id));

    const favourites = await db
      .select({
        name: sql<string>`oi.name`,
        qty: sql<number>`SUM(oi.quantity)::int`,
      })
      .from(sql`order_items oi`)
      .innerJoin(orders, sql`${orders.id} = oi.order_id`)
      .where(and(eq(orders.customerId, id), sql`${orders.status} <> 'CANCELLED'`))
      .groupBy(sql`oi.name`)
      .orderBy(desc(sql`SUM(oi.quantity)`))
      .limit(5);

    res.json({
      ...customer.customer,
      companyName: customer.companyName,
      orders: customerOrders,
      opportunities: customerOpportunities,
      addresses: customerAddresses,
      scores,
      nextBestOffers: offers,
      avgTicketCents: stats?.avgTicket ?? 0,
      favourites,
    });
  }),
);

apiRouter.patch(
  '/customers/:id',
  requirePermission('customer:write'),
  ah(async (req, res) => {
    const id = uuid.parse(param(req, 'id'));
    const body = parseBody(
      z.object({
        name: z.string().min(2).optional(),
        email: z.string().email().optional().or(z.literal('')),
        notes: z.string().optional(),
        status: z.string().optional(),
        tags: z.array(z.string()).optional(),
        marketingOptIn: z.boolean().optional(),
      }),
      req,
    );

    const patch: Record<string, unknown> = { updatedAt: new Date() };
    if (body.name !== undefined) patch.name = body.name;
    if (body.email !== undefined) patch.email = body.email || null;
    if (body.notes !== undefined) patch.notes = body.notes;
    if (body.status !== undefined) patch.status = body.status;
    if (body.tags !== undefined) patch.tags = body.tags;
    if (body.marketingOptIn !== undefined) patch.marketingOptIn = body.marketingOptIn;

    await getDb().update(customers).set(patch).where(eq(customers.id, id));
    await audit(actorFromRequest(req), 'UPDATE', 'customer', id, { fields: Object.keys(body) }, req.ip);
    res.json({ ok: true });
  }),
);

apiRouter.get(
  '/customers/:id/next-best-offers',
  requirePermission('customer:read'),
  ah(async (req, res) => res.json(await nextBestOffers(uuid.parse(param(req, 'id')), 5))),
);

/* ------------------------------------------------------------- conversations */

apiRouter.get(
  '/conversations',
  requirePermission('conversation:read'),
  ah(async (req, res) => {
    const q = parseQuery(
      z.object({
        status: z.string().optional(),
        mode: z.string().optional(),
        unread: z.string().optional(),
        search: z.string().optional(),
      }),
      req,
    );
    res.json(
      await listConversations({
        status: q.status,
        mode: q.mode,
        unreadOnly: q.unread === 'true',
        search: q.search,
      }),
    );
  }),
);

apiRouter.get(
  '/conversations/:id/messages',
  requirePermission('conversation:read'),
  ah(async (req, res) => {
    const id = uuid.parse(param(req, 'id'));
    await markRead(id);
    res.json(await getMessages(id));
  }),
);

apiRouter.patch(
  '/conversations/:id/mode',
  requirePermission('conversation:takeover'),
  ah(async (req, res) => {
    const id = uuid.parse(param(req, 'id'));
    const body = parseBody(z.object({ mode: z.enum(['AI', 'HUMAN']) }), req);
    await setMode(id, body.mode, actorFromRequest(req));
    res.json({ ok: true, mode: body.mode });
  }),
);

apiRouter.post(
  '/conversations/:id/send',
  requirePermission('conversation:write'),
  ah(async (req, res) => {
    const id = uuid.parse(param(req, 'id'));
    const body = parseBody(z.object({ body: z.string().min(1).max(4000) }), req);
    const db = getDb();

    const [conv] = await db
      .select({ customerId: sql<string>`c.customer_id` })
      .from(sql`conversations c`)
      .where(sql`c.id = ${id}`)
      .limit(1);
    if (!conv) throw notFound('Conversa não encontrada.');

    const result = await sendAndRecord(
      id,
      conv.customerId,
      { type: 'text', body: body.body },
      { type: 'USER', id: req.user!.id },
    );
    res.json(result);
  }),
);

/** Inbox simulator — drives the exact same pipeline as the real webhook. */
apiRouter.post(
  '/conversations/simulate-inbound',
  requirePermission('conversation:write'),
  ah(async (req, res) => {
    const body = parseBody(
      z.object({ phone: z.string().min(8), name: z.string().optional(), text: z.string().min(1) }),
      req,
    );
    res.json(await handleInbound(body));
  }),
);

/* --------------------------------------------------------------------- mídias */

apiRouter.get(
  '/media/:id',
  requirePermission('conversation:read'),
  ah(async (req, res) => {
    const id = uuid.parse(param(req, 'id'));
    const file = await readMediaFile(id);

    // Content-Disposition com nome já sanitizado; nunca o nome cru do remetente.
    res.setHeader('Content-Type', file.mimeType);
    res.setHeader('Content-Length', String(file.buffer.length));
    res.setHeader('Content-Disposition', `inline; filename="${file.filename.replace(/"/g, '')}"`);
    // Impede que um arquivo enviado por terceiros seja interpretado como script.
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.send(file.buffer);
  }),
);

apiRouter.get(
  '/media/:id/info',
  requirePermission('conversation:read'),
  ah(async (req, res) => {
    const asset = await getMediaAsset(uuid.parse(param(req, 'id')));
    res.json({
      id: asset.id,
      kind: asset.kind,
      mimeType: asset.mimeType,
      sizeBytes: asset.sizeBytes,
      durationSeconds: asset.durationSeconds,
      originalFilename: asset.originalFilename,
      isDemo: asset.isDemo,
      createdAt: asset.createdAt,
    });
  }),
);

/* -------------------------------------------------------------------- catalog */

apiRouter.get(
  '/catalog/products',
  requirePermission('catalog:read'),
  ah(async (_req, res) => res.json(await listProducts())),
);

apiRouter.get(
  '/catalog/categories',
  requirePermission('catalog:read'),
  ah(async (_req, res) => res.json(await listCategories())),
);

const productSchema = z.object({
  name: z.string().min(2),
  description: z.string().optional(),
  price: z.union([z.string(), z.number()]),
  categoryId: z.string().uuid().nullable().optional(),
  productionSector: z.enum(['KITCHEN', 'GRILL', 'BAR', 'CASHIER', 'DISPATCH']).optional(),
  available: z.boolean().optional(),
  active: z.boolean().optional(),
});

apiRouter.post(
  '/catalog/products',
  requirePermission('catalog:write'),
  ah(async (req, res) => {
    const body = parseBody(productSchema, req);
    const [created] = await getDb()
      .insert(products)
      .values({
        name: body.name,
        description: body.description ?? '',
        priceCents: parseCents(body.price),
        categoryId: body.categoryId ?? null,
        productionSector: body.productionSector ?? 'KITCHEN',
        available: body.available ?? true,
        active: body.active ?? true,
      })
      .returning();
    await audit(actorFromRequest(req), 'CREATE', 'product', created.id, { name: body.name }, req.ip);
    res.status(201).json(created);
  }),
);

apiRouter.patch(
  '/catalog/products/:id',
  requirePermission('catalog:write'),
  ah(async (req, res) => {
    const id = uuid.parse(param(req, 'id'));
    const body = parseBody(productSchema.partial(), req);
    const patch: Record<string, unknown> = { updatedAt: new Date() };
    if (body.name !== undefined) patch.name = body.name;
    if (body.description !== undefined) patch.description = body.description;
    if (body.price !== undefined) patch.priceCents = parseCents(body.price);
    if (body.categoryId !== undefined) patch.categoryId = body.categoryId;
    if (body.productionSector !== undefined) patch.productionSector = body.productionSector;
    if (body.available !== undefined) patch.available = body.available;
    if (body.active !== undefined) patch.active = body.active;

    await getDb().update(products).set(patch).where(eq(products.id, id));
    await audit(actorFromRequest(req), 'UPDATE', 'product', id, { fields: Object.keys(body) }, req.ip);
    res.json({ ok: true });
  }),
);

apiRouter.post(
  '/catalog/categories',
  requirePermission('catalog:write'),
  ah(async (req, res) => {
    const body = parseBody(z.object({ name: z.string().min(2), sortOrder: z.number().int().optional() }), req);
    const [created] = await getDb()
      .insert(categories)
      .values({ name: body.name, sortOrder: body.sortOrder ?? 0 })
      .returning();
    res.status(201).json(created);
  }),
);

apiRouter.post(
  '/catalog/products/:id/modifiers',
  requirePermission('catalog:write'),
  ah(async (req, res) => {
    const id = uuid.parse(param(req, 'id'));
    const body = parseBody(
      z.object({ name: z.string().min(1), price: z.union([z.string(), z.number()]), groupName: z.string().optional() }),
      req,
    );
    const [created] = await getDb()
      .insert(modifiers)
      .values({
        productId: id,
        name: body.name,
        priceCents: parseCents(body.price),
        groupName: body.groupName ?? 'Adicionais',
      })
      .returning();
    res.status(201).json(created);
  }),
);

/** Cria/atualiza um grupo de opções (variante obrigatória ou adicional). */
apiRouter.post(
  '/catalog/products/:id/options',
  requirePermission('catalog:write'),
  ah(async (req, res) => {
    const productId = uuid.parse(param(req, 'id'));
    const body = parseBody(
      z.object({
        groupKey: z.string().min(1).max(40),
        groupName: z.string().min(1).max(60),
        kind: z.enum(['VARIANT', 'ADDON']),
        isRequired: z.boolean().default(false),
        maxSelect: z.number().int().min(0).max(20).default(0),
        options: z
          .array(z.object({ name: z.string().min(1), price: z.union([z.string(), z.number()]) }))
          .min(1)
          .max(30),
      }),
      req,
    );

    const db = getDb();
    // Substitui o grupo inteiro: evita opções órfãs de uma edição parcial.
    await db
      .delete(modifiers)
      .where(and(eq(modifiers.productId, productId), eq(modifiers.groupKey, body.groupKey)));

    const created = await db
      .insert(modifiers)
      .values(
        body.options.map((option, index) => ({
          productId,
          groupKey: body.groupKey,
          groupName: body.groupName,
          name: option.name,
          priceCents: parseCents(option.price),
          kind: body.kind,
          isRequired: body.isRequired,
          minSelect: body.isRequired ? 1 : 0,
          maxSelect: body.kind === 'VARIANT' ? 1 : body.maxSelect,
          sortOrder: index,
        })),
      )
      .returning();

    await audit(actorFromRequest(req), 'UPDATE', 'product_options', productId, { groupKey: body.groupKey }, req.ip);
    res.status(201).json(created);
  }),
);

apiRouter.delete(
  '/catalog/products/:id/options/:groupKey',
  requirePermission('catalog:write'),
  ah(async (req, res) => {
    const productId = uuid.parse(param(req, 'id'));
    await getDb()
      .delete(modifiers)
      .where(and(eq(modifiers.productId, productId), eq(modifiers.groupKey, param(req, 'groupKey'))));
    res.json({ ok: true });
  }),
);

/** Define os componentes de um combo. */
apiRouter.put(
  '/catalog/products/:id/combo',
  requirePermission('catalog:write'),
  ah(async (req, res) => {
    const comboId = uuid.parse(param(req, 'id'));
    const body = parseBody(
      z.object({
        items: z
          .array(z.object({ productId: z.string().uuid(), quantity: z.number().int().min(1).max(20) }))
          .min(1)
          .max(20),
      }),
      req,
    );

    if (body.items.some((i) => i.productId === comboId)) {
      throw badRequest('Um combo não pode conter ele mesmo.');
    }

    const db = getDb();
    const components = await db
      .select({ id: products.id, kind: products.kind })
      .from(products)
      .where(inArray(products.id, body.items.map((i) => i.productId)));

    if (components.length !== new Set(body.items.map((i) => i.productId)).size) {
      throw badRequest('Um dos produtos do combo não existe.');
    }
    // Combo de combo cria recursão na expansão da via de produção.
    if (components.some((c) => c.kind === 'COMBO')) {
      throw badRequest('Um combo não pode conter outro combo.');
    }

    await db.update(products).set({ kind: 'COMBO', updatedAt: new Date() }).where(eq(products.id, comboId));
    await db.delete(comboItems).where(eq(comboItems.comboId, comboId));
    await db.insert(comboItems).values(
      body.items.map((item, index) => ({
        comboId,
        productId: item.productId,
        quantity: item.quantity,
        sortOrder: index,
      })),
    );

    await audit(actorFromRequest(req), 'UPDATE', 'combo', comboId, { items: body.items.length }, req.ip);
    res.json({ ok: true });
  }),
);

/** Simula o preço de uma montagem sem criar pedido — usado pela interface. */
apiRouter.post(
  '/catalog/price-preview',
  requirePermission('catalog:read'),
  ah(async (req, res) => {
    const body = parseBody(
      z.object({
        items: z
          .array(
            z.object({
              productId: z.string().uuid(),
              quantity: z.number().int().min(1),
              modifierIds: z.array(z.string().uuid()).optional(),
            }),
          )
          .min(1),
      }),
      req,
    );
    res.json(await priceLines(body.items));
  }),
);

/* --------------------------------------------------------------------- orders */

apiRouter.get(
  '/orders',
  requirePermission('order:read'),
  ah(async (req, res) => {
    const q = parseQuery(z.object({ status: z.string().optional(), customerId: z.string().uuid().optional() }), req);
    res.json(await listOrders({ status: q.status, customerId: q.customerId, limit: 200 }));
  }),
);

apiRouter.get(
  '/orders/:id',
  requirePermission('order:read'),
  ah(async (req, res) => res.json(await getOrder(uuid.parse(param(req, 'id'))))),
);

const orderSchema = z.object({
  customerId: z.string().uuid(),
  items: z
    .array(
      z.object({
        productId: z.string().uuid().optional(),
        name: z.string().optional(),
        quantity: z.number().int().min(1),
        notes: z.string().optional(),
        modifierIds: z.array(z.string().uuid()).optional(),
        unitPrice: z.union([z.string(), z.number()]).optional(),
      }),
    )
    .min(1),
  status: z.enum(ORDER_STATUSES).optional(),
  paymentMethod: z.string().optional(),
  changeFor: z.union([z.string(), z.number()]).optional(),
  deliveryAddress: z.string().optional(),
  notes: z.string().optional(),
  discount: z.union([z.string(), z.number()]).optional(),
  fee: z.union([z.string(), z.number()]).optional(),
  autoPrint: z.boolean().optional(),
});

apiRouter.post(
  '/orders',
  requirePermission('order:write'),
  ah(async (req, res) => {
    const body = parseBody(orderSchema, req);
    const discountCents = parseCents(body.discount ?? 0);

    // Discounts and manual prices are a separate permission from creating orders.
    const mayDiscount = req.user!.role === 'ADMIN' || req.user!.role === 'MANAGER';
    if ((discountCents > 0 || body.items.some((i) => i.unitPrice !== undefined)) && !mayDiscount) {
      throw badRequest('Seu perfil não permite aplicar desconto ou alterar preço.');
    }

    const order = await createOrder(
      {
        customerId: body.customerId,
        items: body.items.map((i) => ({
          productId: i.productId ?? null,
          name: i.name,
          quantity: i.quantity,
          notes: i.notes ?? null,
          modifierIds: i.modifierIds ?? [],
          ...(i.unitPrice !== undefined ? { unitPriceCents: parseCents(i.unitPrice) } : {}),
        })),
        channel: 'MANUAL',
        status: body.status ?? 'CONFIRMED',
        paymentMethod: body.paymentMethod ?? null,
        changeForCents: body.changeFor !== undefined ? parseCents(body.changeFor) : null,
        deliveryAddress: body.deliveryAddress ?? null,
        notes: body.notes ?? '',
        discountCents,
        feeCents: parseCents(body.fee ?? 0),
        autoPrint: body.autoPrint ?? true,
        allowPriceOverride: mayDiscount,
      },
      actorFromRequest(req),
    );

    res.status(201).json(order);
  }),
);

apiRouter.patch(
  '/orders/:id/status',
  requirePermission('order:write'),
  ah(async (req, res) => {
    const id = uuid.parse(param(req, 'id'));
    const body = parseBody(z.object({ status: z.enum(ORDER_STATUSES), note: z.string().optional() }), req);

    if (body.status === 'CANCELLED' && !['ADMIN', 'MANAGER'].includes(req.user!.role)) {
      throw badRequest('Seu perfil não permite cancelar pedidos.');
    }

    await updateOrderStatus(id, body.status, actorFromRequest(req), body.note);
    res.json({ ok: true });
  }),
);

/* -------------------------------------------------------------------- printing */

apiRouter.get(
  '/print/jobs',
  requirePermission('print:read'),
  ah(async (req, res) => {
    const q = parseQuery(z.object({ status: z.string().optional(), orderId: z.string().uuid().optional() }), req);
    res.json(await listPrintQueue(q));
  }),
);

apiRouter.get(
  '/print/jobs/:id',
  requirePermission('print:read'),
  ah(async (req, res) => res.json(await getJob(uuid.parse(param(req, 'id'))))),
);

apiRouter.get(
  '/print/preview/:orderId',
  requirePermission('print:read'),
  ah(async (req, res) => {
    const orderId = uuid.parse(param(req, 'orderId'));
    const q = parseQuery(
      z.object({
        kind: z.enum(RECEIPT_KINDS).default('CUSTOMER'),
        width: z.enum(PAPER_WIDTHS).default(env.PRINT_DEFAULT_WIDTH),
        sector: z.string().optional(),
      }),
      req,
    );
    const content = await previewReceipt(orderId, q.kind, q.width, (q.sector as any) ?? null);
    res.json({ content, kind: q.kind, width: q.width, sector: q.sector ?? null });
  }),
);

apiRouter.post(
  '/print/orders/:orderId',
  requirePermission('print:execute'),
  ah(async (req, res) => {
    const orderId = uuid.parse(param(req, 'orderId'));
    const body = parseBody(
      z.object({
        kind: z.enum(RECEIPT_KINDS).optional(),
        width: z.enum(PAPER_WIDTHS).optional(),
        sector: z.string().optional(),
        printerId: z.string().uuid().optional(),
        copies: z.number().int().min(1).max(5).optional(),
        reprint: z.boolean().optional(),
      }),
      req,
    );

    const isReprint = body.reprint ?? false;
    if (isReprint && !['ADMIN', 'MANAGER', 'SALES'].includes(req.user!.role)) {
      throw badRequest('Seu perfil não permite reimpressão.');
    }

    // A manual request is always its own job (dedupeKey null) so it is never
    // swallowed by the automatic one.
    if (body.kind) {
      const job = await queuePrintJob(orderId, {
        kind: body.kind,
        sector: (body.sector as any) ?? null,
        width: body.width,
        printerId: body.printerId ?? null,
        copies: body.copies,
        isReprint,
        dedupeKey: null,
        actor: actorFromRequest(req),
      });
      res.status(201).json({ jobs: [job] });
      return;
    }

    const jobs = await queueOrderPrints(orderId, actorFromRequest(req), { isReprint: true });
    res.status(201).json({ jobs });
  }),
);

apiRouter.post(
  '/print/jobs/:id/retry',
  requirePermission('print:execute'),
  ah(async (req, res) => {
    await retryJob(uuid.parse(param(req, 'id')), actorFromRequest(req));
    res.json({ ok: true });
  }),
);

apiRouter.post(
  '/print/jobs/:id/cancel',
  requirePermission('print:execute'),
  ah(async (req, res) => {
    await cancelJob(uuid.parse(param(req, 'id')), actorFromRequest(req));
    res.json({ ok: true });
  }),
);

apiRouter.get(
  '/print/printers',
  requirePermission('print:read'),
  ah(async (_req, res) => res.json(await getDb().select().from(printers).orderBy(printers.name))),
);

apiRouter.post(
  '/print/printers',
  requirePermission('printer:write'),
  ah(async (req, res) => {
    const body = parseBody(
      z.object({
        name: z.string().min(2),
        station: z.string().min(1),
        transport: z.enum(['DEMO', 'BRIDGE', 'BROWSER']),
        paperWidth: z.enum(PAPER_WIDTHS),
        sectors: z.array(z.string()).optional(),
        receiptKinds: z.array(z.string()).optional(),
        autoPrint: z.boolean().optional(),
      }),
      req,
    );
    const [created] = await getDb()
      .insert(printers)
      .values({
        name: body.name,
        station: body.station,
        transport: body.transport,
        paperWidth: body.paperWidth,
        sectors: body.sectors ?? [],
        receiptKinds: body.receiptKinds ?? ['CUSTOMER'],
        autoPrint: body.autoPrint ?? true,
      })
      .returning();
    await audit(actorFromRequest(req), 'CREATE', 'printer', created.id, { name: body.name }, req.ip);
    res.status(201).json(created);
  }),
);

/* ------------------------------------------------------------------- pipeline */

apiRouter.get(
  '/pipeline/stages',
  requirePermission('opportunity:read'),
  ah(async (_req, res) =>
    res.json(await getDb().select().from(pipelineStages).where(eq(pipelineStages.active, true)).orderBy(pipelineStages.sortOrder)),
  ),
);

apiRouter.get(
  '/pipeline/opportunities',
  requirePermission('opportunity:read'),
  ah(async (_req, res) => {
    const rows = await getDb()
      .select({
        id: opportunities.id,
        title: opportunities.title,
        stageKey: opportunities.stageKey,
        valueCents: opportunities.valueCents,
        probability: opportunities.probability,
        expectedCloseAt: opportunities.expectedCloseAt,
        sortOrder: opportunities.sortOrder,
        customerId: opportunities.customerId,
        customerName: customers.name,
        companyName: companies.name,
        updatedAt: opportunities.updatedAt,
      })
      .from(opportunities)
      .innerJoin(customers, eq(customers.id, opportunities.customerId))
      .leftJoin(companies, eq(companies.id, opportunities.companyId))
      .orderBy(opportunities.sortOrder, desc(opportunities.updatedAt));
    res.json(rows);
  }),
);

apiRouter.post(
  '/pipeline/opportunities',
  requirePermission('opportunity:write'),
  ah(async (req, res) => {
    const body = parseBody(
      z.object({
        customerId: z.string().uuid(),
        title: z.string().min(3),
        value: z.union([z.string(), z.number()]).optional(),
        stageKey: z.string().optional(),
        expectedCloseAt: z.string().optional(),
        notes: z.string().optional(),
      }),
      req,
    );
    const [created] = await getDb()
      .insert(opportunities)
      .values({
        customerId: body.customerId,
        title: body.title,
        valueCents: parseCents(body.value ?? 0),
        stageKey: body.stageKey ?? 'NEW_LEAD',
        expectedCloseAt: body.expectedCloseAt ? new Date(body.expectedCloseAt) : null,
        notes: body.notes ?? '',
        ownerId: req.user!.id,
        source: 'MANUAL',
      })
      .returning();
    await audit(actorFromRequest(req), 'CREATE', 'opportunity', created.id, { title: body.title }, req.ip);
    res.status(201).json(created);
  }),
);

apiRouter.patch(
  '/pipeline/opportunities/:id',
  requirePermission('opportunity:write'),
  ah(async (req, res) => {
    const id = uuid.parse(param(req, 'id'));
    const body = parseBody(
      z.object({
        stageKey: z.string().optional(),
        value: z.union([z.string(), z.number()]).optional(),
        probability: z.number().int().min(0).max(100).optional(),
        title: z.string().optional(),
        lostReason: z.string().optional(),
        sortOrder: z.number().int().optional(),
      }),
      req,
    );

    const db = getDb();
    const patch: Record<string, unknown> = { updatedAt: new Date() };
    if (body.title !== undefined) patch.title = body.title;
    if (body.value !== undefined) patch.valueCents = parseCents(body.value);
    if (body.probability !== undefined) patch.probability = body.probability;
    if (body.sortOrder !== undefined) patch.sortOrder = body.sortOrder;
    if (body.lostReason !== undefined) patch.lostReason = body.lostReason;

    if (body.stageKey !== undefined) {
      patch.stageKey = body.stageKey;
      const [stage] = await db.select().from(pipelineStages).where(eq(pipelineStages.key, body.stageKey)).limit(1);
      if (!stage) throw badRequest('Etapa inválida.');
      if (body.probability === undefined) patch.probability = stage.defaultProbability;
      patch.closedAt = stage.isWon || stage.isLost ? new Date() : null;
    }

    await db.update(opportunities).set(patch).where(eq(opportunities.id, id));
    await audit(actorFromRequest(req), 'UPDATE', 'opportunity', id, { fields: Object.keys(body) }, req.ip);
    res.json({ ok: true });
  }),
);

/* --------------------------------------------------------------------- quotes */

apiRouter.get(
  '/quotes',
  requirePermission('quote:read'),
  ah(async (_req, res) => {
    const rows = await getDb()
      .select({
        id: quotes.id,
        number: quotes.number,
        status: quotes.status,
        totalCents: quotes.totalCents,
        validUntil: quotes.validUntil,
        createdAt: quotes.createdAt,
        convertedOrderId: quotes.convertedOrderId,
        customerId: quotes.customerId,
        customerName: customers.name,
      })
      .from(quotes)
      .innerJoin(customers, eq(customers.id, quotes.customerId))
      .orderBy(desc(quotes.createdAt))
      .limit(200);
    res.json(rows);
  }),
);

apiRouter.get(
  '/quotes/:id',
  requirePermission('quote:read'),
  ah(async (req, res) => {
    const id = uuid.parse(param(req, 'id'));
    const db = getDb();
    const [quote] = await db
      .select({ quote: quotes, customerName: customers.name })
      .from(quotes)
      .innerJoin(customers, eq(customers.id, quotes.customerId))
      .where(eq(quotes.id, id))
      .limit(1);
    if (!quote) throw notFound('Orçamento não encontrado.');
    const items = await db.select().from(quoteItems).where(eq(quoteItems.quoteId, id)).orderBy(quoteItems.sortOrder);
    res.json({ ...quote.quote, customerName: quote.customerName, items });
  }),
);

apiRouter.post(
  '/quotes',
  requirePermission('quote:write'),
  ah(async (req, res) => {
    const body = parseBody(
      z.object({
        customerId: z.string().uuid(),
        items: z.array(z.object({ productId: z.string().uuid(), quantity: z.number().int().min(1) })).min(1),
        validDays: z.number().int().min(1).max(180).optional(),
        notes: z.string().optional(),
      }),
      req,
    );

    const db = getDb();
    const catalog = await listProducts({ onlySellable: true });
    const byId = new Map(catalog.map((p) => [p.id, p]));

    let subtotal = 0;
    const resolved = body.items.map((i) => {
      const p = byId.get(i.productId);
      if (!p) throw badRequest(`Produto ${i.productId} indisponível.`);
      const total = p.priceCents * i.quantity;
      subtotal += total;
      return { p, quantity: i.quantity, total };
    });

    const rows = await db.execute(
      sql`INSERT INTO counters (key, value) VALUES ('quote_number', 1)
          ON CONFLICT (key) DO UPDATE SET value = counters.value + 1 RETURNING value`,
    );
    const number = ((rows as unknown as { rows?: { value: number }[] }).rows ?? [])[0]?.value ?? 1;

    const [quote] = await db
      .insert(quotes)
      .values({
        number,
        customerId: body.customerId,
        subtotalCents: subtotal,
        totalCents: subtotal,
        notes: body.notes ?? '',
        validUntil: new Date(Date.now() + (body.validDays ?? 7) * 86_400_000),
        createdById: req.user!.id,
      })
      .returning();

    for (const [index, r] of resolved.entries()) {
      await db.insert(quoteItems).values({
        quoteId: quote.id,
        productId: r.p.id,
        name: r.p.name,
        quantity: r.quantity,
        unitPriceCents: r.p.priceCents,
        totalCents: r.total,
        sortOrder: index,
      });
    }

    await audit(actorFromRequest(req), 'CREATE', 'quote', quote.id, { number }, req.ip);
    res.status(201).json(quote);
  }),
);

apiRouter.patch(
  '/quotes/:id/status',
  requirePermission('quote:write'),
  ah(async (req, res) => {
    const id = uuid.parse(param(req, 'id'));
    const body = parseBody(
      z.object({ status: z.enum(['SENT', 'ACCEPTED', 'REJECTED', 'EXPIRED']), reason: z.string().optional() }),
      req,
    );
    await getDb()
      .update(quotes)
      .set({
        status: body.status,
        sentAt: body.status === 'SENT' ? new Date() : undefined,
        decidedAt: ['ACCEPTED', 'REJECTED'].includes(body.status) ? new Date() : undefined,
        rejectionReason: body.status === 'REJECTED' ? (body.reason ?? null) : null,
        updatedAt: new Date(),
      })
      .where(eq(quotes.id, id));
    await audit(actorFromRequest(req), 'STATUS_CHANGE', 'quote', id, { status: body.status }, req.ip);
    res.json({ ok: true });
  }),
);

/** Converts an accepted quote into a real order without retyping anything (§11). */
apiRouter.post(
  '/quotes/:id/convert',
  requirePermission('quote:write', 'order:write'),
  ah(async (req, res) => {
    const id = uuid.parse(param(req, 'id'));
    const db = getDb();

    const [quote] = await db.select().from(quotes).where(eq(quotes.id, id)).limit(1);
    if (!quote) throw notFound('Orçamento não encontrado.');
    if (quote.convertedOrderId) throw badRequest('Este orçamento já foi convertido em pedido.');
    if (quote.status === 'REJECTED') throw badRequest('Não é possível converter um orçamento recusado.');

    const items = await db.select().from(quoteItems).where(eq(quoteItems.quoteId, id)).orderBy(quoteItems.sortOrder);
    if (!items.length) throw badRequest('Orçamento sem itens.');

    const order = await createOrder(
      {
        customerId: quote.customerId,
        quoteId: quote.id,
        channel: 'QUOTE',
        status: 'CONFIRMED',
        notes: quote.notes,
        discountCents: quote.discountCents,
        items: items.map((i) => ({
          productId: i.productId,
          name: i.name,
          quantity: i.quantity,
          notes: i.notes,
        })),
        allowPriceOverride: false,
      },
      actorFromRequest(req),
    );

    await db
      .update(quotes)
      .set({ status: 'CONVERTED', convertedOrderId: order.id, updatedAt: new Date() })
      .where(eq(quotes.id, id));

    await audit(actorFromRequest(req), 'CONVERT', 'quote', id, { orderId: order.id, orderNumber: order.number }, req.ip);
    res.status(201).json(order);
  }),
);

/* ----------------------------------------------------------------- follow-ups */

apiRouter.get(
  '/followups',
  requirePermission('followup:read'),
  ah(async (req, res) => {
    const q = parseQuery(z.object({ status: z.string().optional() }), req);
    res.json(await listFollowups({ status: q.status ?? 'OPEN' }));
  }),
);

apiRouter.post(
  '/followups',
  requirePermission('followup:write'),
  ah(async (req, res) => {
    const body = parseBody(
      z.object({
        customerId: z.string().uuid().optional(),
        title: z.string().min(3),
        reason: z.string().optional(),
        nextAction: z.string().optional(),
        priority: z.enum(['LOW', 'MEDIUM', 'HIGH']).optional(),
        dueAt: z.string().optional(),
      }),
      req,
    );
    const id = await createFollowup({
      customerId: body.customerId ?? null,
      title: body.title,
      reason: body.reason,
      nextAction: body.nextAction ?? null,
      priority: body.priority,
      dueAt: body.dueAt ? new Date(body.dueAt) : new Date(),
      ownerId: req.user!.id,
      createdByType: 'USER',
    });
    res.status(201).json({ id });
  }),
);

apiRouter.post(
  '/followups/:id/complete',
  requirePermission('followup:write'),
  ah(async (req, res) => {
    await completeFollowup(uuid.parse(param(req, 'id')), actorFromRequest(req));
    res.json({ ok: true });
  }),
);

apiRouter.post(
  '/followups/:id/cancel',
  requirePermission('followup:write'),
  ah(async (req, res) => {
    await cancelFollowup(uuid.parse(param(req, 'id')), actorFromRequest(req));
    res.json({ ok: true });
  }),
);

/* ---------------------------------------------------------------- automations */

apiRouter.get(
  '/automations',
  requirePermission('automation:read'),
  ah(async (_req, res) => res.json(await getDb().select().from(automations).orderBy(automations.name))),
);

apiRouter.patch(
  '/automations/:key',
  requirePermission('automation:write'),
  ah(async (req, res) => {
    const body = parseBody(z.object({ enabled: z.boolean().optional(), config: z.record(z.unknown()).optional() }), req);
    const patch: Record<string, unknown> = { updatedAt: new Date() };
    if (body.enabled !== undefined) patch.enabled = body.enabled;
    if (body.config !== undefined) patch.config = body.config;
    await getDb().update(automations).set(patch).where(eq(automations.key, param(req, 'key')));
    await audit(actorFromRequest(req), 'UPDATE', 'automation', param(req, 'key'), body, req.ip);
    res.json({ ok: true });
  }),
);

apiRouter.post(
  '/automations/run',
  requirePermission('automation:write'),
  ah(async (req, res) => {
    const summaries = await runAutomations();
    await audit(actorFromRequest(req), 'RUN', 'automation', null, { summaries }, req.ip);
    res.json({ ok: true, summaries });
  }),
);

/* ------------------------------------------------------------------ marketing */

apiRouter.get(
  '/campaigns',
  requirePermission('campaign:read'),
  ah(async (_req, res) => res.json(await getDb().select().from(campaigns).orderBy(desc(campaigns.createdAt)))),
);

/** Progresso detalhado de uma campanha (para acompanhar o envio). */
apiRouter.get(
  '/campaigns/:id/progress',
  requirePermission('campaign:read'),
  ah(async (req, res) => {
    const id = uuid.parse(param(req, 'id'));
    const db = getDb();
    const [campaign] = await db.select().from(campaigns).where(eq(campaigns.id, id)).limit(1);
    if (!campaign) throw notFound('Campanha não encontrada.');

    const [counts] = await db
      .select({
        pending: sql<number>`count(*) filter (where status = 'PENDING')::int`,
        sending: sql<number>`count(*) filter (where status = 'SENDING')::int`,
        sent: sql<number>`count(*) filter (where status = 'SENT')::int`,
        failed: sql<number>`count(*) filter (where status = 'FAILED')::int`,
      })
      .from(campaignRecipients)
      .where(eq(campaignRecipients.campaignId, id));

    res.json({ campaign, counts });
  }),
);

apiRouter.post(
  '/campaigns',
  requirePermission('campaign:write'),
  ah(async (req, res) => {
    const body = parseBody(
      z.object({
        name: z.string().min(2),
        segmentKey: z.string(),
        body: z.string().min(5),
        templateName: z.string().optional(),
        definition: segmentDefinitionSchema.optional(),
      }),
      req,
    );
    const audience = await resolveAudience(body.segmentKey as any, body.definition ?? null);
    const [created] = await getDb()
      .insert(campaigns)
      .values({
        name: body.name,
        segmentKey: body.segmentKey,
        body: body.body,
        templateName: body.templateName ?? null,
        segmentFilters: (body.definition ?? {}) as Record<string, unknown>,
        audienceCount: audience.length,
        createdById: req.user!.id,
      })
      .returning();
    await audit(actorFromRequest(req), 'CREATE', 'campaign', created.id, { name: body.name }, req.ip);
    res.status(201).json(created);
  }),
);

apiRouter.get(
  '/campaigns/segments/:key/preview',
  requirePermission('campaign:read'),
  ah(async (req, res) => {
    const audience = await buildSegment(param(req, 'key') as any);
    res.json({ total: audience.length, sample: audience.slice(0, 25) });
  }),
);

apiRouter.post(
  '/campaigns/:id/send',
  requirePermission('campaign:send'),
  ah(async (req, res) => res.json(await sendCampaign(uuid.parse(param(req, 'id')), actorFromRequest(req)))),
);

apiRouter.post(
  '/campaigns/:id/schedule',
  requirePermission('campaign:send'),
  ah(async (req, res) => {
    const body = parseBody(
      z.object({
        scheduledAt: z.string(),
        timezone: z.string().optional(),
        ratePerMinute: z.number().int().min(1).max(600).optional(),
        maxRecipients: z.number().int().min(1).nullable().optional(),
      }),
      req,
    );
    const when = new Date(body.scheduledAt);
    if (Number.isNaN(when.getTime())) throw badRequest('Data de agendamento inválida.');

    await scheduleCampaign(
      param(req, 'id'),
      {
        scheduledAt: when,
        timezone: body.timezone,
        ratePerMinute: body.ratePerMinute,
        maxRecipients: body.maxRecipients ?? null,
      },
      actorFromRequest(req),
    );
    res.json({ ok: true, scheduledAt: when.toISOString() });
  }),
);

apiRouter.post(
  '/campaigns/:id/pause',
  requirePermission('campaign:send'),
  ah(async (req, res) => {
    await setCampaignStatus(param(req, 'id'), 'PAUSED', actorFromRequest(req));
    res.json({ ok: true });
  }),
);

apiRouter.post(
  '/campaigns/:id/resume',
  requirePermission('campaign:send'),
  ah(async (req, res) => {
    await setCampaignStatus(param(req, 'id'), 'SCHEDULED', actorFromRequest(req));
    res.json({ ok: true });
  }),
);

apiRouter.post(
  '/campaigns/:id/cancel',
  requirePermission('campaign:send'),
  ah(async (req, res) => {
    await setCampaignStatus(param(req, 'id'), 'CANCELLED', actorFromRequest(req));
    res.json({ ok: true });
  }),
);

/** Despacha um lote imediatamente, sem esperar o ciclo do scheduler. */
apiRouter.post(
  '/campaigns/:id/dispatch',
  requirePermission('campaign:send'),
  ah(async (req, res) => {
    const id = param(req, 'id');
    await materializeAudience(id);
    res.json(await dispatchCampaignBatch(id));
  }),
);

/** Prévia de público com condições combinadas. */
apiRouter.post(
  '/campaigns/audience/preview',
  requirePermission('campaign:read'),
  ah(async (req, res) => {
    const body = parseBody(
      z.object({ segmentKey: z.string().default('ALL'), definition: segmentDefinitionSchema.optional() }),
      req,
    );
    const audience = await resolveAudience(body.segmentKey as any, body.definition ?? null, 5000);
    res.json({
      total: audience.length,
      description: describeConditions(body.definition?.conditions ?? []),
      sample: audience.slice(0, 25),
    });
  }),
);

/* -------------------------------------------------------------------- reports */

apiRouter.get(
  '/reports/revenue',
  requirePermission('report:read'),
  ah(async (req, res) => {
    const q = parseQuery(z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }), req);
    res.json(await revenueReport(q.days));
  }),
);

apiRouter.get(
  '/audit',
  requirePermission('audit:read'),
  ah(async (req, res) => {
    const q = parseQuery(z.object({ entity: z.string().optional(), limit: z.coerce.number().default(100) }), req);
    const rows = await getDb()
      .select()
      .from(auditLog)
      .where(q.entity ? eq(auditLog.entity, q.entity) : undefined)
      .orderBy(desc(auditLog.createdAt))
      .limit(Math.min(q.limit, 500));
    res.json(rows);
  }),
);

/* ------------------------------------------------------------- intelligence */

apiRouter.post(
  '/intelligence/recalculate',
  requirePermission('customer:write'),
  ah(async (req, res) => {
    const count = await recalculateAll();
    await audit(actorFromRequest(req), 'RECALCULATE', 'customer', null, { count }, req.ip);
    res.json({ ok: true, customers: count });
  }),
);

apiRouter.get(
  '/intelligence/customers/:id',
  requirePermission('customer:read'),
  ah(async (req, res) => res.json(await recalculateCustomer(uuid.parse(param(req, 'id'))))),
);

/* -------------------------------------------------------------- global search */

apiRouter.get(
  '/search',
  requirePermission('customer:read'),
  ah(async (req, res) => {
    const term = String(req.query.q ?? '').trim();
    const digits = term.replace(/\D/g, '');
    const numeric = digits ? Number(digits) : Number.NaN;
    const isNumeric = Number.isFinite(numeric) && numeric > 0;

    // Free text needs two characters to be worth querying, but a bare order
    // number like "7" must still be findable.
    if (!term || (term.length < 2 && !isNumeric)) {
      res.json({ customers: [], orders: [], opportunities: [], quotes: [] });
      return;
    }

    const like = `%${term.toLowerCase()}%`;
    const db = getDb();

    const [foundCustomers, foundOrders, foundOpportunities, foundQuotes] = await Promise.all([
      db
        .select({ id: customers.id, name: customers.name, phone: customers.phone, status: customers.status })
        .from(customers)
        .where(
          sql`lower(${customers.name}) LIKE ${like} ${digits ? sql`OR ${customers.phone} LIKE ${`%${digits}%`}` : sql``}`,
        )
        .limit(10),
      db
        .select({ id: orders.id, number: orders.number, status: orders.status, customerName: customers.name })
        .from(orders)
        .innerJoin(customers, eq(customers.id, orders.customerId))
        .where(
          isNumeric
            ? sql`${orders.number} = ${numeric} OR lower(${customers.name}) LIKE ${like}`
            : sql`lower(${customers.name}) LIKE ${like}`,
        )
        .limit(10),
      db
        .select({ id: opportunities.id, title: opportunities.title, stageKey: opportunities.stageKey })
        .from(opportunities)
        .where(sql`lower(${opportunities.title}) LIKE ${like}`)
        .limit(10),
      db
        .select({ id: quotes.id, number: quotes.number, status: quotes.status, customerName: customers.name })
        .from(quotes)
        .innerJoin(customers, eq(customers.id, quotes.customerId))
        .where(
          isNumeric
            ? sql`${quotes.number} = ${numeric} OR lower(${customers.name}) LIKE ${like}`
            : sql`lower(${customers.name}) LIKE ${like}`,
        )
        .limit(10),
    ]);

    res.json({
      customers: foundCustomers,
      orders: foundOrders,
      opportunities: foundOpportunities,
      quotes: foundQuotes,
    });
  }),
);

/* -------------------------------------------------------------------- system */

apiRouter.get(
  '/system/status',
  ah(async (_req, res) => {
    const db = getDb();
    const [counts] = await db
      .select({
        customers: sql<number>`(SELECT count(*) FROM customers)::int`,
        orders: sql<number>`(SELECT count(*) FROM orders)::int`,
        printJobs: sql<number>`(SELECT count(*) FROM print_jobs)::int`,
      })
      .from(sql`(SELECT 1) t`);

    res.json({
      app: env.APP_NAME,
      demoMode: env.DEMO_MODE,
      database: env.driver === 'pg' ? 'PostgreSQL (servidor)' : 'PGlite (embarcado)',
      whatsapp: env.whatsappConfigured ? 'configurado' : 'demonstração',
      ai: { provider: resolveProviderName(), configured: env.aiConfigured },
      transcription: {
        provider: env.TRANSCRIPTION_PROVIDER,
        configured: env.transcriptionConfigured,
      },
      printing: { auto: env.PRINT_AUTO, defaultWidth: env.PRINT_DEFAULT_WIDTH },
      odin: env.ODIN_API_TOKEN ? 'configurado' : 'preparado, não conectado',
      counts,
      // Resumo binário para a tela de configurações (§20).
      integrations: {
        whatsapp: env.whatsappConfigured ? 'CONFIGURADO' : 'DEMO',
        ai: env.aiConfigured ? 'CONFIGURADA' : 'DEMO',
        database: env.driver === 'pg' ? 'POSTGRESQL' : 'PGLITE',
        odin: env.ODIN_API_TOKEN ? 'CONFIGURADO' : 'NAO_CONECTADO',
        transcription: env.transcriptionConfigured ? 'CONFIGURADA' : 'DEMO',
        printing: env.PRINT_BRIDGE_TOKEN ? 'BRIDGE' : 'DEMO',
      },
    });
  }),
);

/* --------------------------------------------------------- print bridge (agent) */

export const bridgeRouter: Router = Router();

/**
 * Endpoints for a local print-bridge agent (§28). Authenticated with a shared
 * token rather than a user session, because it runs headless on the counter PC.
 */
bridgeRouter.use((req, res, next) => {
  if (!env.PRINT_BRIDGE_TOKEN) {
    res.status(503).json({ error: 'bridge_disabled', message: 'Configure PRINT_BRIDGE_TOKEN para usar a ponte.' });
    return;
  }
  const provided = req.get('x-bridge-token');
  if (provided !== env.PRINT_BRIDGE_TOKEN) {
    res.status(401).json({ error: 'unauthorized', message: 'Token da ponte inválido.' });
    return;
  }
  next();
});

bridgeRouter.post(
  '/claim',
  ah(async (req, res) => {
    const body = parseBody(z.object({ station: z.string().min(1), limit: z.number().int().min(1).max(20).optional() }), req);
    const jobs = await claimJobs(body.station, body.limit ?? 5);
    res.json({ jobs });
  }),
);

bridgeRouter.post(
  '/jobs/:id/ack',
  ah(async (req, res) => {
    const body = parseBody(z.object({ ok: z.boolean(), error: z.string().optional() }), req);
    const id = uuid.parse(param(req, 'id'));
    if (body.ok) await markPrinted(id, { type: 'SYSTEM', label: 'print-bridge' });
    else await markFailed(id, { type: 'SYSTEM', label: 'print-bridge' }, body.error ?? 'erro desconhecido');
    res.json({ ok: true });
  }),
);
