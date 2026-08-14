import { sql } from 'drizzle-orm';
import { getDb } from '../../db/client.js';
import { env } from '../../config/env.js';

/**
 * All figures come from real rows. In DEMO mode the underlying data is seeded and
 * flagged `is_demo`, and the UI labels it — production numbers are never mixed
 * with invented ones (§26, §38).
 */

export interface DashboardSummary {
  demoMode: boolean;
  periodDays: number;
  sales: { todayCents: number; periodCents: number; orderCount: number; avgTicketCents: number };
  conversations: { open: number; unread: number; aiHandled: number; humanHandled: number };
  customers: { total: number; newInPeriod: number; recurring: number; atRisk: number };
  /** Share of customers contacted in the period that placed an order in it. */
  conversion: { contacted: number; converted: number; rate: number };
  leads: { hot: number; total: number };
  pipeline: { openCount: number; openValueCents: number; wonValueCents: number };
  recovery: { recoveredOrders: number; recoveredValueCents: number };
  ai: { ordersFromAi: number; ordersFromHuman: number; toolCalls: number };
  printing: { queued: number; failed: number; printedToday: number };
  followups: { open: number; overdue: number };
}

export async function dashboardSummary(days = 30): Promise<DashboardSummary> {
  const db = getDb();
  const interval = sql.raw(`interval '${Math.max(1, Math.min(365, Math.trunc(days)))} days'`);

  const [row] = await db
    .select({
      salesToday: sql<number>`(SELECT COALESCE(SUM(total_cents),0) FROM orders WHERE status NOT IN ('CANCELLED','DRAFT') AND created_at >= date_trunc('day', now()))::int`,
      salesPeriod: sql<number>`(SELECT COALESCE(SUM(total_cents),0) FROM orders WHERE status NOT IN ('CANCELLED','DRAFT') AND created_at >= now() - ${interval})::int`,
      orderCount: sql<number>`(SELECT COUNT(*) FROM orders WHERE status NOT IN ('CANCELLED','DRAFT') AND created_at >= now() - ${interval})::int`,
      avgTicket: sql<number>`(SELECT COALESCE(AVG(total_cents),0) FROM orders WHERE status NOT IN ('CANCELLED','DRAFT') AND created_at >= now() - ${interval})::int`,

      convOpen: sql<number>`(SELECT COUNT(*) FROM conversations WHERE status <> 'CLOSED')::int`,
      convUnread: sql<number>`(SELECT COALESCE(SUM(unread_count),0) FROM conversations)::int`,
      convAi: sql<number>`(SELECT COUNT(*) FROM conversations WHERE mode = 'AI' AND status <> 'CLOSED')::int`,
      convHuman: sql<number>`(SELECT COUNT(*) FROM conversations WHERE mode = 'HUMAN' AND status <> 'CLOSED')::int`,

      customersTotal: sql<number>`(SELECT COUNT(*) FROM customers)::int`,
      customersNew: sql<number>`(SELECT COUNT(*) FROM customers WHERE created_at >= now() - ${interval})::int`,
      customersRecurring: sql<number>`(SELECT COUNT(*) FROM customers WHERE orders_count >= 3)::int`,
      customersAtRisk: sql<number>`(SELECT COUNT(*) FROM customers WHERE churn_score >= 65)::int`,

      leadsHot: sql<number>`(SELECT COUNT(*) FROM customers WHERE lead_score >= 60)::int`,

      contacted: sql<number>`(SELECT COUNT(DISTINCT customer_id) FROM messages WHERE direction = 'IN' AND created_at >= now() - ${interval})::int`,
      converted: sql<number>`(SELECT COUNT(DISTINCT o.customer_id) FROM orders o WHERE o.status NOT IN ('CANCELLED','DRAFT') AND o.created_at >= now() - ${interval} AND EXISTS (SELECT 1 FROM messages m WHERE m.customer_id = o.customer_id AND m.direction = 'IN' AND m.created_at >= now() - ${interval}))::int`,

      pipelineOpen: sql<number>`(SELECT COUNT(*) FROM opportunities WHERE closed_at IS NULL)::int`,
      pipelineValue: sql<number>`(SELECT COALESCE(SUM(value_cents),0) FROM opportunities WHERE closed_at IS NULL)::int`,
      pipelineWon: sql<number>`(SELECT COALESCE(SUM(value_cents),0) FROM opportunities o JOIN pipeline_stages s ON s.key = o.stage_key WHERE s.is_won)::int`,

      recoveredOrders: sql<number>`(SELECT COUNT(*) FROM orders o WHERE o.status NOT IN ('CANCELLED','DRAFT') AND EXISTS (SELECT 1 FROM followups f WHERE f.customer_id = o.customer_id AND f.status = 'DONE' AND f.completed_at < o.created_at AND f.created_by_type <> 'USER'))::int`,
      recoveredValue: sql<number>`(SELECT COALESCE(SUM(o.total_cents),0) FROM orders o WHERE o.status NOT IN ('CANCELLED','DRAFT') AND EXISTS (SELECT 1 FROM followups f WHERE f.customer_id = o.customer_id AND f.status = 'DONE' AND f.completed_at < o.created_at AND f.created_by_type <> 'USER'))::int`,

      ordersAi: sql<number>`(SELECT COUNT(*) FROM orders WHERE created_by_type = 'AI' AND status NOT IN ('CANCELLED','DRAFT'))::int`,
      ordersHuman: sql<number>`(SELECT COUNT(*) FROM orders WHERE created_by_type = 'USER' AND status NOT IN ('CANCELLED','DRAFT'))::int`,
      toolCalls: sql<number>`(SELECT COUNT(*) FROM ai_tool_calls)::int`,

      printQueued: sql<number>`(SELECT COUNT(*) FROM print_jobs WHERE status IN ('QUEUED','PRINTING'))::int`,
      printFailed: sql<number>`(SELECT COUNT(*) FROM print_jobs WHERE status = 'FAILED')::int`,
      printedToday: sql<number>`(SELECT COUNT(*) FROM print_jobs WHERE status = 'PRINTED' AND printed_at >= date_trunc('day', now()))::int`,

      followupsOpen: sql<number>`(SELECT COUNT(*) FROM followups WHERE status = 'OPEN')::int`,
      followupsOverdue: sql<number>`(SELECT COUNT(*) FROM followups WHERE status = 'OPEN' AND due_at < now())::int`,
    })
    .from(sql`(SELECT 1) t`);

  return {
    demoMode: env.DEMO_MODE,
    periodDays: days,
    sales: {
      todayCents: row.salesToday,
      periodCents: row.salesPeriod,
      orderCount: row.orderCount,
      avgTicketCents: row.avgTicket,
    },
    conversations: {
      open: row.convOpen,
      unread: row.convUnread,
      aiHandled: row.convAi,
      humanHandled: row.convHuman,
    },
    customers: {
      total: row.customersTotal,
      newInPeriod: row.customersNew,
      recurring: row.customersRecurring,
      atRisk: row.customersAtRisk,
    },
    conversion: {
      contacted: row.contacted,
      converted: row.converted,
      rate: row.contacted > 0 ? Math.round((row.converted / row.contacted) * 100) : 0,
    },
    leads: { hot: row.leadsHot, total: row.customersTotal },
    pipeline: { openCount: row.pipelineOpen, openValueCents: row.pipelineValue, wonValueCents: row.pipelineWon },
    recovery: { recoveredOrders: row.recoveredOrders, recoveredValueCents: row.recoveredValue },
    ai: { ordersFromAi: row.ordersAi, ordersFromHuman: row.ordersHuman, toolCalls: row.toolCalls },
    printing: { queued: row.printQueued, failed: row.printFailed, printedToday: row.printedToday },
    followups: { open: row.followupsOpen, overdue: row.followupsOverdue },
  };
}

