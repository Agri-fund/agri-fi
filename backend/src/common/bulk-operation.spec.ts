import { NotFoundException, ConflictException } from '@nestjs/common';
import {
  BulkErrorCode,
  BulkItemError,
  InMemoryBulkIdempotencyStore,
  executeBulkOperation,
  streamBulkOperation,
} from './bulk-operation';

describe('Bulk Operation Result Reporting (#1494)', () => {
  it('reports accepted, rejected, and duplicate counts for partial success', async () => {
    const items = [
      { id: 'item-1', valid: true },
      { id: 'item-2', valid: false },
      { id: 'item-1', valid: true }, // in-batch duplicate
      { id: 'item-3', valid: true },
    ];

    const report = await executeBulkOperation(items, {
      operationId: 'op-partial-1',
      getItemId: (item) => item.id,
      handler: async (item) => {
        if (!item.valid) {
          throw new BulkItemError(
            BulkErrorCode.VALIDATION_ERROR,
            'Invalid item payload',
            { field: 'valid' },
          );
        }
        return { processedId: item.id };
      },
    });

    expect(report.operationId).toBe('op-partial-1');
    expect(report.status).toBe('partial_success');
    expect(report.counts).toEqual({
      total: 4,
      accepted: 2,
      rejected: 1,
      duplicate: 1,
    });
    expect(report.accepted).toEqual([
      { itemId: 'item-1', data: { processedId: 'item-1' } },
      { itemId: 'item-3', data: { processedId: 'item-3' } },
    ]);
    expect(report.rejected).toEqual([
      {
        itemId: 'item-2',
        errorCode: BulkErrorCode.VALIDATION_ERROR,
        reason: 'Invalid item payload',
        details: { field: 'valid' },
      },
    ]);
    expect(report.duplicates).toHaveLength(1);
    expect(report.duplicates[0].itemId).toBe('item-1');
  });

  it('reports status=failed on complete failure with stable item IDs and mapped error codes', async () => {
    const items = ['missing-1', 'conflict-2', 'boom-3'];

    const report = await executeBulkOperation(items, {
      getItemId: (id) => id,
      handler: async (id) => {
        if (id === 'missing-1') throw new NotFoundException('Record missing');
        if (id === 'conflict-2')
          throw new ConflictException('Version conflict');
        throw new Error('Unexpected DB failure');
      },
    });

    expect(report.status).toBe('failed');
    expect(report.counts).toEqual({
      total: 3,
      accepted: 0,
      rejected: 3,
      duplicate: 0,
    });
    expect(report.rejected).toEqual([
      {
        itemId: 'missing-1',
        errorCode: BulkErrorCode.NOT_FOUND,
        reason: 'Record missing',
      },
      {
        itemId: 'conflict-2',
        errorCode: BulkErrorCode.CONFLICT,
        reason: 'Version conflict',
      },
      {
        itemId: 'boom-3',
        errorCode: BulkErrorCode.INTERNAL_ERROR,
        reason: 'Unexpected DB failure',
      },
    ]);
  });

  it('is idempotent across retries when sharing an idempotency store and operationId', async () => {
    const store = new InMemoryBulkIdempotencyStore<{ ok: boolean }>();
    let failSecond = true;
    const handlerCalls: string[] = [];

    const run = () =>
      executeBulkOperation(['a', 'b', 'c'], {
        operationId: 'retry-op-42',
        idempotencyStore: store,
        getItemId: (id) => id,
        handler: async (id) => {
          handlerCalls.push(id);
          if (id === 'b' && failSecond) {
            throw new BulkItemError(
              BulkErrorCode.INTERNAL_ERROR,
              'Transient failure',
            );
          }
          return { ok: true };
        },
      });

    const first = await run();
    expect(first.status).toBe('partial_success');
    expect(first.counts).toEqual({
      total: 3,
      accepted: 2,
      rejected: 1,
      duplicate: 0,
    });

    // Retry after transient error resolves: 'a' and 'c' must NOT re-execute
    failSecond = false;
    const second = await run();
    expect(second.status).toBe('completed');
    expect(second.counts).toEqual({
      total: 3,
      accepted: 1,
      rejected: 0,
      duplicate: 2,
    });
    expect(second.accepted.map((x) => x.itemId)).toEqual(['b']);
    expect(second.duplicates.map((x) => x.itemId)).toEqual(['a', 'c']);
    expect(handlerCalls).toEqual(['a', 'b', 'c', 'b']);
  });

  it('streams large payloads in bounded chunks', async () => {
    const items = Array.from({ length: 125 }, (_, i) => `item-${i + 1}`);
    const chunks: number[] = [];
    let totalAccepted = 0;

    for await (const chunk of streamBulkOperation(items, {
      chunkSize: 40,
      getItemId: (id) => id,
      handler: async (id) => ({ id }),
    })) {
      chunks.push(chunk.chunkIndex);
      expect(chunk.totalChunks).toBe(4);
      totalAccepted += chunk.accepted.length;
    }

    expect(chunks).toEqual([0, 1, 2, 3]);
    expect(totalAccepted).toBe(125);
  });

  it('paginates large result sets while preserving exact overall counts', async () => {
    const items = Array.from({ length: 120 }, (_, i) => `item-${i + 1}`);

    const page1 = await executeBulkOperation(items, {
      chunkSize: 30,
      page: 1,
      pageSize: 50,
      getItemId: (id) => id,
      handler: async (id) => ({ id }),
    });

    expect(page1.counts).toEqual({
      total: 120,
      accepted: 120,
      rejected: 0,
      duplicate: 0,
    });
    expect(page1.accepted).toHaveLength(50);
    expect(page1.pagination).toEqual({
      page: 1,
      pageSize: 50,
      totalItems: 120,
      totalPages: 3,
      hasMore: true,
    });

    const page3 = await executeBulkOperation(items, {
      chunkSize: 30,
      page: 3,
      pageSize: 50,
      getItemId: (id) => id,
      handler: async (id) => ({ id }),
    });

    expect(page3.accepted).toHaveLength(20);
    expect(page3.pagination).toEqual({
      page: 3,
      pageSize: 50,
      totalItems: 120,
      totalPages: 3,
      hasMore: false,
    });
  });
});
