import {
  PAPER_COLUMNS,
  RECEIPT_KIND_LABEL,
  SECTOR_LABEL,
  formatCents,
  type PaperWidth,
  type ProductionSector,
  type ReceiptKind,
} from '../../../shared/domain.js';

export interface ReceiptItem {
  name: string;
  quantity: number;
  unitPriceCents: number;
  totalCents: number;
  notes?: string | null;
  productionSector: string;
  modifiers: { name: string; quantity: number; priceCents: number }[];
}

export interface ReceiptData {
  establishment: string;
  orderNumber: number;
  createdAt: Date;
  channel: string;
  status: string;
  customerName: string;
  customerPhone: string;
  companyName?: string | null;
  deliveryAddress?: string | null;
  items: ReceiptItem[];
  notes?: string | null;
  subtotalCents: number;
  discountCents: number;
  feeCents: number;
  totalCents: number;
  paymentMethod?: string | null;
  changeForCents?: number | null;
  responsible?: string | null;
  isDemo?: boolean;
}

export interface RenderOptions {
  kind: ReceiptKind;
  width: PaperWidth;
  sector?: ProductionSector | null;
  isReprint?: boolean;
}

/**
 * Renders a monospaced thermal receipt.
 *
 * The production copy deliberately drops prices and totals and blows the
 * operational notes up into their own boxed block: the kitchen needs to read
 * "SEM CEBOLA" across the room, not a price column (§29).
 */
