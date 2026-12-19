import { existsSync } from 'fs';
import { Writable } from 'stream';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { ExportAbortedError, TaxReportService } from './tax-report.service';
import { InvestmentStatus } from './entities/investment.entity';

function makeBatchInvestment(index: number) {
  return {
    id: `inv-${index}`,
    tradeDealId: `deal-${index}`,
    tradeDeal: { title: `Agri Deal #${index}` },
    tokenAmount: 10,
    amountUsd: '100.00',
    returnAmountUsd: '115.00',
    feesUsd: '1.50',
    status: InvestmentStatus.CONFIRMED,
    createdAt: new Date(Date.UTC(2025, 0, 1) + index * 1000),
  };
}

function createPaginatedTaxReportService(
  totalRows: number,
  options?: {
    failAtOffset?: number;
    onBatchFetch?: (offset: number, take: number) => void;
  },
) {
  const skipCalls: number[] = [];
  const takeCalls: number[] = [];

  const investmentRepo = {
    createQueryBuilder: jest.fn(() => {
      let currentSkip = 0;
      let currentTake = totalRows;
      const qb: any = {
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        innerJoin: jest.fn().mockReturnThis(),
        leftJoinAndSelect: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        getParameters: jest.fn(() => ({})),
        skip: jest.fn((n: number) => {
          currentSkip = n;
          skipCalls.push(n);
          return qb;
        }),
        take: jest.fn((n: number) => {
          currentTake = n;
          takeCalls.push(n);
          return qb;
        }),
        getCount: jest.fn(async () => totalRows),
        getMany: jest.fn(async () => {
          options?.onBatchFetch?.(currentSkip, currentTake);
          if (
            options?.failAtOffset !== undefined &&
            currentSkip >= options.failAtOffset
          ) {
            throw new Error('Simulated DB connection drop mid-export');
          }
          const start = currentSkip;
          const end = Math.min(totalRows, start + currentTake);
          const rows = [];
          for (let i = start; i < end; i++) {
            rows.push(makeBatchInvestment(i));
          }
          return rows;
        }),
      };
      return qb;
    }),
  };

  const userRepo = {
    findOne: jest.fn(async () => ({
      id: 'inv-user-1',
      email: 'investor@agrifund.test',
      companyDetails: { companyName: 'Harvest Capital' },
    })),
  };

  const queueService = { emit: jest.fn() };
  const notifications = { sendEmail: jest.fn() };
  const config = {
    get: jest.fn((_key: string, def?: unknown) => def),
  };

  const service = new TaxReportService(
    investmentRepo as any,
    userRepo as any,
    queueService as any,
    notifications as any,
    config as any,
  );

  return { service, skipCalls, takeCalls };
}

