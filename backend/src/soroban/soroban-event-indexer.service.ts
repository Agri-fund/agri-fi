/**
 * Soroban Event Indexing Service
 *
 * Subscribes to Soroban smart contract event topics and syncs on-chain state
 * changes to the local database in real-time.
 *
 * Features:
 * - Polls Horizon API for contract events
 * - Tracks processed events to avoid duplicates
 * - Updates database records based on contract events
 * - Handles retries and error recovery
 * - Emits internal events for downstream processing
 */

import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { createHash } from 'crypto';
import { InjectRepository } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';
import { Repository } from 'typeorm';
import { Horizon, Networks, rpc } from '@stellar/stellar-sdk';
import {
  TransactionLog,
  TxStatus,
} from '../database/entities/transaction-log.entity';
import { ShipmentMilestone } from '../shipments/entities/shipment-milestone.entity';
import { QueueService } from '../queue/queue.service';
import { TradeDeal } from '../trade-deals/entities/trade-deal.entity';

import {
  normalizeContractEvent,
  StandardizedEventPayload,
} from './events/event-schema.registry';

/**
 * Represents a processed event to prevent duplicate processing
 */
export interface ProcessedEvent {
  eventId: string;
  transactionHash: string;
  contractId: string;
  eventType: string;
  processedAt: Date;
}

/**
 * Represents a contract event structure
 */
export interface ContractEvent {
  id: string;
  transactionHash: string;
  ledger: number;
  contractId: string;
  type: string;
  topic: string[];
  value: Record<string, unknown>;
  pagingToken?: string;
}

@Injectable()
export class SorobanEventIndexer implements OnModuleInit, OnModuleDestroy {
  private readonly rpcServer: rpc.Server;
  private readonly horizonServer: Horizon.Server;
  private readonly networkPassphrase: string;
  private pollingInterval: NodeJS.Timer | null = null;
  private lastLedger: number = 0;
  private readonly processedEventsCache = new Map<string, ProcessedEvent>();
  private isRunning = false;
  private replayedEvents = 0;
  private duplicatesSkipped = 0;
  private gapRangesDetected = 0;
  private lastGapRange: { fromLedger: number; toLedger: number } | null = null;

  // Contract addresses across all 6 contracts
  private readonly contractAddresses = {
    farmCampaign: process.env.FARM_CAMPAIGN_CONTRACT || '',
    projectFactory: process.env.PROJECT_FACTORY_CONTRACT || '',
    revenueDistributor: process.env.REVENUE_DISTRIBUTOR_CONTRACT || '',
    marketplaceSettlement: process.env.MARKETPLACE_SETTLEMENT_CONTRACT || '',
    escrow: process.env.ESCROW_CONTRACT || '',
    farmCampaignSettlement: process.env.FARM_CAMPAIGN_SETTLEMENT_CONTRACT || '',
  };

  constructor(
    private readonly config: ConfigService,
    private readonly logger: PinoLogger,
    @InjectRepository(TransactionLog)
    private readonly txLogRepo: Repository<TransactionLog>,
    @InjectRepository(ShipmentMilestone)
    private readonly milestoneRepo: Repository<ShipmentMilestone>,
    @InjectRepository(TradeDeal)
    private readonly dealRepo: Repository<TradeDeal>,
    private readonly queueService: QueueService,
  ) {
    (this.logger as any).setContext(SorobanEventIndexer.name);

    const rpcUrl = config.get<string>(
      'SOROBAN_RPC_URL',
      'https://soroban-testnet.stellar.org',
    );
    const horizonUrl = config.get<string>(
      'STELLAR_HORIZON_URL',
      'https://horizon-testnet.stellar.org',
    );
    const network = config.get<string>('STELLAR_NETWORK', 'testnet');

    this.rpcServer = new rpc.Server(rpcUrl, { allowHttp: false });
    this.horizonServer = new Horizon.Server(horizonUrl);
    this.networkPassphrase =
      network === 'mainnet' ? Networks.PUBLIC : Networks.TESTNET;
  }

