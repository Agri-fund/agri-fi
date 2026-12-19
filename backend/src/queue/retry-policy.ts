/**
 * @deprecated Import from '../common/retry-policy' directly.
 * Re-exported here for backwards compatibility.
 */
export {
  createRetryPolicy,
  DEFAULT_RETRY_POLICY,
  STELLAR_RETRY_POLICY,
} from '../common/retry-policy';
export type { RetryPolicy, RetryPolicyOptions } from '../common/retry-policy';

// ─── Legacy helpers kept for compatibility ────────────────────────────────────

export const DEFAULT_QUEUE_MAX_RETRIES = 3;
export const DEFAULT_BASE_DELAY_MS = 1000;
export const DEFAULT_MAX_DELAY_MS = 30_000;
export const DEFAULT_MAX_JITTER_MS = 500;
export const DEFAULT_JITTER_RATIO = 0.25;
export const DEFAULT_BACKOFF_FACTOR = 2;

export interface QueueRetryConfig {
  /** Maximum total delivery attempts before dead-lettering (min: 1). */
  maxAttempts: number;
  /** Initial exponential backoff base delay in milliseconds (min: 1). */
  baseDelayMs: number;
  /** Hard upper cap on retry delay in milliseconds (min: baseDelayMs). */
  maxDelayMs: number;
  /** Exponential growth factor (default: 2). */
  factor: number;
  /**
   * Bounded jitter ratio in [0, 1].
   *
   * Documented bounded-jitter schedule (#1495):
   * - `uncappedDelayMs = baseDelayMs * factor^(attempt - 1)`
   * - `cappedDelayMs = min(uncappedDelayMs, maxDelayMs)`
   * - `minDelayMs = floor(cappedDelayMs * (1 - jitterRatio))`
   * - `maxBoundedDelayMs = min(maxDelayMs, ceil(cappedDelayMs * (1 + jitterRatio)))`
   * - `delayMs` is sampled uniformly from `[minDelayMs, maxBoundedDelayMs]`
   *
   * This prevents synchronized thundering-herd retries while strictly guaranteeing
   * `minDelayMs <= delayMs <= maxDelayMs`.
   */
  jitterRatio: number;
}

export interface QueueRetryMetadata {
  attempt: number;
  maxAttempts: number;
  remainingAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  jitterRatio: number;
  uncappedDelayMs: number;
  cappedDelayMs: number;
  minDelayMs: number;
  maxBoundedDelayMs: number;
  jitterMs: number;
  delayMs: number;
  exhausted: boolean;
  transitionToDlq: boolean;
}

function parseFiniteNumber(raw: unknown, fallback: number): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * Resolves configurable queue retry parameters from a ConfigService-like reader
 * (or environment defaults), enforcing safe bounds.
 */
export function resolveQueueRetryConfig(
  configReader?: { get?: <T = unknown>(key: string, defaultValue?: T) => T },
  overrides: Partial<QueueRetryConfig> = {},
): QueueRetryConfig {
  const maxAttempts = Math.max(
    1,
    Math.floor(
      overrides.maxAttempts ??
        parseFiniteNumber(
          configReader?.get?.('QUEUE_MAX_RETRIES'),
          DEFAULT_QUEUE_MAX_RETRIES,
        ),
    ),
  );

  const baseDelayMs = Math.max(
    1,
    Math.floor(
      overrides.baseDelayMs ??
        parseFiniteNumber(
          configReader?.get?.('QUEUE_RETRY_BASE_DELAY_MS'),
          DEFAULT_BASE_DELAY_MS,
        ),
    ),
  );

  const maxDelayMs = Math.max(
    baseDelayMs,
    Math.floor(
      overrides.maxDelayMs ??
        parseFiniteNumber(
          configReader?.get?.('QUEUE_RETRY_MAX_DELAY_MS'),
          DEFAULT_MAX_DELAY_MS,
        ),
    ),
  );

  const factor = Math.max(1, overrides.factor ?? DEFAULT_BACKOFF_FACTOR);

  const rawRatio =
    overrides.jitterRatio ??
    parseFiniteNumber(
      configReader?.get?.('QUEUE_RETRY_JITTER_RATIO'),
      DEFAULT_JITTER_RATIO,
    );
  const jitterRatio = Math.min(1, Math.max(0, rawRatio));

  return {
    maxAttempts,
    baseDelayMs,
    maxDelayMs,
    factor,
    jitterRatio,
  };
}

/**
 * Computes bounded-jitter exponential retry schedule and observability metadata
 * for a given 1-indexed attempt (#1495).
 */
