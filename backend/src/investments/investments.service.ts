import {
  Injectable,
  Optional,
  NotFoundException,
  UnprocessableEntityException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Investment, InvestmentStatus } from './entities/investment.entity';
import { RefundAllocation } from './entities/refund-allocation.entity';
import { RefundAuditEntry } from './entities/refund-audit-entry.entity';
import { CreateInvestmentDto } from './dto/create-investment.dto';
import {
  TradeDeal,
  TradeDealStatus,
} from '../trade-deals/entities/trade-deal.entity';
import { User } from '../auth/entities/user.entity';
import { StellarService } from '../stellar/stellar.service';
import { QueueService } from '../queue/queue.service';
import {
  normalizePagination,
  PaginatedResult,
  PaginationQuery,
  toPaginatedResult,
} from '../common/pagination';
import { FeeCalculatorService, FeeBreakdown } from './fee-calculator.service';
import { validateLotSize } from './lot-size.utils';
import { encodeFeeData, generateInvestmentMemo } from './fee-transaction.utils';
import { EmailSequenceService } from '../email-sequence/email-sequence.service';
import { InvestmentEventStore } from './investment-event-store.service';
import { InvestmentBalanceSnapshotService } from './investment-balance-snapshot.service';
import { InvestmentSnapshotEntryType } from './entities/investment-balance-snapshot.entity';
import { OfacSanctionsCheckService } from '../auth/utils/ofac-sanctions-check';
import { AnnualCapService } from '../accreditation/annual-cap.service';
import { ReferralService } from '../auth/referral.service';
import { NotificationsGateway } from '../notifications/notifications.gateway';
import { WatchlistService } from '../watchlist/watchlist.service';
import { PricesService } from '../stellar/prices.service';
import { KycService } from '../kyc/kyc.service';
import BigNumber from 'bignumber.js';
import { createHash } from 'crypto';

export interface CreateInvestmentResult {
  investment: Investment;
  unsignedXdr: string;
  feeBreakdown: FeeBreakdown;
  feeBreakdownVersion: string;
}

export interface ConfirmInvestmentOptions {
  /** Version/hash of the fee breakdown the investor reviewed and accepted. */
  acceptedFeeBreakdownVersion?: string;
}

