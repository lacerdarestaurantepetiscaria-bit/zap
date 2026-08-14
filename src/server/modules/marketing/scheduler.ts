import { randomUUID } from 'node:crypto';
import { and, eq, isNull, lte, or, sql } from 'drizzle-orm';
import { getDb } from '../../db/client.js';
import { campaignRecipients, campaigns, customers } from '../../db/schema.js';
import { env } from '../../config/env.js';
import { logger } from '../../core/logger.js';
import { audit, type Actor } from '../../core/audit.js';
import { badRequest, notFound } from '../../core/errors.js';
import type { SegmentKey } from '../../../shared/domain.js';
import { ensureOpenConversation, sendAndRecord } from '../conversations/service.js';
import { resolveAudience, segmentDefinitionSchema, type SegmentDefinition } from './segments.js';

/**
 * Agendamento e envio de campanhas, dentro do próprio monólito.
 *
 * Duas garantias sustentam tudo:
 *
 * 1. **Público materializado antes do envio.** Ao iniciar, a campanha grava uma
 *    linha por destinatário em `campaign_recipients`, protegida por índice único
 *    (campanha, cliente). O envio depois consome essas linhas. Um restart no meio
 *    do processo reencontra as linhas já marcadas como SENT e continua de onde
 *    parou — nunca reenvia.
 *
 * 2. **Trava cooperativa por campanha.** `locked_at`/`locked_by` são tomados com
 *    UPDATE condicional, então dois ciclos simultâneos (ou duas instâncias) não
 *    processam a mesma campanha.
 */

export const CAMPAIGN_STATUSES = [
  'DRAFT',
  'SCHEDULED',
  'RUNNING',
  'PAUSED',
  'COMPLETED',
  'CANCELLED',
  'FAILED',
] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

const INSTANCE_ID = randomUUID();
const LOCK_TTL_MS = 5 * 60_000;
const MAX_ATTEMPTS = 3;

/** Materializa o público. Idempotente: rodar de novo não duplica destinatário. */
export async function materializeAudience(campaignId: string): Promise<number> {
  const db = getDb();
  const [campaign] = await db.select().from(campaigns).where(eq(campaigns.id, campaignId)).limit(1);
  if (!campaign) throw notFound('Campanha não encontrada.');

  const definition = parseDefinition(campaign.segmentFilters);
  const audience = await resolveAudience(
    campaign.segmentKey as SegmentKey,
    definition,
    campaign.maxRecipients ?? 5000,
  );

  let inserted = 0;
  for (const member of audience) {
    const rows = await db
      .insert(campaignRecipients)
      .values({ campaignId, customerId: member.id, status: 'PENDING', nextAttemptAt: new Date() })
      .onConflictDoNothing({ target: [campaignRecipients.campaignId, campaignRecipients.customerId] })
      .returning({ id: campaignRecipients.id });
    if (rows.length) inserted += 1;
  }

  await db
    .update(campaigns)
    .set({ audienceCount: audience.length, updatedAt: new Date() })
    .where(eq(campaigns.id, campaignId));

  return inserted;
}

function parseDefinition(raw: unknown): SegmentDefinition | null {
  const parsed = segmentDefinitionSchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : null;
}

export interface ScheduleInput {
  scheduledAt: Date;
  timezone?: string;
  ratePerMinute?: number;
  maxRecipients?: number | null;
}

export async function scheduleCampaign(campaignId: string, input: ScheduleInput, actor: Actor): Promise<void> {
  const db = getDb();
  const [campaign] = await db.select().from(campaigns).where(eq(campaigns.id, campaignId)).limit(1);
  if (!campaign) throw notFound('Campanha não encontrada.');
  if (!['DRAFT', 'SCHEDULED', 'PAUSED'].includes(campaign.status)) {
    throw badRequest(`Campanha em status ${campaign.status} não pode ser agendada.`);
  }

  await db
    .update(campaigns)
    .set({
      status: 'SCHEDULED',
      scheduledAt: input.scheduledAt,
      timezone: input.timezone ?? campaign.timezone,
      ratePerMinute: input.ratePerMinute ?? campaign.ratePerMinute,
      maxRecipients: input.maxRecipients ?? campaign.maxRecipients,
      lastError: null,
      updatedAt: new Date(),
    })
    .where(eq(campaigns.id, campaignId));

  await audit(actor, 'SCHEDULE', 'campaign', campaignId, { scheduledAt: input.scheduledAt.toISOString() });
}

