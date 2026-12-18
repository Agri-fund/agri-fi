import { Logger } from '@nestjs/common';

export const DEFAULT_WORKER_SHUTDOWN_DRAIN_MS = 30_000;

export type ShutdownLifecycleState = 'running' | 'draining' | 'stopped';

export interface RmqChannelLike {
  ack: (msg: unknown, allUpTo?: boolean) => void;
  nack: (msg: unknown, allUpTo?: boolean, requeue?: boolean) => void;
  cancel?: (consumerTag: string) => Promise<unknown> | unknown;
  prefetch?: (count: number) => Promise<unknown> | unknown;
}

export interface RmqMessageLike {
  fields?: {
    consumerTag?: string;
    deliveryTag?: number;
    redelivered?: boolean;
  };
  properties?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface TrackedDeliveryHandle {
  /** AbortSignal fired if shutdown drain timeout expires before the job completes. */
  readonly signal: AbortSignal;
  /** True once ack or nack has been sent (including timeout handoff). */
  isSettled(): boolean;
  /** Safely ack the delivery at most once. Returns false if already settled. */
  ack(): boolean;
  /** Safely nack the delivery at most once. Returns false if already settled. */
  nack(requeue: boolean): boolean;
}

export interface ShutdownDrainReport {
  workerName: string;
  signal?: string;
  drainTimeoutMs: number;
  cancelledConsumers: number;
  initialInflight: number;
  completedCount: number;
  handedOffCount: number;
  timedOut: boolean;
  elapsedMs: number;
}

interface ActiveDeliveryEntry {
  id: string;
  pattern: string;
  channel: RmqChannelLike;
  msg: RmqMessageLike;
  abortController: AbortController;
  settled: boolean;
  settledVia?: 'ack' | 'nack-requeue' | 'nack-dlq' | 'handoff-requeue';
  promise?: Promise<void>;
}

/**
 * Parses WORKER_SHUTDOWN_DRAIN_MS safely, falling back to DEFAULT_WORKER_SHUTDOWN_DRAIN_MS.
 */
export function resolveShutdownDrainTimeoutMs(
  configured?: string | number | null,
): number {
  if (configured === undefined || configured === null || configured === '') {
    return DEFAULT_WORKER_SHUTDOWN_DRAIN_MS;
  }
  const parsed =
    typeof configured === 'number' ? configured : Number(String(configured));
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_WORKER_SHUTDOWN_DRAIN_MS;
  }
  return Math.floor(parsed);
}

/**
 * Coordinates graceful shutdown for RabbitMQ workers (#1490):
 * 1. Stops broker consumption (`channel.cancel(consumerTag)` / `prefetch(0)`)
 *    before draining active deliveries.
 * 2. Immediately nacks (`requeue=true`) any new deliveries arriving during drain.
 * 3. Awaits active deliveries up to a configurable bounded drain period.
 * 4. Aborts long-running jobs exceeding the drain window and safely hands off
 *    any still-unsettled messages back to RabbitMQ (`nack(msg, false, true)`),
 *    guaranteeing at-most-once settlement per delivery.
 */
export class RmqGracefulShutdownCoordinator {
  private readonly logger: Logger;
  private state: ShutdownLifecycleState = 'running';
  private readonly activeDeliveries = new Map<string, ActiveDeliveryEntry>();
  private readonly registeredConsumers = new Map<
    string,
    { channel: RmqChannelLike; consumerTag: string }
  >();
  private readonly observedChannels = new Set<RmqChannelLike>();
  private deliverySeq = 0;
  private shutdownPromise: Promise<ShutdownDrainReport> | null = null;

  constructor(
    private readonly workerName: string,
    private readonly drainTimeoutMs: number = DEFAULT_WORKER_SHUTDOWN_DRAIN_MS,
  ) {
    this.logger = new Logger(`${workerName}:Shutdown`);
  }

  getState(): ShutdownLifecycleState {
    return this.state;
  }

  isShuttingDown(): boolean {
    return this.state !== 'running';
  }

  getInflightCount(): number {
    return this.activeDeliveries.size;
  }

  getDrainTimeoutMs(): number {
    return this.drainTimeoutMs;
  }

