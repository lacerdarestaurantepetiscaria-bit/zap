import { and, desc, eq, sql } from 'drizzle-orm';
import { getDb } from '../../db/client.js';
import { conversations, customers, messages, users } from '../../db/schema.js';
import { notFound } from '../../core/errors.js';
import { audit, type Actor } from '../../core/audit.js';
import { publish } from '../../core/realtime.js';
import { normalizePhone } from '../../../shared/domain.js';
import { recalculateCustomer } from '../intelligence/scoring.js';
import { sendMessage, type OutboundMessage } from '../whatsapp/provider.js';

export interface EnsureCustomerResult {
  customerId: string;
  created: boolean;
}

/** Finds or creates the CRM record behind an inbound phone number (§32 step 2). */
export async function ensureCustomerByPhone(
  rawPhone: string,
  fallbackName = 'Cliente WhatsApp',
): Promise<EnsureCustomerResult> {
  const db = getDb();
  const phone = normalizePhone(rawPhone);
  if (!phone) throw notFound('Telefone inválido.');

  const [existing] = await db.select({ id: customers.id }).from(customers).where(eq(customers.phone, phone)).limit(1);
  if (existing) return { customerId: existing.id, created: false };

  // ON CONFLICT covers two webhook deliveries racing for a brand-new number.
  const inserted = await db
    .insert(customers)
    .values({ name: fallbackName, phone, source: 'WHATSAPP', status: 'LEAD' })
    .onConflictDoNothing({ target: customers.phone })
    .returning({ id: customers.id });

  if (inserted.length) return { customerId: inserted[0].id, created: true };

  const [raced] = await db.select({ id: customers.id }).from(customers).where(eq(customers.phone, phone)).limit(1);
  return { customerId: raced.id, created: false };
}

export async function ensureOpenConversation(customerId: string): Promise<string> {
  const db = getDb();
  const [open] = await db
    .select({ id: conversations.id })
    .from(conversations)
    .where(and(eq(conversations.customerId, customerId), sql`${conversations.status} <> 'CLOSED'`))
    .orderBy(desc(conversations.updatedAt))
    .limit(1);

  if (open) return open.id;

  const [created] = await db
    .insert(conversations)
    .values({ customerId, status: 'OPEN', mode: 'AI' })
    .returning({ id: conversations.id });
  return created.id;
}

export interface RecordMessageInput {
  conversationId: string;
  customerId: string;
  direction: 'IN' | 'OUT';
  body: string;
  kind?: string;
  authorType?: 'CUSTOMER' | 'AI' | 'USER' | 'SYSTEM';
  authorId?: string | null;
  providerId?: string | null;
  deliveryStatus?: string | null;
  mediaUrl?: string | null;
  mediaMime?: string | null;
  metadata?: Record<string, unknown>;
}

/**
 * Persists one message.
 *
 * Returns null when `providerId` already exists — Meta retries webhooks, and the
 * UNIQUE index on provider_id is what makes redelivery a no-op instead of a
 * duplicated conversation entry (and a duplicated AI reply).
 */
export async function recordMessage(input: RecordMessageInput): Promise<{ id: string } | null> {
  const db = getDb();

  const inserted = await db
    .insert(messages)
    .values({
      conversationId: input.conversationId,
      customerId: input.customerId,
      direction: input.direction,
      kind: input.kind ?? 'text',
      body: input.body,
      authorType: input.authorType ?? (input.direction === 'IN' ? 'CUSTOMER' : 'USER'),
      authorId: input.authorId ?? null,
      providerId: input.providerId ?? null,
      deliveryStatus: input.deliveryStatus ?? null,
      mediaUrl: input.mediaUrl ?? null,
      mediaMime: input.mediaMime ?? null,
      metadata: input.metadata ?? {},
    })
    .onConflictDoNothing({ target: messages.providerId })
    .returning({ id: messages.id });

  if (!inserted.length) return null;

  await db
    .update(conversations)
    .set({
      lastMessageAt: new Date(),
      updatedAt: new Date(),
      unreadCount:
        input.direction === 'IN' ? sql`${conversations.unreadCount} + 1` : conversations.unreadCount,
    })
    .where(eq(conversations.id, input.conversationId));

  if (input.direction === 'IN') {
    await db
      .update(customers)
      .set({ lastContactAt: new Date(), updatedAt: new Date() })
      .where(eq(customers.id, input.customerId));
  }

  publish('message.created', { conversationId: input.conversationId, direction: input.direction });
  publish('conversation.updated', { conversationId: input.conversationId });

  return inserted[0];
}

/** Outbound send + persistence in one step, used by agents, AI and campaigns. */
export async function sendAndRecord(
  conversationId: string,
  customerId: string,
  message: OutboundMessage,
  author: { type: 'AI' | 'USER' | 'SYSTEM'; id?: string | null },
): Promise<{ ok: boolean; demo: boolean; error?: string }> {
  const db = getDb();
  const [customer] = await db.select({ phone: customers.phone }).from(customers).where(eq(customers.id, customerId)).limit(1);
  if (!customer) throw notFound('Cliente não encontrado.');

  const result = await sendMessage(customer.phone, message);
  const body =
    message.type === 'text'
      ? message.body
      : message.type === 'template'
        ? `[template: ${message.name}]`
        : `[${message.type}]`;

  await recordMessage({
    conversationId,
    customerId,
    direction: 'OUT',
    body,
    kind: message.type,
    authorType: author.type,
    authorId: author.id ?? null,
    providerId: result.providerId,
    deliveryStatus: result.ok ? 'sent' : 'failed',
    metadata: { demo: result.demo, error: result.error },
  });

  return { ok: result.ok, demo: result.demo, error: result.error };
}

