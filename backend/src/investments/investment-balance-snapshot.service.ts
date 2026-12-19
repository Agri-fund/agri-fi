import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { createHash } from 'crypto';
import BigNumber from 'bignumber.js';
import {
  InvestmentBalanceSnapshot,
  InvestmentSnapshotEntryType,
} from './entities/investment-balance-snapshot.entity';

const DECIMAL_SCALE = 7;

export interface RecordBalanceSnapshotInput {
  investmentId: string;
  investorId: string;
  tradeDealId: string;
  entryType: InvestmentSnapshotEntryType;
  transactionRef: string;
  stellarTxId?: string | null;
  deltaAmountUsd: string | number;
  deltaTokens: number;
  reversalOfSnapshotId?: string | null;
  reason?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface RecordBalanceSnapshotResult {
  snapshot: InvestmentBalanceSnapshot;
  deduplicated: boolean;
}

export interface BalanceReconciliationReport {
  scope: 'investment' | 'investor';
  scopeId: string;
  reconciled: boolean;
  snapshotCount: number;
  aggregateAmountUsd: string;
  latestBalanceAmountUsd: string;
  aggregateTokens: number;
  latestBalanceTokens: number;
  discrepancies: string[];
}

function formatUsd7(value: BigNumber.Value): string {
  const bn = new BigNumber(value);
  if (!bn.isFinite()) {
    throw new BadRequestException(`Invalid monetary amount: ${String(value)}`);
  }
  return bn.toFixed(DECIMAL_SCALE);
}

/**
 * Computes a deterministic SHA-256 hash chaining each snapshot to its
 * predecessor so any out-of-band mutation or gap is immediately detectable.
 */
export function computeSnapshotHash(fields: {
  investmentId: string;
  investorId: string;
  tradeDealId: string;
  sequenceNumber: number;
  entryType: InvestmentSnapshotEntryType;
  transactionRef: string;
  stellarTxId: string | null;
  deltaAmountUsd: string;
  deltaTokens: number;
  balanceAmountUsd: string;
  balanceTokens: number;
  reversalOfSnapshotId: string | null;
  previousSnapshotHash: string | null;
}): string {
  const canonical = [
    fields.investmentId,
    fields.investorId,
    fields.tradeDealId,
    String(fields.sequenceNumber),
    fields.entryType,
    fields.transactionRef,
    fields.stellarTxId ?? '',
    formatUsd7(fields.deltaAmountUsd),
    String(fields.deltaTokens),
    formatUsd7(fields.balanceAmountUsd),
    String(fields.balanceTokens),
    fields.reversalOfSnapshotId ?? '',
    fields.previousSnapshotHash ?? 'GENESIS',
  ].join('|');

  return createHash('sha256').update(canonical).digest('hex');
}

function isUniqueViolation(err: unknown): boolean {
  const code =
    (err as { code?: string; driverError?: { code?: string } })?.code ??
    (err as { driverError?: { code?: string } })?.driverError?.code;
  return code === '23505';
}

@Injectable()
export class InvestmentBalanceSnapshotService {
  private readonly logger = new Logger(InvestmentBalanceSnapshotService.name);

  constructor(
    @InjectRepository(InvestmentBalanceSnapshot)
    private readonly snapshotRepo: Repository<InvestmentBalanceSnapshot>,
    private readonly dataSource: DataSource,
  ) {}

