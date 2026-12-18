import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InvestmentsService } from './investments.service';
import { PortfolioSummaryService } from './portfolio-summary.service';
import { InvestmentsController } from './investments.controller';
import { FeeConfigurationService } from './fee-configuration.service';
import { FeeConfigurationController } from './fee-configuration.controller';
import { CurrencyConverterService } from './currency-converter.service';
import { Investment } from './entities/investment.entity';
import { InvestmentEvent } from './entities/investment-event.entity';
import { InvestmentBalanceSnapshot } from './entities/investment-balance-snapshot.entity';
import { SecondaryTrade } from './entities/secondary-trade.entity';
import { SecondaryOrder } from './entities/secondary-order.entity';
import { AutoInvestPlan } from './entities/auto-invest-plan.entity';
import { TradeDeal } from '../trade-deals/entities/trade-deal.entity';
import { User } from '../auth/entities/user.entity';
import { FeeConfiguration } from '../database/entities/fee-configuration.entity';
import { StellarModule } from '../stellar/stellar.module';
import { QueueModule } from '../queue/queue.module';
import { ReferralModule } from '../auth/referral.module';
import { AuthModule } from '../auth/auth.module';
import { FeeCalculatorService } from './fee-calculator.service';
import { InvestmentEventStore } from './investment-event-store.service';
import { InvestmentBalanceSnapshotService } from './investment-balance-snapshot.service';
import { MarketplaceSettlementService } from './marketplace-settlement.service';
import { MarketplaceSettlementController } from './marketplace-settlement.controller';
import { TaxReportService } from './tax-report.service';
import { TaxStatementConsumer } from './tax-statement.consumer';
import { ReceiptService } from './receipt.service';
import { InvoiceSequence } from './entities/invoice-sequence.entity';
import { Invoice } from './entities/invoice.entity';
import { InvoiceSequenceService } from './invoice-sequence.service';
import { AccreditationModule } from '../accreditation/accreditation.module';
import { StressTestingModule } from '../stress-testing/stress-testing.module';
import { LiquidityRiskService } from './liquidity-risk.service';
import { LiquidityRiskController } from './liquidity-risk.controller';
import { LiquiditySnapshot } from './entities/liquidity-snapshot.entity';
import { PortfolioVaRService } from './portfolio-var.service';
import { PortfolioVaRLimit } from './entities/portfolio-var-limit.entity';
import { OracleFeed } from '../oracles/entities/oracle-feed.entity';
import { OracleObservation } from '../oracles/entities/oracle-observation.entity';
import { NotificationsModule } from '../notifications/notifications.module';
import { KycModule } from '../kyc/kyc.module';
import { ConcentrationRiskService } from './concentration-risk.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Investment,
      InvestmentEvent,
      InvestmentBalanceSnapshot,
      SecondaryTrade,
      SecondaryOrder,
      AutoInvestPlan,
      TradeDeal,
      User,
      FeeConfiguration,
      PaymentDistribution,
      LiquiditySnapshot,
      PortfolioVaRLimit,
      OracleFeed,
      OracleObservation,
      InvoiceSequence,
      Invoice,
    ]),
    StellarModule,
    QueueModule,
    ReferralModule,
    AuthModule,
    AccreditationModule,
    StressTestingModule,
    NotificationsModule,
    KycModule,
  ],
  controllers: [
    InvestmentsController,
    FeeConfigurationController,
    MarketplaceSettlementController,
    AutoInvestController,
    LiquidityRiskController,
    TaxStatementConsumer,
  ],
  providers: [
    InvestmentsService,
    PortfolioSummaryService,
    InvestmentEventStore,
    InvestmentBalanceSnapshotService,
    FeeCalculatorService,
    FeeConfigurationService,
    CurrencyConverterService,
    MarketplaceSettlementService,
    TaxReportService,
    ReceiptService,
    InvoiceSequenceService,
    InvoiceService,
    SecondaryOrderMatchingService,
    AutoInvestService,
    RiskScoringService,
    LiquidityRiskService,
    PortfolioVaRService,
    ConcentrationRiskService,
  ],
  exports: [
    InvestmentsService,
    InvestmentEventStore,
    InvestmentBalanceSnapshotService,
    FeeCalculatorService,
    FeeConfigurationService,
    CurrencyConverterService,
    MarketplaceSettlementService,
    SecondaryOrderMatchingService,
    AutoInvestService,
    LiquidityRiskService,
    PortfolioVaRService,
    InvoiceSequenceService,
  ],
})
export class InvestmentsModule {}