export interface RefundAllocationResult {
  investmentId: string;
  investorId: string;
  tradeDealId: string;
  amountUsd: number;
  tokenAmount: number;
  idempotencyKey: string;
  alreadyApplied: boolean;
}

  private coolingOffHours(): number {
    const configured = this.configService.get<string>(
      'INVESTMENT_COOLING_OFF_HOURS',
    );
    const parsed = configured !== undefined ? Number(configured) : NaN;
    return Number.isFinite(parsed) && parsed > 0
      ? parsed
      : DEFAULT_COOLING_OFF_HOURS;
  }

  private displayCurrency(): string {
    const configured = this.configService.get<string>(
      'INVESTMENT_DISPLAY_CURRENCY',
    );
    return (configured ?? 'USD').trim().toUpperCase() || 'USD';
  }

  /**
   * Resolves the USD -> display-currency rate. USD is always 1:1; other
   * currencies are read from configuration so the planner and the UI render
   * the same conversion consistently.
   */
  private async displayCurrencyRate(currency: string): Promise<number> {
    if (currency === 'USD') return 1;
    const configured = this.configService.get<string>(
      `INVESTMENT_FX_RATE_${currency}`,
    );
    const parsed = configured !== undefined ? Number(configured) : NaN;
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new UnprocessableEntityException({
        code: 'UNSUPPORTED_CURRENCY',
        message: `No exchange rate is configured for currency ${currency}.`,
      });
    }
    return parsed;
  }

  /**
   * Evaluates a planned investment against the investor's latest persisted
   * account state: available funding balance, annual cap remaining, active
   * cooling-off window and the target deal's capacity. Always re-reads from
   * the database so repeated submission checks never rely on stale state.
   */
  async planFundingLimit(
    investorId: string,
    plannedAmountUsd: number,
    tradeDealId?: string,
  ): Promise<FundingLimitPlan> {
    const currency = this.displayCurrency();
    const exchangeRate = await this.displayCurrencyRate(currency);
    const evaluatedAt = new Date().toISOString();

    const investor = await this.userRepo.findOne({
      where: { id: investorId },
    });
    if (!investor) {
      throw new NotFoundException('Investor not found.');
    }

    const reasons: FundingLimitReason[] = [];

    // Available funding balance: wallet XLM converted to USD, minus the
    // 2 XLM reserve required to keep the account funded.
    let availableBalanceUsd = 0;
    if (investor.walletAddress) {
      const [walletBalance, xlmUsdRate] = await Promise.all([
        this.stellarService.getAccountBalance(investor.walletAddress),
        this.pricesService.getXlmUsdcRate(),
      ]);
      const spendableXlm = Math.max(0, Number(walletBalance) - 2);
      availableBalanceUsd = new BigNumber(spendableXlm)
        .multipliedBy(xlmUsdRate)
        .toNumber();
    }

    if (plannedAmountUsd > availableBalanceUsd) {
      reasons.push({
        code: 'INSUFFICIENT_AVAILABLE_BALANCE',
        message:
          'Planned amount exceeds the available funding balance after the 2 XLM reserve.',
        accountStateField: 'wallet.availableBalanceUsd',
        currentValue: availableBalanceUsd,
        projectedValue: plannedAmountUsd,
        maxAllowedUsd: availableBalanceUsd,
      });
    }

    // Annual cap remaining for the investor's accreditation tier.
    let annualCapRemainingUsd: number | null = null;
    if (this.annualCapService) {
      const remaining = await this.annualCapService.getRemainingCap(
        investorId,
        investor.accreditationTier ?? 'retail',
      );
      if (remaining !== null && remaining !== undefined) {
        annualCapRemainingUsd = Number(remaining);
        if (plannedAmountUsd > annualCapRemainingUsd) {
          reasons.push({
            code: 'ANNUAL_CAP_EXCEEDED',
            message:
              'Planned amount exceeds the remaining annual investment cap for your accreditation tier.',
            accountStateField: 'annualCap.remainingUsd',
            currentValue: annualCapRemainingUsd,
            projectedValue: plannedAmountUsd,
            maxAllowedUsd: annualCapRemainingUsd,
          });
        }
      }
    }

    // Cooling-off window: a pending investment still inside its cooling-off
    // period blocks new submissions until it is cancelled or expires.
    const pendingInvestments = await this.investmentRepo.find({
      where: { investorId, status: InvestmentStatus.PENDING },
      order: { createdAt: 'DESC' },
    });
    const coolingOffMs = this.coolingOffHours() * 60 * 60 * 1000;
    const now = Date.now();
    const activeCoolingOff = pendingInvestments.find(
      (inv) => new Date(inv.createdAt).getTime() + coolingOffMs > now,
    );
    const coolingOffEndsAt = activeCoolingOff
      ? new Date(
          new Date(activeCoolingOff.createdAt).getTime() + coolingOffMs,
        ).toISOString()
      : null;
    if (activeCoolingOff) {
      reasons.push({
        code: 'COOLING_OFF_ACTIVE',
        message:
          'A pending investment is still within its cooling-off window. Cancel it or wait until the window closes before submitting another investment.',
        accountStateField: 'investments.pendingCoolingOff',
        currentValue: activeCoolingOff.id,
        projectedValue: coolingOffEndsAt,
        maxAllowedUsd: 0,
      });
    }

    // Deal-level capacity checks when a target deal is supplied.
    if (tradeDealId) {
      const tradeDeal = await this.tradeDealRepo.findOne({
        where: { id: tradeDealId },
      });
      if (!tradeDeal) {
        throw new NotFoundException('Trade deal not found.');
      }
      if (tradeDeal.status !== 'open') {
        reasons.push({
          code: 'DEAL_NOT_OPEN',
          message: 'Only open deals can be invested in.',
          accountStateField: 'tradeDeal.status',
          currentValue: tradeDeal.status,
          projectedValue: 'open',
          maxAllowedUsd: null,
        });
      }

      const confirmedInvestments = await this.investmentRepo.find({
        where: {
          tradeDealId,
          status: InvestmentStatus.CONFIRMED,
        },
      });
      const totalInvested = confirmedInvestments.reduce(
        (sum, inv) => sum + Number(inv.amountUsd),
        0,
      );
      const remainingDealUsd = Math.max(
        0,
        Number(tradeDeal.totalValue) - totalInvested,
      );
      if (plannedAmountUsd > remainingDealUsd) {
        reasons.push({
          code: 'OVER_FUNDING',
          message: 'Investment would exceed the total deal value.',
          accountStateField: 'tradeDeal.remainingUsd',
          currentValue: remainingDealUsd,
          projectedValue: plannedAmountUsd,
          maxAllowedUsd: remainingDealUsd,
        });
      }

      const lotResult = validateLotSize(
        plannedAmountUsd,
        Number(tradeDeal.minLotSize ?? 1),
        Number(tradeDeal.lotStep ?? 1),
      );
      if (!lotResult.valid) {
        reasons.push({
          code: 'LOT_SIZE_INVALID',
          message: lotResult.message,
          accountStateField: 'tradeDeal.lotStep',
          currentValue: Number(tradeDeal.lotStep ?? 1),
          projectedValue: plannedAmountUsd,
          maxAllowedUsd: null,
        });
      }
    }

    return {
      allowed: reasons.length === 0,
      plannedAmountUsd,
      currency,
      convertedAmount: new BigNumber(plannedAmountUsd)
        .multipliedBy(exchangeRate)
        .toNumber(),
      exchangeRate,
      availableBalanceUsd,
      availableBalanceConverted: new BigNumber(availableBalanceUsd)
        .multipliedBy(exchangeRate)
        .toNumber(),
      annualCapRemainingUsd,
      coolingOffActive: Boolean(activeCoolingOff),
      coolingOffEndsAt,
      reasons,
      evaluatedAt,
    };
  }

    this.assertTravelRuleCompliance(dto.amountUsd, dto.complianceData);

    // Re-evaluate funding limits against the latest persisted account state
    // on every submission so repeated checks never act on stale data.
    const fundingPlan = await this.planFundingLimit(
      investorId,
      dto.amountUsd,
      dto.tradeDealId,
    );
    if (!fundingPlan.allowed) {
      const primary = fundingPlan.reasons[0];
      throw new UnprocessableEntityException({
        code: primary.code,
        message: primary.message,
        reasons: fundingPlan.reasons,
      });
    }

    // Load investor to get their wallet address for the XDR

