import {
  Injectable,
  NotFoundException,
  Optional,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, QueryRunner } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';
import { InjectMetric } from '@willsoto/nestjs-prometheus';
import { Counter, Histogram } from 'prom-client';
import { PaymentDistribution } from './entities/payment-distribution.entity';
import {
  EscrowMigration,
  EscrowMigrationStatus,
} from './entities/escrow-migration.entity';
import { TradeDeal } from '../trade-deals/entities/trade-deal.entity';
import { DealCoFarmer } from '../trade-deals/entities/deal-co-farmer.entity';
import { computeFarmerPayoutSplits, PayoutParticipant } from './payout-split';
import {
  Investment,
  InvestmentStatus,
} from '../investments/entities/investment.entity';
import { User } from '../auth/entities/user.entity';
import { StellarService, InvestorShare } from '../stellar/stellar.service';
import { QueueService } from '../queue/queue.service';
import { IdempotencyService } from '../queue/idempotency.service';
import { Keypair } from '@stellar/stellar-sdk';
import { NotificationsGateway } from '../notifications/notifications.gateway';
import { KycService } from '../kyc/kyc.service';
import { randomUUID } from 'crypto';

interface DealDeliveredPayload {
  tradeDealId: string;
}

/** #1552 — A single operation shown to the investor before they authorize. */
export interface StellarPreviewOperation {
  type: string;
  asset: string;
  amount: string;
  fee: string;
  source: string;
  destination: string;
}

/** #1552 — Result of simulating the previewed transaction. */
export interface StellarPreviewSimulation {
  success: boolean;
  error?: string;
  /** Estimated fee in stroops (as reported by the simulation). */
  feeStroops?: string;
  /** Minimum resource fee in stroops, when available. */
  minResourceFee?: string;
  /** Ledger sequence the simulation ran against. */
  latestLedger?: number;
}

/** #1552 — Full preview returned to the investor for confirmation. */
export interface StellarTransactionPreview {
  previewId: string;
  expiresAt: string;
  operations: StellarPreviewOperation[];
  simulation: StellarPreviewSimulation;
  /** Deterministic fingerprint of the previewed operations, used to detect changes. */
  fingerprint: string;
}

/** #1552 — Raised when a preview is expired or no longer matches the transaction. */
export class StellarPreviewStaleError extends UnprocessableEntityException {
  constructor(
    public readonly code: 'PREVIEW_EXPIRED' | 'PREVIEW_CHANGED',
    message: string,
  ) {
    super({ code, message });
  }
}

export interface PreviewTransactionInput {
  source: string;
  destination: string;
  asset: string;
  amount: string;
  fee?: string;
  operationType?: string;
}

const PREVIEW_TTL_MS = 5 * 60 * 1000;
=======

@Injectable()
export class EscrowService {
  constructor(
    @InjectRepository(PaymentDistribution)
    private readonly paymentDistributionRepo: Repository<PaymentDistribution>,
    @InjectRepository(EscrowMigration)
    private readonly escrowMigrationRepo: Repository<EscrowMigration>,
    @InjectRepository(TradeDeal)
    private readonly tradeDealRepo: Repository<TradeDeal>,
    @InjectRepository(Investment)
    private readonly investmentRepo: Repository<Investment>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    private readonly stellarService: StellarService,
    private readonly queueService: QueueService,
    private readonly idempotency: IdempotencyService,
    private readonly config: ConfigService,
    private readonly dataSource: DataSource,
    private readonly logger: PinoLogger,
    private readonly kycService: KycService,
    @Optional() private readonly notificationsGateway?: NotificationsGateway,
    @Optional()
    @InjectMetric('escrow_release_attempts_total')
    private readonly releaseAttempts?: Counter<string>,
    @Optional()
    @InjectMetric('escrow_release_duration_seconds')
    private readonly releaseDuration?: Histogram<string>,
    @Optional()
    @InjectMetric('escrow_release_payouts_total')
    private readonly payoutsTotal?: Counter<string>,
    @Optional()
    @InjectMetric('escrow_release_payout_amount_usd_total')
    private readonly payoutAmountUsd?: Counter<string>,
  ) {
    (this.logger as any).setContext(EscrowService.name);
  }

