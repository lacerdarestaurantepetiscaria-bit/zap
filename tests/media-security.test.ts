import { beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { prepareDatabase } from './helpers.js';
import {
  demoBuffer,
  detectType,
  mediaRoot,
  readMediaFile,
  resolveStoredPath,
  sanitizeFilename,
  storeMedia,
  SIZE_LIMITS,
} from '../src/server/modules/media/service.js';
import { isAllowedMediaUrl } from '../src/server/modules/whatsapp/media.js';

describe('validação de tipo de mídia', () => {
  beforeAll(async () => {
    await prepareDatabase();
  });

  it('detecta o tipo pelo conteúdo, ignorando o MIME declarado', () => {
    const png = demoBuffer('image').buffer;
    // Remetente mente dizendo que é PDF; o conteúdo manda.
    const type = detectType(png, 'application/pdf', 'image');
    expect(type.mime).toBe('image/png');
    expect(type.ext).toBe('png');
  });

  it('recusa executável disfarçado de imagem', () => {
    // Cabeçalho de executável Windows (MZ).
    const exe = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(100, 0)]);
    expect(() => detectType(exe, 'image/png', 'image')).toThrow(/executável/i);
  });

  it('recusa ELF disfarçado de documento', () => {
    const elf = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(100, 0)]);
    expect(() => detectType(elf, 'application/x-executable', 'document')).toThrow(/executável/i);
  });

  it('recusa MIME fora da allowlist mesmo sem assinatura conhecida', () => {
    const bytes = Buffer.alloc(64, 1);
    expect(() => detectType(bytes, 'application/x-sh', 'document')).toThrow(/não permitido/i);
  });

  it('recusa script shell (#!) enviado como documento', () => {
    const script = Buffer.from('#!/bin/sh\nrm -rf /\n');
    expect(() => detectType(script, 'text/plain', 'document')).toThrow(/executável/i);
  });

  it('recusa conteúdo arbitrário declarado como imagem (sem assinatura)', () => {
    const bytes = Buffer.alloc(64, 7);
    expect(() => detectType(bytes, 'image/png', 'image')).toThrow(/imagem válida/i);
  });

  it('recusa imagem declarada como áudio (tipo incompatível)', () => {
    const png = demoBuffer('image').buffer;
    expect(() => detectType(png, 'image/png', 'audio')).toThrow(/não permitido/i);
  });
});

describe('proteção de caminho', () => {
  beforeAll(async () => {
    await prepareDatabase();
  });

  it('recusa path traversal com ../', () => {
    expect(() => resolveStoredPath('../../etc/passwd')).toThrow(/inválido/i);
  });

  it('recusa caminho absoluto', () => {
    const absolute = process.platform === 'win32' ? 'C:\\Windows\\system32\\config' : '/etc/passwd';
    expect(() => resolveStoredPath(absolute)).toThrow(/inválido/i);
  });

  it('aceita caminho relativo e o mantém dentro da pasta de mídia', () => {
    const resolved = resolveStoredPath('2026/08/arquivo.png');
    expect(resolved.startsWith(mediaRoot())).toBe(true);
  });

  it('sanitiza nome de arquivo malicioso', () => {
    expect(sanitizeFilename('../../../etc/passwd')).toBe('passwd');
    expect(sanitizeFilename('nota fiscal.pdf')).toBe('nota fiscal.pdf');
    expect(sanitizeFilename('..')).toBeNull();
  });

  it('remove caracteres de controle do nome', () => {
    const dirty = `boleto${String.fromCharCode(0)}${String.fromCharCode(13)}.pdf`;
    const clean = sanitizeFilename(dirty)!;
    // eslint-disable-next-line no-control-regex -- a asserção verifica justamente a ausência desses caracteres
    expect(clean).not.toMatch(/[\u0000-\u001f]/);
    expect(clean).toContain('boleto');
  });
});

describe('limites de tamanho', () => {
  beforeAll(async () => {
    await prepareDatabase();
  });

  it('recusa arquivo acima do limite do tipo', async () => {
    const tooBig = Buffer.alloc(SIZE_LIMITS.image + 1, 0);
    // Assinatura PNG para passar da detecção e chegar ao limite.
    demoBuffer('image').buffer.copy(tooBig, 0, 0, 8);

    await expect(
      storeMedia({ buffer: tooBig, kind: 'image', declaredMime: 'image/png' }),
    ).rejects.toThrow(/limite/i);
  });

  it('recusa arquivo vazio', async () => {
    await expect(storeMedia({ buffer: Buffer.alloc(0), kind: 'image' })).rejects.toThrow(/vazio/i);
  });
});