  /**
   * Appends an immutable balance snapshot linked to a posted transaction.
   *
   * - Participates in `manager` when supplied so snapshot creation commits or
   *   rolls back atomically with the posting transaction.
   * - Deduplicates duplicate submissions sharing the same `transactionRef`.
   */
  async recordTransactionSnapshot(
    input: RecordBalanceSnapshotInput,
    manager?: EntityManager,
  ): Promise<RecordBalanceSnapshotResult> {
    if (!input.transactionRef || !input.transactionRef.trim()) {
      throw new BadRequestException(
        'transactionRef is required to record an immutable balance snapshot.',
      );
    }

    const execute = async (
      em: EntityManager,
    ): Promise<RecordBalanceSnapshotResult> => {
      const repo = em.getRepository(InvestmentBalanceSnapshot);

      // Idempotency check for duplicate submissions
      const existing = await repo.findOne({
        where: { transactionRef: input.transactionRef },
      });
      if (existing) {
        this.logger.debug(
          `Duplicate balance snapshot submission ignored for transactionRef=${input.transactionRef}`,
        );
        return { snapshot: existing, deduplicated: true };
      }

      // Lock latest snapshot for this investment to serialize sequence & balance updates
      const latest = await repo.findOne({
        where: { investmentId: input.investmentId },
        order: { sequenceNumber: 'DESC' },
        lock: { mode: 'pessimistic_write' },
      });

      const prevBalanceUsd = new BigNumber(latest?.balanceAmountUsd ?? '0');
      const prevTokens = latest?.balanceTokens ?? 0;
      const deltaUsd = new BigNumber(input.deltaAmountUsd);
      if (!deltaUsd.isFinite()) {
        throw new BadRequestException(
          `Invalid deltaAmountUsd: ${String(input.deltaAmountUsd)}`,
        );
      }

      const nextSequence = (latest?.sequenceNumber ?? 0) + 1;
      const nextBalanceUsd = formatUsd7(prevBalanceUsd.plus(deltaUsd));
      const nextTokens = prevTokens + input.deltaTokens;
      const normalizedDeltaUsd = formatUsd7(deltaUsd);
      const previousSnapshotHash = latest?.snapshotHash ?? null;

      const snapshotHash = computeSnapshotHash({
        investmentId: input.investmentId,
        investorId: input.investorId,
        tradeDealId: input.tradeDealId,
        sequenceNumber: nextSequence,
        entryType: input.entryType,
        transactionRef: input.transactionRef,
        stellarTxId: input.stellarTxId ?? null,
        deltaAmountUsd: normalizedDeltaUsd,
        deltaTokens: input.deltaTokens,
        balanceAmountUsd: nextBalanceUsd,
        balanceTokens: nextTokens,
        reversalOfSnapshotId: input.reversalOfSnapshotId ?? null,
        previousSnapshotHash,
      });

      const entity = repo.create({
        investmentId: input.investmentId,
        investorId: input.investorId,
        tradeDealId: input.tradeDealId,
        sequenceNumber: nextSequence,
        entryType: input.entryType,
        transactionRef: input.transactionRef,
        stellarTxId: input.stellarTxId ?? null,
        deltaAmountUsd: normalizedDeltaUsd,
        deltaTokens: input.deltaTokens,
        balanceAmountUsd: nextBalanceUsd,
        balanceTokens: nextTokens,
        reversalOfSnapshotId: input.reversalOfSnapshotId ?? null,
        previousSnapshotHash,
        snapshotHash,
        reason: input.reason ?? null,
        metadata: input.metadata ?? null,
      });

      try {
        const saved = await repo.save(entity);
        return { snapshot: saved, deduplicated: false };
      } catch (err) {
        // Handle concurrent duplicate submission race on uq_inv_balance_snapshots_tx_ref
        if (isUniqueViolation(err)) {
          const raced = await repo.findOne({
            where: { transactionRef: input.transactionRef },
          });
          if (raced) {
            return { snapshot: raced, deduplicated: true };
          }
        }
        throw err;
      }
    };

    if (manager) {
      return execute(manager);
    }
    return this.dataSource.transaction(execute);
  }

