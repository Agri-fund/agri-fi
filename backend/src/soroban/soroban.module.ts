import { Module, Global } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { SorobanService } from './soroban.service';
import { SorobanController } from './soroban.controller';
import { SorobanListenerService } from './soroban-listener.service';
import { SorobanRentService } from './soroban-rent.service';
import { TradeDeal } from '../trade-deals/entities/trade-deal.entity';
import { ContractDispute } from './entities/contract-dispute.entity';
import { AuditModule } from '../audit/audit.module';

@Global()
@Module({
  imports: [
    ConfigModule,
    TypeOrmModule.forFeature([TradeDeal, ContractDispute]),
    AuditModule,
  ],
  controllers: [SorobanController],
  providers: [SorobanService, SorobanListenerService, SorobanRentService],
  exports: [SorobanService, SorobanRentService],
})
export class SorobanModule {}