/**
 * Hands the conversation to a human and silences the AI for it.
 *
 * `mode` is checked on every inbound message before the AI is invoked, so this
 * takes effect immediately rather than "after the current reply" (§8).
 */
export async function setMode(
  conversationId: string,
  mode: 'AI' | 'HUMAN',
  actor: Actor,
  assignToUserId?: string | null,
): Promise<void> {
  const db = getDb();
  const [conv] = await db.select().from(conversations).where(eq(conversations.id, conversationId)).limit(1);
  if (!conv) throw notFound('Conversa não encontrada.');
  if (conv.mode === mode && !assignToUserId) return;

  await db
    .update(conversations)
    .set({
      mode,
      assignedToId: mode === 'HUMAN' ? (assignToUserId ?? actor.id ?? null) : null,
      updatedAt: new Date(),
    })
    .where(eq(conversations.id, conversationId));

  // The handover is part of the conversation history, visible in the thread.
  await recordMessage({
    conversationId,
    customerId: conv.customerId,
    direction: 'OUT',
    kind: 'system',
    body:
      mode === 'HUMAN'
        ? `${actor.label ?? 'Atendente'} assumiu o atendimento. A IA foi pausada nesta conversa.`
        : `${actor.label ?? 'Atendente'} devolveu o atendimento para a IA.`,
    authorType: 'SYSTEM',
  });

  await audit(actor, mode === 'HUMAN' ? 'TAKEOVER' : 'RELEASE_TO_AI', 'conversation', conversationId, { mode });
  publish('conversation.updated', { conversationId, mode });
}

export interface ConversationFilter {
  status?: string;
  mode?: string;
  assignedToId?: string;
  unreadOnly?: boolean;
  search?: string;
}

export async function listConversations(filter: ConversationFilter = {}) {
  const db = getDb();
  const conditions = [];
  if (filter.status) conditions.push(eq(conversations.status, filter.status));
  if (filter.mode) conditions.push(eq(conversations.mode, filter.mode));
  if (filter.assignedToId) conditions.push(eq(conversations.assignedToId, filter.assignedToId));
  if (filter.unreadOnly) conditions.push(sql`${conversations.unreadCount} > 0`);
  if (filter.search) {
    const term = `%${filter.search.toLowerCase()}%`;
    conditions.push(sql`(lower(${customers.name}) LIKE ${term} OR ${customers.phone} LIKE ${term})`);
  }

  return db
    .select({
      id: conversations.id,
      customerId: conversations.customerId,
      customerName: customers.name,
      customerPhone: customers.phone,
      leadScore: customers.leadScore,
      churnScore: customers.churnScore,
      status: conversations.status,
      mode: conversations.mode,
      priority: conversations.priority,
      tags: conversations.tags,
      unreadCount: conversations.unreadCount,
      assignedToId: conversations.assignedToId,
      assignedToName: users.name,
      lastMessageAt: conversations.lastMessageAt,
      lastMessage: sql<string>`(
        SELECT m.body FROM messages m
        WHERE m.conversation_id = ${conversations.id}
        ORDER BY m.created_at DESC LIMIT 1
      )`,
      updatedAt: conversations.updatedAt,
    })
    .from(conversations)
    .innerJoin(customers, eq(customers.id, conversations.customerId))
    .leftJoin(users, eq(users.id, conversations.assignedToId))
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(sql`COALESCE(${conversations.lastMessageAt}, ${conversations.updatedAt})`))
    .limit(200);
}

export async function getMessages(conversationId: string, limit = 200) {
  const db = getDb();
  const rows = await db
    .select({
      id: messages.id,
      direction: messages.direction,
      kind: messages.kind,
      body: messages.body,
      authorType: messages.authorType,
      authorName: users.name,
      deliveryStatus: messages.deliveryStatus,
      metadata: messages.metadata,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .leftJoin(users, eq(users.id, messages.authorId))
    .where(eq(messages.conversationId, conversationId))
    .orderBy(desc(messages.createdAt))
    .limit(limit);
  return rows.reverse();
}

export async function markRead(conversationId: string): Promise<void> {
  await getDb()
    .update(conversations)
    .set({ unreadCount: 0, updatedAt: new Date() })
    .where(eq(conversations.id, conversationId));
  publish('conversation.updated', { conversationId });
}

export async function updateDeliveryStatus(
  providerId: string,
  status: string,
  reason?: string,
): Promise<void> {
  await getDb()
    .update(messages)
    .set({ deliveryStatus: status, failureReason: reason ?? null })
    .where(eq(messages.providerId, providerId));
}

/** Refreshes scores after inbound activity; isolated so a scoring bug cannot drop a message. */
export async function refreshCustomerSignals(customerId: string): Promise<void> {
  await recalculateCustomer(customerId);
}
