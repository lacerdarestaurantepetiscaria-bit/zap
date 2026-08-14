import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type OrderDetail, type PrintJobRow } from '../lib/api';
import {
  ORDER_STATUS_LABEL,
  ORDER_TRANSITIONS,
  PAPER_WIDTHS,
  RECEIPT_KINDS,
  RECEIPT_KIND_LABEL,
  SECTOR_LABEL,
  formatCents,
  formatDateTime,
  type OrderStatus,
  type PaperWidth,
  type ReceiptKind,
} from '../../shared/domain';
import { useAuth } from '../lib/auth';
import { Badge, Card, ErrorBox, Loading, Modal, PageHead } from '../components/ui';

export default function OrderPage() {
  const { id } = useParams<{ id: string }>();
  const { can } = useAuth();
  const queryClient = useQueryClient();
  const [printOpen, setPrintOpen] = useState(false);

  const order = useQuery({
    queryKey: ['order', id],
    queryFn: () => api.get<OrderDetail>(`/api/orders/${id}`),
    enabled: Boolean(id),
  });

  const jobs = useQuery({
    queryKey: ['print-jobs', 'order', id],
    queryFn: () => api.get<PrintJobRow[]>(`/api/print/jobs?orderId=${id}`),
    enabled: Boolean(id),
  });

  const changeStatus = useMutation({
    mutationFn: (status: OrderStatus) => api.patch(`/api/orders/${id}/status`, { status }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['order', id] });
      void queryClient.invalidateQueries({ queryKey: ['orders'] });
      void queryClient.invalidateQueries({ queryKey: ['print-jobs'] });
    },
  });

  if (order.isLoading) return <Loading rows={6} />;
  if (order.error) return <ErrorBox error={order.error} />;
  const o = order.data!;
  const nextStatuses = ORDER_TRANSITIONS[o.status as OrderStatus] ?? [];

  return (
    <>
      <PageHead
        title={`Pedido #${o.number}`}
        subtitle={`${o.customerName} · ${o.customerPhone} · ${formatDateTime(o.createdAt)}`}
        actions={
          <>
            <Link className="btn" to="/orders">
              ← Pedidos
            </Link>
            {can('print:execute') && (
              <button className="btn btn-primary" onClick={() => setPrintOpen(true)}>
                🖨️ Imprimir
              </button>
            )}
          </>
        }
      />

      {changeStatus.error && <ErrorBox error={changeStatus.error} />}

      <div className="grid grid-2">
        <Card>
          <div className="card-head">
            <h3>Itens</h3>
            <Badge status={o.status}>{ORDER_STATUS_LABEL[o.status as OrderStatus] ?? o.status}</Badge>
          </div>
          <div className="table-wrap">
            <table>
              <tbody>
                {o.items.map((i) => (
                  <tr key={i.id}>
                    <td>
                      <strong>
                        {i.quantity}x {i.name}
                      </strong>
                      <div className="small faint">
                        {SECTOR_LABEL[i.productionSector as keyof typeof SECTOR_LABEL] ?? i.productionSector}
                      </div>
                      {i.modifiers.map((m) => (
                        <div key={m.id} className="small muted">
                          + {m.name} ({formatCents(m.priceCents)})
                        </div>
                      ))}
                      {i.notes && (
                        <div style={{ color: 'var(--danger)', fontWeight: 700, fontSize: 12, marginTop: 3 }}>
                          ⚠ {i.notes}
                        </div>
                      )}
                    </td>
                    <td className="num">{formatCents(i.totalCents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="card-pad stack">
            <div className="row-between small">
              <span className="muted">Subtotal</span>
              <span>{formatCents(o.subtotalCents)}</span>
            </div>
            {o.discountCents > 0 && (
              <div className="row-between small">
                <span className="muted">Desconto</span>
                <span>-{formatCents(o.discountCents)}</span>
              </div>
            )}
            {o.feeCents > 0 && (
              <div className="row-between small">
                <span className="muted">Taxa</span>
                <span>{formatCents(o.feeCents)}</span>
              </div>
            )}
            <div className="row-between" style={{ fontWeight: 720, fontSize: 16 }}>
              <span>Total</span>
              <span>{formatCents(o.totalCents)}</span>
            </div>
          </div>
        </Card>

        <div className="stack">
          <Card>
            <div className="card-head">
              <h3>Dados</h3>
            </div>
            <div className="card-pad stack small">
              <Row label="Origem" value={o.channel === 'WHATSAPP' ? 'WhatsApp' : o.channel === 'QUOTE' ? 'Orçamento' : 'Manual'} />
              <Row label="Criado por" value={o.createdByType === 'AI' ? '🤖 IA' : o.createdByType === 'SYSTEM' ? 'Sistema' : 'Equipe'} />
              <Row label="Pagamento" value={o.paymentMethod ?? '—'} />
              <Row label="Entrega" value={o.deliveryAddress ?? '—'} />
              {o.notes && <Row label="Observação" value={o.notes} />}
            </div>
          </Card>

          {can('order:write') && nextStatuses.length > 0 && (
            <Card>
              <div className="card-head">
                <h3>Avançar status</h3>
              </div>
              <div className="card-pad row wrap">
                {nextStatuses.map((s) => (
                  <button
                    key={s}
                    className={`btn btn-sm ${s === 'CANCELLED' ? 'btn-danger' : 'btn-primary'}`}
                    disabled={changeStatus.isPending}
                    onClick={() => changeStatus.mutate(s)}
                  >
                    {ORDER_STATUS_LABEL[s]}
                  </button>
                ))}
              </div>
            </Card>
          )}

          <Card>
            <div className="card-head">
              <h3>Impressões</h3>
            </div>
            <div className="card-pad stack small">
              {(jobs.data ?? []).length === 0 ? (
                <span className="muted">Nenhuma via gerada.</span>
              ) : (
                jobs.data!.map((j) => (
                  <div key={j.id} className="row-between">
                    <span>
                      {RECEIPT_KIND_LABEL[j.receiptKind as ReceiptKind] ?? j.receiptKind}
                      {j.sector ? ` · ${SECTOR_LABEL[j.sector as keyof typeof SECTOR_LABEL]}` : ''}
                      {j.isReprint ? ' (reimpressão)' : ''}
                    </span>
                    <Badge status={j.status}>{j.status}</Badge>
                  </div>
                ))
              )}
              <Link className="btn btn-sm" to="/print">
                Ver central de impressão
              </Link>
            </div>
          </Card>

          <Card>
            <div className="card-head">
              <h3>Histórico</h3>
            </div>
            <div className="card-pad stack small">
              {o.history.map((h) => (
                <div key={h.id} className="row-between">
                  <span>
                    {h.fromStatus ? `${h.fromStatus} → ` : ''}
                    <strong>{h.toStatus}</strong>
                    {h.note ? ` — ${h.note}` : ''}
                  </span>
                  <span className="muted">{formatDateTime(h.createdAt)}</span>
                </div>
              ))}
            </div>
          </Card>
        </div>
      </div>

      {printOpen && <PrintModal orderId={o.id} onClose={() => setPrintOpen(false)} />}
    </>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="row-between">
      <span className="muted">{label}</span>
      <span style={{ fontWeight: 600, textAlign: 'right' }}>{value}</span>
    </div>
  );
}

function PrintModal({ orderId, onClose }: { orderId: string; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [kind, setKind] = useState<ReceiptKind>('CUSTOMER');
  const [width, setWidth] = useState<PaperWidth>('MM80');
  const [sector, setSector] = useState('');

  const preview = useQuery({
    queryKey: ['preview', orderId, kind, width, sector],
    queryFn: () =>
      api.get<{ content: string }>(
        `/api/print/preview/${orderId}?kind=${kind}&width=${width}${sector ? `&sector=${sector}` : ''}`,
      ),
  });

  const send = useMutation({
    mutationFn: () =>
      api.post(`/api/print/orders/${orderId}`, { kind, width, sector: sector || undefined }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['print-jobs'] });
      onClose();
    },
  });

  return (
    <Modal
      title="Imprimir pedido"
      onClose={onClose}
      wide
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancelar
          </button>
          <button className="btn" onClick={() => window.print()}>
            Imprimir pelo navegador
          </button>
          <button className="btn btn-primary" disabled={send.isPending} onClick={() => send.mutate()}>
            Enviar para impressora
          </button>
        </>
      }
    >
      <div className="row wrap no-print" style={{ marginBottom: 14 }}>
        <select className="select" style={{ width: 190 }} value={kind} onChange={(e) => setKind(e.target.value as ReceiptKind)}>
          {RECEIPT_KINDS.map((k) => (
            <option key={k} value={k}>
              {RECEIPT_KIND_LABEL[k]}
            </option>
          ))}
        </select>
        <select className="select" style={{ width: 120 }} value={width} onChange={(e) => setWidth(e.target.value as PaperWidth)}>
          {PAPER_WIDTHS.map((w) => (
            <option key={w} value={w}>
              {w === 'MM58' ? '58 mm' : '80 mm'}
            </option>
          ))}
        </select>
        {kind === 'PRODUCTION' && (
          <select className="select" style={{ width: 160 }} value={sector} onChange={(e) => setSector(e.target.value)}>
            <option value="">Todos os setores</option>
            {Object.entries(SECTOR_LABEL).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
        )}
      </div>

      {send.error && <ErrorBox error={send.error} />}

      {preview.isLoading ? (
        <Loading />
      ) : preview.error ? (
        <ErrorBox error={preview.error} />
      ) : (
        <pre className={`receipt ${width === 'MM58' ? 'receipt-58' : 'receipt-80'}`}>{preview.data!.content}</pre>
      )}
    </Modal>
  );
}
