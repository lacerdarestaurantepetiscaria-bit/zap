import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type AutomationRow, type FollowupRow } from '../lib/api';
import { formatDateTime } from '../../shared/domain';
import { useAuth } from '../lib/auth';
import { Badge, Card, Empty, ErrorBox, Loading, PageHead } from '../components/ui';

export default function FollowupsPage() {
  const { can } = useAuth();
  const queryClient = useQueryClient();
  const [status, setStatus] = useState('OPEN');

  const followups = useQuery({
    queryKey: ['followups', status],
    queryFn: () => api.get<FollowupRow[]>(`/api/followups?status=${status}`),
  });

  const automations = useQuery({
    queryKey: ['automations'],
    queryFn: () => api.get<AutomationRow[]>('/api/automations'),
    enabled: can('automation:read'),
  });

  const act = useMutation({
    mutationFn: ({ id, action }: { id: string; action: 'complete' | 'cancel' }) =>
      api.post(`/api/followups/${id}/${action}`),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['followups'] }),
  });

  const runAutomations = useMutation({
    mutationFn: () => api.post<{ summaries: { key: string; created: number }[] }>('/api/automations/run'),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['followups'] });
      void queryClient.invalidateQueries({ queryKey: ['automations'] });
    },
  });

  const toggle = useMutation({
    mutationFn: ({ key, enabled }: { key: string; enabled: boolean }) =>
      api.patch(`/api/automations/${key}`, { enabled }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['automations'] }),
  });

  const now = Date.now();

  return (
    <>
      <PageHead
        title="Follow-up e Automações"
        subtitle="Próximas ações comerciais, criadas manualmente ou pelo motor de automações."
        actions={
          can('automation:write') ? (
            <button className="btn btn-primary" disabled={runAutomations.isPending} onClick={() => runAutomations.mutate()}>
              {runAutomations.isPending ? 'Executando…' : 'Executar automações agora'}
            </button>
          ) : null
        }
      />

      {runAutomations.error && <ErrorBox error={runAutomations.error} />}
      {runAutomations.data && (
        <div className="alert alert-success">
          Automações executadas. Tarefas criadas: {runAutomations.data.summaries.reduce((a, s) => a + s.created, 0)}
        </div>
      )}

      <div className="row wrap" style={{ marginBottom: 12 }}>
        {(
          [
            ['OPEN', 'Abertos'],
            ['DONE', 'Concluídos'],
            ['CANCELLED', 'Cancelados'],
          ] as [string, string][]
        ).map(([key, label]) => (
          <button key={key} className={`btn btn-sm ${status === key ? 'btn-primary' : ''}`} onClick={() => setStatus(key)}>
            {label}
          </button>
        ))}
      </div>

      <Card>
        {followups.isLoading ? (
          <Loading />
        ) : followups.error ? (
          <ErrorBox error={followups.error} />
        ) : followups.data!.length === 0 ? (
          <Empty
            icon="✅"
            title="Nada pendente"
            hint="As automações criam tarefas automaticamente quando detectam oportunidades."
          />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Tarefa</th>
                  <th>Cliente</th>
                  <th>Prioridade</th>
                  <th>Prazo</th>
                  <th>Origem</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {followups.data!.map((f) => {
                  const overdue = f.dueAt && new Date(f.dueAt).getTime() < now && f.status === 'OPEN';
                  return (
                    <tr key={f.id}>
                      <td>
                        <strong>{f.title}</strong>
                        {f.reason && <div className="small muted">{f.reason}</div>}
                        {f.nextAction && <div className="small" style={{ color: 'var(--brand)' }}>→ {f.nextAction}</div>}
                      </td>
                      <td className="small">
                        {f.customerId ? <Link to={`/crm/${f.customerId}`}>{f.customerName}</Link> : '—'}
                      </td>
                      <td>
                        <Badge status={f.priority}>{f.priority}</Badge>
                      </td>
                      <td className="small" style={overdue ? { color: 'var(--danger)', fontWeight: 650 } : undefined}>
                        {formatDateTime(f.dueAt)}
                        {overdue ? ' (atrasado)' : ''}
                      </td>
                      <td className="small">
                        {f.createdByType === 'SYSTEM' ? '⚙️ Automação' : f.createdByType === 'AI' ? '🤖 IA' : '👤 Equipe'}
                      </td>
                      <td>
                        {can('followup:write') && f.status === 'OPEN' && (
                          <div className="row" style={{ gap: 4 }}>
                            <button className="btn btn-sm" disabled={act.isPending} onClick={() => act.mutate({ id: f.id, action: 'complete' })}>
                              Concluir
                            </button>
                            <button className="btn btn-sm" disabled={act.isPending} onClick={() => act.mutate({ id: f.id, action: 'cancel' })}>
                              Cancelar
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {can('automation:read') && (
        <Card className="mt-3">
          <div className="card-head">
            <h3>Motor de automações</h3>
            <span className="small muted">Regras que geram tarefas sozinhas</span>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Regra</th>
                  <th>Gatilho</th>
                  <th className="num">Execuções</th>
                  <th>Última</th>
                  <th>Ativa</th>
                </tr>
              </thead>
              <tbody>
                {(automations.data ?? []).map((a) => (
                  <tr key={a.key}>
                    <td>
                      <strong>{a.name}</strong>
                      <div className="small muted">{a.description}</div>
                    </td>
                    <td className="small mono">{a.trigger}</td>
                    <td className="num">{a.runCount}</td>
                    <td className="small">{formatDateTime(a.lastRunAt)}</td>
                    <td>
                      {can('automation:write') ? (
                        <button
                          className="btn btn-sm"
                          disabled={toggle.isPending}
                          onClick={() => toggle.mutate({ key: a.key, enabled: !a.enabled })}
                        >
                          {a.enabled ? 'Desativar' : 'Ativar'}
                        </button>
                      ) : (
                        <Badge tone={a.enabled ? 'success' : undefined}>{a.enabled ? 'Ativa' : 'Inativa'}</Badge>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </>
  );
}
