import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile, readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { getDb } from '../../db/client.js';
import { mediaAssets } from '../../db/schema.js';
import { env } from '../../config/env.js';
import { logger } from '../../core/logger.js';
import { badRequest, notFound, unprocessable } from '../../core/errors.js';

/**
 * Armazenamento de mídias recebidas pelo WhatsApp.
 *
 * Tudo que entra aqui vem de fora (Meta ou upload), então o módulo trata cada
 * campo como hostil: o MIME é decidido pela assinatura do arquivo e não pelo que
 * o remetente disse, o nome do arquivo nunca é usado como caminho, e o caminho
 * final é sempre gerado por nós dentro de MEDIA_DIR.
 */

export type MediaKind = 'image' | 'audio' | 'video' | 'document' | 'sticker';

interface AllowedType {
  mime: string;
  ext: string;
  kinds: MediaKind[];
  /** Assinatura no início do arquivo (magic number). */
  magic?: { offset: number; bytes: number[] }[];
}

/**
 * Allowlist — nada fora desta lista é gravado. Executáveis não aparecem aqui e
 * não podem aparecer: a decisão é por allowlist, não por blocklist.
 */
const ALLOWED: AllowedType[] = [
  { mime: 'image/jpeg', ext: 'jpg', kinds: ['image', 'sticker'], magic: [{ offset: 0, bytes: [0xff, 0xd8, 0xff] }] },
  { mime: 'image/png', ext: 'png', kinds: ['image', 'sticker'], magic: [{ offset: 0, bytes: [0x89, 0x50, 0x4e, 0x47] }] },
  { mime: 'image/webp', ext: 'webp', kinds: ['image', 'sticker'], magic: [{ offset: 8, bytes: [0x57, 0x45, 0x42, 0x50] }] },
  { mime: 'image/gif', ext: 'gif', kinds: ['image'], magic: [{ offset: 0, bytes: [0x47, 0x49, 0x46, 0x38] }] },
  { mime: 'audio/ogg', ext: 'ogg', kinds: ['audio'], magic: [{ offset: 0, bytes: [0x4f, 0x67, 0x67, 0x53] }] },
  { mime: 'audio/mpeg', ext: 'mp3', kinds: ['audio'] },
  { mime: 'audio/mp4', ext: 'm4a', kinds: ['audio'] },
  { mime: 'audio/amr', ext: 'amr', kinds: ['audio'] },
  { mime: 'audio/aac', ext: 'aac', kinds: ['audio'] },
  { mime: 'video/mp4', ext: 'mp4', kinds: ['video'] },
  { mime: 'video/3gpp', ext: '3gp', kinds: ['video'] },
  { mime: 'application/pdf', ext: 'pdf', kinds: ['document'], magic: [{ offset: 0, bytes: [0x25, 0x50, 0x44, 0x46] }] },
  {
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ext: 'docx',
    kinds: ['document'],
    magic: [{ offset: 0, bytes: [0x50, 0x4b, 0x03, 0x04] }],
  },
  {
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ext: 'xlsx',
    kinds: ['document'],
    magic: [{ offset: 0, bytes: [0x50, 0x4b, 0x03, 0x04] }],
  },
  { mime: 'text/plain', ext: 'txt', kinds: ['document'] },
  { mime: 'text/csv', ext: 'csv', kinds: ['document'] },
];

const BY_MIME = new Map(ALLOWED.map((a) => [a.mime, a]));

/** Limite por tipo, em bytes. Alinhado com os limites da própria Meta. */
export const SIZE_LIMITS: Record<MediaKind, number> = {
  image: 5 * 1024 * 1024,
  sticker: 512 * 1024,
  audio: 16 * 1024 * 1024,
  video: 16 * 1024 * 1024,
  document: 100 * 1024 * 1024,
};

export function mediaRoot(): string {
  return path.resolve(process.cwd(), env.MEDIA_DIR);
}

/**
 * Resolve um caminho relativo guardado no banco para um caminho absoluto,
 * garantindo que o resultado continua dentro de MEDIA_DIR.
 *
 * É esta função — e não a validação na entrada — que impede path traversal:
 * mesmo que um valor malicioso chegue ao banco, ele não consegue sair da pasta.
 */
export function resolveStoredPath(storagePath: string): string {
  const root = mediaRoot();
  const resolved = path.resolve(root, storagePath);
  const rel = path.relative(root, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw badRequest('Caminho de mídia inválido.');
  }
  return resolved;
}

