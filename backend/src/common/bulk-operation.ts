import { HttpException } from '@nestjs/common';
import { randomUUID } from 'crypto';

/**
 * Standard machine-readable error codes for bulk operation item failures.
 */
export enum BulkErrorCode {
  NOT_FOUND = 'NOT_FOUND',
  INVALID_STATE = 'INVALID_STATE',
  VALIDATION_ERROR = 'VALIDATION_ERROR',
  DUPLICATE = 'DUPLICATE',
  CONFLICT = 'CONFLICT',
  FORBIDDEN = 'FORBIDDEN',
  INTERNAL_ERROR = 'INTERNAL_ERROR',
}

/**
 * Structured error thrown by per-item handlers to attach a stable error code
 * to a bulk operation failure entry.
 */
export class BulkItemError extends Error {
  constructor(
    public readonly errorCode: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'BulkItemError';
  }
}

export interface BulkOperationCounts {
  total: number;
  accepted: number;
  rejected: number;
  duplicate: number;
}

export interface BulkItemAccepted<TResult = unknown> {
  itemId: string;
  data: TResult;
}

export interface BulkItemFailure {
  itemId: string;
  errorCode: string;
  reason: string;
  details?: Record<string, unknown>;
}

export interface BulkItemDuplicate<TResult = unknown> {
  itemId: string;
  reason: string;
  previousResult?: TResult;
}

export interface BulkOperationPagination {
  page: number;
  pageSize: number;
  totalItems: number;
  totalPages: number;
  hasMore: boolean;
}

export type BulkOperationStatus = 'completed' | 'partial_success' | 'failed';

export interface BulkOperationReport<TResult = unknown> {
  operationId: string;
  status: BulkOperationStatus;
  counts: BulkOperationCounts;
  accepted: Array<BulkItemAccepted<TResult>>;
  rejected: BulkItemFailure[];
  duplicates: Array<BulkItemDuplicate<TResult>>;
  pagination?: BulkOperationPagination;
}

export interface BulkChunkEvent<TResult = unknown> {
  chunkIndex: number;
  totalChunks: number;
  accepted: Array<BulkItemAccepted<TResult>>;
  rejected: BulkItemFailure[];
  duplicates: Array<BulkItemDuplicate<TResult>>;
}

/**
 * Store interface for cross-retry idempotency in bulk operations.
 */
export interface BulkIdempotencyStore<TResult = unknown> {
  get(key: string): Promise<{ result: TResult } | undefined>;
  set(key: string, result: TResult): Promise<void>;
}

/**
 * Default in-memory idempotency store for bulk operations (bounded by maxEntries).
 */
export class InMemoryBulkIdempotencyStore<
  TResult = unknown,
> implements BulkIdempotencyStore<TResult> {
  private readonly entries = new Map<string, { result: TResult }>();

  constructor(private readonly maxEntries = 10_000) {}

  async get(key: string): Promise<{ result: TResult } | undefined> {
    return this.entries.get(key);
  }

  async set(key: string, result: TResult): Promise<void> {
    if (this.entries.size >= this.maxEntries && !this.entries.has(key)) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(key, { result });
  }

  clear(): void {
    this.entries.clear();
  }
}

export interface BulkItemOutcome<TResult> {
  status: 'accepted' | 'duplicate';
  data?: TResult;
  reason?: string;
}

export interface BulkOperationOptions<TInput, TResult> {
  /** Stable identifier extractor for each input item. */
  getItemId: (item: TInput, index: number) => string;
  /** Per-item processor. Return `{ status: 'duplicate', reason }` or result data. */
  handler: (
    item: TInput,
    itemId: string,
  ) => Promise<TResult | BulkItemOutcome<TResult>>;
  /** Optional deterministic operation ID / idempotency scope for retries. */
  operationId?: string;
  /** Optional idempotency store used to suppress re-execution across retries. */
  idempotencyStore?: BulkIdempotencyStore<TResult>;
  /** Number of items processed per chunk (default: 50). */
  chunkSize?: number;
  /** Optional 1-indexed page number for paginating large result sets. */
  page?: number;
  /** Optional page size for paginating large result sets (default: 100). */
  pageSize?: number;
}

function isBulkItemOutcome<TResult>(
  value: unknown,
): value is BulkItemOutcome<TResult> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'status' in value &&
    ((value as BulkItemOutcome<TResult>).status === 'accepted' ||
      (value as BulkItemOutcome<TResult>).status === 'duplicate')
  );
}

function extractFailure(itemId: string, error: unknown): BulkItemFailure {
  if (error instanceof BulkItemError) {
    return {
      itemId,
      errorCode: error.errorCode,
      reason: error.message,
      ...(error.details ? { details: error.details } : {}),
    };
  }

  if (error instanceof HttpException) {
    const status = error.getStatus();
    const code =
      status === 404
        ? BulkErrorCode.NOT_FOUND
        : status === 409
          ? BulkErrorCode.CONFLICT
          : status === 403
            ? BulkErrorCode.FORBIDDEN
            : status >= 400 && status < 500
              ? BulkErrorCode.VALIDATION_ERROR
              : BulkErrorCode.INTERNAL_ERROR;
    return {
      itemId,
      errorCode: code,
      reason: error.message,
    };
  }

  return {
    itemId,
    errorCode: BulkErrorCode.INTERNAL_ERROR,
    reason:
      error instanceof Error
        ? error.message
        : String(error ?? 'Unexpected error'),
  };
}

