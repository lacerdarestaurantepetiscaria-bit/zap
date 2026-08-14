import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { getDb } from '../../db/client.js';
import {
  companies,
  customers,
  orderItemModifiers,
  orderItems,
  orders,
  printEvents,
  printJobs,
  printers,
  users,
} from '../../db/schema.js';
import { env } from '../../config/env.js';
import { logger } from '../../core/logger.js';
import { publish } from '../../core/realtime.js';
import { audit, type Actor } from '../../core/audit.js';
import { notFound, badRequest } from '../../core/errors.js';
import {
  type PaperWidth,
  type ProductionSector,
  type ReceiptKind,
} from '../../../shared/domain.js';
import { renderReceipt, type ReceiptData, type ReceiptItem } from './receipt.js';

/** Loads everything the renderer needs for one order. */
export async function buildReceiptData(orderId: string): Promise<ReceiptData> {
  const db = getDb();

  const [order] = await db
    .select({
      id: orders.id,
      number: orders.number,
      status: orders.status,
      channel: orders.channel,
      createdAt: orders.createdAt,
      subtotalCents: orders.subtotalCents,
      discountCents: orders.discountCents,
      feeCents: orders.feeCents,
      totalCents: orders.totalCents,
      paymentMethod: orders.paymentMethod,
      changeForCents: orders.changeForCents,
      deliveryAddress: orders.deliveryAddress,
      notes: orders.notes,
      isDemo: orders.isDemo,
      customerName: customers.name,
      customerPhone: customers.phone,
      companyName: companies.name,
      responsible: users.name,
    })
    .from(orders)
    .innerJoin(customers, eq(customers.id, orders.customerId))
    .leftJoin(companies, eq(companies.id, orders.companyId))
    .leftJoin(users, eq(users.id, orders.createdById))
    .where(eq(orders.id, orderId))
    .limit(1);

  if (!order) throw notFound('Pedido não encontrado.');

  const items = await db
    .select()
    .from(orderItems)
    .where(eq(orderItems.orderId, orderId))
    .orderBy(orderItems.sortOrder);

  const mods = items.length
    ? await db
        .select()
        .from(orderItemModifiers)
        .where(inArray(orderItemModifiers.orderItemId, items.map((i) => i.id)))
    : [];

  const modsByItem = new Map<string, ReceiptItem['modifiers']>();
  for (const m of mods) {
    const list = modsByItem.get(m.orderItemId) ?? [];
    list.push({ name: m.name, quantity: m.quantity, priceCents: m.priceCents });
    modsByItem.set(m.orderItemId, list);
  }

  return {
    establishment: env.APP_NAME,
    orderNumber: order.number,
    createdAt: order.createdAt,
    channel: order.channel,
    status: order.status,
    customerName: order.customerName,
    customerPhone: order.customerPhone,
    companyName: order.companyName,
    deliveryAddress: order.deliveryAddress,
    notes: order.notes,
    subtotalCents: order.subtotalCents,
    discountCents: order.discountCents,
    feeCents: order.feeCents,
    totalCents: order.totalCents,
    paymentMethod: order.paymentMethod,
    changeForCents: order.changeForCents,
    responsible: order.responsible,
    isDemo: order.isDemo,
    items: items.map((i) => ({
      name: i.name,
      quantity: i.quantity,
      unitPriceCents: i.unitPriceCents,
      totalCents: i.totalCents,
      notes: i.notes,
      productionSector: i.productionSector,
      modifiers: modsByItem.get(i.id) ?? [],
    })),
  };
}

export interface QueueOptions {
  kind: ReceiptKind;
  sector?: ProductionSector | null;
  printerId?: string | null;
  width?: PaperWidth;
  copies?: number;
  isReprint?: boolean;
  /** Omit for automatic jobs (dedupe applies); reprints always pass null explicitly. */
  dedupeKey?: string | null;
  actor: Actor;
}

export interface QueuedJob {
  id: string;
  status: string;
  receiptKind: string;
  sector: string | null;
  duplicate: boolean;
}

/**
 * Enqueues one print job.
 *
 * Duplicate protection is enforced by the UNIQUE index on `dedupe_key`, not by a
 * read-then-write check — two concurrent confirmations of the same order cannot
 * both win. A duplicate returns the existing job instead of raising (§33, §"não
 * duplicar impressões").
 */
