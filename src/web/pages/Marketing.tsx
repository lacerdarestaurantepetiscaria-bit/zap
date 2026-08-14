import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type CampaignRow } from '../lib/api';
import { SEGMENT_KEYS, SEGMENT_LABEL, formatDateTime, type SegmentKey } from '../../shared/domain';
import { useAuth } from '../lib/auth';
import { Badge, Card, Empty, ErrorBox, Loading, Modal, PageHead } from '../components/ui';

export default function MarketingPage() {
  const { can } = useAuth();
  const queryClient = useQueryClient();
  const [createOpen, setCreateOpen] = useState(false);
  const [scheduleFor, setScheduleFor] = useState<CampaignRow | null>(null);
  const [sendResult, setSendResult] = useState<string | null>(null);

  const control = useMutation({
    mutationFn: ({ id, action }: { id: string; action: 'pause' | 'resume' | 'cancel' }) =>
      api.post(`/api/campaigns/${id}/${action}`),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['campaigns'] }),
  });

  const campaigns = useQuery({ queryKey: ['campaigns'], queryFn: () => api.get<CampaignRow[]>('/api/campaigns') });

  const send = useMutation({
    mutationFn: (id: string) =>
      api.post<{ audience: number; sent: number; failed: number; skipped: number; demo: boolean }>(
        `/api/campaigns/${id}/send`,
      ),
    onSuccess: (r) => {
      setSendResult(
        `Público: ${r.audience} · Enviadas: ${r.sent} · Falhas: ${r.failed} · Já enviadas antes: ${r.skipped}${
          r.demo ? ' (envio simulado — WhatsApp em modo demonstração)' : ''
        }`,
      );
      void queryClient.invalidateQueries({ queryKey: ['campaigns'] });
    },
  });

  return (
    <>
      <PageHead
        title="Marketing"
        subtitle="Campanhas segmentadas, respeitando o consentimento do cliente."
        actions={
          can('campaign:write') ? (
            <button className="btn btn-primary" onClick={() => setCreateOpen(true)}>
              Nova campanha
            </button>
          ) : null
        }
      />

      {send.error && <ErrorBox error={send.error} />}
      {control.error && <ErrorBox error={control.error} />}
      {sendResult && <div className="alert alert-success">{sendResult}</div>}

      <Card>
        {campaigns.isLoading ? (
          <Loading />
        ) : campaigns.error ? (
          <ErrorBox error={campaigns.error} />
        ) : campaigns.data!.length === 0 ? (
          <Empty icon="📣" title="Nenhuma campanha" hint="Crie uma campanha segmentada para reativar clientes." />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Campanha</th>
                  <th>Segmento</th>
                  <th>Status</th>
                  <th className="num">Público</th>
                  <th className="num">Enviadas</th>
                  <th>Agendada</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {campaigns.data!.map((c) => (
                  <tr key={c.id}>
                    <td>
                      <strong>{c.name}</strong>
                      <div className="small muted" style={{ maxWidth: 320 }}>{c.body}</div>
                    </td>
                    <td className="small">{SEGMENT_LABEL[c.segmentKey as SegmentKey] ?? c.segmentKey}</td>
                    <td>
                      <Badge status={c.status}>{c.status}</Badge>
                    </td>
                    <td className="num">{c.audienceCount}</td>
                    <td className="num">
                      {c.sentCount}
                      {c.failedCount > 0 && <span style={{ color: 'var(--danger)' }}> ({c.failedCount} falhas)</span>}
                    </td>
                    <td className="small">
                      {c.scheduledAt ? formatDateTime(c.scheduledAt) : '—'}
                      {c.lastError && <div style={{ color: 'var(--danger)' }}>{c.lastError}</div>}
                    </td>
                    <td>
                      <div className="row" style={{ gap: 4 }}>
                        {can('campaign:send') && ['DRAFT', 'SCHEDULED', 'PAUSED'].includes(c.status) && (
                          <button className="btn btn-sm" onClick={() => setScheduleFor(c)}>
                            Agendar
                          </button>
                        )}
                        {can('campaign:send') && c.status === 'DRAFT' && (
                          <button className="btn btn-sm btn-primary" disabled={send.isPending} onClick={() => send.mutate(c.id)}>
                            Enviar agora
                          </button>
                        )}
                        {can('campaign:send') && ['SCHEDULED', 'RUNNING'].includes(c.status) && (
                          <button className="btn btn-sm" disabled={control.isPending} onClick={() => control.mutate({ id: c.id, action: 'pause' })}>
                            Pausar
                          </button>
                        )}
                        {can('campaign:send') && c.status === 'PAUSED' && (
                          <button className="btn btn-sm" disabled={control.isPending} onClick={() => control.mutate({ id: c.id, action: 'resume' })}>
                            Retomar
                          </button>
                        )}
                        {can('campaign:send') && !['COMPLETED', 'CANCELLED'].includes(c.status) && (
                          <button className="btn btn-sm" disabled={control.isPending} onClick={() => control.mutate({ id: c.id, action: 'cancel' })}>
                            Cancelar
                          </button>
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

      <Card className="mt-3">
        <div className="card-head">
          <h3>Segmentos disponíveis</h3>
        </div>
        <div className="card-pad grid grid-2">
          {SEGMENT_KEYS.map((key) => (
            <SegmentPreview key={key} segment={key} />
          ))}
        </div>
      </Card>

      {createOpen && <CreateCampaignModal onClose={() => setCreateOpen(false)} />}
      {scheduleFor && <ScheduleModal campaign={scheduleFor} onClose={() => setScheduleFor(null)} />}
    </>
  );
}

function SegmentPreview({ segment }: { segment: SegmentKey }) {
  const query = useQuery({
    queryKey: ['segment', segment],
    queryFn: () => api.get<{ total: number }>(`/api/campaigns/segments/${segment}/preview`),
  });
  return (
    <div className="row-between small">
      <span>{SEGMENT_LABEL[segment]}</span>
      <span style={{ fontWeight: 640 }}>{query.isLoading ? '…' : `${query.data?.total ?? 0} clientes`}</span>
    </div>
  );
}

/** Agendamento com data, fuso, ritmo de envio e teto de destinatários. */
function ScheduleModal({ campaign, onClose }: { campaign: CampaignRow; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [when, setWhen] = useState(() => {
    const d = new Date(Date.now() + 10 * 60_000);
    // Formato aceito por datetime-local, no fuso do navegador.
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  });
  const [ratePerMinute, setRatePerMinute] = useState(campaign.ratePerMinute ?? 30);
  const [maxRecipients, setMaxRecipients] = useState<string>(campaign.maxRecipients ? String(campaign.maxRecipients) : '');

  const schedule = useMutation({
    mutationFn: () =>
      api.post(`/api/campaigns/${campaign.id}/schedule`, {
        scheduledAt: new Date(when).toISOString(),
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        ratePerMinute,
        maxRecipients: maxRecipients ? Number(maxRecipients) : null,
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['campaigns'] });
      onClose();
    },
  });

  return (
    <Modal
      title={`Agendar: ${campaign.name}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancelar
          </button>
          <button className="btn btn-primary" disabled={schedule.isPending || !when} onClick={() => schedule.mutate()}>
            Agendar
          </button>
        </>
      }
    >
      {schedule.error && <ErrorBox error={schedule.error} />}
      <div className="field">
        <label htmlFor="marketing-f1">Data e hora *</label>
        <input id="marketing-f1" className="input" type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} />
        <div className="small muted" style={{ marginTop: 4 }}>
          Fuso: {Intl.DateTimeFormat().resolvedOptions().timeZone}
        </div>
      </div>
      <div className="grid grid-2">
        <div className="field">
          <label htmlFor="marketing-f2">Envios por minuto</label>
          <input id="marketing-f2"
            className="input"
            type="number"
            min={1}
            max={600}
            value={ratePerMinute}
            onChange={(e) => setRatePerMinute(Math.max(1, Number(e.target.value)))}
          />
        </div>
        <div className="field">
          <label htmlFor="marketing-f3">Máximo de destinatários</label>
          <input id="marketing-f3"
            className="input"
            type="number"
            min={1}
            placeholder="sem limite"
            value={maxRecipients}
            onChange={(e) => setMaxRecipients(e.target.value)}
          />
        </div>
      </div>
      <div className="alert alert-info" style={{ marginBottom: 0 }}>
        O envio acontece em lotes respeitando o ritmo definido. Se o servidor reiniciar no meio,
        a campanha retoma de onde parou — ninguém recebe duas vezes.
      </div>
    </Modal>
  );
}

function CreateCampaignModal({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [segmentKey, setSegmentKey] = useState<SegmentKey>('INACTIVE');
  const [body, setBody] = useState('Oi {{nome}}! Faz um tempo que não te vemos por aqui. Preparamos algo especial pra você hoje 😊');

  const preview = useQuery({
    queryKey: ['segment', segmentKey],
    queryFn: () => api.get<{ total: number }>(`/api/campaigns/segments/${segmentKey}/preview`),
  });

  const create = useMutation({
    mutationFn: () => api.post('/api/campaigns', { name, segmentKey, body }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['campaigns'] });
      onClose();
    },
  });

  return (
    <Modal
      title="Nova campanha"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancelar
          </button>
          <button className="btn btn-primary" disabled={create.isPending || name.length < 2 || body.length < 5} onClick={() => create.mutate()}>
            Criar campanha
          </button>
        </>
      }
    >
      {create.error && <ErrorBox error={create.error} />}
      <div className="field">
        <label htmlFor="marketing-f4">Nome *</label>
        <input id="marketing-f4" className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Reativação de inativos" />
      </div>
      <div className="field">
        <label htmlFor="marketing-f5">Segmento *</label>
        <select id="marketing-f5" className="select" value={segmentKey} onChange={(e) => setSegmentKey(e.target.value as SegmentKey)}>
          {SEGMENT_KEYS.map((k) => (
            <option key={k} value={k}>
              {SEGMENT_LABEL[k]}
            </option>
          ))}
        </select>
        <div className="small muted" style={{ marginTop: 5 }}>
          Público estimado: {preview.isLoading ? '…' : `${preview.data?.total ?? 0} clientes com opt-in`}
        </div>
      </div>
      <div className="field">
        <label htmlFor="marketing-f6">Mensagem *</label>
        <textarea id="marketing-f6" className="textarea" value={body} onChange={(e) => setBody(e.target.value)} />
        <div className="small faint" style={{ marginTop: 5 }}>
          Variáveis: {'{{nome}}'}, {'{{nome_completo}}'}, {'{{pedidos}}'}
        </div>
      </div>
      <div className="alert alert-info" style={{ marginBottom: 0 }}>
        Somente clientes com consentimento de marketing recebem a campanha, e ninguém recebe a mesma campanha duas vezes.
      </div>
    </Modal>
  );
}