  /**
   * Initialize event indexing on module startup
   */
  async onModuleInit() {
    const indexingEnabled = this.config.get<string>(
      'SOROBAN_EVENT_INDEXING_ENABLED',
      'true',
    );

    if (indexingEnabled === 'false') {
      this.logger.info('Soroban event indexing is disabled');
      return;
    }

    this.logger.info('Initializing Soroban event indexer...');
    try {
      await this.initializeLastLedger();
      this.startPolling();
      this.logger.info('✓ Soroban event indexer initialized');
    } catch (error) {
      this.logger.error(
        { error },
        'Failed to initialize Soroban event indexer',
      );
      // Don't throw - allow app to start even if indexer fails
    }
  }

  /**
   * Clean up resources on module destroy
   */
  onModuleDestroy() {
    this.stopPolling();
  }

  /**
   * Initialize the last ledger to start polling from
   */
  private async initializeLastLedger() {
    try {
      const ledger = await this.horizonServer
        .ledgers()
        .limit(1)
        .order('desc')
        .call();
      if (ledger.records && ledger.records.length > 0) {
        this.lastLedger = ledger.records[0].sequence - 100; // Start 100 ledgers behind
        this.logger.info(
          { ledger: this.lastLedger },
          'Event indexing started from ledger',
        );
      }
    } catch (error) {
      this.logger.warn(
        { error },
        'Could not fetch latest ledger, starting from 0',
      );
      this.lastLedger = 0;
    }
  }

  /**
   * Start the polling interval for events
   */
  private startPolling() {
    if (this.pollingInterval) {
      return;
    }

    const intervalMs = this.config.get<number>(
      'SOROBAN_EVENT_POLLING_INTERVAL_MS',
      10000, // 10 seconds
    );

    this.isRunning = true;
    this.pollingInterval = setInterval(() => {
      this.pollForEvents().catch((error) => {
        this.logger.error({ error }, 'Event polling error');
      });
    }, intervalMs);

    this.logger.info({ intervalMs }, 'Soroban event polling started');
  }

  /**
   * Stop the polling interval
   */
  private stopPolling() {
    if (this.pollingInterval) {
      clearInterval(this.pollingInterval);
      this.pollingInterval = null;
      this.isRunning = false;
      this.logger.info('Soroban event polling stopped');
    }
  }

  /**
   * Poll for new events from the Soroban RPC. The cursor advances only after
   * every event up to that point is safely persisted and cached.
   */
  private async pollForEvents() {
    if (!this.isRunning || this.lastLedger === 0) {
      return;
    }

    try {
      const result = await this.queryEvents();
      const events = result.events
        .slice()
        .sort((a, b) =>
          a.ledger !== b.ledger
            ? a.ledger - b.ledger
            : String(a.id).localeCompare(String(b.id)),
        );

      if (events.length === 0) {
        if (
          result.paginationComplete &&
          result.latestLedger > this.lastLedger
        ) {
          const gapThreshold = this.config.get<number>(
            'SOROBAN_GAP_SCAN_THRESHOLD_LEDGERS',
            100,
          );
          if (result.latestLedger - this.lastLedger >= gapThreshold) {
            const gaps = await this.scanForGapRanges(
              this.lastLedger,
              result.latestLedger,
            );
            this.recordGaps(gaps);
          }
          this.lastLedger = result.latestLedger + 1;
        }
        return;
      }

      this.logger.debug(
        { eventCount: events.length },
        'Retrieved events from RPC',
      );

      let lastPersisted: ContractEvent | null = null;
      let failedEvent: ContractEvent | null = null;
      const gapThreshold = this.config.get<number>(
        'SOROBAN_GAP_SCAN_THRESHOLD_LEDGERS',
        100,
      );

      for (const event of events) {
        const previousLedger = lastPersisted?.ledger ?? this.lastLedger - 1;
        if (event.ledger - previousLedger >= gapThreshold) {
          const gaps = await this.scanForGapRanges(
            previousLedger + 1,
            event.ledger - 1,
          );
          this.recordGaps(gaps);
        }
        const persisted = await this.processEvent(event);
        if (!persisted) {
          failedEvent = event;
          break;
        }
        lastPersisted = event;
      }

      if (failedEvent) {
        // Hold the cursor at the failed ledger so the next poll retries it.
        this.lastLedger = Math.max(this.lastLedger, failedEvent.ledger);
        this.logger.warn(
          { eventId: failedEvent.id, ledger: failedEvent.ledger },
          'Event persistence failed; cursor held for retry',
        );
        return;
      }

      if (lastPersisted) {
        this.lastLedger = lastPersisted.ledger + 1;
      }
      if (result.paginationComplete && result.latestLedger >= this.lastLedger) {
        this.lastLedger = result.latestLedger + 1;
      }
    } catch (error) {
      this.logger.error({ error }, 'Error during event polling');
    }
  }

