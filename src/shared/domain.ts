/**
 * Domain vocabulary shared by server and web. Kept dependency-free on purpose so
 * both the Node build (NodeNext) and the Vite build can import it directly.
 */

export const ORDER_STATUSES = [
  'DRAFT',
  'AWAITING_CONFIRMATION',
  'CONFIRMED',
  'PREPARING',
  'READY',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'CANCELLED',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const ORDER_STATUS_LABEL: Record<OrderStatus, string> = {
  DRAFT: 'Rascunho',
  AWAITING_CONFIRMATION: 'Aguardando confirmação',
  CONFIRMED: 'Confirmado',
  PREPARING: 'Preparando',
  READY: 'Pronto',
  OUT_FOR_DELIVERY: 'Saiu para entrega',
  DELIVERED: 'Entregue',
  CANCELLED: 'Cancelado',
};

/** Allowed status transitions. Enforced server-side so an order cannot jump states. */
export const ORDER_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  DRAFT: ['AWAITING_CONFIRMATION', 'CONFIRMED', 'CANCELLED'],
  AWAITING_CONFIRMATION: ['CONFIRMED', 'CANCELLED'],
  CONFIRMED: ['PREPARING', 'CANCELLED'],
  PREPARING: ['READY', 'CANCELLED'],
  READY: ['OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED'],
  OUT_FOR_DELIVERY: ['DELIVERED', 'CANCELLED'],
  DELIVERED: [],
  CANCELLED: [],
};

export const QUOTE_STATUSES = ['DRAFT', 'SENT', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'CONVERTED'] as const;
export type QuoteStatus = (typeof QUOTE_STATUSES)[number];

export const QUOTE_STATUS_LABEL: Record<QuoteStatus, string> = {
  DRAFT: 'Rascunho',
  SENT: 'Enviado',
  ACCEPTED: 'Aceito',
  REJECTED: 'Recusado',
  EXPIRED: 'Expirado',
  CONVERTED: 'Convertido em pedido',
};

export const DEFAULT_PIPELINE_STAGES = [
  { key: 'NEW_LEAD', label: 'Novo Lead', probability: 10 },
  { key: 'CONTACT', label: 'Contato', probability: 20 },
  { key: 'QUALIFIED', label: 'Qualificado', probability: 35 },
  { key: 'QUOTE', label: 'Orçamento', probability: 55 },
  { key: 'NEGOTIATION', label: 'Negociação', probability: 75 },
  { key: 'WON', label: 'Fechado', probability: 100 },
  { key: 'LOST', label: 'Perdido', probability: 0 },
] as const;

export const PRODUCTION_SECTORS = ['KITCHEN', 'GRILL', 'BAR', 'CASHIER', 'DISPATCH'] as const;
export type ProductionSector = (typeof PRODUCTION_SECTORS)[number];

export const SECTOR_LABEL: Record<ProductionSector, string> = {
  KITCHEN: 'Cozinha',
  GRILL: 'Chapa',
  BAR: 'Bar',
  CASHIER: 'Caixa',
  DISPATCH: 'Expedição',
};

export const PRINT_JOB_STATUSES = ['QUEUED', 'PRINTING', 'PRINTED', 'FAILED', 'CANCELLED'] as const;
export type PrintJobStatus = (typeof PRINT_JOB_STATUSES)[number];

export const PRINT_JOB_STATUS_LABEL: Record<PrintJobStatus, string> = {
  QUEUED: 'Aguardando',
  PRINTING: 'Imprimindo',
  PRINTED: 'Impresso',
  FAILED: 'Falhou',
  CANCELLED: 'Cancelado',
};

/** A print job renders one of these "vias" (copies) of an order. */
export const RECEIPT_KINDS = ['CUSTOMER', 'PRODUCTION', 'DELIVERY'] as const;
export type ReceiptKind = (typeof RECEIPT_KINDS)[number];