  /**
   * Registers a channel and optional consumerTag so consumption can be stopped
   * before draining active deliveries.
   */
  registerConsumer(channel: RmqChannelLike, consumerTag?: string): void {
    if (!channel) return;
    this.observedChannels.add(channel);
    if (consumerTag) {
      this.registeredConsumers.set(consumerTag, { channel, consumerTag });
    }
  }

  /**
   * Tracks an incoming RabbitMQ delivery.
   *
   * If shutdown has already started, the delivery is immediately nacked with
   * `requeue=true` so another healthy replica can process it, and `null` is returned.
   */
  trackDelivery(
    channel: RmqChannelLike,
    msg: RmqMessageLike,
    pattern: string,
    handler: (handle: TrackedDeliveryHandle) => Promise<void>,
    hooks?: {
      onStart?: () => void;
      onSettled?: (failed: boolean, durationMs: number) => void;
      onError?: (err: unknown) => void;
      onFinally?: () => Promise<void> | void;
    },
  ): Promise<void> | null {
    this.registerConsumer(channel, msg?.fields?.consumerTag);

    if (this.isShuttingDown()) {
      this.logger.warn(
        `${pattern} received during ${this.state} — requeueing delivery for healthy replica`,
      );
      channel.nack(msg, false, true);
      return null;
    }

    const id = `${pattern}:${++this.deliverySeq}`;
    const abortController = new AbortController();
    const entry: ActiveDeliveryEntry = {
      id,
      pattern,
      channel,
      msg,
      abortController,
      settled: false,
    };

    const handle: TrackedDeliveryHandle = {
      signal: abortController.signal,
      isSettled: () => entry.settled,
      ack: () => {
        if (entry.settled) return false;
        entry.settled = true;
        entry.settledVia = 'ack';
        channel.ack(msg);
        return true;
      },
      nack: (requeue: boolean) => {
        if (entry.settled) return false;
        entry.settled = true;
        entry.settledVia = requeue ? 'nack-requeue' : 'nack-dlq';
        channel.nack(msg, false, requeue);
        return true;
      },
    };

    const startedAt = Date.now();
    hooks?.onStart?.();

    const promise = handler(handle)
      .then(() => {
        const durationMs = Date.now() - startedAt;
        const failed =
          Boolean((msg as Record<string, unknown>)?.__queueFailed) ||
          entry.settledVia === 'nack-requeue' ||
          entry.settledVia === 'nack-dlq' ||
          entry.settledVia === 'handoff-requeue';
        hooks?.onSettled?.(failed, durationMs);
      })
      .catch((err) => {
        const durationMs = Date.now() - startedAt;
        // If an unhandled error escaped before settlement, requeue safely
        // rather than leaving an unacknowledged delivery dangling on the channel.
        if (!entry.settled) {
          entry.settled = true;
          entry.settledVia = 'nack-requeue';
          try {
            channel.nack(msg, false, true);
          } catch (nackErr: unknown) {
            this.logger.warn(
              `Failed to nack delivery ${id} after unhandled error: ${(nackErr as Error)?.message}`,
            );
          }
        }
        hooks?.onSettled?.(true, durationMs);
        hooks?.onError?.(err);
      })
      .finally(async () => {
        this.activeDeliveries.delete(id);
        try {
          await hooks?.onFinally?.();
        } catch (finallyErr: unknown) {
          this.logger.warn(
            `Post-delivery hook failed for ${pattern}: ${(finallyErr as Error)?.message}`,
          );
        }
      });

    entry.promise = promise;
    this.activeDeliveries.set(id, entry);
    return promise;
  }