  /**
   * Query events from Soroban RPC, following pagination tokens when the
   * result set spans more than one page.
   */
  private async queryEvents(): Promise<{
    events: ContractEvent[];
    latestLedger: number;
    paginationComplete: boolean;
  }> {
    const limit = 100;
    const maxPages = Math.max(
      1,
      this.config.get<number>('SOROBAN_EVENT_MAX_PAGES', 10) || 10,
    );
    const filters = this.buildEventFilters();
    const collected: ContractEvent[] = [];
    let latestLedger = 0;
    let cursor: string | undefined;
    let complete = false;

    for (let page = 0; page < maxPages; page++) {
      const params: Record<string, unknown> = { filters, limit };
      if (cursor) {
        params.cursor = cursor;
      } else {
        params.startLedger = this.lastLedger;
      }

      const eventsResponse = await (this.rpcServer as any).getEvents(params);
      if (!eventsResponse || !eventsResponse.events) {
        complete = true;
        break;
      }
      latestLedger = Math.max(
        latestLedger,
        Number(eventsResponse.latestLedger ?? 0),
      );

      const pageEvents = eventsResponse.events.map(
        (event: any): ContractEvent => ({
          id: `${event.id}`,
          transactionHash: event.transactionHash,
          ledger: event.ledger,
          contractId: event.contractId,
          type: event.type,
          topic: event.topic || [],
          value: event.value || {},
          pagingToken: event.pagingToken,
        }),
      );
      collected.push(...pageEvents);

      if (pageEvents.length < limit) {
        complete = true;
        break;
      }

      const lastEvent = pageEvents[pageEvents.length - 1];
      const nextCursor =
        eventsResponse.cursor ??
        eventsResponse.pagingToken ??
        lastEvent?.pagingToken ??
        lastEvent?.id;
      if (!nextCursor || String(nextCursor) === cursor) {
        // Cursor did not advance: leave pagination incomplete so callers do
        // not skip the remaining range.
        complete = false;
        break;
      }
      cursor = String(nextCursor);
    }

    return { events: collected, latestLedger, paginationComplete: complete };
  }

  /**
   * Build event filters for RPC query
   */
  private buildEventFilters() {
    const filters = [];

    // Filter for contract events from known contracts
    for (const [, contractId] of Object.entries(this.contractAddresses)) {
      if (contractId) {
        filters.push({
          contractIds: [contractId],
          type: 'contract',
        });
      }
    }

    return filters.length > 0 ? filters : undefined;
  }

  /**
   * Process a single contract event
   */
  private eventKey(event: ContractEvent): string {
    return event.id ? `id:${event.id}` : this.computeEventHash(event);
  }

  private async processEvent(event: ContractEvent): Promise<boolean> {
    const eventKey = this.eventKey(event);
    if (this.processedEventsCache.has(eventKey)) {
      this.duplicatesSkipped++;
      return true;
    }

    try {
      const contractName = Object.entries(this.contractAddresses).find(
        ([, addr]) =>
          addr && addr.toLowerCase() === event.contractId.toLowerCase(),
      )?.[0];

      let persisted = true;
      const standardized = normalizeContractEvent(event, contractName);
      if (standardized) {
        persisted = await this.dispatchStandardizedEvent(standardized);
      } else if (event.contractId === this.contractAddresses.farmCampaign) {
        persisted = await this.handleFarmCampaignEvent(event);
      } else if (
        event.contractId === this.contractAddresses.marketplaceSettlement
      ) {
        persisted = await this.handleMarketplaceSettlementEvent(event);
      } else if (
        event.contractId === this.contractAddresses.revenueDistributor
      ) {
        persisted = await this.handleRevenueDistributorEvent(event);
      }

      if (!persisted) {
        return false;
      }

      this.processedEventsCache.set(eventKey, {
        eventId: event.id,
        transactionHash: event.transactionHash,
        contractId: event.contractId,
        eventType: event.type,
        processedAt: new Date(),
      });

      if (this.processedEventsCache.size > 1000) {
        const firstKey = this.processedEventsCache.keys().next().value;
        this.processedEventsCache.delete(firstKey);
      }

      this.logger.debug(
        { transactionHash: event.transactionHash, eventType: event.type },
        'Event processed successfully',
      );
      return true;
    } catch (error) {
      this.logger.warn(
        { error, transactionHash: event.transactionHash },
        'Error processing event',
      );
      return false;
    }
  }

