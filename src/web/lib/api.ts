export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: init.body ? { 'Content-Type': 'application/json' } : undefined,
    ...init,
  });

  if (res.status === 204) return undefined as T;

  const text = await res.text();
  const payload = text ? safeJson(text) : null;

  if (!res.ok) {
    const body = payload as { error?: string; message?: string; issues?: unknown } | null;
    throw new ApiError(
      res.status,
      body?.error ?? 'error',
      body?.message ?? `Erro ${res.status}`,
      body?.issues,
    );
  }

  return payload as T;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export const api = {
  get: <T>(path: string) => request<T>(path),
  post: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) }),
  patch: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: 'PATCH', body: body === undefined ? undefined : JSON.stringify(body) }),
  put: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: 'PUT', body: body === undefined ? undefined : JSON.stringify(body) }),
  del: <T>(path: string) => request<T>(path, { method: 'DELETE' }),
};

/* --------------------------------------------------------------------- types */

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  role: 'ADMIN' | 'MANAGER' | 'AGENT' | 'SALES' | 'MARKETING';
  mustChangePassword?: boolean;
}

export interface DashboardSummary {
  demoMode: boolean;
  periodDays: number;
  sales: { todayCents: number; periodCents: number; orderCount: number; avgTicketCents: number };
  conversations: { open: number; unread: number; aiHandled: number; humanHandled: number };
  customers: { total: number; newInPeriod: number; recurring: number; atRisk: number };
  conversion: { contacted: number; converted: number; rate: number };
  leads: { hot: number; total: number };
  pipeline: { openCount: number; openValueCents: number; wonValueCents: number };
  recovery: { recoveredOrders: number; recoveredValueCents: number };
  ai: { ordersFromAi: number; ordersFromHuman: number; toolCalls: number };
  printing: { queued: number; failed: number; printedToday: number };
  followups: { open: number; overdue: number };
}

export interface ConversationRow {
  id: string;
  customerId: string;
  customerName: string;
  customerPhone: string;
  leadScore: number;
  churnScore: number;
  status: string;
  mode: 'AI' | 'HUMAN';
  priority: string;
  tags: string[];
  unreadCount: number;
  assignedToName: string | null;
  lastMessage: string | null;
  lastMessageAt: string | null;
}

export interface MessageRow {
  id: string;
  direction: 'IN' | 'OUT';
  kind: string;
  body: string;
  authorType: string;
  authorName: string | null;
  deliveryStatus: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface CustomerRow {
  id: string;
  name: string;
  phone: string;
  email: string | null;
  status: string;
  tags: string[];
  companyName: string | null;
  ordersCount: number;
  lifetimeValueCents: number;
  leadScore: number;
  churnScore: number;
  lastOrderAt: string | null;
  isDemo: boolean;
}

export interface OrderRow {
  id: string;
  number: number;
  status: string;
  channel: string;
  createdByType: string;
  totalCents: number;
  customerId: string;
  customerName: string;
  customerPhone: string;
  createdAt: string;
  isDemo: boolean;
}

export interface OrderDetail extends OrderRow {
  subtotalCents: number;
  discountCents: number;
  feeCents: number;
  paymentMethod: string | null;
  deliveryAddress: string | null;
  notes: string;
  items: {
    id: string;
    name: string;
    quantity: number;
    unitPriceCents: number;
    totalCents: number;
    notes: string | null;
    productionSector: string;
    modifiers: { id: string; name: string; priceCents: number }[];
  }[];
  history: { id: string; fromStatus: string | null; toStatus: string; note: string | null; createdAt: string }[];
}

export interface PrintJobRow {
  id: string;
  orderId: string;
  orderNumber: number;
  customerName: string;
  receiptKind: string;
  sector: string | null;
  paperWidth: string;
  status: string;
  copies: number;
  attempts: number;
  maxAttempts: number;
  isReprint: boolean;
  printerName: string | null;
  station: string | null;
  error: string | null;
  createdAt: string;
  printedAt: string | null;
}

export interface ProductRow {
  id: string;
  name: string;
  description: string;
  categoryId: string | null;
  categoryName: string | null;
  priceCents: number;
  productionSector: string;
  available: boolean;
  active: boolean;
  kind: string;
  modifiers: {
    id: string;
    name: string;
    priceCents: number;
    groupName: string;
    groupKey: string;
    kind: string;
    isRequired: boolean;
    maxSelect: number;
  }[];
  comboItems: { productId: string; name: string; quantity: number }[];
}

export interface OpportunityRow {
  id: string;
  title: string;
  stageKey: string;
  valueCents: number;
  probability: number;
  customerId: string;
  customerName: string;
  companyName: string | null;
  expectedCloseAt: string | null;
}

export interface StageRow {
  id: string;
  key: string;
  label: string;
  sortOrder: number;
  isWon: boolean;
  isLost: boolean;
}

export interface FollowupRow {
  id: string;
  title: string;
  reason: string;
  nextAction: string | null;
  status: string;
  priority: string;
  dueAt: string | null;
  createdByType: string;
  customerId: string | null;
  customerName: string | null;
  customerPhone: string | null;
  ownerName: string | null;
}

export interface QuoteRow {
  id: string;
  number: number;
  status: string;
  totalCents: number;
  validUntil: string | null;
  createdAt: string;
  convertedOrderId: string | null;
  customerId: string;
  customerName: string;
}

export interface CampaignRow {
  id: string;
  name: string;
  segmentKey: string;
  segmentFilters: { conditions?: unknown[] };
  body: string;
  status: string;
  audienceCount: number;
  sentCount: number;
  failedCount: number;
  scheduledAt: string | null;
  timezone: string;
  ratePerMinute: number;
  maxRecipients: number | null;
  lastError: string | null;
  createdAt: string;
}

export interface AutomationRow {
  id: string;
  key: string;
  name: string;
  description: string;
  trigger: string;
  enabled: boolean;
  lastRunAt: string | null;
  runCount: number;
}

export interface SystemStatus {
  app: string;
  demoMode: boolean;
  database: string;
  whatsapp: string;
  ai: { provider: string; configured: boolean };
  transcription: { provider: string; configured: boolean };
  printing: { auto: boolean; defaultWidth: string };
  odin: string;
  counts: { customers: number; orders: number; printJobs: number };
  integrations: {
    whatsapp: 'DEMO' | 'CONFIGURADO';
    ai: 'DEMO' | 'CONFIGURADA';
    database: 'PGLITE' | 'POSTGRESQL';
    odin: 'NAO_CONECTADO' | 'CONFIGURADO';
    transcription: 'DEMO' | 'CONFIGURADA';
    printing: 'DEMO' | 'BRIDGE';
  };
}