/**
 * Assinaturas de binários executáveis. Independem do MIME declarado e do tipo
 * pedido: se o conteúdo é um executável, ele é recusado sempre.
 */
const EXECUTABLE_SIGNATURES: { name: string; bytes: number[] }[] = [
  { name: 'PE/DOS (MZ)', bytes: [0x4d, 0x5a] },
  { name: 'ELF', bytes: [0x7f, 0x45, 0x4c, 0x46] },
  { name: 'Mach-O 32', bytes: [0xfe, 0xed, 0xfa, 0xce] },
  { name: 'Mach-O 64', bytes: [0xfe, 0xed, 0xfa, 0xcf] },
  { name: 'Mach-O reverso', bytes: [0xcf, 0xfa, 0xed, 0xfe] },
  { name: 'Java class', bytes: [0xca, 0xfe, 0xba, 0xbe] },
  { name: 'script (#!)', bytes: [0x23, 0x21] },
];

/** Tipos cuja detecção por assinatura é confiável — não aceitam fallback. */
const MAGIC_ONLY_KINDS: MediaKind[] = ['image', 'sticker'];

function looksExecutable(buffer: Buffer): string | null {
  for (const sig of EXECUTABLE_SIGNATURES) {
    if (sig.bytes.every((byte, i) => buffer[i] === byte)) return sig.name;
  }
  return null;
}

/** Detecta o tipo real pelo conteúdo; ignora o que o remetente declarou. */
export function detectType(buffer: Buffer, declaredMime: string | undefined, kind: MediaKind): AllowedType {
  // Primeira barreira: executável nunca entra, diga o remetente o que disser.
  const executable = looksExecutable(buffer);
  if (executable) {
    throw unprocessable(`Conteúdo executável não é permitido (assinatura ${executable}).`);
  }

  const candidates = ALLOWED.filter((a) => a.kinds.includes(kind));

  for (const candidate of candidates) {
    if (!candidate.magic) continue;
    const matches = candidate.magic.every((sig) =>
      sig.bytes.every((byte, i) => buffer[sig.offset + i] === byte),
    );
    if (matches) return candidate;
  }

  // Imagem e figurinha têm assinatura conhecida para TODOS os formatos aceitos.
  // Se nenhuma casou, o conteúdo não é o que foi declarado — recusa sem fallback,
  // senão bastaria mentir o MIME para gravar qualquer coisa com extensão .png.
  if (MAGIC_ONLY_KINDS.includes(kind)) {
    throw unprocessable(
      `Conteúdo não corresponde a uma imagem válida (declarado: ${declaredMime ?? 'desconhecido'}).`,
    );
  }

  // Áudio, vídeo e documento de texto têm containers variados: aceita o MIME
  // declarado apenas se ele estiver na allowlist E for compatível com o tipo.
  const declared = declaredMime ? BY_MIME.get(declaredMime.split(';')[0].trim()) : undefined;
  if (declared && declared.kinds.includes(kind)) return declared;

  throw unprocessable(
    `Tipo de mídia não permitido (declarado: ${declaredMime ?? 'desconhecido'}, tipo: ${kind}).`,
  );
}

/** Remove qualquer coisa que possa virar caminho ou comando. Só para exibição. */
export function sanitizeFilename(raw: string | undefined | null): string | null {
  if (!raw) return null;
  // eslint-disable-next-line no-control-regex -- remover caracteres de controle do nome é exatamente o propósito aqui
  const base = path.basename(String(raw)).replace(/[\u0000-\u001f\u007f]/g, '');
  const cleaned = base.replace(/[^\w.\- ]+/g, '_').replace(/^\.+/, '').trim();
  if (!cleaned) return null;
  return cleaned.slice(0, 120);
}

export interface StoreMediaInput {
  buffer: Buffer;
  kind: MediaKind;
  declaredMime?: string;
  originalFilename?: string | null;
  providerMediaId?: string | null;
  customerId?: string | null;
  messageId?: string | null;
  durationSeconds?: number | null;
  isDemo?: boolean;
}

export interface StoredMedia {
  id: string;
  storagePath: string;
  mimeType: string;
  extension: string;
  sizeBytes: number;
  sha256: string;
  kind: MediaKind;
}

