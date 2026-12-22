import { Injectable } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import { FxRateService, SupportedCurrency } from '../stellar/fx-rate.service';
import {
  LocalCurrencyEquivalentDto,
  DualCurrencyAmountDto,
  FeeBreakdownWithCurrencyDto,
} from './dto/local-currency-equivalent.dto';

/**
 * A single exchange rate snapshot shared by every amount in a planner view.
 * Using one snapshot guarantees all converted amounts are consistent.
 */
export interface ExchangeRateSnapshot {
  currency: SupportedCurrency;
  rate: number;
  rateTimestamp: string;
}

/**
 * A planner amount converted using a shared rate snapshot.
 */
export interface PlannerCurrencyAmount {
  usdAmount: number;
  localAmount: number;
  localCurrency: SupportedCurrency;
  exchangeRate: number;
  rateTimestamp: string;
  formatted: string;
  formattedWithDisclaimer: string;
}

/**
 * Service for converting investment amounts to local currencies
 * Integrates with FxRateService to get live exchange rates
 */
@Injectable()
export class CurrencyConverterService {
  constructor(
    private readonly fxRateService: FxRateService,
    private readonly logger: PinoLogger,
  ) {
    (this.logger as any).setContext(CurrencyConverterService.name);
  }

  /**
   * Fetch a single exchange rate snapshot for a currency.
   * Returns null if the currency is unsupported or the rate is invalid.
   */
  async getRateSnapshot(
    targetCurrency?: SupportedCurrency,
  ): Promise<ExchangeRateSnapshot | null> {
    if (!targetCurrency) {
      return null;
    }

    try {
      const rates = await this.fxRateService.getExchangeRates();
      const rate = rates[targetCurrency];

      if (!rate || rate <= 0) {
        this.logger.warn(
          { targetCurrency, rate },
          'Invalid exchange rate received',
        );
        return null;
      }

      return {
        currency: targetCurrency,
        rate,
        rateTimestamp: new Date().toISOString(),
      };
    } catch (error) {
      this.logger.warn(
        {
          error: error instanceof Error ? error.message : String(error),
          targetCurrency,
        },
        'Failed to fetch exchange rate snapshot',
      );
      return null;
    }
  }

  /**
   * Convert a USD amount using an already-fetched rate snapshot.
   * Returns null for non-positive amounts or invalid snapshots.
   */
  convertWithSnapshot(
    usdAmount: number,
    snapshot?: ExchangeRateSnapshot | null,
  ): LocalCurrencyEquivalentDto | null {
    if (!snapshot || usdAmount <= 0) {
      return null;
    }

    if (!snapshot.rate || snapshot.rate <= 0) {
      this.logger.warn(
        { targetCurrency: snapshot.currency, rate: snapshot.rate },
        'Invalid exchange rate snapshot',
      );
      return null;
    }

    return {
      currency: snapshot.currency,
      amount: Number((usdAmount * snapshot.rate).toFixed(2)),
      rate: snapshot.rate,
      rateTimestamp: snapshot.rateTimestamp,
    };
  }

  /**
   * Convert USD amount to a local currency equivalent
   * Returns null if conversion fails (invalid currency, rates unavailable, etc.)
   */
  async convertToLocalEquivalent(
    usdAmount: number,
    targetCurrency?: SupportedCurrency,
  ): Promise<LocalCurrencyEquivalentDto | null> {
    if (!targetCurrency || usdAmount <= 0) {
      return null;
    }

    const snapshot = await this.getRateSnapshot(targetCurrency);
    return this.convertWithSnapshot(usdAmount, snapshot);
  }

