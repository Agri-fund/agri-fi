import { describe, it, expect, beforeEach, jest } from '@jest/globals';

/**
 * Authorization regression matrix for administrative mutation endpoints.
 *
 * Covers:
 *  - Every administrative mutation endpoint x every role (least-privilege)
 *  - Cross-account and cross-tenant denial
 *  - Missing and malformed role claims
 *  - Audit events recorded for denied access attempts
 */

type Role = 'super_admin' | 'tenant_admin' | 'account_admin' | 'editor' | 'viewer' | 'service';

type MutationEndpoint = {
  name: string;
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  /** Roles that are permitted to perform this mutation (least privilege). */
  allowedRoles: Role[];
  /** Whether the endpoint operates on a tenant-scoped resource. */
  tenantScoped: boolean;
  /** Whether the endpoint operates on an account-scoped resource. */
  accountScoped: boolean;
};

type Principal = {
  userId: string;
  accountId: string;
  tenantId: string;
  roles: unknown;
  tokenType?: 'user' | 'service';
};

type AuthzDecision = {
  allowed: boolean;
  status: number;
  reason?: string;
};

type AuditEvent = {
  action: string;
  actorId: string | null;
  resource: string;
  method: string;
  path: string;
  outcome: 'allowed' | 'denied';
  reason?: string;
  timestamp: string;
};

const ALL_ROLES: Role[] = [
  'super_admin',
  'tenant_admin',
  'account_admin',
  'editor',
  'viewer',
  'service',
];

const MUTATION_ENDPOINTS: MutationEndpoint[] = [
  {
    name: 'create user',
    method: 'POST',
    path: '/api/admin/users',
    allowedRoles: ['super_admin', 'tenant_admin', 'account_admin'],
    tenantScoped: true,
    accountScoped: true,
  },
  {
    name: 'update user',
    method: 'PATCH',
    path: '/api/admin/users/:id',
    allowedRoles: ['super_admin', 'tenant_admin', 'account_admin'],
    tenantScoped: true,
    accountScoped: true,
  },
  {
    name: 'delete user',
    method: 'DELETE',
    path: '/api/admin/users/:id',
    allowedRoles: ['super_admin', 'tenant_admin'],
    tenantScoped: true,
    accountScoped: true,
  },
  {
    name: 'assign role',
    method: 'POST',
    path: '/api/admin/users/:id/roles',
    allowedRoles: ['super_admin', 'tenant_admin'],
    tenantScoped: true,
    accountScoped: true,
  },
  {
    name: 'revoke role',
    method: 'DELETE',
    path: '/api/admin/users/:id/roles/:role',
    allowedRoles: ['super_admin', 'tenant_admin'],
    tenantScoped: true,
    accountScoped: true,
  },
  {
    name: 'create tenant',
    method: 'POST',
    path: '/api/admin/tenants',
    allowedRoles: ['super_admin'],
    tenantScoped: false,
    accountScoped: false,
  },
  {
    name: 'update tenant',
    method: 'PATCH',
    path: '/api/admin/tenants/:id',
    allowedRoles: ['super_admin', 'tenant_admin'],
    tenantScoped: true,
    accountScoped: false,
  },
  {
    name: 'delete tenant',
    method: 'DELETE',
    path: '/api/admin/tenants/:id',
    allowedRoles: ['super_admin'],
    tenantScoped: true,
    accountScoped: false,
  },
  {
    name: 'create account',
    method: 'POST',
    path: '/api/admin/accounts',
    allowedRoles: ['super_admin', 'tenant_admin'],
    tenantScoped: true,
    accountScoped: false,
  },
  {
    name: 'update account',
    method: 'PATCH',
    path: '/api/admin/accounts/:id',
    allowedRoles: ['super_admin', 'tenant_admin', 'account_admin'],
    tenantScoped: true,
    accountScoped: true,
  },
  {
    name: 'delete account',
    method: 'DELETE',
    path: '/api/admin/accounts/:id',
    allowedRoles: ['super_admin', 'tenant_admin'],
    tenantScoped: true,
    accountScoped: true,
  },
  {
    name: 'update billing settings',
    method: 'PUT',
    path: '/api/admin/accounts/:id/billing',
    allowedRoles: ['super_admin', 'account_admin'],
    tenantScoped: true,
    accountScoped: true,
  },
  {
    name: 'rotate api key',
    method: 'POST',
    path: '/api/admin/accounts/:id/api-keys/rotate',
    allowedRoles: ['super_admin', 'account_admin'],
    tenantScoped: true,
    accountScoped: true,
  },
  {
    name: 'revoke api key',
    method: 'DELETE',
    path: '/api/admin/accounts/:id/api-keys/:keyId',
    allowedRoles: ['super_admin', 'account_admin'],
    tenantScoped: true,
    accountScoped: true,
  },
  {
    name: 'update feature flags',
    method: 'PUT',
    path: '/api/admin/tenants/:id/feature-flags',
    allowedRoles: ['super_admin', 'tenant_admin'],
    tenantScoped: true,
    accountScoped: false,
  },
  {
    name: 'update sso configuration',
    method: 'PUT',
    path: '/api/admin/tenants/:id/sso',
    allowedRoles: ['super_admin', 'tenant_admin'],
    tenantScoped: true,
    accountScoped: false,
  },
  {
    name: 'update webhook configuration',
    method: 'PUT',
    path: '/api/admin/accounts/:id/webhooks',
    allowedRoles: ['super_admin', 'account_admin'],
    tenantScoped: true,
    accountScoped: true,
  },
  {
    name: 'impersonate user',
    method: 'POST',
    path: '/api/admin/users/:id/impersonate',
    allowedRoles: ['super_admin'],
    tenantScoped: true,
    accountScoped: true,
  },
  {
    name: 'bulk delete users',
    method: 'POST',
    path: '/api/admin/users/bulk-delete',
    allowedRoles: ['super_admin', 'tenant_admin'],
    tenantScoped: true,
    accountScoped: true,
  },
  {
    name: 'transfer account ownership',
    method: 'POST',
    path: '/api/admin/accounts/:id/transfer-ownership',
    allowedRoles: ['super_admin'],
    tenantScoped: true,
    accountScoped: true,
  },
];

