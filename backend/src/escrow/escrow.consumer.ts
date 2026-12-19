import { Controller, Logger, OnApplicationShutdown, Optional } from '@nestjs/common';
import { Ctx, EventPattern, Payload, RmqContext } from '@nestjs/microservices';
import { InjectMetric } from '@willsoto/nestjs-prometheus';
import { Counter } from 'prom-client';
import { EscrowService } from './escrow.service';
import { IdempotencyService } from '../queue/idempotency.service';
import {
  getDeliveryAttempt,
  isTransientQueueError,
} from '../queue/retry-policy';
import { ESCROW_MAX_DELIVERY_ATTEMPTS } from '../queue/queue.dlq.constants';
import { ESCROW_ROUTING_KEYS } from '../queue/queue-ownership.constants';
import { QueueAnalyticsService } from '../queue/queue-analytics.service';
import { QueueBackpressureService } from '../queue/queue-backpressure.service';
import {
  RmqGracefulShutdownCoordinator,
  ShutdownDrainReport,
  TrackedDeliveryHandle,
  resolveShutdownDrainTimeoutMs,
} from '../queue/rmq-graceful-shutdown';

interface DealDeliveredPayload {
  tradeDealId: string;
}

/**
 * Canonical owner of all escrow routing keys.
 *
 * Ownership decision (#959): escrow event handling lives here, in `escrow/`,
 * and NOT in `QueueProcessor`. `QueueProcessor` previously registered
 * overlapping handlers for the same escrow routing keys, which allowed two
 * consumers to double-process a delivery (two releases, two notifications) or
 * fight over acking during redeploys / multi-prefetch delivery. Those duplicate
 * handlers have been removed; every escrow `@EventPattern` is registered in
 * this class and nowhere else.
 *
 * The single-ownership invariant is declared in `queue/queue-ownership.constants.ts`
 * (routing key → owning consumer class) and guarded by an architecture test
 * that asserts each routing key has exactly one subscription.
 *
 * Routing keys owned by this consumer:
 *   • deal.delivered — triggers the escrow release flow via EscrowService.
 *
 * Retry strategy — broker-level (x-death headers):
 *   • Each failure nacks with requeue=true, causing RabbitMQ to redeliver.
 *   • getDeliveryAttempt() reads the x-death header to count total attempts.
 *   • After ESCROW_MAX_DELIVERY_ATTEMPTS (5) the message is nacked without
 *     requeue, which makes RabbitMQ route it to the configured DLX
 *     (agric_onchain_escrow_queue.dlx) and ultimately land in the DLQ
 *     (agric_onchain_escrow_queue.dlq) where PayoutDeadLetterConsumer picks it up.
 */
@Controller()
export class EscrowConsumer implements OnApplicationShutdown {
  private readonly logger = new Logger(EscrowConsumer.name);

  /**
   * Coordinates consumer cancellation, bounded drain timeout, abort signaling,
   * and safe requeue handoff for active RabbitMQ deliveries (#696, #1490).
   */
  private readonly shutdownCoordinator: RmqGracefulShutdownCoordinator;

  constructor(
    private readonly escrowService: EscrowService,
    private readonly idempotency: IdempotencyService,
    @Optional()
    @InjectMetric('escrow_release_dlq_total')
    private readonly dlqTotal?: Counter<string>,
    @Optional() private readonly analytics?: QueueAnalyticsService,
    @Optional() private readonly backpressure?: QueueBackpressureService,
  ) {
    this.shutdownCoordinator = new RmqGracefulShutdownCoordinator(
      EscrowConsumer.name,
      resolveShutdownDrainTimeoutMs(process.env.WORKER_SHUTDOWN_DRAIN_MS),
    );
  }

  // ── Shutdown hook (#696, #1490) ─────────────────────────────────────────────

  /**
   * Called by NestJS when the application receives a shutdown signal.
   * Stops consumption before draining active deliveries up to
   * WORKER_SHUTDOWN_DRAIN_MS, then safely hands off remaining deliveries.
   */
  async onApplicationShutdown(signal?: string): Promise<void> {
    await this.shutdown(signal);
  }

  async shutdown(signal?: string): Promise<ShutdownDrainReport> {
    return this.shutdownCoordinator.beginShutdown(signal);
  }

  // ── Event handler ────────────────────────────────────────────────────────────

  private truncate(value: string, max = 500): string {
    return value.length <= max ? value : `${value.slice(0, max)}…`;
  }

  private rawMessageContent(context: RmqContext): string {
    const message = context.getMessage();
    const content = message?.content;
    if (Buffer.isBuffer(content)) {
      return content.toString('utf8');
    }
    if (typeof content === 'string') {
      return content;
    }
    return '';
  }

  private logMalformedMessage(
    context: RmqContext,
    reason: string,
    raw: string,
  ): void {
    const correlationId = context.getMessage()?.properties?.correlationId;
    this.logger.error(
      {
        correlationId,
        reason,
        rawMessage: this.truncate(raw),
      },
      'Malformed escrow message routed to DLQ',
    );
  }