  /**
   * Stops consumption on all known RabbitMQ consumers/channels first, then
   * drains in-flight deliveries up to the configured bounded drain timeout.
   *
   * Idempotent: concurrent calls return the same shutdown promise.
   */
  beginShutdown(signal?: string): Promise<ShutdownDrainReport> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }

    this.shutdownPromise = this.executeShutdown(signal);
    return this.shutdownPromise;
  }

  private async executeShutdown(signal?: string): Promise<ShutdownDrainReport> {
    const startedAt = Date.now();
    this.state = 'draining';
    const initialInflight = this.activeDeliveries.size;

    this.logger.log(
      `${this.workerName} shutting down (signal=${signal ?? 'unknown'}) — stopping consumption before draining ${initialInflight} active delivery(ies) (drainTimeoutMs=${this.drainTimeoutMs})`,
    );

    // Step 1: Stop consumption BEFORE draining active messages.
    const cancelledConsumers = await this.stopConsumption();

    // Step 2: Drain active deliveries within the bounded period.
    let timedOut = false;
    if (this.activeDeliveries.size > 0) {
      const inflightPromises = Array.from(this.activeDeliveries.values())
        .map((e) => e.promise)
        .filter((p): p is Promise<void> => Boolean(p));

      if (inflightPromises.length > 0) {
        const allSettled = Promise.allSettled(inflightPromises).then(
          () => 'drained' as const,
        );
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeoutPromise = new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), this.drainTimeoutMs);
          if (typeof timer.unref === 'function') {
            timer.unref();
          }
        });

        const outcome = await Promise.race([allSettled, timeoutPromise]);
        if (timer) clearTimeout(timer);
        timedOut = outcome === 'timeout';
      }
    }

    // Step 3: Abort and safely hand off any remaining long-running deliveries.
    let handedOffCount = 0;
    if (this.activeDeliveries.size > 0) {
      for (const entry of this.activeDeliveries.values()) {
        if (!entry.abortController.signal.aborted) {
          entry.abortController.abort(
            new Error(
              `${this.workerName} shutdown drain timeout (${this.drainTimeoutMs}ms) exceeded`,
            ),
          );
        }
        if (!entry.settled) {
          entry.settled = true;
          entry.settledVia = 'handoff-requeue';
          handedOffCount++;
          try {
            entry.channel.nack(entry.msg, false, true);
            this.logger.warn(
              `Handed off long-running delivery ${entry.id} (${entry.pattern}) back to broker via nack(requeue=true)`,
            );
          } catch (err: unknown) {
            this.logger.error(
              `Failed to hand off delivery ${entry.id}: ${(err as Error)?.message}`,
            );
          }
        }
      }
    }

    this.state = 'stopped';
    const elapsedMs = Date.now() - startedAt;
    const completedCount = Math.max(0, initialInflight - handedOffCount);

    const report: ShutdownDrainReport = {
      workerName: this.workerName,
      signal,
      drainTimeoutMs: this.drainTimeoutMs,
      cancelledConsumers,
      initialInflight,
      completedCount,
      handedOffCount,
      timedOut,
      elapsedMs,
    };

    this.logger.log(
      `${this.workerName} shutdown complete (completed=${completedCount}, handedOff=${handedOffCount}, cancelledConsumers=${cancelledConsumers}, timedOut=${timedOut}, elapsedMs=${elapsedMs})`,
    );

    return report;
  }

  private async stopConsumption(): Promise<number> {
    let cancelled = 0;
    const cancelledChannels = new Set<RmqChannelLike>();

    for (const { channel, consumerTag } of this.registeredConsumers.values()) {
      if (typeof channel.cancel === 'function') {
        try {
          await channel.cancel(consumerTag);
          cancelled++;
          cancelledChannels.add(channel);
        } catch (err: unknown) {
          this.logger.warn(
            `Failed to cancel consumerTag=${consumerTag}: ${(err as Error)?.message}`,
          );
        }
      }
    }

    // Fallback for channels where no consumerTag was present on messages:
    // set prefetch(0) or pause if supported so the broker stops pushing.
    for (const channel of this.observedChannels) {
      if (cancelledChannels.has(channel)) continue;
      if (typeof channel.prefetch === 'function') {
        try {
          await channel.prefetch(0);
          cancelled++;
        } catch (err: unknown) {
          this.logger.warn(
            `Failed to set prefetch(0) during shutdown: ${(err as Error)?.message}`,
          );
        }
      }
    }

    return cancelled;
  }
}

/**
 * Interruptible sleep helper for long-running retry loops so they exit
 * immediately when shutdown aborts the delivery.
 */
export function sleepWithAbort(
  ms: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) {
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
