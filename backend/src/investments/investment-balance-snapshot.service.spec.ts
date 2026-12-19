import { ConflictException, NotFoundException } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import {
  InvestmentBalanceSnapshot,
  InvestmentSnapshotEntryType,
} from './entities/investment-balance-snapshot.entity';
import {
  InvestmentBalanceSnapshotService,
  computeSnapshotHash,
} from './investment-balance-snapshot.service';

/**
 * In-memory transactional store simulating PostgreSQL unique constraints,
 * sequence ordering, and atomic rollback for unit & integration tests (#1492).
 */
function createTransactionalSnapshotHarness() {
  let committedRows: InvestmentBalanceSnapshot[] = [];
  let seqId = 0;

  const makeRepo = (workingRows: InvestmentBalanceSnapshot[]) => ({
    create: (data: Partial<InvestmentBalanceSnapshot>) =>
      ({
        id: data.id ?? `snap-${++seqId}`,
        createdAt: data.createdAt ?? new Date(),
        ...data,
      }) as InvestmentBalanceSnapshot,
    save: async (entity: InvestmentBalanceSnapshot) => {
      if (workingRows.some((r) => r.transactionRef === entity.transactionRef)) {
        const err: any = new Error(
          'duplicate key value violates unique constraint',
        );
        err.code = '23505';
        throw err;
      }
      if (
        workingRows.some(
          (r) =>
            r.investmentId === entity.investmentId &&
            r.sequenceNumber === entity.sequenceNumber,
        )
      ) {
        const err: any = new Error(
          'duplicate key value violates unique constraint',
        );
        err.code = '23505';
        throw err;
      }
      // Clone to ensure immutability guarantees are accurately tested
      const stored = { ...entity };
      workingRows.push(stored);
      return { ...stored };
    },
    findOne: async (opts: any) => {
      const where = opts?.where ?? {};
      let matches = workingRows.filter((r) =>
        Object.entries(where).every(([k, v]) => (r as any)[k] === v),
      );
      if (opts?.order?.sequenceNumber === 'DESC') {
        matches = [...matches].sort(
          (a, b) => b.sequenceNumber - a.sequenceNumber,
        );
      }
      return matches[0] ? { ...matches[0] } : null;
    },
    find: async (opts: any) => {
      const where = opts?.where ?? {};
      let matches = workingRows.filter((r) =>
        Object.entries(where).every(([k, v]) => (r as any)[k] === v),
      );
      if (opts?.order?.sequenceNumber === 'ASC') {
        matches = [...matches].sort(
          (a, b) =>
            a.investmentId.localeCompare(b.investmentId) ||
            a.sequenceNumber - b.sequenceNumber,
        );
      }
      return matches.map((m) => ({ ...m }));
    },
  });

  const dataSource = {
    transaction: async <T>(
      cb: (manager: EntityManager) => Promise<T>,
    ): Promise<T> => {
      // Snapshot copy for atomic rollback if cb throws
      const workingCopy = committedRows.map((r) => ({ ...r }));
      const manager = {
        getRepository: () => makeRepo(workingCopy),
      } as unknown as EntityManager;

      const result = await cb(manager);
      committedRows = workingCopy;
      return result;
    },
  } as unknown as DataSource;

  const repoProxy = {
    find: (opts: any) => makeRepo(committedRows).find(opts),
    findOne: (opts: any) => makeRepo(committedRows).findOne(opts),
  };

  const service = new InvestmentBalanceSnapshotService(
    repoProxy as any,
    dataSource,
  );

  return {
    service,
    dataSource,
    getRows: () => committedRows,
    tamperRow: (index: number, patch: Partial<InvestmentBalanceSnapshot>) => {
      committedRows[index] = { ...committedRows[index], ...patch };
    },
  };
}

