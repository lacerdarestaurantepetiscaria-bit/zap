import { and, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '../../db/client.js';
import { customers } from '../../db/schema.js';
import type { SegmentKey } from '../../../shared/domain.js';

/**
 * Segmentação dinâmica combinável.
 *
 * Cada condição vira um fragmento SQL parametrizado e todas são unidas por AND —
 * nenhum valor do usuário é concatenado em texto SQL. O opt-in de marketing é
 * aplicado sempre, no fim, e não é opcional: a prévia e o envio precisam
 * concordar sobre o público, senão o consentimento seria contornável.
 */

export const segmentConditionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('new_customers') }),
  z.object({ type: z.literal('recurring'), minOrders: z.number().int().min(1).default(3) }),
  z.object({ type: z.literal('vip') }),
  z.object({ type: z.literal('inactive'), days: z.number().int().min(1).max(3650).default(30) }),
  z.object({ type: z.literal('corporate') }),
  z.object({ type: z.literal('district'), value: z.string().min(2) }),
  z.object({ type: z.literal('bought_product'), productId: z.string().uuid() }),
  z.object({ type: z.literal('bought_category'), categoryId: z.string().uuid() }),
  z.object({
    type: z.literal('avg_ticket'),
    op: z.enum(['gt', 'lt']).default('gt'),
    valueCents: z.number().int().min(0),
  }),
  z.object({
    type: z.literal('total_spent'),
    op: z.enum(['gt', 'lt']).default('gt'),
    valueCents: z.number().int().min(0),
  }),
  z.object({ type: z.literal('frequency'), minOrders: z.number().int().min(1), days: z.number().int().min(1).default(90) }),
  z.object({ type: z.literal('no_purchase_days'), days: z.number().int().min(1).max(3650) }),
  z.object({ type: z.literal('birthday_month'), month: z.number().int().min(1).max(12).optional() }),
  z.object({ type: z.literal('lead_score'), op: z.enum(['gt', 'lt']).default('gt'), value: z.number().int().min(0).max(100) }),
  z.object({ type: z.literal('churn_score'), op: z.enum(['gt', 'lt']).default('gt'), value: z.number().int().min(0).max(100) }),
]);

export type SegmentCondition = z.infer<typeof segmentConditionSchema>;

export const segmentDefinitionSchema = z.object({
  conditions: z.array(segmentConditionSchema).max(10).default([]),
});

export type SegmentDefinition = z.infer<typeof segmentDefinitionSchema>;

function conditionToSql(condition: SegmentCondition): SQL {
  switch (condition.type) {
    case 'new_customers':
      return sql`${customers.ordersCount} <= 1`;

    case 'recurring':
      return sql`${customers.ordersCount} >= ${condition.minOrders}`;

    case 'vip':
      return sql`(${customers.lifetimeValueCents} >= 50000 OR ${customers.tags} @> '["vip"]'::jsonb)`;

    case 'inactive':
      return sql`(${customers.lastOrderAt} IS NULL OR ${customers.lastOrderAt} < now() - make_interval(days => ${condition.days}))`;

    case 'corporate':
      return sql`${customers.companyId} IS NOT NULL`;

    case 'district':
      return sql`EXISTS (
        SELECT 1 FROM addresses a
        WHERE a.customer_id = ${customers.id} AND lower(a.district) = lower(${condition.value})
      )`;

    case 'bought_product':
      return sql`EXISTS (
        SELECT 1 FROM orders o JOIN order_items oi ON oi.order_id = o.id
        WHERE o.customer_id = ${customers.id}
          AND o.status NOT IN ('CANCELLED','DRAFT')
          AND oi.product_id = ${condition.productId}
      )`;

    case 'bought_category':
      return sql`EXISTS (
        SELECT 1 FROM orders o
        JOIN order_items oi ON oi.order_id = o.id
        JOIN products p ON p.id = oi.product_id
        WHERE o.customer_id = ${customers.id}
          AND o.status NOT IN ('CANCELLED','DRAFT')
          AND p.category_id = ${condition.categoryId}
      )`;

    case 'avg_ticket': {
      const avg = sql`(
        SELECT COALESCE(AVG(o.total_cents), 0) FROM orders o
        WHERE o.customer_id = ${customers.id} AND o.status NOT IN ('CANCELLED','DRAFT')
      )`;
      return condition.op === 'gt' ? sql`${avg} > ${condition.valueCents}` : sql`${avg} < ${condition.valueCents}`;
    }

    case 'total_spent':
      return condition.op === 'gt'
        ? sql`${customers.lifetimeValueCents} > ${condition.valueCents}`
        : sql`${customers.lifetimeValueCents} < ${condition.valueCents}`;

    case 'frequency':
      return sql`(
        SELECT COUNT(*) FROM orders o
        WHERE o.customer_id = ${customers.id}
          AND o.status NOT IN ('CANCELLED','DRAFT')
          AND o.created_at >= now() - make_interval(days => ${condition.days})
      ) >= ${condition.minOrders}`;

    case 'no_purchase_days':
      return sql`(${customers.lastOrderAt} IS NULL OR ${customers.lastOrderAt} < now() - make_interval(days => ${condition.days}))`;

    case 'birthday_month':
      return condition.month
        ? sql`EXTRACT(MONTH FROM ${customers.birthDate}) = ${condition.month}`
        : sql`EXTRACT(MONTH FROM ${customers.birthDate}) = EXTRACT(MONTH FROM now())`;

    case 'lead_score':
      return condition.op === 'gt'
        ? sql`${customers.leadScore} > ${condition.value}`
        : sql`${customers.leadScore} < ${condition.value}`;

    case 'churn_score':
      return condition.op === 'gt'
        ? sql`${customers.churnScore} > ${condition.value}`
        : sql`${customers.churnScore} < ${condition.value}`;
  }
}