const STELLAR_TX_HASH_PATTERN = /^[a-f0-9]{64}$/i;
const TRAVEL_RULE_THRESHOLD_USD = 1000;
// #788 — default cooling-off window during which a PENDING investment can be
// self-cancelled by the investor, before funds are committed to escrow.
// Configurable via INVESTMENT_COOLING_OFF_HOURS for jurisdictions with a
// different regulatory minimum.
const DEFAULT_COOLING_OFF_HOURS = 48;

type TravelRuleParty = {
  name?: unknown;
  address?: unknown;
  accountNumber?: unknown;
};

@Injectable()
export class InvestmentsService {
  constructor(
    @InjectRepository(Investment)
    private readonly investmentRepo: Repository<Investment>,
    @InjectRepository(TradeDeal)
    private readonly tradeDealRepo: Repository<TradeDeal>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    private readonly stellarService: StellarService,
    private readonly pricesService: PricesService,
    private readonly dataSource: DataSource,
    private readonly queueService: QueueService,
    private readonly feeCalculatorService: FeeCalculatorService,
    private readonly ofacCheckService: OfacSanctionsCheckService,
    private readonly kycService: KycService,
    @Optional() private readonly emailSequenceService: EmailSequenceService,
    @Optional() private readonly eventStore: InvestmentEventStore,
    private readonly configService: ConfigService,
    @Optional() private readonly annualCapService?: AnnualCapService,
    @Optional() private readonly referralService?: ReferralService,
    @Optional() private readonly notificationsGateway?: NotificationsGateway,
    @Optional() private readonly watchlistService?: WatchlistService,
    @Optional()
    private readonly balanceSnapshotService?: InvestmentBalanceSnapshotService,
  ) {}

  private coolingOffHours(): number {
    const configured = this.configService.get<string>(
      'INVESTMENT_COOLING_OFF_HOURS',
    );
    const parsed = configured !== undefined ? Number(configured) : NaN;
    return Number.isFinite(parsed) && parsed > 0
      ? parsed
      : DEFAULT_COOLING_OFF_HOURS;
  }

