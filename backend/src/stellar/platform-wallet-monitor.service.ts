import { Injectable, Logger } from '@nestjs/common';
import axios from 'axios';

export interface WalletAlertStatus {
  publicKey: string;
  balanceXLM: number;
  alertLevel: 'none' | 'warning' | 'critical';
  pagerDutySeverity?: 'warning' | 'error' | 'critical';
  slackNotified: boolean;
}

export type TreasuryAccountRole =
  | 'fee-wallet'
  | 'payout-wallet'
  | 'settlement-wallet'
  | 'reserve-wallet';

export interface TreasuryAccountConfig {
  accountId: string;
  role: TreasuryAccountRole;
  currency: string;
  horizonUrl?: string;
  /** Optional per-account override of the warning threshold (in currency units). */
  warningThreshold?: number;
  /** Optional per-account override of the critical threshold (in currency units). */
  criticalThreshold?: number;
}

export interface PendingSettlement {
  accountId: string;
  currency: string;
  amount: number;
  /** ISO timestamp when the settlement is expected to be credited. */
  expectedAt?: string;
}

export interface ScheduledPayout {
  accountId: string;
  currency: string;
  amount: number;
  /** ISO timestamp when the payout is scheduled to be debited. */
  scheduledAt?: string;
}

export interface TreasuryForecast {
  accountId: string;
  maskedAccountId: string;
  role: TreasuryAccountRole;
  currency: string;
  currentBalance: number;
  pendingSettlements: number;
  scheduledPayouts: number;
  projectedBalance: number;
  projectedShortfall: number;
  warningThreshold: number;
  criticalThreshold: number;
  alertLevel: 'none' | 'warning' | 'critical';
  degraded: boolean;
  degradedReason?: string;
}

export interface TreasuryAlert {
  accountId: string;
  maskedAccountId: string;
  role: TreasuryAccountRole;
  currency: string;
  alertLevel: 'warning' | 'critical';
  projectedBalance: number;
  projectedShortfall: number;
  warningThreshold: number;
  criticalThreshold: number;
  message: string;
  degraded: boolean;
}

export interface TreasuryForecastOptions {
  /** Payout horizon in hours; settlements/payouts outside the horizon are ignored. */
  horizonHours?: number;
  /** Reference time used for horizon filtering (defaults to now). */
  now?: Date;
}

export interface TreasuryForecastResult {
  forecasts: TreasuryForecast[];
  alerts: TreasuryAlert[];
  degraded: boolean;
  degradedReasons: string[];
}

const DEFAULT_WARNING_THRESHOLD = 50;
const DEFAULT_CRITICAL_THRESHOLD = 10;
const DEFAULT_HORIZON_HOURS = 24;
const MASK_VISIBLE_CHARS = 4;

/**
 * Masks an account identifier or secret so only a short, non-sensitive suffix
 * remains visible. Never returns the full value.
 */
export function maskIdentifier(value: string | undefined | null): string {
  if (!value) {
    return '****';
  }
  const trimmed = String(value);
  if (trimmed.length <= MASK_VISIBLE_CHARS) {
    return '*'.repeat(trimmed.length);
  }
  const visible = trimmed.slice(-MASK_VISIBLE_CHARS);
  return `${'*'.repeat(Math.min(trimmed.length - MASK_VISIBLE_CHARS, 8))}${visible}`;
}

@Injectable()
export class PlatformWalletMonitorService {
  private readonly logger = new Logger(PlatformWalletMonitorService.name);

  private readonly treasuryAccounts = new Map<string, TreasuryAccountConfig>();
  private readonly currencyThresholds = new Map<string, { warning: number; critical: number }>();
  private readonly pendingSettlements: PendingSettlement[] = [];
  private readonly scheduledPayouts: ScheduledPayout[] = [];

  /**
   * Registers a treasury account for automated balance forecasting/alerts.
   */
  registerTreasuryAccount(config: TreasuryAccountConfig): void {
    this.treasuryAccounts.set(config.accountId, config);
  }

