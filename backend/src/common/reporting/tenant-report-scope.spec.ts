import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { register } from 'prom-client';
import {
  applyTenantIsolation,
  assertReportScope,
  assertTargetWithinScope,
  recordReportQueryTelemetry,
  resolveReportScope,
} from './tenant-report-scope';
import { ComplianceReportService } from '../../compliance/compliance-report.service';
jest.mock('../../audit/audit.interceptor', () => ({
  AuditInterceptor: class AuditInterceptor {},
}), { virtual: true });
jest.mock('../../compliance/accountable-audit-export.service', () => ({
  AccountableAuditExportService: class AccountableAuditExportService {},
}), { virtual: true });

import { ComplianceController } from '../../compliance/compliance.controller';

jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn().mockImplementation(() => ({
    send: jest.fn().mockResolvedValue({}),
  })),
  PutObjectCommand: jest.fn().mockImplementation((input) => input),
  GetObjectCommand: jest.fn().mockImplementation((input) => input),
}));

jest.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: jest.fn().mockResolvedValue('https://s3.example/signed-report'),
}));

function makeMockQueryBuilder(results: any[] = [], count = 0) {
  const params: Record<string, unknown> = {};
  const wheres: string[] = [];
  const qb: any = {
    where: jest.fn((expr: string, p?: Record<string, unknown>) => {
      wheres.push(expr);
      if (p) Object.assign(params, p);
      return qb;
    }),
    andWhere: jest.fn((expr: string, p?: Record<string, unknown>) => {
      wheres.push(expr);
      if (p) Object.assign(params, p);
      return qb;
    }),
    innerJoin: jest.fn().mockReturnThis(),
    innerJoinAndSelect: jest.fn().mockReturnThis(),
    leftJoinAndSelect: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    take: jest.fn().mockReturnThis(),
    getParameters: jest.fn(() => ({ ...params })),
    getMany: jest.fn().mockResolvedValue(results),
    getCount: jest.fn().mockResolvedValue(count),
    __wheres: wheres,
    __params: params,
  };
  return qb;
}