  async createInvestment(
    investorId: string,
    dto: CreateInvestmentDto,
  ): Promise<CreateInvestmentResult> {
    this.assertTravelRuleCompliance(dto.amountUsd, dto.complianceData);

    // Load investor to get their wallet address for the XDR
    const investor = await this.userRepo.findOne({ where: { id: investorId } });
    if (!investor) {
      throw new NotFoundException('Investor not found.');
    }
    if (investor.kycStatus === 'EDD_REQUIRED') {
      throw new ForbiddenException({
        code: 'KYC_EDD_REQUIRED',
        message:
          'Additional identity verification is required before making new investments.',
      });
    }
    if (!investor.walletAddress) {
      throw new UnprocessableEntityException({
        code: 'NO_WALLET_ADDRESS',
        message:
          'Investor must link a Stellar wallet address before investing.',
      });
    }

    const [walletBalance, xlmUsdRate] = await Promise.all([
      this.stellarService.getAccountBalance(investor.walletAddress),
      this.pricesService.getXlmUsdcRate(),
    ]);
    const requiredXlm = new BigNumber(dto.amountUsd)
      .dividedBy(xlmUsdRate)
      .plus(2);
    if (new BigNumber(walletBalance).lt(requiredXlm)) {
      throw new UnprocessableEntityException({
        code: 'INSUFFICIENT_WALLET_BALANCE',
        message:
          'Investor wallet does not have enough XLM to cover the investment and the 2 XLM minimum reserve.',
      });
    }

    // Block investments from wallets that cannot hold USDC (#670).
    const hasTrustline = await this.stellarService.checkUsdcTrustline(
      investor.walletAddress,
    );
    if (!hasTrustline) {
      throw new UnprocessableEntityException({
        code: 'NO_USDC_TRUSTLINE',
        message:
          'Investor wallet has not established a USDC trustline. Please add a USDC trustline to your Stellar wallet before investing.',
      });
    }

    // OFAC sanctions screening on every investment (#845)
    const isSanctioned = await this.ofacCheckService.isAddressSanctioned(
      investor.walletAddress,
    );
    if (isSanctioned) {
      throw new ForbiddenException({
        code: 'SANCTIONED_ADDRESS',
        message:
          'Investment rejected: wallet address is on the OFAC sanctions list.',
      });
    }

    // Calculate fees upfront
    const investorTier =
      this.feeCalculatorService.getInvestorTierFromUser(investor);
    const tradeDealTemp = await this.tradeDealRepo.findOne({
      where: { id: dto.tradeDealId },
    });

    if (!tradeDealTemp) {
      throw new NotFoundException('Trade deal not found.');
    }

    // #902 — Enforce accreditation tier and annual cap before proceeding
    if (this.annualCapService) {
      await this.annualCapService.enforceCaps(
        investorId,
        investor.accreditationTier ?? 'retail',
        dto.amountUsd,
        tradeDealTemp.minimumTier ?? 'retail',
      );
    }

    const feeBreakdown = await this.feeCalculatorService.calculateFeeBreakdown({
      dealType: tradeDealTemp.commodity,
      investorTier,
      grossAmount: dto.amountUsd,
    });
    const feeBreakdownVersion = this.feeBreakdownVersion(feeBreakdown);

    const investment = await this.dataSource.transaction(async (manager) => {
      // Load and lock the trade deal
      const tradeDeal = await manager.findOne(TradeDeal, {
        where: { id: dto.tradeDealId },
        lock: { mode: 'pessimistic_write' },
      });

      if (!tradeDeal) {
        throw new NotFoundException('Trade deal not found.');
      }

      // Only open deals can be invested in
      if (tradeDeal.status !== 'open') {
        throw new UnprocessableEntityException({
          code: 'DEAL_NOT_OPEN',
          message: 'Only open deals can be invested in.',
        });
      }

      if (!tradeDeal.escrowPublicKey) {
        throw new UnprocessableEntityException({
          code: 'NO_ESCROW_ACCOUNT',
          message: 'Trade deal does not have an escrow account yet.',
        });
      }

      if (!tradeDeal.issuerPublicKey) {
        throw new UnprocessableEntityException({
          code: 'NO_ISSUER_KEY',
          message: 'Trade deal does not have a token issuer configured.',
        });
      }

      // Check token availability (within transaction lock)
      const currentInvestments = await manager.find(Investment, {
        where: {
          tradeDealId: dto.tradeDealId,
          status: InvestmentStatus.CONFIRMED,
        },
      });

      const totalTokensInvested = currentInvestments.reduce(
        (sum, inv) => sum + inv.tokenAmount,
        0,
      );

      const availableTokens = tradeDeal.tokenCount - totalTokensInvested;

      if (dto.tokenAmount > availableTokens) {
        throw new UnprocessableEntityException({
          code: 'INSUFFICIENT_TOKENS',
          message: `Only ${availableTokens} tokens available for investment.`,
        });
      }

      // Enforce deal lot sizing (#835)
      const lotResult = validateLotSize(
        dto.amountUsd,
        Number(tradeDeal.minLotSize ?? 1),
        Number(tradeDeal.lotStep ?? 1),
      );
      if (!lotResult.valid) {
        throw new UnprocessableEntityException({
          code: lotResult.code,
          message: lotResult.message,
        });
      }

      // Check for over-funding (use gross amount)
      const totalInvested = currentInvestments.reduce(
        (sum, inv) => sum + Number(inv.amountUsd),
        0,
      );

      if (totalInvested + dto.amountUsd > Number(tradeDeal.totalValue)) {
        throw new UnprocessableEntityException({
          code: 'OVER_FUNDING',
          message: 'Investment would exceed the total deal value.',
        });
      }

      // Create pending investment within the locked transaction
      const newInvestment = manager.create(Investment, {
        tradeDealId: dto.tradeDealId,
        investorId,
        tokenAmount: dto.tokenAmount,
        amountUsd: dto.amountUsd,
        status: InvestmentStatus.PENDING,
        complianceData: dto.complianceData ?? null,
      });

      return manager.save(newInvestment);
    });

    await this.kycService.checkEddTriggers(investorId, dto.amountUsd);

    // Build the unsigned Stellar XDR outside the DB transaction
    // (network I/O should not hold a DB lock)
    const tradeDeal = await this.tradeDealRepo.findOne({
      where: { id: dto.tradeDealId },
    });

    const unsignedXdr = await this.stellarService.createInvestmentTransaction(
      investor.walletAddress,
      tradeDeal!.escrowPublicKey!,
      dto.amountUsd,
      tradeDeal!.tokenSymbol,
      dto.tokenAmount,
      tradeDeal!.issuerPublicKey!,
      dto.complianceData,
      generateInvestmentMemo(
        tradeDeal!.tokenSymbol,
        dto.tokenAmount,
        encodeFeeData(feeBreakdown),
      ),
    );

    await this.eventStore?.append(
      investment.id,
      'InvestmentCreated',
      {
        amountUsd: dto.amountUsd,
        tokenAmount: dto.tokenAmount,
        tradeDealId: dto.tradeDealId,
      },
      investorId,
    );

    // #902 — Track annual invested total for cap enforcement
    await this.annualCapService?.recordInvestment(investorId, dto.amountUsd);

    return { investment, unsignedXdr, feeBreakdown, feeBreakdownVersion };
  }

  /**
   * Deterministic fingerprint of a fee breakdown. Used to detect when the
   * server-computed breakdown has changed since the investor reviewed it.
   */
  private feeBreakdownVersion(breakdown: FeeBreakdown): string {
    const canonical = JSON.stringify({
      grossAmount: new BigNumber(breakdown.grossAmount).toFixed(),
      platformFee: new BigNumber(breakdown.platformFee).toFixed(),
      netAmount: new BigNumber(breakdown.netAmount).toFixed(),
      feeRate: new BigNumber(breakdown.feeRate ?? 0).toFixed(),
      investorTier: breakdown.investorTier ?? null,
      dealType: breakdown.dealType ?? null,
    });
    return createHash('sha256').update(canonical).digest('hex');
  }

  /**
   * Recomputes the fee breakdown for an existing investment using the latest
   * fee rules and returns it together with its version fingerprint.
   */
  async getLatestFeeBreakdown(
    investmentId: string,
  ): Promise<{ feeBreakdown: FeeBreakdown; feeBreakdownVersion: string }> {
    const investment = await this.investmentRepo.findOne({
      where: { id: investmentId },
      relations: ['tradeDeal', 'investor'],
    });
    if (!investment) {
      throw new NotFoundException('Investment not found.');
    }
    if (!investment.tradeDeal) {
      throw new NotFoundException('Trade deal not found.');
    }
    const investorTier = investment.investor
      ? this.feeCalculatorService.getInvestorTierFromUser(investment.investor)
      : 'retail';
    const feeBreakdown = await this.feeCalculatorService.calculateFeeBreakdown({
      dealType: investment.tradeDeal.commodity,
      investorTier,
      grossAmount: Number(investment.amountUsd),
    });
    return {
      feeBreakdown,
      feeBreakdownVersion: this.feeBreakdownVersion(feeBreakdown),
    };
  }

