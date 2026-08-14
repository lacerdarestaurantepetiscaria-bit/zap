import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { SECTOR_LABEL, formatCents, type ProductionSector } from '../../shared/domain';
import { BarChart, Card, Empty, ErrorBox, Loading, PageHead } from '../components/ui';

interface RevenueReport {
  periodDays: number;
  byChannel: { channel: string; orders: number; revenueCents: number }[];
  byProduct: { name: string; quantity: number; revenueCents: number }[];
  byStatus: { status: string; orders: number }[];
  topCustomers: { name: string; orders: number; revenueCents: number }[];
  bySector: { sector: string; quantity: number }[];
}

export default function ReportsPage() {
  const [days, setDays] = useState(30);

  const report = useQuery({
    queryKey: ['reports', days],
    queryFn: () => api.get<RevenueReport>(`/api/reports/revenue?days=${days}`),
  });

  if (report.isLoading) return <Loading rows={6} />;
  if (report.error) return <ErrorBox error={report.error} />;
  const r = report.data!;

  const csv = () => {
    const rows = [['Produto', 'Quantidade', 'Receita (R$)'], ...r.byProduct.map((p) => [p.name, String(p.quantity), (p.revenueCents / 100).toFixed(2)])];
    const blob = new Blob([rows.map((row) => row.join(';')).join('\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `relatorio-produtos-${days}d.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <>
      <PageHead
        title="Relatórios"
        subtitle={`Baseado em pedidos reais dos últimos ${days} dias.`}
        actions={
          <>
            <select className="select" style={{ width: 150 }} value={days} onChange={(e) => setDays(Number(e.target.value))}>
              <option value={7}>7 dias</option>
              <option value={30}>30 dias</option>
              <option value={90}>90 dias</option>
              <option value={365}>1 ano</option>
            </select>
            <button className="btn" onClick={csv}>
              Exportar CSV
            </button>
          </>
        }
      />

      <div className="grid grid-2">
        <Card>
          <div className="card-head">
            <h3>Receita por origem</h3>
          </div>
          <div className="card-pad">
            {r.byChannel.length === 0 ? (
              <Empty icon="📈" title="Sem vendas no período" />
            ) : (
              <table>
                <tbody>
                  {r.byChannel.map((c) => (
                    <tr key={c.channel}>
                      <td>{c.channel === 'WHATSAPP' ? '📱 WhatsApp' : c.channel === 'QUOTE' ? '📄 Orçamento' : '🖥️ Manual'}</td>
                      <td className="num">{c.orders}</td>
                      <td className="num">{formatCents(c.revenueCents)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </Card>

        <Card>
          <div className="card-head">
            <h3>Volume por setor de produção</h3>
          </div>
          <div className="card-pad">
            {r.bySector.length === 0 ? (
              <Empty icon="🍳" title="Sem itens no período" />
            ) : (
              <>
                <BarChart data={r.bySector.map((s) => ({ label: s.sector, value: s.quantity }))} height={120} />
                <div className="stack small mt-3">
                  {r.bySector.map((s) => (
                    <div key={s.sector} className="row-between">
                      <span>{SECTOR_LABEL[s.sector as ProductionSector] ?? s.sector}</span>
                      <span style={{ fontWeight: 640 }}>{s.quantity} itens</span>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        </Card>
      </div>

      <Card className="mt-3">
        <div className="card-head">
          <h3>Produtos mais vendidos</h3>
        </div>
        {r.byProduct.length === 0 ? (
          <Empty icon="🍽️" title="Sem vendas no período" />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Produto</th>
                  <th className="num">Quantidade</th>
                  <th className="num">Receita</th>
                </tr>
              </thead>
              <tbody>
                {r.byProduct.map((p) => (
                  <tr key={p.name}>
                    <td>{p.name}</td>
                    <td className="num">{p.quantity}</td>
                    <td className="num">{formatCents(p.revenueCents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <div className="grid grid-2 mt-3">
        <Card>
          <div className="card-head">
            <h3>Melhores clientes</h3>
          </div>
          <div className="table-wrap">
            <table>
              <tbody>
                {r.topCustomers.map((c) => (
                  <tr key={c.name}>
                    <td>{c.name}</td>
                    <td className="num small muted">{c.orders} pedidos</td>
                    <td className="num">{formatCents(c.revenueCents)}</td>
                  </tr>
                ))}
                {r.topCustomers.length === 0 && (
                  <tr>
                    <td className="muted small">Sem dados no período.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </Card>

        <Card>
          <div className="card-head">
            <h3>Pedidos por status</h3>
          </div>
          <div className="table-wrap">
            <table>
              <tbody>
                {r.byStatus.map((s) => (
                  <tr key={s.status}>
                    <td>{s.status}</td>
                    <td className="num">{s.orders}</td>
                  </tr>
                ))}
                {r.byStatus.length === 0 && (
                  <tr>
                    <td className="muted small">Sem dados no período.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </Card>
      </div>
    </>
  );
}
