import {
  Controller,
  ForbiddenException,
  Get,
  Query,
  Request,
  Res,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { AuditQuery, AuditService } from './audit.service';

interface AuditRequest {
  user: { id: string; role: string; complianceDomain?: string };
}

export interface AuditExportQuery extends AuditQuery {
  from?: string;
  to?: string;
  accountId?: string;
  action?: string;
  actorId?: string;
}

@ApiTags('audit')
@ApiBearerAuth('jwt')
@Controller({ path: 'admin/audit-logs', version: '1' })
@UseGuards(AuthGuard('jwt'))
export class AuditController {
  constructor(private readonly auditService: AuditService) {}

  @Get()
  @ApiOperation({ summary: 'List filtered and paginated system audit logs' })
  findAll(@Request() request: AuditRequest, @Query() query: AuditQuery) {
    const user = request.user;
    if (user.role === 'admin' || user.role === 'company_admin') {
      return this.auditService.findAll(query);
    }
    if (user.role === 'compliance_officer' && user.complianceDomain) {
      return this.auditService.findAll(query, user.complianceDomain);
    }
    throw new ForbiddenException('Audit logs require an administrator or scoped compliance officer.');
  }

  @Get('export')
  @ApiOperation({
    summary: 'One-click accountable audit export for regulatory reviews',
    description:
      'Exports filtered audit activity as a tamper-evident package containing a manifest hash and generation metadata. Downloads are authorized and audit logged.',
  })
  @ApiQuery({ name: 'from', required: false, description: 'ISO-8601 start of date range' })
  @ApiQuery({ name: 'to', required: false, description: 'ISO-8601 end of date range' })
  @ApiQuery({ name: 'accountId', required: false, description: 'Filter by account identifier' })
  @ApiQuery({ name: 'action', required: false, description: 'Filter by audit action' })
  @ApiQuery({ name: 'actorId', required: false, description: 'Filter by actor identifier' })
  async exportAccountable(
    @Request() request: AuditRequest,
    @Query() query: AuditExportQuery,
    @Res() response: Response,
  ) {
    const user = request.user;
    const isAdmin = user.role === 'admin' || user.role === 'company_admin';
    const isScopedCompliance = user.role === 'compliance_officer' && !!user.complianceDomain;

    if (!isAdmin && !isScopedCompliance) {
      throw new ForbiddenException(
        'Audit exports require an administrator or scoped compliance officer.',
      );
    }

    const scope = isScopedCompliance ? user.complianceDomain : undefined;

    const pkg = await this.auditService.exportAccountablePackage(query, {
      requestedBy: user.id,
      requestedRole: user.role,
      complianceDomain: scope,
    });

    response.setHeader('Content-Type', pkg.contentType);
    response.setHeader(
      'Content-Disposition',
      `attachment; filename="${pkg.filename}"`,
    );
    response.setHeader('X-Audit-Manifest-Hash', pkg.manifestHash);
    response.setHeader('X-Audit-Export-Id', pkg.exportId);
    response.send(pkg.data);
  }
}