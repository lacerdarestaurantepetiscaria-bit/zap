import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type AuthUser, type SystemStatus } from '../lib/api';
import { ROLES, ROLE_LABEL, type Role } from '../../shared/permissions';
import { formatDateTime } from '../../shared/domain';
import { useAuth } from '../lib/auth';
import { Badge, Card, ErrorBox, Loading, Modal, PageHead } from '../components/ui';

interface UserRow extends AuthUser {
  active: boolean;
  lastLoginAt: string | null;
}

interface PrinterRow {
  id: string;
  name: string;
  station: string;
  transport: string;
  paperWidth: string;
  sectors: string[];
  receiptKinds: string[];
  active: boolean;
}

export default function SettingsPage() {
  const { can, user } = useAuth();
  const [createUserOpen, setCreateUserOpen] = useState(false);

  const status = useQuery({ queryKey: ['system'], queryFn: () => api.get<SystemStatus>('/api/system/status') });
  const users = useQuery({
    queryKey: ['users'],
    queryFn: () => api.get<UserRow[]>('/api/auth/users'),
    enabled: can('user:read'),
  });
  const printers = useQuery({
    queryKey: ['printers'],
    queryFn: () => api.get<PrinterRow[]>('/api/print/printers'),
    enabled: can('print:read'),
  });

  return (
    <>
      <PageHead title="Configurações" subtitle="Integrações, usuários e impressoras." />

      <Card>
        <div className="card-head">
          <h3>Integrações</h3>
          <span className="small muted">O que já está ligado de verdade</span>
        </div>
        {status.isLoading ? (
          <Loading rows={3} />
        ) : status.error ? (
          <ErrorBox error={status.error} />
        ) : (
          <div className="card-pad grid grid-2">
            <IntegrationRow
              label="WHATSAPP"
              state={status.data!.integrations.whatsapp}
              onLabel="Configurado"
              offLabel="Demo"
              hint="WHATSAPP_ACCESS_TOKEN + WHATSAPP_PHONE_NUMBER_ID"
            />
            <IntegrationRow
              label="IA"
              state={status.data!.integrations.ai}
              onLabel="Configurada"
              offLabel="Demo"
              hint="ANTHROPIC_API_KEY ou OPENAI_API_KEY"
            />
            <IntegrationRow
              label="BANCO"
              state={status.data!.integrations.database}
              onLabel="PostgreSQL"
              offLabel="PGlite (embarcado)"
              hint="DATABASE_URL"
              neutral
            />
            <IntegrationRow
              label="ODIN"
              state={status.data!.integrations.odin}
              onLabel="Configurado"
              offLabel="Não conectado"
              hint="ODIN_API_TOKEN"
              neutral
            />
            <IntegrationRow
              label="TRANSCRIÇÃO"
              state={status.data!.integrations.transcription}
              onLabel="Configurada"
              offLabel="Demo"
              hint="TRANSCRIPTION_PROVIDER=openai + OPENAI_API_KEY"
            />
            <IntegrationRow
              label="IMPRESSÃO"
              state={status.data!.integrations.printing}
              onLabel="Ponte local"
              offLabel="Demo"
              hint="PRINT_BRIDGE_TOKEN"
            />
          </div>
        )}
      </Card>

      <Card className="mt-3">
        <div className="card-head">
          <h3>Status do sistema</h3>
        </div>
        {status.isLoading ? (
          <Loading rows={3} />
        ) : status.error ? (
          <ErrorBox error={status.error} />
        ) : (
          <div className="card-pad grid grid-2">
            <Info label="Aplicação" value={status.data!.app} />
            <Info label="Banco de dados" value={status.data!.database} />
            <Info label="Modo" value={status.data!.demoMode ? '⚠️ Demonstração' : '✅ Produção'} />
            <Info label="WhatsApp" value={status.data!.whatsapp === 'configurado' ? '✅ Credenciais configuradas' : '⚠️ Modo demonstração'} />
            <Info
              label="Provedor de IA"
              value={
                status.data!.ai.provider === 'demo'
                  ? '⚠️ Simulada (sem credencial)'
                  : `✅ ${status.data!.ai.provider}`
              }
            />
            <Info label="Impressão automática" value={status.data!.printing.auto ? '✅ Ativa' : 'Desativada'} />
            <Info label="Largura padrão" value={status.data!.printing.defaultWidth === 'MM58' ? '58 mm' : '80 mm'} />
            <Info label="Integração ODIN" value={status.data!.odin} />
            <Info label="Clientes" value={String(status.data!.counts.customers)} />
            <Info label="Pedidos" value={String(status.data!.counts.orders)} />
          </div>
        )}
      </Card>

      {status.data?.ai.provider === 'demo' && (
        <div className="alert alert-info mt-3">
          <strong>Credenciais externas pendentes.</strong> Configure <code className="mono">ANTHROPIC_API_KEY</code> (ou{' '}
          <code className="mono">OPENAI_API_KEY</code>) para IA real, e as variáveis{' '}
          <code className="mono">WHATSAPP_*</code> para envio real pelo WhatsApp Business. Tudo o mais já funciona.
        </div>
      )}

      {can('print:read') && (
        <Card className="mt-3">
          <div className="card-head">
            <h3>Impressoras</h3>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Nome</th>
                  <th>Estação</th>
                  <th>Transporte</th>
                  <th>Papel</th>
                  <th>Setores</th>
                </tr>
              </thead>
              <tbody>
                {(printers.data ?? []).map((p) => (
                  <tr key={p.id}>
                    <td>
                      <strong>{p.name}</strong>
                    </td>
                    <td className="small mono">{p.station}</td>
                    <td>
                      <Badge tone={p.transport === 'DEMO' ? 'warning' : 'success'}>{p.transport}</Badge>
                    </td>
                    <td className="small">{p.paperWidth === 'MM58' ? '58 mm' : '80 mm'}</td>
                    <td className="small">{p.sectors.length ? p.sectors.join(', ') : p.receiptKinds.join(', ')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="card-pad small muted">
            Impressoras <strong>DEMO</strong> simulam a impressão (o cupom é gerado e marcado como impresso).
            Para hardware real, cadastre com transporte <strong>BRIDGE</strong> e rode o agente local de impressão
            usando <code className="mono">PRINT_BRIDGE_TOKEN</code>.
          </div>
        </Card>
      )}

      {can('user:read') && (
        <Card className="mt-3">
          <div className="card-head">
            <h3>Usuários e permissões</h3>
            {can('user:write') && (
              <button className="btn btn-sm btn-primary" onClick={() => setCreateUserOpen(true)}>
                Novo usuário
              </button>
            )}
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Nome</th>
                  <th>E-mail</th>
                  <th>Perfil</th>
                  <th>Ativo</th>
                  <th>Último acesso</th>
                </tr>
              </thead>
              <tbody>
                {(users.data ?? []).map((u) => (
                  <tr key={u.id}>
                    <td>
                      <strong>{u.name}</strong>
                      {u.id === user?.id && <span className="small muted"> (você)</span>}
                    </td>
                    <td className="small">{u.email}</td>
                    <td>
                      <Badge tone="brand">{ROLE_LABEL[u.role]}</Badge>
                    </td>
                    <td>
                      <Badge tone={u.active ? 'success' : 'danger'}>{u.active ? 'Sim' : 'Não'}</Badge>
                    </td>
                    <td className="small">{formatDateTime(u.lastLoginAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="card-pad small muted">
            As permissões são verificadas no servidor em todas as rotas — esconder botões não é o controle de acesso.
          </div>
        </Card>
      )}

      {createUserOpen && <CreateUserModal onClose={() => setCreateUserOpen(false)} />}
    </>
  );
}

/**
 * Linha de integração: mostra em uma palavra se o recurso está real ou em
 * demonstração, e qual variável liga.
 */
function IntegrationRow({
  label,
  state,
  onLabel,
  offLabel,
  hint,
  neutral,
}: {
  label: string;
  state: string;
  onLabel: string;
  offLabel: string;
  hint: string;
  neutral?: boolean;
}) {
  const isDemo = state === 'DEMO' || state === 'NAO_CONECTADO' || state === 'PGLITE';
  return (
    <div className="row-between" style={{ padding: '6px 0' }}>
      <div>
        <div style={{ fontWeight: 700, fontSize: 12, letterSpacing: '0.04em' }}>{label}</div>
        <div className="small faint mono">{hint}</div>
      </div>
      <Badge tone={isDemo ? (neutral ? undefined : 'warning') : 'success'}>
        {isDemo ? offLabel : onLabel}
      </Badge>
    </div>
  );
}

function Info({ label, value }: { label: string; value: string }) {
  return (
    <div className="row-between small">
      <span className="muted">{label}</span>
      <span style={{ fontWeight: 620 }}>{value}</span>
    </div>
  );
}

function CreateUserModal({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient();
  const [form, setForm] = useState({ name: '', email: '', password: '', role: 'AGENT' as Role });

  const create = useMutation({
    mutationFn: () => api.post('/api/auth/users', form),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['users'] });
      onClose();
    },
  });

  return (
    <Modal
      title="Novo usuário"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancelar
          </button>
          <button
            className="btn btn-primary"
            disabled={create.isPending || form.name.length < 2 || !form.email.includes('@') || form.password.length < 8}
            onClick={() => create.mutate()}
          >
            Criar
          </button>
        </>
      }
    >
      {create.error && <ErrorBox error={create.error} />}
      <div className="field">
        <label htmlFor="settings-f1">Nome *</label>
        <input id="settings-f1" className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
      </div>
      <div className="field">
        <label htmlFor="settings-f2">E-mail *</label>
        <input id="settings-f2" className="input" type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
      </div>
      <div className="field">
        <label htmlFor="settings-f3">Senha * (mínimo 8 caracteres)</label>
        <input id="settings-f3" className="input" type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
      </div>
      <div className="field">
        <label htmlFor="settings-f4">Perfil *</label>
        <select id="settings-f4" className="select" value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value as Role })}>
          {ROLES.map((r) => (
            <option key={r} value={r}>
              {ROLE_LABEL[r]}
            </option>
          ))}
        </select>
      </div>
    </Modal>
  );
}
