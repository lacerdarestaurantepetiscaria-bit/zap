import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '../../config/env.js';
import { logger } from '../../core/logger.js';

export interface SendResult {
  ok: boolean;
  providerId: string | null;
  demo: boolean;
  error?: string;
}

export type OutboundMessage =
  | { type: 'text'; body: string }
  | { type: 'image'; link: string; caption?: string }
  | { type: 'audio'; link: string }
  | { type: 'document'; link: string; filename?: string; caption?: string }
  | { type: 'template'; name: string; language: string; components?: unknown[] };

/**
 * WhatsApp Business Cloud API client (official Graph endpoint).
 *
 * With no credentials configured it degrades to DEMO: the message is persisted and
 * shown in the inbox, flagged as simulated, and nothing is sent outward. That keeps
 * the whole product usable before Meta onboarding (§6, §52).
 */
export async function sendMessage(to: string, message: OutboundMessage): Promise<SendResult> {
  if (!env.whatsappConfigured) {
    logger.debug({ to, type: message.type }, 'whatsapp demo: envio simulado');
    return { ok: true, providerId: `demo_${Date.now().toString(36)}`, demo: true };
  }

  const url = `https://graph.facebook.com/${env.WHATSAPP_API_VERSION}/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`;
  const payload = buildPayload(to, message);

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.WHATSAPP_ACCESS_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000),
    });

    const text = await res.text();
    if (!res.ok) {
      logger.error({ status: res.status, body: text.slice(0, 500) }, 'falha no envio WhatsApp');
      return { ok: false, providerId: null, demo: false, error: `HTTP ${res.status}: ${text.slice(0, 200)}` };
    }

    const json = JSON.parse(text) as { messages?: { id: string }[] };
    return { ok: true, providerId: json.messages?.[0]?.id ?? null, demo: false };
  } catch (err) {
    const error = (err as Error).message;
    logger.error({ err: error }, 'erro de rede no envio WhatsApp');
    return { ok: false, providerId: null, demo: false, error };
  }
}

function buildPayload(to: string, message: OutboundMessage): Record<string, unknown> {
  const base = { messaging_product: 'whatsapp', recipient_type: 'individual', to };
  switch (message.type) {
    case 'text':
      return { ...base, type: 'text', text: { preview_url: false, body: message.body } };
    case 'image':
      return { ...base, type: 'image', image: { link: message.link, caption: message.caption } };
    case 'audio':
      return { ...base, type: 'audio', audio: { link: message.link } };
    case 'document':
      return {
        ...base,
        type: 'document',
        document: { link: message.link, filename: message.filename, caption: message.caption },
      };
    case 'template':
      return {
        ...base,
        type: 'template',
        template: {
          name: message.name,
          language: { code: message.language },
          components: message.components ?? [],
        },
      };
  }
}

/**
 * Validates Meta's X-Hub-Signature-256 over the raw request body.
 * Without APP_SECRET configured we cannot verify, so we accept (demo) but log it —
 * production deployments must set WHATSAPP_APP_SECRET.
 */
