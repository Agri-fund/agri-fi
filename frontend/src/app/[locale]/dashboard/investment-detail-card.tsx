'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';

export interface InvestmentDetail {
  id: string;
  projectName: string;
  amount: number;
  currency: string;
  status: string;
  createdAt: string;
  coolingOffHours?: number;
  coolingOffEndsAt?: string | null;
  canCancel?: boolean;
}

export interface InvestmentDetailCardProps {
  investment: InvestmentDetail;
  /** Called when the user confirms cancellation. Should resolve on success and throw on failure. */
  onCancel?: (investmentId: string) => Promise<void>;
  /** Optional override for the cooling-off window length in hours. */
  coolingOffHours?: number;
  /** Optional clock injection for tests. */
  now?: () => number;
}

interface CoolingOffState {
  active: boolean;
  remainingMs: number;
  endsAt: number | null;
}

const DEFAULT_COOLING_OFF_HOURS = 24;

function parseTimestamp(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function formatRemaining(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
}

function formatAmount(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat(undefined, {
      style: 'currency',
      currency,
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency}`;
  }
}

function getCoolingOffState(
  investment: InvestmentDetail,
  coolingOffHours: number,
  nowMs: number,
): CoolingOffState {
  const explicitEnd = parseTimestamp(investment.coolingOffEndsAt);
  const createdMs = parseTimestamp(investment.createdAt);
  const hours = investment.coolingOffHours ?? coolingOffHours;

  let endsAt: number | null = explicitEnd;
  if (endsAt === null && createdMs !== null) {
    endsAt = createdMs + hours * 60 * 60 * 1000;
  }

  if (endsAt === null) {
    return { active: false, remainingMs: 0, endsAt: null };
  }

  const remainingMs = endsAt - nowMs;
  const active = remainingMs > 0 && investment.canCancel !== false;
  return { active, remainingMs: Math.max(0, remainingMs), endsAt };
}

function isCoolingOffExpiredError(error: unknown): boolean {
  if (!error) return false;
  if (typeof error === 'string') {
    return error.includes('COOLING_OFF_EXPIRED');
  }
  if (typeof error === 'object') {
    const record = error as Record<string, unknown>;
    const candidates = [
      record.code,
      record.error,
      record.message,
      record.statusCode,
      record.response,
    ];
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.includes('COOLING_OFF_EXPIRED')) {
        return true;
      }
      if (candidate && typeof candidate === 'object') {
        const nested = candidate as Record<string, unknown>;
        const nestedCandidates = [nested.code, nested.error, nested.message];
        for (const nestedCandidate of nestedCandidates) {
          if (
            typeof nestedCandidate === 'string' &&
            nestedCandidate.includes('COOLING_OFF_EXPIRED')
          ) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

export default function InvestmentDetailCard({
  investment,
  onCancel,
  coolingOffHours = DEFAULT_COOLING_OFF_HOURS,
  now,
}: InvestmentDetailCardProps) {
  const t = useTranslations('dashboard.investmentDetail');
  const clock = useMemo(() => now ?? (() => Date.now()), [now]);

  const [nowMs, setNowMs] = useState<number>(() => clock());
  const [dialogOpen, setDialogOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  const coolingOff = useMemo(
    () => getCoolingOffState(investment, coolingOffHours, nowMs),
    [investment, coolingOffHours, nowMs],
  );

  useEffect(() => {
    if (!coolingOff.active) return;
    const interval = window.setInterval(() => {
      setNowMs(clock());
    }, 1000);
    return () => window.clearInterval(interval);
  }, [coolingOff.active, clock]);

  useEffect(() => {
    if (!coolingOff.active && dialogOpen && !submitting) {
      setDialogOpen(false);
    }
  }, [coolingOff.active, dialogOpen, submitting]);

  const formattedAmount = useMemo(
    () => formatAmount(investment.amount, investment.currency),
    [investment.amount, investment.currency],
  );

  const handleOpenDialog = useCallback(() => {
    setErrorMessage(null);
    setSuccessMessage(null);
    setDialogOpen(true);
  }, []);

  const handleCloseDialog = useCallback(() => {
    if (submitting) return;
    setDialogOpen(false);
  }, [submitting]);

  const handleConfirmCancel = useCallback(async () => {
    if (submitting) return;
    setSubmitting(true);
    setErrorMessage(null);
    try {
      if (onCancel) {
        await onCancel(investment.id);
      }
      setDialogOpen(false);
      setSuccessMessage(t('cancelSuccess', { amount: formattedAmount }));
    } catch (error) {
      if (isCoolingOffExpiredError(error)) {
        setDialogOpen(false);
        setErrorMessage(t('coolingOffExpired'));
      } else {
        setErrorMessage(t('cancelError'));
      }
    } finally {
      setSubmitting(false);
    }
  }, [submitting, onCancel, investment.id, t, formattedAmount]);

  const showCancelButton = coolingOff.active && investment.canCancel !== false;

  return (
    <section
      className="rounded-xl border border-gray-200 bg-white p-6 shadow-sm"
      aria-labelledby={`investment-detail-title-${investment.id}`}
      data-testid="investment-detail-card"
    >
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2
            id={`investment-detail-title-${investment.id}`}
            className="text-lg font-semibold text-gray-900"
          >
            {investment.projectName}
          </h2>
          <p className="mt-1 text-sm text-gray-500">
            {t('statusLabel')}: <span className="font-medium">{investment.status}</span>
          </p>
        </div>
        <div className="text-right">
          <p className="text-sm text-gray-500">{t('amountLabel')}</p>
          <p className="text-xl font-semibold text-gray-900" data-testid="investment-amount">
            {formattedAmount}
          </p>
        </div>
      </header>

      {showCancelButton && (
        <div
          className="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-4"
          data-testid="cooling-off-banner"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="text-sm font-medium text-amber-900">{t('coolingOffTitle')}</p>
              <p className="mt-1 text-sm text-amber-800">
                {t('coolingOffRemaining')}{' '}
                <span
                  className="font-mono font-semibold tabular-nums"
                  data-testid="cooling-off-countdown"
                  aria-live="polite"
                >
                  {formatRemaining(coolingOff.remainingMs)}
                </span>
              </p>
            </div>
            <button
              type="button"
              onClick={handleOpenDialog}
              className="rounded-lg border border-red-300 bg-white px-4 py-2 text-sm font-medium text-red-700 transition hover:bg-red-50 focus:outline-none focus:ring-2 focus:ring-red-500 focus:ring-offset-2"
              data-testid="cancel-investment-button"
            >
              {t('cancelInvestment')}
            </button>
          </div>
        </div>
      )}

      {errorMessage && (
        <div
          role="alert"
          className="mt-4 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800"
          data-testid="cancel-error-message"
        >
          {errorMessage}
        </div>
      )}

      {successMessage && (
        <div
          role="status"
          className="mt-4 rounded-lg border border-green-200 bg-green-50 p-3 text-sm text-green-800"
          data-testid="cancel-success-message"
        >
          {successMessage}
        </div>
      )}

      {dialogOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby={`cancel-dialog-title-${investment.id}`}
          data-testid="cancel-confirmation-dialog"
        >
          <div className="w-full max-w-md rounded-xl bg-white p-6 shadow-xl">
            <h3
              id={`cancel-dialog-title-${investment.id}`}
              className="text-lg font-semibold text-gray-900"
            >
              {t('confirmCancelTitle')}
            </h3>
            <p className="mt-2 text-sm text-gray-600">
              {t('confirmCancelDescription', { amount: formattedAmount })}
            </p>
            <p className="mt-3 rounded-lg bg-gray-50 p-3 text-sm text-gray-700">
              {t('refundAmountLabel')}:{' '}
              <span className="font-semibold" data-testid="refund-amount">
                {formattedAmount}
              </span>
            </p>
            <div className="mt-6 flex justify-end gap-3">
              <button
                type="button"
                onClick={handleCloseDialog}
                disabled={submitting}
                className="rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-700 transition hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50"
                data-testid="cancel-dialog-dismiss"
              >
                {t('keepInvestment')}
              </button>
              <button
                type="button"
                onClick={handleConfirmCancel}
                disabled={submitting}
                className="rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-50"
                data-testid="cancel-dialog-confirm"
              >
                {submitting ? t('cancelling') : t('confirmCancel')}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}