  /**
   * Processes the `deal.delivered` event by:
   *
   * 1. Loading and validating the deal + investments (read phase — no transaction).
   * 2. Performing the irreversible Stellar escrow release **outside** the DB
   *    transaction so a Stellar failure rolls back nothing (there is nothing to
   *    roll back yet) and does not leave the database in an inconsistent state.
   * 3. Wrapping **all** subsequent DB writes (PaymentDistribution inserts,
   *    deal status update) in a single QueryRunner transaction (#744) so that a
   *    partial write failure rolls back completely — no orphan payment records,
   *    no deal stuck in the wrong status.
   *
   * Why QueryRunner instead of DataSource.transaction():
   * ─────────────────────────────────────────────────────
   * QueryRunner gives us explicit SAVEPOINT / ROLLBACK control and makes the
   * transaction lifecycle observable in logs, satisfying the acceptance criteria
   * "Failed payout transactions result in database rollbacks" and
   * "No orphan transactions remain in the database."
   */
  async processDealDelivered(payload: DealDeliveredPayload): Promise<void> {
    const { tradeDealId } = payload;
    const startedAt = process.hrtime.bigint();

    this.logger.info(`Processing deal.delivered for deal ${tradeDealId}`);

    // ── Phase 1: Read-only validation (no transaction needed) ─────────────────
    const deal = await this.tradeDealRepo.findOne({
      where: { id: tradeDealId },
      relations: ['farmer', 'trader'],
    });

    if (!deal) {
      this.recordReleaseOutcome('failure', startedAt);
      throw new NotFoundException(`Trade deal ${tradeDealId} not found`);
    }

    if (deal.status !== 'delivered') {
      this.logger.warn(
        `Deal ${tradeDealId} is not in delivered status (current: ${deal.status}). Skipping escrow release.`,
      );
      this.recordReleaseOutcome('skipped', startedAt);
      return;
    }

    const investments = await this.investmentRepo.find({
      where: { tradeDealId, status: InvestmentStatus.CONFIRMED },
      relations: ['investor'],
    });

    if (investments.length === 0) {
      this.logger.warn(
        `No confirmed investments found for deal ${tradeDealId}`,
      );
      this.recordReleaseOutcome('skipped', startedAt);
      return;
    }

    // Validate wallet addresses before touching Stellar or the DB
    if (!deal.farmer?.walletAddress) {
      throw new Error(
        `Farmer wallet address not found for deal ${tradeDealId}`,
      );
    }

    const investorsWithoutWallet = investments.filter(
      (inv) => !inv.investor?.walletAddress,
    );
    if (investorsWithoutWallet.length > 0) {
      throw new Error(
        `Some investors don't have wallet addresses for deal ${tradeDealId}`,
      );
    }

    // Prepare investor shares for Stellar service
    const totalTokens = investments.reduce(
      (sum, inv) => sum + inv.tokenAmount,
      0,
    );
    const investorShares: InvestorShare[] = investments.map((inv) => ({
      walletAddress: inv.investor.walletAddress!,
      tokenAmount: inv.tokenAmount,
      totalTokens,
    }));

    // Resolve platform wallet
    const platformWallet = await this.resolvePlatformWallet();

    if (!deal.escrowSecretKey) {
      throw new Error(`Escrow secret key missing for deal ${tradeDealId}`);
    }

    const idempotencyKey = IdempotencyService.buildKey(
      'payment.distribution',
      tradeDealId,
    );
    const lease = await this.idempotency.acquireLease(idempotencyKey, 900);

    if (!lease.acquired) {
      this.logger.warn(
        `Payment distribution for deal ${tradeDealId} is already ${lease.status ?? 'processing'}; skipping duplicate release.`,
      );
      this.recordReleaseOutcome('skipped', startedAt);
      return;
    }

    let idempotencyMarkedDone = false;

    try {
      // ── Phase 2: Stellar escrow release (irreversible, outside any DB tx) ─────
      // The Stellar ledger is append-only; there is no rollback. We execute this
      // before opening the DB transaction so a Stellar failure leaves the database
      // unchanged. If the DB writes below fail after Stellar succeeds we log the
      // Stellar TX IDs and alert ops so the distributions can be reconstructed.
      const escrowSecret = await this.stellarService.decryptDealSecret(
        deal.escrowSecretKey,
        'escrow',
        tradeDealId,
      );

      let stellarTxIds: string[];
      try {
        stellarTxIds = await this.stellarService.releaseEscrow(
          escrowSecret,
          deal.farmer.walletAddress,
          investorShares,
          platformWallet,
          deal.totalValue,
        );
      } catch (stellarError) {
        this.logger.error(
          { tradeDealId, error: stellarError.message },
          'Stellar escrow release failed — no DB writes were made',
        );
        await this.handleEscrowFailure(tradeDealId, stellarError);
        this.recordReleaseOutcome('failure', startedAt);
        throw stellarError;
      }

      const stellarTxId = stellarTxIds[0];

      // ── Phase 3: DB transaction — all writes commit or roll back together ──────
      // Uses an explicit QueryRunner so the transaction lifecycle (BEGIN / COMMIT /
      // ROLLBACK) is fully visible and controllable (#744).
      const qr: QueryRunner = this.dataSource.createQueryRunner();
      await qr.connect();
      await qr.startTransaction();

      // Farmer-side payout rows produced inside the transaction; consumed by the
      // post-commit notification pass below.
      let farmerDistributions: PaymentDistribution[] = [];

      try {
        const totalValue = Number(deal.totalValue);
        const [platformAmount, investorPool] = this.splitTotalValue(totalValue);
        const investorAmounts = this.allocateProportionalAmounts(
          investorPool,
          investments.map((inv) => inv.tokenAmount),
        );

        // #891 — farmer-side payouts: the 98% pool is split between the lead
        // farmer and accepted co-farmers according to committed portions.
        // Rows are persisted here inside the same transaction so a failure
        // rolls back farmer + investor + platform records together.
        farmerDistributions = await this.distributePayment(tradeDealId, {
          qr,
          stellarTxId,
        });

        // Build PaymentDistribution records for all investors
        const paymentDistributions: PaymentDistribution[] = [];

        for (const [index, investment] of investments.entries()) {
          paymentDistributions.push(
            qr.manager.create(PaymentDistribution, {
              tradeDealId,
              recipientType: 'investor',
              recipientId: investment.investorId,
              walletAddress: investment.investor.walletAddress!,
              amountUsd: investorAmounts[index],
              stellarTxId,
              status: 'confirmed',
            }),
          );
        }

        // Platform fee distribution record
        paymentDistributions.push(
          qr.manager.create(PaymentDistribution, {
            tradeDealId,
            recipientType: 'platform',
            recipientId: null,
            walletAddress: platformWallet,
            amountUsd: platformAmount,
            stellarTxId,
            status: 'confirmed',
          }),
        );

        // Persist investor + platform distributions atomically (farmer rows were
        // already persisted by distributePayment within this same transaction).
        await qr.manager.save(PaymentDistribution, paymentDistributions);

        // Mark deal as completed
        const appTraceId = `app-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 10)}`;
        await qr.manager.update(TradeDeal, tradeDealId, {
          status: 'completed',
          appTraceId,
        });

        // All DB writes succeeded — commit
        await qr.commitTransaction();
        await this.idempotency.markDone(idempotencyKey);
        idempotencyMarkedDone = true;

        this.recordPayoutMetrics([
          ...farmerDistributions,
          ...paymentDistributions,
        ]);
        this.recordReleaseOutcome('success', startedAt);

        this.logger.info(
          `Deal ${tradeDealId} committed to completed. Stellar TX: ${stellarTxId}`,
        );

        for (const [index, investment] of investments.entries()) {
          try {
            await this.kycService.checkEddTriggers(
              investment.investorId,
              investorAmounts[index],
              true,
            );
          } catch (error) {
            this.logger.error(
              {
                tradeDealId,
                investorId: investment.investorId,
                error: error instanceof Error ? error.message : String(error),
              },
              'Failed to evaluate EDD triggers after escrow release',
            );
          }
          if (investment.investor?.id) {
            this.notificationsGateway?.publishEscrowReleased({
              userId: investment.investor.id,
              dealId: tradeDealId,
              title: 'Escrow released',
              message: 'Escrow funds have been released for the completed deal',
            });
          }
        }
        this.notificationsGateway?.publishDealStatusChanged({
          dealId: tradeDealId,
          status: 'completed',
          title: 'Deal status changed',
          message: 'The deal is complete and escrow has been released',
        });
      } catch (dbError) {
        // Roll back all DB writes atomically. The Stellar release already
        // happened, so we log the Stellar TX ID for manual reconciliation.
        await qr.rollbackTransaction();

        this.logger.error(
          {
            tradeDealId,
            stellarTxId,
            error: dbError.message,
          },
          'DB transaction rolled back after successful Stellar release — ' +
            'enqueuing automated escrow reconciliation (#1306)',
        );

        // Enqueue automated escrow DB reconciliation job (#1306)
        try {
          await this.queueService.enqueueReconcileEscrow({
            tradeDealId,
            stellarTxId,
            error: dbError.message,
          });
        } catch (enqueueErr) {
          this.logger.error(
            { tradeDealId, error: (enqueueErr as Error).message },
            'Failed to enqueue automated escrow reconciliation',
          );
        }

        await this.handleEscrowFailure(tradeDealId, dbError);
        this.recordReleaseOutcome('failure', startedAt);
        throw dbError;
      } finally {
        // Always release the QueryRunner back to the pool — prevents connection leaks.
        await qr.release();
      }

      // ── Phase 4: Side-effects (outside transaction to avoid rollback on non-critical failures) ──
      setTimeout(() => {
        this.sendCompletionNotifications(
          tradeDealId,
          deal,
          investments,
          farmerDistributions.map((d) => ({
            recipientId: d.recipientId,
            amountUsd: Number(d.amountUsd),
          })),
        );
        this.queueService
          .enqueueDealCleanup(tradeDealId)
          .catch((err: Error) => {
            this.logger.error(`Failed to enqueue deal cleanup: ${err.message}`);
          });
      }, 0);
    } catch (error) {
      if (!idempotencyMarkedDone) {
        await this.idempotency.releaseLease(idempotencyKey);
      }
      throw error;
    }
  }

