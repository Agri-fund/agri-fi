import {
  ForbiddenException,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { Counter, Histogram, register } from 'prom-client';
import type { ObjectLiteral, SelectQueryBuilder } from 'typeorm';
import type { AuditService } from '../../audit/audit.service';

export type ReportScopeKind = 'tenant' | 'platform_admin';

export interface TenantReportScope {
  kind: 'tenant';
  tenantId: string;
  actorId: string;
  actorRole: string;
  /** Present when an individual owner (e.g. investor/farmer) queries their own data. */
  ownerId?: string;
}

export interface PlatformAdminReportScope {
  kind: 'platform_admin';
  tenantId: null;
  actorId: string;
  actorRole: 'admin' | 'compliance_officer' | 'system';
}

export type ReportScope = TenantReportScope | PlatformAdminReportScope;

export interface ReportRequestUser {
  id?: string;
  role?: string;
  companyId?: string | null;
}

export interface ReportTelemetryEvent {
  reportType: string;
  scope: ReportScope | null;
  durationMs: number;
  rowCount?: number;
  status: 'ok' | 'rejected';
  route?: string;
  reason?: string;
}

const REPORT_QUERY_COUNTER_NAME = 'agrifund_report_queries_total';
const REPORT_QUERY_DURATION_NAME = 'agrifund_report_query_duration_ms';

function getOrCreateReportCounter(): Counter<string> {
  const existing = register.getSingleMetric(REPORT_QUERY_COUNTER_NAME);
  if (existing) {
    return existing as Counter<string>;
  }
  return new Counter({
    name: REPORT_QUERY_COUNTER_NAME,
    help: 'Total number of scoped report queries executed or rejected',
    labelNames: ['report_type', 'scope_kind', 'tenant_id', 'status'],
  });
}

function getOrCreateReportHistogram(): Histogram<string> {
  const existing = register.getSingleMetric(REPORT_QUERY_DURATION_NAME);
  if (existing) {
    return existing as Histogram<string>;
  }
  return new Histogram({
    name: REPORT_QUERY_DURATION_NAME,
    help: 'Duration of scoped report queries in milliseconds',
    labelNames: ['report_type', 'scope_kind', 'tenant_id', 'status'],
    buckets: [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000],
  });
}

const logger = new Logger('TenantReportScope');

/**
 * Resolves a mandatory, validated `ReportScope` from the authenticated request
 * principal. Anonymous callers are rejected immediately with 401; non-admin
 * callers without a tenant boundary or attempting cross-tenant access are
 * rejected with 403.
 */
export function resolveReportScope(
  user: ReportRequestUser | null | undefined,
  requestedTenantId?: string | null,
): ReportScope {
  if (!user || !user.id || !user.role) {
    throw new UnauthorizedException(
      'Anonymous access to report queries is forbidden.',
    );
  }

  const normalizedRequested =
    typeof requestedTenantId === 'string' && requestedTenantId.trim().length > 0
      ? requestedTenantId.trim()
      : null;

  if (user.role === 'admin' || user.role === 'compliance_officer') {
    if (normalizedRequested) {
      return {
        kind: 'tenant',
        tenantId: normalizedRequested,
        actorId: user.id,
        actorRole: user.role,
      };
    }
    return {
      kind: 'platform_admin',
      tenantId: null,
      actorId: user.id,
      actorRole: user.role,
    };
  }

  const userTenantId =
    typeof user.companyId === 'string' && user.companyId.trim().length > 0
      ? user.companyId.trim()
      : null;

  if (!userTenantId) {
    throw new ForbiddenException(
      'Tenant scope (companyId) is required for report queries.',
    );
  }

  if (normalizedRequested && normalizedRequested !== userTenantId) {
    throw new ForbiddenException(
      `Cross-tenant report access is forbidden (requested tenant "${normalizedRequested}" does not match caller tenant).`,
    );
  }

  if (user.role === 'company_admin') {
    return {
      kind: 'tenant',
      tenantId: userTenantId,
      actorId: user.id,
      actorRole: user.role,
    };
  }

  return {
    kind: 'tenant',
    tenantId: userTenantId,
    actorId: user.id,
    actorRole: user.role,
    ownerId: user.id,
  };
}

/**
 * Validates that a non-null, properly formed `ReportScope` was supplied to a
 * report repository method. Prevents accidental unscoped queries.
 */
export function assertReportScope(
  scope: ReportScope | null | undefined,
): asserts scope is ReportScope {
  if (!scope) {
    throw new ForbiddenException(
      'A valid tenant or platform_admin report scope is required.',
    );
  }
  if (scope.kind === 'tenant') {
    if (!scope.tenantId || scope.tenantId.trim().length === 0) {
      throw new ForbiddenException(
        'Tenant report scope requires a non-empty tenantId.',
      );
    }
    return;
  }
  if (
    scope.kind === 'platform_admin' &&
    (scope.actorRole === 'admin' ||
      scope.actorRole === 'compliance_officer' ||
      scope.actorRole === 'system')
  ) {
    return;
  }
  throw new ForbiddenException('Invalid report scope.');
}

/**
 * Rejects any attempt by a tenant-scoped owner to query a different owner's
 * records, or any cross-tenant parameter mismatch.
 */
export function assertTargetWithinScope(
  scope: ReportScope,
  target: { tenantId?: string | null; ownerId?: string | null },
): void {
  assertReportScope(scope);
  if (scope.kind === 'platform_admin') {
    return;
  }
  if (target.tenantId && target.tenantId !== scope.tenantId) {
    throw new ForbiddenException(
      'Cross-tenant join or target tenant mismatch rejected.',
    );
  }
  if (scope.ownerId && target.ownerId && target.ownerId !== scope.ownerId) {
    throw new ForbiddenException(
      'Cross-account report query rejected for owner scope.',
    );
  }
}

/**
 * Applies mandatory tenant isolation predicates to a TypeORM `SelectQueryBuilder`
 * for cross-table report queries.
 *
 * When `scope.kind === 'tenant'`, every joined user/owner alias MUST match
 * `scope.tenantId`, and any conflicting tenant parameter already bound on the
 * query builder is rejected to prevent cross-tenant joins.
 */
export function applyTenantIsolation<T extends ObjectLiteral>(
  qb: SelectQueryBuilder<T>,
  scope: ReportScope,
  options: {
    /** SQL column expression identifying the tenant (e.g. `investor.company_id` or `u.company_id`). */
    tenantColumn: string;
    /** Optional additional joined table tenant columns that must also belong to the same tenant. */
    joinedTenantColumns?: string[];
    /** Optional owner column expression (e.g. `inv.investorId`) enforced when `scope.ownerId` is set. */
    ownerColumn?: string;
  },
): SelectQueryBuilder<T> {
  assertReportScope(scope);

  if (scope.kind === 'platform_admin') {
    return qb;
  }

  // Reject if a caller previously bound a conflicting tenant parameter.
  const existingParams =
    typeof qb.getParameters === 'function' ? qb.getParameters() : {};
  for (const [key, val] of Object.entries(existingParams)) {
    if (
      /tenant|company/i.test(key) &&
      typeof val === 'string' &&
      val.length > 0 &&
      val !== scope.tenantId
    ) {
      throw new ForbiddenException(
        `Cross-tenant query parameter "${key}" rejected at query level.`,
      );
    }
  }

  qb.andWhere(`${options.tenantColumn} = :reportTenantId`, {
    reportTenantId: scope.tenantId,
  });

  if (options.joinedTenantColumns) {
    for (const col of options.joinedTenantColumns) {
      qb.andWhere(`${col} = :reportTenantId`, {
        reportTenantId: scope.tenantId,
      });
    }
  }

  if (scope.ownerId && options.ownerColumn) {
    qb.andWhere(`${options.ownerColumn} = :reportOwnerId`, {
      reportOwnerId: scope.ownerId,
    });
  }

  return qb;
}

/**
 * Emits Prometheus query metrics and an optional structured audit log entry
 * identifying the report scope, tenant, actor, and execution outcome.
 */
export async function recordReportQueryTelemetry(
  event: ReportTelemetryEvent,
  auditService?: Pick<AuditService, 'logEvent'> | null,
): Promise<void> {
  const scopeKind = event.scope?.kind ?? 'anonymous';
  const tenantId =
    event.scope?.kind === 'tenant'
      ? event.scope.tenantId
      : event.scope?.kind === 'platform_admin'
        ? 'platform'
        : 'none';

  const counter = getOrCreateReportCounter();
  const histogram = getOrCreateReportHistogram();
  const labels = {
    report_type: event.reportType,
    scope_kind: scopeKind,
    tenant_id: tenantId,
    status: event.status,
  };

  counter.inc(labels);
  histogram.observe(labels, Math.max(0, event.durationMs));

  logger.log(
    JSON.stringify({
      event: 'report_query',
      reportType: event.reportType,
      scopeKind,
      tenantId,
      actorId: event.scope?.actorId ?? null,
      actorRole: event.scope?.actorRole ?? 'anonymous',
      durationMs: event.durationMs,
      rowCount: event.rowCount ?? null,
      status: event.status,
      reason: event.reason ?? null,
    }),
  );

  if (auditService) {
    await auditService.logEvent({
      actorId: event.scope?.actorId ?? null,
      actorRole: event.scope?.actorRole ?? 'anonymous',
      route: event.route ?? `REPORT:${event.reportType}`,
      statusCode: event.status === 'ok' ? 200 : 403,
      requestDetails: {
        reportType: event.reportType,
        scopeKind,
        tenantId,
        rowCount: event.rowCount ?? null,
        durationMs: event.durationMs,
        status: event.status,
        reason: event.reason ?? null,
      },
    });
  }
}

export function createSystemReportScope(): PlatformAdminReportScope {
  return {
    kind: 'platform_admin',
    tenantId: null,
    actorId: 'system-scheduler',
    actorRole: 'system',
  };
}
