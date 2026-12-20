import { BadRequestException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { InvestmentEventStore } from './investment-event-store.service';
import { InvestmentEvent } from './entities/investment-event.entity';
import { InvestmentStatus } from './entities/investment.entity';

describe('InvestmentEventStore (#1501)', () => {
  let store: InvestmentEventStore;
  let eventRepo: any;

  beforeEach(async () => {
    let seqId = 0;
    eventRepo = {
      create: jest.fn((dto) => ({
        id: `evt-${++seqId}`,
        ...dto,
        occurredAt: new Date(),
      })),
      save: jest.fn((evt) => Promise.resolve(evt)),
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(null),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InvestmentEventStore,
        { provide: getRepositoryToken(InvestmentEvent), useValue: eventRepo },
      ],
    }).compile();

    store = module.get<InvestmentEventStore>(InvestmentEventStore);
  });

  it('should be defined', () => {
    expect(store).toBeDefined();
  });

  describe('append', () => {
    it('should assign monotonic sequenceNumber and causationId when appending events', async () => {
      const first = await store.append(
        'inv-123',
        'InvestmentCreated',
        { amountUsd: 1000 },
        'actor-1',
      );

      expect(first.sequenceNumber).toBe(1);
      expect(first.causationId).toBeNull();

      eventRepo.find.mockResolvedValue([first]);
      const second = await store.append(
        'inv-123',
        'InvestmentActivated',
        {},
        'actor-1',
      );

      expect(second.sequenceNumber).toBe(2);
      expect(second.causationId).toBe(first.id);
    });

    it('should remain idempotent when appending a duplicate idempotencyKey', async () => {
      const existing = {
        id: 'evt-existing',
        investmentId: 'inv-123',
        eventType: 'InvestmentActivated',
        sequenceNumber: 2,
        causationId: 'evt-1',
        idempotencyKey: 'key-activate-1',
        payload: {},
        actorId: 'actor-1',
        occurredAt: new Date(),
      };
      eventRepo.findOne.mockResolvedValue(existing);

      const result = await store.append(
        'inv-123',
        'InvestmentActivated',
        {},
        'actor-1',
        { idempotencyKey: 'key-activate-1' },
      );

      expect(result).toBe(existing);
      expect(eventRepo.save).not.toHaveBeenCalled();
    });
  });

  describe('getEvents', () => {
    it('should query events ordered by sequenceNumber and occurredAt', async () => {
      const mockEvents = [
        {
          id: 'evt-1',
          investmentId: 'inv-123',
          eventType: 'InvestmentCreated',
          sequenceNumber: 1,
          causationId: null,
          occurredAt: new Date(),
        },
      ];
      eventRepo.find.mockResolvedValue(mockEvents);

      const events = await store.getEvents('inv-123');

      expect(events).toEqual(mockEvents);
      expect(eventRepo.find).toHaveBeenCalledWith({
        where: { investmentId: 'inv-123' },
        order: { sequenceNumber: 'ASC', occurredAt: 'ASC' },
      });
    });
  });

  describe('rebuildStateFromEvents & replay ordering', () => {
    it('should restore canonical order via sequenceNumber even when events arrive scrambled with inverted timestamps', async () => {
      const t = (ms: number) => new Date(1_750_000_000_000 + ms);
      // Arrived completely out of order and with inverted occurredAt timestamps
      const scrambled = [
        {
          id: 'evt-4',
          investmentId: 'inv-123',
          eventType: 'InvestmentCompleted',
          sequenceNumber: 4,
          causationId: 'evt-3',
          occurredAt: t(100),
        },
        {
          id: 'evt-2',
          investmentId: 'inv-123',
          eventType: 'InvestmentActivated',
          sequenceNumber: 2,
          causationId: 'evt-1',
          occurredAt: t(300),
        },
        {
          id: 'evt-3',
          investmentId: 'inv-123',
          eventType: 'InvestmentReleaseStarted',
          sequenceNumber: 3,
          causationId: 'evt-2',
          occurredAt: t(200),
        },
        {
          id: 'evt-1',
          investmentId: 'inv-123',
          eventType: 'InvestmentCreated',
          sequenceNumber: 1,
          causationId: null,
          occurredAt: t(400),
        },
      ];
      eventRepo.find.mockResolvedValue(scrambled);

      const projection = await store.rebuildStateFromEvents('inv-123');

      expect(projection.investmentId).toBe('inv-123');
      expect(projection.status).toBe(InvestmentStatus.COMPLETED);
      expect(projection.eventCount).toBe(4);
      expect(projection.appliedCount).toBe(4);
      expect(projection.deferredEvents).toHaveLength(0);
      expect(projection.lastSequenceNumber).toBe(4);
      expect(projection.lastEventId).toBe('evt-4');
    });

    it('should restore order via causationId chain when sequenceNumber is not populated', async () => {
      const now = new Date();
      const causationOnly = [
        {
          id: 'evt-3',
          investmentId: 'inv-123',
          eventType: 'InvestmentCompleted',
          sequenceNumber: 0,
          causationId: 'evt-2',
          occurredAt: now,
        },
        {
          id: 'evt-2',
          investmentId: 'inv-123',
          eventType: 'InvestmentActivated',
          sequenceNumber: 0,
          causationId: 'evt-1',
          occurredAt: now,
        },
        {
          id: 'evt-1',
          investmentId: 'inv-123',
          eventType: 'InvestmentCreated',
          sequenceNumber: 0,
          causationId: null,
          occurredAt: now,
        },
      ];
      eventRepo.find.mockResolvedValue(causationOnly);

      const projection = await store.rebuildStateFromEvents('inv-123');

      expect(projection.status).toBe(InvestmentStatus.COMPLETED);
      expect(projection.appliedCount).toBe(3);
      expect(projection.deferredEvents).toHaveLength(0);
    });

    it('should deduplicate duplicate event deliveries by id and idempotencyKey idempotently', async () => {
      const now = new Date();
      const withDuplicates = [
        {
          id: 'evt-1',
          investmentId: 'inv-123',
          eventType: 'InvestmentCreated',
          sequenceNumber: 1,
          causationId: null,
          idempotencyKey: 'create-1',
          occurredAt: now,
        },
        {
          id: 'evt-1',
          investmentId: 'inv-123',
          eventType: 'InvestmentCreated',
          sequenceNumber: 1,
          causationId: null,
          idempotencyKey: 'create-1',
          occurredAt: now,
        },
        {
          id: 'evt-2',
          investmentId: 'inv-123',
          eventType: 'InvestmentActivated',
          sequenceNumber: 2,
          causationId: 'evt-1',
          idempotencyKey: 'activate-1',
          occurredAt: now,
        },
        {
          id: 'evt-2-redelivered',
          investmentId: 'inv-123',
          eventType: 'InvestmentActivated',
          sequenceNumber: 2,
          causationId: 'evt-1',
          idempotencyKey: 'activate-1',
          occurredAt: now,
        },
      ];
      eventRepo.find.mockResolvedValue(withDuplicates);

      const projection = await store.rebuildStateFromEvents('inv-123');

      expect(projection.status).toBe(InvestmentStatus.ACTIVE);
      expect(projection.eventCount).toBe(2);
      expect(projection.appliedCount).toBe(2);
      expect(projection.duplicatesSkipped).toBe(2);
    });

    it('should safely retain out-of-order events whose prerequisite transition is missing (and reject in strict mode)', async () => {
      const now = new Date();
      // InvestmentCompleted arrived before InvestmentActivated!
      const missingPrerequisite = [
        {
          id: 'evt-1',
          investmentId: 'inv-123',
          eventType: 'InvestmentCreated',
          sequenceNumber: 1,
          causationId: null,
          occurredAt: now,
        },
        {
          id: 'evt-3',
          investmentId: 'inv-123',
          eventType: 'InvestmentCompleted',
          sequenceNumber: 3,
          causationId: 'evt-2',
          occurredAt: now,
        },
      ];
      eventRepo.find.mockResolvedValue(missingPrerequisite);

      const projection = await store.rebuildStateFromEvents('inv-123');
      expect(projection.status).toBe(InvestmentStatus.PENDING);
      expect(projection.appliedCount).toBe(1);
      expect(projection.deferredEvents).toHaveLength(1);
      expect(projection.deferredEvents[0].id).toBe('evt-3');

      await expect(
        store.rebuildStateFromEvents('inv-123', { strict: true }),
      ).rejects.toThrow(BadRequestException);
    });

    it('should reject transitions after a terminal CANCELLED state', async () => {
      const now = new Date();
      const invalidAfterTerminal = [
        {
          id: 'evt-1',
          investmentId: 'inv-123',
          eventType: 'InvestmentCreated',
          sequenceNumber: 1,
          causationId: null,
          occurredAt: now,
        },
        {
          id: 'evt-2',
          investmentId: 'inv-123',
          eventType: 'InvestmentCancelledByUser',
          sequenceNumber: 2,
          causationId: 'evt-1',
          occurredAt: now,
        },
        {
          id: 'evt-3',
          investmentId: 'inv-123',
          eventType: 'InvestmentActivated',
          sequenceNumber: 3,
          causationId: 'evt-2',
          occurredAt: now,
        },
      ];
      eventRepo.find.mockResolvedValue(invalidAfterTerminal);

      const projection = await store.rebuildStateFromEvents('inv-123');
      expect(projection.status).toBe(InvestmentStatus.CANCELLED);
      expect(projection.deferredEvents).toHaveLength(1);
      expect(projection.deferredEvents[0].eventType).toBe(
        'InvestmentActivated',
      );
    });
  });
});