export async function queuePrintJob(orderId: string, opts: QueueOptions): Promise<QueuedJob> {
  const db = getDb();
  const data = await buildReceiptData(orderId);

  const relevantItems =
    opts.kind === 'PRODUCTION' && opts.sector
      ? data.items.filter((i) => i.productionSector === opts.sector)
      : data.items;

  if (!relevantItems.length) {
    return { id: '', status: 'SKIPPED', receiptKind: opts.kind, sector: opts.sector ?? null, duplicate: false };
  }

  const printer = await resolvePrinter(opts);
  const width = opts.width ?? (printer?.paperWidth as PaperWidth | undefined) ?? env.PRINT_DEFAULT_WIDTH;

  const content = renderReceipt(
    { ...data, items: relevantItems },
    { kind: opts.kind, width, sector: opts.sector ?? null, isReprint: opts.isReprint ?? false },
  );

  const dedupeKey =
    opts.dedupeKey === null
      ? null
      : (opts.dedupeKey ?? `auto:${orderId}:${opts.kind}:${opts.sector ?? 'ALL'}:${printer?.id ?? 'none'}`);

  const values = {
    orderId,
    printerId: printer?.id ?? null,
    receiptKind: opts.kind,
    sector: opts.sector ?? null,
    paperWidth: width,
    copies: opts.copies ?? printer?.copies ?? 1,
    content,
    isReprint: opts.isReprint ?? false,
    dedupeKey,
    requestedByType: opts.actor.type,
    requestedById: opts.actor.type === 'USER' ? (opts.actor.id ?? null) : null,
    station: printer?.station ?? null,
    status: 'QUEUED' as const,
  };

  const inserted = await db
    .insert(printJobs)
    .values(values)
    .onConflictDoNothing({ target: printJobs.dedupeKey })
    .returning({ id: printJobs.id });

  if (!inserted.length && dedupeKey) {
    const [existing] = await db
      .select({ id: printJobs.id, status: printJobs.status })
      .from(printJobs)
      .where(eq(printJobs.dedupeKey, dedupeKey))
      .limit(1);
    logger.info({ orderId, dedupeKey }, 'impressão duplicada evitada');
    return {
      id: existing?.id ?? '',
      status: existing?.status ?? 'QUEUED',
      receiptKind: opts.kind,
      sector: opts.sector ?? null,
      duplicate: true,
    };
  }

  const jobId = inserted[0].id;

  await db.insert(printEvents).values({
    printJobId: jobId,
    orderId,
    event: opts.isReprint ? 'REPRINT_REQUESTED' : 'QUEUED',
    actorType: opts.actor.type,
    actorId: opts.actor.type === 'USER' ? (opts.actor.id ?? null) : null,
    printerId: printer?.id ?? null,
    station: printer?.station ?? null,
    detail: `${opts.kind}${opts.sector ? ` / ${opts.sector}` : ''} / ${width}`,
  });

  await audit(opts.actor, opts.isReprint ? 'REPRINT' : 'PRINT_QUEUE', 'print_job', jobId, {
    orderId,
    kind: opts.kind,
    sector: opts.sector ?? null,
  });

  publish('print.queued', { jobId, orderId, kind: opts.kind });

  // DEMO transport completes immediately so the whole flow is observable end-to-end
  // without hardware. BRIDGE jobs stay QUEUED until a local agent claims them.
  if (!printer || printer.transport === 'DEMO') {
    await markPrinted(jobId, { type: 'SYSTEM', label: 'demo-printer' }, 'Impressão simulada (modo demonstração).');
  }

  return { id: jobId, status: 'QUEUED', receiptKind: opts.kind, sector: opts.sector ?? null, duplicate: false };
}

async function resolvePrinter(opts: QueueOptions) {
  const db = getDb();
  if (opts.printerId) {
    const [p] = await db.select().from(printers).where(eq(printers.id, opts.printerId)).limit(1);
    return p ?? null;
  }

  const candidates = await db.select().from(printers).where(eq(printers.active, true));

  // A sector printer wins for production copies; otherwise the first printer that
  // declares it handles this receipt kind; otherwise any active printer.
  if (opts.kind === 'PRODUCTION' && opts.sector) {
    const sectorMatch = candidates.find((p) => (p.sectors ?? []).includes(opts.sector as string));
    if (sectorMatch) return sectorMatch;
  }
  const kindMatch = candidates.find((p) => (p.receiptKinds ?? []).includes(opts.kind));
  return kindMatch ?? candidates[0] ?? null;
}

