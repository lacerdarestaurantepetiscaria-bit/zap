import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type CustomerRow, type OrderRow, type ProductRow } from '../lib/api';
import { ORDER_STATUSES, ORDER_STATUS_LABEL, formatCents, formatDateTime, type OrderStatus } from '../../shared/domain';
import { useAuth } from '../lib/auth';
import { Badge, Card, Empty, ErrorBox, Loading, Modal, PageHead } from '../components/ui';

interface OrderLineDraft {
  productId: string;
  quantity: number;
  notes: string;
  /** Variantes obrigatórias e adicionais escolhidos. */
  modifierIds: string[];
}

interface OptionGroup {
  key: string;
  name: string;
  required: boolean;
  options: ProductRow['modifiers'];
}

/** Agrupa as opções do produto preservando a ordem de cadastro. */
function groupsOf(product: ProductRow): OptionGroup[] {
  const map = new Map<string, OptionGroup>();
  for (const modifier of product.modifiers) {
    const existing = map.get(modifier.groupKey);
    if (existing) {
      existing.options.push(modifier);
      existing.required = existing.required || modifier.isRequired;
    } else {
      map.set(modifier.groupKey, {
        key: modifier.groupKey,
        name: modifier.groupName,
        required: modifier.isRequired,
        options: [modifier],
      });
    }
  }
  return [...map.values()];
}

