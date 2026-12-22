import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, LessThanOrEqual, MoreThan, IsNull } from 'typeorm';
import {
  FeeConfiguration,
  FeeType,
  InvestorTier,
} from '../database/entities/fee-configuration.entity';
import { User } from '../auth/entities/user.entity';

/**
 * Represents a single calculated fee line item
 */
export interface FeeLineItem {
  type: FeeType;
  description: string;
  ratePercent: number;
  amount: number; // in USD (major units, derived from minor units)
  amountMinor: number; // in minor units (cents), exact integer
  effectiveFrom: Date;
}

/**
 * Disclosure of the fee rules and exceptions applied to a breakdown
 */
export interface FeeRuleDisclosure {
  feeType: FeeType;
  description: string;
  ratePercent: number;
  effectiveFrom: Date;
  effectiveTo: Date | null;
  appliesTo: 'gross' | 'net';
  exception: string | null;
}

/**
 * Complete fee breakdown for an investment
 */
export interface FeeBreakdown {
  grossAmount: number; // Original investment amount (USD)
  grossAmountMinor: number; // Original investment amount in minor units (cents)
  platformOriginationFee: FeeLineItem | null;
  platformSuccessFee: FeeLineItem | null; // Estimated based on configuration
  investorEntryFee: FeeLineItem | null;
  earlyExitFee: FeeLineItem | null;
  totalFees: number; // Sum of all fee line items (USD)
  totalFeesMinor: number; // Sum of all fee line items in minor units (cents)
  netInvestmentAmount: number; // Amount actually invested after entry fees (USD)
  netInvestmentAmountMinor: number; // Amount actually invested in minor units (cents)
  breakdown: FeeLineItem[];
  rules: FeeRuleDisclosure[];
  exceptions: string[];
}

/**
 * Configuration for fee calculation
 */
export interface FeeCalculationConfig {
  dealType: string; // Commodity name from TradeDeal
  investorTier: InvestorTier;
  grossAmount: number; // Investment amount in USD
  isEarlyExit?: boolean; // If true, apply early exit fee instead of normal fees
  referenceDate?: Date; // Date to check fee effectiveness (default: now)
}

@Injectable()
export class FeeCalculatorService {
  constructor(
    @InjectRepository(FeeConfiguration)
    private readonly feeConfigRepo: Repository<FeeConfiguration>,
  ) {}

  /**
   * Calculate complete fee breakdown for an investment.
   *
   * All arithmetic is performed in integer minor units (cents) so that the
   * gross, fee, and net amounts always reconcile without floating-point drift.
   */
  async calculateFeeBreakdown(
    config: FeeCalculationConfig,
  ): Promise<FeeBreakdown> {
    const referenceDate = config.referenceDate || new Date();
    const breakdown: FeeLineItem[] = [];
    const rules: FeeRuleDisclosure[] = [];
    const exceptions: string[] = [];
    let totalFeesMinor = 0;

    const grossAmountMinor = this.toMinorUnits(config.grossAmount);

    // Get applicable fee configurations
    const fees = await this.getApplicableFees(
      config.dealType,
      config.investorTier,
      referenceDate,
    );

    if (!fees || fees.length === 0) {
      throw new NotFoundException(
        `No fee configuration found for deal type "${config.dealType}" and tier "${config.investorTier}"`,
      );
    }

    let platformOriginationFee: FeeLineItem | null = null;
    let platformSuccessFee: FeeLineItem | null = null;
    let investorEntryFee: FeeLineItem | null = null;
    let earlyExitFee: FeeLineItem | null = null;

    // Process each fee type
    for (const feeConfig of fees) {
      if (config.isEarlyExit && feeConfig.feeType !== FeeType.EARLY_EXIT) {
        // Skip non-early-exit fees if this is an early exit
        exceptions.push(
          `${this.getDefaultFeeDescription(feeConfig.feeType, feeConfig.investorTier)} is not applied because this is an early exit.`,
        );
        continue;
      }

      if (!config.isEarlyExit && feeConfig.feeType === FeeType.EARLY_EXIT) {
        // Skip early exit fee if this is normal investment
        exceptions.push(
          'Early exit penalty fee is not applied because this is a standard investment.',
        );
        continue;
      }

      const lineItem = this.calculateFeeLineItem(feeConfig, grossAmountMinor);
      breakdown.push(lineItem);
      totalFeesMinor += lineItem.amountMinor;

      rules.push({
        feeType: feeConfig.feeType,
        description: lineItem.description,
        ratePercent: feeConfig.ratePercent,
        effectiveFrom: feeConfig.effectiveFrom,
        effectiveTo: feeConfig.effectiveTo ?? null,
        appliesTo: 'gross',
        exception: null,
      });

      // Categorize by fee type
      switch (feeConfig.feeType) {
        case FeeType.PLATFORM_ORIGINATION:
          platformOriginationFee = lineItem;
          break;
        case FeeType.PLATFORM_SUCCESS:
          platformSuccessFee = lineItem;
          break;
        case FeeType.INVESTOR_ENTRY:
          investorEntryFee = lineItem;
          break;
        case FeeType.EARLY_EXIT:
          earlyExitFee = lineItem;
          break;
      }
    }

    // Net investment amount = gross - entry fees (only entry fees reduce the amount invested)
    const investorEntryFeeMinor = investorEntryFee?.amountMinor || 0;
    const netInvestmentAmountMinor = grossAmountMinor - investorEntryFeeMinor;

    return {
      grossAmount: this.toMajorUnits(grossAmountMinor),
      grossAmountMinor,
      platformOriginationFee,
      platformSuccessFee,
      investorEntryFee,
      earlyExitFee,
      totalFees: this.toMajorUnits(totalFeesMinor),
      totalFeesMinor,
      netInvestmentAmount: this.toMajorUnits(netInvestmentAmountMinor),
      netInvestmentAmountMinor,
      breakdown,
      rules,
      exceptions,
    };
  }

