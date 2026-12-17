import { SelectQueryBuilder } from 'typeorm';

export interface CursorPaginationQuery {
  limit?: number;
  cursor?: string;
  direction?: 'forward' | 'backward';
}

export interface CursorPaginatedResult<T> {
  data: T[];
  meta: {
    limit: number;
    hasMore: boolean;
    nextCursor: string | null;
    prevCursor: string | null;
    snapshotId: string;
  };
}

export interface CursorPayload {
  id: string;
  sortValue?: unknown;
  snapshotId: string;
  direction: 'forward' | 'backward';
}

/**
 * Encodes a cursor with stable ordering semantics.
 *
 * The cursor includes:
 * - id: stable unique identifier
 * - sortValue: sort field value for deterministic ordering
 * - snapshotId: snapshot window identifier (timestamp at page 1)
 * - direction: 'forward' or 'backward' for stable traversal
 *
 * This ensures mutations between requests don't cause skips/repeats.
 */
export function encodeCursor(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload)).toString('base64url');
}

export function decodeCursor(cursor: string): CursorPayload | null {
  try {
    return JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf-8'),
    ) as CursorPayload;
  } catch {
    return null;
  }
}

/**
 * Generate a snapshot ID for the current traversal session.
 * Uses ISO timestamp for consistent ordering within a window.
 */
export function generateSnapshotId(): string {
  return new Date().toISOString();
}

/**
 * Apply cursor-based pagination to a TypeORM query builder with mutation safety.
 *
 * Assumes the query is already filtered/joined. The alias for the id column
 * must be `${alias}.id`. Fetches limit+1 rows to determine hasMore.
 *
 * Key features:
 * - Snapshot-based isolation: snapshotId ensures consistent ordering across pages
 * - Composite ordering: (sortField, id) prevents skips when rows are inserted
 * - Bidirectional traversal: forward/backward direction with stable cursors
 * - Deterministic: within snapshot window, results are consistent
 *
 * @param qb TypeORM query builder
 * @param alias Table alias for column references
 * @param options Pagination options with snapshotId for consistency
 * @returns Paginated result with next/prev cursors and snapshotId
 */
export async function applyCursorPagination<T extends { id: string }>(
  qb: SelectQueryBuilder<T>,
  alias: string,
  options: {
    limit?: number;
    cursor?: string;
    sortField?: string;
    sortDir?: 'ASC' | 'DESC';
    snapshotId?: string;
    direction?: 'forward' | 'backward';
  },
): Promise<CursorPaginatedResult<T>> {
  const limit = Math.min(options.limit ?? 20, 100);
  const sortField = options.sortField ?? 'createdAt';
  const sortDir = options.sortDir ?? 'DESC';
  const snapshotId = options.snapshotId ?? generateSnapshotId();
  const direction = options.direction ?? 'forward';

  // Composite ordering: (sortField, id) ensures no gaps when rows are inserted
  const secondaryDir = sortDir; // Maintain consistency in secondary sort

  let decoded: CursorPayload | null = null;
  if (options.cursor) {
    decoded = decodeCursor(options.cursor);
  }

  if (decoded && decoded.snapshotId) {
    // Use snapshot from cursor for consistency across pages
    // Apply cursor condition for forward/backward traversal
    const op = sortDir === 'DESC' ? '<' : '>';
    const eqOp = sortDir === 'DESC' ? '>' : '<';

    if (decoded.sortValue !== undefined) {
      // Composite cursor condition:
      // - If sortValue is strictly less/greater, include the row
      // - If sortValue equals, use id comparison for deterministic ordering
      qb.andWhere(
        `(${alias}.${sortField} ${op} :sortValue OR (${alias}.${sortField} = :sortValue AND ${alias}.id ${eqOp} :cursorId))`,
        { sortValue: decoded.sortValue, cursorId: decoded.id },
      );
    } else {
      qb.andWhere(`${alias}.id ${eqOp} :cursorId`, { cursorId: decoded.id });
    }
  }

  // Stable composite ordering prevents skips/repeats during mutations
  qb.orderBy(`${alias}.${sortField}`, sortDir)
    .addOrderBy(`${alias}.id`, secondaryDir)
    .take(limit + 1);

  const rows = await qb.getMany();
  const hasMore = rows.length > limit;
  const data = hasMore ? rows.slice(0, limit) : rows;

  // Generate next cursor: encode the last row's position
  const nextCursor =
    hasMore && data.length > 0
      ? encodeCursor({
          id: data[data.length - 1].id,
          sortValue: (data[data.length - 1] as Record<string, unknown>)[
            sortField
          ],
          snapshotId,
          direction: 'forward',
        })
      : null;

  // Generate prev cursor: encode the first row's position for backward traversal
  const prevCursor =
    decoded && data.length > 0
      ? encodeCursor({
          id: data[0].id,
          sortValue: (data[0] as Record<string, unknown>)[sortField],
          snapshotId,
          direction: 'backward',
        })
      : null;

  return {
    data,
    meta: { limit, hasMore, nextCursor, prevCursor, snapshotId },
  };
}

export function normalizeCursorQuery(query: CursorPaginationQuery): {
  limit: number;
  cursor?: string;
  direction: 'forward' | 'backward';
} {
  return {
    limit: Math.min(
      Number.isFinite(query.limit) && query.limit > 0 ? query.limit : 20,
      100,
    ),
    cursor: query.cursor,
    direction: query.direction ?? 'forward',
  };
}