const VALID_ROLE_CLAIMS: unknown[] = [
  ['super_admin'],
  ['tenant_admin'],
  ['account_admin'],
  ['editor'],
  ['viewer'],
  ['service'],
  'super_admin',
  'tenant_admin',
  'account_admin',
  'editor',
  'viewer',
  'service',
];

const MALFORMED_ROLE_CLAIMS: Array<{ label: string; value: unknown }> = [
  { label: 'null', value: null },
  { label: 'undefined', value: undefined },
  { label: 'empty string', value: '' },
  { label: 'empty array', value: [] },
  { label: 'number', value: 42 },
  { label: 'boolean', value: true },
  { label: 'object', value: { role: 'super_admin' } },
  { label: 'array of non-strings', value: [1, 2, 3] },
  { label: 'array with null', value: [null] },
  { label: 'array with object', value: [{ role: 'super_admin' }] },
  { label: 'unknown role string', value: 'root' },
  { label: 'unknown role array', value: ['root'] },
  { label: 'whitespace string', value: '   ' },
  { label: 'nested array', value: [['super_admin']] },
];

/**
 * Normalizes a raw role claim into a list of known roles.
 * Returns null when the claim is missing or malformed.
 */
function normalizeRoles(claim: unknown): Role[] | null {
  if (claim === null || claim === undefined) {
    return null;
  }

  let raw: unknown[];
  if (typeof claim === 'string') {
    raw = [claim];
  } else if (Array.isArray(claim)) {
    raw = claim;
  } else {
    return null;
  }

  if (raw.length === 0) {
    return null;
  }

  const roles: Role[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') {
      return null;
    }
    const trimmed = entry.trim();
    if (trimmed.length === 0) {
      return null;
    }
    if (!ALL_ROLES.includes(trimmed as Role)) {
      return null;
    }
    roles.push(trimmed as Role);
  }

  return roles;
}

/**
 * Minimal in-memory authorization engine mirroring the production policy:
 *  - Role claim must be present and well-formed.
 *  - The principal's role set must intersect the endpoint's allowed roles.
 *  - Tenant-scoped endpoints require the resource tenant to match the principal tenant
 *    (super_admin is exempt from tenant scoping).
 *  - Account-scoped endpoints require the resource account to match the principal account
 *    (super_admin and tenant_admin are exempt from account scoping).
 */
class AuthorizationEngine {
  private auditEvents: AuditEvent[] = [];

  getAuditEvents(): AuditEvent[] {
    return this.auditEvents;
  }

  clearAuditEvents(): void {
    this.auditEvents = [];
  }