/**
 * Fans an order out into every via it should produce: the customer copy plus one
 * production copy per distinct sector present in the items (§31).
 */
export async function queueOrderPrints(
  orderId: string,
  actor: Actor,
  opts: { isReprint?: boolean; kinds?: ReceiptKind[] } = {},
): Promise<QueuedJob[]> {
  const data = await buildReceiptData(orderId);
  const jobs: QueuedJob[] = [];
  const kinds = opts.kinds ?? (['CUSTOMER', 'PRODUCTION'] as ReceiptKind[]);
  // Reprints must never collide with the original automatic job's dedupe key.
  const dedupeKey = opts.isReprint ? null : undefined;

  if (kinds.includes('CUSTOMER')) {
    jobs.push(await queuePrintJob(orderId, { kind: 'CUSTOMER', actor, isReprint: opts.isReprint, dedupeKey }));
  }

  if (kinds.includes('PRODUCTION')) {
    const sectors = [...new Set(data.items.map((i) => i.productionSector))] as ProductionSector[];
    for (const sector of sectors) {
      jobs.push(
        await queuePrintJob(orderId, { kind: 'PRODUCTION', sector, actor, isReprint: opts.isReprint, dedupeKey }),
      );
    }
  }

  if (kinds.includes('DELIVERY')) {
    jobs.push(await queuePrintJob(orderId, { kind: 'DELIVERY', actor, isReprint: opts.isReprint, dedupeKey }));
  }

  return jobs.filter((j) => j.status !== 'SKIPPED');
}

export async function markPrinted(jobId: string, actor: Actor, detail?: string): Promise<void> {
  const db = getDb();
  await db
    .update(printJobs)
    .set({ status: 'PRINTED', printedAt: new Date(), updatedAt: new Date(), error: null })
    .where(eq(printJobs.id, jobId));

  const [job] = await db.select({ orderId: printJobs.orderId }).from(printJobs).where(eq(printJobs.id, jobId)).limit(1);
  if (job) {
    await db.insert(printEvents).values({
      printJobId: jobId,
      orderId: job.orderId,
      event: 'PRINTED',
      actorType: actor.type,
      actorId: actor.type === 'USER' ? (actor.id ?? null) : null,
      detail: detail ?? null,
    });
  }
  publish('print.updated', { jobId, status: 'PRINTED' });
}

export async function markFailed(jobId: string, actor: Actor, error: string): Promise<void> {
  const db = getDb();
  const [job] = await db.select().from(printJobs).where(eq(printJobs.id, jobId)).limit(1);
  if (!job) throw notFound('Job de impressão não encontrado.');

  const attempts = job.attempts + 1;
  // Below maxAttempts the job returns to the queue so a retry can pick it up.
  const status = attempts >= job.maxAttempts ? 'FAILED' : 'QUEUED';

  await db
    .update(printJobs)
    .set({ status, attempts, error, updatedAt: new Date() })
    .where(eq(printJobs.id, jobId));

  await db.insert(printEvents).values({
    printJobId: jobId,
    orderId: job.orderId,
    event: status === 'FAILED' ? 'FAILED' : 'RETRY_SCHEDULED',
    actorType: actor.type,
    actorId: actor.type === 'USER' ? (actor.id ?? null) : null,
    detail: `tentativa ${attempts}/${job.maxAttempts}: ${error}`,
  });

  publish('print.updated', { jobId, status });
}

export async function retryJob(jobId: string, actor: Actor): Promise<void> {
  const db = getDb();
  const [job] = await db.select().from(printJobs).where(eq(printJobs.id, jobId)).limit(1);
  if (!job) throw notFound('Job de impressão não encontrado.');
  if (job.status === 'PRINTED') throw badRequest('Este job já foi impresso. Use reimprimir.');

  await db
    .update(printJobs)
    .set({ status: 'QUEUED', error: null, claimedAt: null, updatedAt: new Date() })
    .where(eq(printJobs.id, jobId));

  await db.insert(printEvents).values({
    printJobId: jobId,
    orderId: job.orderId,
    event: 'RETRY',
    actorType: actor.type,
    actorId: actor.type === 'USER' ? (actor.id ?? null) : null,
  });

  const printer = job.printerId
    ? (await db.select().from(printers).where(eq(printers.id, job.printerId)).limit(1))[0]
    : null;

  if (!printer || printer.transport === 'DEMO') {
    await markPrinted(jobId, actor, 'Reenvio simulado (modo demonstração).');
  }
  publish('print.updated', { jobId, status: 'QUEUED' });
}