  /**
   * Handle FarmCampaign contract events
   */
  private async handleFarmCampaignEvent(
    event: ContractEvent,
  ): Promise<boolean> {
    const { type, value, transactionHash } = event;

    switch (type) {
      case 'milestone_completed':
        return this.handleMilestoneCompleted(value as any, transactionHash);
      case 'partial_release':
        return this.handlePartialRelease(value as any, transactionHash);
      case 'funding_received':
        return this.handleFundingReceived(value as any, transactionHash);
      case 'campaign_status_changed':
        return this.handleCampaignStatusChanged(value as any, transactionHash);
      default:
        this.logger.debug({ eventType: type }, 'Unknown event type');
        return true;
    }
  }

  /**
   * Handle MarketplaceSettlement contract events
   */
  private async handleMarketplaceSettlementEvent(
    event: ContractEvent,
  ): Promise<boolean> {
    const { type, value, transactionHash } = event;

    switch (type) {
      case 'settlement_completed':
        return this.handleSettlementCompleted(value as any, transactionHash);
      case 'trade_settled':
        return this.handleTradeSettled(value as any, transactionHash);
      default:
        this.logger.debug({ eventType: type }, 'Unknown settlement event');
        return true;
    }
  }

  /**
   * Handle RevenueDistributor contract events
   */
  private async handleRevenueDistributorEvent(
    event: ContractEvent,
  ): Promise<boolean> {
    const { type, value, transactionHash } = event;

    switch (type) {
      case 'revenue_distributed':
        return this.handleRevenueDistributed(value as any, transactionHash);
      default:
        this.logger.debug({ eventType: type }, 'Unknown revenue event');
        return true;
    }
  }

  /**
   * Handle milestone completion event
   */
  private async handleMilestoneCompleted(
    data: any,
    txHash: string,
  ): Promise<boolean> {
    try {
      const { dealId, milestoneIndex } = data;

      // Update transaction log
      await this.txLogRepo.update(
        { txHash },
        {
          status: TxStatus.SUCCESS,
        },
      );

      // Find and update the corresponding milestone
      const milestone = await this.milestoneRepo.findOne({
        where: {
          tradeDealId: dealId,
        },
      });

      if (milestone) {
        milestone.stellarTxId = txHash;
        await this.milestoneRepo.save(milestone);

        this.logger.info(
          { dealId, milestoneIndex, txHash },
          'Milestone marked as completed on-chain',
        );

        // Emit event for downstream processing
        this.queueService.emit('milestone.completed', {
          dealId,
          milestoneIndex,
          txHash,
          timestamp: new Date(),
        });
      }
      return true;
    } catch (error) {
      this.logger.error(
        { error, txHash },
        'Error handling milestone_completed event',
      );
      return false;
    }
  }

  /**
   * Handle partial release event
   */
  private async handlePartialRelease(
    data: any,
    txHash: string,
  ): Promise<boolean> {
    try {
      const { dealId, amountBps, amount } = data;

      await this.txLogRepo.update(
        { txHash },
        {
          status: TxStatus.SUCCESS,
          dealId,
        },
      );

      this.queueService.emit('milestone.partial_release', {
        dealId,
        amountBps,
        amount,
        txHash,
        timestamp: new Date(),
      });

      this.logger.info(
        { dealId, amountBps, amount, txHash },
        'Partial release executed on-chain',
      );
      return true;
    } catch (error) {
      this.logger.error(
        { error, txHash },
        'Error handling partial_release event',
      );
      return false;
    }
  }

