import { Router, type Request } from 'express';
import { env } from '../../config/env.js';
import { logger } from '../../core/logger.js';
import { ah } from '../../core/http.js';
import { parseWebhook, verifySignature } from './provider.js';
import { handleInbound } from './inbound.js';
import { updateDeliveryStatus } from '../conversations/service.js';

export const webhookRouter: Router = Router();

/** Meta subscription handshake. */
webhookRouter.get('/whatsapp', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && env.WHATSAPP_VERIFY_TOKEN && token === env.WHATSAPP_VERIFY_TOKEN) {
    res.status(200).send(String(challenge ?? ''));
    return;
  }
  logger.warn('verificação de webhook rejeitada');
  res.sendStatus(403);
});

/**
 * Inbound webhook.
 *
 * Meta requires a fast 200 or it retries and eventually disables the endpoint, so
 * the ack is sent before processing. Message-level idempotency (unique provider
 * id) is what makes those retries harmless.
 */
webhookRouter.post(
  '/whatsapp',
  ah(async (req: Request & { rawBody?: Buffer }, res) => {
    const raw = req.rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}));
    if (!verifySignature(raw, req.get('x-hub-signature-256'))) {
      logger.warn('assinatura do webhook inválida');
      res.sendStatus(401);
      return;
    }

    res.sendStatus(200);

    try {
      const parsed = parseWebhook(req.body);

      for (const status of parsed.statuses) {
        await updateDeliveryStatus(status.providerId, status.status, status.reason);
      }

      for (const message of parsed.messages) {
        await handleInbound({
          phone: message.from,
          name: message.profileName,
          text: message.body,
          kind: message.kind,
          providerId: message.providerId,
          providerMediaId: message.mediaId ?? null,
          mediaMime: message.mediaMime ?? null,
          filename: message.filename ?? null,
          durationSeconds: message.durationSeconds ?? null,
        });
      }
    } catch (err) {
      logger.error({ err: (err as Error).message }, 'falha ao processar webhook do WhatsApp');
    }
  }),
);
