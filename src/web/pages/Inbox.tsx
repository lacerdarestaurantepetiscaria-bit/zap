import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type ConversationRow, type MessageRow, type OrderRow } from '../lib/api';
import { formatCents, formatDateTime, leadTier, LEAD_TIER_LABEL } from '../../shared/domain';
import { useAuth } from '../lib/auth';
import { Badge, Card, Empty, ErrorBox, Loading, Modal, PageHead } from '../components/ui';

type Filter = 'all' | 'unread' | 'ai' | 'human';

export default function InboxPage() {
  const { can } = useAuth();
  const queryClient = useQueryClient();
  const [activeId, setActiveId] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [draft, setDraft] = useState('');
  const [simulatorOpen, setSimulatorOpen] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);

  const query = filter === 'unread' ? '?unread=true' : filter === 'ai' ? '?mode=AI' : filter === 'human' ? '?mode=HUMAN' : '';

  const conversations = useQuery({
    queryKey: ['conversations', filter],
    queryFn: () => api.get<ConversationRow[]>(`/api/conversations${query}`),
    refetchInterval: 20_000,
  });

  const active = conversations.data?.find((c) => c.id === activeId) ?? null;

  const messages = useQuery({
    queryKey: ['messages', activeId],
    queryFn: () => api.get<MessageRow[]>(`/api/conversations/${activeId}/messages`),
    enabled: Boolean(activeId),
    refetchInterval: 10_000,
  });

  const customerOrders = useQuery({
    queryKey: ['orders', 'customer', active?.customerId],
    queryFn: () => api.get<OrderRow[]>(`/api/orders?customerId=${active!.customerId}`),
    enabled: Boolean(active?.customerId),
  });

  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
  }, [messages.data]);

  useEffect(() => {
    if (!activeId && conversations.data?.length) setActiveId(conversations.data[0].id);
  }, [conversations.data, activeId]);

  const send = useMutation({
    mutationFn: (body: string) => api.post(`/api/conversations/${activeId}/send`, { body }),
    onSuccess: () => {
      setDraft('');
      void queryClient.invalidateQueries({ queryKey: ['messages', activeId] });
      void queryClient.invalidateQueries({ queryKey: ['conversations'] });
    },
  });

  const toggleMode = useMutation({
    mutationFn: (mode: 'AI' | 'HUMAN') => api.patch(`/api/conversations/${activeId}/mode`, { mode }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['conversations'] });
      void queryClient.invalidateQueries({ queryKey: ['messages', activeId] });
    },
  });

  if (conversations.isLoading) return <Loading rows={6} />;
  if (conversations.error) return <ErrorBox error={conversations.error} />;

  const list = conversations.data ?? [];

  return (
    <>
      <PageHead
        title="Central de Atendimento"
        subtitle="Conversas do WhatsApp com contexto de CRM ao lado."
        actions={
          can('conversation:write') ? (
            <button className="btn" onClick={() => setSimulatorOpen(true)}>
              Simular mensagem recebida
            </button>
          ) : null
        }
      />

      <div className="row wrap" style={{ marginBottom: 12 }}>
        {(
          [
            ['all', 'Todas'],
            ['unread', 'Não lidas'],
            ['ai', '🤖 IA atendendo'],
            ['human', '👤 Humano atendendo'],
          ] as [Filter, string][]
        ).map(([key, label]) => (
          <button
            key={key}
            className={`btn btn-sm ${filter === key ? 'btn-primary' : ''}`}
            onClick={() => setFilter(key)}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="inbox">
        <Card className="inbox-list">
          {list.length === 0 ? (
            <Empty icon="💬" title="Nenhuma conversa" hint="Use o simulador para testar o fluxo." />
          ) : (
            list.map((c) => (
              <div
                key={c.id}
                className={`conv-item ${c.id === activeId ? 'active' : ''}`}
                onClick={() => setActiveId(c.id)}
              >
                <div className="row-between">
                  <span className="conv-name">{c.customerName}</span>
                  <span className="row" style={{ gap: 4 }}>
                    {c.unreadCount > 0 && <span className="badge-count">{c.unreadCount}</span>}
                    <span className="small faint">{c.mode === 'AI' ? '🤖' : '👤'}</span>
                  </span>
                </div>
                <div className="conv-preview">{c.lastMessage ?? 'Sem mensagens'}</div>
                <div className="row" style={{ gap: 5, marginTop: 5 }}>
                  <span className="small faint">{formatDateTime(c.lastMessageAt)}</span>
                  {c.leadScore >= 60 && <Badge tone="danger">🔥 {c.leadScore}</Badge>}
                </div>
              </div>
            ))
          )}
        </Card>

        <Card className="chat">
          {!active ? (
            <Empty icon="👈" title="Selecione uma conversa" />
          ) : (
            <>
              <div className="chat-head row-between">
                <div>
                  <div style={{ fontWeight: 650 }}>
                    <Link to={`/crm/${active.customerId}`}>{active.customerName}</Link>
                  </div>
                  <div className="small muted">{active.customerPhone}</div>
                </div>
                <div className="row">
                  <Badge tone={active.mode === 'AI' ? 'brand' : 'info'}>
                    {active.mode === 'AI' ? '🤖 IA ativa' : `👤 ${active.assignedToName ?? 'Humano'}`}
                  </Badge>
                  {can('conversation:takeover') && (
                    <button
                      className="btn btn-sm"
                      disabled={toggleMode.isPending}
                      onClick={() => toggleMode.mutate(active.mode === 'AI' ? 'HUMAN' : 'AI')}
                    >
                      {active.mode === 'AI' ? 'Assumir atendimento' : 'Devolver para IA'}
                    </button>
                  )}
                </div>
              </div>

              <div className="chat-body" ref={bodyRef}>
                {messages.isLoading && <div className="skeleton" style={{ height: 40 }} />}
                {(messages.data ?? []).map((m) => {
                  if (m.kind === 'system') {
                    return (
                      <div key={m.id} className="msg msg-system">
                        {m.body}
                      </div>
                    );
                  }
                  const demo = Boolean((m.metadata as { demo?: boolean })?.demo);
                  return (
                    <div key={m.id} className={`msg ${m.direction === 'IN' ? 'msg-in' : 'msg-out'}`}>
                      {m.body}
                      <div className="msg-meta">
                        {m.direction === 'OUT' && (m.authorType === 'AI' ? '🤖 IA · ' : `${m.authorName ?? 'Equipe'} · `)}
                        {formatDateTime(m.createdAt)}
                        {m.deliveryStatus ? ` · ${m.deliveryStatus}` : ''}
                        {demo ? ' · simulado' : ''}
                      </div>
                    </div>
                  );
                })}
              </div>

              {can('conversation:write') && (
                <form
                  className="chat-foot"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (draft.trim()) send.mutate(draft.trim());
                  }}
                >
                  <input
                    className="input"
                    placeholder={active.mode === 'AI' ? 'Enviar mensagem (a IA continua ativa)…' : 'Digite sua mensagem…'}
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                  />
                  <button className="btn btn-primary" disabled={send.isPending || !draft.trim()}>
                    Enviar
                  </button>
                </form>
              )}
            </>
          )}
        </Card>

        <Card className="inbox-aside" style={{ overflowY: 'auto' } as React.CSSProperties}>
          {!active ? null : (
            <>
              <div className="card-head">
                <h3>Contexto do cliente</h3>
              </div>
              <div className="card-pad stack">
                <Info label="Lead score" value={`${active.leadScore} · ${LEAD_TIER_LABEL[leadTier(active.leadScore)]}`} />
                <Info label="Churn score" value={String(active.churnScore)} />
                <Info label="Status" value={active.status} />
                {active.tags.length > 0 && (
                  <div className="row wrap" style={{ gap: 4 }}>
                    {active.tags.map((t) => (
                      <Badge key={t}>{t}</Badge>
                    ))}
                  </div>
                )}
                <Link className="btn btn-sm" to={`/crm/${active.customerId}`}>
                  Abrir ficha completa
                </Link>
              </div>

              <div className="card-head">
                <h3>Pedidos recentes</h3>
              </div>
              <div className="card-pad stack">
                {(customerOrders.data ?? []).slice(0, 5).map((o) => (
                  <Link key={o.id} to={`/orders/${o.id}`} className="row-between small">
                    <span>#{o.number}</span>
                    <span>{formatCents(o.totalCents)}</span>
                  </Link>
                ))}
                {customerOrders.data?.length === 0 && <span className="small muted">Nenhum pedido ainda.</span>}
              </div>
            </>
          )}
        </Card>
      </div>

      {simulatorOpen && <SimulatorModal onClose={() => setSimulatorOpen(false)} />}
    </>
  );
}