  /**
   * #1387 — Releases escrow to the farmer/investors when an admin resolves a
   * shipment dispute in the farmer's favor. Transitions a DISPUTED deal to
   * `delivered` and delegates to `processDealDelivered`.
   */
  async releaseDisputedEscrowToFarmer(tradeDealId: string): Promise<void> {
    const deal = await this.tradeDealRepo.findOne({
      where: { id: tradeDealId },
    });
    if (!deal) {
      throw new NotFoundException(`Trade deal ${tradeDealId} not found`);
    }

    if (deal.status !== 'DISPUTED' && deal.status !== 'delivered') {
      throw new UnprocessableEntityException({
        code: 'INVALID_DISPUTE_DEAL_STATUS',
        message: `Cannot release disputed escrow for deal in "${deal.status}" status.`,
      });
    }

    if (deal.status === 'DISPUTED') {
      const appTraceId = `app-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 10)}`;
      await this.tradeDealRepo.update(tradeDealId, {
        status: 'delivered',
        appTraceId,
      });
    }

    await this.processDealDelivered({ tradeDealId });
  }

  /**
   * #1387 — Refunds confirmed investors when an admin resolves a shipment
   * dispute in the investors' favor. Performs Stellar token clawback when
   * configured, updates investments to REFUNDED, and marks the deal failed.
   */
  async refundDisputedEscrowToInvestors(tradeDealId: string): Promise<void> {
    const deal = await this.tradeDealRepo.findOne({
      where: { id: tradeDealId },
      relations: ['investments', 'investments.investor'],
    });
    if (!deal) {
      throw new NotFoundException(`Trade deal ${tradeDealId} not found`);
    }

    if (deal.status !== 'DISPUTED') {
      throw new UnprocessableEntityException({
        code: 'INVALID_DISPUTE_DEAL_STATUS',
        message: `Cannot refund disputed escrow for deal in "${deal.status}" status.`,
      });
    }

    const refundableInvestments = (deal.investments ?? []).filter(
      (inv) =>
        inv.status === InvestmentStatus.CONFIRMED ||
        inv.status === InvestmentStatus.ACTIVE,
    );

    if (
      refundableInvestments.length > 0 &&
      deal.issuerPublicKey &&
      deal.issuerSecretKey &&
      deal.stellarAssetTxId
    ) {
      const investorShares: { walletAddress: string; tokenAmount: number }[] =
        [];
      for (const inv of refundableInvestments) {
        if (!inv.investor?.walletAddress) {
          throw new UnprocessableEntityException({
            code: 'INVESTOR_WALLET_MISSING',
            message: `Investor ${inv.investorId} is missing a wallet address for refund.`,
          });
        }
        investorShares.push({
          walletAddress: inv.investor.walletAddress,
          tokenAmount: Number(inv.tokenAmount),
        });
      }

      const tokensSold = investorShares.reduce(
        (acc, curr) => acc + curr.tokenAmount,
        0,
      );
      const unsoldTokens = Number(deal.tokenCount) - tokensSold;
      if (unsoldTokens > 0 && deal.escrowPublicKey) {
        investorShares.push({
          walletAddress: deal.escrowPublicKey,
          tokenAmount: unsoldTokens,
        });
      }

      if (investorShares.length > 0) {
        const issuerSecret = await this.stellarService.decryptDealSecret(
          deal.issuerSecretKey,
          'issuer',
          tradeDealId,
        );
        await this.stellarService.clawbackTokens(
          deal.tokenSymbol,
          deal.issuerPublicKey,
          issuerSecret,
          investorShares,
        );
      }
    }

    const qr: QueryRunner = this.dataSource.createQueryRunner();
    await qr.connect();
    await qr.startTransaction();

    try {
      if (refundableInvestments.length > 0) {
        await qr.manager.update(
          Investment,
          refundableInvestments.map((inv) => inv.id),
          { status: InvestmentStatus.REFUNDED },
        );
      }

      const appTraceId = `app-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 10)}`;
      await qr.manager.update(TradeDeal, tradeDealId, {
        status: 'failed',
        appTraceId,
      });

      await qr.commitTransaction();
    } catch (error) {
      await qr.rollbackTransaction();
      throw error;
    } finally {
      await qr.release();
    }

    this.notificationsGateway?.publishDealStatusChanged({
      dealId: tradeDealId,
      status: 'failed',
      title: 'Dispute resolved — investors refunded',
      message: 'Escrow dispute resolved in favor of investors; refunds issued.',
    });
  }

