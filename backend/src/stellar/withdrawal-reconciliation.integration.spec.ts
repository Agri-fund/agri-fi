import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource, EntityManager } from 'typeorm';
import {
  Sep24Transaction,
  Sep24TxKind,
  Sep24TxStatus,
} from './entities/sep24-transaction.entity';
import {
  WithdrawalSettlementItem,
  WithdrawalSettlementItemStatus,
} from './entities/withdrawal-settlement-item.entity';
import { WithdrawalReconciliationService } from './withdrawal-reconciliation.service';

function matchesWhere(
  row: Record<string, any>,
  where: Record<string, any>,
): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (v && typeof v === 'object' && '_type' in v && v._type === 'in') {
      return Array.isArray(v._value) && v._value.includes(row[k]);
    }
    return row[k] === v;
  });
}

function createReconciliationHarness(initialTxs: Sep24Transaction[]) {
  let txs = initialTxs.map((t) => ({ ...t }));
  let items: WithdrawalSettlementItem[] = [];
  let seq = 0;

  const makeItemRepo = (workingItems: WithdrawalSettlementItem[]) => ({
    create: (data: Partial<WithdrawalSettlementItem>) =>
      ({
        id: data.id ?? `wsi-${++seq}`,
        createdAt: data.createdAt ?? new Date(Date.now() + seq),
        updatedAt: data.updatedAt ?? new Date(Date.now() + seq),
        ...data,
      }) as WithdrawalSettlementItem,
    save: async (entity: WithdrawalSettlementItem) => {
      const idx = workingItems.findIndex((i) => i.id === entity.id);
      const copy = { ...entity };
      if (idx >= 0) {
        workingItems[idx] = copy;
      } else {
        workingItems.push(copy);
      }
      return { ...copy };
    },
    findOne: async (opts: any) => {
      const where = opts?.where ?? {};
      const found = workingItems.find((r) => matchesWhere(r, where));
      return found ? { ...found } : null;
    },
    find: async (opts: any) => {
      const where = opts?.where ?? {};
      const matched = workingItems
        .filter((r) => matchesWhere(r, where))
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
      return matched.map((m) => ({ ...m }));
    },
  });

  const makeTxRepo = (workingTxs: Sep24Transaction[]) => ({
    findOne: async (opts: any) => {
      const where = opts?.where ?? {};
      const found = workingTxs.find((r) => matchesWhere(r, where));
      return found ? { ...found } : null;
    },
    find: async (opts: any) => {
      const where = opts?.where ?? {};
      return workingTxs
        .filter((r) => matchesWhere(r, where))
        .map((m) => ({ ...m }));
    },
    save: async (entity: Sep24Transaction) => {
      const idx = workingTxs.findIndex((t) => t.id === entity.id);
      const copy = { ...entity, updatedAt: new Date() };
      if (idx >= 0) {
        workingTxs[idx] = copy;
      } else {
        workingTxs.push(copy);
      }
      return { ...copy };
    },
  });

  const dataSource = {
    transaction: async <T>(
      cb: (manager: EntityManager) => Promise<T>,
    ): Promise<T> => {
      const workingTxs = txs.map((t) => ({ ...t }));
      const workingItems = items.map((i) => ({ ...i }));
      const manager = {
        getRepository: (entity: any) => {
          if (entity === WithdrawalSettlementItem) {
            return makeItemRepo(workingItems);
          }
          if (entity === Sep24Transaction) {
            return makeTxRepo(workingTxs);
          }
          throw new Error(`Unexpected entity: ${entity}`);
        },
      } as unknown as EntityManager;

      const result = await cb(manager);
      txs = workingTxs;
      items = workingItems;
      return result;
    },
  } as unknown as DataSource;

  const config = {
    get: jest.fn((key: string) =>
      key === 'WITHDRAWAL_RETRY_WINDOW_MS' ? '3600000' : undefined,
    ),
  } as unknown as ConfigService;

  const service = new WithdrawalReconciliationService(
    {
      find: (opts: any) => makeItemRepo(items).find(opts),
      findOne: (opts: any) => makeItemRepo(items).findOne(opts),
    } as any,
    {
      find: (opts: any) => makeTxRepo(txs).find(opts),
      findOne: (opts: any) => makeTxRepo(txs).findOne(opts),
    } as any,
    dataSource,
    config,
  );

  return {
    service,
    getTxs: () => txs,
    getItems: () => items,
  };
}

