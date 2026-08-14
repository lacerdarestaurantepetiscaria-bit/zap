import { useState } from 'react';
import { NavLink, Navigate, Route, Routes, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api, type DashboardSummary } from './lib/api';
import { useAuth } from './lib/auth';
import { useRealtime } from './lib/realtime';
import { ROLE_LABEL, type Permission } from '../shared/permissions';
import LoginPage from './pages/Login';
import ChangePasswordPage from './pages/ChangePassword';
import DashboardPage from './pages/Dashboard';
import InboxPage from './pages/Inbox';
import CrmPage from './pages/Crm';
import CustomerPage from './pages/Customer';
import PipelinePage from './pages/Pipeline';
import QuotesPage from './pages/Quotes';
import OrdersPage from './pages/Orders';
import OrderPage from './pages/Order';
import CatalogPage from './pages/Catalog';
import MarketingPage from './pages/Marketing';
import FollowupsPage from './pages/Followups';
import PrintCenterPage from './pages/PrintCenter';
import ReportsPage from './pages/Reports';
import SettingsPage from './pages/Settings';

interface NavItem {
  to: string;
  label: string;
  icon: string;
  permission: Permission;
  badge?: (d: DashboardSummary | undefined) => number | undefined;
}

const NAV: { section: string; items: NavItem[] }[] = [
  {
    section: 'Operação',
    items: [
      { to: '/', label: 'Dashboard', icon: '📊', permission: 'dashboard:read' },
      {
        to: '/inbox',
        label: 'Atendimento',
        icon: '💬',
        permission: 'conversation:read',
        badge: (d) => d?.conversations.unread || undefined,
      },
      { to: '/orders', label: 'Pedidos', icon: '🧾', permission: 'order:read' },
      {
        to: '/print',
        label: 'Central de Impressão',
        icon: '🖨️',
        permission: 'print:read',
        badge: (d) => (d ? d.printing.queued + d.printing.failed || undefined : undefined),
      },
    ],
  },
  {
    section: 'Comercial',
    items: [
      { to: '/crm', label: 'CRM', icon: '👥', permission: 'customer:read' },
      { to: '/pipeline', label: 'Pipeline', icon: '🎯', permission: 'opportunity:read' },
      { to: '/quotes', label: 'Orçamentos', icon: '📄', permission: 'quote:read' },
      {
        to: '/followups',
        label: 'Follow-up',
        icon: '🔁',
        permission: 'followup:read',
        badge: (d) => d?.followups.overdue || undefined,
      },
    ],
  },
  {
    section: 'Crescimento',
    items: [
      { to: '/catalog', label: 'Cardápio', icon: '🍽️', permission: 'catalog:read' },
      { to: '/marketing', label: 'Marketing', icon: '📣', permission: 'campaign:read' },
      { to: '/reports', label: 'Relatórios', icon: '📈', permission: 'report:read' },
    ],
  },
];

function Shell() {
  const { user, logout, can } = useAuth();
  const navigate = useNavigate();
  const [menuOpen, setMenuOpen] = useState(false);
  const [search, setSearch] = useState('');
  useRealtime();

  const { data: summary } = useQuery({
    queryKey: ['dashboard', 30],
    queryFn: () => api.get<DashboardSummary>('/api/dashboard?days=30'),
    refetchInterval: 60_000,
    enabled: can('dashboard:read'),
  });

  const onSearch = (e: React.FormEvent) => {
    e.preventDefault();
    if (search.trim().length >= 2) {
      navigate(`/crm?search=${encodeURIComponent(search.trim())}`);
      setSearch('');
    }
  };

  return (
    <div className="app-shell">
      <aside className={`sidebar ${menuOpen ? 'open' : ''}`}>
        <div className="sidebar-brand">
          <span className="dot" />
          ODIN Sales Hub
        </div>
        <nav className="sidebar-nav">
          {NAV.map((group) => {
            const visible = group.items.filter((item) => can(item.permission));
            if (!visible.length) return null;
            return (
              <div key={group.section}>
                <div className="nav-section">{group.section}</div>
                {visible.map((item) => {
                  const badge = item.badge?.(summary);
                  return (
                    <NavLink
                      key={item.to}
                      to={item.to}
                      end={item.to === '/'}
                      className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}
                      onClick={() => setMenuOpen(false)}
                    >
                      <span aria-hidden>{item.icon}</span>
                      {item.label}
                      {badge ? <span className="badge-count">{badge}</span> : null}
                    </NavLink>
                  );
                })}
              </div>
            );
          })}
          <div className="nav-section">Sistema</div>
          <NavLink to="/settings" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`} onClick={() => setMenuOpen(false)}>
            <span aria-hidden>⚙️</span>
            Configurações
          </NavLink>
        </nav>
        <div className="sidebar-footer">
          <div className="small" style={{ fontWeight: 620 }}>{user?.name}</div>
          <div className="small muted" style={{ marginBottom: 8 }}>{user ? ROLE_LABEL[user.role] : ''}</div>
          <button className="btn btn-sm" style={{ width: '100%' }} onClick={() => void logout()}>
            Sair
          </button>
        </div>
      </aside>

      <div className="main">
        <header className="topbar">
          <button className="btn btn-ghost btn-sm menu-toggle" onClick={() => setMenuOpen((v) => !v)} aria-label="Menu">
            ☰
          </button>
          <form onSubmit={onSearch} style={{ flex: 1, maxWidth: 380 }}>
            <input
              className="input"
              placeholder="Buscar cliente, telefone, pedido…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </form>
          <div className="spacer" />
          {summary?.demoMode && <div className="demo-banner">⚠️ MODO DEMONSTRAÇÃO</div>}
        </header>

        <main className="content">
          <div className="content-narrow">
            <Routes>
              <Route path="/" element={<DashboardPage />} />
              <Route path="/inbox" element={<InboxPage />} />
              <Route path="/crm" element={<CrmPage />} />
              <Route path="/crm/:id" element={<CustomerPage />} />
              <Route path="/pipeline" element={<PipelinePage />} />
              <Route path="/quotes" element={<QuotesPage />} />
              <Route path="/orders" element={<OrdersPage />} />
              <Route path="/orders/:id" element={<OrderPage />} />
              <Route path="/catalog" element={<CatalogPage />} />
              <Route path="/marketing" element={<MarketingPage />} />
              <Route path="/followups" element={<FollowupsPage />} />
              <Route path="/print" element={<PrintCenterPage />} />
              <Route path="/reports" element={<ReportsPage />} />
              <Route path="/settings" element={<SettingsPage />} />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </div>
        </main>
      </div>
    </div>
  );
}

export default function App() {
  const { user, loading, mustChangePassword } = useAuth();

  if (loading) {
    return (
      <div className="login-page">
        <div className="card login-card">
          <div className="skeleton" style={{ height: 20, marginBottom: 12 }} />
          <div className="skeleton" style={{ height: 40 }} />
        </div>
      </div>
    );
  }

  if (!user) return <LoginPage />;
  // Senha provisória bloqueia o app inteiro — a API também recusa (428).
  if (mustChangePassword) return <ChangePasswordPage />;
  return <Shell />;
}