describe('InvestmentBalanceSnapshotService (#1492)', () => {
  const INV_1 = '11111111-1111-4111-8111-111111111111';
  const INV_2 = '22222222-2222-4222-8222-222222222222';
  const INVESTOR = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const DEAL = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

  it('produces linked sequential snapshots for posted transactions and reconciles to aggregate ledgers', async () => {
    const { service } = createTransactionalSnapshotHarness();

    const first = await service.recordTransactionSnapshot({
      investmentId: INV_1,
      investorId: INVESTOR,
      tradeDealId: DEAL,
      entryType: InvestmentSnapshotEntryType.POSTING,
      transactionRef: 'tx-post-1',
      stellarTxId: 'a'.repeat(64),
      deltaAmountUsd: '1000.1250000',
      deltaTokens: 100,
    });

    const second = await service.recordTransactionSnapshot({
      investmentId: INV_1,
      investorId: INVESTOR,
      tradeDealId: DEAL,
      entryType: InvestmentSnapshotEntryType.ADJUSTMENT,
      transactionRef: 'tx-adj-2',
      deltaAmountUsd: '250.8750000',
      deltaTokens: 25,
    });

    expect(first.deduplicated).toBe(false);
    expect(first.snapshot.sequenceNumber).toBe(1);
    expect(first.snapshot.previousSnapshotHash).toBeNull();
    expect(first.snapshot.balanceAmountUsd).toBe('1000.1250000');
    expect(first.snapshot.balanceTokens).toBe(100);

    expect(second.deduplicated).toBe(false);
    expect(second.snapshot.sequenceNumber).toBe(2);
    expect(second.snapshot.previousSnapshotHash).toBe(
      first.snapshot.snapshotHash,
    );
    expect(second.snapshot.balanceAmountUsd).toBe('1251.0000000');
    expect(second.snapshot.balanceTokens).toBe(125);

    const invReport = await service.reconcileInvestmentLedger(INV_1);
    expect(invReport.reconciled).toBe(true);
    expect(invReport.snapshotCount).toBe(2);
    expect(invReport.aggregateAmountUsd).toBe('1251.0000000');
    expect(invReport.latestBalanceAmountUsd).toBe('1251.0000000');
    expect(invReport.aggregateTokens).toBe(125);
    expect(invReport.latestBalanceTokens).toBe(125);
    expect(invReport.discrepancies).toEqual([]);

    // Also verify multi-investment investor aggregate ledger reconciliation
    await service.recordTransactionSnapshot({
      investmentId: INV_2,
      investorId: INVESTOR,
      tradeDealId: DEAL,
      entryType: InvestmentSnapshotEntryType.POSTING,
      transactionRef: 'tx-inv2-1',
      deltaAmountUsd: '500.0000000',
      deltaTokens: 50,
    });

    const investorReport = await service.reconcileInvestorLedger(INVESTOR);
    expect(investorReport.reconciled).toBe(true);
    expect(investorReport.snapshotCount).toBe(3);
    expect(investorReport.aggregateAmountUsd).toBe('1751.0000000');
    expect(investorReport.latestBalanceAmountUsd).toBe('1751.0000000');
    expect(investorReport.aggregateTokens).toBe(175);
  });

  it('appends reversal entries without mutating historical snapshots and rejects double-reversals', async () => {
    const { service, getRows } = createTransactionalSnapshotHarness();

    const posted = await service.recordTransactionSnapshot({
      investmentId: INV_1,
      investorId: INVESTOR,
      tradeDealId: DEAL,
      entryType: InvestmentSnapshotEntryType.POSTING,
      transactionRef: 'tx-confirm-1',
      stellarTxId: 'b'.repeat(64),
      deltaAmountUsd: '2500.0000000',
      deltaTokens: 250,
    });

    const originalCopyBeforeReversal = { ...getRows()[0] };

    const reversal = await service.recordReversalSnapshot(
      posted.snapshot.id,
      'rev-confirm-1',
      'Cooling-off refund processed',
    );

    expect(reversal.deduplicated).toBe(false);
    expect(reversal.snapshot.entryType).toBe(
      InvestmentSnapshotEntryType.REVERSAL,
    );
    expect(reversal.snapshot.sequenceNumber).toBe(2);
    expect(reversal.snapshot.reversalOfSnapshotId).toBe(posted.snapshot.id);
    expect(reversal.snapshot.deltaAmountUsd).toBe('-2500.0000000');
    expect(reversal.snapshot.deltaTokens).toBe(-250);
    expect(reversal.snapshot.balanceAmountUsd).toBe('0.0000000');
    expect(reversal.snapshot.balanceTokens).toBe(0);

    // Historical snapshot must be 100% identical (not mutated)
    expect(getRows()[0]).toEqual(originalCopyBeforeReversal);
    expect(getRows()).toHaveLength(2);

    // Reconciles cleanly to 0 balance
    const report = await service.reconcileInvestmentLedger(INV_1);
    expect(report.reconciled).toBe(true);
    expect(report.aggregateAmountUsd).toBe('0.0000000');
    expect(report.latestBalanceAmountUsd).toBe('0.0000000');

    // Duplicate reversal with same reversalRef is idempotent
    const duplicateReversal = await service.recordReversalSnapshot(
      posted.snapshot.id,
      'rev-confirm-1',
      'Cooling-off refund processed',
    );
    expect(duplicateReversal.deduplicated).toBe(true);
    expect(duplicateReversal.snapshot.id).toBe(reversal.snapshot.id);
    expect(getRows()).toHaveLength(2);

    // Reversing the same original snapshot under a DIFFERENT ref is rejected
    await expect(
      service.recordReversalSnapshot(
        posted.snapshot.id,
        'rev-confirm-1-second-attempt',
        'Duplicate refund attempt',
      ),
    ).rejects.toThrow(ConflictException);
  });

  it('deduplicates duplicate transaction submissions without double-counting', async () => {
    const { service, getRows } = createTransactionalSnapshotHarness();

    const first = await service.recordTransactionSnapshot({
      investmentId: INV_1,
      investorId: INVESTOR,
      tradeDealId: DEAL,
      entryType: InvestmentSnapshotEntryType.POSTING,
      transactionRef: 'tx-idem-1',
      deltaAmountUsd: '750.5000000',
      deltaTokens: 75,
    });

    const duplicate = await service.recordTransactionSnapshot({
      investmentId: INV_1,
      investorId: INVESTOR,
      tradeDealId: DEAL,
      entryType: InvestmentSnapshotEntryType.POSTING,
      transactionRef: 'tx-idem-1',
      deltaAmountUsd: '750.5000000',
      deltaTokens: 75,
    });

    expect(first.deduplicated).toBe(false);
    expect(duplicate.deduplicated).toBe(true);
    expect(duplicate.snapshot.id).toBe(first.snapshot.id);
    expect(getRows()).toHaveLength(1);
    expect(getRows()[0].balanceAmountUsd).toBe('750.5000000');
  });

  it('maintains transactional consistency by rolling back snapshot when enclosing transaction fails', async () => {
    const { service, dataSource, getRows } =
      createTransactionalSnapshotHarness();

    await expect(
      dataSource.transaction(async (manager) => {
        await service.recordTransactionSnapshot(
          {
            investmentId: INV_1,
            investorId: INVESTOR,
            tradeDealId: DEAL,
            entryType: InvestmentSnapshotEntryType.POSTING,
            transactionRef: 'tx-rollback-1',
            deltaAmountUsd: '1000.0000000',
            deltaTokens: 100,
          },
          manager,
        );
        throw new Error('Simulated downstream ledger failure');
      }),
    ).rejects.toThrow('Simulated downstream ledger failure');

    expect(getRows()).toHaveLength(0);
  });

  it('detects out-of-band tampering via hash chain and balance reconciliation', async () => {
    const { service, tamperRow } = createTransactionalSnapshotHarness();

    await service.recordTransactionSnapshot({
      investmentId: INV_1,
      investorId: INVESTOR,
      tradeDealId: DEAL,
      entryType: InvestmentSnapshotEntryType.POSTING,
      transactionRef: 'tx-tamper-1',
      deltaAmountUsd: '100.0000000',
      deltaTokens: 10,
    });

    // Simulate illicit DB-level balance mutation
    tamperRow(0, { balanceAmountUsd: '999.0000000' });

    const report = await service.reconcileInvestmentLedger(INV_1);
    expect(report.reconciled).toBe(false);
    expect(report.discrepancies.length).toBeGreaterThanOrEqual(2);
    expect(
      report.discrepancies.some((d) =>
        d.includes('Tampered or invalid snapshotHash'),
      ),
    ).toBe(true);
    expect(
      report.discrepancies.some((d) => d.includes('USD balance mismatch')),
    ).toBe(true);
  });

  it('throws NotFoundException when reversing a non-existent snapshot', async () => {
    const { service } = createTransactionalSnapshotHarness();
    await expect(
      service.recordReversalSnapshot('missing-id', 'rev-missing', 'reason'),
    ).rejects.toThrow(NotFoundException);
  });

  it('computes deterministic SHA-256 hashes', () => {
    const h1 = computeSnapshotHash({
      investmentId: INV_1,
      investorId: INVESTOR,
      tradeDealId: DEAL,
      sequenceNumber: 1,
      entryType: InvestmentSnapshotEntryType.POSTING,
      transactionRef: 'tx-1',
      stellarTxId: null,
      deltaAmountUsd: '100',
      deltaTokens: 10,
      balanceAmountUsd: '100',
      balanceTokens: 10,
      reversalOfSnapshotId: null,
      previousSnapshotHash: null,
    });
    const h2 = computeSnapshotHash({
      investmentId: INV_1,
      investorId: INVESTOR,
      tradeDealId: DEAL,
      sequenceNumber: 1,
      entryType: InvestmentSnapshotEntryType.POSTING,
      transactionRef: 'tx-1',
      stellarTxId: null,
      deltaAmountUsd: '100.0000000',
      deltaTokens: 10,
      balanceAmountUsd: '100.0000000',
      balanceTokens: 10,
      reversalOfSnapshotId: null,
      previousSnapshotHash: null,
    });
    expect(h1).toBe(h2);
    expect(h1).toHaveLength(64);
  });
});
