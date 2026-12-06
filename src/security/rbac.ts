import { ForbiddenError, UnauthorizedError } from '../domain/errors.ts';
import type { AuthPrincipal, UserRole } from '../domain/types.ts';

export type Permission =
  | 'ingest:call'
  | 'read:call_summary'
  | 'read:transcript'
  | 'review:finding'
  | 'policy:read'
  | 'policy:write'
  | 'retention:purge'
  | 'metrics:read'
  | 'audit:read'
  | 'dlq:retry';

const ROLE_PERMISSIONS: Record<UserRole, ReadonlySet<Permission>> = {
  admin: new Set<Permission>([
    'ingest:call',
    'read:call_summary',
    'read:transcript',
    'review:finding',
    'policy:read',
    'policy:write',
    'retention:purge',
    'metrics:read',
    'audit:read',
    'dlq:retry',
  ]),
  engineer: new Set<Permission>([
    'ingest:call',
    'read:call_summary',
    'read:transcript',
    'policy:read',
    'policy:write',
    'metrics:read',
    'audit:read',
    'dlq:retry',
  ]),
  reviewer: new Set<Permission>([
    'read:call_summary',
    'read:transcript',
    'review:finding',
    'policy:read',
    'metrics:read',
    'audit:read',
  ]),
  readonly: new Set<Permission>([
    'read:call_summary',
    'policy:read',
    'metrics:read',
  ]),
};

export const DEFAULT_TOKEN_DIRECTORY: ReadonlyMap<string, AuthPrincipal> = new Map([
  [
    process.env.YUBI_ADMIN_TOKEN ?? 'yubi-admin-token',
    { user_id: 'usr_admin_01', role: 'admin', display_name: 'Platform Admin' },
  ],
  [
    process.env.YUBI_REVIEWER_TOKEN ?? 'yubi-reviewer-token',
    { user_id: 'usr_reviewer_01', role: 'reviewer', display_name: 'Compliance Reviewer' },
  ],
  [
    process.env.YUBI_ENGINEER_TOKEN ?? 'yubi-engineer-token',
    { user_id: 'usr_engineer_01', role: 'engineer', display_name: 'Platform Engineer' },
  ],
  [
    process.env.YUBI_READONLY_TOKEN ?? 'yubi-readonly-token',
    { user_id: 'usr_ops_01', role: 'readonly', display_name: 'Operations Viewer' },
  ],
]);

export function authenticateHeaders(
  headers: Record<string, string | string[] | undefined>,
  tokenDirectory: ReadonlyMap<string, AuthPrincipal> = DEFAULT_TOKEN_DIRECTORY
): AuthPrincipal {
  const authHeader = normalizeHeader(headers['authorization']);
  const apiKeyHeader = normalizeHeader(headers['x-api-key']);

  let token: string | null = null;
  if (authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
    token = authHeader.slice(7).trim();
  } else if (apiKeyHeader) {
    token = apiKeyHeader.trim();
  }

  if (!token) {
    throw new UnauthorizedError('Missing Bearer token or X-API-Key header.');
  }

  const principal = tokenDirectory.get(token);
  if (!principal) {
    throw new UnauthorizedError('Invalid authentication token.');
  }
  return principal;
}

export function hasPermission(role: UserRole, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].has(permission);
}

export function requirePermission(principal: AuthPrincipal, permission: Permission): void {
  if (!hasPermission(principal.role, permission)) {
    throw new ForbiddenError(
      `Role '${principal.role}' lacks required permission '${permission}'.`
    );
  }
}

function normalizeHeader(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}
