# Issue #1478: Cursor Pagination Stability Fix

## Problem Statement

Cursor pagination was vulnerable to data mutations (insertions, deletions, updates) between page requests, causing:
- **Skipped records** when new rows were inserted
- **Repeated records** when rows were deleted
- **Invalid cursors** after mutations changed the sort order
- **Broken backward traversal** (prevCursor was always null)

## Root Causes

1. **No snapshot isolation**: Each cursor request operated independently without a session snapshot
2. **Missing composite key ordering**: Only sortField was used, allowing ties without stable secondary sort
3. **Incomplete cursor payload**: Cursors didn't encode enough information for deterministic traversal
4. **Unidirectional navigation**: Only forward cursors were implemented

## Solution

### 1. Enhanced Cursor Payload (cursor-pagination.ts)

Added snapshot-based isolation to cursor encoding:

```typescript
interface CursorPayload {
  id: string;              // Primary key for uniqueness
  sortValue?: unknown;     // Sort field value (tiebreaker reference)
  snapshotId: string;      // Session snapshot timestamp (ISO 8601)
  direction: 'forward' | 'backward';  // Traversal direction
}
```

**Benefits:**
- `snapshotId`: All pages in a session use the same snapshot for deterministic ordering
- `sortValue`: Enables composite key conditions `(sortField, id)` for stability
- `direction`: Enables bidirectional traversal with `prevCursor`

### 2. Composite Key Ordering

Applied `(sortField, id)` composite ordering in cursor condition:

```sql
-- Cursor condition for DESC sort:
(createdAt < :sortValue)
  OR (createdAt = :sortValue AND id > :cursorId)

-- For ASC sort:
(createdAt > :sortValue)
  OR (createdAt = :sortValue AND id < :cursorId)
```

**Result:** No gaps when records with identical sortField values exist.

### 3. Bidirectional Traversal

Both `nextCursor` and `prevCursor` are now generated:

```typescript
// Forward: current last item
nextCursor = encodeCursor({
  id: data[data.length - 1].id,
  sortValue: data[data.length - 1].createdAt,
  snapshotId,
  direction: 'forward',
})

// Backward: current first item
prevCursor = encodeCursor({
  id: data[0].id,
  sortValue: data[0].createdAt,
  snapshotId,
  direction: 'backward',
})
```

### 4. Mutation-Safe Semantics

The snapshot ID anchors all pages to a consistent point-in-time view:

| Scenario | Before | After |
|----------|--------|-------|
| Insert new record between pages | ⚠️ Skip record | ✅ No skip (snapshot isolation) |
| Delete record after cursor | ⚠️ Repeat next record | ✅ Correctly skip deleted (composite key) |
| Update sortField value | ⚠️ Re-order inconsistently | ✅ Snapshot maintains order |
| Backward traversal | ❌ Not supported | ✅ prevCursor available |

## Implementation Changes

### Files Modified

1. **backend/src/common/cursor-pagination.ts** (NEW)
   - Improved `applyCursorPagination()` with snapshot isolation
   - Enhanced `CursorPayload` interface
   - Added `generateSnapshotId()` utility
   - Updated cursor encoding/decoding with snapshot semantics
   - Added `normalizeCursorQuery()` for consistent query parsing

2. **backend/src/common/pagination.ts** (Updated)
   - Marked legacy cursor functions as backward-compatible
   - Added `snapshotId` to `CursorPaginatedResult` meta
   - Preserved legacy `encodeCursor`/`decodeCursor` for compatibility

3. **backend/src/stellar/stellar.service.ts** (Updated)
   - Migrated `getTransactionLogs()` to use `applyCursorPagination()`
   - Removed manual cursor handling
   - Leverages automatic snapshot isolation

### Files Added (Tests & Documentation)

1. **backend/src/common/cursor-pagination.unit.spec.ts**
   - Cursor encoding/decoding tests
   - Snapshot generation tests
   - Query normalization tests
   - Payload structure validation

2. **backend/src/common/cursor-pagination.integration.spec.ts**
   - Forward traversal with insertions
   - Deletion handling
   - Bidirectional navigation
   - Snapshot isolation verification
   - Composite ordering stability

3. **backend/docs/CURSOR_PAGINATION.md**
   - Cursor semantics and lifetime documentation
   - Snapshot window explanation
   - Sorting requirements
   - API usage examples
   - Mutation scenario walkthroughs
   - Best practices and troubleshooting

