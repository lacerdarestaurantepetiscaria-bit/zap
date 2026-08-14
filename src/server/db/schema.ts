/**
 * PostgreSQL schema (Drizzle, pg dialect).
 *
 * Conventions:
 *  - Every entity has a uuid primary key and `external_id` + timestamps so a future
 *    ODIN sync can map records both ways without schema changes (see docs §41).
 *  - All monetary amounts are stored as INTEGER CENTS. Orders must never suffer
 *    binary-float rounding, and it keeps arithmetic exact across JS/SQL boundaries.
 */
import { relations, sql } from 'drizzle-orm';
import {
  boolean,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

const createdAt = timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const updatedAt = timestamp('updated_at', { withTimezone: true }).notNull().defaultNow();

/* ------------------------------------------------------------------ identity */

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    externalId: text('external_id'),
    name: text('name').notNull(),
    email: text('email').notNull(),
    passwordHash: text('password_hash').notNull(),
    role: text('role').notNull().default('AGENT'),
    active: boolean('active').notNull().default(true),
    lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
    mustChangePassword: boolean('must_change_password').notNull().default(false),
    passwordChangedAt: timestamp('password_changed_at', { withTimezone: true }),
    createdAt,
    updatedAt,
  },
  (t) => [uniqueIndex('users_email_uq').on(sql`lower(${t.email})`)],
);

export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    userAgent: text('user_agent'),
    ip: text('ip'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt,
  },
  (t) => [uniqueIndex('sessions_token_uq').on(t.tokenHash), index('sessions_user_idx').on(t.userId)],
);

/* ------------------------------------------------------------------------ crm */

export const companies = pgTable(
  'companies',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    externalId: text('external_id'),
    odinId: text('odin_id'),
    name: text('name').notNull(),
    taxId: text('tax_id'),
    segment: text('segment'),
    notes: text('notes').default(''),
    createdAt,
    updatedAt,
  },
  (t) => [index('companies_name_idx').on(t.name)],
);

export const customers = pgTable(
  'customers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    externalId: text('external_id'),
    odinId: text('odin_id'),
    companyId: uuid('company_id').references(() => companies.id, { onDelete: 'set null' }),
    name: text('name').notNull(),
    phone: text('phone').notNull(),
    email: text('email'),
    document: text('document'),
    status: text('status').notNull().default('LEAD'), // LEAD | PROSPECT | CUSTOMER | INACTIVE
    source: text('source').notNull().default('WHATSAPP'),
    ownerId: uuid('owner_id').references(() => users.id, { onDelete: 'set null' }),
    tags: jsonb('tags').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    preferences: jsonb('preferences').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    notes: text('notes').notNull().default(''),
    marketingOptIn: boolean('marketing_opt_in').notNull().default(true),
    birthDate: date('birth_date'),
    lifetimeValueCents: integer('lifetime_value_cents').notNull().default(0),
    ordersCount: integer('orders_count').notNull().default(0),
    leadScore: integer('lead_score').notNull().default(0),
    leadScoreReasons: jsonb('lead_score_reasons').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    churnScore: integer('churn_score').notNull().default(0),
    churnScoreReasons: jsonb('churn_score_reasons').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    firstOrderAt: timestamp('first_order_at', { withTimezone: true }),
    lastOrderAt: timestamp('last_order_at', { withTimezone: true }),
    lastContactAt: timestamp('last_contact_at', { withTimezone: true }),
    isDemo: boolean('is_demo').notNull().default(false),
    createdAt,
    updatedAt,
  },
  (t) => [
    uniqueIndex('customers_phone_uq').on(t.phone),
    index('customers_name_idx').on(t.name),
    index('customers_company_idx').on(t.companyId),
    index('customers_lead_idx').on(t.leadScore),
  ],
);

export const addresses = pgTable(
  'addresses',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    customerId: uuid('customer_id')
      .notNull()
      .references(() => customers.id, { onDelete: 'cascade' }),
    label: text('label').default('Principal'),
    street: text('street').notNull(),
    number: text('number'),
    complement: text('complement'),
    district: text('district'),
    city: text('city'),
    state: text('state'),
    zip: text('zip'),
    reference: text('reference'),
    isDefault: boolean('is_default').notNull().default(false),
    createdAt,
    updatedAt,
  },
  (t) => [index('addresses_customer_idx').on(t.customerId)],
);

/* -------------------------------------------------------------- conversations */