export interface SeriesPoint {
  day: string;
  revenueCents: number;
  orders: number;
}

export async function salesSeries(days = 14): Promise<SeriesPoint[]> {
  const db = getDb();
  const span = Math.max(1, Math.min(365, Math.trunc(days)));
  const rows = await db.execute(sql`
    SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
           COALESCE(SUM(o.total_cents), 0)::int AS revenue_cents,
           COUNT(o.id)::int AS orders
    FROM generate_series(date_trunc('day', now()) - (${sql.raw(`interval '${span - 1} days'`)}), date_trunc('day', now()), interval '1 day') AS d(day)
    LEFT JOIN orders o
      ON date_trunc('day', o.created_at) = d.day
     AND o.status NOT IN ('CANCELLED','DRAFT')
    GROUP BY d.day
    ORDER BY d.day
  `);

  const list = ((rows as unknown as { rows?: Record<string, any>[] }).rows ?? []) as {
    day: string;
    revenue_cents: number;
    orders: number;
  }[];

  return list.map((r) => ({ day: r.day, revenueCents: Number(r.revenue_cents), orders: Number(r.orders) }));
}

export interface RevenueReport {
  periodDays: number;
  byChannel: { channel: string; orders: number; revenueCents: number }[];
  byProduct: { name: string; quantity: number; revenueCents: number }[];
  byStatus: { status: string; orders: number }[];
  topCustomers: { name: string; orders: number; revenueCents: number }[];
  bySector: { sector: string; quantity: number }[];
}