  // Halt the investor's drip email sequence now they have created their first
  // investment. Fire-and-forget — failure must not affect the investment flow.
  private haltDripSequence(investorId: string): void {
    if (!this.emailSequenceService) return;
    this.emailSequenceService.haltForUser(investorId).catch((err) => {
      console.error('[InvestmentsService] Failed to halt drip sequence', err);
    });
  }

  private assertTravelRuleCompliance(
    amountUsd: number,
    complianceData?: Record<string, unknown>,
  ): void {
    if (amountUsd <= TRAVEL_RULE_THRESHOLD_USD) return;

    const hasRequiredFields = (party: unknown): party is TravelRuleParty => {
      if (!party || typeof party !== 'object') return false;
      const { name, address, accountNumber } = party as TravelRuleParty;
      return [name, address, accountNumber].every(
        (field) => typeof field === 'string' && field.trim().length > 0,
      );
    };

    if (
      !hasRequiredFields(complianceData?.originator) ||
      !hasRequiredFields(complianceData?.beneficiary)
    ) {
      throw new BadRequestException({
        code: 'TRAVEL_RULE_DATA_REQUIRED',
        message:
          'Investments above $1,000 require originator and beneficiary name, address, and account number.',
      });
    }
  }

  async confirmInvestment(
    investorId: string,
    investmentId: string,
    stellarTxId: string,
    options: ConfirmInvestmentOptions = {},
  ): Promise<Investment> {
    if (!STELLAR_TX_HASH_PATTERN.test(stellarTxId)) {
      throw new BadRequestException({
        code: 'INVALID_STELLAR_TX_ID',
        message:
          'stellarTxId must be a 64-character hexadecimal Stellar transaction hash.',
      });
    }

    const investment = await this.investmentRepo.findOne({
      where: { id: investmentId },
      relations: ['tradeDeal'],
    });

    if (!investment) {
      throw new NotFoundException('Investment not found.');
    }

    if (investment.investorId !== investorId) {
      throw new ForbiddenException({
        code: 'NOT_INVESTMENT_OWNER',
        message: 'Only the investment owner can confirm this investment.',
      });
    }

    if (investment.status !== InvestmentStatus.PENDING) {
      throw new UnprocessableEntityException({
        code: 'INVALID_STATUS',
        message: 'Only pending investments can be confirmed.',
      });
    }

    // #1538 — Confirmation must be based on the latest server-computed fee
    // breakdown that the investor explicitly accepted. Recompute it now so
    // fee rule changes between creation and confirmation are caught.
    const latestBreakdown = await this.getLatestFeeBreakdown(investmentId);
    if (!options.acceptedFeeBreakdownVersion) {
      throw new UnprocessableEntityException({
        code: 'FEE_BREAKDOWN_NOT_ACCEPTED',
        message:
          'The latest fee breakdown must be reviewed and accepted before confirming this investment.',
        feeBreakdown: latestBreakdown.feeBreakdown,
        feeBreakdownVersion: latestBreakdown.feeBreakdownVersion,
      });
    }
    if (options.acceptedFeeBreakdownVersion !== latestBreakdown.feeBreakdownVersion) {
      throw new UnprocessableEntityException({
        code: 'FEE_BREAKDOWN_STALE',
        message:
          'The fee breakdown has changed since it was reviewed. Please review and accept the latest breakdown before confirming.',
        feeBreakdown: latestBreakdown.feeBreakdown,
        feeBreakdownVersion: latestBreakdown.feeBreakdownVersion,
      });
    }

    // Update total invested on the trade deal using confirmed investments sum
    const tradeDeal = investment.tradeDeal;
    let becameFunded = false;
    const previousFundingPercent = this.fundingPercent(
      Number(tradeDeal.totalInvested ?? 0),
      Number(tradeDeal.totalValue),
    );
    let newFundingPercent = previousFundingPercent;

    await this.dataSource.transaction(async (manager) => {
      // Update investment status inside the transaction
      await manager.update(Investment, investmentId, {
        status: InvestmentStatus.CONFIRMED,
        stellarTxId,
      });

      // #1492 — Append immutable investment balance snapshot transactionally
      await this.balanceSnapshotService?.recordTransactionSnapshot(
        {
          investmentId,
          investorId,
          tradeDealId: tradeDeal.id,
          entryType: InvestmentSnapshotEntryType.POSTING,
          transactionRef: `investment.confirm:${investmentId}:${stellarTxId}`,
          stellarTxId,
          deltaAmountUsd: investment.amountUsd,
          deltaTokens: investment.tokenAmount,
          reason: 'Investment confirmed on-chain',
        },
        manager,
      );

      const confirmedInvestments = await manager.find(Investment, {
        where: {
          tradeDealId: tradeDeal.id,
          status: InvestmentStatus.CONFIRMED,
        },
      });

      const newTotalInvested = confirmedInvestments.reduce(
        (sum, inv) => sum + Number(inv.amountUsd),
        0,
      );

      await manager.update(TradeDeal, tradeDeal.id, {
        totalInvested: newTotalInvested,
      });

      newFundingPercent = this.fundingPercent(
        newTotalInvested,
        Number(tradeDeal.totalValue),
      );

      if (newTotalInvested >= Number(tradeDeal.totalValue)) {
        // Generate application trace ID for authorized update
        const appTraceId = `app-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 10)}`;
        const result = await manager.update(
          TradeDeal,
          { id: tradeDeal.id, status: 'open' as TradeDealStatus },
          { status: 'funded' as TradeDealStatus, appTraceId },
        );
        becameFunded = (result.affected ?? 0) > 0;
      }
    });

    if (becameFunded) {
      this.sendFundedNotification(tradeDeal).catch(() => {});
    }

    // #1419 — Notify watchers when funding crosses 50%/75%/100% thresholds
    this.notifyWatchlistFundingChange(
      tradeDeal.id,
      previousFundingPercent,
      newFundingPercent,
    );

    // Trigger referral reward for first investment
    this.referralService?.triggerReward(investorId)?.catch(() => {});

    await this.eventStore?.append(
      investmentId,
      'InvestmentActivated',
      {
        stellarTxId,
        feeBreakdown: latestBreakdown.feeBreakdown,
        feeBreakdownVersion: latestBreakdown.feeBreakdownVersion,
      },
      investorId,
    );

    this.notificationsGateway?.publishInvestmentConfirmed({
      userId: investorId,
      dealId: tradeDeal.id,
      investmentId,
      title: 'Investment confirmed',
      message: 'Your investment has been confirmed on-chain',
    });

    if (becameFunded) {
      this.notificationsGateway?.publishDealStatusChanged({
        dealId: tradeDeal.id,
        status: 'funded',
        title: 'Deal status changed',
        message: 'The deal is now fully funded',
      });
    }

    // Return the updated investment by fetching it from the database
    const updatedInvestment = await this.investmentRepo.findOne({
      where: { id: investmentId },
    });
    return updatedInvestment!;
  }

