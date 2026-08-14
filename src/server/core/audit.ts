import type { Request } from 'express';
import { getDb } from '../db/client.js';
import { auditLog, integrationEvents } from '../db/schema.js';
import { logger } from './logger.js';

export type ActorType = 'USER' | 'AI' | 'SYSTEM';

export interface Actor {
  type: ActorType;
  id?: string | null;
  label?: string | null;
}

export function actorFromRequest(req: Request): Actor {
  if (req.user) return { type: 'USER', id: req.user.id, label: req.user.name };
  return { type: 'SYSTEM', label: 'system' };
}

/** Records a business event. Never throws: auditing must not break the operation. */
export async function audit(
  actor: Actor,
  action: string,
  entity: string,
  entityId: string | null,
  data: Record<string, unknown> = {},
  ip?: string | null,
): Promise<void> {
  try {
    await getDb()
      .insert(auditLog)
      .values({
        actorType: actor.type,
        actorId: actor.id ?? null,
        actorLabel: actor.label ?? null,
        action,
        entity,
        entityId,
        data,
        ip: ip ?? null,
      });
  } catch (err) {
    logger.warn({ err: (err as Error).message, action, entity }, 'falha ao gravar auditoria');
  }
}

/**
 * Appends to the integration outbox (§41). Nothing drains it yet — that worker
 * arrives with the ODIN API — but writing from day one avoids a historical gap.
 */
export async function emitIntegrationEvent(
  topic: string,
  entity: string,
  entityId: string | null,
  payload: Record<string, unknown>,
): Promise<void> {
  try {
    await getDb().insert(integrationEvents).values({ topic, entity, entityId, payload });
  } catch (err) {
    logger.warn({ err: (err as Error).message, topic }, 'falha ao gravar evento de integração');
  }
}