  /**
   * Convert multiple planner amounts using a single shared rate snapshot so
   * that every displayed amount uses the same rate and timestamp.
   * Returns null if the currency is unsupported or rates are unavailable.
   */
  async convertPlannerAmounts(
    amounts: Record<string, number>,
    targetCurrency?: SupportedCurrency,
  ): Promise<Record<string, PlannerCurrencyAmount> | null> {
    if (!targetCurrency) {
      return null;
    }

    const snapshot = await this.getRateSnapshot(targetCurrency);
    if (!snapshot) {
      return null;
    }

    const result: Record<string, PlannerCurrencyAmount> = {};
    for (const [key, amount] of Object.entries(amounts)) {
      const equivalent = this.convertWithSnapshot(amount, snapshot);
      if (!equivalent) {
        continue;
      }

      const formatted = `${amount} USDC (~${equivalent.amount.toLocaleString()} ${equivalent.currency})`;
      const dateStr = new Date(equivalent.rateTimestamp).toLocaleString(
        'en-US',
        {
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
          timeZone: 'UTC',
        },
      );

      result[key] = {
        usdAmount: amount,
        localAmount: equivalent.amount,
        localCurrency: equivalent.currency,
        exchangeRate: equivalent.rate,
        rateTimestamp: equivalent.rateTimestamp,
        formatted,
        formattedWithDisclaimer: `${formatted} - Rates updated ${dateStr} UTC`,
      };
    }

    return Object.keys(result).length > 0 ? result : null;
  }

  /**
   * Create a dual currency display format
   * Example output: "50 USDC (~6,500 KES)"
   */
  async createDualCurrencyAmount(
    usdAmount: number,
    localCurrency?: SupportedCurrency,
  ): Promise<DualCurrencyAmountDto | null> {
    if (!localCurrency) {
      return null;
    }

    const equivalent = await this.convertToLocalEquivalent(
      usdAmount,
      localCurrency,
    );
    if (!equivalent) {
      return null;
    }

    const formatted = `${usdAmount} USDC (~${equivalent.amount.toLocaleString()} ${localCurrency})`;
    const dateStr = new Date(equivalent.rateTimestamp).toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'UTC',
    });
    const formattedWithDisclaimer = `${formatted} - Rates updated ${dateStr} UTC`;

    return {
      usdAmount,
      localAmount: equivalent.amount,
      localCurrency: equivalent.currency,
      exchangeRate: equivalent.rate,
      formatted,
      formattedWithDisclaimer,
    };
  }

  /**
   * Create fee breakdown with local currency equivalents
   */
  async createFeeBreakdownWithCurrency(
    grossUsd: number,
    totalFeesUsd: number,
    netUsd: number,
    localCurrency?: SupportedCurrency,
  ): Promise<FeeBreakdownWithCurrencyDto> {
    // Use a single rate snapshot so all fee amounts share the same rate/timestamp
    const snapshot = await this.getRateSnapshot(localCurrency);
    const grossLocal = this.convertWithSnapshot(grossUsd, snapshot);
    const totalFeesLocal = this.convertWithSnapshot(totalFeesUsd, snapshot);
    const netLocal = this.convertWithSnapshot(netUsd, snapshot);

    return {
      grossAmountUsd: grossUsd,
      grossAmountLocal: grossLocal || undefined,
      totalFeesUsd,
      totalFeesLocal: totalFeesLocal || undefined,
      netAmountUsd: netUsd,
      netAmountLocal: netLocal || undefined,
    };
  }

  /**
   * Batch convert multiple amounts to local currency
   */
  async convertMultipleAmounts(
    amounts: Record<string, number>,
    targetCurrency?: SupportedCurrency,
  ): Promise<Record<string, number> | null> {
    if (!targetCurrency) {
      return null;
    }

    try {
      const snapshot = await this.getRateSnapshot(targetCurrency);
      if (!snapshot) {
        return null;
      }

      const result: Record<string, number> = {};
      for (const [key, amount] of Object.entries(amounts)) {
        const localAmount = this.convertWithSnapshot(amount, snapshot);
        if (localAmount) {
          result[key] = localAmount.amount;
        }
      }
      return Object.keys(result).length > 0 ? result : null;
    } catch (error) {
      this.logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'Failed to batch convert amounts',
      );
      return null;
    }
  }
}