function Info({ label, value }: { label: string; value: string }) {
  return (
    <div className="row-between small">
      <span className="muted">{label}</span>
      <span style={{ fontWeight: 600 }}>{value}</span>
    </div>
  );
}

function SimulatorModal({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient();
  const [phone, setPhone] = useState('5521999887766');
  const [name, setName] = useState('Cliente Teste');
  const [text, setText] = useState('Quero 2 feijoadas, uma sem cebola');
  const [result, setResult] = useState<string | null>(null);

  const simulate = useMutation({
    mutationFn: () => api.post<{ reply: string | null; aiHandled: boolean }>('/api/conversations/simulate-inbound', { phone, name, text }),
    onSuccess: (data) => {
      setResult(data.aiHandled ? (data.reply ?? '') : 'Conversa está em atendimento humano — a IA não respondeu.');
      void queryClient.invalidateQueries({ queryKey: ['conversations'] });
      void queryClient.invalidateQueries({ queryKey: ['messages'] });
      void queryClient.invalidateQueries({ queryKey: ['dashboard'] });
      void queryClient.invalidateQueries({ queryKey: ['orders'] });
      void queryClient.invalidateQueries({ queryKey: ['print-jobs'] });
    },
  });

  return (
    <Modal
      title="Simular mensagem recebida"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Fechar
          </button>
          <button className="btn btn-primary" disabled={simulate.isPending} onClick={() => simulate.mutate()}>
            {simulate.isPending ? 'Enviando…' : 'Enviar'}
          </button>
        </>
      }
    >
      <p className="small muted">
        Executa exatamente o mesmo caminho do webhook real do WhatsApp: identifica o cliente, cria a conversa, aciona a
        IA e — se o cliente confirmar — registra pedido e impressão de verdade.
      </p>
      <div className="field">
        <label htmlFor="inbox-f1">Telefone</label>
        <input id="inbox-f1" className="input" value={phone} onChange={(e) => setPhone(e.target.value)} />
      </div>
      <div className="field">
        <label htmlFor="inbox-f2">Nome</label>
        <input id="inbox-f2" className="input" value={name} onChange={(e) => setName(e.target.value)} />
      </div>
      <div className="field">
        <label htmlFor="inbox-f3">Mensagem</label>
        <textarea id="inbox-f3" className="textarea" value={text} onChange={(e) => setText(e.target.value)} />
      </div>
      {simulate.error && <ErrorBox error={simulate.error} />}
      {result && (
        <div className="alert alert-success" style={{ whiteSpace: 'pre-wrap' }}>
          <strong>Resposta:</strong>
          <br />
          {result}
        </div>
      )}
    </Modal>
  );
}
