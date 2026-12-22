/**
 * Soroban Event Indexer Service Unit Tests
 */

import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';
import { SorobanEventIndexer } from './soroban-event-indexer.service';
import {
  TransactionLog,
  TxStatus,
} from '../database/entities/transaction-log.entity';
import { ShipmentMilestone } from '../shipments/entities/shipment-milestone.entity';
import { TradeDeal } from '../trade-deals/entities/trade-deal.entity';
import { QueueService } from '../queue/queue.service';

describe('SorobanEventIndexer', () => {
  let service: SorobanEventIndexer;
  let txLogRepo: any;
  let milestoneRepo: any;
  let dealRepo: any;
  let queueService: any;
  let configService: any;
  let logger: any;

  beforeEach(async () => {
    // Setup mocks
    txLogRepo = {
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      findOne: jest.fn(),
      save: jest.fn(),
    };

    milestoneRepo = {
      findOne: jest.fn(),
      save: jest.fn(),
      update: jest.fn(),
    };

    dealRepo = {
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      findOne: jest.fn(),
    };

    queueService = {
      emit: jest.fn(),
    };

    configService = {
      get: jest.fn((key: string, defaultValue?: any) => {
        const config: Record<string, any> = {
          SOROBAN_RPC_URL: 'https://soroban-testnet.stellar.org',
          STELLAR_HORIZON_URL: 'https://horizon-testnet.stellar.org',
          STELLAR_NETWORK: 'testnet',
          SOROBAN_EVENT_INDEXING_ENABLED: 'true',
          SOROBAN_EVENT_POLLING_INTERVAL_MS: 10000,
          FARM_CAMPAIGN_CONTRACT:
            'C1111111111111111111111111111111111111111111111111111111111',
          PROJECT_FACTORY_CONTRACT:
            'C2222222222222222222222222222222222222222222222222222222222',
          REVENUE_DISTRIBUTOR_CONTRACT:
            'C3333333333333333333333333333333333333333333333333333333333',
          MARKETPLACE_SETTLEMENT_CONTRACT:
            'C4444444444444444444444444444444444444444444444444444444444',
        };
        return config[key] ?? defaultValue;
      }),
    };

    logger = {
      setContext: jest.fn(),
      info: jest.fn(),
      debug: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SorobanEventIndexer,
        { provide: ConfigService, useValue: configService },
        { provide: PinoLogger, useValue: logger },
        { provide: getRepositoryToken(TransactionLog), useValue: txLogRepo },
        {
          provide: getRepositoryToken(ShipmentMilestone),
          useValue: milestoneRepo,
        },
        { provide: getRepositoryToken(TradeDeal), useValue: dealRepo },
        { provide: QueueService, useValue: queueService },
      ],
    }).compile();

    service = module.get<SorobanEventIndexer>(SorobanEventIndexer);
  });

  afterEach(() => {
    service.onModuleDestroy();
  });

  describe('onModuleInit', () => {
    it('should initialize successfully', async () => {
      await service.onModuleInit();
      expect(logger.info).toHaveBeenCalledWith(
        expect.any(Object),
        'Initializing Soroban event indexer...',
      );
    });

    it('should not initialize if event indexing is disabled', async () => {
      configService.get.mockImplementation((key: string) => {
        if (key === 'SOROBAN_EVENT_INDEXING_ENABLED') return 'false';
        return configService.get(key);
      });

      await service.onModuleInit();
      expect(logger.info).toHaveBeenCalledWith(
        'Soroban event indexing is disabled',
      );
    });
  });

  describe('handleMilestoneCompleted', () => {
    it('should update transaction log and milestone with completion event', async () => {
      const txHash = 'tx123abc';
      const milestone = {
        id: 'ms-001',
        tradeDealId: 'deal-001',
        stellarTxId: null,
        save: jest.fn(),
      };

      milestoneRepo.findOne.mockResolvedValue(milestone);

      // Access private method for testing (not ideal but necessary)
      const handleMethod = (service as any).handleMilestoneCompleted;
      await handleMethod.call(
        service,
        { dealId: 'deal-001', milestoneIndex: 0 },
        txHash,
      );

      expect(txLogRepo.update).toHaveBeenCalledWith(
        { txHash },
        { status: TxStatus.SUCCESS },
      );

      expect(milestoneRepo.findOne).toHaveBeenCalled();
      expect(milestone.save).toHaveBeenCalled();

      expect(queueService.emit).toHaveBeenCalledWith(
        'milestone.completed',
        expect.objectContaining({
          dealId: 'deal-001',
          txHash,
        }),
      );
    });

    it('should handle missing milestone gracefully', async () => {
      milestoneRepo.findOne.mockResolvedValue(null);

      const handleMethod = (service as any).handleMilestoneCompleted;
      await expect(
        handleMethod.call(service, { dealId: 'deal-001' }, 'tx123'),
      ).resolves.not.toThrow();

      // Should still log but not crash
      expect(logger.info).not.toHaveBeenCalled();
    });
  });

  describe('handlePartialRelease', () => {
    it('should emit the partial release queue event', async () => {
      const handleMethod = (service as any).handlePartialRelease;
      const data = {
        dealId: 'deal-001',
        amountBps: 2500,
        amount: 25000,
      };
      const txHash = 'tx-partial-001';

      await handleMethod.call(service, data, txHash);

      expect(txLogRepo.update).toHaveBeenCalledWith(
        { txHash },
        {
          status: TxStatus.SUCCESS,
          dealId: 'deal-001',
        },
      );

      expect(queueService.emit).toHaveBeenCalledWith(
        'milestone.partial_release',
        expect.objectContaining({
          dealId: 'deal-001',
          amountBps: 2500,
          amount: 25000,
          txHash,
        }),
      );
    });
  });

  describe('handleFundingReceived', () => {
    it('should update transaction log and emit investment confirmed event', async () => {
      const handleMethod = (service as any).handleFundingReceived;
      const data = {
        dealId: 'deal-001',
        investorId: 'inv-001',
        amount: 1000000,
      };
      const txHash = 'tx456def';

      await handleMethod.call(service, data, txHash);

      expect(txLogRepo.update).toHaveBeenCalledWith(
        { txHash },
        {
          status: TxStatus.SUCCESS,
          dealId: 'deal-001',
          userId: 'inv-001',
        },
      );

      expect(queueService.emit).toHaveBeenCalledWith(
        'investment.confirmed',
        expect.objectContaining({
          dealId: 'deal-001',
          investorId: 'inv-001',
          amount: 1000000,
          txHash,
        }),
      );
    });
  });

  describe('handleCampaignStatusChanged', () => {
    it('should update deal status and emit event', async () => {
      const handleMethod = (service as any).handleCampaignStatusChanged;
      const data = {
        dealId: 'deal-001',
        newStatus: 'funded',
      };
      const txHash = 'tx789ghi';

      dealRepo.findOne.mockResolvedValue({ id: 'deal-001', status: 'funded' });

      await handleMethod.call(service, data, txHash);

      expect(dealRepo.update).toHaveBeenCalledWith(
        { id: 'deal-001' },
        { status: 'funded' },
      );

      expect(queueService.emit).toHaveBeenCalledWith(
        'deal.status.changed',
        expect.objectContaining({
          dealId: 'deal-001',
          status: 'funded',
          txHash,
        }),
      );

      // No discrepancy alert should be fired when DB matches chain
      expect(queueService.emit).not.toHaveBeenCalledWith(
        'deal.status.discrepancy',
        expect.anything(),
      );
    });

    it('should fire discrepancy alert when DB status differs from on-chain status after sync', async () => {
      const handleMethod = (service as any).handleCampaignStatusChanged;
      const data = {
        dealId: 'deal-001',
        newStatus: 'funded',
      };
      const txHash = 'tx-discrepancy';

      // DB still shows 'open' after update (e.g. concurrent modification)
      dealRepo.findOne.mockResolvedValue({ id: 'deal-001', status: 'open' });

      await handleMethod.call(service, data, txHash);

      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          dealId: 'deal-001',
          onChainStatus: 'funded',
          dbStatus: 'open',
          txHash,
        }),
        expect.stringContaining('Discrepancy detected'),
      );

      expect(queueService.emit).toHaveBeenCalledWith(
        'deal.status.discrepancy',
        expect.objectContaining({
          dealId: 'deal-001',
          onChainStatus: 'funded',
          dbStatus: 'open',
          txHash,
        }),
      );
    });
  });

  describe('getStatus', () => {
    it('should return indexer status', () => {
      const status = service.getStatus();

      expect(status).toHaveProperty('isRunning');
      expect(status).toHaveProperty('lastLedger');
      expect(status).toHaveProperty('processedEventsCount');
      expect(typeof status.isRunning).toBe('boolean');
      expect(typeof status.lastLedger).toBe('number');
      expect(typeof status.processedEventsCount).toBe('number');
    });
  });

  describe('Event deduplication', () => {
    it('should not process duplicate events', async () => {
      const event = {
        id: 'evt-001',
        transactionHash: 'tx999',
        ledger: 1000,
        contractId:
          'C1111111111111111111111111111111111111111111111111111111111',
        type: 'milestone_completed',
        topic: [],
        value: { dealId: 'deal-001', milestoneIndex: 0 },
      };

      // Process event twice
      const processMethod = (service as any).processEvent;

      txLogRepo.update.mockResolvedValue({ affected: 1 });
      milestoneRepo.findOne.mockResolvedValue({
        id: 'ms-001',
        save: jest.fn(),
      });

      await processMethod.call(service, event);
      await processMethod.call(service, event);

      // Should only process once (cache prevents duplicate)
      expect(txLogRepo.update).toHaveBeenCalledTimes(1);
    });
  });

  describe('Error handling', () => {
    it('should log errors without throwing', async () => {
      const handleMethod = (service as any).handleMilestoneCompleted;
      txLogRepo.update.mockRejectedValue(new Error('DB error'));

      await expect(
        handleMethod.call(service, { dealId: 'deal-001' }, 'tx123'),
      ).resolves.not.toThrow();

      expect(logger.error).toHaveBeenCalled();
    });
  });

  describe('Integration: full indexer -> DB flow for campaign_status_changed', () => {
    it('should process a status_changed event end-to-end: normalize -> dispatch -> upsert deal status', async () => {
      // Simulate a raw contract event arriving from Soroban RPC
      const rawEvent = {
        id: 'evt-status-001',
        transactionHash: 'tx-status-001',
        ledger: 2000,
        contractId:
          'C1111111111111111111111111111111111111111111111111111111111',
        type: 'campaign_status_changed',
        topic: ['farm_campaign.status_changed'],
        value: { dealId: 'deal-int-001', newStatus: 'funded' },
      };

      dealRepo.update.mockResolvedValue({ affected: 1 });
      dealRepo.findOne.mockResolvedValue({
        id: 'deal-int-001',
        status: 'funded',
      });

      const processMethod = (service as any).processEvent;
      await processMethod.call(service, rawEvent);

      // Deal status should be upserted in the database
      expect(dealRepo.update).toHaveBeenCalledWith(
        { id: 'deal-int-001' },
        { status: 'funded' },
      );

      // Re-read happened for discrepancy verification
      expect(dealRepo.findOne).toHaveBeenCalledWith({
        where: { id: 'deal-int-001' },
      });

      // Queue event emitted for downstream processing
      expect(queueService.emit).toHaveBeenCalledWith(
        'deal.status.changed',
        expect.objectContaining({
          dealId: 'deal-int-001',
          status: 'funded',
          txHash: 'tx-status-001',
        }),
      );
    });

    it('should be idempotent: replaying the same event does not duplicate updates', async () => {
      const rawEvent = {
        id: 'evt-status-002',
        transactionHash: 'tx-status-002',
        ledger: 2010,
        contractId:
          'C1111111111111111111111111111111111111111111111111111111111',
        type: 'campaign_status_changed',
        topic: ['farm_campaign.status_changed'],
        value: { dealId: 'deal-int-002', newStatus: 'completed' },
      };

      dealRepo.update.mockResolvedValue({ affected: 1 });
      dealRepo.findOne.mockResolvedValue({
        id: 'deal-int-002',
        status: 'completed',
      });

      const processMethod = (service as any).processEvent;

      // Process the same event twice
      await processMethod.call(service, rawEvent);
      await processMethod.call(service, rawEvent);

      // dealRepo.update should only be called once (cache prevents duplicate)
      expect(dealRepo.update).toHaveBeenCalledTimes(1);
    });

    it('should fire discrepancy alert when DB and chain state differ after sync', async () => {
      const rawEvent = {
        id: 'evt-status-003',
        transactionHash: 'tx-status-003',
        ledger: 2020,
        contractId:
          'C1111111111111111111111111111111111111111111111111111111111',
        type: 'campaign_status_changed',
        topic: ['farm_campaign.status_changed'],
        value: { dealId: 'deal-int-003', newStatus: 'funded' },
      };

      dealRepo.update.mockResolvedValue({ affected: 1 });
      // DB still shows 'open' after the update (e.g. concurrent modification)
      dealRepo.findOne.mockResolvedValue({
        id: 'deal-int-003',
        status: 'open',
      });

      const processMethod = (service as any).processEvent;
      await processMethod.call(service, rawEvent);

      // Discrepancy alert emitted
      expect(queueService.emit).toHaveBeenCalledWith(
        'deal.status.discrepancy',
        expect.objectContaining({
          dealId: 'deal-int-003',
          onChainStatus: 'funded',
          dbStatus: 'open',
          txHash: 'tx-status-003',
        }),
      );
    });
  });

  describe('Pagination, cursor safety, and gap scanning (#1520)', () => {
    const contractId =
      'C1111111111111111111111111111111111111111111111111111111111';

    const statusEvent = (id: string, ledger: number, dealId: string) => ({
      id,
      transactionHash: `tx-${id}`,
      ledger,
      contractId,
      type: 'campaign_status_changed',
      topic: ['farm_campaign.status_changed'],
      value: { dealId, newStatus: 'funded' },
    });

    it('processes reordered results in ledger order and tolerates repeated event IDs', async () => {
      const rpcServer = {
        getEvents: jest.fn().mockResolvedValue({
          events: [
            statusEvent('evt-b', 105, 'deal-b'),
            statusEvent('evt-a', 102, 'deal-a'),
            statusEvent('evt-a', 102, 'deal-a'),
          ],
          latestLedger: 110,
        }),
      };
      (service as any).rpcServer = rpcServer;
      (service as any).isRunning = true;
      (service as any).lastLedger = 101;
      dealRepo.findOne.mockResolvedValue({ id: 'deal', status: 'funded' });

      await (service as any).pollForEvents();

      expect(dealRepo.update.mock.calls.map((call: any[]) => call[1])).toEqual([
        { status: 'funded' },
        { status: 'funded' },
      ]);
      expect(
        dealRepo.update.mock.calls.map((call: any[]) => call[0].id),
      ).toEqual(['deal-a', 'deal-b']);
      expect((service as any).lastLedger).toBe(111);
      expect(service.getStatus().replayMetrics.duplicatesSkipped).toBe(1);
    });

    it('follows cursor pagination instead of dropping events after the first page', async () => {
      const firstPage = Array.from({ length: 100 }, (_, i) => ({
        id: `evt-page-${i}`,
        transactionHash: `tx-page-${i}`,
        ledger: 120,
        contractId: 'CUNKNOWN',
        type: 'unknown',
        topic: [],
        value: {},
      }));
      const secondPage = [
        {
          id: 'evt-page-100',
          transactionHash: 'tx-page-100',
          ledger: 121,
          contractId: 'CUNKNOWN',
          type: 'unknown',
          topic: [],
          value: {},
        },
      ];
      const rpcServer = {
        getEvents: jest
          .fn()
          .mockResolvedValueOnce({
            events: firstPage,
            latestLedger: 125,
            cursor: 'cursor-1',
          })
          .mockResolvedValueOnce({
            events: secondPage,
            latestLedger: 125,
            cursor: 'cursor-2',
          }),
      };
      (service as any).rpcServer = rpcServer;
      (service as any).isRunning = true;
      (service as any).lastLedger = 120;

      await (service as any).pollForEvents();

      expect(rpcServer.getEvents).toHaveBeenCalledTimes(2);
      expect(rpcServer.getEvents.mock.calls[0][0]).toEqual(
        expect.objectContaining({ startLedger: 120 }),
      );
      expect(rpcServer.getEvents.mock.calls[1][0]).toEqual(
        expect.objectContaining({ cursor: 'cursor-1' }),
      );
      expect((service as any).lastLedger).toBe(126);
      expect(service.getStatus().processedEventsCount).toBe(101);
    });

    it('holds the cursor when persistence fails and retries the same event', async () => {
      const event = statusEvent('evt-retry', 205, 'deal-retry');
      const rpcServer = {
        getEvents: jest
          .fn()
          .mockResolvedValue({ events: [event], latestLedger: 210 }),
      };
      (service as any).rpcServer = rpcServer;
      (service as any).isRunning = true;
      (service as any).lastLedger = 200;
      dealRepo.findOne.mockResolvedValue({
        id: 'deal-retry',
        status: 'funded',
      });
      dealRepo.update.mockRejectedValueOnce(new Error('db down'));

      await (service as any).pollForEvents();
      expect((service as any).lastLedger).toBe(205);
      expect(service.getStatus().processedEventsCount).toBe(0);

      dealRepo.update.mockResolvedValue({ affected: 1 });
      await (service as any).pollForEvents();
      expect((service as any).lastLedger).toBe(211);
      expect(service.getStatus().processedEventsCount).toBe(1);
    });

    it('bounded gap scan detects missing ledger ranges and reports metrics', async () => {
      const rpcServer = {
        getEvents: jest
          .fn()
          .mockResolvedValueOnce({ events: [], latestLedger: 320 })
          .mockResolvedValueOnce({
            events: [{ ledger: 210 }],
            latestLedger: 320,
          }),
      };
      (service as any).rpcServer = rpcServer;

      const gaps = await service.scanForGapRanges(10, 400, 200, contractId);

      expect(rpcServer.getEvents).toHaveBeenCalledTimes(2);
      expect(gaps).toEqual([
        { fromLedger: 10, toLedger: 109 },
        { fromLedger: 110, toLedger: 209 },
      ]);
    });
  });
});
