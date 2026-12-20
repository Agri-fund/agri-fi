import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  InvestmentEvent,
  InvestmentEventType,
} from './entities/investment-event.entity';
import { InvestmentStatus } from './entities/investment.entity';

/**
 * Documented investment lifecycle state machine (#1501).
 *
 * Maps each current `InvestmentStatus` to the valid domain transition events
 * and their resulting target states. Terminal states (`COMPLETED`, `CANCELLED`,
 * `REFUNDED`, `FAILED`) have no outbound transitions.
 */
export const INVESTMENT_STATE_TRANSITIONS: Record<
  InvestmentStatus,
  Partial<Record<InvestmentEventType, InvestmentStatus>>
> = {
  [InvestmentStatus.PENDING]: {
    InvestmentCreated: InvestmentStatus.PENDING,
    InvestmentActivated: InvestmentStatus.ACTIVE,
    InvestmentCancelledByUser: InvestmentStatus.CANCELLED,
    InvestmentRefunded: InvestmentStatus.REFUNDED,
    InvestmentFailedEscrow: InvestmentStatus.FAILED,
  },
  [InvestmentStatus.CONFIRMED]: {
    InvestmentActivated: InvestmentStatus.ACTIVE,
    InvestmentReleaseStarted: InvestmentStatus.RELEASING,
    InvestmentRefunded: InvestmentStatus.REFUNDED,
    InvestmentFailedEscrow: InvestmentStatus.FAILED,
  },
  [InvestmentStatus.ACTIVE]: {
    InvestmentReleaseStarted: InvestmentStatus.RELEASING,
    InvestmentCompleted: InvestmentStatus.COMPLETED,
    InvestmentRefunded: InvestmentStatus.REFUNDED,
    InvestmentFailedEscrow: InvestmentStatus.FAILED,
  },
  [InvestmentStatus.RELEASING]: {
    InvestmentCompleted: InvestmentStatus.COMPLETED,
    InvestmentRefunded: InvestmentStatus.REFUNDED,
    InvestmentFailedEscrow: InvestmentStatus.FAILED,
  },
  [InvestmentStatus.COMPLETED]: {},
  [InvestmentStatus.CANCELLED]: {},
  [InvestmentStatus.REFUNDED]: {},
  [InvestmentStatus.FAILED]: {},
};

export interface AppendEventMetadata {
  sequenceNumber?: number;
  causationId?: string | null;
  idempotencyKey?: string | null;
}

export interface ReplayOptions {
  /**
   * When `true`, throws `BadRequestException` if any event cannot be applied
   * in valid state-machine order (e.g. missing prerequisite transition).
   * When `false` (default), out-of-order events are safely retained in
   * `deferredEvents` without corrupting the projected state.
   */
  strict?: boolean;
}

export interface StateProjection {
  investmentId: string;
  status: InvestmentStatus;
  eventCount: number;
  appliedCount: number;
  duplicatesSkipped: number;
  deferredEvents: InvestmentEvent[];
  lastSequenceNumber: number;
  lastEventId: string | null;
  lastEventAt: Date | null;
}

@Injectable()
export class InvestmentEventStore {
  private readonly logger = new Logger(InvestmentEventStore.name);

  constructor(
    @InjectRepository(InvestmentEvent)
    private readonly eventRepo: Repository<InvestmentEvent>,
  ) {}

  /**
   * Appends an immutable event to the event log with monotonic sequence and
   * causation identifiers. Duplicate deliveries sharing an `idempotencyKey`
   * return the previously recorded event without creating a duplicate row.
   */
  async append(
    investmentId: string,
    eventType: InvestmentEventType,
    payload: Record<string, any> = {},
    actorId?: string,
    metadata?: AppendEventMetadata,
  ): Promise<InvestmentEvent> {
    const idempotencyKey = metadata?.idempotencyKey ?? null;

    if (idempotencyKey && typeof this.eventRepo.findOne === 'function') {
      const existing = await this.eventRepo.findOne({
        where: { investmentId, idempotencyKey },
      });
      if (existing) {
        this.logger.debug(
          `Idempotent duplicate event skipped for investment ${investmentId} (key=${idempotencyKey})`,
        );
        return existing;
      }
    }

    let sequenceNumber = metadata?.sequenceNumber;
    let causationId = metadata?.causationId;

    if (
      (sequenceNumber === undefined || causationId === undefined) &&
      typeof this.eventRepo.find === 'function'
    ) {
      const prior = (await this.getEvents(investmentId)) ?? [];
      const orderedPrior = this.orderEvents(prior);
      const last = orderedPrior[orderedPrior.length - 1];
      if (sequenceNumber === undefined) {
        const maxSeq = orderedPrior.reduce(
          (max, e) => Math.max(max, e.sequenceNumber ?? 0),
          0,
        );
        sequenceNumber = Math.max(maxSeq, orderedPrior.length) + 1;
      }
      if (causationId === undefined) {
        causationId = last?.id ?? null;
      }
    }

    const event = this.eventRepo.create({
      investmentId,
      eventType,
      payload,
      actorId: actorId ?? null,
      sequenceNumber: sequenceNumber ?? 1,
      causationId: causationId ?? null,
      idempotencyKey,
    });
    const saved = await this.eventRepo.save(event);
    this.logger.log(
      `Appended event ${eventType} (#${saved.sequenceNumber}) for investment ${investmentId}`,
    );
    return saved;
  }