describe('TaxReportService — Streaming Financial Exports (#1500)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('streams CSV exports through bounded database batches without loading the entire dataset at once', async () => {
    const { service, skipCalls, takeCalls } =
      createPaginatedTaxReportService(125);
    const chunks: string[] = [];
    const sink = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(chunk.toString('utf8'));
        cb();
      },
    });
    const progressUpdates: number[] = [];

    const stats = await service.streamCsvToWritable('inv-user-1', 2025, sink, {
      batchSize: 50,
      onProgress: (p) => progressUpdates.push(p.progressPercent),
    });

    expect(stats.rowsProcessed).toBe(125);
    expect(stats.batchesProcessed).toBe(3);
    expect(skipCalls).toEqual([0, 50, 100]);
    expect(takeCalls).toEqual([50, 50, 50]);
    expect(progressUpdates).toEqual([40, 80, 100]);

    const csv = chunks.join('');
    expect(csv).toContain('Deal Name,Invested Amount (USD)');
    expect(csv).toContain('"Agri Deal #0"');
    expect(csv).toContain('"Agri Deal #124"');
    // 125 rows * (115 - 100 - 1.50 = 13.50) = 1687.50
    expect(csv).toContain('"TOTAL (USD)",,,1687.50,,USD,');

    await service.onModuleDestroy();
  });

  it('streams PDF exports through bounded database batches into a temporary expiring download object', async () => {
    const { service, skipCalls, takeCalls } =
      createPaginatedTaxReportService(60);

    const status = await service.createTemporaryStreamingExport(
      'inv-user-1',
      2025,
      'pdf',
      { batchSize: 25, ttlSeconds: 60 },
    );

    expect(status.status).toBe('completed');
    expect(status.rowsProcessed).toBe(60);
    expect(status.batchesProcessed).toBe(3);
    expect(status.progressPercent).toBe(100);
    expect(status.bytesWritten).toBeGreaterThan(500);
    expect(skipCalls).toEqual([0, 25, 50]);
    expect(takeCalls).toEqual([25, 25, 25]);

    const tempPath = service.getExportTempFilePath(status.exportId);
    expect(tempPath).toBeTruthy();
    expect(existsSync(tempPath!)).toBe(true);

    // Readable before expiry
    const { stream } = service.openExportDownloadStream(
      status.exportId,
      'inv-user-1',
      'investor',
    );
    const header = await new Promise<Buffer>((resolve, reject) => {
      const bufs: Buffer[] = [];
      stream.on('data', (c: Buffer) => bufs.push(c));
      stream.on('end', () => resolve(Buffer.concat(bufs)));
      stream.on('error', reject);
    });
    expect(header.subarray(0, 4).toString('latin1')).toBe('%PDF');

    // Enforce owner/admin check on status
    expect(() =>
      service.getExportStatus(status.exportId, 'other-user', 'investor'),
    ).toThrow(ForbiddenException);

    // Automatic expiration cleanup removes temp file and marks expired
    const cleaned = await service.cleanupExpiredExports(
      new Date(status.expiresAt).getTime() + 1000,
    );
    expect(cleaned).toBe(1);
    expect(existsSync(tempPath!)).toBe(false);
    expect(
      service.getExportStatus(status.exportId, 'inv-user-1', 'investor').status,
    ).toBe('expired');
    expect(() =>
      service.openExportDownloadStream(
        status.exportId,
        'inv-user-1',
        'investor',
      ),
    ).toThrow(NotFoundException);

    await service.onModuleDestroy();
  });

  it('exposes observable failure state and cleans up temp file when a batch fails mid-export', async () => {
    const { service } = createPaginatedTaxReportService(100, {
      failAtOffset: 50,
    });

    await expect(
      service.createTemporaryStreamingExport('inv-user-1', 2025, 'csv', {
        batchSize: 50,
      }),
    ).rejects.toThrow('Simulated DB connection drop mid-export');

    // Inspect the failed job status (the service tracked it internally)
    const jobsMap = (service as any).exportJobs as Map<string, any>;
    const [failedJob] = [...jobsMap.values()];
    expect(failedJob.status).toBe('failed');
    expect(failedJob.error).toContain('Simulated DB connection drop');
    expect(failedJob.rowsProcessed).toBe(50);
    expect(failedJob.tempFilePath).toBeNull();

    await service.onModuleDestroy();
  });

  it('aborts cleanly and deletes temporary resources when AbortSignal triggers mid-export', async () => {
    const abortController = new AbortController();
    const { service } = createPaginatedTaxReportService(200, {
      onBatchFetch: (offset) => {
        if (offset >= 50) {
          abortController.abort();
        }
      },
    });

    await expect(
      service.createTemporaryStreamingExport('inv-user-1', 2025, 'csv', {
        batchSize: 50,
        signal: abortController.signal,
      }),
    ).rejects.toThrow(ExportAbortedError);

    const jobsMap = (service as any).exportJobs as Map<string, any>;
    const [abortedJob] = [...jobsMap.values()];
    expect(abortedJob.status).toBe('aborted');
    expect(abortedJob.tempFilePath).toBeNull();

    await service.onModuleDestroy();
  });

  it('keeps heap memory bounded while streaming a large 5,000-row CSV dataset', async () => {
    const totalRows = 5_000;
    const { service } = createPaginatedTaxReportService(totalRows);

    let totalBytes = 0;
    const discardSink = new Writable({
      write(chunk: Buffer, _enc, cb) {
        totalBytes += chunk.length;
        cb();
      },
    });

    const heapBefore = process.memoryUsage().heapUsed;
    let peakHeapDelta = 0;

    const stats = await service.streamCsvToWritable(
      'inv-user-1',
      2025,
      discardSink,
      {
        batchSize: 200,
        onProgress: () => {
          const delta = process.memoryUsage().heapUsed - heapBefore;
          if (delta > peakHeapDelta) peakHeapDelta = delta;
        },
      },
    );

    expect(stats.rowsProcessed).toBe(totalRows);
    expect(stats.batchesProcessed).toBe(25);
    expect(totalBytes).toBeGreaterThan(250_000);
    // Streaming 5,000 rows in 200-row batches should stay well below 64 MiB heap growth
    expect(peakHeapDelta).toBeLessThan(64 * 1024 * 1024);

    await service.onModuleDestroy();
  });
});
