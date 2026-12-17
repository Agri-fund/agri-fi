import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { SystemAuditLog } from './entities/system-audit-log.entity';
import { AuditService } from './audit.service';
import { AuditInterceptor } from './audit.interceptor';
import { AuditController } from './audit.controller';
import { AuditExportService } from './audit-export.service';

@Module({
  imports: [TypeOrmModule.forFeature([SystemAuditLog])],
  providers: [AuditService, AuditInterceptor, AuditExportService],
  controllers: [AuditController],
  exports: [AuditService, AuditInterceptor, AuditExportService, TypeOrmModule],
})
export class AuditModule {}