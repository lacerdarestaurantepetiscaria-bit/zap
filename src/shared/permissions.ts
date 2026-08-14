/**
 * Single source of truth for RBAC. Imported by the server (enforcement) and by
 * the web client (to hide controls the user cannot use). The server never trusts
 * the client: every protected route re-checks with `requirePermission`.
 */

export const ROLES = ['ADMIN', 'MANAGER', 'AGENT', 'SALES', 'MARKETING'] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = [
  'dashboard:read',
  'customer:read',
  'customer:write',
  'conversation:read',
  'conversation:write',
  'conversation:takeover',
  'catalog:read',
  'catalog:write',
  'order:read',
  'order:write',
  'order:cancel',
  'order:discount',
  'quote:read',
  'quote:write',
  'opportunity:read',
  'opportunity:write',
  'campaign:read',
  'campaign:write',
  'campaign:send',
  'followup:read',
  'followup:write',
  'automation:read',
  'automation:write',
  'print:read',
  'print:execute',
  'print:reprint',
  'printer:write',
  'report:read',
  'user:read',
  'user:write',
  'audit:read',
  'settings:write',
  'integration:write',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

const AGENT_BASE: Permission[] = [
  'dashboard:read',
  'customer:read',
  'customer:write',
  'conversation:read',
  'conversation:write',
  'conversation:takeover',
  'catalog:read',
  'order:read',
  'order:write',
  'quote:read',
  'quote:write',
  'followup:read',
  'followup:write',
  'print:read',
  'print:execute',
];

const SALES_BASE: Permission[] = [
  ...AGENT_BASE,
  'opportunity:read',
  'opportunity:write',
  'report:read',
  'print:reprint',
];

const MARKETING_BASE: Permission[] = [
  'dashboard:read',
  'customer:read',
  'catalog:read',
  'campaign:read',
  'campaign:write',
  'campaign:send',
  'followup:read',
  'opportunity:read',
  'report:read',
];

const MANAGER_BASE: Permission[] = [
  ...SALES_BASE,
  ...MARKETING_BASE,
  'catalog:write',
  'order:cancel',
  'order:discount',
  'automation:read',
  'automation:write',
  'printer:write',
  'audit:read',
  'user:read',
];

export const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  ADMIN: PERMISSIONS,
  MANAGER: [...new Set(MANAGER_BASE)],
  SALES: [...new Set(SALES_BASE)],
  AGENT: [...new Set(AGENT_BASE)],
  MARKETING: [...new Set(MARKETING_BASE)],
};

export function roleHas(role: Role, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role]?.includes(permission) ?? false;
}

export const ROLE_LABEL: Record<Role, string> = {
  ADMIN: 'Administrador',
  MANAGER: 'Gerente',
  AGENT: 'Atendente',
  SALES: 'Vendas',
  MARKETING: 'Marketing',
};
