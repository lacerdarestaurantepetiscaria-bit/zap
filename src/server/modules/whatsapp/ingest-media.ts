import { eq } from 'drizzle-orm';
import { getDb } from '../../db/client.js';
import { mediaAssets, messages } from '../../db/schema.js';
import { env } from '../../config/env.js';
import { logger } from '../../core/logger.js';
import { demoBuffer, storeMedia, type MediaKind } from '../media/service.js';
import { downloadWhatsAppMedia } from './media.js';
import { transcribeAudio, type TranscriptionResult } from '../ai/transcription.js';

/**
 * Baixa (ou simula) o binário de uma mídia recebida e o vincula à mensagem.
 *
 * Nunca lança: uma falha de download não pode derrubar o atendimento. O erro é
 * registrado na própria linha de mídia e a conversa segue com o aviso visível.
 */

export interface IngestResult {
  mediaAssetId: string | null;
  transcription: TranscriptionResult | null;
  /** Texto que deve substituir o corpo da mensagem, quando houver transcrição. */
  effectiveText: string | null;
  demo: boolean;
  error: string | null;
}

const KINDS: MediaKind[] = ['image', 'audio', 'video', 'document', 'sticker'];

export function isMediaKind(kind: string): kind is MediaKind {
  return KINDS.includes(kind as MediaKind);
}

export async function ingestMedia(params: {
  messageId: string;
  customerId: string;
  kind: MediaKind;
  providerMediaId?: string | null;
  declaredMime?: string | null;
  filename?: string | null;
  durationSeconds?: number | null;
}): Promise<IngestResult> {
  const db = getDb();
  const demo = !env.whatsappConfigured || !env.WHATSAPP_MEDIA_DOWNLOAD || !params.providerMediaId;

  let buffer: Buffer;
  let mime: string | undefined;

  try {
    if (demo) {
      // Modo demonstração: gera um arquivo real e válido do tipo correspondente,
      // para que armazenamento, validação e exibição sejam exercitados de verdade.
      const generated = demoBuffer(params.kind);
      buffer = generated.buffer;
      mime = generated.mime;
    } else {
      const fetched = await downloadWhatsAppMedia(params.providerMediaId!, params.kind);
      buffer = fetched.buffer;
      mime = fetched.mimeType ?? params.declaredMime ?? undefined;
    }
  } catch (err) {
    const message = (err as Error).message;
    logger.error({ err: message, kind: params.kind }, 'falha ao obter mídia');
    return { mediaAssetId: null, transcription: null, effectiveText: null, demo, error: message };
  }

  let stored;
  try {
    stored = await storeMedia({
      buffer,
      kind: params.kind,
      declaredMime: mime ?? params.declaredMime ?? undefined,
      originalFilename: params.filename ?? null,
      providerMediaId: params.providerMediaId ?? null,
      customerId: params.customerId,
      messageId: params.messageId,
      durationSeconds: params.durationSeconds ?? null,
      isDemo: demo,
    });
  } catch (err) {
    const message = (err as Error).message;
    logger.warn({ err: message, kind: params.kind }, 'mídia recusada na validação');
    return { mediaAssetId: null, transcription: null, effectiveText: null, demo, error: message };
  }

  await db.update(messages).set({ mediaAssetId: stored.id }).where(eq(messages.id, params.messageId));
  await db.update(mediaAssets).set({ messageId: params.messageId }).where(eq(mediaAssets.id, stored.id));

  // Áudio segue para transcrição; o resto para por aqui.
  if (params.kind !== 'audio') {
    return { mediaAssetId: stored.id, transcription: null, effectiveText: null, demo, error: null };
  }

  const transcription = await transcribeAudio(buffer, stored.mimeType, `audio.${stored.extension}`);

  await db
    .update(messages)
    .set({
      transcription: transcription.text,
      transcriptionStatus: transcription.status,
      body: transcription.status === 'DONE' ? transcription.text! : `[áudio] ${transcription.note}`,
    })
    .where(eq(messages.id, params.messageId));

  return {
    mediaAssetId: stored.id,
    transcription,
    effectiveText: transcription.status === 'DONE' ? transcription.text : null,
    demo,
    error: null,
  };
}