/** Valida e grava o binário. Retorna a linha criada em `media_assets`. */
export async function storeMedia(input: StoreMediaInput): Promise<StoredMedia> {
  const { buffer, kind } = input;

  if (!buffer.length) throw unprocessable('Arquivo vazio.');
  const limit = SIZE_LIMITS[kind];
  if (buffer.length > limit) {
    throw unprocessable(`Arquivo excede o limite de ${Math.round(limit / 1024 / 1024)} MB para ${kind}.`);
  }

  const type = detectType(buffer, input.declaredMime, kind);
  const sha256 = createHash('sha256').update(buffer).digest('hex');

  // Caminho gerado por nós: ano/mês/uuid.ext. Nada vindo de fora entra aqui.
  const now = new Date();
  const relDir = path.posix.join(String(now.getUTCFullYear()), String(now.getUTCMonth() + 1).padStart(2, '0'));
  const relPath = path.posix.join(relDir, `${randomUUID()}.${type.ext}`);
  const absPath = resolveStoredPath(relPath);

  await mkdir(path.dirname(absPath), { recursive: true });
  await writeFile(absPath, buffer, { mode: 0o640 });

  const db = getDb();
  const inserted = await db
    .insert(mediaAssets)
    .values({
      messageId: input.messageId ?? null,
      customerId: input.customerId ?? null,
      providerMediaId: input.providerMediaId ?? null,
      kind,
      mimeType: type.mime,
      extension: type.ext,
      sizeBytes: buffer.length,
      sha256,
      storagePath: relPath,
      originalFilename: sanitizeFilename(input.originalFilename),
      durationSeconds: input.durationSeconds ?? null,
      isDemo: input.isDemo ?? false,
    })
    .onConflictDoNothing({ target: mediaAssets.providerMediaId })
    .returning();

  if (inserted.length) {
    return {
      id: inserted[0].id,
      storagePath: relPath,
      mimeType: type.mime,
      extension: type.ext,
      sizeBytes: buffer.length,
      sha256,
      kind,
    };
  }

  // Mesma mídia da Meta já baixada antes: reaproveita em vez de duplicar.
  const [existing] = await db
    .select()
    .from(mediaAssets)
    .where(eq(mediaAssets.providerMediaId, input.providerMediaId!))
    .limit(1);

  return {
    id: existing.id,
    storagePath: existing.storagePath,
    mimeType: existing.mimeType,
    extension: existing.extension,
    sizeBytes: existing.sizeBytes,
    sha256: existing.sha256 ?? sha256,
    kind: existing.kind as MediaKind,
  };
}

export async function getMediaAsset(id: string) {
  const [asset] = await getDb().select().from(mediaAssets).where(eq(mediaAssets.id, id)).limit(1);
  if (!asset) throw notFound('Mídia não encontrada.');
  return asset;
}

/** Lê o binário do disco para servir via HTTP. */
export async function readMediaFile(id: string): Promise<{ buffer: Buffer; mimeType: string; filename: string }> {
  const asset = await getMediaAsset(id);
  const absPath = resolveStoredPath(asset.storagePath);

  if (!existsSync(absPath)) {
    logger.error({ mediaId: id, storagePath: asset.storagePath }, 'arquivo de mídia ausente no disco');
    throw notFound('Arquivo de mídia não está mais disponível.');
  }

  const info = await stat(absPath);
  if (!info.isFile()) throw badRequest('Caminho de mídia inválido.');

  return {
    buffer: await readFile(absPath),
    mimeType: asset.mimeType,
    filename: asset.originalFilename ?? `${asset.kind}.${asset.extension}`,
  };
}

/** Conteúdo mínimo válido por tipo, para o modo demonstração. */
export function demoBuffer(kind: MediaKind): { buffer: Buffer; mime: string } {
  switch (kind) {
    case 'image':
    case 'sticker': {
      // PNG 1x1 transparente.
      const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64',
      );
      return { buffer: png, mime: 'image/png' };
    }
    case 'audio': {
      // Cabeçalho OGG mínimo — suficiente para validar tipo e fluxo.
      const ogg = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(60, 0)]);
      return { buffer: ogg, mime: 'audio/ogg' };
    }
    case 'video': {
      const mp4 = Buffer.concat([Buffer.alloc(4, 0), Buffer.from('ftypisom'), Buffer.alloc(48, 0)]);
      return { buffer: mp4, mime: 'video/mp4' };
    }
    case 'document':
    default: {
      const pdf = Buffer.from('%PDF-1.4\n% demo\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
      return { buffer: pdf, mime: 'application/pdf' };
    }
  }
}
