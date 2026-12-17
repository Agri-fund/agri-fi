# Cursor-Based Pagination Guide

## Overview

Cursor-based pagination is designed for stable, deterministic traversal of large datasets that may change between page requests. Unlike offset-based pagination, cursor pagination is resilient to insertions, deletions, and updates.

## Key Concepts

### Cursor Semantics

A cursor is a base64url-encoded JSON object containing:

```typescript
{
  id: string;              // Unique stable identifier
  sortValue: unknown;      // Sort field value at cursor position
  snapshotId: string;      // Snapshot timestamp (ISO 8601)
  direction: 'forward' | 'backward'; // Traversal direction
}
```

### Snapshot Isolation

**All pages within a pagination session must use the same `snapshotId`.**

- The first page call generates a `snapshotId` (server timestamp)
- Subsequent pages receive this `snapshotId` via `nextCursor` or `prevCursor`
- The server **must** apply this `snapshotId` as a snapshot isolation point
- This ensures consistent ordering across page boundaries despite data mutations

### Mutation Safety

The cursor pagination implementation is resilient to:

- **Insertions**: New rows with timestamps between pages do not cause skips
- **Deletions**: Deleted rows do not cause repeated records on the next page
- **Updates**: Updated sortValues are handled via snapshot isolation
- **Concurrent changes**: Multiple clients paginating the same dataset independently

This is achieved via **composite key ordering**: `(sortField, id)`

## API Usage

### Request Parameters

```typescript
query: {
  cursor?: string;        // Cursor from previous page
  limit?: number;         // Page size (default: 20, max: 100)
  direction?: 'forward' | 'backward'; // Traversal direction (default: 'forward')
}
```

### Response Format

```typescript
{
  data: T[];              // Array of records
  meta: {
    limit: number;        // Page size used
    hasMore: boolean;     // True if more pages available
    nextCursor: string | null;  // Cursor for next page
    prevCursor: string | null;  // Cursor for previous page
    snapshotId: string;   // Snapshot timestamp for this session
  }
}
```

## Cursor Lifetime

### Valid Period

- A cursor is valid **indefinitely** within the lifetime of a pagination session
- A pagination session is defined by a `snapshotId`
- As long as the client uses the same `snapshotId`, results are deterministic

### Snapshot Window Duration

- **Recommended**: Document that snapshots are "live" at the moment of first request
- **Consistency guarantee**: Within a snapshot window, traversal is deterministic
- **Data consistency**: The server should not modify, delete, or update records visible in a snapshot during active traversal (application-dependent)

### When Cursors Expire

A cursor expires when:

1. The client does not send the original `snapshotId` on subsequent requests
2. The backend resets its snapshot isolation mechanism
3. The client explicitly starts a new pagination session (new `snapshotId`)

## Sorting Requirements

### Primary Sort Field

The cursor system supports any single sort field, but with constraints:

- **Field must be stable**: The sort field should not be frequently modified during pagination
- **Recommended fields**: `createdAt`, `id`, immutable timestamps
- **Avoid**: `updatedAt` (may cause re-ordering), computed fields

### Secondary Sort

**All cursors use composite ordering: `(sortField, id)`**

- Primary: The specified `sortField` (default: `createdAt`)
- Secondary: The unique `id` field (tiebreaker)

This ensures deterministic ordering even when multiple records share the same `sortField` value.

### Sort Direction

- `ASC`: Ascending order (oldest first)
- `DESC`: Descending order (newest first, default)

The sort direction applies to both primary and secondary sorts.

## Example Usage

### Paginating Forward