export const conversations = pgTable(
  'conversations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    customerId: uuid('customer_id')
      .notNull()
      .references(() => customers.id, { onDelete: 'cascade' }),
    channel: text('channel').notNull().default('WHATSAPP'),
    status: text('status').notNull().default('OPEN'), // OPEN | WAITING | CLOSED
    mode: text('mode').notNull().default('AI'), // AI | HUMAN
    assignedToId: uuid('assigned_to_id').references(() => users.id, { onDelete: 'set null' }),
    priority: text('priority').notNull().default('NORMAL'),
    tags: jsonb('tags').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    unreadCount: integer('unread_count').notNull().default(0),
    summary: text('summary').notNull().default(''),
    sentiment: text('sentiment'),
    lastMessageAt: timestamp('last_message_at', { withTimezone: true }),
    createdAt,
    updatedAt,
  },
  (t) => [
    index('conversations_customer_idx').on(t.customerId),
    index('conversations_status_idx').on(t.status),
    index('conversations_last_msg_idx').on(t.lastMessageAt),
  ],
);

export const messages = pgTable(
  'messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    customerId: uuid('customer_id')
      .notNull()
      .references(() => customers.id, { onDelete: 'cascade' }),
    direction: text('direction').notNull(), // IN | OUT
    kind: text('kind').notNull().default('text'), // text|image|audio|document|location|contacts|template|system
    body: text('body').notNull().default(''),
    mediaUrl: text('media_url'),
    mediaMime: text('media_mime'),
    authorType: text('author_type').notNull().default('CUSTOMER'), // CUSTOMER | AI | USER | SYSTEM
    authorId: uuid('author_id').references(() => users.id, { onDelete: 'set null' }),
    providerId: text('provider_id'),
    /** sent | delivered | read | failed — mirrored from WhatsApp status webhooks */
    deliveryStatus: text('delivery_status'),
    failureReason: text('failure_reason'),
    mediaAssetId: uuid('media_asset_id'),
    transcription: text('transcription'),
    transcriptionStatus: text('transcription_status'),
    metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    createdAt,
  },
  (t) => [
    index('messages_conversation_idx').on(t.conversationId, t.createdAt),
    uniqueIndex('messages_provider_uq').on(t.providerId),
  ],
);

/* -------------------------------------------------------------------- catalog */

/**
 * Binários recebidos pelo WhatsApp. O arquivo fica no disco (MEDIA_DIR) e a linha
 * guarda só metadados — `storage_path` é sempre RELATIVO, nunca absoluto, para
 * que nenhum caminho vindo de fora possa escapar do diretório de mídia.
 */
export const mediaAssets = pgTable(
  'media_assets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    messageId: uuid('message_id').references(() => messages.id, { onDelete: 'cascade' }),
    customerId: uuid('customer_id').references(() => customers.id, { onDelete: 'cascade' }),
    providerMediaId: text('provider_media_id'),
    kind: text('kind').notNull(),
    mimeType: text('mime_type').notNull(),
    extension: text('extension').notNull().default(''),
    sizeBytes: integer('size_bytes').notNull().default(0),
    sha256: text('sha256'),
    storagePath: text('storage_path').notNull(),
    originalFilename: text('original_filename'),
    durationSeconds: integer('duration_seconds'),
    status: text('status').notNull().default('STORED'),
    error: text('error'),
    isDemo: boolean('is_demo').notNull().default(false),
    createdAt,
  },
  (t) => [
    uniqueIndex('media_assets_provider_uq').on(t.providerMediaId),
    index('media_assets_message_idx').on(t.messageId),
  ],
);

export const categories = pgTable('categories', {
  id: uuid('id').primaryKey().defaultRandom(),
  externalId: text('external_id'),
  name: text('name').notNull(),
  sortOrder: integer('sort_order').notNull().default(0),
  active: boolean('active').notNull().default(true),
  createdAt,
  updatedAt,
});

export const products = pgTable(
  'products',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    externalId: text('external_id'),
    odinId: text('odin_id'),
    categoryId: uuid('category_id').references(() => categories.id, { onDelete: 'set null' }),
    sku: text('sku'),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    imageUrl: text('image_url'),
    priceCents: integer('price_cents').notNull().default(0),
    /** SIMPLE | COMBO — combos expand into `comboItems` on the receipt. */
    kind: text('kind').notNull().default('SIMPLE'),
    productionSector: text('production_sector').notNull().default('KITCHEN'),
    available: boolean('available').notNull().default(true),
    active: boolean('active').notNull().default(true),
    upsellTags: jsonb('upsell_tags').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt,
    updatedAt,
  },
  (t) => [index('products_category_idx').on(t.categoryId), index('products_name_idx').on(t.name)],
);