describe('SSRF na URL de mídia', () => {
  it('aceita apenas hosts oficiais da Meta em HTTPS', () => {
    expect(isAllowedMediaUrl('https://lookaside.fbsbx.com/whatsapp_business/x')).toBe(true);
    expect(isAllowedMediaUrl('https://scontent.xx.fbcdn.net/v/t62/abc')).toBe(true);
    expect(isAllowedMediaUrl('https://mmg.whatsapp.net/d/f/abc')).toBe(true);
  });

  it('recusa host arbitrário', () => {
    expect(isAllowedMediaUrl('https://evil.example.com/payload')).toBe(false);
  });

  it('recusa HTTP sem TLS', () => {
    expect(isAllowedMediaUrl('http://lookaside.fbsbx.com/x')).toBe(false);
  });

  it('recusa metadados de nuvem e rede interna', () => {
    expect(isAllowedMediaUrl('http://169.254.169.254/latest/meta-data/')).toBe(false);
    expect(isAllowedMediaUrl('https://169.254.169.254/')).toBe(false);
    expect(isAllowedMediaUrl('https://127.0.0.1/')).toBe(false);
    expect(isAllowedMediaUrl('https://localhost/')).toBe(false);
    expect(isAllowedMediaUrl('https://storage.internal/')).toBe(false);
  });

  it('recusa host que apenas contém o domínio da Meta', () => {
    expect(isAllowedMediaUrl('https://fbcdn.net.evil.com/x')).toBe(false);
    expect(isAllowedMediaUrl('https://graph.facebook.com.attacker.io/x')).toBe(false);
  });

  it('recusa porta não padrão', () => {
    expect(isAllowedMediaUrl('https://lookaside.fbsbx.com:8080/x')).toBe(false);
  });

  it('recusa URL malformada', () => {
    expect(isAllowedMediaUrl('não-é-url')).toBe(false);
    expect(isAllowedMediaUrl('file:///etc/passwd')).toBe(false);
  });
});

describe('armazenamento e leitura', () => {
  beforeAll(async () => {
    await prepareDatabase();
  });

  it('grava o arquivo dentro da pasta de mídia e o recupera', async () => {
    const { buffer, mime } = demoBuffer('document');
    const stored = await storeMedia({
      buffer,
      kind: 'document',
      declaredMime: mime,
      originalFilename: 'contrato final.pdf',
      providerMediaId: `doc-${Date.now()}`,
    });

    expect(stored.mimeType).toBe('application/pdf');
    expect(stored.sha256).toHaveLength(64);

    const abs = path.resolve(mediaRoot(), stored.storagePath);
    expect(abs.startsWith(mediaRoot())).toBe(true);
    expect(existsSync(abs)).toBe(true);

    const read = await readMediaFile(stored.id);
    expect(read.mimeType).toBe('application/pdf');
    expect(read.filename).toBe('contrato final.pdf');
    expect(read.buffer.length).toBe(buffer.length);
  });

  it('não baixa duas vezes a mesma mídia da Meta', async () => {
    const providerMediaId = `dup-${Date.now()}`;
    const { buffer, mime } = demoBuffer('image');

    const first = await storeMedia({ buffer, kind: 'image', declaredMime: mime, providerMediaId });
    const second = await storeMedia({ buffer, kind: 'image', declaredMime: mime, providerMediaId });

    expect(second.id).toBe(first.id);
    expect(second.storagePath).toBe(first.storagePath);
  });

  it('aceita os tipos suportados de mídia', async () => {
    for (const kind of ['image', 'audio', 'video', 'document', 'sticker'] as const) {
      const { buffer, mime } = demoBuffer(kind === 'sticker' ? 'image' : kind);
      const stored = await storeMedia({
        buffer,
        kind,
        declaredMime: mime,
        providerMediaId: `${kind}-${Date.now()}-${Math.random()}`,
      });
      expect(stored.id).toBeTruthy();
      expect(stored.sizeBytes).toBeGreaterThan(0);
    }
  });
});
