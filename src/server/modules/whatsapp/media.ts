import { env } from '../../config/env.js';
import { logger } from '../../core/logger.js';
import { unprocessable } from '../../core/errors.js';
import { SIZE_LIMITS, type MediaKind } from '../media/service.js';

/**
 * Download de mídia da Graph API da Meta.
 *
 * A Meta devolve uma URL temporária que nós então buscamos. Como essa URL vem de
 * uma resposta externa, ela é tratada como não confiável: só hosts da Meta são
 * aceitos, só HTTPS, e redirecionamentos são recusados. Sem isso, uma resposta
 * adulterada poderia nos fazer buscar `http://169.254.169.254/…` (SSRF).
 */

/** Sufixos de host aceitos para baixar mídia. Allowlist, não blocklist. */
const ALLOWED_HOST_SUFFIXES = [
  '.fbcdn.net',
  '.cdninstagram.com',
  '.whatsapp.net',
  'lookaside.fbsbx.com',
  'graph.facebook.com',
];

export function isAllowedMediaUrl(rawUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }

  if (url.protocol !== 'https:') return false;
  if (url.port && url.port !== '443') return false;

  const host = url.hostname.toLowerCase();

  // Bloqueia literais de IP — nenhum host legítimo da Meta é um IP puro, e é por
  // aqui que tentativas de alcançar rede interna chegariam.
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return false;
  if (host.includes(':')) return false;
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return false;

  return ALLOWED_HOST_SUFFIXES.some((suffix) =>
    suffix.startsWith('.') ? host.endsWith(suffix) : host === suffix,
  );
}

export interface FetchedMedia {
  buffer: Buffer;
  mimeType: string | undefined;
  sizeBytes: number;
  filename?: string | null;
}

interface MediaMetadata {
  url: string;
  mimeType?: string;
  sizeBytes?: number;
  sha256?: string;
  filename?: string;
}

/** Passo 1: pergunta à Graph API onde está o binário. */
async function fetchMediaMetadata(mediaId: string): Promise<MediaMetadata> {
  const endpoint = `https://graph.facebook.com/${env.WHATSAPP_API_VERSION}/${encodeURIComponent(mediaId)}`;

  const res = await fetch(endpoint, {
    headers: { Authorization: `Bearer ${env.WHATSAPP_ACCESS_TOKEN}` },
    signal: AbortSignal.timeout(15_000),
  });

  if (!res.ok) {
    // Corpo pode repetir o token em mensagens de erro — não vai para o log.
    logger.error({ mediaId, status: res.status }, 'falha ao consultar metadados de mídia');
    throw unprocessable(`Não foi possível obter a mídia (HTTP ${res.status}).`);
  }

  const json = (await res.json()) as {
    url?: string;
    mime_type?: string;
    file_size?: number;
    sha256?: string;
  };

  if (!json.url) throw unprocessable('Metadados de mídia sem URL.');

  return {
    url: json.url,
    mimeType: json.mime_type,
    sizeBytes: json.file_size,
    sha256: json.sha256,
  };
}

/** Passo 2: baixa o binário da URL temporária, com limite de tamanho aplicado. */
export async function downloadWhatsAppMedia(mediaId: string, kind: MediaKind): Promise<FetchedMedia> {
  if (!env.whatsappConfigured) {
    throw unprocessable('Credenciais do WhatsApp não configuradas — download indisponível.');
  }

  const metadata = await fetchMediaMetadata(mediaId);

  if (!isAllowedMediaUrl(metadata.url)) {
    logger.error({ mediaId, host: safeHost(metadata.url) }, 'URL de mídia recusada pela allowlist');
    throw unprocessable('URL de mídia não permitida.');
  }

  const limit = SIZE_LIMITS[kind];
  if (metadata.sizeBytes && metadata.sizeBytes > limit) {
    throw unprocessable(`Mídia excede o limite de ${Math.round(limit / 1024 / 1024)} MB.`);
  }

  const res = await fetch(metadata.url, {
    headers: { Authorization: `Bearer ${env.WHATSAPP_ACCESS_TOKEN}` },
    signal: AbortSignal.timeout(60_000),
    // Um redirect poderia apontar para fora da allowlist já validada.
    redirect: 'error',
  });

  if (!res.ok) {
    logger.error({ mediaId, status: res.status }, 'falha ao baixar binário de mídia');
    throw unprocessable(`Falha ao baixar a mídia (HTTP ${res.status}).`);
  }

  const declaredLength = Number(res.headers.get('content-length') ?? 0);
  if (declaredLength && declaredLength > limit) {
    throw unprocessable(`Mídia excede o limite de ${Math.round(limit / 1024 / 1024)} MB.`);
  }

  const buffer = Buffer.from(await res.arrayBuffer());

  // Content-Length pode mentir; o tamanho real é conferido depois de baixar.
  if (buffer.length > limit) {
    throw unprocessable(`Mídia excede o limite de ${Math.round(limit / 1024 / 1024)} MB.`);
  }

  return {
    buffer,
    mimeType: metadata.mimeType ?? res.headers.get('content-type') ?? undefined,
    sizeBytes: buffer.length,
    filename: metadata.filename ?? null,
  };
}

function safeHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return 'inválida';
  }
}