  /**
   * Configures default warning/critical thresholds for a currency. Per-account
   * thresholds take precedence over currency defaults.
   */
  setCurrencyThresholds(currency: string, warning: number, critical: number): void {
    this.currencyThresholds.set(currency.toUpperCase(), { warning, critical });
  }

  /**
   * Records pending settlements that will credit treasury accounts.
   */
  addPendingSettlements(settlements: PendingSettlement[]): void {
    this.pendingSettlements.push(...settlements);
  }

  /**
   * Records scheduled payouts that will debit treasury accounts.
   */
  addScheduledPayouts(payouts: ScheduledPayout[]): void {
    this.scheduledPayouts.push(...payouts);
  }

  clearTreasuryData(): void {
    this.pendingSettlements.length = 0;
    this.scheduledPayouts.length = 0;
  }

  private resolveThresholds(
    account: TreasuryAccountConfig,
  ): { warning: number; critical: number } {
    const currencyDefaults = this.currencyThresholds.get(account.currency.toUpperCase());
    const warning =
      account.warningThreshold ?? currencyDefaults?.warning ?? DEFAULT_WARNING_THRESHOLD;
    const critical =
      account.criticalThreshold ?? currencyDefaults?.critical ?? DEFAULT_CRITICAL_THRESHOLD;
    return { warning, critical };
  }

  private isWithinHorizon(
    timestamp: string | undefined,
    now: Date,
    horizonHours: number,
  ): boolean {
    if (!timestamp) {
      return true;
    }
    const parsed = new Date(timestamp).getTime();
    if (Number.isNaN(parsed)) {
      return true;
    }
    const horizonEnd = now.getTime() + horizonHours * 60 * 60 * 1000;
    return parsed <= horizonEnd;
  }

  private async fetchAccountBalance(
    account: TreasuryAccountConfig,
  ): Promise<{ balance: number; degraded: boolean; reason?: string }> {
    const horizonUrl = account.horizonUrl ?? 'https://horizon-testnet.stellar.org';
    try {
      const res = await axios.get(`${horizonUrl}/accounts/${account.accountId}`);
      const balances: any[] = res.data?.balances ?? [];
      const currency = account.currency.toUpperCase();
      if (currency === 'XLM' || currency === 'NATIVE') {
        const native = balances.find((b: any) => b.asset_type === 'native');
        return { balance: native ? parseFloat(native.balance) : 0, degraded: false };
      }
      const match = balances.find(
        (b: any) =>
          b.asset_type !== 'native' &&
          (b.asset_code ?? '').toUpperCase() === currency,
      );
      return { balance: match ? parseFloat(match.balance) : 0, degraded: false };
    } catch (err: any) {
      const reason = `balance provider failure for ${maskIdentifier(account.accountId)}: ${err?.message ?? 'unknown error'}`;
      this.logger.error(reason);
      return { balance: 0, degraded: true, reason };
    }
  }

