import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type CustomerRow, type OpportunityRow, type StageRow } from '../lib/api';
import { formatCents } from '../../shared/domain';
import { useAuth } from '../lib/auth';
import { ErrorBox, Loading, Modal, PageHead } from '../components/ui';

export default function PipelinePage() {
  const { can } = useAuth();
  const queryClient = useQueryClient();
  const [dragId, setDragId] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);

  const stages = useQuery({ queryKey: ['stages'], queryFn: () => api.get<StageRow[]>('/api/pipeline/stages') });
  const opportunities = useQuery({
    queryKey: ['opportunities'],
    queryFn: () => api.get<OpportunityRow[]>('/api/pipeline/opportunities'),
  });

  const move = useMutation({
    mutationFn: ({ id, stageKey }: { id: string; stageKey: string }) =>
      api.patch(`/api/pipeline/opportunities/${id}`, { stageKey }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['opportunities'] }),
  });

  if (stages.isLoading || opportunities.isLoading) return <Loading rows={5} />;
  if (stages.error) return <ErrorBox error={stages.error} />;
  if (opportunities.error) return <ErrorBox error={opportunities.error} />;

  const deals = opportunities.data ?? [];
  const totalOpen = deals
    .filter((d) => !stages.data!.find((s) => s.key === d.stageKey)?.isWon)
    .reduce((acc, d) => acc + d.valueCents, 0);

  return (
    <>
      <PageHead
        title="Pipeline de Vendas"
        subtitle={`${deals.length} oportunidades · ${formatCents(totalOpen)} em aberto`}
        actions={
          can('opportunity:write') ? (
            <button className="btn btn-primary" onClick={() => setCreateOpen(true)}>
              Nova oportunidade
            </button>
          ) : null
        }
      />

      {move.error && <ErrorBox error={move.error} />}

      <div className="kanban">
        {stages.data!.map((stage) => {
          const items = deals.filter((d) => d.stageKey === stage.key);
          const value = items.reduce((acc, d) => acc + d.valueCents, 0);
          return (
            <div
              key={stage.key}
              className={`kanban-col ${dragOver === stage.key ? 'drag-over' : ''}`}
              onDragOver={(e) => {
                if (!can('opportunity:write')) return;
                e.preventDefault();
                setDragOver(stage.key);
              }}
              onDragLeave={() => setDragOver(null)}
              onDrop={(e) => {
                e.preventDefault();
                setDragOver(null);
                if (dragId && can('opportunity:write')) move.mutate({ id: dragId, stageKey: stage.key });
                setDragId(null);
              }}
            >
              <div className="kanban-col-head">
                <span>{stage.label}</span>
                <span className="muted">{items.length}</span>
              </div>
              <div className="kanban-body">
                {items.map((d) => (
                  <div
                    key={d.id}
                    className="deal-card"
                    draggable={can('opportunity:write')}
                    onDragStart={() => setDragId(d.id)}
                    onDragEnd={() => setDragId(null)}
                  >
                    <div className="deal-title">{d.title}</div>
                    <Link to={`/crm/${d.customerId}`} className="small">
                      {d.customerName}
                    </Link>
                    <div className="row-between small muted" style={{ marginTop: 5 }}>
                      <span>{formatCents(d.valueCents)}</span>
                      <span>{d.probability}%</span>
                    </div>
                  </div>
                ))}
                {items.length === 0 && <div className="small faint" style={{ padding: 6 }}>Vazio</div>}
              </div>
              {value > 0 && (
                <div className="kanban-col-head" style={{ borderTop: '1px solid var(--border)', borderBottom: 0 }}>
                  <span className="small muted">Total</span>
                  <span className="small">{formatCents(value)}</span>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {createOpen && <CreateOpportunityModal onClose={() => setCreateOpen(false)} />}
    </>
  );
}

function CreateOpportunityModal({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient();
  const [customerId, setCustomerId] = useState('');
  const [title, setTitle] = useState('');
  const [value, setValue] = useState('');

  const customers = useQuery({ queryKey: ['customers', ''], queryFn: () => api.get<CustomerRow[]>('/api/customers') });

  const create = useMutation({
    mutationFn: () => api.post('/api/pipeline/opportunities', { customerId, title, value }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['opportunities'] });
      onClose();
    },
  });

  return (
    <Modal
      title="Nova oportunidade"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancelar
          </button>
          <button className="btn btn-primary" disabled={create.isPending || !customerId || title.length < 3} onClick={() => create.mutate()}>
            Criar
          </button>
        </>
      }
    >
      {create.error && <ErrorBox error={create.error} />}
      <div className="field">
        <label htmlFor="pipeline-f1">Cliente *</label>
        <select id="pipeline-f1" className="select" value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
          <option value="">Selecione…</option>
          {(customers.data ?? []).map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label htmlFor="pipeline-f2">Título *</label>
        <input id="pipeline-f2" className="input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Contrato 80 refeições/dia" />
      </div>
      <div className="field">
        <label htmlFor="pipeline-f3">Valor estimado (R$)</label>
        <input id="pipeline-f3" className="input" value={value} onChange={(e) => setValue(e.target.value)} placeholder="35200,00" />
      </div>
    </Modal>
  );
}