export async function setCampaignStatus(
  campaignId: string,
  status: Extract<CampaignStatus, 'PAUSED' | 'CANCELLED' | 'SCHEDULED'>,
  actor: Actor,
): Promise<void> {
  const db = getDb();
  const [campaign] = await db.select().from(campaigns).where(eq(campaigns.id, campaignId)).limit(1);
  if (!campaign) throw notFound('Campanha não encontrada.');
  if (['COMPLETED', 'CANCELLED'].includes(campaign.status)) {
    throw badRequest(`Campanha já está ${campaign.status}.`);
  }

  await db
    .update(campaigns)
    .set({ status, lockedAt: null, lockedBy: null, updatedAt: new Date() })
    .where(eq(campaigns.id, campaignId));

  await audit(actor, `CAMPAIGN_${status}`, 'campaign', campaignId, {});
}

/** Toma a trava da campanha. Retorna false se outro processo já a possui. */
async function acquireLock(campaignId: string): Promise<boolean> {
  const db = getDb();
  const staleBefore = new Date(Date.now() - LOCK_TTL_MS);

  const claimed = await db
    .update(campaigns)
    .set({ lockedAt: new Date(), lockedBy: INSTANCE_ID })
    .where(
      and(
        eq(campaigns.id, campaignId),
        or(isNull(campaigns.lockedAt), lte(campaigns.lockedAt, staleBefore)),
      ),
    )
    .returning({ id: campaigns.id });

  return claimed.length > 0;
}

async function releaseLock(campaignId: string): Promise<void> {
  await getDb()
    .update(campaigns)
    .set({ lockedAt: null, lockedBy: null })
    .where(eq(campaigns.id, campaignId));
}

export interface DispatchResult {
  campaignId: string;
  processed: number;
  sent: number;
  failed: number;
  retryScheduled: number;
  remaining: number;
  status: CampaignStatus;
  demo: boolean;
}

/**
 * Envia um lote da campanha, respeitando o limite por minuto.
 * Chamado pelo ciclo do scheduler e também manualmente pela interface.
 */