  /**
   * Handle funding received event
   */
  private async handleFundingReceived(
    data: any,
    txHash: string,
  ): Promise<boolean> {
    try {
      const { dealId, investorId, amount } = data;

      // Update transaction log
      await this.txLogRepo.update(
        { txHash },
        {
          status: TxStatus.SUCCESS,
          dealId,
          userId: investorId,
        },
      );

      // Emit event for downstream processing
      this.queueService.emit('investment.confirmed', {
        dealId,
        investorId,
        amount,
        txHash,
        timestamp: new Date(),
      });

      this.logger.info(
        { dealId, investorId, amount, txHash },
        'Funding received on-chain',
      );
      return true;
    } catch (error) {
      this.logger.error(
        { error, txHash },
        'Error handling funding_received event',
      );
      return false;
    }
  }

  /**
   * Handle campaign status change event
   */
  private async handleCampaignStatusChanged(
    data: any,
    txHash: string,
  ): Promise<boolean> {
    try {
      const { dealId, newStatus } = data;

      // Upsert deal status (idempotent — replaying the same event sets the
      // same value without creating duplicates).
      await this.dealRepo.update(
        { id: dealId },
        {
          status: newStatus,
        },
      );

      // Discrepancy check (#791): re-read the deal after the update and fire
      // an alert if the persisted status does not match the on-chain status.
      const dealAfter = await this.dealRepo.findOne({ where: { id: dealId } });
      if (dealAfter && dealAfter.status !== newStatus) {
        this.logger.warn(
          {
            dealId,
            onChainStatus: newStatus,
            dbStatus: dealAfter.status,
            txHash,
          },
          'Discrepancy detected: database status does not match on-chain status after sync',
        );

        this.queueService.emit('deal.status.discrepancy', {
          dealId,
          onChainStatus: newStatus,
          dbStatus: dealAfter.status,
          txHash,
          timestamp: new Date(),
        });
      }

      this.logger.info(
        { dealId, newStatus, txHash },
        'Campaign status changed on-chain',
      );

      // Emit event
      this.queueService.emit('deal.status.changed', {
        dealId,
        status: newStatus,
        txHash,
        timestamp: new Date(),
      });
      return true;
    } catch (error) {
      this.logger.error(
        { error, txHash },
        'Error handling campaign_status_changed event',
      );
      return false;
    }
  }

  /**
   * Handle settlement completed event
   */
  private async handleSettlementCompleted(
    data: any,
    txHash: string,
  ): Promise<boolean> {
    try {
      const { dealId, settlementAmount } = data;

      this.logger.info(
        { dealId, settlementAmount, txHash },
        'Settlement completed on-chain',
      );

      // Emit event
      this.queueService.emit('settlement.completed', {
        dealId,
        settlementAmount,
        txHash,
        timestamp: new Date(),
      });
      return true;
    } catch (error) {
      this.logger.error(
        { error, txHash },
        'Error handling settlement_completed event',
      );
      return false;
    }
  }

  /**
   * Handle trade settled event
   */
  private async handleTradeSettled(
    data: any,
    txHash: string,
  ): Promise<boolean> {
    try {
      const { dealId } = data;

      this.logger.info({ dealId, txHash }, 'Trade settled on-chain');

      // Emit event
      this.queueService.emit('trade.settled', {
        dealId,
        txHash,
        timestamp: new Date(),
      });
      return true;
    } catch (error) {
      this.logger.error(
        { error, txHash },
        'Error handling trade_settled event',
      );
      return false;
    }
  }

  /**
   * Handle revenue distributed event
   */
  private async handleRevenueDistributed(
    data: any,
    txHash: string,
  ): Promise<boolean> {
    try {
      const { dealId, amount, distributionCount } = data;

      this.logger.info(
        { dealId, amount, distributionCount, txHash },
        'Revenue distributed on-chain',
      );

      // Emit event
      this.queueService.emit('revenue.distributed', {
        dealId,
        amount,
        distributionCount,
        txHash,
        timestamp: new Date(),
      });
      return true;
    } catch (error) {
      this.logger.error(
        { error, txHash },
        'Error handling revenue_distributed event',
      );
      return false;
    }
  }

