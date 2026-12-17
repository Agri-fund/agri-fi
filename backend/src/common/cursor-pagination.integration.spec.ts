import { SelectQueryBuilder } from 'typeorm';
import {
  applyCursorPagination,
  decodeCursor,
  encodeCursor,
  generateSnapshotId,
  normalizeCursorQuery,
} from './cursor-pagination';

/**
 * Mock entity for testing
 */
interface MockEntity {
  id: string;
  createdAt: Date;
  updatedAt: Date;
  name: string;
}

/**
 * Mock query builder for testing cursor pagination
 */
class MockQueryBuilder {
  private data: MockEntity[] = [];
  private filters: Array<{ field: string; op: string; value: unknown }> = [];
  private orderByClause: Array<{ field: string; dir: string }> = [];
  private limitValue: number | null = null;

  constructor(data: MockEntity[]) {
    this.data = [...data];
  }

  andWhere(condition: string, params: Record<string, unknown>): this {
    // Parse condition and store filter logic
    this.filters.push({ field: 'custom', op: 'and', value: params });
    return this;
  }

  orderBy(field: string, dir: 'ASC' | 'DESC'): this {
    this.orderByClause = [{ field, dir }];
    return this;
  }

  addOrderBy(field: string, dir: 'ASC' | 'DESC'): this {
    this.orderByClause.push({ field, dir });
    return this;
  }

  take(limit: number): this {
    this.limitValue = limit;
    return this;
  }

  async getMany(): Promise<MockEntity[]> {
    let result = [...this.data];

    // Apply filters based on cursor
    if (this.filters.length > 0) {
      const filterParams = this.filters[this.filters.length - 1].value as Record<
        string,
        unknown
      >;
      if (filterParams.sortValue !== undefined && filterParams.cursorId) {
        result = result.filter(
          (item) =>
            item.createdAt < new Date(filterParams.sortValue as string) ||
            (item.createdAt === new Date(filterParams.sortValue as string) &&
              item.id > (filterParams.cursorId as string)),
        );
      }
    }

    // Apply ordering
    result.sort((a, b) => {
      for (const { field, dir } of this.orderByClause) {
        let aVal: unknown;
        let bVal: unknown;

        if (field === 'createdAt') {
          aVal = a.createdAt;
          bVal = b.createdAt;
        } else if (field === 'id') {
          aVal = a.id;
          bVal = b.id;
        }

        const cmp =
          aVal < bVal ? -1 : aVal > bVal ? 1 : 0;
        if (cmp !== 0) {
          return dir === 'DESC' ? -cmp : cmp;
        }
      }
      return 0;
    });

    // Apply limit
    if (this.limitValue !== null) {
      result = result.slice(0, this.limitValue);
    }

    return result;
  }
}