  /**
   * #1422 — Migrates a live deal's escrow account from the legacy single-sig
   * scheme to the 3-of-5 multi-sig scheme introduced in #862.
   *
   * The migration is idempotent per deal: if a completed migration already
   * exists it is returned as-is. A `pending` row is persisted before the
   * Stellar transaction is submitted so operators can see in-flight migrations
   * and recover from a crash mid-flight.
   */
  async migrateEscrow(tradeDealId: string): Promise<EscrowMigration> {
    const deal = await this.tradeDealRepo.findOne({
      where: { id: tradeDealId },
    });
    if (!deal) {
      throw new NotFoundException(`Trade deal ${tradeDealId} not found`);
    }

    const existing = await this.escrowMigrationRepo.findOne({
      where: { tradeDealId },
      order: { createdAt: 'DESC' },
    });
    if (existing && existing.status === EscrowMigrationStatus.COMPLETED) {
      this.logger.info(
        `Escrow for deal ${tradeDealId} is already migrated (tx ${existing.stellarTxHash})`,
      );
      return existing;
    }

    if (!deal.escrowSecretKey) {
      throw new Error(`Escrow secret key missing for deal ${tradeDealId}`);
    }

    const migration =
      existing ??
      this.escrowMigrationRepo.create({
        tradeDealId,
        status: EscrowMigrationStatus.PENDING,
      });
    migration.status = EscrowMigrationStatus.PENDING;
    migration.error = null;
    migration.startedAt = new Date();
    await this.escrowMigrationRepo.save(migration);

    try {
      const escrowSecret = this.stellarService.decryptDealSecret(
        deal.escrowSecretKey,
        'escrow',
        tradeDealId,
      );

      const txHash =
        await this.stellarService.migrateEscrowToMultisig(escrowSecret);

      migration.status = EscrowMigrationStatus.COMPLETED;
      migration.stellarTxHash = txHash;
      migration.completedAt = new Date();
      await this.escrowMigrationRepo.save(migration);

      this.logger.info(
        `Escrow migration completed for deal ${tradeDealId} (tx ${txHash})`,
      );
      return migration;
    } catch (error) {
      migration.status = EscrowMigrationStatus.FAILED;
      migration.error = error?.message ?? String(error);
      await this.escrowMigrationRepo.save(migration);

      this.logger.error(
        `Escrow migration failed for deal ${tradeDealId}: ${migration.error}`,
      );
      throw error;
    }
  }