  /**
   * Dispatches a standardized schema v1 event to its corresponding DB handler
   */
  private async dispatchStandardizedEvent(
    event: StandardizedEventPayload,
  ): Promise<boolean> {
    const { schemaTopic, data, transactionHash } = event;

    switch (schemaTopic) {
      case 'farm_campaign.milestone_completed':
      case 'escrow.milestone_completed':
        return this.handleMilestoneCompleted(data, transactionHash);
      case 'farm_campaign.partial_released':
        return this.handlePartialRelease(data, transactionHash);
      case 'farm_campaign.invested':
      case 'escrow.funded':
        return this.handleFundingReceived(data, transactionHash);
      case 'farm_campaign.status_changed':
        return this.handleCampaignStatusChanged(data, transactionHash);
      case 'farm_campaign_settlement.settlement_completed':
        return this.handleSettlementCompleted(data, transactionHash);
      case 'marketplace_settlement.trade_settled':
      case 'escrow.settled':
        return this.handleTradeSettled(data, transactionHash);
      case 'marketplace_settlement.order_created':
        return this.handleOrderCreated(data, transactionHash);
      case 'revenue_distributor.revenue_distributed':
      case 'farm_campaign.revenue_distributed':
        return this.handleRevenueDistributed(data, transactionHash);
      case 'escrow.compliance_halt':
        return this.handleComplianceHalt(data, transactionHash);
      case 'escrow.refunded':
      case 'farm_campaign.refunded':
      case 'marketplace_settlement.order_refunded':
        return this.handleRefund(data, transactionHash);
      case 'project_factory.campaign_created':
        return this.handleFactoryCampaignCreated(data, transactionHash);
      default:
        this.logger.debug(
          { schemaTopic, contract: event.contract },
          'Processed schema event with no dedicated DB mutations needed',
        );
        return true;
    }
  }

  /**
   * Handle order created in marketplace settlement
   */
  private async handleOrderCreated(
    data: any,
    txHash: string,
  ): Promise<boolean> {
    try {
      const { orderId, buyer, amount } = data;
      await this.txLogRepo.update({ txHash }, { status: TxStatus.SUCCESS });

      this.queueService.emit('marketplace.order_created', {
        orderId,
        buyer,
        amount,
        txHash,
        timestamp: new Date(),
      });
      this.logger.info(
        { orderId, buyer, amount, txHash },
        'Marketplace order created on-chain',
      );
      return true;
    } catch (error) {
      this.logger.error(
        { error, txHash },
        'Error handling order_created event',
      );
      return false;
    }
  }

  /**
   * Handle compliance halt in escrow contract
   */
  private async handleComplianceHalt(
    data: any,
    txHash: string,
  ): Promise<boolean> {
    try {
      const { flaggedAccount } = data;
      this.logger.warn(
        { flaggedAccount, txHash },
        'Escrow compliance halt triggered on-chain',
      );
      this.queueService.emit('escrow.compliance_halt', {
        flaggedAccount,
        txHash,
        timestamp: new Date(),
      });
      return true;
    } catch (error) {
      this.logger.error(
        { error, txHash },
        'Error handling compliance_halt event',
      );
      return false;
    }
  }

  /**
   * Handle refund events
   */
  private async handleRefund(data: any, txHash: string): Promise<boolean> {
    try {
      const { contributor, investor, amount } = data;
      const recipient = contributor || investor;
      this.logger.info(
        { recipient, amount, txHash },
        'Refund executed on-chain',
      );
      this.queueService.emit('deal.refunded', {
        recipient,
        amount,
        txHash,
        timestamp: new Date(),
      });
      return true;
    } catch (error) {
      this.logger.error({ error, txHash }, 'Error handling refund event');
      return false;
    }
  }

  /**
   * Handle project factory campaign creation
   */
  private async handleFactoryCampaignCreated(
    data: any,
    txHash: string,
  ): Promise<boolean> {
    try {
      const { dealId, contractAddress } = data;
      if (dealId) {
        await this.dealRepo.update({ id: dealId }, {
          onChainContractAddress: contractAddress,
        } as any);
      }
      this.queueService.emit('campaign.deployed', {
        dealId,
        contractAddress,
        txHash,
        timestamp: new Date(),
      });
      this.logger.info(
        { dealId, contractAddress, txHash },
        'Child campaign deployed by factory',
      );
      return true;
    } catch (error) {
      this.logger.error(
        { error, txHash },
        'Error handling factory campaign_created event',
      );
      return false;
    }
  }

