import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type PrintJobRow } from '../lib/api';
import { PRINT_JOB_STATUS_LABEL, RECEIPT_KIND_LABEL, SECTOR_LABEL, formatDateTime } from '../../shared/domain';
import { useAuth } from '../lib/auth';
import { Badge, Card, Empty, ErrorBox, Loading, Modal, PageHead } from '../components/ui';

const FILTERS = ['QUEUED', 'PRINTING', 'PRINTED', 'FAILED', 'CANCELLED'] as const;

export default function PrintCenterPage() {
  const { can } = useAuth();
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<string>('');
  const [previewJob, setPreviewJob] = useState<PrintJobRow | null>(null);

  const jobs = useQuery({
    queryKey: ['print-jobs', status],
    queryFn: () => api.get<PrintJobRow[]>(`/api/print/jobs${status ? `?status=${status}` : ''}`),
    refetchInterval: 15_000,
  });

  const act = useMutation({
    mutationFn: ({ id, action }: { id: string; action: 'retry' | 'cancel' }) =>
      api.post(`/api/print/jobs/${id}/${action}`),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['print-jobs'] }),
  });

  const reprint = useMutation({
    mutationFn: (job: PrintJobRow) =>
      api.post(`/api/print/orders/${job.orderId}`, {
        kind: job.receiptKind,
        sector: job.sector ?? undefined,
        width: job.paperWidth,
        reprint: true,
      }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['print-jobs'] }),
  });

  const counts = (jobs.data ?? []).reduce<Record<string, number>>((acc, j) => {
    acc[j.status] = (acc[j.status] ?? 0) + 1;
    return acc;
  }, {});

  return (
    <>
      <PageHead
        title="Central de Impressão"
        subtitle="Toda via gerada, com histórico, tentativas e reimpressão auditada."
      />

      <div className="row wrap" style={{ marginBottom: 12 }}>
        <button className={`btn btn-sm ${status === '' ? 'btn-primary' : ''}`} onClick={() => setStatus('')}>
          Todas
        </button>
        {FILTERS.map((s) => (
          <button key={s} className={`btn btn-sm ${status === s ? 'btn-primary' : ''}`} onClick={() => setStatus(s)}>
            {PRINT_JOB_STATUS_LABEL[s]}
            {counts[s] ? ` (${counts[s]})` : ''}
          </button>
        ))}
      </div>

      {act.error && <ErrorBox error={act.error} />}
      {reprint.error && <ErrorBox error={reprint.error} />}

      <Card>
        {jobs.isLoading ? (
          <Loading />
        ) : jobs.error ? (
          <ErrorBox error={jobs.error} />
        ) : jobs.data!.length === 0 ? (
          <Empty icon="🖨️" title="Nenhum job de impressão" hint="Pedidos confirmados geram vias automaticamente." />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Pedido</th>
                  <th>Via</th>
                  <th>Impressora</th>
                  <th>Status</th>
                  <th>Tentativas</th>
                  <th>Criado</th>
                  <th>Ações</th>
                </tr>
              </thead>
              <tbody>
                {jobs.data!.map((job) => (
                  <tr key={job.id}>
                    <td>
                      <Link to={`/orders/${job.orderId}`} style={{ fontWeight: 600 }}>
                        #{job.orderNumber}
                      </Link>
                      <div className="small muted">{job.customerName}</div>
                    </td>
                    <td className="small">
                      {RECEIPT_KIND_LABEL[job.receiptKind as keyof typeof RECEIPT_KIND_LABEL] ?? job.receiptKind}
                      {job.sector ? ` · ${SECTOR_LABEL[job.sector as keyof typeof SECTOR_LABEL] ?? job.sector}` : ''}
                      <div className="faint">{job.paperWidth === 'MM58' ? '58 mm' : '80 mm'}</div>
                      {job.isReprint && <Badge tone="warning">reimpressão</Badge>}
                    </td>
                    <td className="small">
                      {job.printerName ?? '—'}
                      <div className="faint">{job.station ?? ''}</div>
                    </td>
                    <td>
                      <Badge status={job.status}>
                        {PRINT_JOB_STATUS_LABEL[job.status as keyof typeof PRINT_JOB_STATUS_LABEL] ?? job.status}
                      </Badge>
                      {job.error && <div className="small" style={{ color: 'var(--danger)' }}>{job.error}</div>}
                    </td>
                    <td className="num small">
                      {job.attempts}/{job.maxAttempts}
                    </td>
                    <td className="small">{formatDateTime(job.createdAt)}</td>
                    <td>
                      <div className="row" style={{ gap: 4 }}>
                        <button className="btn btn-sm" onClick={() => setPreviewJob(job)}>
                          Ver
                        </button>
                        {can('print:execute') && job.status !== 'PRINTED' && (
                          <button
                            className="btn btn-sm"
                            disabled={act.isPending}
                            onClick={() => act.mutate({ id: job.id, action: 'retry' })}
                          >
                            Tentar
                          </button>
                        )}
                        {can('print:reprint') && (
                          <button className="btn btn-sm" disabled={reprint.isPending} onClick={() => reprint.mutate(job)}>
                            Reimprimir
                          </button>
                        )}
                        {can('print:execute') && ['QUEUED', 'FAILED'].includes(job.status) && (
                          <button
                            className="btn btn-sm"
                            disabled={act.isPending}
                            onClick={() => act.mutate({ id: job.id, action: 'cancel' })}
                          >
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

      {previewJob && <JobPreviewModal job={previewJob} onClose={() => setPreviewJob(null)} />}
    </>
  );
}

interface JobDetail extends PrintJobRow {
  content: string;
  events: { id: string; event: string; actorType: string; detail: string | null; createdAt: string }[];
}

function JobPreviewModal({ job, onClose }: { job: PrintJobRow; onClose: () => void }) {
  const detail = useQuery({
    queryKey: ['print-job', job.id],
    queryFn: () => api.get<JobDetail>(`/api/print/jobs/${job.id}`),
  });

  return (
    <Modal
      title={`Pedido #${job.orderNumber} — ${RECEIPT_KIND_LABEL[job.receiptKind as keyof typeof RECEIPT_KIND_LABEL] ?? job.receiptKind}`}
      onClose={onClose}
      wide
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Fechar
          </button>
          <button className="btn btn-primary" onClick={() => window.print()}>
            Imprimir pelo navegador
          </button>
        </>
      }
    >
      {detail.isLoading ? (
        <Loading />
      ) : detail.error ? (
        <ErrorBox error={detail.error} />
      ) : (
        <>
          <pre className={`receipt ${job.paperWidth === 'MM58' ? 'receipt-58' : 'receipt-80'}`}>
            {detail.data!.content}
          </pre>

          <h3 className="mt-3">Auditoria</h3>
          <div className="stack small no-print" style={{ marginTop: 8 }}>
            {detail.data!.events.map((e) => (
              <div key={e.id} className="row-between">
                <span>
                  <Badge>{e.event}</Badge> {e.detail ?? ''}
                </span>
                <span className="muted">
                  {e.actorType} · {formatDateTime(e.createdAt)}
                </span>
              </div>
            ))}
          </div>
        </>
      )}
    </Modal>
  );
}