  /** #1422 — Returns the latest migration record for a deal, if any. */
  async getMigrationStatus(
    tradeDealId: string,
  ): Promise<EscrowMigration | null> {
    return this.escrowMigrationRepo.findOne({
      where: { tradeDealId },
      order: { createdAt: 'DESC' },
    });
  }

  /**
   * #1552 — Builds and simulates a Stellar transaction so the investor can
   * review asset, amount, fee, source and destination before authorizing.
   *
   * The returned preview carries an id, an expiry and a fingerprint of the
   * operations. Callers must pass the preview back to
   * `verifyTransactionPreview` before submitting the final transaction.
   */
  async previewTransaction(
    input: PreviewTransactionInput,
  ): Promise<StellarTransactionPreview> {
    const operation: StellarPreviewOperation = {
      type: input.operationType ?? 'payment',
      asset: input.asset,
      amount: input.amount,
      fee: input.fee ?? '0',
      source: input.source,
      destination: input.destination,
    };

    const fingerprint = this.fingerprintOperations([operation]);
    const simulation = await this.simulatePreviewOperations([operation]);

    const preview: StellarTransactionPreview = {
      previewId: randomUUID(),
      expiresAt: new Date(Date.now() + PREVIEW_TTL_MS).toISOString(),
      operations: [operation],
      simulation,
      fingerprint,
    };

    this.logger.info(
      {
        previewId: preview.previewId,
        source: operation.source,
        destination: operation.destination,
        simulationSuccess: simulation.success,
      },
      'Generated Stellar transaction preview',
    );

    return preview;
  }

