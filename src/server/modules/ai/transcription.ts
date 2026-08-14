import OpenAI from 'openai';
import { env } from '../../config/env.js';
import { logger } from '../../core/logger.js';

/**
 * Transcrição de áudio recebido pelo WhatsApp.
 *
 * Sem provedor configurado o sistema NÃO quebra: devolve
 * `NOT_CONFIGURED`, o áudio continua na conversa, e o atendente vê o motivo.
 * A IA nunca recebe um texto inventado no lugar da transcrição.
 */

export type TranscriptionStatus = 'DONE' | 'NOT_CONFIGURED' | 'FAILED' | 'UNSUPPORTED';

export interface TranscriptionResult {
  status: TranscriptionStatus;
  text: string | null;
  /** Mensagem pronta para exibir na conversa quando não houve transcrição. */
  note: string | null;
  provider: string | null;
}

export const NOT_CONFIGURED_NOTE = 'TRANSCRIÇÃO NÃO CONFIGURADA';

export function transcriptionAvailable(): boolean {
  return env.transcriptionConfigured;
}

export async function transcribeAudio(
  buffer: Buffer,
  mimeType: string,
  filename = 'audio.ogg',
): Promise<TranscriptionResult> {
  if (!env.transcriptionConfigured) {
    return {
      status: 'NOT_CONFIGURED',
      text: null,
      note: NOT_CONFIGURED_NOTE,
      provider: null,
    };
  }

  try {
    const client = new OpenAI({ apiKey: env.OPENAI_API_KEY });
    const file = new File([new Uint8Array(buffer)], filename, { type: mimeType });

    const result = await client.audio.transcriptions.create({
      file,
      model: env.TRANSCRIPTION_MODEL,
      language: 'pt',
    });

    const text = (result.text ?? '').trim();
    if (!text) {
      return { status: 'FAILED', text: null, note: 'ÁUDIO SEM FALA RECONHECÍVEL', provider: 'openai' };
    }

    return { status: 'DONE', text, note: null, provider: 'openai' };
  } catch (err) {
    logger.error({ err: (err as Error).message }, 'falha na transcrição de áudio');
    return {
      status: 'FAILED',
      text: null,
      note: 'FALHA NA TRANSCRIÇÃO — áudio disponível para escuta',
      provider: env.TRANSCRIPTION_PROVIDER,
    };
  }
}

/**
 * Texto que segue para a IA de atendimento. Quando não há transcrição, devolve
 * null: é melhor a IA pedir que o cliente escreva do que responder a um conteúdo
 * que ela não conhece.
 */
export function transcriptionForAgent(result: TranscriptionResult): string | null {
  return result.status === 'DONE' ? result.text : null;
}