  /**
   * Appends a compensating REVERSAL snapshot linked to `originalSnapshotId`.
   * Historical snapshots are NEVER mutated.
   */
  async recordReversalSnapshot(
    originalSnapshotId: string,
    reversalRef: string,
    reason: string,
    manager?: EntityManager,
  ): Promise<RecordBalanceSnapshotResult> {
    if (!reversalRef || !reversalRef.trim()) {
      throw new BadRequestException('reversalRef is required.');
    }

    const execute = async (
      em: EntityManager,
    ): Promise<RecordBalanceSnapshotResult> => {
      const repo = em.getRepository(InvestmentBalanceSnapshot);

      // Idempotency: if this exact reversalRef was already posted, return it
      const existingByRef = await repo.findOne({
        where: { transactionRef: reversalRef },
      });
      if (existingByRef) {
        return { snapshot: existingByRef, deduplicated: true };
      }

      const original = await repo.findOne({
        where: { id: originalSnapshotId },
      });
      if (!original) {
        throw new NotFoundException(
          `Snapshot ${originalSnapshotId} not found for reversal.`,
        );
      }
      if (original.entryType === InvestmentSnapshotEntryType.REVERSAL) {
        throw new BadRequestException(
          'Cannot reverse a reversal snapshot directly.',
        );
      }

      // Guard against reversing the same original snapshot twice under different refs
      const existingReversal = await repo.findOne({
        where: { reversalOfSnapshotId: originalSnapshotId },
      });
      if (existingReversal) {
        throw new ConflictException(
          `Snapshot ${originalSnapshotId} has already been reversed by ${existingReversal.id}.`,
        );
      }

      const negatedUsd = new BigNumber(original.deltaAmountUsd)
        .negated()
        .toFixed(DECIMAL_SCALE);
      const negatedTokens = -original.deltaTokens;

      return this.recordTransactionSnapshot(
        {
          investmentId: original.investmentId,
          investorId: original.investorId,
          tradeDealId: original.tradeDealId,
          entryType: InvestmentSnapshotEntryType.REVERSAL,
          transactionRef: reversalRef,
          stellarTxId: original.stellarTxId,
          deltaAmountUsd: negatedUsd,
          deltaTokens: negatedTokens,
          reversalOfSnapshotId: original.id,
          reason,
          metadata: {
            reversedTransactionRef: original.transactionRef,
            reversedSequenceNumber: original.sequenceNumber,
          },
        },
        em,
      );
    };

    if (manager) {
      return execute(manager);
    }
    return this.dataSource.transaction(execute);
  }

  /**
   * Returns the complete ordered snapshot history for an investment.
   */
  async getSnapshotHistory(
    investmentId: string,
  ): Promise<InvestmentBalanceSnapshot[]> {
    return this.snapshotRepo.find({
      where: { investmentId },
      order: { sequenceNumber: 'ASC' },
    });
  }

  /**
   * Reconciles all snapshots for a single investment against the aggregate
   * sum of ledger deltas, verifying running balances and hash chain integrity.
   */
  async reconcileInvestmentLedger(
    investmentId: string,
  ): Promise<BalanceReconciliationReport> {
    const snapshots = await this.getSnapshotHistory(investmentId);
    const discrepancies: string[] = [];

    let runningUsd = new BigNumber(0);
    let runningTokens = 0;
    let expectedPrevHash: string | null = null;
    let expectedSeq = 1;
    const seenIds = new Set<string>();

    for (const snap of snapshots) {
      if (snap.sequenceNumber !== expectedSeq) {
        discrepancies.push(
          `Sequence gap at snapshot ${snap.id}: expected ${expectedSeq}, found ${snap.sequenceNumber}`,
        );
      }
      expectedSeq = snap.sequenceNumber + 1;

      if (snap.previousSnapshotHash !== expectedPrevHash) {
        discrepancies.push(
          `Hash chain break at snapshot ${snap.id} (seq ${snap.sequenceNumber})`,
        );
      }

      const expectedHash = computeSnapshotHash({
        investmentId: snap.investmentId,
        investorId: snap.investorId,
        tradeDealId: snap.tradeDealId,
        sequenceNumber: snap.sequenceNumber,
        entryType: snap.entryType,
        transactionRef: snap.transactionRef,
        stellarTxId: snap.stellarTxId,
        deltaAmountUsd: snap.deltaAmountUsd,
        deltaTokens: snap.deltaTokens,
        balanceAmountUsd: snap.balanceAmountUsd,
        balanceTokens: snap.balanceTokens,
        reversalOfSnapshotId: snap.reversalOfSnapshotId,
        previousSnapshotHash: snap.previousSnapshotHash,
      });

      if (snap.snapshotHash !== expectedHash) {
        discrepancies.push(
          `Tampered or invalid snapshotHash at snapshot ${snap.id} (seq ${snap.sequenceNumber})`,
        );
      }

      if (
        snap.entryType === InvestmentSnapshotEntryType.REVERSAL &&
        (!snap.reversalOfSnapshotId || !seenIds.has(snap.reversalOfSnapshotId))
      ) {
        discrepancies.push(
          `Reversal snapshot ${snap.id} references unknown or later snapshot ${snap.reversalOfSnapshotId ?? 'null'}`,
        );
      }

      runningUsd = runningUsd.plus(new BigNumber(snap.deltaAmountUsd));
      runningTokens += snap.deltaTokens;

      const recordedUsd = new BigNumber(snap.balanceAmountUsd);
      if (!runningUsd.isEqualTo(recordedUsd)) {
        discrepancies.push(
          `USD balance mismatch at seq ${snap.sequenceNumber}: ledger sum=${runningUsd.toFixed(DECIMAL_SCALE)}, snapshot=${recordedUsd.toFixed(DECIMAL_SCALE)}`,
        );
      }
      if (runningTokens !== snap.balanceTokens) {
        discrepancies.push(
          `Token balance mismatch at seq ${snap.sequenceNumber}: ledger sum=${runningTokens}, snapshot=${snap.balanceTokens}`,
        );
      }

      expectedPrevHash = snap.snapshotHash;
      seenIds.add(snap.id);
    }

    const latest = snapshots[snapshots.length - 1];
    const latestBalanceUsd = latest
      ? formatUsd7(latest.balanceAmountUsd)
      : formatUsd7(0);
    const latestBalanceTokens = latest ? latest.balanceTokens : 0;

    return {
      scope: 'investment',
      scopeId: investmentId,
      reconciled: discrepancies.length === 0,
      snapshotCount: snapshots.length,
      aggregateAmountUsd: runningUsd.toFixed(DECIMAL_SCALE),
      latestBalanceAmountUsd: latestBalanceUsd,
      aggregateTokens: runningTokens,
      latestBalanceTokens,
      discrepancies,
    };
  }