  /**
   * #1552 — Compares the final transaction against a previously generated
   * preview. Rejects with `PREVIEW_EXPIRED` when the preview has lapsed and
   * with `PREVIEW_CHANGED` when the operations no longer match, forcing the
   * investor to refresh their confirmation.
   */
  async verifyTransactionPreview(
    preview: StellarTransactionPreview,
    finalOperations: StellarPreviewOperation[],
  ): Promise<StellarPreviewSimulation> {
    if (!preview?.previewId || !preview.expiresAt) {
      throw new StellarPreviewStaleError(
        'PREVIEW_CHANGED',
        'A valid transaction preview is required before confirmation.',
      );
    }

    if (new Date(preview.expiresAt).getTime() <= Date.now()) {
      throw new StellarPreviewStaleError(
        'PREVIEW_EXPIRED',
        'The transaction preview has expired. Please refresh the preview before confirming.',
      );
    }

    const finalFingerprint = this.fingerprintOperations(finalOperations);
    if (finalFingerprint !== preview.fingerprint) {
      throw new StellarPreviewStaleError(
        'PREVIEW_CHANGED',
        'The transaction has changed since the preview was generated. Please refresh the preview before confirming.',
      );
    }

    if (!preview.simulation?.success) {
      throw new UnprocessableEntityException({
        code: 'PREVIEW_SIMULATION_FAILED',
        message:
          preview.simulation?.error ??
          'The previewed transaction failed simulation and cannot be submitted.',
      });
    }

    return preview.simulation;
  }

  private fingerprintOperations(
    operations: StellarPreviewOperation[],
  ): string {
    const normalized = operations.map((op) => ({
      type: op.type,
      asset: op.asset,
      amount: op.amount,
      fee: op.fee,
      source: op.source,
      destination: op.destination,
    }));
    return JSON.stringify(normalized);
  }

