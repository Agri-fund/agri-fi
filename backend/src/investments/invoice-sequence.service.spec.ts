import { InvoiceSequenceService } from './invoice-sequence.service';
import { InvoiceSequence } from './entities/invoice-sequence.entity';
import { Invoice } from './entities/invoice.entity';

describe('InvoiceSequenceService (#1497)', () => {
  const baseInput = (
    index: number,
    overrides: Record<string, unknown> = {},
  ) => ({
    paymentDistributionId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    investorId: '11111111-1111-4111-8111-111111111111',
    tradeDealId: '22222222-2222-4222-8222-222222222222',
    amountUsd: '1000.00',
    platformFeeUsd: '25.00',
    netAmountUsd: '975.00',
    ...overrides,
  });

  it('allocates atomic sequential identifiers scoped independently by environment', async () => {
    const service = new InvoiceSequenceService();

    const prod1 = await service.allocateInvoice(
      baseInput(1, { environment: 'production' }),
    );
    const prod2 = await service.allocateInvoice(
      baseInput(2, { environment: 'production' }),
    );
    const staging1 = await service.allocateInvoice(
      baseInput(3, { environment: 'staging' }),
    );
    const test1 = await service.allocateInvoice(
      baseInput(4, { environment: 'test' }),
    );

    expect(prod1.invoiceNumber).toBe('INV-PROD-000001');
    expect(prod2.invoiceNumber).toBe('INV-PROD-000002');
    expect(staging1.invoiceNumber).toBe('INV-STAGING-000001');
    expect(test1.invoiceNumber).toBe('INV-TEST-000001');
  });

  it('prevents duplicate identifiers under high concurrency and produces a gap-free sequence', async () => {
    const service = new InvoiceSequenceService();
    const concurrency = 50;

    const results = await Promise.all(
      Array.from({ length: concurrency }, (_, idx) =>
        service.allocateInvoice(
          baseInput(idx + 1, {
            environment: 'production',
            beforeCommit: async () => {
              // Introduce async yield inside critical section to stress lock serialization
              await new Promise((resolve) => setImmediate(resolve));
            },
          }),
        ),
      ),
    );

    const invoiceNumbers = results.map((r) => r.invoiceNumber);
    const seqNumbers = results
      .map((r) => r.sequenceNumber)
      .sort((a, b) => a - b);

    expect(new Set(invoiceNumbers).size).toBe(concurrency);
    expect(seqNumbers).toEqual(
      Array.from({ length: concurrency }, (_, idx) => idx + 1),
    );

    const report = await service.reconcileSequence('production');
    expect(report).toMatchObject({
      environment: 'production',
      sequenceLastValue: concurrency,
      tableMaxSequence: concurrency,
      totalInvoices: concurrency,
      drift: 0,
      gaps: [],
      status: 'in_sync',
    });
  });

  it('rolls back sequence allocation on transaction failure so no gap is introduced', async () => {
    const service = new InvoiceSequenceService();

    const first = await service.allocateInvoice(
      baseInput(1, { environment: 'production' }),
    );
    expect(first.invoiceNumber).toBe('INV-PROD-000001');

    // Second allocation fails inside the atomic transaction -> must roll back counter
    await expect(
      service.allocateInvoice(
        baseInput(2, {
          environment: 'production',
          beforeCommit: async () => {
            throw new Error('Ledger write failed — rollback');
          },
        }),
      ),
    ).rejects.toThrow('Ledger write failed — rollback');

    // Third allocation must receive 000002 (zero gap!)
    const next = await service.allocateInvoice(
      baseInput(3, { environment: 'production' }),
    );
    expect(next.sequenceNumber).toBe(2);
    expect(next.invoiceNumber).toBe('INV-PROD-000002');

    const report = await service.reconcileSequence('production');
    expect(report.gaps).toEqual([]);
    expect(report.status).toBe('in_sync');
  });

  it('is idempotent for repeated requests with the same paymentDistributionId', async () => {
    const service = new InvoiceSequenceService();

    const first = await service.allocateInvoice(
      baseInput(10, { environment: 'production' }),
    );
    const repeat = await service.allocateInvoice(
      baseInput(10, { environment: 'production' }),
    );

    expect(repeat.id).toBe(first.id);
    expect(repeat.invoiceNumber).toBe('INV-PROD-000001');

    const report = await service.reconcileSequence('production');
    expect(report.totalInvoices).toBe(1);
    expect(report.sequenceLastValue).toBe(1);
  });

  it('voids an issued invoice with an audited reason without creating sequence gaps', async () => {
    const service = new InvoiceSequenceService();

    const inv1 = await service.allocateInvoice(
      baseInput(1, { environment: 'production' }),
    );
    const inv2 = await service.allocateInvoice(
      baseInput(2, { environment: 'production' }),
    );

    const voided = await service.voidInvoice(
      inv1.invoiceNumber,
      'Duplicate disbursement reversal per finance ticket #412',
      'production',
    );
    expect(voided.status).toBe('voided');
    expect(voided.voidReason).toBe(
      'Duplicate disbursement reversal per finance ticket #412',
    );
    expect(inv2.sequenceNumber).toBe(2);

    const report = await service.reconcileSequence('production');
    expect(report.gaps).toEqual([]);
    expect(report.totalInvoices).toBe(2);
    expect(report.status).toBe('in_sync');
  });

  it('reconciles sequence state against the invoices table when sequence lags behind or gaps exist', async () => {
    const service = new InvoiceSequenceService();

    // Seed drifted state directly into the internal store to simulate a restore/backfill
    (service as any).memorySequences.set('production:INV', {
      id: 'seq-1',
      environment: 'production',
      prefix: 'INV',
      lastValue: 1, // behind table max of 4!
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    for (const seq of [1, 2, 4]) {
      (service as any).memoryInvoices.set(`inv-${seq}`, {
        id: `inv-${seq}`,
        environment: 'production',
        prefix: 'INV',
        sequenceNumber: seq,
        invoiceNumber: `INV-PROD-${String(seq).padStart(6, '0')}`,
        paymentDistributionId: `dist-${seq}`,
        investorId: 'inv-user',
        tradeDealId: 'deal-1',
        amountUsd: '100.00',
        platformFeeUsd: '2.00',
        netAmountUsd: '98.00',
        currency: 'USD',
        status: 'issued',
        voidReason: null,
        issuedAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    }

    const report = await service.reconcileSequence('production', 'INV');
    expect(report.sequenceLastValue).toBe(4);
    expect(report.tableMaxSequence).toBe(4);
    expect(report.adjusted).toBe(true);
    expect(report.gaps).toEqual([3]);
    expect(report.status).toBe('gaps_detected');

    // Subsequent allocation must start at 5 (no collision with existing 4)
    const allocated = await service.allocateInvoice(
      baseInput(99, { environment: 'production' }),
    );
    expect(allocated.sequenceNumber).toBe(5);
    expect(allocated.invoiceNumber).toBe('INV-PROD-000005');
  });

  it('executes pessimistic_write row lock and rolls back via DataSource transaction', async () => {
    const seqRow: InvoiceSequence = {
      id: 'seq-db-1',
      environment: 'production',
      prefix: 'INV',
      lastValue: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const savedInvoices: Invoice[] = [];
    const setLockSpy = jest.fn().mockReturnThis();

    const mockDataSource: any = {
      transaction: jest.fn(async (work: (manager: any) => Promise<any>) => {
        const snapshotLastValue = seqRow.lastValue;
        const snapshotLen = savedInvoices.length;
        const manager = {
          query: jest.fn().mockResolvedValue(undefined),
          getRepository: (entity: unknown) => {
            if (entity === Invoice) {
              return {
                findOne: jest.fn(
                  async ({ where }: any) =>
                    savedInvoices.find(
                      (i) =>
                        i.environment === where.environment &&
                        i.paymentDistributionId === where.paymentDistributionId,
                    ) ?? null,
                ),
                create: jest.fn((data: any) => ({
                  id: `db-${savedInvoices.length + 1}`,
                  ...data,
                })),
                save: jest.fn(async (inv: Invoice) => {
                  savedInvoices.push(inv);
                  return inv;
                }),
              };
            }
            if (entity === InvoiceSequence) {
              return {
                createQueryBuilder: jest.fn(() => ({
                  setLock: setLockSpy,
                  where: jest.fn().mockReturnThis(),
                  getOneOrFail: jest.fn(async () => seqRow),
                })),
                save: jest.fn(async (row: InvoiceSequence) => {
                  seqRow.lastValue = row.lastValue;
                  return row;
                }),
              };
            }
            return {};
          },
        };

        try {
          return await work(manager);
        } catch (err) {
          // Simulate PostgreSQL ACID rollback
          seqRow.lastValue = snapshotLastValue;
          savedInvoices.length = snapshotLen;
          throw err;
        }
      }),
    };

    const service = new InvoiceSequenceService(mockDataSource);

    // Rolled-back transaction must leave seqRow.lastValue at 0
    await expect(
      service.allocateInvoice(
        baseInput(1, {
          environment: 'production',
          beforeCommit: async () => {
            throw new Error('DB constraint rollback');
          },
        }),
      ),
    ).rejects.toThrow('DB constraint rollback');

    expect(setLockSpy).toHaveBeenCalledWith('pessimistic_write');
    expect(seqRow.lastValue).toBe(0);
    expect(savedInvoices).toHaveLength(0);

    // Next transaction allocates 000001 cleanly
    const committed = await service.allocateInvoice(
      baseInput(2, { environment: 'production' }),
    );
    expect(committed.invoiceNumber).toBe('INV-PROD-000001');
    expect(seqRow.lastValue).toBe(1);
    expect(savedInvoices).toHaveLength(1);
  });
});
