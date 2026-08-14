import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { getDb } from '../../db/client.js';
import { customers, followups, opportunities, users } from '../../db/schema.js';
import { audit, type Actor } from '../../core/audit.js';

export interface CreateFollowupInput {
  customerId?: string | null;
  opportunityId?: string | null;
  orderId?: string | null;
  quoteId?: string | null;
  title: string;
  reason?: string;
  nextAction?: string | null;
  priority?: 'LOW' | 'MEDIUM' | 'HIGH';
  dueAt?: Date | null;
  ownerId?: string | null;
  createdByType?: 'USER' | 'AI' | 'SYSTEM';
  /** Set by the automation engine so the same follow-up is never created twice. */
  dedupeKey?: string | null;
}

/** Returns the follow-up id, or the existing one when the dedupe key already exists. */
export async function createFollowup(input: CreateFollowupInput): Promise<string> {
  const db = getDb();
  const inserted = await db
    .insert(followups)
    .values({
      customerId: input.customerId ?? null,
      opportunityId: input.opportunityId ?? null,
      orderId: input.orderId ?? null,
      quoteId: input.quoteId ?? null,
      title: input.title,
      reason: input.reason ?? '',
      nextAction: input.nextAction ?? null,
      priority: input.priority ?? 'MEDIUM',
      dueAt: input.dueAt ?? null,
      ownerId: input.ownerId ?? null,
      createdByType: input.createdByType ?? 'USER',
      dedupeKey: input.dedupeKey ?? null,
    })
    .onConflictDoNothing({ target: followups.dedupeKey })
    .returning({ id: followups.id });

  if (inserted.length) return inserted[0].id;

  const [existing] = await db
    .select({ id: followups.id })
    .from(followups)
    .where(eq(followups.dedupeKey, input.dedupeKey!))
    .limit(1);
  return existing.id;
}

export async function listFollowups(filter: { status?: string; ownerId?: string } = {}) {
  const db = getDb();
  const conditions = [];
  if (filter.status) conditions.push(eq(followups.status, filter.status));
  if (filter.ownerId) conditions.push(eq(followups.ownerId, filter.ownerId));

  return db
    .select({
      id: followups.id,
      title: followups.title,
      reason: followups.reason,
      nextAction: followups.nextAction,
      status: followups.status,
      priority: followups.priority,
      dueAt: followups.dueAt,
      createdByType: followups.createdByType,
      createdAt: followups.createdAt,
      customerId: followups.customerId,
      customerName: customers.name,
      customerPhone: customers.phone,
      lastContactAt: customers.lastContactAt,
      opportunityTitle: opportunities.title,
      ownerName: users.name,
    })
    .from(followups)
    .leftJoin(customers, eq(customers.id, followups.customerId))
    .leftJoin(opportunities, eq(opportunities.id, followups.opportunityId))
    .leftJoin(users, eq(users.id, followups.ownerId))
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(sql`CASE ${followups.priority} WHEN 'HIGH' THEN 0 WHEN 'MEDIUM' THEN 1 ELSE 2 END`, followups.dueAt)
    .limit(300);
}

export async function completeFollowup(id: string, actor: Actor): Promise<void> {
  await getDb()
    .update(followups)
    .set({ status: 'DONE', completedAt: new Date(), updatedAt: new Date() })
    .where(eq(followups.id, id));
  await audit(actor, 'COMPLETE', 'followup', id, {});
}

export async function cancelFollowup(id: string, actor: Actor): Promise<void> {
  await getDb()
    .update(followups)
    .set({ status: 'CANCELLED', updatedAt: new Date() })
    .where(eq(followups.id, id));
  await audit(actor, 'CANCEL', 'followup', id, {});
}

/**
 * Closes open follow-ups for a customer who just replied — the "cliente respondeu
 * → cancelar follow-up correspondente" automation (§23). Returns how many closed.
 */
export async function resolveFollowupsOnReply(customerId: string): Promise<number> {
  const db = getDb();
  const open = await db
    .select({ id: followups.id })
    .from(followups)
    .where(
      and(
        eq(followups.customerId, customerId),
        eq(followups.status, 'OPEN'),
        isNull(followups.completedAt),
        sql`${followups.createdByType} <> 'USER'`,
      ),
    )
    .orderBy(desc(followups.createdAt));

  if (!open.length) return 0;

  await db
    .update(followups)
    .set({ status: 'DONE', completedAt: new Date(), updatedAt: new Date() })
    .where(
      and(
        eq(followups.customerId, customerId),
        eq(followups.status, 'OPEN'),
        sql`${followups.createdByType} <> 'USER'`,
      ),
    );

  return open.length;
}
