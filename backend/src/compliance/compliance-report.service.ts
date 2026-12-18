/**
 * ComplianceReportService
 * Issue #872 — Compliance report generation for regulatory submissions.
 * Issue #1499 — Enforces mandatory tenant isolation on all cross-table report
 * queries, with scoped query metrics and audit logging.
 */

import { Injectable, Optional } from '@nestjs/common';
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