  /**
   * Get current indexer status
   */
  getStatus() {
    return {
      isRunning: this.isRunning,
      lastLedger: this.lastLedger,
      processedEventsCount: this.processedEventsCache.size,
      replayMetrics: {
        replayedEvents: this.replayedEvents,
        duplicatesSkipped: this.duplicatesSkipped,
      },
      gapMetrics: {
        gapRangesDetected: this.gapRangesDetected,
        lastGapRange: this.lastGapRange,
      },
    };
  }

  private recordGaps(
    gaps: Array<{ fromLedger: number; toLedger: number }>,
  ): void {
    if (gaps.length === 0) return;
    this.gapRangesDetected += gaps.length;
    this.lastGapRange = gaps[gaps.length - 1];
    for (const gap of gaps) {
      this.logger.warn(
        { fromLedger: gap.fromLedger, toLedger: gap.toLedger },
        'Detected Soroban event ledger gap',
      );
      this.queueService.emit('soroban.events.gap', {
        fromLedger: gap.fromLedger,
        toLedger: gap.toLedger,
        timestamp: new Date(),
      });
    }
    this.emitMetrics();
  }

  private emitMetrics(): void {
    this.queueService.emit('soroban.events.metrics', {
      lastLedger: this.lastLedger,
      replayedEvents: this.replayedEvents,
      duplicatesSkipped: this.duplicatesSkipped,
      gapRangesDetected: this.gapRangesDetected,
      lastGapRange: this.lastGapRange,
      processedEventsCount: this.processedEventsCache.size,
      timestamp: new Date(),
    });
  }

  /**
   * Bounded gap scan: walks at most maxLedgers from fromLedger to toLedger in
   * fixed windows and reports windows where no events were returned.
   */
  async scanForGapRanges(
    fromLedger: number,
    toLedger: number,
    maxLedgers?: number,
    contractId?: string,
  ): Promise<Array<{ fromLedger: number; toLedger: number }>> {
    if (toLedger < fromLedger) return [];
    const configuredMax = Math.max(
      1,
      this.config.get<number>('SOROBAN_GAP_SCAN_MAX_LEDGERS', 1000) || 1000,
    );
    const boundedEnd = Math.min(
      toLedger,
      fromLedger + (maxLedgers ?? configuredMax) - 1,
    );
    const filters = contractId
      ? [{ contractIds: [contractId], type: 'contract' }]
      : this.buildEventFilters();
    const gaps: Array<{ fromLedger: number; toLedger: number }> = [];
    const windowSize = 100;

    for (let start = fromLedger; start <= boundedEnd; start += windowSize) {
      const end = Math.min(start + windowSize - 1, boundedEnd);
      try {
        const response = await (this.rpcServer as any).getEvents({
          startLedger: start,
          endLedger: end,
          filters,
          limit: windowSize,
        });
        if (!response || !response.events || response.events.length === 0) {
          gaps.push({ fromLedger: start, toLedger: end });
          continue;
        }
        const minLedger = Math.min(
          ...response.events.map((event: any) => Number(event.ledger)),
        );
        if (minLedger > start) {
          gaps.push({ fromLedger: start, toLedger: minLedger - 1 });
        }
      } catch (error) {
        this.logger.warn(
          { error, fromLedger: start, toLedger: end },
          'Gap scan window failed; recording as gap',
        );
        gaps.push({ fromLedger: start, toLedger: end });
      }
    }
    return gaps;
  }

  /**
   * Manual trigger to poll events once
   */
  async pollOnce() {
    await this.pollForEvents();
  }

