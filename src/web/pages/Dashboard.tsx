import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, type DashboardSummary } from '../lib/api';
import { formatCents } from '../../shared/domain';
import { BarChart, Card, Empty, ErrorBox, Loading, PageHead, Stat } from '../components/ui';

interface SeriesPoint {
  day: string;
  revenueCents: number;
  orders: number;
}

export default function DashboardPage() {
  const [days, setDays] = useState(30);

  const summaryQuery = useQuery({
    queryKey: ['dashboard', days],
    queryFn: () => api.get<DashboardSummary>(`/api/dashboard?days=${days}`),
  });

  const seriesQuery = useQuery({
    queryKey: ['dashboard', 'series', days],
    queryFn: () => api.get<SeriesPoint[]>(`/api/dashboard/series?days=${Math.min(days, 30)}`),
  });

  if (summaryQuery.isLoading) return <Loading rows={6} />;
  if (summaryQuery.error) return <ErrorBox error={summaryQuery.error} />;

  const d = summaryQuery.data!;
  const aiShare =
    d.ai.ordersFromAi + d.ai.ordersFromHuman > 0
      ? Math.round((d.ai.ordersFromAi / (d.ai.ordersFromAi + d.ai.ordersFromHuman)) * 100)
      : 0;

  return (
    <>
      <PageHead
        title="Dashboard"
        subtitle={d.demoMode ? 'Exibindo dados de demonstração — não são vendas reais.' : 'Dados reais de operação.'}
        actions={
          <select className="select" style={{ width: 150 }} value={days} onChange={(e) => setDays(Number(e.target.value))}>
            <option value={7}>Últimos 7 dias</option>
            <option value={30}>Últimos 30 dias</option>
            <option value={90}>Últimos 90 dias</option>
          </select>
        }
      />

      <div className="grid grid-4">
        <Stat label="Vendas hoje" value={formatCents(d.sales.todayCents)} />
        <Stat label={`Vendas (${days}d)`} value={formatCents(d.sales.periodCents)} hint={`${d.sales.orderCount} pedidos`} />
        <Stat label="Ticket médio" value={formatCents(d.sales.avgTicketCents)} />
        <Stat
          label="Conversas abertas"
          value={d.conversations.open}
          hint={`${d.conversations.unread} não lidas`}
          tone={d.conversations.unread > 0 ? 'warning' : undefined}
        />
      </div>

      <div className="grid grid-4 mt-3">
        <Stat label="Leads quentes" value={d.leads.hot} hint={`de ${d.customers.total} clientes`} />
        <Stat label="Pipeline aberto" value={formatCents(d.pipeline.openValueCents)} hint={`${d.pipeline.openCount} oportunidades`} />
        <Stat
          label="Clientes em risco"
          value={d.customers.atRisk}
          tone={d.customers.atRisk > 0 ? 'danger' : undefined}
          hint="churn alto"
        />
        <Stat label="Vendas recuperadas" value={formatCents(d.recovery.recoveredValueCents)} hint={`${d.recovery.recoveredOrders} pedidos`} />
      </div>

      <div className="grid grid-2 mt-3">
        <Card>
          <div className="card-head">
            <h3>Receita por dia</h3>
            <span className="small muted">{Math.min(days, 30)} dias</span>
          </div>
          <div className="card-pad">
            {seriesQuery.isLoading ? (
              <div className="skeleton" style={{ height: 150 }} />
            ) : (
              <>
                <BarChart
                  data={(seriesQuery.data ?? []).map((p) => ({
                    label: p.day.slice(5),
                    value: p.revenueCents,
                  }))}
                  formatValue={formatCents}
                />
                <div className="row-between small muted" style={{ marginTop: 8 }}>
                  <span>{seriesQuery.data?.[0]?.day.slice(5)}</span>
                  <span>{seriesQuery.data?.[seriesQuery.data.length - 1]?.day.slice(5)}</span>
                </div>
              </>
            )}
          </div>
        </Card>

        <Card>
          <div className="card-head">
            <h3>Operação agora</h3>
          </div>
          <div className="card-pad stack">
            <Row label="IA atendendo" value={`${d.conversations.aiHandled} conversas`} />
            <Row label="Humano atendendo" value={`${d.conversations.humanHandled} conversas`} />
            <Row label="Pedidos criados pela IA" value={`${d.ai.ordersFromAi} (${aiShare}%)`} />
            <Row label="Ações estruturadas da IA" value={String(d.ai.toolCalls)} />
            <Row label="Conversão de conversas" value={`${d.conversion.rate}% (${d.conversion.converted}/${d.conversion.contacted})`} />
            <hr style={{ border: 0, borderTop: '1px solid var(--border)', margin: '4px 0' }} />
            <Row
              label="Impressões na fila"
              value={String(d.printing.queued)}
              tone={d.printing.queued > 0 ? 'warning' : undefined}
            />
            <Row
              label="Impressões com falha"
              value={String(d.printing.failed)}
              tone={d.printing.failed > 0 ? 'danger' : undefined}
              link={d.printing.failed > 0 ? '/print' : undefined}
            />
            <Row label="Impressos hoje" value={String(d.printing.printedToday)} />
            <Row
              label="Follow-ups atrasados"
              value={String(d.followups.overdue)}
              tone={d.followups.overdue > 0 ? 'danger' : undefined}
              link={d.followups.overdue > 0 ? '/followups' : undefined}
            />
          </div>
        </Card>
      </div>

      <div className="grid grid-3 mt-3">
        <Stat label="Clientes novos" value={d.customers.newInPeriod} hint={`nos últimos ${days} dias`} />
        <Stat label="Clientes recorrentes" value={d.customers.recurring} hint="3 pedidos ou mais" />
        <Stat label="Follow-ups abertos" value={d.followups.open} />
      </div>

      {d.sales.orderCount === 0 && (
        <Card className="mt-3">
          <Empty
            icon="🚀"
            title="Nenhum pedido no período"
            hint="Use o simulador no Atendimento para testar o fluxo completo de ponta a ponta."
          />
        </Card>
      )}
    </>
  );
}

function Row({ label, value, tone, link }: { label: string; value: string; tone?: 'warning' | 'danger'; link?: string }) {
  const color = tone === 'danger' ? 'var(--danger)' : tone === 'warning' ? 'var(--warning)' : undefined;
  return (
    <div className="row-between">
      <span className="muted small">{label}</span>
      <span style={{ fontWeight: 640, color }}>
        {link ? <Link to={link}>{value}</Link> : value}
      </span>
    </div>
  );
}
