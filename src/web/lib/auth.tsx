import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, ApiError, type AuthUser } from './api';
import type { Permission } from '../../shared/permissions';

interface AuthState {
  user: AuthUser | null;
  permissions: Permission[];
  loading: boolean;
  mustChangePassword: boolean;
  login: (email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
  can: (permission: Permission) => boolean;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [permissions, setPermissions] = useState<Permission[]>([]);
  const [loading, setLoading] = useState(true);
  const [mustChangePassword, setMustChangePassword] = useState(false);

  useEffect(() => {
    api
      .get<{ user: AuthUser; permissions: Permission[] }>('/api/auth/me')
      .then((data) => {
        setUser(data.user);
        setPermissions(data.permissions);
        setMustChangePassword(Boolean(data.user.mustChangePassword));
      })
      .catch((err) => {
        // 401 on boot just means "not logged in" — not an error worth surfacing.
        if (!(err instanceof ApiError && err.status === 401)) console.error(err);
      })
      .finally(() => setLoading(false));
  }, []);

  const login = useCallback(async (email: string, password: string) => {
    const data = await api.post<{
      user: AuthUser;
      permissions: Permission[];
      mustChangePassword?: boolean;
    }>('/api/auth/login', { email, password });
    setUser(data.user);
    setPermissions(data.permissions);
    setMustChangePassword(Boolean(data.mustChangePassword));
  }, []);

  /** Recarrega a identidade — usado após a troca de senha obrigatória. */
  const refresh = useCallback(async () => {
    const data = await api.get<{ user: AuthUser; permissions: Permission[] }>('/api/auth/me');
    setUser(data.user);
    setPermissions(data.permissions);
    setMustChangePassword(Boolean(data.user.mustChangePassword));
  }, []);

  const logout = useCallback(async () => {
    await api.post('/api/auth/logout');
    setUser(null);
    setPermissions([]);
    setMustChangePassword(false);
  }, []);

  const can = useCallback((permission: Permission) => permissions.includes(permission), [permissions]);

  const value = useMemo(
    () => ({ user, permissions, loading, mustChangePassword, login, logout, refresh, can }),
    [user, permissions, loading, mustChangePassword, login, logout, refresh, can],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth deve ser usado dentro de AuthProvider');
  return ctx;
}
