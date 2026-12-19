/**
 * Shared retry-policy utility (Issue #952)
 *
 * Single source of truth for exponential-backoff configuration used by
 * both the Stellar submission helpers and the RabbitMQ queue processor.
 */
export interface RetryPolicyOptions {
  /** Base delay in milliseconds before the first retry. */
  baseDelayMs: number;
  /** Maximum number of attempts (including the initial attempt). */
  maxAttempts: number;
  /** Cap on computed delay, in milliseconds. */
  maxDelayMs: number;
  /** Exponential growth factor (e.g. 2 for doubling). */
  factor: number;
  /** Whether to add random jitter to the computed delay. */
  jitter: boolean;
  /** Optional bounded jitter ratio in [0, 1] (default: 0.2 when jitter=true). */
  jitterRatio?: number;
  /** Optional random generator in [0, 1) for deterministic testing. */
  randomFn?: () => number;
}

export interface RetryPolicy extends RetryPolicyOptions {
  /**
   * Returns the delay in ms before attempt number `attempt` (1-indexed).
   * attempt=1 → baseDelayMs, attempt=2 → baseDelayMs*factor, …
   */
  nextAttemptMs(attempt: number): number;
  /** Returns true when no more retries should be made. */
  isExhausted(attempt: number): boolean;
}

/**
 * Factory: build a RetryPolicy from options.
 */
export function createRetryPolicy(opts: RetryPolicyOptions): RetryPolicy {
  const jitterRatio = Math.min(1, Math.max(0, opts.jitterRatio ?? 0.2));
  const randomFn = opts.randomFn ?? Math.random;
  return {
    ...opts,
    jitterRatio,
    nextAttemptMs(attempt: number): number {
      const normalizedAttempt = Math.max(1, attempt);
      const base =
        opts.baseDelayMs * Math.pow(opts.factor, normalizedAttempt - 1);
      const capped = Math.min(base, opts.maxDelayMs);
      if (!opts.jitter || jitterRatio === 0) return capped;
      const minBound = Math.max(0, Math.floor(capped * (1 - jitterRatio)));
      const maxBound = Math.min(
        opts.maxDelayMs,
        Math.ceil(capped * (1 + jitterRatio)),
      );
      const span = Math.max(0, maxBound - minBound);
      const sampled = minBound + Math.floor(randomFn() * (span + 1));
      return Math.min(maxBound, Math.max(minBound, sampled));
    },
    isExhausted(attempt: number): boolean {
      return attempt >= opts.maxAttempts;
    },
  };
}

/**
 * Default policy — matches the previous per-site constants.
 * baseDelay=1 s, maxAttempts=3, maxDelay=10 s, factor=2, no jitter.
 */
export const DEFAULT_RETRY_POLICY: RetryPolicy = createRetryPolicy({
  baseDelayMs: 1_000,
  maxAttempts: 3,
  maxDelayMs: 10_000,
  factor: 2,
  jitter: false,
});

/**
 * Stellar-specific policy — same curve, slightly higher ceiling.
 */
export const STELLAR_RETRY_POLICY: RetryPolicy = createRetryPolicy({
  baseDelayMs: 1_000,
  maxAttempts: 3,
  maxDelayMs: 10_000,
  factor: 2,
  jitter: false,
});