  /**
   * Retrieves all events for an investment in deterministic domain order
   * (sequence number, causation chain, then occurredAt).
   */
  async getEvents(investmentId: string): Promise<InvestmentEvent[]> {
    const events = await this.eventRepo.find({
      where: { investmentId },
      order: { sequenceNumber: 'ASC', occurredAt: 'ASC' },
    });
    return this.orderEvents(events ?? []);
  }

  /**
   * Appends a refund allocation event guarded by an idempotency key.
   * If an allocation event with the same key already exists, the original
   * event is returned instead of creating a duplicate event or audit entry.
   */
  async appendRefundAllocation(
    investmentId: string,
    idempotencyKey: string,
    payload: Record<string, any> = {},
    actorId?: string,
  ): Promise<InvestmentEvent> {
    const existing = await this.findRefundAllocation(
      investmentId,
      idempotencyKey,
    );
    if (existing) {
      this.logger.log(
        `Duplicate refund allocation ${idempotencyKey} for investment ${investmentId}; returning original result`,
      );
      return existing;
    }

    return this.append(
      investmentId,
      InvestmentEventType.REFUND_ALLOCATION,
      { ...payload, idempotencyKey },
      actorId,
    );
  }

  /**
   * Looks up the original refund allocation event for an idempotency key.
   */
  async findRefundAllocation(
    investmentId: string,
    idempotencyKey: string,
  ): Promise<InvestmentEvent | null> {
    const events = await this.eventRepo.find({
      where: {
        investmentId,
        eventType: InvestmentEventType.REFUND_ALLOCATION,
      },
      order: { occurredAt: 'ASC' },
    });

    return (
      events.find(
        (event) => event.payload?.idempotencyKey === idempotencyKey,
      ) ?? null
    );
  }

  /**
   * Derives current investment state projection by replaying persisted events
   * in canonical domain order against the documented state machine.
   */
  async rebuildStateFromEvents(
    investmentId: string,
    options: ReplayOptions = {},
  ): Promise<StateProjection> {
    const events = await this.getEvents(investmentId);
    if (events.length === 0) {
      throw new NotFoundException(
        `No events found for investment ${investmentId}`,
      );
    }
    return this.replayEventStream(investmentId, events, options);
  }