/** Traduz os segmentos nomeados clássicos para condições dinâmicas. */
export function presetToConditions(key: SegmentKey): SegmentCondition[] {
  switch (key) {
    case 'NEW':
      return [{ type: 'new_customers' }];
    case 'RECURRING':
      return [{ type: 'recurring', minOrders: 3 }];
    case 'VIP':
      return [{ type: 'vip' }];
    case 'INACTIVE':
      return [{ type: 'inactive', days: 30 }];
    case 'HOT_LEADS':
      return [{ type: 'lead_score', op: 'gt', value: 59 }];
    case 'CHURN_RISK':
      return [{ type: 'churn_score', op: 'gt', value: 64 }];
    case 'CORPORATE':
      return [{ type: 'corporate' }];
    case 'ALL':
    default:
      return [];
  }
}

export interface SegmentMember {
  id: string;
  name: string;
  phone: string;
  leadScore: number;
  churnScore: number;
  ordersCount: number;
  lifetimeValueCents: number;
}

/**
 * Resolve um segmento (preset + condições extras) para clientes concretos.
 * `limit` protege contra um público acidentalmente enorme.
 */
export async function resolveAudience(
  presetKey: SegmentKey,
  definition: SegmentDefinition | null | undefined,
  limit = 5000,
): Promise<SegmentMember[]> {
  const conditions: SegmentCondition[] = [
    ...presetToConditions(presetKey),
    ...(definition?.conditions ?? []),
  ];

  const clauses: SQL[] = conditions.map(conditionToSql);
  // Consentimento não é uma condição opcional da lista — é sempre aplicado.
  clauses.push(sql`${customers.marketingOptIn} = true`);

  return getDb()
    .select({
      id: customers.id,
      name: customers.name,
      phone: customers.phone,
      leadScore: customers.leadScore,
      churnScore: customers.churnScore,
      ordersCount: customers.ordersCount,
      lifetimeValueCents: customers.lifetimeValueCents,
    })
    .from(customers)
    .where(and(...clauses))
    .limit(limit);
}

/** Descrição legível do segmento, para exibir na campanha. */
export function describeConditions(conditions: SegmentCondition[]): string[] {
  return conditions.map((c) => {
    switch (c.type) {
      case 'new_customers':
        return 'clientes novos (até 1 pedido)';
      case 'recurring':
        return `recorrentes (${c.minOrders}+ pedidos)`;
      case 'vip':
        return 'VIP';
      case 'inactive':
        return `inativos há ${c.days} dias`;
      case 'corporate':
        return 'corporativos';
      case 'district':
        return `bairro ${c.value}`;
      case 'bought_product':
        return 'compraram um produto específico';
      case 'bought_category':
        return 'compraram de uma categoria';
      case 'avg_ticket':
        return `ticket médio ${c.op === 'gt' ? '>' : '<'} ${(c.valueCents / 100).toFixed(2)}`;
      case 'total_spent':
        return `total gasto ${c.op === 'gt' ? '>' : '<'} ${(c.valueCents / 100).toFixed(2)}`;
      case 'frequency':
        return `${c.minOrders}+ pedidos em ${c.days} dias`;
      case 'no_purchase_days':
        return `sem comprar há ${c.days} dias`;
      case 'birthday_month':
        return c.month ? `aniversariantes do mês ${c.month}` : 'aniversariantes do mês';
      case 'lead_score':
        return `lead score ${c.op === 'gt' ? '>' : '<'} ${c.value}`;
      case 'churn_score':
        return `churn score ${c.op === 'gt' ? '>' : '<'} ${c.value}`;
    }
  });
}