/** Optional add-ons ("adicionais") and variations, either product-scoped or global. */
export const modifiers = pgTable(
  'modifiers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    productId: uuid('product_id').references(() => products.id, { onDelete: 'cascade' }),
    groupName: text('group_name').notNull().default('Adicionais'),
    name: text('name').notNull(),
    priceCents: integer('price_cents').notNull().default(0),
    /** ADDON = adds price; VARIANT = mutually-exclusive choice within groupName */
    kind: text('kind').notNull().default('ADDON'),
    groupKey: text('group_key').notNull().default('adicionais'),
    isRequired: boolean('is_required').notNull().default(false),
    minSelect: integer('min_select').notNull().default(0),
    maxSelect: integer('max_select').notNull().default(0),
    available: boolean('available').notNull().default(true),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt,
    updatedAt,
  },
  (t) => [index('modifiers_product_idx').on(t.productId)],
);

export const comboItems = pgTable(
  'combo_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    comboId: uuid('combo_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    productId: uuid('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    quantity: integer('quantity').notNull().default(1),
    sortOrder: integer('sort_order').notNull().default(0),
  },
  (t) => [index('combo_items_combo_idx').on(t.comboId)],
);

/* --------------------------------------------------------------------- orders */

export const orders = pgTable(
  'orders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    externalId: text('external_id'),
    odinId: text('odin_id'),
    /** Human-facing sequential number, unique per installation. */
    number: integer('number').notNull(),
    customerId: uuid('customer_id')
      .notNull()
      .references(() => customers.id, { onDelete: 'restrict' }),
    companyId: uuid('company_id').references(() => companies.id, { onDelete: 'set null' }),
    conversationId: uuid('conversation_id').references(() => conversations.id, { onDelete: 'set null' }),
    quoteId: uuid('quote_id'),
    status: text('status').notNull().default('DRAFT'),
    channel: text('channel').notNull().default('MANUAL'), // WHATSAPP | MANUAL | QUOTE
    createdByType: text('created_by_type').notNull().default('USER'), // USER | AI | SYSTEM
    createdById: uuid('created_by_id').references(() => users.id, { onDelete: 'set null' }),
    subtotalCents: integer('subtotal_cents').notNull().default(0),
    discountCents: integer('discount_cents').notNull().default(0),
    feeCents: integer('fee_cents').notNull().default(0),
    totalCents: integer('total_cents').notNull().default(0),
    paymentMethod: text('payment_method'),
    changeForCents: integer('change_for_cents'),
    deliveryAddress: text('delivery_address'),
    notes: text('notes').notNull().default(''),
    autoPrint: boolean('auto_print').notNull().default(true),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    cancelReason: text('cancel_reason'),
    isDemo: boolean('is_demo').notNull().default(false),
    createdAt,
    updatedAt,
  },
  (t) => [
    uniqueIndex('orders_number_uq').on(t.number),
    index('orders_customer_idx').on(t.customerId),
    index('orders_status_idx').on(t.status),
    index('orders_created_idx').on(t.createdAt),
  ],
);

export const orderItems = pgTable(
  'order_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    productId: uuid('product_id').references(() => products.id, { onDelete: 'set null' }),
    name: text('name').notNull(),
    productionSector: text('production_sector').notNull().default('KITCHEN'),
    quantity: integer('quantity').notNull().default(1),
    unitPriceCents: integer('unit_price_cents').notNull().default(0),
    /** (unit + modifiers) * quantity */
    totalCents: integer('total_cents').notNull().default(0),
    /** Operational note printed in bold on the production receipt (e.g. SEM CEBOLA). */
    notes: text('notes'),
    sortOrder: integer('sort_order').notNull().default(0),
  },
  (t) => [index('order_items_order_idx').on(t.orderId)],
);

export const orderItemModifiers = pgTable(
  'order_item_modifiers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderItemId: uuid('order_item_id')
      .notNull()
      .references(() => orderItems.id, { onDelete: 'cascade' }),
    modifierId: uuid('modifier_id').references(() => modifiers.id, { onDelete: 'set null' }),
    name: text('name').notNull(),
    priceCents: integer('price_cents').notNull().default(0),
    quantity: integer('quantity').notNull().default(1),
    kind: text('kind').notNull().default('ADDON'),
    groupKey: text('group_key'),
  },
  (t) => [index('order_item_modifiers_item_idx').on(t.orderItemId)],
);

