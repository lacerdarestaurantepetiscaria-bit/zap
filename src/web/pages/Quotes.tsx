import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type CustomerRow, type ProductRow, type QuoteRow } from '../lib/api';
import { QUOTE_STATUS_LABEL, formatCents, formatDateTime, type QuoteStatus } from '../../shared/domain';
import { useAuth } from '../lib/auth';
import { Badge, Card, Empty, ErrorBox, Loading, Modal, PageHead } from '../components/ui';

export default function QuotesPage() {
  const { can } = useAuth();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [createOpen, setCreateOpen] = useState(false);

  const quotes = useQuery({ queryKey: ['quotes'], queryFn: () => api.get<QuoteRow[]>('/api/quotes') });

  const convert = useMutation({
    mutationFn: (id: string) => api.post<{ id: string }>(`/api/quotes/${id}/convert`),
    onSuccess: (order) => {
      void queryClient.invalidateQueries({ queryKey: ['quotes'] });
      void queryClient.invalidateQueries({ queryKey: ['orders'] });
      navigate(`/orders/${order.id}`);
    },
  });

  const setStatus = useMutation({
    mutationFn: ({ id, status }: { id: string; status: string }) => api.patch(`/api/quotes/${id}/status`, { status }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['quotes'] }),
  });

  return (
    <>
      <PageHead
        title="Orçamentos"
        subtitle="Um orçamento aceito vira pedido sem redigitar nada."
        actions={
          can('quote:write') ? (
            <button className="btn btn-primary" onClick={() => setCreateOpen(true)}>
              Novo orçamento
            </button>
          ) : null
        }
      />

      {convert.error && <ErrorBox error={convert.error} />}
      {setStatus.error && <ErrorBox error={setStatus.error} />}

      <Card>
        {quotes.isLoading ? (
          <Loading />
        ) : quotes.error ? (
          <ErrorBox error={quotes.error} />
        ) : quotes.data!.length === 0 ? (
          <Empty icon="📄" title="Nenhum orçamento" />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>#</th>
                  <th>Cliente</th>
                  <th>Status</th>
                  <th className="num">Total</th>
                  <th>Validade</th>
                  <th>Ações</th>
                </tr>
              </thead>
              <tbody>
                {quotes.data!.map((q) => (
                  <tr key={q.id}>
                    <td style={{ fontWeight: 650 }}>#{q.number}</td>
                    <td>
                      <Link to={`/crm/${q.customerId}`}>{q.customerName}</Link>
                    </td>
                    <td>
                      <Badge status={q.status}>{QUOTE_STATUS_LABEL[q.status as QuoteStatus] ?? q.status}</Badge>
                    </td>
                    <td className="num">{formatCents(q.totalCents)}</td>
                    <td className="small">{formatDateTime(q.validUntil)}</td>
                    <td>
                      <div className="row" style={{ gap: 4 }}>
                        {can('quote:write') && q.status !== 'CONVERTED' && q.status !== 'REJECTED' && (
                          <>
                            <button
                              className="btn btn-sm"
                              disabled={setStatus.isPending}
                              onClick={() => setStatus.mutate({ id: q.id, status: 'ACCEPTED' })}
                            >
                              Aceito
                            </button>
                            <button
                              className="btn btn-sm"
                              disabled={setStatus.isPending}
                              onClick={() => setStatus.mutate({ id: q.id, status: 'REJECTED' })}
                            >
                              Recusado
                            </button>
                          </>
                        )}
                        {can('order:write') && !q.convertedOrderId && q.status !== 'REJECTED' && (
                          <button className="btn btn-sm btn-primary" disabled={convert.isPending} onClick={() => convert.mutate(q.id)}>
                            Converter em pedido
                          </button>
                        )}
                        {q.convertedOrderId && (
                          <Link className="btn btn-sm" to={`/orders/${q.convertedOrderId}`}>
                            Ver pedido
                          </Link>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {createOpen && <CreateQuoteModal onClose={() => setCreateOpen(false)} />}
    </>
  );
}

function CreateQuoteModal({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient();
  const [customerId, setCustomerId] = useState('');
  const [lines, setLines] = useState<{ productId: string; quantity: number }[]>([]);
  const [notes, setNotes] = useState('');

  const customers = useQuery({ queryKey: ['customers', ''], queryFn: () => api.get<CustomerRow[]>('/api/customers') });
  const products = useQuery({ queryKey: ['products'], queryFn: () => api.get<ProductRow[]>('/api/catalog/products') });
  const sellable = (products.data ?? []).filter((p) => p.active && p.available);
  const byId = new Map(sellable.map((p) => [p.id, p]));
  const total = lines.reduce((a, l) => a + (byId.get(l.productId)?.priceCents ?? 0) * l.quantity, 0);

  const create = useMutation({
    mutationFn: () =>
      api.post('/api/quotes', { customerId, items: lines.filter((l) => l.productId), notes: notes || undefined }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['quotes'] });
      onClose();
    },
  });

  return (
    <Modal
      title="Novo orçamento"
      onClose={onClose}
      wide
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancelar
          </button>
          <button
            className="btn btn-primary"
            disabled={create.isPending || !customerId || !lines.some((l) => l.productId)}
            onClick={() => create.mutate()}
          >
            Criar ({formatCents(total)})
          </button>
        </>
      }
    >
      {create.error && <ErrorBox error={create.error} />}
      <div className="field">
        <label htmlFor="quotes-f1">Cliente *</label>
        <select id="quotes-f1" className="select" value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
          <option value="">Selecione…</option>
          {(customers.data ?? []).map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label>Itens *</label>
        <div className="stack">
          {lines.map((line, i) => (
            <div key={i} className="row">
              <select
                className="select"
                value={line.productId}
                onChange={(e) => {
                  const n = [...lines];
                  n[i] = { ...line, productId: e.target.value };
                  setLines(n);
                }}
              >
                <option value="">Produto…</option>
                {sellable.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} — {formatCents(p.priceCents)}
                  </option>
                ))}
              </select>
              <input
                className="input"
                type="number"
                min={1}
                style={{ width: 80 }}
                value={line.quantity}
                onChange={(e) => {
                  const n = [...lines];
                  n[i] = { ...line, quantity: Math.max(1, Number(e.target.value)) };
                  setLines(n);
                }}
              />
              <button className="btn btn-sm" onClick={() => setLines(lines.filter((_, x) => x !== i))}>
                ✕
              </button>
            </div>
          ))}
          <button className="btn btn-sm" onClick={() => setLines([...lines, { productId: '', quantity: 1 }])}>
            + Adicionar item
          </button>
        </div>
      </div>
      <div className="field">
        <label htmlFor="quotes-f2">Observações</label>
        <textarea id="quotes-f2" className="textarea" value={notes} onChange={(e) => setNotes(e.target.value)} />
      </div>
    </Modal>
  );
}