  private parsePayload(
    payload: unknown,
    context: RmqContext,
  ): DealDeliveredPayload | null {
    try {
      if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
        const maybe = payload as Partial<DealDeliveredPayload>;
        if (typeof maybe.tradeDealId === 'string' && maybe.tradeDealId.trim()) {
          return { tradeDealId: maybe.tradeDealId.trim() };
        }
      }

      const raw =
        typeof payload === 'string' ? payload : this.rawMessageContent(context);
      if (!raw) {
        throw new Error('Empty payload');
      }

      const parsed = JSON.parse(raw) as Partial<DealDeliveredPayload>;
      if (
        typeof parsed.tradeDealId !== 'string' ||
        !parsed.tradeDealId.trim()
      ) {
        throw new Error('Missing tradeDealId');
      }

      return { tradeDealId: parsed.tradeDealId.trim() };
    } catch (error: any) {
      this.logMalformedMessage(
        context,
        error?.message ?? 'Unable to parse payload',
        typeof payload === 'string' ? payload : this.rawMessageContent(context),
      );
      const channel = context.getChannelRef();
      channel.nack(context.getMessage(), false, false);
      return null;
    }
  }

  @EventPattern(ESCROW_ROUTING_KEYS.DEAL_DELIVERED)
  handleDealDelivered(
    @Payload() payload: DealDeliveredPayload,
    @Ctx() context: RmqContext,
  ): void {
    const channel = context.getChannelRef();
    const originalMsg = context.getMessage();

    this.shutdownCoordinator.trackDelivery(
      channel,
      originalMsg,
      'deal.delivered',
      async (handle: TrackedDeliveryHandle) => {
        const safeChannel = {
          ...channel,
          ack: (m: any) => {
            if (m === originalMsg) {
              handle.ack();
            } else {
              channel.ack(m);
            }
          },
          nack: (m: any, allUpTo?: boolean, requeue?: boolean) => {
            if (m === originalMsg) {
              handle.nack(Boolean(requeue));
            } else {
              channel.nack(m, allUpTo, requeue);
            }
          },
        };
        const safeContext = {
          ...context,
          getChannelRef: () => safeChannel,
          getMessage: () => originalMsg,
        } as RmqContext;
        await this.processDealDelivered(payload, safeContext);
      },
      {
        onStart: () => {
          this.backpressure?.markStart();
        },
        onSettled: (failed, durationMs) => {
          this.analytics?.record(
            'deal.delivered',
            failed ? 'nacked' : 'acked',
            durationMs,
          );
          this.backpressure?.record(durationMs, !failed);
        },
        onError: (err: any) => {
          this.logger.error(`Unhandled escrow consumer error: ${err?.message}`);
        },
        onFinally: async () => {
          try {
            await this.backpressure?.maybeApply(channel);
          } catch (e: any) {
            this.logger.warn(
              `Failed to apply queue backpressure: ${e?.message}`,
            );
          }
        },
      },
    );
  }

  private async processDealDelivered(
    payload: DealDeliveredPayload,
    context: RmqContext,
  ): Promise<void> {
    const channel = context.getChannelRef();
    const originalMsg = context.getMessage();
    const parsed = this.parsePayload(payload, context);
    if (!parsed) return;

    const { tradeDealId } = parsed;

    // Derive the current attempt count from broker-tracked x-death headers.
    // On the very first delivery this returns 1; each nack+requeue increments it.
    const attempt = getDeliveryAttempt(originalMsg);
    const exhausted = attempt >= ESCROW_MAX_DELIVERY_ATTEMPTS;

    this.logger.log(
      `Received deal.delivered for deal ${tradeDealId} (attempt ${attempt}/${ESCROW_MAX_DELIVERY_ATTEMPTS})`,
    );

    const idempotencyKey = IdempotencyService.buildKey(
      'deal.delivered',
      tradeDealId,
    );
    const lease = await this.idempotency.acquireLease(idempotencyKey, 900);

    if (!lease.acquired) {
      this.logger.warn(
        `Skipping duplicate deal.delivered for deal ${tradeDealId} (status: ${lease.status ?? 'unknown'})`,
      );
      channel.ack(originalMsg);
      return;
    }

    try {
      await this.escrowService.processDealDelivered(payload);
      await this.idempotency.markDone(idempotencyKey);

      this.logger.log(
        `Successfully processed deal.delivered for deal ${tradeDealId} on attempt ${attempt}`,
      );
      channel.ack(originalMsg);
    } catch (error) {
      await this.idempotency.releaseLease(idempotencyKey);
      const err = error as Error;
      (originalMsg as any).__queueFailed = true;

      if (exhausted) {
        // All broker-level retries exhausted — route to DLQ.
        this.logger.error(
          `deal.delivered permanently failed for deal ${tradeDealId} after ${attempt} attempts. ` +
            `Routing to DLQ. Last error: ${err.message}`,
          err.stack,
        );
        this.dlqTotal?.inc({ reason: 'max_attempts_exhausted' });
        // nack without requeue → RabbitMQ dead-letters to DLX → DLQ
        channel.nack(originalMsg, false, false);
        return;
      }

      // Transient errors are always requeued (broker handles backoff via TTL
      // policies when configured).  Non-transient errors still get the full
      // 5-attempt allowance so an operator can investigate before the message
      // lands in the DLQ.
      const isTransient = isTransientQueueError(error);
      this.logger.warn(
        `${isTransient ? 'Transient' : 'Non-transient'} error processing deal ${tradeDealId} ` +
          `(attempt ${attempt}/${ESCROW_MAX_DELIVERY_ATTEMPTS}): ${err.message}`,
      );

      // nack with requeue=true → RabbitMQ redelivers; x-death count increments
      channel.nack(originalMsg, false, true);
    }
  }
}