function deriveStatus(counts: BulkOperationCounts): BulkOperationStatus {
  if (counts.rejected === 0) {
    return 'completed';
  }
  if (counts.accepted > 0 || counts.duplicate > 0) {
    return 'partial_success';
  }
  return 'failed';
}

/**
 * Streams bulk operation execution chunk-by-chunk for large payloads,
 * preserving per-item isolation, stable identifiers, error codes, and
 * cross-retry idempotency.
 */
export async function* streamBulkOperation<TInput, TResult>(
  items: readonly TInput[],
  options: BulkOperationOptions<TInput, TResult>,
): AsyncGenerator<BulkChunkEvent<TResult>, void, unknown> {
  const chunkSize = Math.max(1, Math.floor(options.chunkSize ?? 50));
  const operationId = options.operationId ?? randomUUID();
  const totalChunks =
    items.length === 0 ? 0 : Math.ceil(items.length / chunkSize);
  const seenInBatch = new Set<string>();

  for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
    const start = chunkIndex * chunkSize;
    const slice = items.slice(start, start + chunkSize);

    const accepted: Array<BulkItemAccepted<TResult>> = [];
    const rejected: BulkItemFailure[] = [];
    const duplicates: Array<BulkItemDuplicate<TResult>> = [];

    for (let offset = 0; offset < slice.length; offset++) {
      const item = slice[offset];
      const itemId = options.getItemId(item, start + offset);

      if (seenInBatch.has(itemId)) {
        duplicates.push({
          itemId,
          reason: 'Duplicate item identifier in batch payload.',
        });
        continue;
      }
      seenInBatch.add(itemId);

      const storeKey = `${operationId}:${itemId}`;
      if (options.idempotencyStore) {
        const cached = await options.idempotencyStore.get(storeKey);
        if (cached !== undefined) {
          duplicates.push({
            itemId,
            reason: 'Item already processed in a previous attempt.',
            previousResult: cached.result,
          });
          continue;
        }
      }

      try {
        const outcome = await options.handler(item, itemId);
        if (isBulkItemOutcome<TResult>(outcome)) {
          if (outcome.status === 'duplicate') {
            duplicates.push({
              itemId,
              reason: outcome.reason ?? 'Item already processed.',
              ...(outcome.data !== undefined
                ? { previousResult: outcome.data }
                : {}),
            });
            continue;
          }
          const data = outcome.data as TResult;
          if (options.idempotencyStore) {
            await options.idempotencyStore.set(storeKey, data);
          }
          accepted.push({ itemId, data });
        } else {
          if (options.idempotencyStore) {
            await options.idempotencyStore.set(storeKey, outcome);
          }
          accepted.push({ itemId, data: outcome });
        }
      } catch (error) {
        rejected.push(extractFailure(itemId, error));
      }
    }

    yield {
      chunkIndex,
      totalChunks,
      accepted,
      rejected,
      duplicates,
    };
  }
}

/**
 * Executes a bulk operation over `items` and returns a complete report with
 * `accepted`, `rejected`, and `duplicate` counts, stable item identifiers,
 * error codes, idempotency across retries, and optional pagination for large payloads.
 */
export async function executeBulkOperation<TInput, TResult>(
  items: readonly TInput[],
  options: BulkOperationOptions<TInput, TResult>,
): Promise<BulkOperationReport<TResult>> {
  const operationId = options.operationId ?? randomUUID();
  const allAccepted: Array<BulkItemAccepted<TResult>> = [];
  const allRejected: BulkItemFailure[] = [];
  const allDuplicates: Array<BulkItemDuplicate<TResult>> = [];

  for await (const chunk of streamBulkOperation(items, {
    ...options,
    operationId,
  })) {
    allAccepted.push(...chunk.accepted);
    allRejected.push(...chunk.rejected);
    allDuplicates.push(...chunk.duplicates);
  }

  const counts: BulkOperationCounts = {
    total: items.length,
    accepted: allAccepted.length,
    rejected: allRejected.length,
    duplicate: allDuplicates.length,
  };

  const status = deriveStatus(counts);

  if (options.page !== undefined || options.pageSize !== undefined) {
    const pageSize = Math.max(1, Math.floor(options.pageSize ?? 100));
    const totalItems = items.length;
    const totalPages = totalItems === 0 ? 0 : Math.ceil(totalItems / pageSize);
    const page = Math.max(1, Math.floor(options.page ?? 1));
    const offset = (page - 1) * pageSize;

    // Paginate combined result windows deterministically while keeping exact overall counts
    const sliceWindow = <T>(arr: T[]): T[] =>
      arr.slice(offset, offset + pageSize);

    return {
      operationId,
      status,
      counts,
      accepted: sliceWindow(allAccepted),
      rejected: sliceWindow(allRejected),
      duplicates: sliceWindow(allDuplicates),
      pagination: {
        page,
        pageSize,
        totalItems,
        totalPages,
        hasMore: page < totalPages,
      },
    };
  }

  return {
    operationId,
    status,
    counts,
    accepted: allAccepted,
    rejected: allRejected,
    duplicates: allDuplicates,
  };
}
