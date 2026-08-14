import { and, eq, sql } from 'drizzle-orm';
import { getDb } from '../../db/client.js';
import { campaignRecipients, campaigns, customers } from '../../db/schema.js';
import { badRequest, notFound } from '../../core/errors.js';
import { audit, type Actor } from '../../core/audit.js';
import { logger } from '../../core/logger.js';
import type { SegmentKey } from '../../../shared/domain.js';
import { ensureOpenConversation, sendAndRecord } from '../conversations/service.js';

export interface SegmentMember {
  id: string;
  name: string;
  phone: string;
  leadScore: number;
  churnScore: number;
  ordersCount: number;
}

/**
 * Resolves a segment to concrete customers.
 *
 * `marketing_opt_in` is filtered here rather than at send time, so a preview and
 * the actual send always agree on the audience, and consent is respected in both.
 */
export async function buildSegment(key: SegmentKey): Promise<SegmentMember[]> {
  const db = getDb();

  const conditions = [eq(customers.marketingOptIn, true)];

  switch (key) {
    case 'NEW':
      conditions.push(sql`${customers.ordersCount} <= 1`);
      break;
    case 'RECURRING':
      conditions.push(sql`${customers.ordersCount} >= 3`);
      break;
    case 'VIP':
      conditions.push(sql`${customers.lifetimeValueCents} >= 50000 OR ${customers.tags} ? 'vip'`);
      break;
    case 'INACTIVE':
      conditions.push(sql`${customers.lastOrderAt} IS NULL OR ${customers.lastOrderAt} < now() - interval '30 days'`);
      break;
    case 'HOT_LEADS':
      conditions.push(sql`${customers.leadScore} >= 60`);
      break;
    case 'CHURN_RISK':
      conditions.push(sql`${customers.churnScore} >= 65`);
      break;
    case 'CORPORATE':
      conditions.push(sql`${customers.companyId} IS NOT NULL`);
      break;
    case 'ALL':
    default:
      break;
  }

  return db
    .select({
      id: customers.id,
      name: customers.name,
      phone: customers.phone,
      leadScore: customers.leadScore,
      churnScore: customers.churnScore,
      ordersCount: customers.ordersCount,
    })
    .from(customers)
    .where(and(...conditions))
    .limit(1000);
}

/** Substitutes the supported merge fields in a campaign body. */
function renderBody(template: string, member: SegmentMember): string {
  return template
    .replaceAll('{{nome}}', member.name.split(' ')[0])
    .replaceAll('{{nome_completo}}', member.name)
    .replaceAll('{{pedidos}}', String(member.ordersCount));
}

export interface SendResult {
  campaignId: string;
  audience: number;
  sent: number;
  failed: number;
  skipped: number;
  demo: boolean;
}

/**
 * Sends a campaign to its segment.
 *
 * Recipients are recorded with a UNIQUE (campaign, customer) index, so re-running
 * a send never messages the same person twice for the same campaign (§21 "nunca
 * bombardear cliente").
 */
export async function sendCampaign(campaignId: string, actor: Actor): Promise<SendResult> {
  const db = getDb();
  const [campaign] = await db.select().from(campaigns).where(eq(campaigns.id, campaignId)).limit(1);
  if (!campaign) throw notFound('Campanha não encontrada.');
  if (campaign.status === 'SENDING') throw badRequest('Esta campanha já está em envio.');
  if (campaign.status === 'SENT') throw badRequest('Esta campanha já foi enviada.');

  const audience = await buildSegment(campaign.segmentKey as SegmentKey);

  await db
    .update(campaigns)
    .set({ status: 'SENDING', startedAt: new Date(), audienceCount: audience.length, updatedAt: new Date() })
    .where(eq(campaigns.id, campaignId));

  let sent = 0;
  let failed = 0;
  let skipped = 0;
  let demo = false;

  for (const member of audience) {
    const claimed = await db
      .insert(campaignRecipients)
      .values({ campaignId, customerId: member.id, status: 'PENDING' })
      .onConflictDoNothing({ target: [campaignRecipients.campaignId, campaignRecipients.customerId] })
      .returning({ id: campaignRecipients.id });

    if (!claimed.length) {
      skipped += 1;
      continue;
    }

    try {
      const conversationId = await ensureOpenConversation(member.id);
      const result = await sendAndRecord(
        conversationId,
        member.id,
        { type: 'text', body: renderBody(campaign.body, member) },
        { type: 'SYSTEM' },
      );
      demo = demo || result.demo;

      if (result.ok) {
        sent += 1;
        await db
          .update(campaignRecipients)
          .set({ status: 'SENT', sentAt: new Date() })
          .where(eq(campaignRecipients.id, claimed[0].id));
      } else {
        failed += 1;
        await db
          .update(campaignRecipients)
          .set({ status: 'FAILED', error: result.error ?? 'falha no envio' })
          .where(eq(campaignRecipients.id, claimed[0].id));
      }
    } catch (err) {
      failed += 1;
      logger.error({ err: (err as Error).message, customerId: member.id }, 'falha ao enviar campanha');
      await db
        .update(campaignRecipients)
        .set({ status: 'FAILED', error: (err as Error).message })
        .where(eq(campaignRecipients.id, claimed[0].id));
    }
  }

  await db
    .update(campaigns)
    .set({
      status: 'SENT',
      finishedAt: new Date(),
      sentCount: sql`${campaigns.sentCount} + ${sent}`,
      failedCount: sql`${campaigns.failedCount} + ${failed}`,
      updatedAt: new Date(),
    })
    .where(eq(campaigns.id, campaignId));

  await audit(actor, 'SEND', 'campaign', campaignId, { audience: audience.length, sent, failed, skipped });

  return { campaignId, audience: audience.length, sent, failed, skipped, demo };
}