  async markInvestmentFailed(
    investmentId: string,
    actorId?: string,
  ): Promise<void> {
    await this.investmentRepo.update(investmentId, {
      status: InvestmentStatus.FAILED,
    });
    await this.eventStore?.append(
      investmentId,
      'InvestmentFailedEscrow',
      {},
      actorId,
    );
  }

  async startRelease(investmentId: string, actorId?: string): Promise<void> {
    await this.investmentRepo.update(investmentId, {
      status: InvestmentStatus.RELEASING,
    });
    await this.eventStore?.append(
      investmentId,
      'InvestmentReleaseStarted',
      {},
      actorId,
    );
  }

  async completeInvestment(
    investmentId: string,
    actorId?: string,
  ): Promise<void> {
    await this.investmentRepo.update(investmentId, {
      status: InvestmentStatus.COMPLETED,
    });
    await this.eventStore?.append(
      investmentId,
      'InvestmentCompleted',
      {},
      actorId,
    );
  }

  async cancelInvestment(
    investmentId: string,
    actorId?: string,
    reason?: string,
  ): Promise<void> {
    await this.investmentRepo.update(investmentId, {
      status: InvestmentStatus.CANCELLED,
    });
    await this.eventStore?.append(
      investmentId,
      'InvestmentCancelledByUser',
      { reason },
      actorId,
    );
  }

  /**
   * Refunds a confirmed investment transactionally and appends an immutable
   * compensating REVERSAL balance snapshot without mutating historical entries (#1492).
   */
  async refundInvestment(
    investmentId: string,
    reversalRef: string,
    reason: string,
    actorId?: string,
  ): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const investment = await manager.findOne(Investment, {
        where: { id: investmentId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!investment) {
        throw new NotFoundException('Investment not found.');
      }

      await manager.update(Investment, investmentId, {
        status: InvestmentStatus.REFUNDED,
      });

      if (this.balanceSnapshotService) {
        const history =
          await this.balanceSnapshotService.getSnapshotHistory(investmentId);
        const postingSnapshot = history.find(
          (s) => s.entryType === InvestmentSnapshotEntryType.POSTING,
        );
        if (postingSnapshot) {
          await this.balanceSnapshotService.recordReversalSnapshot(
            postingSnapshot.id,
            reversalRef,
            reason,
            manager,
          );
        }
      }
    });

