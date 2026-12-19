import {
  getExponentialBackoffDelayMs,
  calculateBackoffWithJitter,
  getDeliveryAttempt,
  isTransientQueueError,
  computeQueueRetrySchedule,
  resolveQueueRetryConfig,
  DEFAULT_QUEUE_MAX_RETRIES,
  DEFAULT_MAX_DELAY_MS,
  DEFAULT_JITTER_RATIO,
} from './retry-policy';
import { QueueAnalyticsService } from './queue-analytics.service';

describe('RetryPolicy - Exponential Backoff with Jitter', () => {
  describe('getExponentialBackoffDelayMs', () => {
    it('increases exponentially on subsequent attempt numbers', () => {
      const baseDelay = 1000;
      const delay1 = getExponentialBackoffDelayMs(1, baseDelay, 0);
      const delay2 = getExponentialBackoffDelayMs(2, baseDelay, 0);
      const delay3 = getExponentialBackoffDelayMs(3, baseDelay, 0);

      expect(delay1).toBe(1000); // 1000 * 2^0
      expect(delay2).toBe(2000); // 1000 * 2^1
      expect(delay3).toBe(4000); // 1000 * 2^2
    });

    it('adds random noise (jitter) to distribute request arrival times', () => {
      const baseDelay = 1000;
      const maxJitter = 500;

      // Mock randomFn returning 0.5
      const delayWithJitter = getExponentialBackoffDelayMs(
        2,
        baseDelay,
        maxJitter,
        () => 0.5,
      );

      expect(delayWithJitter).toBe(2250); // 2000 + floor(0.5 * 500)
    });

    it('ensures jitter noise stays within [0, maxJitterMs)', () => {
      const baseDelay = 1000;
      const maxJitter = 300;

      for (let i = 0; i < 20; i++) {
        const delay = getExponentialBackoffDelayMs(2, baseDelay, maxJitter);
        expect(delay).toBeGreaterThanOrEqual(2000);
        expect(delay).toBeLessThan(2300);
      }
    });
  });

  describe('calculateBackoffWithJitter', () => {
    it('implements base_delay * 2^attempt + random_jitter', () => {
      const baseDelay = 500;
      const maxJitter = 200;

      const delay0 = calculateBackoffWithJitter(
        0,
        baseDelay,
        maxJitter,
        () => 0.1,
      );
      const delay1 = calculateBackoffWithJitter(
        1,
        baseDelay,
        maxJitter,
        () => 0.5,
      );
      const delay2 = calculateBackoffWithJitter(
        2,
        baseDelay,
        maxJitter,
        () => 0.9,
      );

      expect(delay0).toBe(520); // 500 * 2^0 + 20
      expect(delay1).toBe(1100); // 500 * 2^1 + 100
      expect(delay2).toBe(2180); // 500 * 2^2 + 180
    });

    it('distributes arrival times across multiple concurrent calls', () => {
      const results = new Set<number>();
      for (let i = 0; i < 50; i++) {
        results.add(calculateBackoffWithJitter(2, 1000, 500));
      }
      expect(results.size).toBeGreaterThan(1);
    });
  });

  describe('getDeliveryAttempt', () => {
    it('returns 1 if x-death header is missing', () => {
      expect(getDeliveryAttempt({})).toBe(1);
    });

    it('calculates total deaths from x-death header array', () => {
      const msg = {
        properties: {
          headers: {
            'x-death': [{ count: 2 }, { count: 1 }],
          },
        },
      };
      expect(getDeliveryAttempt(msg)).toBe(4);
    });
  });

  describe('isTransientQueueError', () => {
    it('identifies transient errors correctly', () => {
      expect(
        isTransientQueueError(new Error('Stellar connection failed')),
      ).toBe(true);
      expect(isTransientQueueError(new Error('Horizon node ETIMEDOUT'))).toBe(
        true,
      );
      expect(isTransientQueueError(new Error('Fatal syntax error'))).toBe(
        false,
      );
    });
  });

  describe('computeQueueRetrySchedule & bounded jitter (#1495)', () => {
    it('resolves configurable maxAttempts, baseDelayMs, maxDelayMs, and jitterRatio', () => {
      const configMap: Record<string, string> = {
        QUEUE_MAX_RETRIES: '5',
        QUEUE_RETRY_BASE_DELAY_MS: '500',
        QUEUE_RETRY_MAX_DELAY_MS: '8000',
        QUEUE_RETRY_JITTER_RATIO: '0.3',
      };
      const resolved = resolveQueueRetryConfig({
        get: <T = unknown>(key: string) => configMap[key] as unknown as T,
      });

      expect(resolved).toEqual({
        maxAttempts: 5,
        baseDelayMs: 500,
        maxDelayMs: 8000,
        factor: 2,
        jitterRatio: 0.3,
      });
    });

    it('falls back to documented defaults when config values are missing or invalid', () => {
      const resolved = resolveQueueRetryConfig({
        get: () => undefined as never,
      });

      expect(resolved.maxAttempts).toBe(DEFAULT_QUEUE_MAX_RETRIES);
      expect(resolved.maxDelayMs).toBe(DEFAULT_MAX_DELAY_MS);
      expect(resolved.jitterRatio).toBe(DEFAULT_JITTER_RATIO);
    });

    it('keeps randomized retry delays strictly within documented jitter bounds and <= maxDelayMs', () => {
      const config = {
        maxAttempts: 6,
        baseDelayMs: 1000,
        maxDelayMs: 5000,
        factor: 2,
        jitterRatio: 0.25,
      };

      for (let attempt = 1; attempt <= 5; attempt++) {
        for (let i = 0; i < 50; i++) {
          const schedule = computeQueueRetrySchedule(attempt, config);
          expect(schedule.exhausted).toBe(false);
          expect(schedule.transitionToDlq).toBe(false);
          expect(schedule.delayMs).toBeGreaterThanOrEqual(schedule.minDelayMs);
          expect(schedule.delayMs).toBeLessThanOrEqual(
            schedule.maxBoundedDelayMs,
          );
          expect(schedule.delayMs).toBeLessThanOrEqual(config.maxDelayMs);
        }
      }
    });

    it('hits exact lower and upper bounds at randomFn=0 and randomFn=1', () => {
      const config = {
        maxAttempts: 4,
        baseDelayMs: 1000,
        maxDelayMs: 3000,
        factor: 2,
        jitterRatio: 0.2,
      };

      const low = computeQueueRetrySchedule(2, config, () => 0);
      const high = computeQueueRetrySchedule(2, config, () => 1);
      expect(low.cappedDelayMs).toBe(2000);
      expect(low.delayMs).toBe(1600); // 2000 * (1 - 0.2)
      expect(high.delayMs).toBe(2400); // 2000 * (1 + 0.2)

      // Attempt 3 caps at 3000ms, so upper bound must not exceed maxDelayMs=3000
      const cappedHigh = computeQueueRetrySchedule(3, config, () => 1);
      expect(cappedHigh.cappedDelayMs).toBe(3000);
      expect(cappedHigh.maxBoundedDelayMs).toBe(3000);
      expect(cappedHigh.delayMs).toBe(3000);
    });

    it('marks final attempt as exhausted and transitions to DLQ with 0 retry delay', () => {
      const config = { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 10_000 };

      const attempt2 = computeQueueRetrySchedule(2, config, () => 0.5);
      expect(attempt2.exhausted).toBe(false);
      expect(attempt2.transitionToDlq).toBe(false);
      expect(attempt2.remainingAttempts).toBe(1);
      expect(attempt2.delayMs).toBeGreaterThan(0);

      const attempt3 = computeQueueRetrySchedule(3, config, () => 0.5);
      expect(attempt3.exhausted).toBe(true);
      expect(attempt3.transitionToDlq).toBe(true);
      expect(attempt3.remainingAttempts).toBe(0);
      expect(attempt3.delayMs).toBe(0);
    });

    it('records retry delay and DLQ transition metrics in QueueAnalyticsService', () => {
      const analytics = new QueueAnalyticsService(
        {} as any,
        { get: (_k: string, d?: unknown) => d } as any,
      );

      analytics.record('deal.publish', 'retried', undefined, 1200);
      analytics.record('deal.publish', 'retried', undefined, 2400);
      analytics.record('deal.publish', 'dead_lettered');

      const snapshot = analytics.getSnapshot();
      expect(snapshot.retryMetrics).toEqual({
        totalRetries: 2,
        totalDeadLettered: 1,
        avgRetryDelayMs: 1800,
        maxObservedDelayMs: 2400,
        lastRetryDelayMs: 2400,
      });
    });
  });
});