describe('Tenant Isolation in Cross-Table Report Queries (#1499)', () => {
  describe('resolveReportScope — owner, admin, and anonymous contexts', () => {
    it('rejects anonymous (missing user) context with UnauthorizedException', () => {
      expect(() => resolveReportScope(null)).toThrow(UnauthorizedException);
      expect(() => resolveReportScope(undefined)).toThrow(
        UnauthorizedException,
      );
      expect(() => resolveReportScope({})).toThrow(UnauthorizedException);
    });

    it('resolves owner (investor/farmer) to tenant + owner scope and rejects cross-tenant requests', () => {
      const owner = {
        id: 'investor-1',
        role: 'investor',
        companyId: 'tenant-a',
      };
      const scope = resolveReportScope(owner);
      expect(scope).toEqual({
        kind: 'tenant',
        tenantId: 'tenant-a',
        actorId: 'investor-1',
        actorRole: 'investor',
        ownerId: 'investor-1',
      });

      expect(() => resolveReportScope(owner, 'tenant-b')).toThrow(
        ForbiddenException,
      );
    });

    it('rejects owner or company_admin without a tenantId (companyId)', () => {
      expect(() =>
        resolveReportScope({
          id: 'cadmin-1',
          role: 'company_admin',
          companyId: null,
        }),
      ).toThrow(ForbiddenException);
    });

    it('locks company_admin to their own tenant and rejects cross-tenant requests', () => {
      const companyAdmin = {
        id: 'cadmin-1',
        role: 'company_admin',
        companyId: 'tenant-a',
      };
      expect(resolveReportScope(companyAdmin)).toEqual({
        kind: 'tenant',
        tenantId: 'tenant-a',
        actorId: 'cadmin-1',
        actorRole: 'company_admin',
      });
      expect(() => resolveReportScope(companyAdmin, 'tenant-b')).toThrow(
        ForbiddenException,
      );
    });

    it('allows platform admin to query platform-wide or filter to a specific tenant', () => {
      const admin = { id: 'admin-1', role: 'admin', companyId: null };
      expect(resolveReportScope(admin)).toEqual({
        kind: 'platform_admin',
        tenantId: null,
        actorId: 'admin-1',
        actorRole: 'admin',
      });
      expect(resolveReportScope(admin, 'tenant-b')).toEqual({
        kind: 'tenant',
        tenantId: 'tenant-b',
        actorId: 'admin-1',
        actorRole: 'admin',
      });
    });
  });

  describe('applyTenantIsolation — cross-tenant join prevention at query level', () => {
    it('enforces tenant and owner predicates across joined tables', () => {
      const qb = makeMockQueryBuilder();
      const scope = resolveReportScope({
        id: 'inv-user-1',
        role: 'investor',
        companyId: 'tenant-a',
      });

      applyTenantIsolation(qb, scope, {
        tenantColumn: 'investor.company_id',
        joinedTenantColumns: ['farmer.company_id'],
        ownerColumn: 'inv.investor_id',
      });

      expect(qb.__wheres).toContain('investor.company_id = :reportTenantId');
      expect(qb.__wheres).toContain('farmer.company_id = :reportTenantId');
      expect(qb.__wheres).toContain('inv.investor_id = :reportOwnerId');
      expect(qb.__params.reportTenantId).toBe('tenant-a');
      expect(qb.__params.reportOwnerId).toBe('inv-user-1');
    });

    it('rejects cross-tenant join parameter injection at query level', () => {
      const qb = makeMockQueryBuilder();
      qb.where('deal.company_id = :targetTenantId', {
        targetTenantId: 'tenant-b',
      });
      const scope = resolveReportScope({
        id: 'cadmin-1',
        role: 'company_admin',
        companyId: 'tenant-a',
      });

      expect(() =>
        applyTenantIsolation(qb, scope, {
          tenantColumn: 'investor.company_id',
        }),
      ).toThrow(ForbiddenException);
    });

    it('rejects null/missing scope in assertReportScope and cross-owner target in assertTargetWithinScope', () => {
      expect(() => assertReportScope(null)).toThrow(ForbiddenException);

      const ownerScope = resolveReportScope({
        id: 'owner-1',
        role: 'investor',
        companyId: 'tenant-a',
      });
      expect(() =>
        assertTargetWithinScope(ownerScope, {
          tenantId: 'tenant-a',
          ownerId: 'owner-2',
        }),
      ).toThrow(ForbiddenException);
      expect(() =>
        assertTargetWithinScope(ownerScope, {
          tenantId: 'tenant-b',
          ownerId: 'owner-1',
        }),
      ).toThrow(ForbiddenException);
    });
  });

  describe('ComplianceReportService & ComplianceController integration', () => {
    function buildComplianceStack() {
      const userQb = makeMockQueryBuilder([], 3);
      const invQb = makeMockQueryBuilder([
        { id: 'inv-1', amountUsd: '500', country: 'KE' },
      ]);
      const dealQb = makeMockQueryBuilder([
        { id: 'deal-1', totalValue: '500', esgScore: 80 },
      ]);
      const reportQb = makeMockQueryBuilder([
        {
          id: 'rep-1',
          reportType: 'monthly_aml_kyc',
          s3Key: 'compliance/tenant-a/monthly_aml_kyc/1.pdf',
          reportData: { tenantId: 'tenant-a', scopeKind: 'tenant' },
        },
      ]);
      const auditQb = makeMockQueryBuilder([], 1);

      const userRepo = { createQueryBuilder: jest.fn(() => userQb) };
      const investmentRepo = { createQueryBuilder: jest.fn(() => invQb) };
      const dealRepo = { createQueryBuilder: jest.fn(() => dealQb) };
      const reportRepo = {
        createQueryBuilder: jest.fn(() => reportQb),
        create: jest.fn((v) => v),
        save: jest.fn(async (v) => ({ id: 'rep-saved', ...v })),
      };
      const auditRepo = { createQueryBuilder: jest.fn(() => auditQb) };
      const auditService = { logEvent: jest.fn().mockResolvedValue(null) };
      const config = { get: jest.fn((_k: string, d?: unknown) => d ?? '') };
      const logger = {
        setContext: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
      };

      const service = new ComplianceReportService(
        userRepo as any,
        investmentRepo as any,
        dealRepo as any,
        reportRepo as any,
        auditRepo as any,
        config as any,
        logger as any,
        {} as any,
        auditService as any,
      );
      const controller = new ComplianceController(service, {} as any);

      return {
        service,
        controller,
        userQb,
        invQb,
        dealQb,
        reportQb,
        auditService,
      };
    }

    it('rejects anonymous calls to ComplianceController.listReports', async () => {
      const { controller } = buildComplianceStack();
      await expect(controller.listReports({})).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('scopes ComplianceController.generateQuarterly to company_admin tenant and logs audit + metrics', async () => {
      const { controller, invQb, dealQb, auditService } =
        buildComplianceStack();

      const report = await controller.generateQuarterly(
        {
          user: {
            id: 'cadmin-1',
            role: 'company_admin',
            companyId: 'tenant-a',
          },
        },
        { start: '2026-01-01', end: '2026-04-01' },
      );

      expect(invQb.__wheres).toContain('investor.company_id = :reportTenantId');
      expect(invQb.__params.reportTenantId).toBe('tenant-a');
      expect(dealQb.__wheres).toContain('farmer.company_id = :reportTenantId');
      expect(dealQb.__params.reportTenantId).toBe('tenant-a');
      expect(report.reportData).toMatchObject({
        scopeKind: 'tenant',
        tenantId: 'tenant-a',
      });
      expect(auditService.logEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          actorId: 'cadmin-1',
          actorRole: 'company_admin',
          statusCode: 200,
          requestDetails: expect.objectContaining({
            reportType: 'compliance_quarterly_transaction',
            scopeKind: 'tenant',
            tenantId: 'tenant-a',
          }),
        }),
      );

      const metricsText = await register.metrics();
      expect(metricsText).toContain('agrifund_report_queries_total');
      expect(metricsText).toContain('tenant_id="tenant-a"');
    });

    it('rejects company_admin requesting another tenant report', async () => {
      const { controller } = buildComplianceStack();
      await expect(
        controller.listReports(
          {
            user: {
              id: 'cadmin-1',
              role: 'company_admin',
              companyId: 'tenant-a',
            },
          },
          undefined,
          'tenant-b',
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it('allows platform admin to list all platform reports without tenant restriction', async () => {
      const { controller, reportQb, auditService } = buildComplianceStack();
      const rows = await controller.listReports({
        user: { id: 'admin-1', role: 'admin', companyId: null },
      });

      expect(rows).toHaveLength(1);
      expect(reportQb.__wheres).not.toContain(
        "report.report_data->>'tenantId' = :reportTenantId",
      );
      expect(auditService.logEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          requestDetails: expect.objectContaining({
            scopeKind: 'platform_admin',
            tenantId: 'platform',
          }),
        }),
      );
    });

    it('records rejected telemetry when report repository is called without scope', async () => {
      const auditService = { logEvent: jest.fn().mockResolvedValue(null) };
      await recordReportQueryTelemetry(
        {
          reportType: 'tax_report',
          scope: null,
          durationMs: 2,
          status: 'rejected',
          reason: 'Missing scope',
        },
        auditService,
      );
      expect(auditService.logEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 403,
          requestDetails: expect.objectContaining({
            scopeKind: 'anonymous',
            status: 'rejected',
          }),
        }),
      );
    });
  });
});