export const orderStatusHistory = pgTable(
  'order_status_history',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    fromStatus: text('from_status'),
    toStatus: text('to_status').notNull(),
    actorType: text('actor_type').notNull().default('USER'),
    actorId: uuid('actor_id').references(() => users.id, { onDelete: 'set null' }),
    note: text('note'),
    createdAt,
  },
  (t) => [index('order_status_history_order_idx').on(t.orderId)],
);

/** Monotonic order-number allocator; a single row updated with `RETURNING`. */
export const counters = pgTable('counters', {
  key: text('key').primaryKey(),
  value: integer('value').notNull().default(0),
});

/* --------------------------------------------------------------------- quotes */

export const quotes = pgTable(
  'quotes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    externalId: text('external_id'),
    number: integer('number').notNull(),
    customerId: uuid('customer_id')
      .notNull()
      .references(() => customers.id, { onDelete: 'restrict' }),
    opportunityId: uuid('opportunity_id'),
    status: text('status').notNull().default('DRAFT'),
    subtotalCents: integer('subtotal_cents').notNull().default(0),
    discountCents: integer('discount_cents').notNull().default(0),
    totalCents: integer('total_cents').notNull().default(0),
    validUntil: timestamp('valid_until', { withTimezone: true }),
    notes: text('notes').notNull().default(''),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    rejectionReason: text('rejection_reason'),
    convertedOrderId: uuid('converted_order_id').references(() => orders.id, { onDelete: 'set null' }),
    createdById: uuid('created_by_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt,
    updatedAt,
  },
  (t) => [uniqueIndex('quotes_number_uq').on(t.number), index('quotes_customer_idx').on(t.customerId)],
);

export const quoteItems = pgTable(
  'quote_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    quoteId: uuid('quote_id')
      .notNull()
      .references(() => quotes.id, { onDelete: 'cascade' }),
    productId: uuid('product_id').references(() => products.id, { onDelete: 'set null' }),
    name: text('name').notNull(),
    quantity: integer('quantity').notNull().default(1),
    unitPriceCents: integer('unit_price_cents').notNull().default(0),
    totalCents: integer('total_cents').notNull().default(0),
    notes: text('notes'),
    sortOrder: integer('sort_order').notNull().default(0),
  },
  (t) => [index('quote_items_quote_idx').on(t.quoteId)],
);

/* ------------------------------------------------------------------- pipeline */

export const pipelineStages = pgTable('pipeline_stages', {
  id: uuid('id').primaryKey().defaultRandom(),
  key: text('key').notNull().unique(),
  label: text('label').notNull(),
  sortOrder: integer('sort_order').notNull().default(0),
  defaultProbability: integer('default_probability').notNull().default(10),
  isWon: boolean('is_won').notNull().default(false),
  isLost: boolean('is_lost').notNull().default(false),
  active: boolean('active').notNull().default(true),
  createdAt,
  updatedAt,
});

export const opportunities = pgTable(
  'opportunities',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    externalId: text('external_id'),
    customerId: uuid('customer_id')
      .notNull()
      .references(() => customers.id, { onDelete: 'cascade' }),
    companyId: uuid('company_id').references(() => companies.id, { onDelete: 'set null' }),
    ownerId: uuid('owner_id').references(() => users.id, { onDelete: 'set null' }),
    title: text('title').notNull(),
    stageKey: text('stage_key').notNull().default('NEW_LEAD'),
    valueCents: integer('value_cents').notNull().default(0),
    probability: integer('probability').notNull().default(10),
    source: text('source').notNull().default('WHATSAPP'),
    expectedCloseAt: timestamp('expected_close_at', { withTimezone: true }),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    lostReason: text('lost_reason'),
    notes: text('notes').notNull().default(''),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt,
    updatedAt,
  },
  (t) => [index('opportunities_stage_idx').on(t.stageKey), index('opportunities_customer_idx').on(t.customerId)],
);