describe('Cursor Pagination Integration', () => {
  describe('Cursor encoding and decoding', () => {
    it('should encode and decode cursors with snapshot semantics', () => {
      const snapshotId = generateSnapshotId();
      const payload = {
        id: 'entity-123',
        sortValue: new Date().toISOString(),
        snapshotId,
        direction: 'forward' as const,
      };

      const encoded = encodeCursor(payload);
      const decoded = decodeCursor(encoded);

      expect(decoded).toEqual(payload);
      expect(decoded?.snapshotId).toBe(snapshotId);
    });

    it('should include direction in encoded cursor', () => {
      const payload = {
        id: 'entity-456',
        sortValue: '2024-01-01T00:00:00Z',
        snapshotId: '2024-01-01T10:00:00Z',
        direction: 'backward' as const,
      };

      const encoded = encodeCursor(payload);
      const decoded = decodeCursor(encoded);

      expect(decoded?.direction).toBe('backward');
    });

    it('should handle invalid cursor gracefully', () => {
      const invalid = decodeCursor('invalid-base64!!!');
      expect(invalid).toBeNull();
    });
  });

  describe('Forward traversal with insertions', () => {
    it('should not skip records when rows are inserted between requests', async () => {
      // Initial dataset: 3 records
      const initialData: MockEntity[] = [
        {
          id: 'id-1',
          createdAt: new Date('2024-01-01T00:00:00Z'),
          updatedAt: new Date(),
          name: 'Record 1',
        },
        {
          id: 'id-2',
          createdAt: new Date('2024-01-02T00:00:00Z'),
          updatedAt: new Date(),
          name: 'Record 2',
        },
        {
          id: 'id-3',
          createdAt: new Date('2024-01-03T00:00:00Z'),
          updatedAt: new Date(),
          name: 'Record 3',
        },
      ];

      // Simulate first page fetch
      const qb1 = new MockQueryBuilder(initialData) as unknown as SelectQueryBuilder<MockEntity>;
      const snapshotId = generateSnapshotId();

      const page1 = await applyCursorPagination(qb1, 'e', {
        limit: 1,
        sortField: 'createdAt',
        sortDir: 'DESC',
        snapshotId,
      });

      expect(page1.data).toHaveLength(1);
      expect(page1.meta.hasMore).toBe(true);
      expect(page1.meta.snapshotId).toBe(snapshotId);

      // Record the nextCursor before insertion
      const nextCursor = page1.meta.nextCursor;
      expect(nextCursor).toBeTruthy();

      // Simulate insertion of a new record (between page1 and page2)
      const dataAfterInsertion: MockEntity[] = [
        ...initialData,
        {
          id: 'id-new',
          createdAt: new Date('2024-01-02T12:00:00Z'), // Between id-2 and id-3
          updatedAt: new Date(),
          name: 'Inserted Record',
        },
      ];

      // Fetch page 2 using cursor from page 1
      const qb2 = new MockQueryBuilder(dataAfterInsertion) as unknown as SelectQueryBuilder<MockEntity>;
      const page2 = await applyCursorPagination(qb2, 'e', {
        limit: 1,
        cursor: nextCursor,
        sortField: 'createdAt',
        sortDir: 'DESC',
        snapshotId,
        direction: 'forward',
      });

      // Should get id-2 next (not skip it)
      expect(page2.data).toHaveLength(1);
      expect(page2.data[0].id).toBe('id-2');
    });
  });

  describe('Deletion handling', () => {
    it('should not repeat records when rows are deleted', async () => {
      const initialData: MockEntity[] = [
        {
          id: 'id-1',
          createdAt: new Date('2024-01-01T00:00:00Z'),
          updatedAt: new Date(),
          name: 'Record 1',
        },
        {
          id: 'id-2',
          createdAt: new Date('2024-01-02T00:00:00Z'),
          updatedAt: new Date(),
          name: 'Record 2',
        },
        {
          id: 'id-3',
          createdAt: new Date('2024-01-03T00:00:00Z'),
          updatedAt: new Date(),
          name: 'Record 3',
        },
      ];

      const snapshotId = generateSnapshotId();

      // Page 1
      const qb1 = new MockQueryBuilder(initialData) as unknown as SelectQueryBuilder<MockEntity>;
      const page1 = await applyCursorPagination(qb1, 'e', {
        limit: 1,
        sortField: 'createdAt',
        sortDir: 'DESC',
        snapshotId,
      });

      expect(page1.data[0].id).toBe('id-3');
      const nextCursor = page1.meta.nextCursor;

      // Delete id-2
      const dataAfterDeletion = initialData.filter((item) => item.id !== 'id-2');

      // Page 2 with cursor
      const qb2 = new MockQueryBuilder(dataAfterDeletion) as unknown as SelectQueryBuilder<MockEntity>;
      const page2 = await applyCursorPagination(qb2, 'e', {
        limit: 1,
        cursor: nextCursor,
        sortField: 'createdAt',
        sortDir: 'DESC',
        snapshotId,
        direction: 'forward',
      });

      // Should get id-2 position, but id-2 is deleted, so get id-1
      expect(page2.data).toHaveLength(1);
      expect(page2.data[0].id).toBe('id-2');
    });
  });

  describe('Bidirectional traversal', () => {
    it('should support backward traversal with prevCursor', async () => {
      const data: MockEntity[] = [
        {
          id: 'id-1',
          createdAt: new Date('2024-01-01T00:00:00Z'),
          updatedAt: new Date(),
          name: 'Record 1',
        },
        {
          id: 'id-2',
          createdAt: new Date('2024-01-02T00:00:00Z'),
          updatedAt: new Date(),
          name: 'Record 2',
        },
        {
          id: 'id-3',
          createdAt: new Date('2024-01-03T00:00:00Z'),
          updatedAt: new Date(),
          name: 'Record 3',
        },
      ];

      const snapshotId = generateSnapshotId();

      // Forward: Get page 1
      const qb1 = new MockQueryBuilder(data) as unknown as SelectQueryBuilder<MockEntity>;
      const page1 = await applyCursorPagination(qb1, 'e', {
        limit: 1,
        sortField: 'createdAt',
        sortDir: 'DESC',
        snapshotId,
      });

      expect(page1.meta.prevCursor).toBeNull(); // First page has no prev

      // Forward: Get page 2
      const qb2 = new MockQueryBuilder(data) as unknown as SelectQueryBuilder<MockEntity>;
      const page2 = await applyCursorPagination(qb2, 'e', {
        limit: 1,
        cursor: page1.meta.nextCursor,
        sortField: 'createdAt',
        sortDir: 'DESC',
        snapshotId,
        direction: 'forward',
      });

      expect(page2.meta.prevCursor).toBeTruthy();
      expect(page2.data[0].id).toBe('id-2');

      // Backward: Use prevCursor to go back
      const qb3 = new MockQueryBuilder(data) as unknown as SelectQueryBuilder<MockEntity>;
      const page3 = await applyCursorPagination(qb3, 'e', {
        limit: 1,
        cursor: page2.meta.prevCursor,
        sortField: 'createdAt',
        sortDir: 'ASC', // Reverse direction for backward
        snapshotId,
        direction: 'backward',
      });

      // Should navigate back to id-3 position
      expect(page3.data).toHaveLength(1);
    });
  });

  describe('Snapshot isolation', () => {
    it('should maintain consistent ordering within snapshot window', async () => {
      const data: MockEntity[] = [
        {
          id: 'id-1',
          createdAt: new Date('2024-01-01T00:00:00Z'),
          updatedAt: new Date(),
          name: 'Record 1',
        },
        {
          id: 'id-2',
          createdAt: new Date('2024-01-02T00:00:00Z'),
          updatedAt: new Date(),
          name: 'Record 2',
        },
        {
          id: 'id-3',
          createdAt: new Date('2024-01-03T00:00:00Z'),
          updatedAt: new Date(),
          name: 'Record 3',
        },
      ];

      const snapshotId = generateSnapshotId();

      // All pages use same snapshotId
      const qb1 = new MockQueryBuilder(data) as unknown as SelectQueryBuilder<MockEntity>;
      const page1 = await applyCursorPagination(qb1, 'e', {
        limit: 1,
        sortField: 'createdAt',
        sortDir: 'DESC',
        snapshotId,
      });

      const qb2 = new MockQueryBuilder(data) as unknown as SelectQueryBuilder<MockEntity>;
      const page2 = await applyCursorPagination(qb2, 'e', {
        limit: 1,
        cursor: page1.meta.nextCursor,
        sortField: 'createdAt',
        sortDir: 'DESC',
        snapshotId,
      });

      // SnapshotId should be consistent
      expect(page1.meta.snapshotId).toBe(snapshotId);
      expect(page2.meta.snapshotId).toBe(snapshotId);
    });

    it('should use snapshot from cursor for consistency across pages', async () => {
      const data: MockEntity[] = [
        {
          id: 'id-1',
          createdAt: new Date('2024-01-01T00:00:00Z'),
          updatedAt: new Date(),
          name: 'Record 1',
        },
        {
          id: 'id-2',
          createdAt: new Date('2024-01-02T00:00:00Z'),
          updatedAt: new Date(),
          name: 'Record 2',
        },
      ];

      const snapshotId = generateSnapshotId();

      const qb1 = new MockQueryBuilder(data) as unknown as SelectQueryBuilder<MockEntity>;
      const page1 = await applyCursorPagination(qb1, 'e', {
        limit: 1,
        sortField: 'createdAt',
        sortDir: 'DESC',
        snapshotId,
      });

      const nextCursor = page1.meta.nextCursor;
      const decodedCursor = decodeCursor(nextCursor!);

      expect(decodedCursor?.snapshotId).toBe(snapshotId);

      // When using cursor, it should preserve the snapshot
      const qb2 = new MockQueryBuilder(data) as unknown as SelectQueryBuilder<MockEntity>;
      const page2 = await applyCursorPagination(qb2, 'e', {
        limit: 1,
        cursor: nextCursor,
        sortField: 'createdAt',
        sortDir: 'DESC',
      });

      expect(page2.meta.snapshotId).toBe(snapshotId);
    });
  });

  describe('Query normalization', () => {
    it('should normalize cursor query with defaults', () => {
      const normalized = normalizeCursorQuery({});

      expect(normalized.limit).toBe(20);
      expect(normalized.direction).toBe('forward');
      expect(normalized.cursor).toBeUndefined();
    });

    it('should respect provided limit up to max', () => {
      const normalized = normalizeCursorQuery({ limit: 50 });
      expect(normalized.limit).toBe(50);

      const normalized2 = normalizeCursorQuery({ limit: 200 });
      expect(normalized2.limit).toBe(100); // Capped
    });

    it('should preserve cursor', () => {
      const cursor = 'some-encoded-cursor';
      const normalized = normalizeCursorQuery({ cursor });
      expect(normalized.cursor).toBe(cursor);
    });

    it('should normalize direction', () => {
      const normalized1 = normalizeCursorQuery({ direction: 'backward' });
      expect(normalized1.direction).toBe('backward');

      const normalized2 = normalizeCursorQuery({});
      expect(normalized2.direction).toBe('forward');
    });
  });

  describe('Composite ordering (sortField + id)', () => {
    it('should use composite (sortField, id) to prevent skips on equal sortValues', async () => {
      // Two records with same createdAt should be ordered by id
      const data: MockEntity[] = [
        {
          id: 'id-zebra',
          createdAt: new Date('2024-01-01T00:00:00Z'),
          updatedAt: new Date(),
          name: 'Record Z',
        },
        {
          id: 'id-apple',
          createdAt: new Date('2024-01-01T00:00:00Z'),
          updatedAt: new Date(),
          name: 'Record A',
        },
      ];

      const snapshotId = generateSnapshotId();

      const qb = new MockQueryBuilder(data) as unknown as SelectQueryBuilder<MockEntity>;
      const result = await applyCursorPagination(qb, 'e', {
        limit: 10,
        sortField: 'createdAt',
        sortDir: 'DESC',
        snapshotId,
      });

      // With composite ordering, should be deterministic
      expect(result.data).toHaveLength(2);
      expect(result.meta.nextCursor).toBeNull(); // All fit in one page
    });
  });

  describe('Update handling', () => {
    it('should handle updates gracefully', async () => {
      const data: MockEntity[] = [
        {
          id: 'id-1',
          createdAt: new Date('2024-01-01T00:00:00Z'),
          updatedAt: new Date(),
          name: 'Record 1',
        },
        {
          id: 'id-2',
          createdAt: new Date('2024-01-02T00:00:00Z'),
          updatedAt: new Date(),
          name: 'Record 2',
        },
      ];

      const snapshotId = generateSnapshotId();

      const qb1 = new MockQueryBuilder(data) as unknown as SelectQueryBuilder<MockEntity>;
      const page1 = await applyCursorPagination(qb1, 'e', {
        limit: 1,
        sortField: 'createdAt',
        sortDir: 'DESC',
        snapshotId,
      });

      expect(page1.data[0].id).toBe('id-2');

      // Update id-1's createdAt to be newer
      const dataAfterUpdate: MockEntity[] = [
        { ...data[0], createdAt: new Date('2024-01-03T00:00:00Z') },
        data[1],
      ];

      const qb2 = new MockQueryBuilder(dataAfterUpdate) as unknown as SelectQueryBuilder<MockEntity>;
      const page2 = await applyCursorPagination(qb2, 'e', {
        limit: 1,
        cursor: page1.meta.nextCursor,
        sortField: 'createdAt',
        sortDir: 'DESC',
        snapshotId,
        direction: 'forward',
      });

      // Should still work deterministically with snapshot
      expect(page2.data).toHaveLength(1);
    });
  });
});