    await this.eventStore?.append(
      investmentId,
      'InvestmentRefunded',
      { reversalRef, reason },
      actorId,
    );
  }

  /**
   * Investor self-service soft-cancel within the cooling-off window (#788).
   *
   * Only allowed while the investment is still PENDING — that's the window
   * before `fundEscrow`/`confirmInvestment` has moved any real funds
   * on-chain (see those methods' own PENDING-only guards), so there is
   * nothing to reverse on the escrow side for the common case: no signed
   * XDR has been submitted yet, so no on-chain transfer to unwind.
   *
   * The one real race this closes: `fundEscrow`'s async path (signed XDR
   * queued for submission) leaves the investment PENDING until the queued
   * job confirms it — so a naive check-then-update could still cancel an
   * investment whose on-chain payment is already in flight. The atomic
   * conditional update below (`WHERE id = ? AND status = 'pending'`) means
   * cancel can only ever "win" if nothing else has already moved the status
   * off PENDING; if the funding job wins the race instead, this method
   * reports the investment as no longer cancellable rather than silently
   * cancelling a position that just got funded. See the matching guard
   * added to the queue processor (queue.processor.ts's investment.fund
   * handler) that skips submitting the on-chain transfer if the investment
   * was cancelled before the job ran.
   */
  async requestCoolingOffCancel(
    investorId: string,
    investmentId: string,
    reason?: string,
  ): Promise<Investment> {
    const investment = await this.investmentRepo.findOne({
      where: { id: investmentId },
    });
    if (!investment) {
      throw new NotFoundException('Investment not found.');
    }
    if (investment.investorId !== investorId) {
      throw new ForbiddenException('You do not own this investment.');
    }
    if (investment.status !== InvestmentStatus.PENDING) {
      throw new UnprocessableEntityException({
        code: 'NOT_CANCELLABLE',
        message:
          'Only pending investments can be cancelled. This investment has ' +
          `already moved to "${investment.status}".`,
      });
    }

    const deadline = new Date(investment.createdAt);
    deadline.setHours(deadline.getHours() + this.coolingOffHours());
    if (new Date() > deadline) {
      throw new UnprocessableEntityException({
        code: 'COOLING_OFF_EXPIRED',
        message: `The ${this.coolingOffHours()}-hour cooling-off window for this investment has passed.`,
      });
    }

    const result = await this.investmentRepo.update(
      { id: investmentId, status: InvestmentStatus.PENDING },
      { status: InvestmentStatus.CANCELLED },
    );
    if (!result.affected) {
      // Lost the race with fundEscrow's queued confirmation between the
      // check above and this update — the investment is no longer PENDING.
      throw new UnprocessableEntityException({
        code: 'NOT_CANCELLABLE',
        message:
          'This investment started funding just now and can no longer be cancelled.',
      });
    }

    await this.eventStore?.append(
      investmentId,
      'InvestmentCancelledByUser',
      { reason, withinCoolingOff: true },
      investorId,
    );

    return (await this.investmentRepo.findOne({
      where: { id: investmentId },
    }))!;
  }

  async refundInvestment(
    investmentId: string,
    actorId?: string,
    reason?: string,
    idempotencyKey?: string,
  ): Promise<RefundAllocationResult> {
    const refundKey = idempotencyKey ?? `refund:${investmentId}`;

    return this.dataSource.transaction(async (manager) => {
      // Lock the investment row first so concurrent refund requests serialize.
      const investment = await manager.findOne(Investment, {
        where: { id: investmentId },
        lock: { mode: 'pessimistic_write' },
      });

      if (!investment) {
        throw new NotFoundException('Investment not found.');
      }

      // Idempotency guard: if this refund request was already allocated,
      // return the stored original result without re-applying adjustments.
      const existingAllocation = await manager.findOne(RefundAllocation, {
        where: { idempotencyKey: refundKey },
      });
      if (existingAllocation) {
        return {
          investmentId: existingAllocation.investmentId,
          investorId: existingAllocation.investorId,
          tradeDealId: existingAllocation.tradeDealId,
          amountUsd: Number(existingAllocation.amountUsd),
          tokenAmount: existingAllocation.tokenAmount,
          idempotencyKey: existingAllocation.idempotencyKey,
          alreadyApplied: true,
        };
      }

      // Lock the investor and deal balance rows in a deterministic order to
      // avoid deadlocks between concurrent refund/distribution requests.
      const investor = await manager.findOne(User, {
        where: { id: investment.investorId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!investor) {
        throw new NotFoundException('Investor not found.');
      }

      const tradeDeal = await manager.findOne(TradeDeal, {
        where: { id: investment.tradeDealId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!tradeDeal) {
        throw new NotFoundException('Trade deal not found.');
      }

      const amountUsd = Number(investment.amountUsd);
      const tokenAmount = investment.tokenAmount;

      // Apply the balance adjustments exactly once inside the locked tx.
      await manager.update(Investment, investmentId, {
        status: InvestmentStatus.REFUNDED,
      });

      const newTotalInvested = Math.max(
        0,
        Number(tradeDeal.totalInvested ?? 0) - amountUsd,
      );
      await manager.update(TradeDeal, tradeDeal.id, {
        totalInvested: newTotalInvested,
      });

      const allocation = manager.create(RefundAllocation, {
        idempotencyKey: refundKey,
        investmentId,
        investorId: investment.investorId,
        tradeDealId: tradeDeal.id,
        amountUsd,
        tokenAmount,
        reason: reason ?? null,
        actorId: actorId ?? null,
      });
      await manager.save(allocation);

      // Emit exactly one audit allocation decision per refund, inside the tx.
      await manager.save(
        manager.create(RefundAuditEntry, {
          idempotencyKey: refundKey,
          investmentId,
          investorId: investment.investorId,
          tradeDealId: tradeDeal.id,
          decision: 'ALLOCATED',
          amountUsd,
          tokenAmount,
          reason: reason ?? null,
          actorId: actorId ?? null,
        }),
      );

      await this.eventStore?.append(
        investmentId,
        'InvestmentRefunded',
        { reason, idempotencyKey: refundKey },
        actorId,
      );

      return {
        investmentId,
        investorId: investment.investorId,
        tradeDealId: tradeDeal.id,
        amountUsd,
        tokenAmount,
        idempotencyKey: refundKey,
        alreadyApplied: false,
      };
    });
  }

  async reconcileStateFromEvents(investmentId: string): Promise<Investment> {
    if (!this.eventStore)
      throw new Error('InvestmentEventStore is not injected');
    const projection =
      await this.eventStore.rebuildStateFromEvents(investmentId);
    await this.investmentRepo.update(investmentId, {
      status: projection.status,
    });
    return (await this.investmentRepo.findOne({
      where: { id: investmentId },
    }))!;
  }

  async fundEscrow(
    investmentId: string,
    investorWalletAddress: string,
    signedXdr?: string,
  ): Promise<{
    status: 'queued' | 'confirmed';
    investmentId: string;
    stellarTxId?: string;
  }> {
    const investment = await this.investmentRepo.findOne({
      where: { id: investmentId },
      relations: ['tradeDeal'],
    });

    if (!investment) {
      throw new NotFoundException('Investment not found.');
    }

    if (investment.status !== InvestmentStatus.PENDING) {
      throw new UnprocessableEntityException({
        code: 'INVALID_STATUS',
        message: 'Only pending investments can be funded.',
      });
    }

    const deal = investment.tradeDeal;

    if (!deal.escrowPublicKey) {
      throw new UnprocessableEntityException({
        code: 'NO_ESCROW_ACCOUNT',
        message: 'Trade deal does not have an escrow account.',
      });
    }

    // If a signed XDR is provided (investor signed via Freighter), enqueue async job
    if (signedXdr) {
      await this.queueService.enqueueInvestmentFundTransactional(
        this.dataSource.manager,
        {
          investmentId,
          signedXdr,
          escrowPublicKey: deal.escrowPublicKey,
          encryptedEscrowSecret: deal.escrowSecretKey ?? '',
          assetCode: deal.tokenSymbol,
          tokenAmount: investment.tokenAmount,
          investorWallet: investorWalletAddress,
          amountUsd: Number(investment.amountUsd),
        },
      );
      // Return queued status — actual txId will be set when job completes
      return { status: 'queued', investmentId };
    }

    // Synchronous path (backend-signed, used in tests / MVP fallback)
    const stellarTxId = await this.stellarService.fundEscrow(
      deal.escrowPublicKey,
      investorWalletAddress,
      investment.amountUsd.toString(),
      deal.escrowSecretKey ?? undefined,
      deal.tokenSymbol,
      investment.tokenAmount,
      deal.id,
    );

    await this.confirmInvestment(
      investment.investorId,
      investmentId,
      stellarTxId,
    );

    return { status: 'confirmed', investmentId, stellarTxId };
  }

  private fundingPercent(totalInvested: number, totalValue: number): number {
    if (!Number.isFinite(totalValue) || totalValue <= 0) return 0;
    return (totalInvested / totalValue) * 100;
  }

  // Fire-and-forget — watchlist notification failures must not affect the
  // investment confirmation flow.
  private notifyWatchlistFundingChange(
    tradeDealId: string,
    previousPercent: number,
    newPercent: number,
  ): void {
    if (!this.watchlistService) return;
    this.watchlistService
      .notifyFundingProgress(tradeDealId, previousPercent, newPercent)
      .catch((err) => {
        console.error(
          '[InvestmentsService] Failed to notify watchlist funding change',
          err,
        );
      });
  }

  private async sendFundedNotification(tradeDeal: TradeDeal): Promise<void> {
    try {
      const investments = await this.investmentRepo.find({
        where: {
          tradeDealId: tradeDeal.id,
          status: InvestmentStatus.CONFIRMED,
        },
        relations: ['investor'],
      });
      await this.queueService.enqueueDealFundedTransactional(
        this.dataSource.manager,
        {
          tradeDealId: tradeDeal.id,
          commodity: tradeDeal.commodity,
          totalValue: Number(tradeDeal.totalValue),
          investors: investments.map((inv) => ({
            email: inv.investor?.email ?? '',
            tokenAmount: inv.tokenAmount,
          })),
        },
      );
    } catch {
      // non-critical — log and swallow
    }
  }

  async getInvestmentById(id: string): Promise<Investment | null> {
    return this.investmentRepo.findOne({
      where: { id },
      relations: ['tradeDeal'],
    });
  }

  async getInvestmentsByTradeDeal(
    tradeDealId: string,
    query: PaginationQuery = {},
  ): Promise<PaginatedResult<Investment>> {
    const { page, limit, skip } = normalizePagination(query);
    const [data, total] = await this.investmentRepo.findAndCount({
      where: { tradeDealId },
      relations: ['investor', 'tradeDeal'],
      order: { createdAt: 'DESC' },
      skip,
      take: limit,
    });

    return toPaginatedResult(data, total, page, limit);
  }

  async getInvestmentsByInvestor(
    investorId: string,
    query: PaginationQuery = {},
  ): Promise<PaginatedResult<Investment>> {
    const { page, limit, skip } = normalizePagination(query);
    const [data, total] = await this.investmentRepo.findAndCount({
      where: { investorId },
      relations: ['investor', 'tradeDeal'],
      order: { createdAt: 'DESC' },
      skip,
      take: limit,
    });

    return toPaginatedResult(data, total, page, limit);
  }

  /**
   * Returns the investor's active (non-terminal) investments together with
   * their trade deal relations. Used by the stress-testing simulation to
   * build a portfolio exposure snapshot (commodity, region, amount).
   */
  async getActiveHoldingsForInvestor(
    investorId: string,
  ): Promise<Investment[]> {
    return this.investmentRepo.find({
      where: [
        { investorId, status: InvestmentStatus.PENDING },
        { investorId, status: InvestmentStatus.CONFIRMED },
        { investorId, status: InvestmentStatus.RELEASING },
      ],
      relations: ['tradeDeal'],
      order: { createdAt: 'DESC' },
    });
  }
}
