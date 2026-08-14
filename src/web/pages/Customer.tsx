import { Link, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, type OpportunityRow, type OrderRow } from '../lib/api';
import { CHURN_TIER_LABEL, LEAD_TIER_LABEL, formatCents, formatDateTime } from '../../shared/domain';
import { Badge, Card, Empty, ErrorBox, Loading, PageHead, Stat } from '../components/ui';

interface CustomerDetail {
  id: string;
  name: string;
  phone: string;
  email: string | null;
  status: string;
  tags: string[];
  notes: string;
  companyName: string | null;
  ordersCount: number;
  lifetimeValueCents: number;
  avgTicketCents: number;
  lastOrderAt: string | null;
  lastContactAt: string | null;
  orders: OrderRow[];
  opportunities: OpportunityRow[];
  favourites: { name: string; qty: number }[];
  scores: {
    leadScore: number;
    leadTier: keyof typeof LEAD_TIER_LABEL;
    leadReasons: string[];
    churnScore: number;
    churnTier: keyof typeof CHURN_TIER_LABEL;
    churnReasons: string[];
  };
  nextBestOffers: { productId: string; name: string; priceCents: number; reason: string; confidence: string }[];
}

export default function CustomerPage() {
  const { id } = useParams<{ id: string }>();
  const query = useQuery({
    queryKey: ['customer', id],
    queryFn: () => api.get<CustomerDetail>(`/api/customers/${id}`),
    enabled: Boolean(id),
  });

  if (query.isLoading) return <Loading rows={6} />;
  if (query.error) return <ErrorBox error={query.error} />;
  const c = query.data!;

  return (
    <>
      <PageHead
        title={c.name}
        subtitle={`${c.phone}${c.companyName ? ` · ${c.companyName}` : ''}`}
        actions={
          <Link className="btn" to="/crm">
            ← Voltar ao CRM
          </Link>
        }
      />

      <div className="grid grid-4">
        <Stat label="Total comprado" value={formatCents(c.lifetimeValueCents)} />
        <Stat label="Pedidos" value={c.ordersCount} />
        <Stat label="Ticket médio" value={formatCents(c.avgTicketCents)} />
        <Stat label="Última compra" value={formatDateTime(c.lastOrderAt)} />
      </div>

      <div className="grid grid-2 mt-3">
        <Card>
          <div className="card-head">
            <h3>Lead Score</h3>
            <Badge tone={c.scores.leadScore >= 60 ? 'danger' : c.scores.leadScore >= 35 ? 'warning' : undefined}>
              {c.scores.leadScore} · {LEAD_TIER_LABEL[c.scores.leadTier]}
            </Badge>
          </div>
          <div className="card-pad">
            <div className="small muted" style={{ marginBottom: 6 }}>Por que esta classificação:</div>
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {c.scores.leadReasons.map((r, i) => (
                <li key={i} className="small">{r}</li>
              ))}
            </ul>
          </div>
        </Card>

        <Card>
          <div className="card-head">
            <h3>Risco de Churn</h3>
            <Badge tone={c.scores.churnScore >= 65 ? 'danger' : c.scores.churnScore >= 35 ? 'warning' : 'success'}>
              {c.scores.churnScore} · {CHURN_TIER_LABEL[c.scores.churnTier]}
            </Badge>
          </div>
          <div className="card-pad">
            <div className="small muted" style={{ marginBottom: 6 }}>Por que esta classificação:</div>
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {c.scores.churnReasons.map((r, i) => (
                <li key={i} className="small">{r}</li>
              ))}
            </ul>
            <div className="small faint mt-3">
              Indicador estatístico baseado no histórico — é uma estimativa, não uma previsão garantida.
            </div>
          </div>
        </Card>
      </div>

      <div className="grid grid-2 mt-3">
        <Card>
          <div className="card-head">
            <h3>Próxima melhor oferta</h3>
          </div>
          <div className="card-pad stack">
            {c.nextBestOffers.length === 0 ? (
              <span className="small muted">Sem sugestões — histórico insuficiente.</span>
            ) : (
              c.nextBestOffers.map((o) => (
                <div key={o.productId} className="row-between">
                  <div>
                    <div style={{ fontWeight: 600 }}>{o.name}</div>
                    <div className="small muted">{o.reason}</div>
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <div>{formatCents(o.priceCents)}</div>
                    <Badge>{o.confidence}</Badge>
                  </div>
                </div>
              ))
            )}
          </div>
        </Card>

        <Card>
          <div className="card-head">
            <h3>Produtos favoritos</h3>
          </div>
          <div className="card-pad stack">
            {c.favourites.length === 0 ? (
              <span className="small muted">Nenhum pedido registrado ainda.</span>
            ) : (
              c.favourites.map((f) => (
                <div key={f.name} className="row-between small">
                  <span>{f.name}</span>
                  <span style={{ fontWeight: 620 }}>{f.qty}x</span>
                </div>
              ))
            )}
          </div>
        </Card>
      </div>

      <Card className="mt-3">
        <div className="card-head">
          <h3>Histórico de pedidos</h3>
        </div>
        {c.orders.length === 0 ? (
          <Empty icon="🧾" title="Nenhum pedido" />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Pedido</th>
                  <th>Data</th>
                  <th>Origem</th>
                  <th>Status</th>
                  <th className="num">Total</th>
                </tr>
              </thead>
              <tbody>
                {c.orders.map((o) => (
                  <tr key={o.id}>
                    <td>
                      <Link to={`/orders/${o.id}`}>#{o.number}</Link>
                    </td>
                    <td className="small">{formatDateTime(o.createdAt)}</td>
                    <td className="small">{o.channel}{o.createdByType === 'AI' ? ' 🤖' : ''}</td>
                    <td>
                      <Badge status={o.status}>{o.status}</Badge>
                    </td>
                    <td className="num">{formatCents(o.totalCents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {c.opportunities.length > 0 && (
        <Card className="mt-3">
          <div className="card-head">
            <h3>Oportunidades</h3>
          </div>
          <div className="card-pad stack">
            {c.opportunities.map((o) => (
              <div key={o.id} className="row-between">
                <span>{o.title}</span>
                <span className="row">
                  <Badge>{o.stageKey}</Badge>
                  <span>{formatCents(o.valueCents)}</span>
                </span>
              </div>
            ))}
          </div>
        </Card>
      )}

      {c.notes && (
        <Card className="mt-3">
          <div className="card-head">
            <h3>Observações</h3>
          </div>
          <div className="card-pad small" style={{ whiteSpace: 'pre-wrap' }}>{c.notes}</div>
        </Card>
      )}
    </>
  );
}