```typescript
// Page 1
const page1 = await GET /api/resources?limit=20
// Response:
{
  data: [/* 20 records */],
  meta: {
    limit: 20,
    hasMore: true,
    nextCursor: "eyJpZCI6IjEyMyIsInNvcnRWYWx1ZSI6IjIwMjQtMDEtMDFUMDA6MDA6MDAuMDAwWiIsInNuYXBzaG90SWQiOiIyMDI0LTAxLTAxVDEwOjAwOjAwLjAwMFoiLCJkaXJlY3Rpb24iOiJmb3J3YXJkIn0",
    prevCursor: null,
    snapshotId: "2024-01-01T10:00:00.000Z"
  }
}

// Page 2 - Use nextCursor from Page 1
const page2 = await GET /api/resources?limit=20&cursor=eyJpZCI6IjEyMyI...
// Response still has the same snapshotId
{
  data: [/* next 20 records */],
  meta: {
    limit: 20,
    hasMore: true,
    nextCursor: "eyJpZCI6IjIzNCIsIC4uLn0",
    prevCursor: "eyJpZCI6IjEyMyIsIC4uLn0",  // Can go back
    snapshotId: "2024-01-01T10:00:00.000Z"  // Same snapshot
  }
}
```

### Paginating Backward

```typescript
// From Page 2, go back using prevCursor
const page1Again = await GET /api/resources?limit=20&cursor=prevCursorFromPage2&direction=backward
// Results match original Page 1
```

### Bidirectional Traversal

Clients can navigate forward and backward within the same session:

```
Page 1 -> Page 2 -> Page 3
   ^
   |__ Can go back using prevCursor
```

## Implementation Details

### TypeORM Integration

```typescript
import { applyCursorPagination } from './cursor-pagination';

// In your service:
const result = await applyCursorPagination(
  queryBuilder,
  'alias',
  {
    limit: 20,
    cursor: request.query.cursor,
    sortField: 'createdAt',
    sortDir: 'DESC',
    snapshotId: request.query.snapshotId, // Pass through or generate
    direction: request.query.direction,
  }
);
```

### Query Condition

When a cursor is provided, the query applies:

```sql
(sortField > cursorValue)
  OR (sortField = cursorValue AND id > cursorId)
```

This composite condition ensures:

1. All rows after the cursor position are included
2. No duplicate rows at cursor boundaries
3. Deterministic ordering via secondary sort (id)

## Mutation Scenario Example

### Scenario: Insertion Between Pages

1. **Initial state**: Records with ids [1, 2, 3] created at [01-01, 01-02, 01-03]
2. **Page 1 fetched**: Returns record 3 (DESC order), cursor points to record 3
3. **New insertion**: Record 4 inserted with date 01-02-12:00 (between 2 and 3)
4. **Page 2 fetched**: Still returns record 2 (using snapshot ordering), no skip

### Scenario: Deletion Between Pages

1. **Initial state**: Records [1, 2, 3]
2. **Page 1 fetched**: Returns record 3, cursor points to record 3
3. **Record 2 deleted**: Now only [1, 3]
4. **Page 2 fetched**: Correctly skips the deleted record 2, returns record 1

## Best Practices

1. **Always use the same snapshot**: Pass `snapshotId` through the entire pagination session
2. **Store nextCursor**: Keep the cursor from each page to fetch the next
3. **Handle empty pages**: Check `hasMore` to know when to stop
4. **Document sort order**: Inform clients which field is being sorted
5. **Test mutation scenarios**: Include insertions, deletions, and updates in tests
6. **Cache snapshot window**: Consider caching the snapshot state to avoid reloading

## Troubleshooting

### "Records are skipped on page 2"

- **Cause**: Different `snapshotId` used or new records inserted between pages
- **Solution**: Ensure same `snapshotId` is used for all pages in a session

### "Records repeat across pages"

- **Cause**: Cursor is from a different sort order or direction changed
- **Solution**: Do not change `sortField` or `sortDir` mid-session

### "Cursor becomes invalid"

- **Cause**: Cursor expired or malformed
- **Solution**: Regenerate pagination from page 1 with a new session

## API Endpoints Using Cursor Pagination

Document any endpoints using cursor pagination below:

- `GET /api/resources` - Paginated resource listing
- `GET /api/resources/{id}/comments` - Paginated comments
- _(Update with actual endpoints)_

## References

- [Cursor-Based Pagination (Relay GraphQL)](#)
- [Keyset Pagination (Database Optimization)](#)
- [Practical Pagination Using Cursors](#)
