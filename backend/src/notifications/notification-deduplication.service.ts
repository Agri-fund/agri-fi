import { Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { PinoLogger } from 'nestjs-pino';
import { createHash, randomUUID } from 'crypto';
import {
  NotificationChannel,
  NotificationDeliveryAudit,
} from './entities/notification-delivery-audit.entity';

export interface NotificationDedupKeyInput {
  channel: NotificationChannel;
  recipient: string;
  eventType: string;
  /** Stable domain identifier (e.g. messageId, dealId, investmentId, userId). */
  entityId?: string;
  /** Optional stable content fingerprint (e.g. subject or template + params). */
  content?: string;
}

export interface NotificationDeduplicationMetrics {
  deliveredCount: number;
  suppressedCount: number;
  failedCount: number;
  byChannel: Record<
    NotificationChannel,
    { delivered: number; suppressed: number; failed: number }
  >;
}

export interface DeduplicatedDeliveryResult<T = void> {
  delivered: boolean;
  suppressed: boolean;
  deduplicationKey: string;
  providerIdempotencyKey: string;
  auditId: string;
  result?: T;
}

function isUniqueConstraintViolation(error: unknown): boolean {
  const err = error as {
    code?: string;
    driverError?: { code?: string };
  } | null;
  const code = err?.code ?? err?.driverError?.code;
  return code === '23505';
}

/**
 * Guarantees at-most-once user-visible notification delivery across queue
 * retries, backfills, and replays (#1496):
 * - Builds stable, deterministic deduplication keys independent of volatile
 *   queue metadata (delivery tags, retry counts, timestamps).
 * - Persists a single unique audit record per deduplication key.
 * - Suppresses and counts duplicate deliveries.
 * - Supplies a deterministic provider idempotency identifier to downstream APIs.
 */
@Injectable()
export class NotificationDeduplicationService {
  private readonly memoryAudits = new Map<string, NotificationDeliveryAudit>();
  private deliveredCount = 0;
  private suppressedCount = 0;
  private failedCount = 0;
  private readonly byChannel: NotificationDeduplicationMetrics['byChannel'] = {
    email: { delivered: 0, suppressed: 0, failed: 0 },
    sms: { delivered: 0, suppressed: 0, failed: 0 },
    push: { delivered: 0, suppressed: 0, failed: 0 },
    in_app: { delivered: 0, suppressed: 0, failed: 0 },
  };

  constructor(
    @Optional()
    @InjectRepository(NotificationDeliveryAudit)
    private readonly auditRepo?: Repository<NotificationDeliveryAudit>,
    @Optional()
    private readonly logger?: PinoLogger,
  ) {
    (this.logger as any)?.setContext?.(NotificationDeduplicationService.name);
  }

  /**
   * Produces a stable, deterministic deduplication key across queue retries,
   * backfills, and replays. Volatile delivery metadata is deliberately excluded.
   */
  static buildDeduplicationKey(input: NotificationDedupKeyInput): string {
    const normalized = JSON.stringify({
      channel: input.channel.trim().toLowerCase(),
      recipient: input.recipient.trim().toLowerCase(),
      eventType: input.eventType.trim().toLowerCase(),
      entityId: (input.entityId ?? '').trim(),
      content: (input.content ?? '').trim(),
    });
    const digest = createHash('sha256')
      .update(normalized)
      .digest('hex')
      .slice(0, 32);
    return `notif:${input.channel}:${digest}`;
  }

  private async findAudit(
    deduplicationKey: string,
  ): Promise<NotificationDeliveryAudit | null> {
    if (this.auditRepo) {
      return this.auditRepo.findOne({ where: { deduplicationKey } });
    }
    return this.memoryAudits.get(deduplicationKey) ?? null;
  }

  private async saveAudit(
    audit: NotificationDeliveryAudit,
  ): Promise<NotificationDeliveryAudit> {
    if (this.auditRepo) {
      return this.auditRepo.save(audit);
    }
    const now = new Date();
    const record: NotificationDeliveryAudit = {
      ...audit,
      id: audit.id || randomUUID(),
      createdAt: audit.createdAt ?? now,
      updatedAt: now,
    };
    this.memoryAudits.set(record.deduplicationKey, record);
    return record;
  }

  private async insertAudit(
    draft: Partial<NotificationDeliveryAudit>,
  ): Promise<NotificationDeliveryAudit> {
    if (this.auditRepo) {
      const entity = this.auditRepo.create(draft);
      await this.auditRepo.insert(entity);
      return entity;
    }
    const key = draft.deduplicationKey!;
    if (this.memoryAudits.has(key)) {
      const err: any = new Error(
        'duplicate key value violates unique constraint',
      );
      err.code = '23505';
      throw err;
    }
    const now = new Date();
    const record = {
      id: randomUUID(),
      deduplicationKey: key,
      channel: draft.channel!,
      recipient: draft.recipient!,
      eventType: draft.eventType!,
      providerIdempotencyKey: draft.providerIdempotencyKey!,
      status: draft.status ?? 'pending',
      attemptCount: draft.attemptCount ?? 1,
      suppressedCount: draft.suppressedCount ?? 0,
      lastError: draft.lastError ?? null,
      deliveredAt: draft.deliveredAt ?? null,
      createdAt: now,
      updatedAt: now,
    } as NotificationDeliveryAudit;
    this.memoryAudits.set(key, record);
    return record;
  }

  private recordSuppression(channel: NotificationChannel): void {
    this.suppressedCount += 1;
    this.byChannel[channel].suppressed += 1;
  }

  private recordDelivered(channel: NotificationChannel): void {
    this.deliveredCount += 1;
    this.byChannel[channel].delivered += 1;
  }

  private recordFailed(channel: NotificationChannel): void {
    this.failedCount += 1;
    this.byChannel[channel].failed += 1;
  }

  /**
   * Executes `deliverFn` at most once per `deduplicationKey`.
   * - Already delivered or currently pending -> suppresses duplicate & counts it.
   * - Previously failed (e.g. transient provider error or backfill) -> reuses the
   *   existing unique audit record and retries delivery.
   */
  async executeWithDeduplication<T = void>(
    params: {
      deduplicationKey?: string;
      channel: NotificationChannel;
      recipient: string;
      eventType: string;
      entityId?: string;
      content?: string;
    },
    deliverFn: (providerIdempotencyKey: string) => Promise<T>,
  ): Promise<DeduplicatedDeliveryResult<T>> {
    const deduplicationKey =
      params.deduplicationKey ??
      NotificationDeduplicationService.buildDeduplicationKey(params);
    const providerIdempotencyKey = deduplicationKey;

    let audit = await this.findAudit(deduplicationKey);

    if (audit) {
      if (audit.status === 'delivered' || audit.status === 'pending') {
        audit.suppressedCount = (audit.suppressedCount ?? 0) + 1;
        await this.saveAudit(audit);
        this.recordSuppression(params.channel);

        this.logger?.warn(
          {
            deduplicationKey,
            channel: params.channel,
            eventType: params.eventType,
            status: audit.status,
            suppressedCount: audit.suppressedCount,
          },
          'Suppressed duplicate notification delivery',
        );

        return {
          delivered: false,
          suppressed: true,
          deduplicationKey,
          providerIdempotencyKey: audit.providerIdempotencyKey,
          auditId: audit.id,
        };
      }

      // Previously failed — allow retry/backfill while keeping the audit row unique
      audit.status = 'pending';
      audit.attemptCount = (audit.attemptCount ?? 0) + 1;
      audit.lastError = null;
      audit = await this.saveAudit(audit);
    } else {
      try {
        audit = await this.insertAudit({
          deduplicationKey,
          channel: params.channel,
          recipient: params.recipient,
          eventType: params.eventType,
          providerIdempotencyKey,
          status: 'pending',
          attemptCount: 1,
          suppressedCount: 0,
          lastError: null,
          deliveredAt: null,
        });
      } catch (error) {
        if (isUniqueConstraintViolation(error)) {
          // Concurrent retry beat us to inserting the unique audit record
          const existing = await this.findAudit(deduplicationKey);
          if (existing) {
            existing.suppressedCount = (existing.suppressedCount ?? 0) + 1;
            await this.saveAudit(existing);
          }
          this.recordSuppression(params.channel);
          this.logger?.warn(
            {
              deduplicationKey,
              channel: params.channel,
              eventType: params.eventType,
            },
            'Suppressed concurrent duplicate notification delivery',
          );
          return {
            delivered: false,
            suppressed: true,
            deduplicationKey,
            providerIdempotencyKey,
            auditId: existing?.id ?? '',
          };
        }
        throw error;
      }
    }

    try {
      const result = await deliverFn(providerIdempotencyKey);
      audit.status = 'delivered';
      audit.deliveredAt = new Date();
      audit.lastError = null;
      await this.saveAudit(audit);
      this.recordDelivered(params.channel);

      return {
        delivered: true,
        suppressed: false,
        deduplicationKey,
        providerIdempotencyKey,
        auditId: audit.id,
        result,
      };
    } catch (error: any) {
      audit.status = 'failed';
      audit.lastError = error instanceof Error ? error.message : String(error);
      await this.saveAudit(audit);
      this.recordFailed(params.channel);
      throw error;
    }
  }

  async getAuditRecord(
    deduplicationKey: string,
  ): Promise<NotificationDeliveryAudit | null> {
    return this.findAudit(deduplicationKey);
  }

  getMetrics(): NotificationDeduplicationMetrics {
    return {
      deliveredCount: this.deliveredCount,
      suppressedCount: this.suppressedCount,
      failedCount: this.failedCount,
      byChannel: {
        email: { ...this.byChannel.email },
        sms: { ...this.byChannel.sms },
        push: { ...this.byChannel.push },
        in_app: { ...this.byChannel.in_app },
      },
    };
  }
}