export default function OrdersPage() {
  const { can } = useAuth();
  const [status, setStatus] = useState('');
  const [createOpen, setCreateOpen] = useState(false);

  const orders = useQuery({
    queryKey: ['orders', status],
    queryFn: () => api.get<OrderRow[]>(`/api/orders${status ? `?status=${status}` : ''}`),
    refetchInterval: 30_000,
  });

  return (
    <>
      <PageHead
        title="Pedidos"
        subtitle="Todos os pedidos, de qualquer origem."
        actions={
          can('order:write') ? (
            <button className="btn btn-primary" onClick={() => setCreateOpen(true)}>
              Novo pedido
            </button>
          ) : null
        }
      />

      <div className="row wrap" style={{ marginBottom: 12 }}>
        <button className={`btn btn-sm ${status === '' ? 'btn-primary' : ''}`} onClick={() => setStatus('')}>
          Todos
        </button>
        {ORDER_STATUSES.map((s) => (
          <button key={s} className={`btn btn-sm ${status === s ? 'btn-primary' : ''}`} onClick={() => setStatus(s)}>
            {ORDER_STATUS_LABEL[s]}
          </button>
        ))}
      </div>

      <Card>
        {orders.isLoading ? (
          <Loading />
        ) : orders.error ? (
          <ErrorBox error={orders.error} />
        ) : orders.data!.length === 0 ? (
          <Empty icon="🧾" title="Nenhum pedido" />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>#</th>
                  <th>Cliente</th>
                  <th>Origem</th>
                  <th>Status</th>
                  <th className="num">Total</th>
                  <th>Criado</th>
                </tr>
              </thead>
              <tbody>
                {orders.data!.map((o) => (
                  <tr key={o.id}>
                    <td>
                      <Link to={`/orders/${o.id}`} style={{ fontWeight: 650 }}>
                        #{o.number}
                      </Link>
                    </td>
                    <td>
                      {o.customerName}
                      <div className="small muted">{o.customerPhone}</div>
                    </td>
                    <td className="small">
                      {o.channel === 'WHATSAPP' ? '📱 WhatsApp' : o.channel === 'QUOTE' ? '📄 Orçamento' : '🖥️ Manual'}
                      {o.createdByType === 'AI' && <div className="faint">🤖 pela IA</div>}
                    </td>
                    <td>
                      <Badge status={o.status}>{ORDER_STATUS_LABEL[o.status as OrderStatus] ?? o.status}</Badge>
                    </td>
                    <td className="num">{formatCents(o.totalCents)}</td>
                    <td className="small">{formatDateTime(o.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {createOpen && <CreateOrderModal onClose={() => setCreateOpen(false)} />}
    </>
  );
}

function CreateOrderModal({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient();
  const [customerId, setCustomerId] = useState('');
  const [lines, setLines] = useState<OrderLineDraft[]>([]);
  const [paymentMethod, setPaymentMethod] = useState('');
  const [notes, setNotes] = useState('');

  const customers = useQuery({ queryKey: ['customers', ''], queryFn: () => api.get<CustomerRow[]>('/api/customers') });
  const products = useQuery({ queryKey: ['products'], queryFn: () => api.get<ProductRow[]>('/api/catalog/products') });

  const sellable = (products.data ?? []).filter((p) => p.active && p.available);
  const productById = new Map(sellable.map((p) => [p.id, p]));

  // Prévia local do total. O valor cobrado é sempre o que o servidor calcular.
  const total = lines.reduce((acc, line) => {
    const product = productById.get(line.productId);
    if (!product) return acc;
    const extras = product.modifiers
      .filter((m) => line.modifierIds.includes(m.id))
      .reduce((sum, m) => sum + m.priceCents, 0);
    return acc + (product.priceCents + extras) * line.quantity;
  }, 0);

  // Um grupo obrigatório sem escolha faz o servidor recusar o pedido; o botão
  // fica desabilitado antes disso, com a pendência visível na própria linha.
  const missing = lines.map((line) => {
    const product = productById.get(line.productId);
    if (!product) return [];
    return groupsOf(product)
      .filter((group) => group.required && !group.options.some((o) => line.modifierIds.includes(o.id)))
      .map((group) => group.name);
  });
  const hasMissing = missing.some((m) => m.length > 0);

  const create = useMutation({
    mutationFn: () =>
      api.post<{ id: string }>('/api/orders', {
        customerId,
        items: lines.map((l) => ({
          productId: l.productId,
          quantity: l.quantity,
          notes: l.notes || undefined,
          modifierIds: l.modifierIds,
        })),
        status: 'CONFIRMED',
        paymentMethod: paymentMethod || undefined,
        notes: notes || undefined,
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['orders'] });
      void queryClient.invalidateQueries({ queryKey: ['print-jobs'] });
      void queryClient.invalidateQueries({ queryKey: ['dashboard'] });
      onClose();
    },
  });

  return (
    <Modal
      title="Novo pedido"
      onClose={onClose}
      wide
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancelar
          </button>
          <button
            className="btn btn-primary"
            disabled={
              create.isPending || !customerId || lines.length === 0 || lines.some((l) => !l.productId) || hasMissing
            }
            onClick={() => create.mutate()}
          >
            Confirmar pedido ({formatCents(total)})
          </button>
        </>
      }
    >
      {create.error && <ErrorBox error={create.error} />}

      <div className="field">
        <label htmlFor="orders-f1">Cliente *</label>
        <select id="orders-f1" className="select" value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
          <option value="">Selecione…</option>
          {(customers.data ?? []).map((c) => (
            <option key={c.id} value={c.id}>
              {c.name} — {c.phone}
            </option>
          ))}
        </select>
      </div>

      <div className="field">
        <label>Itens *</label>
        <div className="stack">
          {lines.map((line, index) => {
            const product = productById.get(line.productId);
            const update = (patch: Partial<OrderLineDraft>) => {
              const next = [...lines];
              next[index] = { ...line, ...patch };
              setLines(next);
            };

            return (
              <div key={index} className="card card-pad" style={{ boxShadow: 'none' }}>
                <div className="row">
                  <select
                    className="select"
                    value={line.productId}
                    onChange={(e) => update({ productId: e.target.value, modifierIds: [] })}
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
                    style={{ width: 78 }}
                    value={line.quantity}
                    onChange={(e) => update({ quantity: Math.max(1, Number(e.target.value)) })}
                  />
                  <input
                    className="input"
                    placeholder="Obs. (ex.: SEM CEBOLA)"
                    value={line.notes}
                    onChange={(e) => update({ notes: e.target.value })}
                  />
                  <button className="btn btn-sm" onClick={() => setLines(lines.filter((_, i) => i !== index))}>
                    ✕
                  </button>
                </div>

                {product &&
                  groupsOf(product).map((group) => (
                    <div key={group.key} style={{ marginTop: 8 }}>
                      <div className="small muted" style={{ fontWeight: 620 }}>
                        {group.name}
                        {group.required ? ' *' : ' (opcional)'}
                      </div>
                      <div className="row wrap" style={{ gap: 6, marginTop: 4 }}>
                        {group.options.map((option) => {
                          const selected = line.modifierIds.includes(option.id);
                          return (
                            <button
                              key={option.id}
                              className={`btn btn-sm ${selected ? 'btn-primary' : ''}`}
                              onClick={() => {
                                // Escolha única troca a opção; adicional alterna.
                                const others = group.required
                                  ? line.modifierIds.filter((id) => !group.options.some((o) => o.id === id))
                                  : line.modifierIds.filter((id) => id !== option.id);
                                update({
                                  modifierIds: selected && !group.required ? others : [...others, option.id],
                                });
                              }}
                            >
                              {option.name}
                              {option.priceCents > 0 ? ` +${formatCents(option.priceCents)}` : ''}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ))}

                {missing[index]?.length > 0 && (
                  <div className="small" style={{ color: 'var(--danger)', marginTop: 6 }}>
                    Falta escolher: {missing[index].join(', ')}
                  </div>
                )}

                {product && product.comboItems.length > 0 && (
                  <div className="small faint" style={{ marginTop: 6 }}>
                    Combo: {product.comboItems.map((c) => `${c.quantity}x ${c.name}`).join(' + ')}
                  </div>
                )}
              </div>
            );
          })}
          <button
            className="btn btn-sm"
            onClick={() => setLines([...lines, { productId: '', quantity: 1, notes: '', modifierIds: [] }])}
          >
            + Adicionar item
          </button>
        </div>
      </div>

      <div className="grid grid-2">
        <div className="field">
          <label htmlFor="orders-f2">Pagamento</label>
          <input id="orders-f2" className="input" value={paymentMethod} onChange={(e) => setPaymentMethod(e.target.value)} placeholder="PIX, dinheiro…" />
        </div>
        <div className="field">
          <label htmlFor="orders-f3">Observação geral</label>
          <input id="orders-f3" className="input" value={notes} onChange={(e) => setNotes(e.target.value)} />
        </div>
      </div>

      <div className="alert alert-info" style={{ marginBottom: 0 }}>
        Os preços vêm do cardápio. Ao confirmar, as vias de impressão são geradas automaticamente.
      </div>
    </Modal>
  );
}
