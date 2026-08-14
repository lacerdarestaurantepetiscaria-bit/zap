import { eq } from 'drizzle-orm';
import { getDb } from '../../db/client.js';
import { conversations } from '../../db/schema.js';
import { env } from '../../config/env.js';
import { logger } from '../../core/logger.js';
import { normalizePhone } from '../../../shared/domain.js';
import {
  ensureCustomerByPhone,
  ensureOpenConversation,
  recordMessage,
  refreshCustomerSignals,
  sendAndRecord,
} from '../conversations/service.js';
import { resolveFollowupsOnReply } from '../followups/service.js';
import { generateReply } from '../ai/agent.js';
import { ingestMedia, isMediaKind, type IngestResult } from './ingest-media.js';

export interface InboundInput {
  phone: string;
  name?: string;
  text: string;
  kind?: string;
  providerId?: string | null;
  mediaUrl?: string | null;
  mediaMime?: string | null;
  /** Identificador da mídia na Meta, usado para baixar o binário. */
  providerMediaId?: string | null;
  filename?: string | null;
  durationSeconds?: number | null;
}

export interface InboundResult {
  duplicate: boolean;
  customerId: string;
  conversationId: string;
  customerCreated: boolean;
  aiHandled: boolean;
  reply: string | null;
  mediaAssetId: string | null;
  transcriptionStatus: string | null;
}

/**
 * The single entry point for an incoming customer message — used identically by
 * the Meta webhook and by the inbox simulator, so the simulated path exercises
 * the real code (§32).
 *
 * Flow: identify/create customer → open conversation → persist message →
 * refresh scores → close stale follow-ups → hand to the AI only if the
 * conversation is in AI mode.
 */
export async function handleInbound(input: InboundInput): Promise<InboundResult> {
  const db = getDb();
  const phone = normalizePhone(input.phone);

  const { customerId, created } = await ensureCustomerByPhone(phone, input.name || 'Cliente WhatsApp');
  const conversationId = await ensureOpenConversation(customerId);

  const saved = await recordMessage({
    conversationId,
    customerId,
    direction: 'IN',
    body: input.text,
    kind: input.kind ?? 'text',
    authorType: 'CUSTOMER',
    providerId: input.providerId ?? null,
    mediaUrl: input.mediaUrl ?? null,
    mediaMime: input.mediaMime ?? null,
  });

  // Meta retries webhooks; a duplicate provider id must not trigger a second reply.
  if (!saved) {
    logger.debug({ providerId: input.providerId }, 'mensagem duplicada ignorada');
    return {
      duplicate: true,
      customerId,
      conversationId,
      customerCreated: false,
      aiHandled: false,
      reply: null,
      mediaAssetId: null,
      transcriptionStatus: null,
    };
  }

  /*
   * Mídia: baixa o binário (ou gera o equivalente em demonstração), valida e
   * vincula à mensagem. Áudio é transcrito e a transcrição passa a ser o texto
   * que a IA recebe — sem transcrição, a IA não recebe conteúdo inventado.
   */
  let textForAgent = input.text;
  let mediaIngest: IngestResult | null = null;

  if (input.kind && isMediaKind(input.kind)) {
    mediaIngest = await ingestMedia({
      messageId: saved.id,
      customerId,
      kind: input.kind,
      providerMediaId: input.providerMediaId ?? null,
      declaredMime: input.mediaMime ?? null,
      filename: input.filename ?? null,
      durationSeconds: input.durationSeconds ?? null,
    });

    if (mediaIngest.effectiveText) textForAgent = mediaIngest.effectiveText;
  }

  await refreshCustomerSignals(customerId);
  await resolveFollowupsOnReply(customerId);

  const [conv] = await db
    .select({ mode: conversations.mode })
    .from(conversations)
    .where(eq(conversations.id, conversationId))
    .limit(1);

  // A human who took over silences the AI immediately (§8).
  if (conv?.mode !== 'AI' || !env.AI_AUTO_REPLY) {
    return {
      duplicate: false,
      customerId,
      conversationId,
      customerCreated: created,
      aiHandled: false,
      reply: null,
      mediaAssetId: mediaIngest?.mediaAssetId ?? null,
      transcriptionStatus: mediaIngest?.transcription?.status ?? null,
    };
  }

  // Áudio sem transcrição: a IA não deve adivinhar o conteúdo.
  if (mediaIngest && mediaIngest.transcription && mediaIngest.transcription.status !== 'DONE') {
    const aviso =
      'Recebi seu áudio, mas não consegui ouvi-lo automaticamente agora. Pode me escrever em texto, por favor?';
    await sendAndRecord(conversationId, customerId, { type: 'text', body: aviso }, { type: 'SYSTEM' });
    return {
      duplicate: false,
      customerId,
      conversationId,
      customerCreated: created,
      aiHandled: false,
      reply: aviso,
      mediaAssetId: mediaIngest.mediaAssetId,
      transcriptionStatus: mediaIngest.transcription.status,
    };
  }

  const reply = await generateReply(textForAgent, { customerId, conversationId });

  await sendAndRecord(conversationId, customerId, { type: 'text', body: reply.text }, { type: 'AI' });

  return {
    duplicate: false,
    customerId,
    conversationId,
    customerCreated: created,
    aiHandled: true,
    reply: reply.text,
    mediaAssetId: mediaIngest?.mediaAssetId ?? null,
    transcriptionStatus: mediaIngest?.transcription?.status ?? null,
  };
}