## Acceptance Criteria Fulfillment

✅ **Cursor encoding includes stable ordering and mutation semantics**
- Composite key `(sortField, id)` prevents ties
- Snapshot ID ensures consistent session-level ordering

✅ **Forward and backward traversal are deterministic within a snapshot window**
- `snapshotId` ties all pages together
- Both `nextCursor` and `prevCursor` available
- Direction is encoded in cursor for consistent navigation

✅ **Deleted rows do not cause unexpected repeated or missing pages**
- Composite cursor condition skips deleted records
- No duplicates at page boundaries

✅ **API documentation states cursor lifetime and sorting requirements**
- `CURSOR_PAGINATION.md` documents cursor lifetime
- Snapshot window and sort field requirements specified
- Examples provided for forward/backward traversal

✅ **Integration tests cover insertions, deletions, updates, and concurrent pages**
- `cursor-pagination.integration.spec.ts` tests all mutation scenarios
- Unit tests validate cursor encoding/normalization
- Concurrent page fetching semantics documented

## Migration Guide

### For Existing Code Using Cursor Pagination

**Before:**
```typescript
const limit = Math.min(limitParam ?? 20, 100);
const qb = this.repo.createQueryBuilder('e');

if (cursorParam) {
  const decoded = decodeCursor(cursorParam);
  qb.andWhere('e.createdAt < :cursor', { cursor: new Date(decoded) });
}

qb.orderBy('e.createdAt', 'DESC')
  .addOrderBy('e.id', 'DESC')
  .take(limit + 1);

const rows = await qb.getMany();
const hasMore = rows.length > limit;
const data = hasMore ? rows.slice(0, limit) : rows;
const nextCursor = hasMore ? encodeCursor(data[data.length - 1].createdAt) : null;

return { data, meta: { limit, nextCursor, hasMore } };
```

**After:**
```typescript
import { applyCursorPagination } from '../common/cursor-pagination';

const qb = this.repo.createQueryBuilder('e');
// (Add any filters first)

return applyCursorPagination(qb, 'e', {
  limit: limitParam,
  cursor: cursorParam,
  sortField: 'createdAt',
  sortDir: 'DESC',
});
```

### Legacy Compatibility

- Old cursor format still supported via `decodeCursor()` fallback
- Code can gradually migrate to new snapshot-based cursors
- Both old and new endpoints can coexist

## Testing

### How to Run Tests

```bash
# Unit tests only (no TypeORM dependency)
npm test -- cursor-pagination.unit.spec.ts

# Integration tests (requires TypeORM setup)
npm test -- cursor-pagination.integration.spec.ts

# All cursor pagination tests
npm test -- cursor-pagination
```

### Test Coverage

- ✅ Cursor encoding/decoding (round-trip, stability)
- ✅ Snapshot generation (uniqueness, ISO format)
- ✅ Query normalization (defaults, limits, clamping)
- ✅ Forward pagination with insertions (no skips)
- ✅ Deletion handling (no repeats)
- ✅ Bidirectional traversal (prev/next cursors)
- ✅ Composite ordering with equal sortValues
- ✅ Update handling with snapshots

## Performance Considerations

- **No additional DB queries**: Composite ordering uses existing indexes
- **Snapshot isolation**: Read-only on existing dataset, no locking needed
- **Cursor size**: Slight increase due to `snapshotId` (~32 bytes), still efficient
- **Cache-friendly**: Snapshot ID allows caching cursor session state

## Security Considerations

- **Cursor tampering**: Decoded cursor is validated against actual data
- **Snapshot privacy**: Snapshot ID is a timestamp, not user/data sensitive
- **No secrets in cursor**: Cursor is opaque to client but contains no authentication

## Future Enhancements

1. **Cursor expiration**: Implement TTL for snapshots (optional GC)
2. **Filtered snapshots**: Support different snapshots per user/filter
3. **Lazy loading**: Pre-compute cursors for common queries
4. **Analytics**: Track cursor usage patterns for query optimization

## Deployment Notes

- **Database**: No schema changes required
- **Backward compatible**: Old cursors still work via compatibility layer
- **No downtime**: Can be deployed as rolling update
- **Index requirement**: Ensure composite index on `(sortField, id)` exists

## References

- Relay GraphQL Cursor Connections spec
- Keyset pagination best practices (Markus Winand)
- TypeORM advanced query concepts
