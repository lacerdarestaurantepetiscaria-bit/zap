import { useEffect, type CSSProperties, type ReactNode } from 'react';
import { formatCents } from '../../shared/domain';

export function Card({
  children,
  className = '',
  style,
}: {
  children: ReactNode;
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <div className={`card ${className}`} style={style}>
      {children}
    </div>
  );
}

export function Stat({
  label,
  value,
  hint,
  tone,
}: {
  label: string;
  value: string | number;
  hint?: string;
  tone?: 'success' | 'warning' | 'danger';
}) {
  const color = tone === 'success' ? 'var(--success)' : tone === 'warning' ? 'var(--warning)' : tone === 'danger' ? 'var(--danger)' : undefined;
  return (
    <div className="card stat">
      <div className="stat-label">{label}</div>
      <div className="stat-value" style={color ? { color } : undefined}>
        {value}
      </div>
      {hint && <div className="stat-hint">{hint}</div>}
    </div>
  );
}

export function Money({ cents }: { cents: number | null | undefined }) {
  return <span className="num">{formatCents(cents)}</span>;
}

const STATUS_TONE: Record<string, string> = {
  CONFIRMED: 'badge-info',
  PREPARING: 'badge-warning',
  READY: 'badge-brand',
  OUT_FOR_DELIVERY: 'badge-info',
  DELIVERED: 'badge-success',
  CANCELLED: 'badge-danger',
  DRAFT: '',
  AWAITING_CONFIRMATION: 'badge-warning',
  QUEUED: 'badge-warning',
  PRINTING: 'badge-info',
  PRINTED: 'badge-success',
  FAILED: 'badge-danger',
  SENT: 'badge-info',
  ACCEPTED: 'badge-success',
  REJECTED: 'badge-danger',
  CONVERTED: 'badge-success',
  OPEN: 'badge-info',
  DONE: 'badge-success',
  HIGH: 'badge-danger',
  MEDIUM: 'badge-warning',
  LOW: '',
};

export function Badge({ children, tone, status }: { children: ReactNode; tone?: string; status?: string }) {
  const cls = tone ? `badge-${tone}` : status ? (STATUS_TONE[status] ?? '') : '';
  return <span className={`badge ${cls}`}>{children}</span>;
}

export function Empty({ icon = '📭', title, hint }: { icon?: string; title: string; hint?: string }) {
  return (
    <div className="empty">
      <div className="empty-icon">{icon}</div>
      <div className="empty-title">{title}</div>
      {hint && <div className="small">{hint}</div>}
    </div>
  );
}

export function Loading({ rows = 4 }: { rows?: number }) {
  return (
    <div className="card-pad stack">
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="skeleton" style={{ width: `${100 - i * 8}%` }} />
      ))}
    </div>
  );
}

export function ErrorBox({ error }: { error: unknown }) {
  const message = error instanceof Error ? error.message : 'Erro inesperado.';
  return <div className="alert alert-error">{message}</div>;
}

export function Modal({
  title,
  onClose,
  children,
  footer,
  wide,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className={`modal ${wide ? 'modal-wide' : ''}`} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h2>{title}</h2>
          <button className="btn btn-ghost btn-sm" onClick={onClose} aria-label="Fechar">
            ✕
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>
  );
}

export function PageHead({ title, subtitle, actions }: { title: string; subtitle?: string; actions?: ReactNode }) {
  return (
    <div className="page-head">
      <div>
        <h1>{title}</h1>
        {subtitle && <div className="subtitle">{subtitle}</div>}
      </div>
      {actions && <div className="row wrap">{actions}</div>}
    </div>
  );
}

/** Minimal dependency-free bar chart. */
export function BarChart({
  data,
  height = 150,
  formatValue,
}: {
  data: { label: string; value: number }[];
  height?: number;
  formatValue?: (v: number) => string;
}) {
  if (!data.length) return <Empty icon="📊" title="Sem dados no período" />;

  const max = Math.max(...data.map((d) => d.value), 1);
  const barW = 100 / data.length;
  const chartH = height - 26;

  return (
    <svg className="chart-svg" viewBox={`0 0 100 ${height}`} preserveAspectRatio="none" role="img">
      {[0.25, 0.5, 0.75, 1].map((f) => (
        <line key={f} className="chart-grid-line" x1="0" x2="100" y1={chartH * f} y2={chartH * f} vectorEffect="non-scaling-stroke" />
      ))}
      {data.map((d, i) => {
        const h = (d.value / max) * (chartH - 6);
        return (
          <rect
            key={i}
            className="chart-bar"
            x={i * barW + barW * 0.18}
            y={chartH - h}
            width={barW * 0.64}
            height={Math.max(h, d.value > 0 ? 1.5 : 0)}
            rx="1"
          >
            <title>{`${d.label}: ${formatValue ? formatValue(d.value) : d.value}`}</title>
          </rect>
        );
      })}
    </svg>
  );
}