export async function dispatchCampaignBatch(campaignId: string): Promise<DispatchResult> {
  const db = getDb();

  if (!(await acquireLock(campaignId))) {
    logger.debug({ campaignId }, 'campanha já está sendo processada por outro ciclo');
    const [current] = await db.select().from(campaigns).where(eq(campaigns.id, campaignId)).limit(1);
    return {
      campaignId,
      processed: 0,
      sent: 0,
      failed: 0,
      retryScheduled: 0,
      remaining: 0,
      status: (current?.status ?? 'RUNNING') as CampaignStatus,
      demo: false,
    };
  }

  try {
    const [campaign] = await db.select().from(campaigns).where(eq(campaigns.id, campaignId)).limit(1);
    if (!campaign) throw notFound('Campanha não encontrada.');

    if (!['SCHEDULED', 'RUNNING'].includes(campaign.status)) {
      return {
        campaignId,
        processed: 0,
        sent: 0,
        failed: 0,
        retryScheduled: 0,
        remaining: 0,
        status: campaign.status as CampaignStatus,
        demo: false,
      };
    }

    if (campaign.status === 'SCHEDULED') {
      await materializeAudience(campaignId);
      await db
        .update(campaigns)
        .set({ status: 'RUNNING', startedAt: campaign.startedAt ?? new Date(), updatedAt: new Date() })
        .where(eq(campaigns.id, campaignId));
    }

    // Lote proporcional ao rate limit — o ciclo roda a cada 30s por padrão.
    const batchSize = Math.max(1, Math.ceil((campaign.ratePerMinute * env.CAMPAIGN_SCHEDULER_INTERVAL_MS) / 60_000));

    const pending = await db
      .select({
        id: campaignRecipients.id,
        customerId: campaignRecipients.customerId,
        attempts: campaignRecipients.attempts,
      })
      .from(campaignRecipients)
      .where(
        and(
          eq(campaignRecipients.campaignId, campaignId),
          eq(campaignRecipients.status, 'PENDING'),
          or(isNull(campaignRecipients.nextAttemptAt), lte(campaignRecipients.nextAttemptAt, new Date())),
        ),
      )
      .limit(batchSize);

    let sent = 0;
    let failed = 0;
    let retryScheduled = 0;
    let demo = false;

    for (const recipient of pending) {
      // Marca como SENDING antes de enviar: se o processo cair no meio, a linha
      // não volta para PENDING sozinha e não gera envio duplicado.
      const claimed = await db
        .update(campaignRecipients)
        .set({ status: 'SENDING', attempts: recipient.attempts + 1 })
        .where(and(eq(campaignRecipients.id, recipient.id), eq(campaignRecipients.status, 'PENDING')))
        .returning({ id: campaignRecipients.id });

      if (!claimed.length) continue;

      try {
        const body = await renderForCustomer(campaign.body, recipient.customerId);
        const conversationId = await ensureOpenConversation(recipient.customerId);
        const result = await sendAndRecord(
          conversationId,
          recipient.customerId,
          { type: 'text', body },
          { type: 'SYSTEM' },
        );
        demo = demo || result.demo;

        if (result.ok) {
          await db
            .update(campaignRecipients)
            .set({ status: 'SENT', sentAt: new Date(), error: null })
            .where(eq(campaignRecipients.id, recipient.id));
          sent += 1;
        } else {
          throw new Error(result.error ?? 'falha no envio');
        }
      } catch (err) {
        const message = (err as Error).message;
        const attempts = recipient.attempts + 1;

        if (attempts >= MAX_ATTEMPTS) {
          await db
            .update(campaignRecipients)
            .set({ status: 'FAILED', error: message })
            .where(eq(campaignRecipients.id, recipient.id));
          failed += 1;
        } else {
          // Backoff exponencial: 1min, 4min, 9min.
          const delayMs = attempts * attempts * 60_000;
          await db
            .update(campaignRecipients)
            .set({ status: 'PENDING', error: message, nextAttemptAt: new Date(Date.now() + delayMs) })
            .where(eq(campaignRecipients.id, recipient.id));
          retryScheduled += 1;
        }
      }
    }

    const [counts] = await db
      .select({
        remaining: sql<number>`count(*) filter (where status = 'PENDING')::int`,
        sentTotal: sql<number>`count(*) filter (where status = 'SENT')::int`,
        failedTotal: sql<number>`count(*) filter (where status = 'FAILED')::int`,
      })
      .from(campaignRecipients)
      .where(eq(campaignRecipients.campaignId, campaignId));

    const finished = counts.remaining === 0;

    await db
      .update(campaigns)
      .set({
        sentCount: counts.sentTotal,
        failedCount: counts.failedTotal,
        status: finished ? 'COMPLETED' : 'RUNNING',
        finishedAt: finished ? new Date() : null,
        updatedAt: new Date(),
      })
      .where(eq(campaigns.id, campaignId));

    return {
      campaignId,
      processed: pending.length,
      sent,
      failed,
      retryScheduled,
      remaining: counts.remaining,
      status: finished ? 'COMPLETED' : 'RUNNING',
      demo,
    };
  } finally {
    await releaseLock(campaignId);
  }
}

async function renderForCustomer(template: string, customerId: string): Promise<string> {
  const [row] = await getDb()
    .select({ name: customers.name, ordersCount: customers.ordersCount })
    .from(customers)
    .where(eq(customers.id, customerId))
    .limit(1);

  const name = row?.name ?? 'cliente';
  return template
    .replaceAll('{{nome}}', name.split(' ')[0])
    .replaceAll('{{nome_completo}}', name)
    .replaceAll('{{pedidos}}', String(row?.ordersCount ?? 0));
}

/** Um ciclo do scheduler: pega campanhas devidas e despacha um lote de cada. */
export async function runCampaignScheduler(): Promise<DispatchResult[]> {
  const db = getDb();
  const now = new Date();

  const due = await db
    .select({ id: campaigns.id })
    .from(campaigns)
    .where(
      or(
        and(eq(campaigns.status, 'SCHEDULED'), lte(campaigns.scheduledAt, now)),
        eq(campaigns.status, 'RUNNING'),
      ),
    )
    .limit(20);

  const results: DispatchResult[] = [];
  for (const campaign of due) {
    try {
      results.push(await dispatchCampaignBatch(campaign.id));
    } catch (err) {
      const message = (err as Error).message;
      logger.error({ err: message, campaignId: campaign.id }, 'falha no ciclo de campanha');
      await db
        .update(campaigns)
        .set({ status: 'FAILED', lastError: message, updatedAt: new Date() })
        .where(eq(campaigns.id, campaign.id));
    }
  }

  return results;
}