export const RECEIPT_KIND_LABEL: Record<ReceiptKind, string> = {
  CUSTOMER: 'Via do cliente',
  PRODUCTION: 'Via de produção',
  DELIVERY: 'Via de entrega',
};

export const PAPER_WIDTHS = ['MM58', 'MM80'] as const;
export type PaperWidth = (typeof PAPER_WIDTHS)[number];

/** Printable characters per line for each thermal paper width (Font A, 12x24). */
export const PAPER_COLUMNS: Record<PaperWidth, number> = { MM58: 32, MM80: 48 };

export const LEAD_TIERS = ['COLD', 'WARM', 'HOT', 'VERY_HOT'] as const;
export type LeadTier = (typeof LEAD_TIERS)[number];

export const LEAD_TIER_LABEL: Record<LeadTier, string> = {
  COLD: 'Frio',
  WARM: 'Morno',
  HOT: 'Quente',
  VERY_HOT: 'Muito quente',
};

export const CHURN_TIERS = ['LOW', 'MEDIUM', 'HIGH'] as const;
export type ChurnTier = (typeof CHURN_TIERS)[number];

export const CHURN_TIER_LABEL: Record<ChurnTier, string> = {
  LOW: 'Baixo',
  MEDIUM: 'Médio',
  HIGH: 'Alto',
};

export function leadTier(score: number): LeadTier {
  if (score >= 80) return 'VERY_HOT';
  if (score >= 60) return 'HOT';
  if (score >= 35) return 'WARM';
  return 'COLD';
}

export function churnTier(score: number): ChurnTier {
  if (score >= 65) return 'HIGH';
  if (score >= 35) return 'MEDIUM';
  return 'LOW';
}

export const CONVERSATION_MODES = ['AI', 'HUMAN'] as const;
export type ConversationMode = (typeof CONVERSATION_MODES)[number];

export const CONVERSATION_STATUSES = ['OPEN', 'WAITING', 'CLOSED'] as const;
export type ConversationStatus = (typeof CONVERSATION_STATUSES)[number];

export const SEGMENT_KEYS = [
  'ALL',
  'NEW',
  'RECURRING',
  'VIP',
  'INACTIVE',
  'HOT_LEADS',
  'CHURN_RISK',
  'CORPORATE',
] as const;
export type SegmentKey = (typeof SEGMENT_KEYS)[number];

export const SEGMENT_LABEL: Record<SegmentKey, string> = {
  ALL: 'Todos os clientes',
  NEW: 'Novos clientes',
  RECURRING: 'Recorrentes',
  VIP: 'VIP',
  INACTIVE: 'Inativos',
  HOT_LEADS: 'Leads quentes',
  CHURN_RISK: 'Risco de churn',
  CORPORATE: 'Corporativo',
};

export function formatBRL(value: number | string | null | undefined): string {
  const n = typeof value === 'string' ? Number(value) : (value ?? 0);
  return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(
    Number.isFinite(n) ? n : 0,
  );
}

/** Money is stored as integer cents everywhere; this is the only place it becomes a decimal. */
export function formatCents(cents: number | null | undefined): string {
  return formatBRL((cents ?? 0) / 100);
}

/** Parses user input ("12,50", "R$ 12.50", 12.5) into integer cents. */
export function parseCents(input: string | number | null | undefined): number {
  if (input === null || input === undefined || input === '') return 0;
  if (typeof input === 'number') return Math.round(input * 100);
  const cleaned = input.replace(/[^\d,.-]/g, '').replace(/\.(?=\d{3}\b)/g, '').replace(',', '.');
  const n = Number(cleaned);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

export function formatDateTime(value: string | Date | null | undefined): string {
  if (!value) return '—';
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
}

/** Normalises a Brazilian phone number to digits-only E.164-ish form used as the CRM key. */
export function normalizePhone(raw: string): string {
  const digits = String(raw ?? '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length <= 11 && !digits.startsWith('55')) return `55${digits}`;
  return digits;
}