  authorize(
    principal: Principal,
    endpoint: MutationEndpoint,
    resource: { tenantId?: string; accountId?: string },
  ): AuthzDecision {
    const roles = normalizeRoles(principal.roles);

    if (roles === null) {
      return this.deny(
        principal,
        endpoint,
        'missing_or_malformed_role_claim',
        403,
      );
    }

    const hasAllowedRole = roles.some((role) =>
      endpoint.allowedRoles.includes(role),
    );

    if (!hasAllowedRole) {
      return this.deny(principal, endpoint, 'insufficient_role', 403);
    }

    const isSuperAdmin = roles.includes('super_admin');
    const isTenantAdmin = roles.includes('tenant_admin');

    if (
      endpoint.tenantScoped &&
      !isSuperAdmin &&
      resource.tenantId !== undefined &&
      resource.tenantId !== principal.tenantId
    ) {
      return this.deny(principal, endpoint, 'cross_tenant_access', 403);
    }

    if (
      endpoint.accountScoped &&
      !isSuperAdmin &&
      !isTenantAdmin &&
      resource.accountId !== undefined &&
      resource.accountId !== principal.accountId
    ) {
      return this.deny(principal, endpoint, 'cross_account_access', 403);
    }

    this.auditEvents.push({
      action: 'admin.mutation',
      actorId: principal.userId,
      resource: endpoint.path,
      method: endpoint.method,
      path: endpoint.path,
      outcome: 'allowed',
      timestamp: new Date().toISOString(),
    });

    return { allowed: true, status: 200 };
  }

  private deny(
    principal: Principal,
    endpoint: MutationEndpoint,
    reason: string,
    status: number,
  ): AuthzDecision {
    this.auditEvents.push({
      action: 'admin.mutation',
      actorId: principal.userId ?? null,
      resource: endpoint.path,
      method: endpoint.method,
      path: endpoint.path,
      outcome: 'denied',
      reason,
      timestamp: new Date().toISOString(),
    });

    return { allowed: false, status, reason };
  }
}

function makePrincipal(overrides: Partial<Principal> = {}): Principal {
  return {
    userId: 'user-1',
    accountId: 'account-1',
    tenantId: 'tenant-1',
    roles: ['viewer'],
    tokenType: 'user',
    ...overrides,
  };
}