export function computeQueueRetrySchedule(
  attempt: number,
  config: Partial<QueueRetryConfig> = {},
  randomFn: () => number = Math.random,
): QueueRetryMetadata {
  const resolved = resolveQueueRetryConfig(undefined, config);
  const normalizedAttempt = Math.max(1, Math.floor(attempt));
  const exhausted = normalizedAttempt >= resolved.maxAttempts;
  const remainingAttempts = Math.max(
    0,
    resolved.maxAttempts - normalizedAttempt,
  );

  const uncappedDelayMs = Math.round(
    resolved.baseDelayMs * Math.pow(resolved.factor, normalizedAttempt - 1),
  );
  const cappedDelayMs = Math.min(uncappedDelayMs, resolved.maxDelayMs);
  const minDelayMs = Math.max(
    0,
    Math.floor(cappedDelayMs * (1 - resolved.jitterRatio)),
  );
  const maxBoundedDelayMs = Math.min(
    resolved.maxDelayMs,
    Math.ceil(cappedDelayMs * (1 + resolved.jitterRatio)),
  );

  let delayMs = 0;
  let jitterMs = 0;
  if (!exhausted) {
    const unit = Math.min(1, Math.max(0, randomFn()));
    const span = Math.max(0, maxBoundedDelayMs - minDelayMs);
    delayMs = Math.min(
      maxBoundedDelayMs,
      Math.max(minDelayMs, minDelayMs + Math.floor(unit * (span + 1))),
    );
    jitterMs = delayMs - cappedDelayMs;
  }

  return {
    attempt: normalizedAttempt,
    maxAttempts: resolved.maxAttempts,
    remainingAttempts,
    baseDelayMs: resolved.baseDelayMs,
    maxDelayMs: resolved.maxDelayMs,
    jitterRatio: resolved.jitterRatio,
    uncappedDelayMs,
    cappedDelayMs,
    minDelayMs,
    maxBoundedDelayMs,
    jitterMs,
    delayMs,
    exhausted,
    transitionToDlq: exhausted,
  };
}

/**
 * Number of times this message has previously been dead-lettered/requeued,
 * derived from RabbitMQ's own `x-death` header array (one entry is appended
 * each time a message is nacked with requeue and redelivered).
 */
export function getDeliveryAttempt(msg: {
  properties?: { headers?: { 'x-death'?: Array<{ count?: number }> } };
}): number {
  const deaths = msg.properties?.headers?.['x-death'];
  if (!Array.isArray(deaths) || deaths.length === 0) return 1;
  return deaths.reduce((sum, d) => sum + (d.count ?? 0), 0) + 1;
}

export function isTransientQueueError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');

  return [
    'stellar',
    'horizon',
    'timeout',
    'ETIMEDOUT',
    'ECONNREFUSED',
    'ENOTFOUND',
    'connection',
    'database',
  ].some((needle) => message.includes(needle));
}

/**
 * Calculates exponential backoff with random jitter for queue retry operations.
 * Formula: base_delay * 2^(attempt - 1) + random_jitter (or base_delay * 2^attempt + random_jitter).
 *
 * @param attempt The current attempt count (1-indexed).
 * @param baseDelayMs Base delay in milliseconds (default 1000ms).
 * @param maxJitterMs Maximum random jitter in milliseconds to add (default 500ms).
 * @param randomFn Optional custom random generator (0..1) for deterministic testing.
 */
export function getExponentialBackoffDelayMs(
  attempt: number,
  baseDelayMs: number = DEFAULT_BASE_DELAY_MS,
  maxJitterMs: number = 0,
  randomFn: () => number = Math.random,
): number {
  const normalizedAttempt = Math.max(1, attempt);
  const exponential = Math.pow(2, normalizedAttempt - 1) * baseDelayMs;
  const jitter = Math.floor(randomFn() * maxJitterMs);
  return exponential + jitter;
}

/**
 * Calculates exponential backoff retry delay using formula:
 * base_delay * 2^attempt + random_jitter
 */
export function calculateBackoffWithJitter(
  attempt: number,
  baseDelayMs: number = DEFAULT_BASE_DELAY_MS,
  maxJitterMs: number = DEFAULT_MAX_JITTER_MS,
  randomFn: () => number = Math.random,
): number {
  const normalizedAttempt = Math.max(0, attempt);
  const exponential = baseDelayMs * Math.pow(2, normalizedAttempt);
  const jitter = Math.floor(randomFn() * maxJitterMs);
  return exponential + jitter;
}