export const opportunityActivities = pgTable(
  'opportunity_activities',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    opportunityId: uuid('opportunity_id')
      .notNull()
      .references(() => opportunities.id, { onDelete: 'cascade' }),
    type: text('type').notNull().default('NOTE'),
    description: text('description').notNull(),
    actorType: text('actor_type').notNull().default('USER'),
    actorId: uuid('actor_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt,
  },
  (t) => [index('opportunity_activities_opp_idx').on(t.opportunityId)],
);

/* ------------------------------------------------------------------ marketing */

export const campaigns = pgTable('campaigns', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  segmentKey: text('segment_key').notNull().default('ALL'),
  segmentFilters: jsonb('segment_filters').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
  templateName: text('template_name'),
  body: text('body').notNull(),
  status: text('status').notNull().default('DRAFT'), // DRAFT|SCHEDULED|SENDING|SENT|CANCELLED
  scheduledAt: timestamp('scheduled_at', { withTimezone: true }),
  startedAt: timestamp('started_at', { withTimezone: true }),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  audienceCount: integer('audience_count').notNull().default(0),
  sentCount: integer('sent_count').notNull().default(0),
  failedCount: integer('failed_count').notNull().default(0),
  replyCount: integer('reply_count').notNull().default(0),
  conversionCount: integer('conversion_count').notNull().default(0),
  revenueCents: integer('revenue_cents').notNull().default(0),
  timezone: text('timezone').notNull().default('America/Sao_Paulo'),
  ratePerMinute: integer('rate_per_minute').notNull().default(30),
  maxRecipients: integer('max_recipients'),
  lockedAt: timestamp('locked_at', { withTimezone: true }),
  lockedBy: text('locked_by'),
  lastError: text('last_error'),
  deliveredCount: integer('delivered_count').notNull().default(0),
  readCount: integer('read_count').notNull().default(0),
  createdById: uuid('created_by_id').references(() => users.id, { onDelete: 'set null' }),
  createdAt,
  updatedAt,
});

export const campaignRecipients = pgTable(
  'campaign_recipients',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    campaignId: uuid('campaign_id')
      .notNull()
      .references(() => campaigns.id, { onDelete: 'cascade' }),
    customerId: uuid('customer_id')
      .notNull()
      .references(() => customers.id, { onDelete: 'cascade' }),
    status: text('status').notNull().default('PENDING'), // PENDING|SENT|FAILED|SKIPPED
    error: text('error'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    repliedAt: timestamp('replied_at', { withTimezone: true }),
    convertedOrderId: uuid('converted_order_id').references(() => orders.id, { onDelete: 'set null' }),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
    providerMessageId: text('provider_message_id'),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    readAt: timestamp('read_at', { withTimezone: true }),
    createdAt,
  },
  (t) => [
    uniqueIndex('campaign_recipients_uq').on(t.campaignId, t.customerId),
    index('campaign_recipients_campaign_idx').on(t.campaignId),
  ],
);

/* ------------------------------------------------------- follow-ups & automation */

export const followups = pgTable(
  'followups',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    customerId: uuid('customer_id').references(() => customers.id, { onDelete: 'cascade' }),
    opportunityId: uuid('opportunity_id').references(() => opportunities.id, { onDelete: 'cascade' }),
    orderId: uuid('order_id').references(() => orders.id, { onDelete: 'set null' }),
    quoteId: uuid('quote_id').references(() => quotes.id, { onDelete: 'set null' }),
    title: text('title').notNull(),
    reason: text('reason').notNull().default(''),
    nextAction: text('next_action'),
    status: text('status').notNull().default('OPEN'), // OPEN|DONE|CANCELLED
    priority: text('priority').notNull().default('MEDIUM'), // LOW|MEDIUM|HIGH
    dueAt: timestamp('due_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    ownerId: uuid('owner_id').references(() => users.id, { onDelete: 'set null' }),
    createdByType: text('created_by_type').notNull().default('USER'),
    /** Guards against the automation engine creating the same follow-up twice. */
    dedupeKey: text('dedupe_key'),
    createdAt,
    updatedAt,
  },
  (t) => [
    uniqueIndex('followups_dedupe_uq').on(t.dedupeKey),
    index('followups_status_idx').on(t.status, t.dueAt),
    index('followups_customer_idx').on(t.customerId),
  ],
);