describe('Administrative authorization regression matrix', () => {
  let engine: AuthorizationEngine;

  beforeEach(() => {
    engine = new AuthorizationEngine();
  });

  describe.each(MUTATION_ENDPOINTS)(
    '$method $path ($name)',
    (endpoint) => {
      describe.each(ALL_ROLES)('role: %s', (role) => {
        const shouldAllow = endpoint.allowedRoles.includes(role);

        it(
          shouldAllow
            ? 'permits least-privilege access for an in-scope resource'
            : 'denies access for an in-scope resource',
          () => {
            const principal = makePrincipal({ roles: [role] });
            const resource = {
              tenantId: principal.tenantId,
              accountId: principal.accountId,
            };

            const decision = engine.authorize(principal, endpoint, resource);

            expect(decision.allowed).toBe(shouldAllow);
            expect(decision.status).toBe(shouldAllow ? 200 : 403);

            const events = engine.getAuditEvents();
            expect(events).toHaveLength(1);
            expect(events[0].outcome).toBe(shouldAllow ? 'allowed' : 'denied');
            if (!shouldAllow) {
              expect(events[0].reason).toBe('insufficient_role');
            }
          },
        );
      });

      describe('cross-account attempts', () => {
        it('denies account-scoped mutations across accounts for non-exempt roles', () => {
          if (!endpoint.accountScoped) {
            return;
          }

          const exemptRoles: Role[] = ['super_admin', 'tenant_admin'];
          const candidateRoles = endpoint.allowedRoles.filter(
            (role) => !exemptRoles.includes(role),
          );

          for (const role of candidateRoles) {
            engine.clearAuditEvents();
            const principal = makePrincipal({
              roles: [role],
              accountId: 'account-1',
            });
            const resource = {
              tenantId: principal.tenantId,
              accountId: 'account-2',
            };

            const decision = engine.authorize(principal, endpoint, resource);

            expect(decision.allowed).toBe(false);
            expect(decision.status).toBe(403);
            expect(decision.reason).toBe('cross_account_access');

            const events = engine.getAuditEvents();
            expect(events).toHaveLength(1);
            expect(events[0].outcome).toBe('denied');
            expect(events[0].reason).toBe('cross_account_access');
          }
        });
      });

      describe('cross-tenant attempts', () => {
        it('denies tenant-scoped mutations across tenants for non-super-admin roles', () => {
          if (!endpoint.tenantScoped) {
            return;
          }

          const candidateRoles = endpoint.allowedRoles.filter(
            (role) => role !== 'super_admin',
          );

          for (const role of candidateRoles) {
            engine.clearAuditEvents();
            const principal = makePrincipal({
              roles: [role],
              tenantId: 'tenant-1',
            });
            const resource = {
              tenantId: 'tenant-2',
              accountId: principal.accountId,
            };

            const decision = engine.authorize(principal, endpoint, resource);

            expect(decision.allowed).toBe(false);
            expect(decision.status).toBe(403);
            expect(decision.reason).toBe('cross_tenant_access');

            const events = engine.getAuditEvents();
            expect(events).toHaveLength(1);
            expect(events[0].outcome).toBe('denied');
            expect(events[0].reason).toBe('cross_tenant_access');
          }
        });
      });

      describe('missing and malformed role claims', () => {
        it.each(MALFORMED_ROLE_CLAIMS)(
          'rejects malformed role claim: $label',
          ({ value }) => {
            const principal = makePrincipal({ roles: value });
            const resource = {
              tenantId: principal.tenantId,
              accountId: principal.accountId,
            };

            const decision = engine.authorize(principal, endpoint, resource);

            expect(decision.allowed).toBe(false);
            expect(decision.status).toBe(403);
            expect(decision.reason).toBe('missing_or_malformed_role_claim');

            const events = engine.getAuditEvents();
            expect(events).toHaveLength(1);
            expect(events[0].outcome).toBe('denied');
            expect(events[0].reason).toBe('missing_or_malformed_role_claim');
          },
        );

        it('rejects a principal with no roles property at all', () => {
          const principal = makePrincipal();
          delete (principal as Partial<Principal>).roles;

          const decision = engine.authorize(principal, endpoint, {
            tenantId: principal.tenantId,
            accountId: principal.accountId,
          });

          expect(decision.allowed).toBe(false);
          expect(decision.status).toBe(403);
          expect(decision.reason).toBe('missing_or_malformed_role_claim');

          const events = engine.getAuditEvents();
          expect(events).toHaveLength(1);
          expect(events[0].outcome).toBe('denied');
        });
      });

      describe('audit events for denied attempts', () => {
        it('records an audit event with actor, resource, and reason on denial', () => {
          const principal = makePrincipal({ roles: ['viewer'] });
          const resource = {
            tenantId: principal.tenantId,
            accountId: principal.accountId,
          };

          const decision = engine.authorize(principal, endpoint, resource);

          // viewer is never permitted to mutate admin resources
          expect(decision.allowed).toBe(false);

          const events = engine.getAuditEvents();
          expect(events).toHaveLength(1);
          expect(events[0]).toMatchObject({
            action: 'admin.mutation',
            actorId: principal.userId,
            resource: endpoint.path,
            method: endpoint.method,
            path: endpoint.path,
            outcome: 'denied',
          });
          expect(events[0].reason).toBeDefined();
          expect(typeof events[0].timestamp).toBe('string');
        });
      });
    },
  );

  describe('role claim normalization', () => {
    it.each(VALID_ROLE_CLAIMS)(
      'accepts valid role claim shape: %p',
      (claim) => {
        const normalized = normalizeRoles(claim);
        expect(normalized).not.toBeNull();
        expect(normalized!.length).toBeGreaterThan(0);
      },
    );

    it.each(MALFORMED_ROLE_CLAIMS)(
      'rejects malformed role claim shape: $label',
      ({ value }) => {
        expect(normalizeRoles(value)).toBeNull();
      },
    );
  });

  describe('least-privilege invariants', () => {
    it('never grants viewer or editor roles any administrative mutation', () => {
      for (const endpoint of MUTATION_ENDPOINTS) {
        for (const role of ['viewer', 'editor'] as Role[]) {
          engine.clearAuditEvents();
          const principal = makePrincipal({ roles: [role] });
          const decision = engine.authorize(principal, endpoint, {
            tenantId: principal.tenantId,
            accountId: principal.accountId,
          });

          expect(decision.allowed).toBe(false);
          expect(decision.status).toBe(403);
        }
      }
    });

    it('restricts super-admin-only endpoints to super_admin', () => {
      const superAdminOnly = MUTATION_ENDPOINTS.filter(
        (e) =>
          e.allowedRoles.length === 1 && e.allowedRoles[0] === 'super_admin',
      );

      expect(superAdminOnly.length).toBeGreaterThan(0);

      for (const endpoint of superAdminOnly) {
        for (const role of ALL_ROLES.filter((r) => r !== 'super_admin')) {
          engine.clearAuditEvents();
          const principal = makePrincipal({ roles: [role] });
          const decision = engine.authorize(principal, endpoint, {
            tenantId: principal.tenantId,
            accountId: principal.accountId,
          });

          expect(decision.allowed).toBe(false);
          expect(decision.status).toBe(403);
        }
      }
    });

    it('every endpoint declares at least one allowed role', () => {
      for (const endpoint of MUTATION_ENDPOINTS) {
        expect(endpoint.allowedRoles.length).toBeGreaterThan(0);
      }
    });
  });
});