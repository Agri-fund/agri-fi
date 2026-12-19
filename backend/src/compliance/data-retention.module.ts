import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataRetentionService } from './data-retention.service';
import { DataRetentionLog } from './entities/data-retention-log.entity';
import { RetentionClass } from './entities/retention-class.entity';
import { LegalHold } from './entities/legal-hold.entity';
import { LegalHoldAudit } from './entities/legal-hold-audit.entity';
import { RetentionClassService } from './retention-class.service';
import { LegalHoldService } from './legal-hold.service';
import { User } from '../users/entities/user.entity';
import { NotificationsModule } from '../notifications/notifications.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      User,
      DataRetentionLog,
      RetentionClass,
      LegalHold,
      LegalHoldAudit,
    ]),
    NotificationsModule,
  ],
  providers: [DataRetentionService, RetentionClassService, LegalHoldService],
  exports: [DataRetentionService, RetentionClassService, LegalHoldService],
})
export class DataRetentionModule {}