export function renderReceipt(data: ReceiptData, opts: RenderOptions): string {
  const cols = PAPER_COLUMNS[opts.width];
  const L: string[] = [];

  const rule = (ch = '-') => ch.repeat(cols);
  const center = (s: string) => {
    const t = s.slice(0, cols);
    const pad = Math.max(0, Math.floor((cols - t.length) / 2));
    return ' '.repeat(pad) + t;
  };
  const between = (left: string, right: string) => {
    const space = Math.max(1, cols - left.length - right.length);
    return left.length + right.length >= cols
      ? `${left}\n${' '.repeat(Math.max(0, cols - right.length))}${right}`
      : left + ' '.repeat(space) + right;
  };
  const wrap = (text: string, indent = 0) => {
    const width = cols - indent;
    const out: string[] = [];
    for (const paragraph of String(text).split('\n')) {
      let line = '';
      for (const word of paragraph.split(/\s+/).filter(Boolean)) {
        if (!line.length) line = word;
        else if (line.length + 1 + word.length <= width) line += ` ${word}`;
        else {
          out.push(' '.repeat(indent) + line);
          line = word;
        }
      }
      out.push(' '.repeat(indent) + line);
    }
    return out;
  };

  const isProduction = opts.kind === 'PRODUCTION';
  const showMoney = !isProduction;

  /* header */
  L.push(rule('='));
  L.push(center(data.establishment.toUpperCase()));
  if (data.isDemo) L.push(center('*** MODO DEMONSTRACAO ***'));
  L.push(center(RECEIPT_KIND_LABEL[opts.kind].toUpperCase()));
  if (isProduction && opts.sector) {
    L.push(rule('='));
    L.push(center(`>> ${SECTOR_LABEL[opts.sector].toUpperCase()} <<`));
  }
  if (opts.isReprint) L.push(center('** REIMPRESSAO **'));
  L.push(rule('='));

  /* order identity — biggest thing on the production copy */
  L.push('');
  L.push(center(`PEDIDO #${data.orderNumber}`));
  L.push('');
  L.push(between(fmtDate(data.createdAt), fmtTime(data.createdAt)));
  L.push(between(`Origem: ${channelLabel(data.channel)}`, data.status));
  L.push(rule());

  /* customer */
  L.push(`Cliente: ${data.customerName}`);
  if (data.customerPhone) L.push(`Fone...: ${formatPhone(data.customerPhone)}`);
  if (data.companyName) L.push(`Empresa: ${data.companyName}`);
  if (data.deliveryAddress) {
    L.push('Entrega:');
    L.push(...wrap(data.deliveryAddress, 2));
  }
  L.push(rule());

  /* items */
  for (const item of data.items) {
    const qty = `${item.quantity}x`;
    const nameWidth = cols - qty.length - 1 - (showMoney ? 10 : 0);
    const nameLines = wrapTo(item.name.toUpperCase(), nameWidth);

    if (showMoney) {
      L.push(between(`${qty} ${nameLines[0]}`, formatCents(item.totalCents)));
    } else {
      L.push(`${qty} ${nameLines[0]}`);
    }
    for (const extra of nameLines.slice(1)) L.push(`    ${extra}`);

    for (const mod of item.modifiers) {
      const label = `  + ${mod.quantity > 1 ? `${mod.quantity}x ` : ''}${mod.name}`;
      if (showMoney && mod.priceCents) L.push(between(label, formatCents(mod.priceCents * mod.quantity)));
      else L.push(label);
    }

    if (item.notes?.trim()) {
      if (isProduction) {
        // The whole point of the production copy: impossible to miss.
        L.push('');
        L.push(`  ${'*'.repeat(Math.max(0, cols - 2))}`);
        for (const line of wrapTo(`>> ${item.notes.toUpperCase()} <<`, cols - 4)) {
          L.push(`  ${line}`);
        }
        L.push(`  ${'*'.repeat(Math.max(0, cols - 2))}`);
        L.push('');
      } else {
        L.push(...wrap(`Obs: ${item.notes}`, 4));
      }
    }
  }

  L.push(rule());

  /* totals — customer/delivery copies only */
  if (showMoney) {
    L.push(between('Subtotal', formatCents(data.subtotalCents)));
    if (data.discountCents) L.push(between('Desconto', `-${formatCents(data.discountCents)}`));
    if (data.feeCents) L.push(between('Taxa', formatCents(data.feeCents)));
    L.push(rule('='));
    L.push(between('TOTAL', formatCents(data.totalCents)));
    L.push(rule('='));
    if (data.paymentMethod) L.push(between('Pagamento', data.paymentMethod));
    if (data.changeForCents && data.changeForCents > data.totalCents) {
      L.push(between('Troco para', formatCents(data.changeForCents)));
      L.push(between('Levar troco', formatCents(data.changeForCents - data.totalCents)));
    }
  } else {
    const totalItems = data.items.reduce((acc, i) => acc + i.quantity, 0);
    L.push(center(`TOTAL DE ITENS: ${totalItems}`));
  }

  /* general note */
  if (data.notes?.trim()) {
    L.push(rule());
    if (isProduction) {
      L.push(center('*** OBSERVACAO DO CLIENTE ***'));
      L.push(rule('*'));
      for (const line of wrapTo(data.notes.toUpperCase(), cols)) L.push(line);
      L.push(rule('*'));
    } else {
      L.push('OBSERVACOES:');
      L.push(...wrap(data.notes));
    }
  }

  L.push(rule());
  if (data.responsible) L.push(`Responsavel: ${data.responsible}`);
  L.push(center(`Impresso em ${fmtDate(new Date())} ${fmtTime(new Date())}`));
  L.push('');
  L.push('');

  return L.join('\n');
}

function wrapTo(text: string, width: number): string[] {
  if (width <= 0) return [text];
  const out: string[] = [];
  let line = '';
  for (const word of String(text).split(/\s+/).filter(Boolean)) {
    if (!line.length) line = word;
    else if (line.length + 1 + word.length <= width) line += ` ${word}`;
    else {
      out.push(line);
      line = word;
    }
  }
  if (line.length) out.push(line);
  return out.length ? out : [''];
}

function fmtDate(d: Date): string {
  return d.toLocaleDateString('pt-BR');
}

function fmtTime(d: Date): string {
  return d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
}

function channelLabel(channel: string): string {
  if (channel === 'WHATSAPP') return 'WhatsApp';
  if (channel === 'QUOTE') return 'Orcamento';
  return 'Manual';
}

function formatPhone(phone: string): string {
  const d = phone.replace(/\D/g, '');
  const local = d.startsWith('55') ? d.slice(2) : d;
  if (local.length === 11) return `(${local.slice(0, 2)}) ${local.slice(2, 7)}-${local.slice(7)}`;
  if (local.length === 10) return `(${local.slice(0, 2)}) ${local.slice(2, 6)}-${local.slice(6)}`;
  return phone;
}