function makeWithdrawalTx(id: string, amountIn: string): Sep24Transaction {
  return {
    id,
    stellarAccount: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    userId: 'user-1',
    kind: Sep24TxKind.WITHDRAW,
    assetCode: 'USDC',
    amountIn,
    amountOut: null,
    status: Sep24TxStatus.PENDING_EXTERNAL,
    message: null,
    dest: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    destExtra: null,
    externalTxId: null,
    stellarTransactionId: null,
    destinationVerified: true,
    startedAt: new Date('2026-12-18T00:00:00Z'),
    updatedAt: new Date('2026-12-18T00:00:00Z'),
  };
}

describe('WithdrawalReconciliationService Integration (#1493)', () => {
  it('represents split provider responses as distinct results, keeps remaining units pending with retry deadline, and reconciles exact totals', async () => {
    const t0 = new Date('2026-12-18T10:00:00Z');
    const t1 = new Date('2026-12-18T10:15:00Z');
    const t2 = new Date('2026-12-18T10:30:00Z');

    const { service, getItems } = createReconciliationHarness([
      makeWithdrawalTx('wd-1', '1000.3000000'),
    ]);

    // Split response #1: provider settles 400.1000000
    const r1 = await service.recordProviderSettlementResponse({
      transactionId: 'wd-1',
      batchId: 'batch-2026-12-18',
      providerSettlementId: 'prov-chunk-1',
      settledUnits: '400.1000000',
      now: t0,
    });

    expect(r1.deduplicated).toBe(false);
    expect(r1.item.status).toBe(
      WithdrawalSettlementItemStatus.PARTIALLY_SETTLED,
    );
    expect(r1.transactionStatus).toBe(Sep24TxStatus.PARTIALLY_SETTLED);
    expect(r1.cumulativeSettledUnits).toBe('400.1000000');
    expect(r1.remainingUnits).toBe('600.2000000');
    expect(r1.retryDeadline).toEqual(new Date('2026-12-18T11:00:00Z'));

    // Split response #2: transient provider failure on retry (0 settled) -> stays pending with new deadline
    const r2 = await service.recordProviderSettlementResponse({
      transactionId: 'wd-1',
      batchId: 'batch-2026-12-18',
      providerSettlementId: 'prov-chunk-2-retry-fail',
      settledUnits: '0',
      failureReason: 'BANK_RAIL_TIMEOUT',
      now: t1,
    });

    expect(r2.item.status).toBe(WithdrawalSettlementItemStatus.PENDING_RETRY);
    expect(r2.transactionStatus).toBe(Sep24TxStatus.PARTIALLY_SETTLED);
    expect(r2.remainingUnits).toBe('600.2000000');
    expect(r2.retryDeadline).toEqual(new Date('2026-12-18T11:15:00Z'));

    // Mid-flight reconciliation against provider's current settled total (400.1000000) matches EXACTLY
    const midReport = await service.reconcileBatch({
      batchId: 'batch-2026-12-18',
      providerReportedTotalUnits: '400.1000000',
    });
    expect(midReport.reconciled).toBe(true);
    expect(midReport.totalRequestedUnits).toBe('1000.3000000');
    expect(midReport.totalSettledUnits).toBe('400.1000000');
    expect(midReport.totalPendingUnits).toBe('600.2000000');
    expect(midReport.totalFailedUnits).toBe('0.0000000');
    expect(midReport.varianceUnits).toBe('0.0000000');
    expect(midReport.partialCount).toBe(1);

    // Split response #3: retry settles remaining 600.2000000 (tests 0.1 + 0.2 decimal exactness!)
    const r3 = await service.recordProviderSettlementResponse({
      transactionId: 'wd-1',
      batchId: 'batch-2026-12-18',
      providerSettlementId: 'prov-chunk-3-final',
      settledUnits: '600.2000000',
      now: t2,
    });

    expect(r3.item.status).toBe(WithdrawalSettlementItemStatus.SETTLED);
    expect(r3.transactionStatus).toBe(Sep24TxStatus.COMPLETED);
    expect(r3.cumulativeSettledUnits).toBe('1000.3000000');
    expect(r3.remainingUnits).toBe('0.0000000');
    expect(r3.retryDeadline).toBeNull();
    expect(getItems()).toHaveLength(3);

    const finalReport = await service.reconcileBatch({
      batchId: 'batch-2026-12-18',
      providerReportedTotalUnits: '1000.3000000',
    });
    expect(finalReport.reconciled).toBe(true);
    expect(finalReport.varianceUnits).toBe('0.0000000');
    expect(finalReport.completedCount).toBe(1);
    expect(finalReport.partialCount).toBe(0);
  });

  it('surfaces partial, pending-retry, overdue, and failed items in administrative view and escalates expired deadlines', async () => {
    const t0 = new Date('2026-12-18T08:00:00Z');
    const afterDeadline = new Date('2026-12-18T09:30:00Z');

    const { service } = createReconciliationHarness([
      makeWithdrawalTx('wd-partial', '500.0000000'),
      makeWithdrawalTx('wd-failed', '300.0000000'),
      makeWithdrawalTx('wd-complete', '200.0000000'),
    ]);

    await service.recordProviderSettlementResponse({
      transactionId: 'wd-partial',
      batchId: 'batch-admin',
      providerSettlementId: 'prov-p1',
      settledUnits: '200.0000000',
      now: t0,
    });

    await service.recordProviderSettlementResponse({
      transactionId: 'wd-failed',
      batchId: 'batch-admin',
      providerSettlementId: 'prov-f1',
      settledUnits: '0',
      failureReason: 'BENEFICIARY_ACCOUNT_CLOSED',
      terminalFailure: true,
      now: t0,
    });

    await service.recordProviderSettlementResponse({
      transactionId: 'wd-complete',
      batchId: 'batch-admin',
      providerSettlementId: 'prov-c1',
      settledUnits: '200.0000000',
      now: t0,
    });

    // Admin view at t0+90m shows partial (overdue!) and failed items, excluding completed
    const adminView = await service.getAdminReconciliationView({
      batchId: 'batch-admin',
      now: afterDeadline,
    });

    expect(adminView.totalItems).toBe(2);
    expect(adminView.partialCount).toBe(1);
    expect(adminView.failedCount).toBe(1);
    expect(adminView.overdueCount).toBe(1);
    expect(adminView.totalPendingUnits).toBe('300.0000000');
    expect(adminView.totalFailedUnits).toBe('300.0000000');

    const partialEntry = adminView.items.find(
      (i) => i.transactionId === 'wd-partial',
    )!;
    expect(partialEntry.isOverdue).toBe(true);
    expect(partialEntry.remainingUnits).toBe('300.0000000');

    const failedEntry = adminView.items.find(
      (i) => i.transactionId === 'wd-failed',
    )!;
    expect(failedEntry.failureReason).toBe('BENEFICIARY_ACCOUNT_CLOSED');

    // Escalate expired retry deadline -> marks remaining 300 units as FAILED
    const escalated = await service.escalateExpiredRetries(afterDeadline);
    expect(escalated).toHaveLength(1);
    expect(escalated[0].status).toBe(WithdrawalSettlementItemStatus.FAILED);
    expect(escalated[0].failureReason).toContain('RETRY_DEADLINE_EXCEEDED');

    // Batch reconciliation still matches provider's settled total (200 + 0 + 200 = 400) exactly
    const report = await service.reconcileBatch({
      batchId: 'batch-admin',
      providerReportedTotalUnits: '400.0000000',
    });
    expect(report.reconciled).toBe(true);
    expect(report.totalRequestedUnits).toBe('1000.0000000');
    expect(report.totalSettledUnits).toBe('400.0000000');
    expect(report.totalPendingUnits).toBe('0.0000000');
    expect(report.totalFailedUnits).toBe('600.0000000');
    expect(report.varianceUnits).toBe('0.0000000');
  });

  it('handles duplicate provider callbacks idempotently and rejects over-settlement', async () => {
    const { service, getItems } = createReconciliationHarness([
      makeWithdrawalTx('wd-dup', '100.0000000'),
    ]);

    const first = await service.recordProviderSettlementResponse({
      transactionId: 'wd-dup',
      providerSettlementId: 'prov-idem-1',
      settledUnits: '60.0000000',
    });
    const dup = await service.recordProviderSettlementResponse({
      transactionId: 'wd-dup',
      providerSettlementId: 'prov-idem-1',
      settledUnits: '60.0000000',
    });

    expect(first.deduplicated).toBe(false);
    expect(dup.deduplicated).toBe(true);
    expect(getItems()).toHaveLength(1);

    // Attempting to settle 50 more when only 40 remain must be rejected
    await expect(
      service.recordProviderSettlementResponse({
        transactionId: 'wd-dup',
        providerSettlementId: 'prov-over-2',
        settledUnits: '50.0000000',
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('flags non-zero variance when provider reported total disagrees with settled items', async () => {
    const { service } = createReconciliationHarness([
      makeWithdrawalTx('wd-var', '500.0000000'),
    ]);

    await service.recordProviderSettlementResponse({
      transactionId: 'wd-var',
      batchId: 'batch-var',
      providerSettlementId: 'prov-v1',
      settledUnits: '250.0000000',
    });

    const report = await service.reconcileBatch({
      batchId: 'batch-var',
      providerReportedTotalUnits: '260.0000000',
    });

    expect(report.reconciled).toBe(false);
    expect(report.varianceUnits).toBe('-10.0000000');
    expect(report.discrepancies.length).toBeGreaterThan(0);
  });
});
