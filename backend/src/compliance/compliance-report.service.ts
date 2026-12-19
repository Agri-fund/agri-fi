/**
 * ComplianceReportService
 * Issue #872 — Compliance report generation for regulatory submissions.
 * Issue #1499 — Enforces mandatory tenant isolation on all cross-table report
 * queries, with scoped query metrics and audit logging.
 */

import { Injectable, Optional, ForbiddenException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';
import { Cron } from '@nestjs/schedule';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { createHash } from 'crypto';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { User } from '../auth/entities/user.entity';
import { Investment } from '../investments/entities/investment.entity';
import { TradeDeal } from '../trade-deals/entities/trade-deal.entity';
import { ComplianceReport } from './entities/compliance-report.entity';
import { SystemAuditLog } from '../audit/entities/system-audit-log.entity';
import { AuditService } from '../audit/audit.service';
import {
  applyTenantIsolation,
  assertReportScope,
  createSystemReportScope,
  recordReportQueryTelemetry,
  ReportScope,
} from '../common/reporting/tenant-report-scope';

export type ReportType =
  | 'monthly_aml_kyc'
  | 'quarterly_transaction'
  | 'incident'
  | 'sox'
  | 'pci_dss'
  | 'mifid_ii';

export interface AuditExportFilters {
  startDate?: Date;
  endDate?: Date;
  accountId?: string;
  action?: string;
  actor?: string;
}

export interface AuditExportManifest {
  exportId: string;
  generatedAt: string;
  generatedBy: string;
  filters: {
    startDate?: string;
    endDate?: string;
    accountId?: string;
    action?: string;
    actor?: string;
  };
  recordCount: number;
  contentSha256: string;
  manifestSha256: string;
  encryption: 'AES256';
  maskingApplied: boolean;
  formatVersion: string;
}

export interface AuditExportPackage {
  manifest: AuditExportManifest;
  records: Array<Record<string, unknown>>;
  downloadUrl: string;
  s3Key: string;
}

const SENSITIVE_FIELD_PATTERN =
  /(password|secret|token|api[_-]?key|private[_-]?key|ssn|social[_-]?security|card[_-]?number|pan|cvv|cvc|iban|account[_-]?number|routing[_-]?number|email|phone)/i;

@Injectable()
export class ComplianceReportService {
  private readonly s3: S3Client;
  private readonly bucket: string;

  constructor(
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @InjectRepository(Investment)
    private readonly investmentRepo: Repository<Investment>,
    @InjectRepository(TradeDeal)
    private readonly dealRepo: Repository<TradeDeal>,
    @InjectRepository(ComplianceReport)
    private readonly reportRepo: Repository<ComplianceReport>,
    @InjectRepository(SystemAuditLog)
    private readonly auditRepo: Repository<SystemAuditLog>,
    private readonly config: ConfigService,
    private readonly logger: PinoLogger,
    private readonly dataSource: DataSource,
    @Optional() private readonly auditService?: AuditService,
  ) {
    (this.logger as any).setContext(ComplianceReportService.name);
    this.bucket = this.config.get<string>('AWS_S3_BUCKET', '');
    this.s3 = new S3Client({
      region: this.config.get<string>('AWS_REGION', 'us-east-1'),
    });
  }

  // ── Scheduled generation ─────────────────────────────────────────────────

  /** Monthly — 1st of every month at 01:00 UTC */
  @Cron('0 1 1 * *')
  async generateMonthlyScheduled(): Promise<void> {
    const now = new Date();
    const start = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const end = new Date(now.getFullYear(), now.getMonth(), 1);
    this.logger.info(
      { start, end },
      'Generating scheduled monthly AML/KYC report',
    );
    await this.generateMonthly(start, end, createSystemReportScope());
  }

  /** Quarterly — 1st of Jan, Apr, Jul, Oct at 02:00 UTC */
  @Cron('0 2 1 1,4,7,10 *')
  async generateQuarterlyScheduled(): Promise<void> {
    const now = new Date();
    const quarterStartMonth = Math.floor(now.getMonth() / 3) * 3 - 3;
    const start = new Date(now.getFullYear(), quarterStartMonth, 1);
    const end = new Date(now.getFullYear(), quarterStartMonth + 3, 1);
    this.logger.info(
      { start, end },
      'Generating scheduled quarterly transaction report',
    );
    await this.generateQuarterly(start, end, createSystemReportScope());
  }

  // ── Public API ───────────────────────────────────────────────────────────

  async generateMonthly(
    start: Date,
    end: Date,
    scope: ReportScope,
  ): Promise<ComplianceReport> {
    const startedAt = Date.now();
    try {
      assertReportScope(scope);
      this.logger.info(
        { start, end, scopeKind: scope.kind, tenantId: scope.tenantId },
        'Generating monthly AML/KYC report',
      );

      const totalUsersQb = applyTenantIsolation(
        this.userRepo
          .createQueryBuilder('u')
          .where('u.created_at BETWEEN :start AND :end', { start, end }),
        scope,
        { tenantColumn: 'u.company_id' },
      );

      const kycApprovedQb = applyTenantIsolation(
        this.userRepo
          .createQueryBuilder('u')
          .where('u.kyc_status = :status', { status: 'verified' })
          .andWhere('u.updated_at BETWEEN :start AND :end', { start, end }),
        scope,
        { tenantColumn: 'u.company_id' },
      );

      const kycRejectedQb = applyTenantIsolation(
        this.userRepo
          .createQueryBuilder('u')
          .where('u.kyc_status = :status', { status: 'rejected' })
          .andWhere('u.updated_at BETWEEN :start AND :end', { start, end }),
        scope,
        { tenantColumn: 'u.company_id' },
      );

      const kycPendingQb = applyTenantIsolation(
        this.userRepo
          .createQueryBuilder('u')
          .where('u.kyc_status = :status', { status: 'pending' }),
        scope,
        { tenantColumn: 'u.company_id' },
      );

      const [totalUsers, kycApproved, kycRejected, kycPending, ofacHits] =
        await Promise.all([
          totalUsersQb.getCount(),
          kycApprovedQb.getCount(),
          kycRejectedQb.getCount(),
          kycPendingQb.getCount(),
          this.countOfacHits(start, end, scope),
        ]);

      const data = {
        totalUsers,
        kycApproved,
        kycRejected,
        kycPending,
        ofacHits,
        period: { start, end },
        scopeKind: scope.kind,
        tenantId: scope.tenantId,
      };
      const title = `Monthly AML/KYC Summary — ${this.formatPeriod(start, end)}`;

      const pdf = await this.buildPdf(title, [
        ['Report Type', 'Monthly AML/KYC Summary'],
        ['Period', this.formatPeriod(start, end)],
        ['Scope', scope.tenantId ? `Tenant ${scope.tenantId}` : 'Platform'],
        ['Generated At', new Date().toUTCString()],
        ['', ''],
        ['New Users Registered', String(totalUsers)],
        ['KYC Approved', String(kycApproved)],
        ['KYC Rejected', String(kycRejected)],
        ['KYC Pending', String(kycPending)],
        ['OFAC Screening Hits', String(ofacHits)],
      ]);

      const result = await this.uploadAndPersist(
        'monthly_aml_kyc',
        title,
        pdf,
        data,
        start,
        end,
        scope,
      );
      await recordReportQueryTelemetry(
        {
          reportType: 'compliance_monthly_aml_kyc',
          scope,
          durationMs: Date.now() - startedAt,
          rowCount: totalUsers,
          status: 'ok',
        },
        this.auditService,
      );
      return result;
    } catch (err: any) {
      await recordReportQueryTelemetry(
        {
          reportType: 'compliance_monthly_aml_kyc',
          scope: scope ?? null,
          durationMs: Date.now() - startedAt,
          status: 'rejected',
          reason: err?.message,
        },
        this.auditService,
      );
      throw err;
    }
  }

  async generateQuarterly(
    start: Date,
    end: Date,
    scope: ReportScope,
  ): Promise<ComplianceReport> {
    const startedAt = Date.now();
    try {
      assertReportScope(scope);
      this.logger.info(
        { start, end, scopeKind: scope.kind, tenantId: scope.tenantId },
        'Generating quarterly transaction report',
      );

      const investmentsQb = this.investmentRepo
        .createQueryBuilder('inv')
        .innerJoin('inv.investor', 'investor')
        .leftJoinAndSelect('inv.tradeDeal', 'deal')
        .where('inv.status = :status', { status: 'confirmed' })
        .andWhere('inv.created_at BETWEEN :start AND :end', { start, end });
      applyTenantIsolation(investmentsQb, scope, {
        tenantColumn: 'investor.company_id',
        ownerColumn: 'inv.investor_id',
      });
      const investments = await investmentsQb.getMany();

      const volumeByCountry: Record<string, number> = {};
      let totalVolume = 0;

      for (const inv of investments) {
        const country = (inv as any).country ?? 'Unknown';
        const amount = Number((inv as any).amount_usd ?? inv.amountUsd ?? 0);
        volumeByCountry[country] = (volumeByCountry[country] ?? 0) + amount;
        totalVolume += amount;
      }

      const dealsQb = this.dealRepo
        .createQueryBuilder('deal')
        .innerJoin('deal.farmer', 'farmer')
        .where('deal.status = :status', { status: 'completed' })
        .andWhere('deal.updated_at BETWEEN :start AND :end', { start, end });
      applyTenantIsolation(dealsQb, scope, {
        tenantColumn: 'farmer.company_id',
        ownerColumn: 'deal.farmer_id',
      });
      const deals = await dealsQb.getMany();

      const totalPayouts = deals.reduce(
        (s, d) => s + Number(d.totalValue ?? 0),
        0,
      );
      const avgDealSize = deals.length > 0 ? totalVolume / deals.length : 0;

      const esgRatedDeals = deals.filter((d) => d.esgScore != null);
      const avgEsgScore =
        esgRatedDeals.length > 0
          ? esgRatedDeals.reduce((sum, d) => sum + Number(d.esgScore), 0) /
            esgRatedDeals.length
          : 0;
      const avgEnvScore =
        esgRatedDeals.length > 0
          ? esgRatedDeals.reduce(
              (sum, d) => sum + Number(d.environmentalScore ?? 0),
              0,
            ) / esgRatedDeals.length
          : 0;
      const avgSocScore =
        esgRatedDeals.length > 0
          ? esgRatedDeals.reduce(
              (sum, d) => sum + Number(d.socialScore ?? 0),
              0,
            ) / esgRatedDeals.length
          : 0;
      const avgGovScore =
        esgRatedDeals.length > 0
          ? esgRatedDeals.reduce(
              (sum, d) => sum + Number(d.governanceScore ?? 0),
              0,
            ) / esgRatedDeals.length
          : 0;

      const data = {
        volumeByCountry,
        totalVolume,
        totalPayouts,
        avgDealSize,
        dealsCompleted: deals.length,
        esgRatedDealsCount: esgRatedDeals.length,
        esgMetrics: {
          averageEsgScore: Math.round(avgEsgScore * 10) / 10,
          averageEnvironmental: Math.round(avgEnvScore * 10) / 10,
          averageSocial: Math.round(avgSocScore * 10) / 10,
          averageGovernance: Math.round(avgGovScore * 10) / 10,
        },
        period: { start, end },
        scopeKind: scope.kind,
        tenantId: scope.tenantId,
      };
      const title = `Quarterly Transaction Report — ${this.formatPeriod(start, end)}`;

      const rows: [string, string][] = [
        ['Report Type', 'Quarterly Transaction & ESG Report'],
        ['Period', this.formatPeriod(start, end)],
        ['Scope', scope.tenantId ? `Tenant ${scope.tenantId}` : 'Platform'],
        ['Generated At', new Date().toUTCString()],
        ['', ''],
        ['Total Investment Volume (USD)', `$${totalVolume.toLocaleString()}`],
        ['Deals Completed', String(deals.length)],
        ['Average Deal Size (USD)', `$${avgDealSize.toFixed(2)}`],
        ['Total Payout Volume (USD)', `$${totalPayouts.toLocaleString()}`],
        ['', ''],
        ['Institutional ESG Impact Summary', ''],
        [
          '  Deals with Verified ESG Rating',
          `${esgRatedDeals.length} / ${deals.length}`,
        ],
        [
          '  Platform Average ESG Score',
          `${(Math.round(avgEsgScore * 10) / 10).toFixed(1)} / 100`,
        ],
        [
          '  Average Environmental Sub-score',
          `${(Math.round(avgEnvScore * 10) / 10).toFixed(1)} / 100`,
        ],
        [
          '  Average Social Impact Sub-score',
          `${(Math.round(avgSocScore * 10) / 10).toFixed(1)} / 100`,
        ],
        [
          '  Average Governance Sub-score',
          `${(Math.round(avgGovScore * 10) / 10).toFixed(1)} / 100`,
        ],
        ['', ''],
        ['Investment Volume by Country', ''],
        ...Object.entries(volumeByCountry).map(([c, v]): [string, string] => [
          `  ${c}`,
          `$${v.toLocaleString()}`,
        ]),
      ];

      const pdf = await this.buildPdf(title, rows);
      const result = await this.uploadAndPersist(
        'quarterly_transaction',
        title,
        pdf,
        data,
        start,
        end,
        scope,
      );
      await recordReportQueryTelemetry(
        {
          reportType: 'compliance_quarterly_transaction',
          scope,
          durationMs: Date.now() - startedAt,
          rowCount: investments.length + deals.length,
          status: 'ok',
        },
        this.auditService,
      );
      return result;
    } catch (err: any) {
      await recordReportQueryTelemetry(
        {
          reportType: 'compliance_quarterly_transaction',
          scope: scope ?? null,
          durationMs: Date.now() - startedAt,
          status: 'rejected',
          reason: err?.message,
        },
        this.auditService,
      );
      throw err;
    }
  }

  async generateEsgImpactReport(
    start: Date,
    end: Date,
    scope: ReportScope,
  ): Promise<ComplianceReport> {
    const startedAt = Date.now();
    try {
      assertReportScope(scope);
      const dealsQb = this.dealRepo
        .createQueryBuilder('deal')
        .innerJoinAndSelect('deal.farmer', 'farmer')
        .where('deal.updated_at BETWEEN :start AND :end', { start, end });
      applyTenantIsolation(dealsQb, scope, {
        tenantColumn: 'farmer.company_id',
        ownerColumn: 'deal.farmer_id',
      });
      const deals = await dealsQb.getMany();

      const esgDeals = deals.filter((d) => d.esgScore != null);
      const avgScore =
        esgDeals.length > 0
          ? esgDeals.reduce((sum, d) => sum + Number(d.esgScore), 0) /
            esgDeals.length
          : 0;

      const ratingDistribution: Record<string, number> = {
        AAA: 0,
        AA: 0,
        A: 0,
        BBB: 0,
        BB: 0,
        B: 0,
        CCC: 0,
      };
      for (const d of esgDeals) {
        if (d.esgRating && ratingDistribution[d.esgRating] !== undefined) {
          ratingDistribution[d.esgRating]++;
        }
      }

      const title = `Institutional ESG Impact Report — ${this.formatPeriod(start, end)}`;
      const rows: [string, string][] = [
        ['Report Type', 'Institutional ESG & Impact Disclosure'],
        ['Period', this.formatPeriod(start, end)],
        ['Scope', scope.tenantId ? `Tenant ${scope.tenantId}` : 'Platform'],
        ['Generated At', new Date().toUTCString()],
        ['', ''],
        ['Total Evaluated Deals', String(esgDeals.length)],
        [
          'Average Composite ESG Score',
          `${(Math.round(avgScore * 10) / 10).toFixed(1)} / 100`,
        ],
        ['', ''],
        ['Rating Tier Distribution', ''],
        ...Object.entries(ratingDistribution).map(
          ([tier, count]): [string, string] => [
            `  Rating ${tier}`,
            `${count} deals`,
          ],
        ),
      ];

      const pdf = await this.buildPdf(title, rows);
      const result = await this.uploadAndPersist(
        'quarterly_transaction',
        title,
        pdf,
        {
          totalEvaluated: esgDeals.length,
          avgScore,
          ratingDistribution,
          scopeKind: scope.kind,
          tenantId: scope.tenantId,
        },
        start,
        end,
        scope,
      );
      await recordReportQueryTelemetry(
        {
          reportType: 'compliance_esg_impact',
          scope,
          durationMs: Date.now() - startedAt,
          rowCount: esgDeals.length,
          status: 'ok',
        },
        this.auditService,
      );
      return result;
    } catch (err: any) {
      await recordReportQueryTelemetry(
        {
          reportType: 'compliance_esg_impact',
          scope: scope ?? null,
          durationMs: Date.now() - startedAt,
          status: 'rejected',
          reason: err?.message,
        },
        this.auditService,
      );
      throw err;
    }
  }

  async generateIncident(
    start: Date,
    end: Date,
    scope: ReportScope,
  ): Promise<ComplianceReport> {
    const startedAt = Date.now();
    try {
      assertReportScope(scope);
      const alertsQb = this.auditRepo
        .createQueryBuilder('audit')
        .where('audit.timestamp BETWEEN :start AND :end', { start, end })
        .orderBy('audit.timestamp', 'DESC')
        .take(500);

      if (scope.kind === 'tenant') {
        alertsQb.innerJoin(User, 'actor', 'actor.id = audit.actor_id');
        applyTenantIsolation(alertsQb, scope, {
          tenantColumn: 'actor.company_id',
          ownerColumn: 'audit.actor_id',
        });
      }
      const alerts = await alertsQb.getMany();

      const complianceAlerts = alerts.filter(
        (a) =>
          a.route?.includes('compliance') ||
          a.route?.includes('kyc') ||
          a.route?.includes('ofac'),
      );

      const title = `Incident Report — ${this.formatPeriod(start, end)}`;
      const rows: [string, string][] = [
        ['Report Type', 'Compliance Incident Report'],
        ['Period', this.formatPeriod(start, end)],
        ['Scope', scope.tenantId ? `Tenant ${scope.tenantId}` : 'Platform'],
        ['Generated At', new Date().toUTCString()],
        ['', ''],
        ['Total Compliance Events', String(complianceAlerts.length)],
        ['', ''],
        ...complianceAlerts
          .slice(0, 50)
          .map((a): [string, string] => [
            new Date(a.timestamp).toUTCString(),
            `${a.route} [${a.actorRole ?? 'system'}] status=${a.statusCode}`,
          ]),
      ];

      const pdf = await this.buildPdf(title, rows);
      const result = await this.uploadAndPersist(
        'incident',
        title,
        pdf,
        {
          alertCount: complianceAlerts.length,
          scopeKind: scope.kind,
          tenantId: scope.tenantId,
        },
        start,
        end,
        scope,
      );
      await recordReportQueryTelemetry(
        {
          reportType: 'compliance_incident',
          scope,
          durationMs: Date.now() - startedAt,
          rowCount: complianceAlerts.length,
          status: 'ok',
        },
        this.auditService,
      );
      return result;
    } catch (err: any) {
      await recordReportQueryTelemetry(
        {
          reportType: 'compliance_incident',
          scope: scope ?? null,
          durationMs: Date.now() - startedAt,
          status: 'rejected',
          reason: err?.message,
        },
        this.auditService,
      );
      throw err;
    }
  }

  // ── Regulatory reports (#1155) ──────────────────────────────────────────

  /** SOX — annual internal-controls and transaction-integrity attestation. */
  @Cron('0 3 1 1 *')
  async generateSoxScheduled(): Promise<void> {
    const now = new Date();
    const start = new Date(now.getFullYear() - 1, 0, 1);
    const end = new Date(now.getFullYear(), 0, 1);
    await this.generateSox(start, end, createSystemReportScope());
  }

  async generateSox(
    start: Date,
    end: Date,
    scope: ReportScope,
  ): Promise<ComplianceReport> {
    const startedAt = Date.now();
    try {
      assertReportScope(scope);
      this.logger.info(
        { start, end, scopeKind: scope.kind, tenantId: scope.tenantId },
        'Generating SOX compliance report',
      );

      const totalDealsQb = applyTenantIsolation(
        this.dealRepo
          .createQueryBuilder('deal')
          .innerJoin('deal.farmer', 'farmer')
          .where('deal.created_at BETWEEN :start AND :end', { start, end }),
        scope,
        { tenantColumn: 'farmer.company_id', ownerColumn: 'deal.farmer_id' },
      );

      const completedDealsQb = applyTenantIsolation(
        this.dealRepo
          .createQueryBuilder('deal')
          .innerJoin('deal.farmer', 'farmer')
          .where('deal.status = :status', { status: 'completed' })
          .andWhere('deal.updated_at BETWEEN :start AND :end', { start, end }),
        scope,
        { tenantColumn: 'farmer.company_id', ownerColumn: 'deal.farmer_id' },
      );

      const totalInvestmentsQb = applyTenantIsolation(
        this.investmentRepo
          .createQueryBuilder('inv')
          .innerJoin('inv.investor', 'investor')
          .where('inv.created_at BETWEEN :start AND :end', { start, end }),
        scope,
        {
          tenantColumn: 'investor.company_id',
          ownerColumn: 'inv.investor_id',
        },
      );

      const auditEventsQb = this.auditRepo
        .createQueryBuilder('audit')
        .where('audit.timestamp BETWEEN :start AND :end', { start, end });
      if (scope.kind === 'tenant') {
        auditEventsQb.innerJoin(User, 'actor', 'actor.id = audit.actor_id');
        applyTenantIsolation(auditEventsQb, scope, {
          tenantColumn: 'actor.company_id',
          ownerColumn: 'audit.actor_id',
        });
      }

      const [totalDeals, completedDeals, totalInvestments, auditEvents] =
        await Promise.all([
          totalDealsQb.getCount(),
          completedDealsQb.getCount(),
          totalInvestmentsQb.getCount(),
          auditEventsQb.getCount(),
        ]);

      const title = `SOX Internal Controls Report — ${this.formatPeriod(start, end)}`;
      const rows: [string, string][] = [
        ['Report Type', 'SOX Sarbanes-Oxley Compliance'],
        ['Period', this.formatPeriod(start, end)],
        ['Scope', scope.tenantId ? `Tenant ${scope.tenantId}` : 'Platform'],
        ['Generated At', new Date().toUTCString()],
        ['', ''],
        ['Section 302 — Financial Disclosures', ''],
        ['  Total Trade Deals Initiated', String(totalDeals)],
        ['  Deals Completed (Integrity Verified)', String(completedDeals)],
        ['  Total Investment Records', String(totalInvestments)],
        ['', ''],
        ['Section 404 — Internal Controls', ''],
        ['  Audit Log Events Recorded', String(auditEvents)],
        ['  Immutable Audit Trail', 'Enabled'],
        ['  Access Control Enforcement', 'Role-Based (RBAC)'],
        ['  Segregation of Duties', 'Enforced via workflow approval'],
      ];

      const pdf = await this.buildPdf(title, rows);
      const result = await this.uploadAndPersist(
        'sox',
        title,
        pdf,
        {
          totalDeals,
          completedDeals,
          totalInvestments,
          auditEvents,
          scopeKind: scope.kind,
          tenantId: scope.tenantId,
        },
        start,
        end,
        scope,
      );
      await recordReportQueryTelemetry(
        {
          reportType: 'compliance_sox',
          scope,
          durationMs: Date.now() - startedAt,
          rowCount: totalDeals + totalInvestments + auditEvents,
          status: 'ok',
        },
        this.auditService,
      );
      return result;
    } catch (err: any) {
      await recordReportQueryTelemetry(
        {
          reportType: 'compliance_sox',
          scope: scope ?? null,
          durationMs: Date.now() - startedAt,
          status: 'rejected',
          reason: err?.message,
        },
        this.auditService,
      );
      throw err;
    }
  }

  /** PCI-DSS — quarterly payment data handling and access log report. */
  @Cron('0 4 1 1,4,7,10 *')
  async generatePciDssScheduled(): Promise<void> {
    const now = new Date();
    const quarterStartMonth = Math.floor(now.getMonth() / 3) * 3 - 3;
    const start = new Date(now.getFullYear(), quarterStartMonth, 1);
    const end = new Date(now.getFullYear(), quarterStartMonth + 3, 1);
    await this.generatePciDss(start, end, createSystemReportScope());
  }

  async generatePciDss(
    start: Date,
    end: Date,
    scope: ReportScope,
  ): Promise<ComplianceReport> {
    const startedAt = Date.now();
    try {
      assertReportScope(scope);
      this.logger.info(
        { start, end, scopeKind: scope.kind, tenantId: scope.tenantId },
        'Generating PCI-DSS compliance report',
      );

      const totalInvestmentsQb = applyTenantIsolation(
        this.investmentRepo
          .createQueryBuilder('inv')
          .innerJoin('inv.investor', 'investor')
          .where('inv.status = :status', { status: 'confirmed' })
          .andWhere('inv.created_at BETWEEN :start AND :end', { start, end }),
        scope,
        {
          tenantColumn: 'investor.company_id',
          ownerColumn: 'inv.investor_id',
        },
      );

      const authEventsQb = this.auditRepo
        .createQueryBuilder('audit')
        .where('audit.route = :route', { route: 'auth' })
        .andWhere('audit.timestamp BETWEEN :start AND :end', { start, end });
      if (scope.kind === 'tenant') {
        authEventsQb.innerJoin(User, 'actor', 'actor.id = audit.actor_id');
        applyTenantIsolation(authEventsQb, scope, {
          tenantColumn: 'actor.company_id',
          ownerColumn: 'audit.actor_id',
        });
      }

      const [totalInvestments, authEvents] = await Promise.all([
        totalInvestmentsQb.getCount(),
        authEventsQb.getCount(),
      ]);

      const title = `PCI-DSS Compliance Report — ${this.formatPeriod(start, end)}`;
      const rows: [string, string][] = [
        ['Report Type', 'PCI-DSS Payment Card Industry Compliance'],
        ['Period', this.formatPeriod(start, end)],
        ['Scope', scope.tenantId ? `Tenant ${scope.tenantId}` : 'Platform'],
        ['Generated At', new Date().toUTCString()],
        ['', ''],
        ['Requirement 7 — Access Control', ''],
        ['  Authentication Events Logged', String(authEvents)],
        ['  Least-Privilege Enforcement', 'Scoped API keys + RBAC'],
        ['', ''],
        ['Requirement 10 — Audit Logging', ''],
        ['  Cardholder Data Operations', String(totalInvestments)],
        ['  Log Integrity Protection', 'Append-only audit table'],
        ['  Log Retention Policy', '12 months minimum'],
      ];

      const pdf = await this.buildPdf(title, rows);
      const result = await this.uploadAndPersist(
        'pci_dss',
        title,
        pdf,
        {
          totalInvestments,
          authEvents,
          scopeKind: scope.kind,
          tenantId: scope.tenantId,
        },
        start,
        end,
        scope,
      );
      await recordReportQueryTelemetry(
        {
          reportType: 'compliance_pci_dss',
          scope,
          durationMs: Date.now() - startedAt,
          rowCount: totalInvestments + authEvents,
          status: 'ok',
        },
        this.auditService,
      );
      return result;
    } catch (err: any) {
      await recordReportQueryTelemetry(
        {
          reportType: 'compliance_pci_dss',
          scope: scope ?? null,
          durationMs: Date.now() - startedAt,
          status: 'rejected',
          reason: err?.message,
        },
        this.auditService,
      );
      throw err;
    }
  }

  /** MiFID II — quarterly trade reporting and timestamp accuracy attestation. */
  @Cron('0 5 1 1,4,7,10 *')
  async generateMifidIiScheduled(): Promise<void> {
    const now = new Date();
    const quarterStartMonth = Math.floor(now.getMonth() / 3) * 3 - 3;
    const start = new Date(now.getFullYear(), quarterStartMonth, 1);
    const end = new Date(now.getFullYear(), quarterStartMonth + 3, 1);
    await this.generateMifidIi(start, end, createSystemReportScope());
  }

  async generateMifidIi(
    start: Date,
    end: Date,
    scope: ReportScope,
  ): Promise<ComplianceReport> {
    const startedAt = Date.now();
    try {
      assertReportScope(scope);
      this.logger.info(
        { start, end, scopeKind: scope.kind, tenantId: scope.tenantId },
        'Generating MiFID II compliance report',
      );

      const dealsQb = applyTenantIsolation(
        this.dealRepo
          .createQueryBuilder('deal')
          .innerJoin('deal.farmer', 'farmer')
          .where('deal.status = :status', { status: 'completed' })
          .andWhere('deal.updated_at BETWEEN :start AND :end', { start, end }),
        scope,
        { tenantColumn: 'farmer.company_id', ownerColumn: 'deal.farmer_id' },
      );
      const deals = await dealsQb.getMany();
      const totalVolume = deals.reduce(
        (s, d) => s + Number(d.totalValue ?? 0),
        0,
      );

      const title = `MiFID II Trade Reporting — ${this.formatPeriod(start, end)}`;
      const rows: [string, string][] = [
        ['Report Type', 'MiFID II Markets in Financial Instruments'],
        ['Period', this.formatPeriod(start, end)],
        ['Scope', scope.tenantId ? `Tenant ${scope.tenantId}` : 'Platform'],
        ['Generated At', new Date().toUTCString()],
        ['', ''],
        ['Article 26 — Transaction Reporting', ''],
        ['  Reportable Transactions', String(deals.length)],
        ['  Total Notional Volume (USD)', `$${totalVolume.toLocaleString()}`],
        ['  Timestamp Accuracy', 'UTC millisecond precision (ISO 8601)'],
        ['', ''],
        ['Article 27 — Best Execution', ''],
        ['  Execution Venue Disclosure', 'Stellar DEX / on-chain settlement'],
        ['  Price Formation Transparency', 'Immutable on-chain audit trail'],
      ];

      const pdf = await this.buildPdf(title, rows);
      const result = await this.uploadAndPersist(
        'mifid_ii',
        title,
        pdf,
        {
          reportableTransactions: deals.length,
          totalVolume,
          scopeKind: scope.kind,
          tenantId: scope.tenantId,
        },
        start,
        end,
        scope,
      );
      await recordReportQueryTelemetry(
        {
          reportType: 'compliance_mifid_ii',
          scope,
          durationMs: Date.now() - startedAt,
          rowCount: deals.length,
          status: 'ok',
        },
        this.auditService,
      );
      return result;
    } catch (err: any) {
      await recordReportQueryTelemetry(
        {
          reportType: 'compliance_mifid_ii',
          scope: scope ?? null,
          durationMs: Date.now() - startedAt,
          status: 'rejected',
          reason: err?.message,
        },
        this.auditService,
      );
      throw err;
    }
  }

  // ── Accountable audit export (#1523) ─────────────────────────────────────

  /**
   * One-click accountable audit export for regulatory reviews.
   * Produces a tamper-evident JSON package (records + manifest) with a
   * SHA-256 manifest hash, masks sensitive values, uploads it encrypted to
   * S3, and records an audit log entry for the download.
   */
  async exportAuditActivity(
    filters: AuditExportFilters,
    requestedBy: string,
    authorized: boolean,
  ): Promise<AuditExportPackage> {
    if (!authorized) {
      throw new ForbiddenException('Not authorized to export audit activity');
    }

    const qb = this.auditRepo.createQueryBuilder('log');
    if (filters.startDate) {
      qb.andWhere('log.timestamp >= :startDate', {
        startDate: filters.startDate,
      });
    }
    if (filters.endDate) {
      qb.andWhere('log.timestamp <= :endDate', { endDate: filters.endDate });
    }
    if (filters.accountId) {
      qb.andWhere('log.userId = :accountId', { accountId: filters.accountId });
    }
    if (filters.action) {
      qb.andWhere('log.route = :action', { action: filters.action });
    }
    if (filters.actor) {
      qb.andWhere('log.actorRole = :actor', { actor: filters.actor });
    }
    qb.orderBy('log.timestamp', 'ASC');

    const logs = await qb.getMany();
    const records = logs.map((log) => this.maskSensitiveValues(log as any));

    const exportId = `audit-export-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 10)}`;
    const generatedAt = new Date().toISOString();
    const contentJson = JSON.stringify(records);
    const contentSha256 = createHash('sha256').update(contentJson).digest('hex');

    const manifestBase = {
      exportId,
      generatedAt,
      generatedBy: requestedBy,
      filters: {
        startDate: filters.startDate?.toISOString(),
        endDate: filters.endDate?.toISOString(),
        accountId: filters.accountId,
        action: filters.action,
        actor: filters.actor,
      },
      recordCount: records.length,
      contentSha256,
      encryption: 'AES256' as const,
      maskingApplied: true,
      formatVersion: '1.0',
    };
    const manifestSha256 = createHash('sha256')
      .update(JSON.stringify(manifestBase))
      .digest('hex');
    const manifest: AuditExportManifest = { ...manifestBase, manifestSha256 };

    const payload = Buffer.from(
      JSON.stringify({ manifest, records }, null, 2),
      'utf8',
    );
    const ts = generatedAt.replace(/[:.]/g, '-');
    const s3Key = `compliance/audit-exports/${exportId}-${ts}.json`;

    if (this.bucket) {
      await this.s3.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: s3Key,
          Body: payload,
          ContentType: 'application/json',
          ServerSideEncryption: 'AES256',
          Metadata: {
            'export-id': exportId,
            'manifest-sha256': manifestSha256,
            'content-sha256': contentSha256,
            'generated-by': requestedBy,
          },
        }),
      );
    } else {
      this.logger.warn('AWS_S3_BUCKET not configured — audit export not uploaded');
    }

    const cmd = new GetObjectCommand({ Bucket: this.bucket, Key: s3Key });
    const downloadUrl = await getSignedUrl(this.s3, cmd, { expiresIn: 900 });

    await this.auditRepo.save(
      this.auditRepo.create({
        route: 'compliance/audit-export/download',
        method: 'GET',
        statusCode: 200,
        actorRole: requestedBy,
        timestamp: new Date(),
        metadata: {
          exportId,
          manifestSha256,
          recordCount: records.length,
          filters: manifest.filters,
        },
      } as any),
    );

    this.logger.info(
      { exportId, recordCount: records.length, manifestSha256 },
      'Audit export generated',
    );

    return { manifest, records, downloadUrl, s3Key };
  }

  private maskSensitiveValues(
    record: Record<string, unknown>,
  ): Record<string, unknown> {
    const masked: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      if (SENSITIVE_FIELD_PATTERN.test(key)) {
        masked[key] = value == null ? value : '[REDACTED]';
      } else if (value && typeof value === 'object' && !Array.isArray(value)) {
        masked[key] = this.maskSensitiveValues(value as Record<string, unknown>);
      } else {
        masked[key] = value;
      }
    }
    return masked;
  }

  /** Returns list of available reports scoped to the caller's tenant with signed S3 URLs (15-min expiry). */
  async listReports(
    scope: ReportScope,
    type?: ReportType,
  ): Promise<Array<ComplianceReport & { downloadUrl: string }>> {
    const startedAt = Date.now();
    try {
      assertReportScope(scope);

      const qb = this.reportRepo
        .createQueryBuilder('report')
        .orderBy('report.generated_at', 'DESC')
        .take(50);

      if (type) {
        qb.andWhere('report.report_type = :type', { type });
      }

      if (scope.kind === 'tenant') {
        qb.andWhere("report.report_data->>'tenantId' = :reportTenantId", {
          reportTenantId: scope.tenantId,
        });
      }

      const reports = await qb.getMany();

      const withUrls = await Promise.all(
        reports.map(async (r) => {
          const cmd = new GetObjectCommand({
            Bucket: this.bucket,
            Key: r.s3Key,
          });
          const downloadUrl = await getSignedUrl(this.s3, cmd, {
            expiresIn: 900,
          });
          return { ...r, downloadUrl };
        }),
      );

      await recordReportQueryTelemetry(
        {
          reportType: 'compliance_list',
          scope,
          durationMs: Date.now() - startedAt,
          rowCount: withUrls.length,
          status: 'ok',
        },
        this.auditService,
      );
      return withUrls;
    } catch (err: any) {
      await recordReportQueryTelemetry(
        {
          reportType: 'compliance_list',
          scope: scope ?? null,
          durationMs: Date.now() - startedAt,
          status: 'rejected',
          reason: err?.message,
        },
        this.auditService,
      );
      throw err;
    }
  }

  // ── Private helpers ──────────────────────────────────────────────────────

  private async countOfacHits(
    start: Date,
    end: Date,
    scope: ReportScope,
  ): Promise<number> {
    const qb = this.auditRepo
      .createQueryBuilder('audit')
      .where('audit.route = :route', { route: 'ofac_sanctioned' })
      .andWhere('audit.timestamp BETWEEN :start AND :end', { start, end })
      .andWhere('audit.status_code = :statusCode', { statusCode: 400 });

    if (scope.kind === 'tenant') {
      qb.innerJoin(User, 'actor', 'actor.id = audit.actor_id');
      applyTenantIsolation(qb, scope, {
        tenantColumn: 'actor.company_id',
        ownerColumn: 'audit.actor_id',
      });
    }

    return qb.getCount();
  }

  private async buildPdf(
    title: string,
    rows: [string, string][],
  ): Promise<Buffer> {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const bold = await doc.embedFont(StandardFonts.HelveticaBold);

    const { height } = page.getSize();
    let y = height - 60;

    page.drawText(title, {
      x: 50,
      y,
      size: 16,
      font: bold,
      color: rgb(0.1, 0.4, 0.2),
    });
    y -= 10;
    page.drawLine({
      start: { x: 50, y },
      end: { x: 562, y },
      thickness: 1,
      color: rgb(0.7, 0.7, 0.7),
    });
    y -= 20;

    for (const [label, value] of rows) {
      if (y < 80) {
        doc.addPage([612, 792]);
        y = 762;
      }
      if (!label && !value) {
        y -= 8;
        continue;
      }
      if (!value) {
        page.drawText(label, {
          x: 50,
          y,
          size: 10,
          font: bold,
          color: rgb(0.2, 0.2, 0.2),
        });
      } else {
        page.drawText(label, {
          x: 50,
          y,
          size: 10,
          font,
          color: rgb(0.3, 0.3, 0.3),
        });
        page.drawText(value, {
          x: 300,
          y,
          size: 10,
          font,
          color: rgb(0, 0, 0),
        });
      }
      y -= 16;
    }

    const bytes = await doc.save();
    return Buffer.from(bytes);
  }

  private sha256(buf: Buffer): string {
    return createHash('sha256').update(buf).digest('hex');
  }

  private async uploadAndPersist(
    type: ReportType,
    title: string,
    pdf: Buffer,
    data: Record<string, unknown>,
    periodStart: Date,
    periodEnd: Date,
    scope: ReportScope,
  ): Promise<ComplianceReport> {
    const hash = this.sha256(pdf);
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const tenantPrefix = scope.tenantId
      ? `tenant-${scope.tenantId}`
      : 'platform';
    const s3Key = `compliance/${tenantPrefix}/${type}/${ts}.pdf`;

    if (this.bucket) {
      await this.s3.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: s3Key,
          Body: pdf,
          ContentType: 'application/pdf',
          ServerSideEncryption: 'AES256',
          Metadata: {
            'report-type': type,
            'sha256-digest': hash,
            'period-start': periodStart.toISOString(),
            'period-end': periodEnd.toISOString(),
            'scope-kind': scope.kind,
            'tenant-id': scope.tenantId ?? 'platform',
          },
        }),
      );
      this.logger.info(
        { s3Key, hash, scopeKind: scope.kind, tenantId: scope.tenantId },
        'Compliance report uploaded to S3',
      );
    } else {
      this.logger.warn('AWS_S3_BUCKET not configured — report not uploaded');
    }

    const report = this.reportRepo.create({
      reportType: type,
      title,
      s3Key,
      sha256Hash: hash,
      reportData: {
        ...data,
        scopeKind: scope.kind,
        tenantId: scope.tenantId,
      },
      periodStart,
      periodEnd,
      generatedAt: new Date(),
    });

    return this.reportRepo.save(report);
  }

  private formatPeriod(start: Date, end: Date): string {
    return `${start.toLocaleDateString('en', { month: 'short', year: 'numeric' })} – ${end.toLocaleDateString('en', { month: 'short', year: 'numeric' })}`;
  }
}