export const automations = pgTable('automations', {
  id: uuid('id').primaryKey().defaultRandom(),
  key: text('key').notNull().unique(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  trigger: text('trigger').notNull(),
  config: jsonb('config').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
  enabled: boolean('enabled').notNull().default(true),
  lastRunAt: timestamp('last_run_at', { withTimezone: true }),
  runCount: integer('run_count').notNull().default(0),
  createdAt,
  updatedAt,
});

export const automationRuns = pgTable(
  'automation_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    automationKey: text('automation_key').notNull(),
    trigger: text('trigger').notNull(),
    entity: text('entity'),
    entityId: uuid('entity_id'),
    outcome: text('outcome').notNull().default('OK'),
    detail: jsonb('detail').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    createdAt,
  },
  (t) => [index('automation_runs_key_idx').on(t.automationKey, t.createdAt)],
);

/* ------------------------------------------------------------------- printing */

export const printers = pgTable('printers', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  station: text('station').notNull().default('DEFAULT'),
  /** BRIDGE = local print-bridge agent; BROWSER = rendered in the browser; DEMO = simulated */
  transport: text('transport').notNull().default('DEMO'),
  paperWidth: text('paper_width').notNull().default('MM80'),
  /** Sectors this printer is responsible for; empty = customer/full receipts only. */
  sectors: jsonb('sectors').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  receiptKinds: jsonb('receipt_kinds').$type<string[]>().notNull().default(sql`'["CUSTOMER"]'::jsonb`),
  autoPrint: boolean('auto_print').notNull().default(true),
  copies: integer('copies').notNull().default(1),
  active: boolean('active').notNull().default(true),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
  createdAt,
  updatedAt,
});

export const printJobs = pgTable(
  'print_jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    printerId: uuid('printer_id').references(() => printers.id, { onDelete: 'set null' }),
    receiptKind: text('receipt_kind').notNull().default('CUSTOMER'),
    sector: text('sector'),
    paperWidth: text('paper_width').notNull().default('MM80'),
    status: text('status').notNull().default('QUEUED'),
    copies: integer('copies').notNull().default(1),
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(3),
    /** Pre-rendered plain-text receipt: what the printer will actually emit. */
    content: text('content').notNull().default(''),
    isReprint: boolean('is_reprint').notNull().default(false),
    /**
     * Deduplication key. A UNIQUE index on this column is what makes it impossible
     * to accidentally queue the same automatic via twice for the same order.
     */
    dedupeKey: text('dedupe_key'),
    requestedByType: text('requested_by_type').notNull().default('SYSTEM'),
    requestedById: uuid('requested_by_id').references(() => users.id, { onDelete: 'set null' }),
    station: text('station'),
    error: text('error'),
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    printedAt: timestamp('printed_at', { withTimezone: true }),
    createdAt,
    updatedAt,
  },
  (t) => [
    uniqueIndex('print_jobs_dedupe_uq').on(t.dedupeKey),
    index('print_jobs_status_idx').on(t.status, t.createdAt),
    index('print_jobs_order_idx').on(t.orderId),
  ],
);

export const printEvents = pgTable(
  'print_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    printJobId: uuid('print_job_id')
      .notNull()
      .references(() => printJobs.id, { onDelete: 'cascade' }),
    orderId: uuid('order_id').notNull(),
    event: text('event').notNull(),
    actorType: text('actor_type').notNull().default('SYSTEM'),
    actorId: uuid('actor_id').references(() => users.id, { onDelete: 'set null' }),
    printerId: uuid('printer_id'),
    station: text('station'),
    detail: text('detail'),
    createdAt,
  },
  (t) => [index('print_events_job_idx').on(t.printJobId), index('print_events_order_idx').on(t.orderId)],
);

/* ---------------------------------------------------------------- ai & audit */

/**
 * Every structured tool the model asked for, and what the server actually did.
 * This is the audit trail behind "the AI may never claim an action it did not perform".
 */
export const aiToolCalls = pgTable(
  'ai_tool_calls',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    conversationId: uuid('conversation_id').references(() => conversations.id, { onDelete: 'cascade' }),
    customerId: uuid('customer_id').references(() => customers.id, { onDelete: 'cascade' }),
    toolName: text('tool_name').notNull(),
    arguments: jsonb('arguments').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    result: jsonb('result').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    ok: boolean('ok').notNull().default(true),
    error: text('error'),
    provider: text('provider'),
    model: text('model'),
    durationMs: integer('duration_ms'),
    createdAt,
  },
  (t) => [index('ai_tool_calls_conversation_idx').on(t.conversationId)],
);

