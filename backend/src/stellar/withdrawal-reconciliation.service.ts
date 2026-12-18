import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, Repository } from 'typeorm';
import BigNumber from 'bignumber.js';
import {
  Sep24Transaction,
  Sep24TxKind,
  Sep24TxStatus,
} from './entities/sep24-transaction.entity';
import {
  WithdrawalSettlementItem,
  WithdrawalSettlementItemStatus,
} from './entities/withdrawal-settlement-item.entity';

const UNIT_SCALE = 7;
export const DEFAULT_WITHDRAWAL_RETRY_WINDOW_MS = 3_600_000; // 1 hour

export interface ProviderSettlementChunkInput {
  transactionId: string;
  providerSettlementId: string;
  batchId?: string | null;
  /** Units settled by the provider in this specific response chunk. */
  settledUnits: string | number;
  providerFeeUnits?: string | number;
  /** Optional explicit retry deadline for remaining unsettled units. */
  retryDeadline?: Date;
  /** Optional failure reason when provider reports a failed or rejected chunk. */
  failureReason?: string | null;
  /** Set true if provider reports a terminal non-retryable failure for remaining units. */
  terminalFailure?: boolean;
  providerPayload?: Record<string, unknown> | null;
  now?: Date;
}

export interface RecordProviderSettlementResult {
  item: WithdrawalSettlementItem;
  deduplicated: boolean;
  transactionStatus: Sep24TxStatus;
  cumulativeSettledUnits: string;
  remainingUnits: string;
  retryDeadline: Date | null;
}

export interface WithdrawalTransactionReconciliation {
  transactionId: string;
  status: Sep24TxStatus;
  requestedUnits: string;
  settledUnits: string;
  pendingUnits: string;
  failedUnits: string;
  retryDeadline: Date | null;
  items: WithdrawalSettlementItem[];
}

export interface BatchReconciliationReport {
  batchId: string | null;
  reconciled: boolean;
  totalRequestedUnits: string;
  totalSettledUnits: string;
  totalPendingUnits: string;
  totalFailedUnits: string;
  providerReportedTotalUnits: string;
  varianceUnits: string;
  partialCount: number;
  failedCount: number;
  completedCount: number;
  transactions: WithdrawalTransactionReconciliation[];
  discrepancies: string[];
}

export interface AdminWithdrawalReconciliationItem {
  transactionId: string;
  batchId: string | null;
  transactionStatus: Sep24TxStatus;
  latestItemStatus: WithdrawalSettlementItemStatus;
  requestedUnits: string;
  settledUnits: string;
  remainingUnits: string;
  attemptCount: number;
  retryDeadline: Date | null;
  isOverdue: boolean;
  failureReason: string | null;
  items: WithdrawalSettlementItem[];
}

export interface AdminWithdrawalReconciliationView {
  generatedAt: Date;
  totalItems: number;
  partialCount: number;
  pendingRetryCount: number;
  failedCount: number;
  overdueCount: number;
  totalPendingUnits: string;
  totalFailedUnits: string;
  items: AdminWithdrawalReconciliationItem[];
}

function toUnits(value: BigNumber.Value, fieldName: string): BigNumber {
  const bn = new BigNumber(value);
  if (!bn.isFinite() || bn.isNegative()) {
    throw new BadRequestException(
      `${fieldName} must be a non-negative finite number.`,
    );
  }
  return bn;
}

function fmtUnits(bn: BigNumber): string {
  return bn.toFixed(UNIT_SCALE);
}

@Injectable()
export class WithdrawalReconciliationService {
  private readonly logger = new Logger(WithdrawalReconciliationService.name);
  private readonly retryWindowMs: number;

  constructor(
    @InjectRepository(WithdrawalSettlementItem)
    private readonly itemRepo: Repository<WithdrawalSettlementItem>,
    @InjectRepository(Sep24Transaction)
    private readonly txRepo: Repository<Sep24Transaction>,
    private readonly dataSource: DataSource,
    private readonly config: ConfigService,
  ) {
    const configured = this.config?.get<string>('WITHDRAWAL_RETRY_WINDOW_MS');
    const parsed = configured !== undefined ? Number(configured) : NaN;
    this.retryWindowMs =
      Number.isFinite(parsed) && parsed > 0
        ? Math.floor(parsed)
        : DEFAULT_WITHDRAWAL_RETRY_WINDOW_MS;
  }