  /**
   * Pure domain replay engine: deduplicates, restores canonical ordering using
   * sequence and causation identifiers, and applies valid state-machine
   * transitions while safely retaining (or rejecting in strict mode) any
   * out-of-order events whose prerequisites have not yet arrived.
   */
  replayEventStream(
    investmentId: string,
    rawEvents: InvestmentEvent[],
    options: ReplayOptions = {},
  ): StateProjection {
    if (rawEvents.length === 0) {
      throw new NotFoundException(
        `No events found for investment ${investmentId}`,
      );
    }

    // 1. Deduplicate by event ID and idempotencyKey
    const seenIds = new Set<string>();
    const seenKeys = new Set<string>();
    const uniqueEvents: InvestmentEvent[] = [];
    let duplicatesSkipped = 0;

    for (const evt of rawEvents) {
      const hasSeenId = Boolean(evt.id && seenIds.has(evt.id));
      const hasSeenKey = Boolean(
        evt.idempotencyKey && seenKeys.has(evt.idempotencyKey),
      );
      if (hasSeenId || hasSeenKey) {
        duplicatesSkipped += 1;
        continue;
      }
      if (evt.id) seenIds.add(evt.id);
      if (evt.idempotencyKey) seenKeys.add(evt.idempotencyKey);
      uniqueEvents.push(evt);
    }

    // 2. Restore canonical domain order (sequenceNumber -> causation chain -> occurredAt)
    const ordered = this.orderEvents(uniqueEvents);

    // 3. Apply transitions against the documented state machine, retaining
    //    out-of-order events and retrying them whenever state advances.
    let status = InvestmentStatus.PENDING;
    let hasCreated = false;
    let appliedCount = 0;
    let lastSequenceNumber = 0;
    let lastEventId: string | null = null;
    let lastEventAt: Date | null = null;
    const appliedIds = new Set<string>();
    const deferred: InvestmentEvent[] = [];

    const canApply = (evt: InvestmentEvent): InvestmentStatus | null => {
      // If the event specifies a causationId that exists in the stream or is
      // not yet applied, defer until its causal parent is applied.
      if (
        evt.causationId &&
        !appliedIds.has(evt.causationId) &&
        uniqueEvents.some((e) => e.id === evt.causationId)
      ) {
        return null;
      }

      if (evt.eventType === 'InvestmentCreated') {
        if (hasCreated) {
          // Idempotent duplicate creation event
          return status;
        }
        return InvestmentStatus.PENDING;
      }

      const nextStatus = INVESTMENT_STATE_TRANSITIONS[status]?.[evt.eventType];
      return nextStatus ?? null;
    };

    const applyEvent = (evt: InvestmentEvent, nextStatus: InvestmentStatus) => {
      if (evt.eventType === 'InvestmentCreated') {
        hasCreated = true;
      }
      status = nextStatus;
      appliedCount += 1;
      if (evt.id) appliedIds.add(evt.id);
      if (evt.sequenceNumber && evt.sequenceNumber > lastSequenceNumber) {
        lastSequenceNumber = evt.sequenceNumber;
      }
      lastEventId = evt.id ?? lastEventId;
      lastEventAt = evt.occurredAt ?? lastEventAt;
    };

    const drainDeferred = () => {
      let progressed = true;
      while (progressed && deferred.length > 0) {
        progressed = false;
        for (let i = 0; i < deferred.length; i++) {
          const candidate = deferred[i];
          const next = canApply(candidate);
          if (next !== null) {
            deferred.splice(i, 1);
            applyEvent(candidate, next);
            progressed = true;
            break;
          }
        }
      }
    };

    for (const evt of ordered) {
      const next = canApply(evt);
      if (next !== null) {
        applyEvent(evt, next);
        drainDeferred();
      } else {
        deferred.push(evt);
      }
    }

    // Final pass in case reordering resolved dependencies
    drainDeferred();

    if (options.strict && deferred.length > 0) {
      const bad = deferred[0];
      throw new BadRequestException(
        `Out-of-order or invalid transition "${bad.eventType}" (id=${bad.id}, seq=${bad.sequenceNumber ?? 0}) from state "${status}".`,
      );
    }

    return {
      investmentId,
      status,
      eventCount: uniqueEvents.length,
      appliedCount,
      duplicatesSkipped,
      deferredEvents: deferred,
      lastSequenceNumber,
      lastEventId,
      lastEventAt,
    };
  }

  /**
   * Restores canonical domain ordering:
   * 1. Positive `sequenceNumber` ascending when present.
   * 2. Topological causation order (`causationId` -> parent `id`) when
   *    sequence numbers are equal or unset.
   * 3. Chronological `occurredAt` ascending, then `id` ascending.
   */
  orderEvents(events: InvestmentEvent[]): InvestmentEvent[] {
    if (events.length <= 1) return [...events];

    const byId = new Map<string, InvestmentEvent>();
    for (const evt of events) {
      if (evt.id) byId.set(evt.id, evt);
    }

    // Compute causal depth so parent events always precede their effects
    // when sequence numbers are absent or tied.
    const depthCache = new Map<string, number>();
    const computeDepth = (
      evt: InvestmentEvent,
      visiting = new Set<string>(),
    ): number => {
      if (!evt.id) return 0;
      const cached = depthCache.get(evt.id);
      if (cached !== undefined) return cached;
      if (!evt.causationId || !byId.has(evt.causationId)) {
        depthCache.set(evt.id, 0);
        return 0;
      }
      if (visiting.has(evt.id)) {
        // Cycle guard
        return 0;
      }
      visiting.add(evt.id);
      const depth = 1 + computeDepth(byId.get(evt.causationId)!, visiting);
      depthCache.set(evt.id, depth);
      return depth;
    };

    const hasExplicitSequence = events.every(
      (e) => typeof e.sequenceNumber === 'number' && e.sequenceNumber > 0,
    );

    return [...events].sort((a, b) => {
      if (hasExplicitSequence && a.sequenceNumber !== b.sequenceNumber) {
        return a.sequenceNumber - b.sequenceNumber;
      }

      const depthA = computeDepth(a);
      const depthB = computeDepth(b);
      if (depthA !== depthB) {
        return depthA - depthB;
      }

      const seqA = a.sequenceNumber ?? 0;
      const seqB = b.sequenceNumber ?? 0;
      if (seqA > 0 && seqB > 0 && seqA !== seqB) {
        return seqA - seqB;
      }

      const timeA = a.occurredAt ? new Date(a.occurredAt).getTime() : 0;
      const timeB = b.occurredAt ? new Date(b.occurredAt).getTime() : 0;
      if (timeA !== timeB) {
        return timeA - timeB;
      }

      return String(a.id ?? '').localeCompare(String(b.id ?? ''));
    });
  }
}