export const auditLog = pgTable(
  'audit_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    actorType: text('actor_type').notNull().default('USER'),
    actorId: uuid('actor_id').references(() => users.id, { onDelete: 'set null' }),
    actorLabel: text('actor_label'),
    action: text('action').notNull(),
    entity: text('entity').notNull(),
    entityId: text('entity_id'),
    data: jsonb('data').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    ip: text('ip'),
    createdAt,
  },
  (t) => [index('audit_log_entity_idx').on(t.entity, t.entityId), index('audit_log_created_idx').on(t.createdAt)],
);

export const settings = pgTable('settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').$type<unknown>().notNull(),
  updatedAt,
});

/* ---------------------------------------------------------------- integration */

/**
 * Outbox of domain events. Nothing consumes it today; when ODIN exposes its API
 * a worker drains this table. Keeping it filled from day one means no historical
 * gap at integration time (§41).
 */
export const integrationEvents = pgTable(
  'integration_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    topic: text('topic').notNull(),
    entity: text('entity').notNull(),
    entityId: text('entity_id'),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    status: text('status').notNull().default('PENDING'), // PENDING|DELIVERED|FAILED
    attempts: integer('attempts').notNull().default(0),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    error: text('error'),
    createdAt,
  },
  (t) => [index('integration_events_status_idx').on(t.status, t.createdAt)],
);

/** Replay protection for inbound webhooks and integration writes. */
export const idempotencyKeys = pgTable('idempotency_keys', {
  key: text('key').primaryKey(),
  scope: text('scope').notNull(),
  responseBody: jsonb('response_body').$type<unknown>(),
  createdAt,
});

/* ------------------------------------------------------------------ relations */

export const customersRelations = relations(customers, ({ one, many }) => ({
  company: one(companies, { fields: [customers.companyId], references: [companies.id] }),
  owner: one(users, { fields: [customers.ownerId], references: [users.id] }),
  addresses: many(addresses),
  conversations: many(conversations),
  orders: many(orders),
  opportunities: many(opportunities),
}));

export const conversationsRelations = relations(conversations, ({ one, many }) => ({
  customer: one(customers, { fields: [conversations.customerId], references: [customers.id] }),
  assignedTo: one(users, { fields: [conversations.assignedToId], references: [users.id] }),
  messages: many(messages),
}));

export const messagesRelations = relations(messages, ({ one }) => ({
  conversation: one(conversations, { fields: [messages.conversationId], references: [conversations.id] }),
}));

export const ordersRelations = relations(orders, ({ one, many }) => ({
  customer: one(customers, { fields: [orders.customerId], references: [customers.id] }),
  items: many(orderItems),
  history: many(orderStatusHistory),
  printJobs: many(printJobs),
}));

export const orderItemsRelations = relations(orderItems, ({ one, many }) => ({
  order: one(orders, { fields: [orderItems.orderId], references: [orders.id] }),
  modifiers: many(orderItemModifiers),
}));

export const quotesRelations = relations(quotes, ({ one, many }) => ({
  customer: one(customers, { fields: [quotes.customerId], references: [customers.id] }),
  items: many(quoteItems),
}));

export const productsRelations = relations(products, ({ one, many }) => ({
  category: one(categories, { fields: [products.categoryId], references: [categories.id] }),
  modifiers: many(modifiers),
}));

export const opportunitiesRelations = relations(opportunities, ({ one, many }) => ({
  customer: one(customers, { fields: [opportunities.customerId], references: [customers.id] }),
  owner: one(users, { fields: [opportunities.ownerId], references: [users.id] }),
  activities: many(opportunityActivities),
}));

export const printJobsRelations = relations(printJobs, ({ one, many }) => ({
  order: one(orders, { fields: [printJobs.orderId], references: [orders.id] }),
  printer: one(printers, { fields: [printJobs.printerId], references: [printers.id] }),
  events: many(printEvents),
}));

export type User = typeof users.$inferSelect;
export type Customer = typeof customers.$inferSelect;
export type Conversation = typeof conversations.$inferSelect;
export type Message = typeof messages.$inferSelect;
export type Product = typeof products.$inferSelect;
export type Order = typeof orders.$inferSelect;
export type OrderItem = typeof orderItems.$inferSelect;
export type Quote = typeof quotes.$inferSelect;
export type Opportunity = typeof opportunities.$inferSelect;
export type Campaign = typeof campaigns.$inferSelect;
export type Followup = typeof followups.$inferSelect;
export type Printer = typeof printers.$inferSelect;
export type PrintJob = typeof printJobs.$inferSelect;