  /**
   * Projects treasury account balances over the payout horizon and produces
   * alerts for accounts whose projected balance falls below configured
   * thresholds. Provider failures degrade gracefully rather than throwing.
   */
  async forecastTreasuryBalances(
    options: TreasuryForecastOptions = {},
  ): Promise<TreasuryForecastResult> {
    const horizonHours = options.horizonHours ?? DEFAULT_HORIZON_HOURS;
    const now = options.now ?? new Date();
    const forecasts: TreasuryForecast[] = [];
    const alerts: TreasuryAlert[] = [];
    const degradedReasons: string[] = [];

    for (const account of this.treasuryAccounts.values()) {
      const currency = account.currency.toUpperCase();
      const { balance, degraded, reason } = await this.fetchAccountBalance(account);
      if (degraded && reason) {
        degradedReasons.push(reason);
      }

      const pending = this.pendingSettlements
        .filter(
          (s) =>
            s.accountId === account.accountId &&
            s.currency.toUpperCase() === currency &&
            this.isWithinHorizon(s.expectedAt, now, horizonHours),
        )
        .reduce((sum, s) => sum + s.amount, 0);

      const payouts = this.scheduledPayouts
        .filter(
          (p) =>
            p.accountId === account.accountId &&
            p.currency.toUpperCase() === currency &&
            this.isWithinHorizon(p.scheduledAt, now, horizonHours),
        )
        .reduce((sum, p) => sum + p.amount, 0);

      const projectedBalance = balance + pending - payouts;
      const { warning, critical } = this.resolveThresholds(account);
      const projectedShortfall = Math.max(0, warning - projectedBalance);

      let alertLevel: 'none' | 'warning' | 'critical' = 'none';
      if (projectedBalance < critical) {
        alertLevel = 'critical';
      } else if (projectedBalance < warning) {
        alertLevel = 'warning';
      }

      const maskedAccountId = maskIdentifier(account.accountId);
      const forecast: TreasuryForecast = {
        accountId: account.accountId,
        maskedAccountId,
        role: account.role,
        currency,
        currentBalance: balance,
        pendingSettlements: pending,
        scheduledPayouts: payouts,
        projectedBalance,
        projectedShortfall,
        warningThreshold: warning,
        criticalThreshold: critical,
        alertLevel,
        degraded,
        degradedReason: reason,
      };
      forecasts.push(forecast);

      if (alertLevel !== 'none') {
        const message =
          `Treasury ${account.role} account ${maskedAccountId} (${currency}) ` +
          `projected balance ${projectedBalance.toFixed(2)} is below ${alertLevel} threshold ` +
          `${(alertLevel === 'critical' ? critical : warning).toFixed(2)}; ` +
          `projected shortfall ${projectedShortfall.toFixed(2)} ${currency}`;
        if (alertLevel === 'critical') {
          this.logger.error(message);
        } else {
          this.logger.warn(message);
        }
        alerts.push({
          accountId: account.accountId,
          maskedAccountId,
          role: account.role,
          currency,
          alertLevel,
          projectedBalance,
          projectedShortfall,
          warningThreshold: warning,
          criticalThreshold: critical,
          message,
          degraded,
        });
      }
    }

    return {
      forecasts,
      alerts,
      degraded: degradedReasons.length > 0,
      degradedReasons,
    };
  }

  classifyBalance(balanceXLM: number): 'none' | 'warning' | 'critical' {
    if (balanceXLM < 10) {
      return 'critical';
    }
    if (balanceXLM < 50) {
      return 'warning';
    }
    return 'none';
  }

  async checkPlatformWalletBalance(
    publicKey: string,
    horizonUrl: string = 'https://horizon-testnet.stellar.org',
  ): Promise<WalletAlertStatus> {
    try {
      const res = await axios.get(`${horizonUrl}/accounts/${publicKey}`);
      const nativeBalance = res.data?.balances?.find((b: any) => b.asset_type === 'native');
      const balanceXLM = nativeBalance ? parseFloat(nativeBalance.balance) : 0;

      const alertLevel = this.classifyBalance(balanceXLM);

      if (alertLevel === 'critical') {
        this.logger.error(`CRITICAL: Platform fee wallet ${maskIdentifier(publicKey)} low reserve! Balance: ${balanceXLM} XLM < 10 XLM`);
        return {
          publicKey,
          balanceXLM,
          alertLevel: 'critical',
          pagerDutySeverity: 'critical',
          slackNotified: true,
        };
      } else if (alertLevel === 'warning') {
        this.logger.warn(`WARNING: Platform fee wallet ${maskIdentifier(publicKey)} reserve low. Balance: ${balanceXLM} XLM < 50 XLM`);
        return {
          publicKey,
          balanceXLM,
          alertLevel: 'warning',
          pagerDutySeverity: 'warning',
          slackNotified: true,
        };
      }

      return {
        publicKey,
        balanceXLM,
        alertLevel: 'none',
        slackNotified: false,
      };
    } catch (err: any) {
      this.logger.error(`Failed to fetch balance for platform wallet ${maskIdentifier(publicKey)}: ${err.message}`);
      return {
        publicKey,
        balanceXLM: 0,
        alertLevel: 'critical',
        pagerDutySeverity: 'critical',
        slackNotified: true,
      };
    }
  }
}