  /**
   * Reconciles all investment balance snapshots belonging to an investor
   * against the aggregate ledger across all of their investments.
   */
  async reconcileInvestorLedger(
    investorId: string,
  ): Promise<BalanceReconciliationReport> {
    const snapshots = await this.snapshotRepo.find({
      where: { investorId },
      order: { investmentId: 'ASC', sequenceNumber: 'ASC' },
    });

    const byInvestment = new Map<string, InvestmentBalanceSnapshot[]>();
    for (const snap of snapshots) {
      const list = byInvestment.get(snap.investmentId) ?? [];
      list.push(snap);
      byInvestment.set(snap.investmentId, list);
    }

    const discrepancies: string[] = [];
    let aggregateUsd = new BigNumber(0);
    let latestSumUsd = new BigNumber(0);
    let aggregateTokens = 0;
    let latestSumTokens = 0;

    for (const [investmentId, list] of byInvestment.entries()) {
      let invUsd = new BigNumber(0);
      let invTokens = 0;
      for (const snap of list) {
        invUsd = invUsd.plus(new BigNumber(snap.deltaAmountUsd));
        invTokens += snap.deltaTokens;
      }
      const latest = list[list.length - 1];
      const latestUsd = new BigNumber(latest.balanceAmountUsd);
      if (!invUsd.isEqualTo(latestUsd) || invTokens !== latest.balanceTokens) {
        discrepancies.push(
          `Investment ${investmentId} latest snapshot (${latestUsd.toFixed(DECIMAL_SCALE)} USD, ${latest.balanceTokens} tokens) disagrees with aggregate ledger (${invUsd.toFixed(DECIMAL_SCALE)} USD, ${invTokens} tokens)`,
        );
      }

      aggregateUsd = aggregateUsd.plus(invUsd);
      latestSumUsd = latestSumUsd.plus(latestUsd);
      aggregateTokens += invTokens;
      latestSumTokens += latest.balanceTokens;
    }

    return {
      scope: 'investor',
      scopeId: investorId,
      reconciled:
        discrepancies.length === 0 &&
        aggregateUsd.isEqualTo(latestSumUsd) &&
        aggregateTokens === latestSumTokens,
      snapshotCount: snapshots.length,
      aggregateAmountUsd: aggregateUsd.toFixed(DECIMAL_SCALE),
      latestBalanceAmountUsd: latestSumUsd.toFixed(DECIMAL_SCALE),
      aggregateTokens,
      latestBalanceTokens: latestSumTokens,
      discrepancies,
    };
  }
}