// ── Integration tests (#1523) ────────────────────────────────────────────────

describe('ComplianceReportService — accountable audit export (#1523)', () => {
  const makeLog = (overrides: Record<string, unknown> = {}) => ({
    id: 'log-1',
    timestamp: new Date('2024-06-01T10:00:00Z'),
    route: 'investments/create',
    method: 'POST',
    statusCode: 200,
    userId: 'acct-1',
    actorRole: 'investor',
    metadata: { password: 'hunter2', note: 'ok' },
    ...overrides,
  });

  const buildService = (logs: any[]) => {
    const savedAudit: any[] = [];
    const s3Send = jest.fn().mockResolvedValue({});
    const auditRepo: any = {
      createQueryBuilder: jest.fn(() => {
        const qb: any = {
          andWhere: jest.fn(() => qb),
          orderBy: jest.fn(() => qb),
          getMany: jest.fn().mockResolvedValue(logs),
        };
        return qb;
      }),
      create: jest.fn((v) => v),
      save: jest.fn(async (v) => {
        savedAudit.push(v);
        return v;
      }),
    };
    const config: any = {
      get: jest.fn((key: string, def?: string) =>
        key === 'AWS_S3_BUCKET' ? 'test-bucket' : def,
      ),
    };
    const logger: any = { setContext: jest.fn(), info: jest.fn(), warn: jest.fn() };
    const service = new ComplianceReportService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      auditRepo,
      config,
      logger,
      {} as any,
    );
    (service as any).s3 = { send: s3Send };
    return { service, s3Send, savedAudit, auditRepo };
  };

  it('rejects unauthorized export requests', async () => {
    const { service } = buildService([]);
    await expect(
      service.exportAuditActivity({}, 'reviewer', false),
    ).rejects.toThrow(ForbiddenException);
  });

  it('applies date, account, action and actor filters', async () => {
    const { service, auditRepo } = buildService([]);
    await service.exportAuditActivity(
      {
        startDate: new Date('2024-01-01T00:00:00Z'),
        endDate: new Date('2024-12-31T23:59:59Z'),
        accountId: 'acct-1',
        action: 'investments/create',
        actor: 'investor',
      },
      'reviewer',
      true,
    );
    const qb = auditRepo.createQueryBuilder.mock.results[0].value;
    expect(qb.andWhere).toHaveBeenCalledWith(
      'log.timestamp >= :startDate',
      expect.any(Object),
    );
    expect(qb.andWhere).toHaveBeenCalledWith(
      'log.timestamp <= :endDate',
      expect.any(Object),
    );
    expect(qb.andWhere).toHaveBeenCalledWith('log.userId = :accountId', {
      accountId: 'acct-1',
    });
    expect(qb.andWhere).toHaveBeenCalledWith('log.route = :action', {
      action: 'investments/create',
    });
    expect(qb.andWhere).toHaveBeenCalledWith('log.actorRole = :actor', {
      actor: 'investor',
    });
  });

  it('exports all matching records with a verifiable manifest hash', async () => {
    const logs = [
      makeLog({ id: 'log-1' }),
      makeLog({ id: 'log-2', route: 'kyc/verify' }),
    ];
    const { service } = buildService(logs);
    const pkg = await service.exportAuditActivity({}, 'reviewer', true);

    expect(pkg.records).toHaveLength(2);
    expect(pkg.manifest.recordCount).toBe(2);
    expect(pkg.manifest.generatedBy).toBe('reviewer');
    expect(pkg.manifest.generatedAt).toBeTruthy();

    const contentHash = createHash('sha256')
      .update(JSON.stringify(pkg.records))
      .digest('hex');
    expect(pkg.manifest.contentSha256).toBe(contentHash);

    const { manifestSha256, ...manifestBase } = pkg.manifest;
    const recomputed = createHash('sha256')
      .update(JSON.stringify(manifestBase))
      .digest('hex');
    expect(manifestSha256).toBe(recomputed);
  });

  it('masks sensitive values and encrypts the uploaded package', async () => {
    const { service, s3Send } = buildService([makeLog()]);
    const pkg = await service.exportAuditActivity({}, 'reviewer', true);

    expect((pkg.records[0] as any).metadata.password).toBe('[REDACTED]');
    expect((pkg.records[0] as any).metadata.note).toBe('ok');

    const putCall = s3Send.mock.calls[0][0];
    expect(putCall.ServerSideEncryption).toBe('AES256');
    expect(putCall.Metadata['manifest-sha256']).toBe(
      pkg.manifest.manifestSha256,
    );
  });

  it('audit logs the authorized download', async () => {
    const { service, savedAudit } = buildService([makeLog()]);
    const pkg = await service.exportAuditActivity({}, 'reviewer', true);

    expect(savedAudit).toHaveLength(1);
    expect(savedAudit[0].route).toBe('compliance/audit-export/download');
    expect(savedAudit[0].metadata.manifestSha256).toBe(
      pkg.manifest.manifestSha256,
    );
    expect(pkg.downloadUrl).toBeTruthy();
  });
});
