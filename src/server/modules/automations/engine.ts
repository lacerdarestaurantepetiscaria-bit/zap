import { and, eq, isNull, lt, sql } from 'drizzle-orm';
import { getDb } from '../../db/client.js';
import { automationRuns, automations, customers, orders, quotes, opportunities } from '../../db/schema.js';
import { logger } from '../../core/logger.js';
import { createFollowup } from '../followups/service.js';
import { computeScores } from '../intelligence/scoring.js';

/**
 * Extensible rule engine (§23).
 *
 * Rules are rows in `automations`, so they can be enabled/disabled at runtime, and
 * every effect is written through `createFollowup` with a deterministic dedupe key
 * — the engine can be run repeatedly (on events, or on a timer) without ever
 * spamming a customer or duplicating a task.
 */

export type TriggerName =
  | 'lead.created'
  | 'order.abandoned'
  | 'quote.unanswered'
  | 'customer.inactive'
  | 'lead.hot'
  | 'opportunity.stalled'
  | 'customer.replied';

export interface AutomationRule {
  key: string;
  name: string;
  description: string;
  trigger: TriggerName;
  run: (config: Record<string, unknown>) => Promise<number>;
}

const DAY = 86_400_000;

function num(config: Record<string, unknown>, key: string, fallback: number): number {
  const v = config[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

export const RULES: AutomationRule[] = [
  {
    key: 'novo_lead_tarefa',
    name: 'Novo lead gera tarefa',
    description: 'Todo lead novo sem pedido recebe uma tarefa de primeiro contato.',
    trigger: 'lead.created',
    async run(config) {
      const hours = num(config, 'horas', 2);
      const rows = await getDb()
        .select({ id: customers.id, name: customers.name })
        .from(customers)
        .where(
          and(
            eq(customers.status, 'LEAD'),
            eq(customers.ordersCount, 0),
            lt(customers.createdAt, new Date(Date.now() - hours * 3600_000)),
          ),
        )
        .limit(100);

      let created = 0;
      for (const c of rows) {
        await createFollowup({
          customerId: c.id,
          title: `Primeiro contato com ${c.name}`,
          reason: 'Lead novo ainda sem nenhum pedido.',
          nextAction: 'Apresentar o cardápio e entender a necessidade.',
          priority: 'MEDIUM',
          dueAt: new Date(),
          createdByType: 'SYSTEM',
          dedupeKey: `novo_lead:${c.id}`,
        });
        created += 1;
      }
      return created;
    },
  },

  {
    key: 'pedido_abandonado',
    name: 'Pedido abandonado',
    description: 'Pedidos em rascunho parados viram tarefa de recuperação.',
    trigger: 'order.abandoned',
    async run(config) {
      const hours = num(config, 'horas', 2);
      const rows = await getDb()
        .select({ id: orders.id, number: orders.number, customerId: orders.customerId })
        .from(orders)
        .where(
          and(
            sql`${orders.status} IN ('DRAFT','AWAITING_CONFIRMATION')`,
            lt(orders.createdAt, new Date(Date.now() - hours * 3600_000)),
          ),
        )
        .limit(100);

      let created = 0;
      for (const o of rows) {
        await createFollowup({
          customerId: o.customerId,
          orderId: o.id,
          title: `Recuperar pedido #${o.number}`,
          reason: 'Pedido iniciado e não confirmado.',
          nextAction: 'Confirmar se o cliente ainda quer finalizar.',
          priority: 'HIGH',
          dueAt: new Date(),
          createdByType: 'SYSTEM',
          dedupeKey: `pedido_abandonado:${o.id}`,
        });
        created += 1;
      }
      return created;
    },
  },

  {
    key: 'orcamento_sem_resposta',
    name: 'Orçamento sem resposta',
    description: 'Orçamentos enviados e não respondidos geram follow-up.',
    trigger: 'quote.unanswered',
    async run(config) {
      const days = num(config, 'dias', 2);
      const rows = await getDb()
        .select({ id: quotes.id, number: quotes.number, customerId: quotes.customerId })
        .from(quotes)
        .where(and(eq(quotes.status, 'SENT'), lt(quotes.sentAt, new Date(Date.now() - days * DAY))))
        .limit(100);

      let created = 0;
      for (const q of rows) {
        await createFollowup({
          customerId: q.customerId,
          quoteId: q.id,
          title: `Retomar orçamento #${q.number}`,
          reason: `Orçamento enviado há mais de ${days} dia(s) sem resposta.`,
          nextAction: 'Perguntar se ficou alguma dúvida e reforçar a validade.',
          priority: 'HIGH',
          dueAt: new Date(),
          createdByType: 'SYSTEM',
          dedupeKey: `orcamento_sem_resposta:${q.id}`,
        });
        created += 1;
      }
      return created;
    },
  },

  {
    key: 'cliente_recorrente_sumiu',
    name: 'Cliente recorrente inativo',
    description: 'Clientes com histórico que pararam de comprar entram em reativação.',
    trigger: 'customer.inactive',
    async run(config) {
      const minOrders = num(config, 'min_pedidos', 3);
      const rows = await getDb()
        .select({ id: customers.id, name: customers.name, lastOrderAt: customers.lastOrderAt })
        .from(customers)
        .where(sql`${customers.ordersCount} >= ${minOrders} AND ${customers.churnScore} >= 65`)
        .limit(100);

      let created = 0;
      for (const c of rows) {
        const scores = await computeScores(c.id);
        await createFollowup({
          customerId: c.id,
          title: `Reativar ${c.name}`,
          reason: scores.churnReasons.join(' '),
          nextAction: 'Oferecer o produto favorito do cliente com uma abordagem pessoal.',
          priority: 'HIGH',
          dueAt: new Date(),
          createdByType: 'SYSTEM',
          // Monthly bucket: the customer can re-enter reactivation later, but not daily.
          dedupeKey: `reativar:${c.id}:${new Date().toISOString().slice(0, 7)}`,
        });
        created += 1;
      }
      return created;
    },
  },

  {
    key: 'lead_ficou_quente',
    name: 'Lead quente avisa vendedor',
    description: 'Leads que atingem pontuação alta viram prioridade comercial.',
    trigger: 'lead.hot',
    async run(config) {
      const threshold = num(config, 'pontuacao', 80);
      const rows = await getDb()
        .select({ id: customers.id, name: customers.name, leadScore: customers.leadScore })
        .from(customers)
        .where(sql`${customers.leadScore} >= ${threshold}`)
        .limit(100);

      let created = 0;
      for (const c of rows) {
        await createFollowup({
          customerId: c.id,
          title: `Lead quente: ${c.name}`,
          reason: `Pontuação de lead ${c.leadScore}.`,
          nextAction: 'Priorizar contato comercial hoje.',
          priority: 'HIGH',
          dueAt: new Date(),
          createdByType: 'SYSTEM',
          dedupeKey: `lead_quente:${c.id}:${new Date().toISOString().slice(0, 10)}`,
        });
        created += 1;
      }
      return created;
    },
  },

  {
    key: 'oportunidade_parada',
    name: 'Oportunidade parada',
    description: 'Oportunidades sem movimentação no pipeline geram cobrança.',
    trigger: 'opportunity.stalled',
    async run(config) {
      const days = num(config, 'dias', 5);
      const rows = await getDb()
        .select({ id: opportunities.id, title: opportunities.title, customerId: opportunities.customerId })
        .from(opportunities)
        .where(
          and(
            isNull(opportunities.closedAt),
            lt(opportunities.updatedAt, new Date(Date.now() - days * DAY)),
          ),
        )
        .limit(100);

      let created = 0;
      for (const o of rows) {
        await createFollowup({
          customerId: o.customerId,
          opportunityId: o.id,
          title: `Mover oportunidade: ${o.title}`,
          reason: `Sem movimentação há mais de ${days} dias.`,
          nextAction: 'Atualizar a etapa ou registrar o motivo da parada.',
          priority: 'MEDIUM',
          dueAt: new Date(),
          createdByType: 'SYSTEM',
          dedupeKey: `oportunidade_parada:${o.id}:${new Date().toISOString().slice(0, 10)}`,
        });
        created += 1;
      }
      return created;
    },
  },
];

export const RULES_BY_KEY = new Map(RULES.map((r) => [r.key, r]));

/** Seeds the automation rows so the UI can toggle them. Idempotent. */
export async function ensureAutomationsRegistered(): Promise<void> {
  const db = getDb();
  for (const rule of RULES) {
    await db
      .insert(automations)
      .values({
        key: rule.key,
        name: rule.name,
        description: rule.description,
        trigger: rule.trigger,
        enabled: true,
      })
      .onConflictDoNothing({ target: automations.key });
  }
}

export interface AutomationRunSummary {
  key: string;
  created: number;
  skipped?: string;
  error?: string;
}

/** Runs every enabled rule. Safe to call repeatedly. */
export async function runAutomations(): Promise<AutomationRunSummary[]> {
  const db = getDb();
  await ensureAutomationsRegistered();
  const rows = await db.select().from(automations);
  const summaries: AutomationRunSummary[] = [];

  for (const row of rows) {
    const rule = RULES_BY_KEY.get(row.key);
    if (!rule) continue;
    if (!row.enabled) {
      summaries.push({ key: row.key, created: 0, skipped: 'desativada' });
      continue;
    }

    try {
      const created = await rule.run(row.config ?? {});
      await db
        .update(automations)
        .set({ lastRunAt: new Date(), runCount: sql`${automations.runCount} + 1`, updatedAt: new Date() })
        .where(eq(automations.key, row.key));
      await db.insert(automationRuns).values({
        automationKey: row.key,
        trigger: rule.trigger,
        outcome: 'OK',
        detail: { created },
      });
      summaries.push({ key: row.key, created });
    } catch (err) {
      const message = (err as Error).message;
      logger.error({ err: message, rule: row.key }, 'falha ao executar automação');
      await db.insert(automationRuns).values({
        automationKey: row.key,
        trigger: rule.trigger,
        outcome: 'ERROR',
        detail: { error: message },
      });
      summaries.push({ key: row.key, created: 0, error: message });
    }
  }

  return summaries;
}
