import { useState } from 'react';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';

/**
 * Tela obrigatória no primeiro acesso quando o sistema não está em demonstração.
 * Enquanto a senha não for trocada, a API responde 428 em qualquer rota.
 */
export default function ChangePasswordPage() {
  const { refresh, logout, user } = useAuth();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const tooShort = newPassword.length > 0 && newPassword.length < 8;
  const mismatch = confirmPassword.length > 0 && newPassword !== confirmPassword;
  const canSubmit = currentPassword.length > 0 && newPassword.length >= 8 && newPassword === confirmPassword;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.post('/api/auth/change-password', { currentPassword, newPassword });
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Não foi possível trocar a senha.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login-page">
      <div className="card login-card">
        <div className="login-logo">Defina sua senha</div>
        <p className="muted small" style={{ marginBottom: 20 }}>
          {user?.name}, o sistema está fora do modo demonstração. A senha inicial é provisória e
          precisa ser trocada antes do primeiro uso.
        </p>

        {error && <div className="alert alert-error">{error}</div>}

        <form onSubmit={submit}>
          <div className="field">
            <label htmlFor="current">Senha atual</label>
            <input
              id="current"
              className="input"
              type="password"
              autoComplete="current-password"
              required
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="new">Nova senha (mínimo 8 caracteres)</label>
            <input
              id="new"
              className="input"
              type="password"
              autoComplete="new-password"
              required
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
            />
            {tooShort && <div className="small" style={{ color: 'var(--danger)', marginTop: 4 }}>Muito curta.</div>}
          </div>
          <div className="field">
            <label htmlFor="confirm">Repita a nova senha</label>
            <input
              id="confirm"
              className="input"
              type="password"
              autoComplete="new-password"
              required
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
            />
            {mismatch && (
              <div className="small" style={{ color: 'var(--danger)', marginTop: 4 }}>As senhas não coincidem.</div>
            )}
          </div>

          <button className="btn btn-primary" style={{ width: '100%' }} disabled={busy || !canSubmit}>
            {busy ? 'Salvando…' : 'Salvar e entrar'}
          </button>
        </form>

        <button className="btn btn-ghost btn-sm" style={{ width: '100%', marginTop: 12 }} onClick={() => void logout()}>
          Sair
        </button>
      </div>
    </div>
  );
}