export async function cancelJob(jobId: string, actor: Actor): Promise<void> {
  const db = getDb();
  const [job] = await db.select().from(printJobs).where(eq(printJobs.id, jobId)).limit(1);
  if (!job) throw notFound('Job de impressão não encontrado.');
  if (job.status === 'PRINTED') throw badRequest('Não é possível cancelar um job já impresso.');

  await db.update(printJobs).set({ status: 'CANCELLED', updatedAt: new Date() }).where(eq(printJobs.id, jobId));
  await db.insert(printEvents).values({
    printJobId: jobId,
    orderId: job.orderId,
    event: 'CANCELLED',
    actorType: actor.type,
    actorId: actor.type === 'USER' ? (actor.id ?? null) : null,
  });
  await audit(actor, 'PRINT_CANCEL', 'print_job', jobId, { orderId: job.orderId });
  publish('print.updated', { jobId, status: 'CANCELLED' });
}

/**
 * Claim endpoint for a local print-bridge agent. `FOR UPDATE SKIP LOCKED` means two
 * bridges polling the same station never receive the same job.
 */
export async function claimJobs(station: string, limit = 5): Promise<{ id: string; content: string }[]> {
  const db = getDb();
  const rows = await db.execute(sql`
    UPDATE print_jobs SET status = 'PRINTING', claimed_at = now(), attempts = attempts + 1, updated_at = now()
    WHERE id IN (
      SELECT j.id FROM print_jobs j
      LEFT JOIN printers p ON p.id = j.printer_id
      WHERE j.status = 'QUEUED' AND (p.station = ${station} OR j.station = ${station})
      ORDER BY j.created_at
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    RETURNING id, content, copies, paper_width, receipt_kind, sector, order_id
  `);
  const list = ((rows as unknown as { rows?: Record<string, unknown>[] }).rows ?? []) as {
    id: string;
    content: string;
  }[];
  for (const job of list) publish('print.updated', { jobId: job.id, status: 'PRINTING' });
  return list;
}

export async function listPrintQueue(filter: { status?: string; orderId?: string } = {}) {
  const db = getDb();
  const conditions = [];
  if (filter.status) conditions.push(eq(printJobs.status, filter.status));
  if (filter.orderId) conditions.push(eq(printJobs.orderId, filter.orderId));

  return db
    .select({
      id: printJobs.id,
      orderId: printJobs.orderId,
      orderNumber: orders.number,
      customerName: customers.name,
      receiptKind: printJobs.receiptKind,
      sector: printJobs.sector,
      paperWidth: printJobs.paperWidth,
      status: printJobs.status,
      copies: printJobs.copies,
      attempts: printJobs.attempts,
      maxAttempts: printJobs.maxAttempts,
      isReprint: printJobs.isReprint,
      printerName: printers.name,
      station: printJobs.station,
      error: printJobs.error,
      createdAt: printJobs.createdAt,
      printedAt: printJobs.printedAt,
    })
    .from(printJobs)
    .innerJoin(orders, eq(orders.id, printJobs.orderId))
    .innerJoin(customers, eq(customers.id, orders.customerId))
    .leftJoin(printers, eq(printers.id, printJobs.printerId))
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(printJobs.createdAt))
    .limit(200);
}

export async function getJob(jobId: string) {
  const db = getDb();
  const [job] = await db.select().from(printJobs).where(eq(printJobs.id, jobId)).limit(1);
  if (!job) throw notFound('Job de impressão não encontrado.');
  const events = await db
    .select()
    .from(printEvents)
    .where(eq(printEvents.printJobId, jobId))
    .orderBy(printEvents.createdAt);
  return { ...job, events };
}

/** Renders a preview without touching the queue — used by "visualizar antes de imprimir". */
export async function previewReceipt(
  orderId: string,
  kind: ReceiptKind,
  width: PaperWidth,
  sector?: ProductionSector | null,
): Promise<string> {
  const data = await buildReceiptData(orderId);
  const items = kind === 'PRODUCTION' && sector ? data.items.filter((i) => i.productionSector === sector) : data.items;
  return renderReceipt({ ...data, items }, { kind, width, sector: sector ?? null });
}