  private async simulatePreviewOperations(
    operations: StellarPreviewOperation[],
  ): Promise<StellarPreviewSimulation> {
    const simulator = this.stellarService as unknown as {
      simulateTransaction?: (
        operations: StellarPreviewOperation[],
      ) => Promise<StellarPreviewSimulation>;
    };

    if (typeof simulator.simulateTransaction !== 'function') {
      return { success: false, error: 'Transaction simulation is unavailable' };
    }

    try {
      const result = await simulator.simulateTransaction(operations);
      if (!result || typeof result.success !== 'boolean') {
        return { success: false, error: 'Invalid simulation response' };
      }
      return result;
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private recordReleaseOutcome(
    result: 'success' | 'failure' | 'skipped',
    startedAt: bigint,
  ): void {
    this.releaseAttempts?.inc({ result });
    const elapsedNs = Number(process.hrtime.bigint() - startedAt);
    this.releaseDuration?.observe({ result }, elapsedNs / 1e9);
  }

  private recordPayoutMetrics(distributions: PaymentDistribution[]): void {
    for (const dist of distributions) {
      const recipientType = dist.recipientType ?? 'unknown';
      this.payoutsTotal?.inc({ recipient_type: recipientType });
      this.payoutAmountUsd?.inc(
        { recipient_type: recipientType },
        Number(dist.amountUsd) || 0,
      );
    }
  }

  /**
   * #891 — Splits and persists the farmer-side payout for a deal.
   *
   * The net delivery payment (total value minus the 2% platform fee) is split
   * between the lead farmer and every *accepted* co-farmer according to each
   * co-farmer's committed `portionPercent`; the lead farmer receives whatever
   * remains. One `PaymentDistribution` row (`recipientType: 'farmer'`) is
   * written per recipient.
   *
   * When called with an external QueryRunner (from processDealDelivered) the
   * rows join that transaction and no commit/release is performed here.
   * Called standalone it runs in its own transaction, which makes this the
   * safe entry point for manual reconciliation after a partial failure.
   */
  async distributePayment(
    tradeDealId: string,
    options: { qr?: QueryRunner; stellarTxId?: string | null } = {},
  ): Promise<PaymentDistribution[]> {
    const ownsTransaction = !options.qr;
    const qr = options.qr ?? this.dataSource.createQueryRunner();

    if (ownsTransaction) {
      await qr.connect();
      await qr.startTransaction();
    }

    try {
      const deal = await qr.manager.findOne(TradeDeal, {
        where: { id: tradeDealId },
        relations: ['farmer'],
      });
      if (!deal) {
        throw new NotFoundException(`Trade deal ${tradeDealId} not found`);
      }
      if (!deal.farmer?.walletAddress) {
        throw new Error(
          `Farmer wallet address not found for deal ${tradeDealId}`,
        );
      }

      // Only accepted co-farmers participate in payouts; invited/declined/
      // removed records are ignored by design (#891).
      const coFarmers: DealCoFarmer[] = await qr.manager.find(DealCoFarmer, {
        where: { tradeDealId, status: 'accepted' },
        relations: ['farmer'],
      });

      const participants: PayoutParticipant[] = [
        {
          farmerId: deal.farmerId,
          walletAddress: deal.farmer.walletAddress,
          portionPercent:
            100 -
            coFarmers.reduce((sum, cf) => sum + Number(cf.portionPercent), 0),
        },
        ...coFarmers.map((cf) => ({
          farmerId: cf.farmerId,
          walletAddress: cf.farmer?.walletAddress ?? null,
          portionPercent: Number(cf.portionPercent),
        })),
      ];

      // The farmer/co-farmer pool mirrors splitTotalValue(): total minus the
      // 2% platform fee.
      const [, netPool] = this.splitTotalValue(Number(deal.totalValue));
      const payouts = computeFarmerPayoutSplits(netPool, participants);
      if (payouts.length === 0) return [];

      const distributions = payouts.map((payout) =>
        qr.manager.create(PaymentDistribution, {
          tradeDealId,
          recipientType: 'farmer',
          recipientId: payout.recipientId,
          walletAddress: payout.walletAddress,
          amountUsd: payout.amountUsd,
          stellarTxId: options.stellarTxId ?? null,
          status: 'confirmed',
        }),
      );

      const saved = await qr.manager.save(PaymentDistribution, distributions);

      this.logger.info(
        `Distributed ${payouts.length} farmer payout(s) for deal ${tradeDealId}`,
      );
      return Array.isArray(saved) ? saved : [saved];
    } catch (error) {
      if (ownsTransaction) {
        await qr.rollbackTransaction();
      }
      throw error;
    } finally {
      if (ownsTransaction) {
        await qr.release();
      }
    }
  }

  /** Resolves the platform wallet address from config. */
  private async resolvePlatformWallet(): Promise<string> {
    const explicit = this.config.get<string>('STELLAR_PLATFORM_WALLET');
    if (explicit) return explicit;

    const secret = this.config.get<string>('STELLAR_PLATFORM_SECRET');
    if (!secret) {
      throw new Error(
        'Neither STELLAR_PLATFORM_WALLET nor STELLAR_PLATFORM_SECRET are configured.',
      );
    }
    try {
      return Keypair.fromSecret(secret).publicKey();
    } catch {
      throw new Error(
        'Invalid STELLAR_PLATFORM_SECRET provided for deriving platform wallet.',
      );
    }
  }

  private async handleEscrowFailure(
    tradeDealId: string,
    error: any,
  ): Promise<void> {
    this.logger.error(
      `Escrow release failed for deal ${tradeDealId}: ${error.message}`,
      error.stack,
    );

    try {
      // Mark any existing payment distribution records as failed
      await this.paymentDistributionRepo.update(
        { tradeDealId },
        { status: 'failed' },
      );

      // Send admin alert
      await this.queueService.emit('admin.alert', {
        type: 'escrow_failure',
        dealId: tradeDealId,
        error: error.message,
        timestamp: new Date().toISOString(),
      });

      this.logger.info(
        `Admin alert sent for failed escrow release: ${tradeDealId}`,
      );
    } catch (alertError) {
      this.logger.error(
        `Failed to send admin alert for deal ${tradeDealId}`,
        alertError,
      );
    }
  }

  private async sendCompletionNotifications(
    tradeDealId: string,
    deal: TradeDeal,
    investments: Investment[],
    farmerPayouts: { recipientId: string; amountUsd: number }[] = [],
  ): Promise<void> {
    try {
      const totalValue = Number(deal.totalValue);
      const [platformAmount] = this.splitTotalValue(totalValue);
      const investorPool = totalValue - platformAmount;
      const investorReturnAmounts = this.allocateProportionalAmounts(
        investorPool,
        investments.map((inv) => inv.tokenAmount),
      );
      const leadFarmerPayout =
        farmerPayouts.find((p) => p.recipientId === deal.farmerId)?.amountUsd ??
        investorPool;

      await this.queueService.emit('email.notification', {
        type: 'deal_completed',
        recipient: 'farmer',
        userId: deal.farmerId,
        dealId: tradeDealId,
        dealDetails: {
          commodity: deal.commodity,
          totalValue,
          farmerAmount: leadFarmerPayout,
        },
      });

      // #891 — each accepted co-farmer gets a localized payout email for
      // their own portion of the delivery payment.
      for (const payout of farmerPayouts) {
        if (payout.recipientId === deal.farmerId) continue;
        await this.queueService.emit('email.notification', {
          type: 'payment_distributed',
          userId: payout.recipientId,
          dealId: tradeDealId,
          dealDetails: {
            commodity: deal.commodity,
            amount: payout.amountUsd,
          },
        });
      }

      await this.queueService.emit('email.notification', {
        type: 'deal_completed',
        recipient: 'trader',
        userId: deal.traderId,
        dealId: tradeDealId,
        dealDetails: {
          commodity: deal.commodity,
          totalValue,
        },
      });

      for (const [index, investment] of investments.entries()) {
        await this.queueService.emit('email.notification', {
          type: 'deal_completed',
          recipient: 'investor',
          userId: investment.investorId,
          dealId: tradeDealId,
          dealDetails: {
            commodity: deal.commodity,
            totalValue,
            investmentAmount: investment.amountUsd,
            returnAmount: investorReturnAmounts[index],
            tokenAmount: investment.tokenAmount,
          },
        });
      }

      this.logger.info(`Completion notifications sent for deal ${tradeDealId}`);
    } catch (error) {
      this.logger.error(
        `Failed to send completion notifications for deal ${tradeDealId}`,
        error,
      );
    }
  }

  private splitTotalValue(totalValue: number): [number, number] {
    const totalCents = this.toCents(totalValue);
    const platformCents = Math.round(totalCents * 0.02);
    const investorPoolCents = totalCents - platformCents;
    return [this.fromCents(platformCents), this.fromCents(investorPoolCents)];
  }

  private allocateProportionalAmounts(
    totalValue: number,
    weights: number[],
  ): number[] {
    if (weights.length === 0) {
      return [];
    }

    const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
    if (totalWeight <= 0) {
      throw new Error('Cannot allocate amounts without positive weights.');
    }

    const totalCents = this.toCents(totalValue);
    let allocatedCents = 0;

    return weights.map((weight, index) => {
      if (index === weights.length - 1) {
        return this.fromCents(totalCents - allocatedCents);
      }

      const shareCents = Math.floor((totalCents * weight) / totalWeight);
      allocatedCents += shareCents;
      return this.fromCents(shareCents);
    });
  }

  private toCents(value: number): number {
    return Math.round((value + Number.EPSILON) * 100);
  }

  private fromCents(cents: number): number {
    return cents / 100;
  }
}