export function verifySignature(rawBody: Buffer, signatureHeader: string | undefined): boolean {
  if (!env.WHATSAPP_APP_SECRET) {
    if (env.isProd) {
      logger.error('WHATSAPP_APP_SECRET ausente: webhook não pode ser validado em produção');
      return false;
    }
    return true;
  }
  if (!signatureHeader?.startsWith('sha256=')) return false;

  const expected = createHmac('sha256', env.WHATSAPP_APP_SECRET).update(rawBody).digest('hex');
  const received = signatureHeader.slice('sha256='.length);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(received, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/* -------------------------------------------------- inbound payload parsing */

export interface InboundMessage {
  providerId: string;
  from: string;
  profileName?: string;
  kind: 'text' | 'image' | 'audio' | 'video' | 'sticker' | 'document' | 'location' | 'contacts' | 'unsupported';
  body: string;
  mediaId?: string;
  mediaMime?: string;
  filename?: string;
  durationSeconds?: number;
  timestamp: Date;
}

export interface InboundStatus {
  providerId: string;
  status: 'sent' | 'delivered' | 'read' | 'failed';
  reason?: string;
}

export interface ParsedWebhook {
  messages: InboundMessage[];
  statuses: InboundStatus[];
}

/** Normalises Meta's nested webhook envelope into flat lists. */
export function parseWebhook(body: unknown): ParsedWebhook {
  const out: ParsedWebhook = { messages: [], statuses: [] };
  const entries = (body as { entry?: unknown[] })?.entry;
  if (!Array.isArray(entries)) return out;

  for (const entry of entries) {
    const changes = (entry as { changes?: unknown[] })?.changes;
    if (!Array.isArray(changes)) continue;

    for (const change of changes) {
      const value = (change as { value?: Record<string, any> })?.value;
      if (!value) continue;

      const contactName = value.contacts?.[0]?.profile?.name as string | undefined;

      for (const m of (value.messages ?? []) as Record<string, any>[]) {
        out.messages.push(normalizeInbound(m, contactName));
      }

      for (const s of (value.statuses ?? []) as Record<string, any>[]) {
        const status = String(s.status ?? '').toLowerCase();
        if (['sent', 'delivered', 'read', 'failed'].includes(status)) {
          out.statuses.push({
            providerId: String(s.id ?? ''),
            status: status as InboundStatus['status'],
            reason: s.errors?.[0]?.title ?? s.errors?.[0]?.message,
          });
        }
      }
    }
  }
  return out;
}

function normalizeInbound(m: Record<string, any>, profileName?: string): InboundMessage {
  const base = {
    providerId: String(m.id ?? ''),
    from: String(m.from ?? ''),
    profileName,
    timestamp: m.timestamp ? new Date(Number(m.timestamp) * 1000) : new Date(),
  };

  switch (m.type) {
    case 'text':
      return { ...base, kind: 'text', body: String(m.text?.body ?? '') };
    case 'image':
      return {
        ...base,
        kind: 'image',
        body: String(m.image?.caption ?? '[imagem recebida]'),
        mediaId: m.image?.id,
        mediaMime: m.image?.mime_type,
      };
    case 'audio':
      return {
        ...base,
        kind: 'audio',
        body: '[áudio recebido]',
        mediaId: m.audio?.id,
        mediaMime: m.audio?.mime_type,
        durationSeconds: m.audio?.duration ? Number(m.audio.duration) : undefined,
      };
    case 'video':
      return {
        ...base,
        kind: 'video',
        body: String(m.video?.caption ?? '[vídeo recebido]'),
        mediaId: m.video?.id,
        mediaMime: m.video?.mime_type,
      };
    case 'sticker':
      return { ...base, kind: 'sticker', body: '[figurinha]', mediaId: m.sticker?.id, mediaMime: m.sticker?.mime_type };
    case 'document':
      return {
        ...base,
        kind: 'document',
        body: String(m.document?.filename ?? '[documento recebido]'),
        mediaId: m.document?.id,
        mediaMime: m.document?.mime_type,
        filename: m.document?.filename,
      };
    case 'location':
      return {
        ...base,
        kind: 'location',
        body: `[localização] ${m.location?.latitude ?? '?'}, ${m.location?.longitude ?? '?'}${
          m.location?.name ? ` — ${m.location.name}` : ''
        }`,
      };
    case 'contacts':
      return {
        ...base,
        kind: 'contacts',
        body: `[contato] ${(m.contacts ?? []).map((c: any) => c?.name?.formatted_name).filter(Boolean).join(', ')}`,
      };
    case 'button':
      return { ...base, kind: 'text', body: String(m.button?.text ?? '') };
    case 'interactive':
      return {
        ...base,
        kind: 'text',
        body: String(
          m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? '[resposta interativa]',
        ),
      };
    default:
      return { ...base, kind: 'unsupported', body: `[mensagem do tipo ${m.type ?? 'desconhecido'} não suportada]` };
  }
}