  /**
   * Get all applicable fees for a deal type and investor tier at a given date
   */
  private async getApplicableFees(
    dealType: string,
    investorTier: InvestorTier,
    referenceDate: Date,
  ): Promise<FeeConfiguration[]> {
    return await this.feeConfigRepo.find({
      where: [
        {
          dealType,
          investorTier,
          effectiveFrom: LessThanOrEqual(referenceDate),
          effectiveTo: MoreThan(referenceDate),
        },
        {
          dealType,
          investorTier,
          effectiveFrom: LessThanOrEqual(referenceDate),
          effectiveTo: IsNull(),
        },
      ],
      order: {
        feeType: 'ASC',
      },
    });
  }

  /**
   * Convert a major-unit USD amount to integer minor units (cents).
   * Uses string-based scaling to avoid binary floating-point drift.
   */
  private toMinorUnits(amount: number): number {
    if (!Number.isFinite(amount)) {
      throw new Error(`Invalid monetary amount: ${amount}`);
    }
    return Math.round(Number((amount * 100).toFixed(6)));
  }

  /**
   * Convert integer minor units (cents) back to a major-unit USD amount.
   */
  private toMajorUnits(amountMinor: number): number {
    return amountMinor / 100;
  }

  /**
   * Calculate a single fee line item based on configuration.
   * The base amount is supplied in minor units; the result is rounded to the
   * nearest minor unit using half-up rounding on exact integer arithmetic.
   */
  private calculateFeeLineItem(
    config: FeeConfiguration,
    baseAmountMinor: number,
  ): FeeLineItem {
    const rateBasisPoints = Math.round(config.ratePercent * 100);
    // amountMinor = baseAmountMinor * ratePercent / 100
    //             = baseAmountMinor * rateBasisPoints / 10000
    const numerator = baseAmountMinor * rateBasisPoints;
    const amountMinor = Math.floor((numerator + 5000) / 10000);

    return {
      type: config.feeType,
      description:
        config.description ||
        this.getDefaultFeeDescription(config.feeType, config.investorTier),
      ratePercent: config.ratePercent,
      amount: this.toMajorUnits(amountMinor),
      amountMinor,
      effectiveFrom: config.effectiveFrom,
    };
  }

  /**
   * Get default description for a fee type if not provided
   */
  private getDefaultFeeDescription(
    feeType: FeeType,
    tier: InvestorTier,
  ): string {
    const descriptions: Record<FeeType, string> = {
      [FeeType.PLATFORM_ORIGINATION]: 'Platform origination fee',
      [FeeType.PLATFORM_SUCCESS]: 'Platform success fee',
      [FeeType.INVESTOR_ENTRY]: `Investor entry fee (${tier})`,
      [FeeType.EARLY_EXIT]: 'Early exit penalty fee',
    };
    return descriptions[feeType] || 'Fee';
  }

  /**
   * Get investor tier from user role (can be extended with user attributes)
   * For now: admin/company_admin -> institutional, no role -> retail
   * This can be extended to check user profile for tier information
   */
  getInvestorTierFromUser(user: User): InvestorTier {
    // Simple mapping - can be extended to check user account tier
    // In production, this might look up user subscription level, AUM, etc.
    if (user.role === 'company_admin' || user.role === 'admin') {
      return InvestorTier.INSTITUTIONAL;
    }

    // Default to retail unless we have a way to know otherwise
    return InvestorTier.RETAIL;
  }

  /**
   * Validate that a deal type has fee configurations
   */
  async validateDealTypeHasConfigurations(
    dealType: string,
    referenceDate?: Date,
  ): Promise<boolean> {
    const date = referenceDate || new Date();
    const count = await this.feeConfigRepo.count({
      where: [
        {
          dealType,
          effectiveFrom: LessThanOrEqual(date),
          effectiveTo: MoreThan(date),
        },
        {
          dealType,
          effectiveFrom: LessThanOrEqual(date),
          effectiveTo: IsNull(),
        },
      ],
    });
    return count > 0;
  }
}