export async function revenueReport(days = 30): Promise<RevenueReport> {
  const db = getDb();
  const interval = sql.raw(`interval '${Math.max(1, Math.min(365, Math.trunc(days)))} days'`);

  const query = async (text: ReturnType<typeof sql>) => {
    const r = await db.execute(text);
    return ((r as unknown as { rows?: Record<string, any>[] }).rows ?? []) as Record<string, any>[];
  };

  const [byChannel, byProduct, byStatus, topCustomers, bySector] = await Promise.all([
    query(sql`SELECT channel, COUNT(*)::int AS orders, COALESCE(SUM(total_cents),0)::int AS revenue_cents
              FROM orders WHERE status NOT IN ('CANCELLED','DRAFT') AND created_at >= now() - ${interval}
              GROUP BY channel ORDER BY revenue_cents DESC`),
    query(sql`SELECT oi.name, SUM(oi.quantity)::int AS quantity, COALESCE(SUM(oi.total_cents),0)::int AS revenue_cents
              FROM order_items oi JOIN orders o ON o.id = oi.order_id
              WHERE o.status NOT IN ('CANCELLED','DRAFT') AND o.created_at >= now() - ${interval}
              GROUP BY oi.name ORDER BY revenue_cents DESC LIMIT 20`),
    query(sql`SELECT status, COUNT(*)::int AS orders FROM orders
              WHERE created_at >= now() - ${interval} GROUP BY status ORDER BY orders DESC`),
    query(sql`SELECT c.name, COUNT(o.id)::int AS orders, COALESCE(SUM(o.total_cents),0)::int AS revenue_cents
              FROM orders o JOIN customers c ON c.id = o.customer_id
              WHERE o.status NOT IN ('CANCELLED','DRAFT') AND o.created_at >= now() - ${interval}
              GROUP BY c.name ORDER BY revenue_cents DESC LIMIT 10`),
    query(sql`SELECT oi.production_sector AS sector, SUM(oi.quantity)::int AS quantity
              FROM order_items oi JOIN orders o ON o.id = oi.order_id
              WHERE o.status NOT IN ('CANCELLED','DRAFT') AND o.created_at >= now() - ${interval}
              GROUP BY oi.production_sector ORDER BY quantity DESC`),
  ]);

  return {
    periodDays: days,
    byChannel: byChannel.map((r) => ({ channel: r.channel, orders: Number(r.orders), revenueCents: Number(r.revenue_cents) })),
    byProduct: byProduct.map((r) => ({ name: r.name, quantity: Number(r.quantity), revenueCents: Number(r.revenue_cents) })),
    byStatus: byStatus.map((r) => ({ status: r.status, orders: Number(r.orders) })),
    topCustomers: topCustomers.map((r) => ({ name: r.name, orders: Number(r.orders), revenueCents: Number(r.revenue_cents) })),
    bySector: bySector.map((r) => ({ sector: r.sector, quantity: Number(r.quantity) })),
  };
}
