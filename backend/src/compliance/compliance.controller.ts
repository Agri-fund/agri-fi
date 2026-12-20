/**
 * ComplianceController — Issue #872 / #1499
 * GET /v1/admin/compliance-reports
 *
 * Lists available compliance reports with signed S3 download URLs.
 * Access is restricted to admin / company_admin / compliance_officer roles,
 * with mandatory tenant isolation enforced via `resolveReportScope`.
 */

import {
  Controller,
  Get,
  Param,
  Post,
  Query,
  Request,
  UseGuards,
  UseInterceptors,
  Body,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
  ApiQuery,
} from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { AuditInterceptor } from '../audit/audit.interceptor';
import { ComplianceReportService } from './compliance-report.service';
import { ComplianceReport } from './entities/compliance-report.entity';
import {
  ReportRequestUser,
  resolveReportScope,
} from '../common/reporting/tenant-report-scope';
import { AccountableAuditExportService } from './accountable-audit-export.service';

@ApiTags('compliance')
@ApiBearerAuth('jwt')
@Controller({ version: '1', path: 'admin/compliance-reports' })
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles('admin', 'company_admin', 'compliance_officer')
@UseInterceptors(AuditInterceptor)
export class ComplianceController {
  constructor(
    private readonly complianceService: ComplianceReportService,
    private readonly auditExportService: AccountableAuditExportService,
  ) {}

  /**
   * GET /v1/admin/compliance-reports
   * Returns tenant-scoped reports (or platform reports for platform admins)
   * with 15-min signed URLs.
   */
  @Get()
  @ApiOperation({
    summary:
      'List compliance reports with signed download URLs (tenant-scoped)',
  })
  @ApiQuery({
    name: 'type',
    required: false,
    enum: ['monthly_aml_kyc', 'quarterly_transaction', 'incident'],
  })
  @ApiQuery({
    name: 'tenantId',
    required: false,
    description:
      'Optional tenant UUID (admins may filter; company_admins are locked to their own tenant)',
  })
  @ApiResponse({ status: 200, description: 'List of compliance reports' })
  async listReports(
    @Request() req: { user?: ReportRequestUser },
    @Query('type') type?: string,
    @Query('tenantId') tenantId?: string,
  ) {
    const scope = resolveReportScope(req?.user, tenantId);
    return this.complianceService.listReports(scope, type as any);
  }

  /**
   * POST /v1/admin/compliance-reports/generate/monthly
   * Manually trigger a monthly report for a given period.
   */
  @Post('generate/monthly')
  @ApiOperation({ summary: 'Manually generate a monthly AML/KYC report' })
  @ApiResponse({ status: 201, description: 'Report generated' })
  async generateMonthly(
    @Request() req: { user?: ReportRequestUser },
    @Body() body: { start: string; end: string; tenantId?: string },
  ): Promise<ComplianceReport> {
    const scope = resolveReportScope(req?.user, body.tenantId);
    return this.complianceService.generateMonthly(
      new Date(body.start),
      new Date(body.end),
      scope,
    );
  }

  /**
   * POST /v1/admin/compliance-reports/generate/quarterly
   */
  @Post('generate/quarterly')
  @ApiOperation({ summary: 'Manually generate a quarterly transaction report' })
  @ApiResponse({ status: 201, description: 'Report generated' })
  async generateQuarterly(
    @Request() req: { user?: ReportRequestUser },
    @Body() body: { start: string; end: string; tenantId?: string },
  ): Promise<ComplianceReport> {
    const scope = resolveReportScope(req?.user, body.tenantId);
    return this.complianceService.generateQuarterly(
      new Date(body.start),
      new Date(body.end),
      scope,
    );
  }

  /**
   * POST /v1/admin/compliance-reports/generate/incident
   */
  @Post('generate/incident')
  @ApiOperation({ summary: 'Manually generate an incident report' })
  @ApiResponse({ status: 201, description: 'Report generated' })
  async generateIncident(
    @Request() req: { user?: ReportRequestUser },
    @Body() body: { start: string; end: string; tenantId?: string },
  ): Promise<ComplianceReport> {
    const scope = resolveReportScope(req?.user, body.tenantId);
    return this.complianceService.generateIncident(
      new Date(body.start),
      new Date(body.end),
      scope,
    );
  }

  /**
   * POST /v1/admin/compliance-reports/audit-export
   * One-click accountable audit export for regulatory reviews.
   * Supports date, account, action and actor filters; returns a
   * tamper-evident package with manifest hash and generation metadata.
   * Downloads are authorized (admin/company_admin) and audit logged.
   */
  @Post('audit-export')
  @ApiOperation({
    summary:
      'Generate an accountable, tamper-evident audit export for regulatory review',
  })
  @ApiResponse({ status: 201, description: 'Audit export generated' })
  async createAuditExport(
    @Body()
    body: {
      startDate?: string;
      endDate?: string;
      accountId?: string;
      action?: string;
      actorId?: string;
    },
    @Request() req: any,
  ) {
    return this.auditExportService.createExport({
      startDate: body?.startDate ? new Date(body.startDate) : undefined,
      endDate: body?.endDate ? new Date(body.endDate) : undefined,
      accountId: body?.accountId,
      action: body?.action,
      actorId: body?.actorId,
      requestedBy: req?.user?.id ?? req?.user?.sub,
    });
  }

  /**
   * GET /v1/admin/compliance-reports/audit-export/:exportId/download
   * Authorized download of a previously generated audit export package.
   */
  @Get('audit-export/:exportId/download')
  @ApiOperation({ summary: 'Download an accountable audit export package' })
  @ApiResponse({ status: 200, description: 'Signed download URL and manifest' })
  async downloadAuditExport(
    @Param('exportId') exportId: string,
    @Request() req: any,
  ) {
    return this.auditExportService.getDownload(exportId, {
      requestedBy: req?.user?.id ?? req?.user?.sub,
    });
  }
}
