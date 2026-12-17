import {
  encodeCursor,
  decodeCursor,
  generateSnapshotId,
  normalizeCursorQuery,
} from './cursor-pagination';

/**
 * Unit tests for cursor encoding/decoding and normalization
 */
describe('Cursor Pagination - Unit Tests', () => {
  describe('Cursor encoding and decoding', () => {
    it('should encode and decode a cursor payload', () => {
      const snapshotId = generateSnapshotId();
      const payload = {
        id: 'entity-123',
        sortValue: '2024-01-01T00:00:00.000Z',
        snapshotId,
        direction: 'forward' as const,
      };

      const encoded = encodeCursor(payload);
      const decoded = decodeCursor(encoded);

      expect(decoded).toEqual(payload);
    });

    it('should handle numeric sortValue', () => {
      const snapshotId = generateSnapshotId();
      const payload = {
        id: 'id-456',
        sortValue: 1704067200000,
        snapshotId,
        direction: 'backward' as const,
      };

      const encoded = encodeCursor(payload);
      const decoded = decodeCursor(encoded);

      expect(decoded?.sortValue).toBe(1704067200000);
    });

    it('should return null for invalid cursor', () => {
      const invalid = decodeCursor('!!!invalid-base64!!!');
      expect(invalid).toBeNull();
    });

    it('should return null for malformed JSON in cursor', () => {
      const malformed = Buffer.from('{ invalid json }').toString('base64url');
      const decoded = decodeCursor(malformed);
      expect(decoded).toBeNull();
    });

    it('should preserve direction in encoded/decoded cursor', () => {
      const snapshotId = generateSnapshotId();
      const payloadForward = {
        id: 'id-1',
        sortValue: '2024-01-01T00:00:00Z',
        snapshotId,
        direction: 'forward' as const,
      };

      const encodedForward = encodeCursor(payloadForward);
      const decodedForward = decodeCursor(encodedForward);
      expect(decodedForward?.direction).toBe('forward');

      const payloadBackward = {
        id: 'id-2',
        sortValue: '2024-01-02T00:00:00Z',
        snapshotId,
        direction: 'backward' as const,
      };

      const encodedBackward = encodeCursor(payloadBackward);
      const decodedBackward = decodeCursor(encodedBackward);
      expect(decodedBackward?.direction).toBe('backward');
    });
  });

  describe('Snapshot generation', () => {
    it('should generate valid ISO 8601 snapshot ID', () => {
      const snapshotId = generateSnapshotId();
      const date = new Date(snapshotId);
      expect(date).not.toBeNaN();
      expect(snapshotId).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });

    it('should generate different snapshot IDs on successive calls', async () => {
      const snap1 = generateSnapshotId();
      await new Promise((resolve) => setTimeout(resolve, 10));
      const snap2 = generateSnapshotId();
      expect(snap1).not.toBe(snap2);
    });
  });

  describe('Query normalization', () => {
    it('should normalize empty query with defaults', () => {
      const normalized = normalizeCursorQuery({});

      expect(normalized).toEqual({
        limit: 20,
        cursor: undefined,
        direction: 'forward',
      });
    });

    it('should respect provided limit up to max', () => {
      const normalized50 = normalizeCursorQuery({ limit: 50 });
      expect(normalized50.limit).toBe(50);

      const normalized100 = normalizeCursorQuery({ limit: 100 });
      expect(normalized100.limit).toBe(100);

      const normalized200 = normalizeCursorQuery({ limit: 200 });
      expect(normalized200.limit).toBe(100); // Capped at 100
    });

    it('should use default limit for invalid values', () => {
      const normalized0 = normalizeCursorQuery({ limit: 0 });
      expect(normalized0.limit).toBe(20);

      const normalizedNegative = normalizeCursorQuery({ limit: -1 });
      expect(normalizedNegative.limit).toBe(20);

      const normalizedNaN = normalizeCursorQuery({
        limit: NaN,
      });
      expect(normalizedNaN.limit).toBe(20);
    });

    it('should preserve cursor', () => {
      const cursor = 'base64encodedcursor==';
      const normalized = normalizeCursorQuery({ cursor });
      expect(normalized.cursor).toBe(cursor);
    });

    it('should normalize direction', () => {
      const normalizedForward = normalizeCursorQuery({ direction: 'forward' });
      expect(normalizedForward.direction).toBe('forward');

      const normalizedBackward = normalizeCursorQuery({
        direction: 'backward',
      });
      expect(normalizedBackward.direction).toBe('backward');

      const normalizedDefault = normalizeCursorQuery({});
      expect(normalizedDefault.direction).toBe('forward');
    });

    it('should handle combined params', () => {
      const cursor = 'encoded-cursor';
      const normalized = normalizeCursorQuery({
        limit: 30,
        cursor,
        direction: 'backward',
      });

      expect(normalized).toEqual({
        limit: 30,
        cursor,
        direction: 'backward',
      });
    });
  });

  describe('Cursor payload structure', () => {
    it('should encode payload with all required fields', () => {
      const snapshotId = generateSnapshotId();
      const payload = {
        id: 'entity-789',
        sortValue: '2024-02-15T10:30:00Z',
        snapshotId,
        direction: 'forward' as const,
      };

      const encoded = encodeCursor(payload);
      const decoded = decodeCursor(encoded);

      expect(decoded).toBeDefined();
      expect(decoded?.id).toBe('entity-789');
      expect(decoded?.sortValue).toBe('2024-02-15T10:30:00Z');
      expect(decoded?.snapshotId).toBe(snapshotId);
      expect(decoded?.direction).toBe('forward');
    });

    it('should encode payload without sortValue', () => {
      const snapshotId = generateSnapshotId();
      const payload = {
        id: 'entity-no-sort',
        snapshotId,
        direction: 'forward' as const,
      };

      const encoded = encodeCursor(payload);
      const decoded = decodeCursor(encoded);

      expect(decoded?.id).toBe('entity-no-sort');
      expect(decoded?.sortValue).toBeUndefined();
    });
  });

  describe('Cursor stability', () => {
    it('should produce consistent encoding for same payload', () => {
      const payload = {
        id: 'stable-id',
        sortValue: '2024-01-01T00:00:00Z',
        snapshotId: '2024-01-01T10:00:00Z',
        direction: 'forward' as const,
      };

      const encoded1 = encodeCursor(payload);
      const encoded2 = encodeCursor(payload);

      expect(encoded1).toBe(encoded2);
    });

    it('should round-trip correctly through encode-decode-encode', () => {
      const snapshotId = generateSnapshotId();
      const payload = {
        id: 'roundtrip-id',
        sortValue: 42,
        snapshotId,
        direction: 'backward' as const,
      };

      const encoded1 = encodeCursor(payload);
      const decoded = decodeCursor(encoded1);
      const encoded2 = encodeCursor(decoded!);

      expect(encoded1).toBe(encoded2);
    });
  });
});