  /**
   * Issue #1028 — Replay/backfill mode to reconstruct events from historical ledgers.
   * Given a contract ID and starting ledger, reconstructs events from Horizon/Soroban RPC history.
   * Uses idempotent upserts (unique event hash) to avoid duplicates.
   */
  async replayEvents(
    contractId: string,
    fromLedger: number,
    toLedger?: number,
  ): Promise<{ processed: number; gaps: number; duplicates: number }> {
    this.logger.info(
      { contractId, fromLedger, toLedger },
      'Starting event replay/backfill',
    );

    const endLedger = toLedger || (await this.getCurrentLedger());
    let processed = 0;
    let gaps = 0;
    let duplicates = 0;

    try {
      const events = await this.queryEventsFromRange(
        contractId,
        fromLedger,
        endLedger,
      );
      const ordered = events
        .slice()
        .sort((a, b) =>
          a.ledger !== b.ledger
            ? a.ledger - b.ledger
            : String(a.id).localeCompare(String(b.id)),
        );

      for (const event of ordered) {
        const eventHash = this.eventKey(event);

        if (this.processedEventsCache.has(eventHash)) {
          duplicates++;
          this.duplicatesSkipped++;
          continue;
        }

        const persisted = await this.processEvent(event);
        if (!persisted) {
          throw new Error(
            `Failed to persist replayed event ${event.id} at ledger ${event.ledger}`,
          );
        }
        processed++;
        this.replayedEvents++;
      }

      gaps = await this.detectLedgerGaps(fromLedger, endLedger, contractId);
      this.emitMetrics();

      this.logger.info(
        { processed, gaps, duplicates, fromLedger, toLedger: endLedger },
        'Event replay/backfill completed',
      );

      return { processed, gaps, duplicates };
    } catch (error) {
      this.logger.error({ error }, 'Error during event replay/backfill');
      throw error;
    }
  }

  /**
   * Query events from a specific ledger range
   */
  private async queryEventsFromRange(
    contractId: string,
    fromLedger: number,
    toLedger: number,
  ): Promise<ContractEvent[]> {
    const events: ContractEvent[] = [];
    const batchSize = 100;
    let currentLedger = fromLedger;

    while (currentLedger <= toLedger) {
      try {
        const batchEndLedger = Math.min(
          currentLedger + batchSize - 1,
          toLedger,
        );
        const eventsResponse = await (this.rpcServer as any).getEvents({
          startLedger: currentLedger,
          endLedger: batchEndLedger,
          filters: [
            {
              contractIds: [contractId],
              type: 'contract',
            },
          ],
          limit: batchSize,
        });

        if (eventsResponse?.events) {
          for (const event of eventsResponse.events) {
            events.push({
              id: `${event.id}`,
              transactionHash: event.transactionHash,
              ledger: event.ledger,
              contractId: event.contractId,
              type: event.type,
              topic: event.topic || [],
              value: event.value || {},
            });
          }
        }

        currentLedger = batchEndLedger + 1;
      } catch (error) {
        this.logger.warn(
          { error, ledger: currentLedger },
          'Error querying events batch, skipping to next batch',
        );
        currentLedger += batchSize;
      }
    }

    return events;
  }

  /**
   * Compute a unique hash for an event to enable idempotent processing
   */
  private computeEventHash(event: ContractEvent): string {
    const hashInput = `${event.transactionHash}-${event.contractId}-${event.type}-${JSON.stringify(event.topic)}`;
    return createHash('sha256').update(hashInput).digest('hex');
  }

  /**
   * Detect gaps in the ledger sequence for a contract using the bounded scan.
   */
  private async detectLedgerGaps(
    fromLedger: number,
    toLedger: number,
    contractId: string,
  ): Promise<number> {
    const ranges = await this.scanForGapRanges(
      fromLedger,
      toLedger,
      undefined,
      contractId,
    );
    this.recordGaps(ranges);
    return ranges.reduce(
      (total, range) => total + (range.toLedger - range.fromLedger + 1),
      0,
    );
  }

  /**
   * Get the current latest ledger from Horizon
   */
  private async getCurrentLedger(): Promise<number> {
    try {
      const ledger = await this.horizonServer
        .ledgers()
        .limit(1)
        .order('desc')
        .call();
      if (ledger.records && ledger.records.length > 0) {
        return ledger.records[0].sequence;
      }
      return 0;
    } catch (error) {
      this.logger.warn({ error }, 'Could not fetch current ledger');
      return 0;
    }
  }
}
