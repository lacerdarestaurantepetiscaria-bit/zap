import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type CustomerRow } from '../lib/api';
import { CHURN_TIER_LABEL, LEAD_TIER_LABEL, churnTier, formatCents, formatDateTime, leadTier } from '../../shared/domain';
import { useAuth } from '../lib/auth';
import { Badge, Card, Empty, ErrorBox, Loading, Modal, PageHead } from '../components/ui';

export default function CrmPage() {
  const { can } = useAuth();
  const [params, setParams] = useSearchParams();
  const search = params.get('search') ?? '';
  const [createOpen, setCreateOpen] = useState(false);

  const customers = useQuery({
    queryKey: ['customers', search],
    queryFn: () => api.get<CustomerRow[]>(`/api/customers${search ? `?search=${encodeURIComponent(search)}` : ''}`),
  });

  return (
    <>
      <PageHead
        title="CRM"
        subtitle="Clientes, empresas e inteligência comercial."
        actions={
          can('customer:write') ? (
            <button className="btn btn-primary" onClick={() => setCreateOpen(true)}>
              Novo cliente
            </button>
          ) : null
        }
      />

      <Card>
        <div className="card-head">
          <input
            className="input"
            style={{ maxWidth: 320 }}
            placeholder="Buscar por nome ou telefone…"
            value={search}
            onChange={(e) => setParams(e.target.value ? { search: e.target.value } : {})}
          />
          <span className="small muted">{customers.data?.length ?? 0} clientes</span>
        </div>

        {customers.isLoading ? (
          <Loading />
        ) : customers.error ? (
          <ErrorBox error={customers.error} />
        ) : customers.data!.length === 0 ? (
          <Empty icon="👥" title="Nenhum cliente encontrado" />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Cliente</th>
                  <th>Empresa</th>
                  <th>Status</th>
                  <th>Lead</th>
                  <th>Churn</th>
                  <th className="num">Pedidos</th>
                  <th className="num">Histórico</th>
                  <th>Última compra</th>
                </tr>
              </thead>
              <tbody>
                {customers.data!.map((c) => (
                  <tr key={c.id}>
                    <td>
                      <Link to={`/crm/${c.id}`} style={{ fontWeight: 600 }}>
                        {c.name}
                      </Link>
                      <div className="small muted">{c.phone}</div>
                    </td>
                    <td className="small">{c.companyName ?? '—'}</td>
                    <td>
                      <Badge>{c.status}</Badge>
                    </td>
                    <td>
                      <Badge tone={c.leadScore >= 60 ? 'danger' : c.leadScore >= 35 ? 'warning' : undefined}>
                        {c.leadScore} · {LEAD_TIER_LABEL[leadTier(c.leadScore)]}
                      </Badge>
                    </td>
                    <td>
                      <Badge tone={c.churnScore >= 65 ? 'danger' : c.churnScore >= 35 ? 'warning' : 'success'}>
                        {CHURN_TIER_LABEL[churnTier(c.churnScore)]}
                      </Badge>
                    </td>
                    <td className="num">{c.ordersCount}</td>
                    <td className="num">{formatCents(c.lifetimeValueCents)}</td>
                    <td className="small">{formatDateTime(c.lastOrderAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {createOpen && <CreateCustomerModal onClose={() => setCreateOpen(false)} />}
    </>
  );
}

function CreateCustomerModal({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient();
  const [form, setForm] = useState({ name: '', phone: '', email: '', companyName: '', notes: '' });

  const create = useMutation({
    mutationFn: () =>
      api.post('/api/customers', {
        name: form.name,
        phone: form.phone,
        email: form.email || undefined,
        companyName: form.companyName || undefined,
        notes: form.notes || undefined,
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['customers'] });
      onClose();
    },
  });

  return (
    <Modal
      title="Novo cliente"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancelar
          </button>
          <button
            className="btn btn-primary"
            disabled={create.isPending || form.name.length < 2 || form.phone.length < 8}
            onClick={() => create.mutate()}
          >
            Salvar
          </button>
        </>
      }
    >
      {create.error && <ErrorBox error={create.error} />}
      {(
        [
          ['name', 'Nome *'],
          ['phone', 'Telefone (WhatsApp) *'],
          ['email', 'E-mail'],
          ['companyName', 'Empresa'],
        ] as const
      ).map(([key, label]) => (
        <div className="field" key={key}>
          <label htmlFor="crm-f1">{label}</label>
          <input id="crm-f1" className="input" value={form[key]} onChange={(e) => setForm({ ...form, [key]: e.target.value })} />
        </div>
      ))}
      <div className="field">
        <label htmlFor="crm-f2">Observações</label>
        <textarea id="crm-f2" className="textarea" value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} />
      </div>
    </Modal>
  );
}