  /**
   * Records a single provider settlement response (full, partial, or failed)
   * as a distinct `WithdrawalSettlementItem`, updating remaining units,
   * retry deadline, and parent `Sep24Transaction` status transactionally.
   */
  async recordProviderSettlementResponse(
    input: ProviderSettlementChunkInput,
    manager?: EntityManager,
  ): Promise<RecordProviderSettlementResult> {
    if (!input.providerSettlementId || !input.providerSettlementId.trim()) {
      throw new BadRequestException('providerSettlementId is required.');
    }

    const execute = async (
      em: EntityManager,
    ): Promise<RecordProviderSettlementResult> => {
      const itemRepo = em.getRepository(WithdrawalSettlementItem);
      const txRepo = em.getRepository(Sep24Transaction);

      // Idempotency: duplicate provider callback for the same settlement chunk
      const existing = await itemRepo.findOne({
        where: { providerSettlementId: input.providerSettlementId },
      });
      if (existing) {
        const tx = await txRepo.findOne({
          where: { id: existing.transactionId },
        });
        const allItems = await itemRepo.find({
          where: { transactionId: existing.transactionId },
          order: { createdAt: 'ASC' },
        });
        const cumulativeSettled = allItems.reduce(
          (sum, it) => sum.plus(new BigNumber(it.settledUnits)),
          new BigNumber(0),
        );
        return {
          item: existing,
          deduplicated: true,
          transactionStatus: tx?.status ?? Sep24TxStatus.PARTIALLY_SETTLED,
          cumulativeSettledUnits: fmtUnits(cumulativeSettled),
          remainingUnits: existing.remainingUnits,
          retryDeadline: existing.retryDeadline,
        };
      }

      const tx = await txRepo.findOne({
        where: { id: input.transactionId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!tx) {
        throw new NotFoundException(
          `Withdrawal transaction ${input.transactionId} not found.`,
        );
      }
      if (tx.kind !== Sep24TxKind.WITHDRAW) {
        throw new BadRequestException(
          `Transaction ${input.transactionId} is not a withdrawal.`,
        );
      }
      if (!tx.amountIn) {
        throw new BadRequestException(
          `Withdrawal ${input.transactionId} has no requested amountIn.`,
        );
      }

      const requested = toUnits(tx.amountIn, 'requestedUnits');
      const chunkSettled = toUnits(input.settledUnits, 'settledUnits');
      const chunkFee = toUnits(input.providerFeeUnits ?? 0, 'providerFeeUnits');
      const now = input.now ?? new Date();

      const priorItems = await itemRepo.find({
        where: { transactionId: tx.id },
        order: { createdAt: 'ASC' },
      });

      const priorSettled = priorItems.reduce(
        (sum, it) => sum.plus(new BigNumber(it.settledUnits)),
        new BigNumber(0),
      );
      const cumulativeSettled = priorSettled.plus(chunkSettled);

      if (cumulativeSettled.isGreaterThan(requested)) {
        throw new BadRequestException(
          `Over-settlement rejected for ${tx.id}: cumulative settled (${fmtUnits(cumulativeSettled)}) exceeds requested (${fmtUnits(requested)}).`,
        );
      }

      const remaining = requested.minus(cumulativeSettled);
      const attemptNumber = priorItems.length + 1;

      let itemStatus: WithdrawalSettlementItemStatus;
      let retryDeadline: Date | null = null;
      let txStatus: Sep24TxStatus;

      if (remaining.isZero()) {
        itemStatus = WithdrawalSettlementItemStatus.SETTLED;
        txStatus = Sep24TxStatus.COMPLETED;
      } else if (chunkSettled.isGreaterThan(0)) {
        // Distinct partial settlement result; remaining units stay pending with retry deadline
        itemStatus = WithdrawalSettlementItemStatus.PARTIALLY_SETTLED;
        retryDeadline =
          input.retryDeadline ?? new Date(now.getTime() + this.retryWindowMs);
        txStatus = Sep24TxStatus.PARTIALLY_SETTLED;
      } else if (input.terminalFailure) {
        itemStatus = WithdrawalSettlementItemStatus.FAILED;
        retryDeadline = null;
        txStatus = priorSettled.isGreaterThan(0)
          ? Sep24TxStatus.PARTIALLY_SETTLED
          : Sep24TxStatus.ERROR;
      } else {
        // Retryable provider failure for this chunk: keep remaining units pending with deadline
        itemStatus = WithdrawalSettlementItemStatus.PENDING_RETRY;
        retryDeadline =
          input.retryDeadline ?? new Date(now.getTime() + this.retryWindowMs);
        txStatus = priorSettled.isGreaterThan(0)
          ? Sep24TxStatus.PARTIALLY_SETTLED
          : Sep24TxStatus.PENDING_EXTERNAL;
      }

      const item = itemRepo.create({
        transactionId: tx.id,
        batchId: input.batchId ?? null,
        providerSettlementId: input.providerSettlementId,
        status: itemStatus,
        requestedUnits: fmtUnits(requested),
        settledUnits: fmtUnits(chunkSettled),
        remainingUnits: fmtUnits(remaining),
        providerFeeUnits: fmtUnits(chunkFee),
        attemptNumber,
        retryDeadline,
        failureReason: input.failureReason ?? null,
        providerPayload: input.providerPayload ?? null,
        settledAt: chunkSettled.isGreaterThan(0) ? now : null,
      });

      const savedItem = await itemRepo.save(item);

      tx.status = txStatus;
      tx.amountOut = fmtUnits(cumulativeSettled);
      tx.externalTxId = input.providerSettlementId;
      if (input.failureReason) {
        tx.message = input.failureReason;
      } else if (
        itemStatus === WithdrawalSettlementItemStatus.PARTIALLY_SETTLED
      ) {
        tx.message = `Partially settled ${fmtUnits(cumulativeSettled)} of ${fmtUnits(requested)}; ${fmtUnits(remaining)} pending retry until ${retryDeadline?.toISOString()}`;
      }
      await txRepo.save(tx);

      this.logger.log(
        `Recorded ${itemStatus} chunk for withdrawal ${tx.id} (chunk=${fmtUnits(chunkSettled)}, cumulative=${fmtUnits(cumulativeSettled)}, remaining=${fmtUnits(remaining)})`,
      );

      return {
        item: savedItem,
        deduplicated: false,
        transactionStatus: txStatus,
        cumulativeSettledUnits: fmtUnits(cumulativeSettled),
        remainingUnits: fmtUnits(remaining),
        retryDeadline,
      };
    };

    if (manager) {
      return execute(manager);
    }
    return this.dataSource.transaction(execute);
  }

  /**
   * Reconciles a set of withdrawals (or a payout batch) against the provider's
   * reported settled total using exact 7-decimal arithmetic.
   */
  async reconcileBatch(params: {
    batchId?: string;
    transactionIds?: string[];
    providerReportedTotalUnits: string | number;
  }): Promise<BatchReconciliationReport> {
    const providerTotal = toUnits(
      params.providerReportedTotalUnits,
      'providerReportedTotalUnits',
    );

    let items: WithdrawalSettlementItem[];
    let txIds: string[];

    if (params.transactionIds && params.transactionIds.length > 0) {
      txIds = Array.from(new Set(params.transactionIds));
      items = await this.itemRepo.find({
        where: { transactionId: In(txIds) },
        order: { createdAt: 'ASC' },
      });
    } else if (params.batchId) {
      items = await this.itemRepo.find({
        where: { batchId: params.batchId },
        order: { createdAt: 'ASC' },
      });
      txIds = Array.from(new Set(items.map((i) => i.transactionId)));
    } else {
      throw new BadRequestException(
        'Either batchId or transactionIds must be provided for reconciliation.',
      );
    }

    const txs =
      txIds.length > 0
        ? await this.txRepo.find({ where: { id: In(txIds) } })
        : [];
    const txMap = new Map(txs.map((t) => [t.id, t]));

    const itemsByTx = new Map<string, WithdrawalSettlementItem[]>();
    for (const item of items) {
      const list = itemsByTx.get(item.transactionId) ?? [];
      list.push(item);
      itemsByTx.set(item.transactionId, list);
    }

    let totalRequested = new BigNumber(0);
    let totalSettled = new BigNumber(0);
    let totalPending = new BigNumber(0);
    let totalFailed = new BigNumber(0);
    let partialCount = 0;
    let failedCount = 0;
    let completedCount = 0;

    const discrepancies: string[] = [];
    const txReconciliations: WithdrawalTransactionReconciliation[] = [];

    for (const txId of txIds) {
      const tx = txMap.get(txId);
      const txItems = itemsByTx.get(txId) ?? [];
      const latest = txItems[txItems.length - 1];

      const requested = new BigNumber(
        tx?.amountIn ?? latest?.requestedUnits ?? '0',
      );
      const settled = txItems.reduce(
        (sum, it) => sum.plus(new BigNumber(it.settledUnits)),
        new BigNumber(0),
      );
      const remaining = requested.minus(settled);

      let pending = new BigNumber(0);
      let failed = new BigNumber(0);

      const isTerminalFailed =
        latest?.status === WithdrawalSettlementItemStatus.FAILED ||
        tx?.status === Sep24TxStatus.ERROR;

      if (remaining.isGreaterThan(0)) {
        if (isTerminalFailed) {
          failed = remaining;
          failedCount++;
        } else {
          pending = remaining;
          if (settled.isGreaterThan(0)) {
            partialCount++;
          }
        }
      } else {
        completedCount++;
      }

      if (tx?.amountOut && !new BigNumber(tx.amountOut).isEqualTo(settled)) {
        discrepancies.push(
          `Transaction ${txId} amountOut (${tx.amountOut}) disagrees with sum of settlement items (${fmtUnits(settled)})`,
        );
      }

      totalRequested = totalRequested.plus(requested);
      totalSettled = totalSettled.plus(settled);
      totalPending = totalPending.plus(pending);
      totalFailed = totalFailed.plus(failed);

      txReconciliations.push({
        transactionId: txId,
        status: tx?.status ?? Sep24TxStatus.PARTIALLY_SETTLED,
        requestedUnits: fmtUnits(requested),
        settledUnits: fmtUnits(settled),
        pendingUnits: fmtUnits(pending),
        failedUnits: fmtUnits(failed),
        retryDeadline: latest?.retryDeadline ?? null,
        items: txItems,
      });
    }

    const variance = totalSettled.minus(providerTotal);
    if (!variance.isZero()) {
      discrepancies.push(
        `Settled total (${fmtUnits(totalSettled)}) does not match provider reported total (${fmtUnits(providerTotal)}); variance=${fmtUnits(variance)}`,
      );
    }

    const accountedTotal = totalSettled.plus(totalPending).plus(totalFailed);
    if (!accountedTotal.isEqualTo(totalRequested)) {
      discrepancies.push(
        `Conservation check failed: settled+pending+failed (${fmtUnits(accountedTotal)}) != requested (${fmtUnits(totalRequested)})`,
      );
    }

    return {
      batchId: params.batchId ?? null,
      reconciled: discrepancies.length === 0,
      totalRequestedUnits: fmtUnits(totalRequested),
      totalSettledUnits: fmtUnits(totalSettled),
      totalPendingUnits: fmtUnits(totalPending),
      totalFailedUnits: fmtUnits(totalFailed),
      providerReportedTotalUnits: fmtUnits(providerTotal),
      varianceUnits: fmtUnits(variance),
      partialCount,
      failedCount,
      completedCount,
      transactions: txReconciliations,
      discrepancies,
    };
  }

  /**
   * Administrative view surfacing all partial, pending-retry, and failed
   * withdrawal settlement items, including overdue retry deadlines.
   */
  async getAdminReconciliationView(filters?: {
    batchId?: string;
    status?: WithdrawalSettlementItemStatus;
    now?: Date;
  }): Promise<AdminWithdrawalReconciliationView> {
    const now = filters?.now ?? new Date();
    const where: Record<string, unknown> = {};
    if (filters?.batchId) {
      where.batchId = filters.batchId;
    }

    const allItems = await this.itemRepo.find({
      where,
      order: { createdAt: 'ASC' },
    });

    const itemsByTx = new Map<string, WithdrawalSettlementItem[]>();
    for (const item of allItems) {
      const list = itemsByTx.get(item.transactionId) ?? [];
      list.push(item);
      itemsByTx.set(item.transactionId, list);
    }

    const txIds = Array.from(itemsByTx.keys());
    const txs =
      txIds.length > 0
        ? await this.txRepo.find({ where: { id: In(txIds) } })
        : [];
    const txMap = new Map(txs.map((t) => [t.id, t]));

    const adminItems: AdminWithdrawalReconciliationItem[] = [];
    let partialCount = 0;
    let pendingRetryCount = 0;
    let failedCount = 0;
    let overdueCount = 0;
    let totalPending = new BigNumber(0);
    let totalFailed = new BigNumber(0);

    for (const [txId, txItems] of itemsByTx.entries()) {
      const latest = txItems[txItems.length - 1];
      if (!latest) continue;

      // Skip fully completed withdrawals unless explicitly requested
      if (
        latest.status === WithdrawalSettlementItemStatus.SETTLED &&
        filters?.status !== WithdrawalSettlementItemStatus.SETTLED
      ) {
        continue;
      }

      if (filters?.status && latest.status !== filters.status) {
        continue;
      }

      const settled = txItems.reduce(
        (sum, it) => sum.plus(new BigNumber(it.settledUnits)),
        new BigNumber(0),
      );
      const remaining = new BigNumber(latest.remainingUnits);
      const isOverdue = Boolean(
        latest.retryDeadline &&
        latest.retryDeadline.getTime() <= now.getTime() &&
        latest.status !== WithdrawalSettlementItemStatus.SETTLED &&
        latest.status !== WithdrawalSettlementItemStatus.FAILED,
      );

      if (latest.status === WithdrawalSettlementItemStatus.PARTIALLY_SETTLED) {
        partialCount++;
        totalPending = totalPending.plus(remaining);
      } else if (
        latest.status === WithdrawalSettlementItemStatus.PENDING_RETRY
      ) {
        pendingRetryCount++;
        totalPending = totalPending.plus(remaining);
      } else if (latest.status === WithdrawalSettlementItemStatus.FAILED) {
        failedCount++;
        totalFailed = totalFailed.plus(remaining);
      }

      if (isOverdue) {
        overdueCount++;
      }

      const tx = txMap.get(txId);
      adminItems.push({
        transactionId: txId,
        batchId: latest.batchId,
        transactionStatus: tx?.status ?? Sep24TxStatus.PARTIALLY_SETTLED,
        latestItemStatus: latest.status,
        requestedUnits: latest.requestedUnits,
        settledUnits: fmtUnits(settled),
        remainingUnits: fmtUnits(remaining),
        attemptCount: txItems.length,
        retryDeadline: latest.retryDeadline,
        isOverdue,
        failureReason: latest.failureReason,
        items: txItems,
      });
    }

    return {
      generatedAt: now,
      totalItems: adminItems.length,
      partialCount,
      pendingRetryCount,
      failedCount,
      overdueCount,
      totalPendingUnits: fmtUnits(totalPending),
      totalFailedUnits: fmtUnits(totalFailed),
      items: adminItems,
    };
  }

  /**
   * Escalates any pending/partially-settled withdrawals whose retry deadline
   * has passed into a distinct FAILED result for administrative intervention.
   */
  async escalateExpiredRetries(
    now: Date = new Date(),
  ): Promise<WithdrawalSettlementItem[]> {
    const view = await this.getAdminReconciliationView({ now });
    const escalated: WithdrawalSettlementItem[] = [];

    for (const entry of view.items) {
      if (!entry.isOverdue) continue;
      const result = await this.recordProviderSettlementResponse({
        transactionId: entry.transactionId,
        batchId: entry.batchId,
        providerSettlementId: `retry-expired:${entry.transactionId}:${now.getTime()}`,
        settledUnits: 0,
        failureReason: `RETRY_DEADLINE_EXCEEDED: retry deadline ${entry.retryDeadline?.toISOString()} elapsed with ${entry.remainingUnits} unsettled units`,
        terminalFailure: true,
        now,
      });
      escalated.push(result.item);
    }

    return escalated;
  }
}
