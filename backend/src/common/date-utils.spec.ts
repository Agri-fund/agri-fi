import {
  getDateOnlyString,
  dateOnlyToUtcStartOfDay,
  dateOnlyToUtcEndOfDay,
  daysUntilDateOnly,
  isOnOrBeforeDateOnly,
  isAfterDateOnly,
} from './date-utils';

describe('DateUtils — timezone-aware date-only handling', () => {
  describe('getDateOnlyString', () => {
    it('extracts YYYY-MM-DD from a Date object', () => {
      const date = new Date('2026-06-15T14:30:00Z');
      expect(getDateOnlyString(date)).toBe('2026-06-15');
    });

    it('extracts YYYY-MM-DD from an ISO string', () => {
      expect(getDateOnlyString('2026-06-15T14:30:00Z')).toBe('2026-06-15');
    });

    it('handles YYYY-MM-DD input', () => {
      expect(getDateOnlyString('2026-06-15')).toBe('2026-06-15');
    });

    it('returns today\'s date for null/undefined', () => {
      const today = new Date().toISOString().split('T')[0];
      expect(getDateOnlyString(null)).toBe(today);
      expect(getDateOnlyString(undefined)).toBe(today);
    });
  });

  describe('dateOnlyToUtcStartOfDay', () => {
    it('converts to 00:00:00.000 UTC', () => {
      const result = dateOnlyToUtcStartOfDay('2026-06-15');
      expect(result.toISOString()).toBe('2026-06-15T00:00:00.000Z');
    });

    it('handles end-of-year dates', () => {
      const result = dateOnlyToUtcStartOfDay('2026-12-31');
      expect(result.toISOString()).toBe('2026-12-31T00:00:00.000Z');
    });

    it('handles start-of-year dates', () => {
      const result = dateOnlyToUtcStartOfDay('2026-01-01');
      expect(result.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    });

    it('handles leap year Feb 29', () => {
      const result = dateOnlyToUtcStartOfDay('2024-02-29');
      expect(result.toISOString()).toBe('2024-02-29T00:00:00.000Z');
    });
  });

  describe('dateOnlyToUtcEndOfDay', () => {
    it('converts to 23:59:59.999 UTC', () => {
      const result = dateOnlyToUtcEndOfDay('2026-06-15');
      expect(result.toISOString()).toBe('2026-06-15T23:59:59.999Z');
    });

    it('handles end-of-year dates', () => {
      const result = dateOnlyToUtcEndOfDay('2026-12-31');
      expect(result.toISOString()).toBe('2026-12-31T23:59:59.999Z');
    });

    it('transitions correctly to next day at midnight UTC', () => {
      const endOfDay = dateOnlyToUtcEndOfDay('2026-06-15');
      const nextDayStart = dateOnlyToUtcStartOfDay('2026-06-16');
      expect(nextDayStart.getTime()).toBe(endOfDay.getTime() + 1);
    });
  });

  describe('daysUntilDateOnly', () => {
    it('returns 0 for today', () => {
      const today = new Date().toISOString().split('T')[0];
      const days = daysUntilDateOnly(today);
      expect(days).toBeLessThanOrEqual(0);
      expect(days).toBeGreaterThanOrEqual(-1);
    });

    it('returns positive days for future dates', () => {
      // Add 10 days to today
      const futureDate = new Date();
      futureDate.setDate(futureDate.getDate() + 10);
      const futureDateStr = futureDate.toISOString().split('T')[0];
      
      const days = daysUntilDateOnly(futureDateStr);
      expect(days).toBeGreaterThan(8);
      expect(days).toBeLessThanOrEqual(10);
    });

    it('returns negative days for past dates', () => {
      const pastDate = new Date();
      pastDate.setDate(pastDate.getDate() - 5);
      const pastDateStr = pastDate.toISOString().split('T')[0];
      
      const days = daysUntilDateOnly(pastDateStr);
      expect(days).toBeLessThan(-3);
      expect(days).toBeGreaterThanOrEqual(-5);
    });
  });

  describe('isOnOrBeforeDateOnly', () => {
    it('returns true for timestamp on the same day', () => {
      const timestamp = new Date('2026-06-15T12:00:00Z');
      expect(isOnOrBeforeDateOnly(timestamp, '2026-06-15')).toBe(true);
    });

    it('returns true for timestamp at end of day', () => {
      const timestamp = new Date('2026-06-15T23:59:59.999Z');
      expect(isOnOrBeforeDateOnly(timestamp, '2026-06-15')).toBe(true);
    });

    it('returns true for timestamp at start of day', () => {
      const timestamp = new Date('2026-06-15T00:00:00.000Z');
      expect(isOnOrBeforeDateOnly(timestamp, '2026-06-15')).toBe(true);
    });

    it('returns true for timestamp before the date', () => {
      const timestamp = new Date('2026-06-14T23:59:59Z');
      expect(isOnOrBeforeDateOnly(timestamp, '2026-06-15')).toBe(true);
    });

    it('returns false for timestamp after end of day', () => {
      const timestamp = new Date('2026-06-16T00:00:00Z');
      expect(isOnOrBeforeDateOnly(timestamp, '2026-06-15')).toBe(false);
    });

    it('returns false for timestamp just after end of day', () => {
      const timestamp = new Date('2026-06-15T23:59:59.999Z');
      timestamp.setMilliseconds(timestamp.getMilliseconds() + 1);
      expect(isOnOrBeforeDateOnly(timestamp, '2026-06-15')).toBe(false);
    });
  });

  describe('isAfterDateOnly', () => {
    it('returns true for timestamp after end of day', () => {
      const timestamp = new Date('2026-06-16T00:00:00Z');
      expect(isAfterDateOnly(timestamp, '2026-06-15')).toBe(true);
    });

    it('returns false for timestamp at end of day', () => {
      const timestamp = new Date('2026-06-15T23:59:59.999Z');
      expect(isAfterDateOnly(timestamp, '2026-06-15')).toBe(false);
    });

    it('returns false for timestamp at start of day', () => {
      const timestamp = new Date('2026-06-15T00:00:00.000Z');
      expect(isAfterDateOnly(timestamp, '2026-06-15')).toBe(false);
    });

    it('returns false for timestamp before the date', () => {
      const timestamp = new Date('2026-06-14T23:59:59Z');
      expect(isAfterDateOnly(timestamp, '2026-06-15')).toBe(false);
    });
  });

  describe('DST and timezone edge cases', () => {
    describe('DST transition: US Eastern Time spring forward (2026-03-08)', () => {
      it('handles delivery date before DST transition', () => {
        const dateStr = '2026-03-07';
        const startOfDay = dateOnlyToUtcStartOfDay(dateStr);
        const endOfDay = dateOnlyToUtcEndOfDay(dateStr);
        
        expect(startOfDay.toISOString()).toBe('2026-03-07T00:00:00.000Z');
        expect(endOfDay.toISOString()).toBe('2026-03-07T23:59:59.999Z');
        expect(endOfDay.getTime() - startOfDay.getTime()).toBe(86_400_000 - 1);
      });

      it('handles delivery date during DST transition', () => {
        const dateStr = '2026-03-08';
        const startOfDay = dateOnlyToUtcStartOfDay(dateStr);
        const endOfDay = dateOnlyToUtcEndOfDay(dateStr);
        
        expect(startOfDay.toISOString()).toBe('2026-03-08T00:00:00.000Z');
        expect(endOfDay.toISOString()).toBe('2026-03-08T23:59:59.999Z');
        // Date-only values always span exactly 24 hours in UTC
        expect(endOfDay.getTime() - startOfDay.getTime()).toBe(86_400_000 - 1);
      });

      it('handles delivery date after DST transition', () => {
        const dateStr = '2026-03-09';
        const startOfDay = dateOnlyToUtcStartOfDay(dateStr);
        const endOfDay = dateOnlyToUtcEndOfDay(dateStr);
        
        expect(startOfDay.toISOString()).toBe('2026-03-09T00:00:00.000Z');
        expect(endOfDay.toISOString()).toBe('2026-03-09T23:59:59.999Z');
        expect(endOfDay.getTime() - startOfDay.getTime()).toBe(86_400_000 - 1);
      });
    });

    describe('DST transition: US Eastern Time fall back (2026-11-01)', () => {
      it('handles delivery date before DST transition', () => {
        const dateStr = '2026-10-31';
        const startOfDay = dateOnlyToUtcStartOfDay(dateStr);
        const endOfDay = dateOnlyToUtcEndOfDay(dateStr);
        
        expect(startOfDay.toISOString()).toBe('2026-10-31T00:00:00.000Z');
        expect(endOfDay.toISOString()).toBe('2026-10-31T23:59:59.999Z');
        expect(endOfDay.getTime() - startOfDay.getTime()).toBe(86_400_000 - 1);
      });

      it('handles delivery date during DST transition', () => {
        const dateStr = '2026-11-01';
        const startOfDay = dateOnlyToUtcStartOfDay(dateStr);
        const endOfDay = dateOnlyToUtcEndOfDay(dateStr);
        
        expect(startOfDay.toISOString()).toBe('2026-11-01T00:00:00.000Z');
        expect(endOfDay.toISOString()).toBe('2026-11-01T23:59:59.999Z');
        expect(endOfDay.getTime() - startOfDay.getTime()).toBe(86_400_000 - 1);
      });
    });

    describe('Cross-timezone scenario: delivery date near year boundary', () => {
      it('handles Dec 31 delivery correctly', () => {
        const dateStr = '2025-12-31';
        const endOfDay = dateOnlyToUtcEndOfDay(dateStr);
        const nextDayStart = dateOnlyToUtcStartOfDay('2026-01-01');
        
        expect(endOfDay.toISOString()).toBe('2025-12-31T23:59:59.999Z');
        expect(nextDayStart.toISOString()).toBe('2026-01-01T00:00:00.000Z');
        // Transition is 1ms + 1 second = exactly the gap between end and start
        expect(nextDayStart.getTime() - endOfDay.getTime()).toBe(1);
      });

      it('handles Jan 1 delivery correctly', () => {
        const dateStr = '2026-01-01';
        const startOfDay = dateOnlyToUtcStartOfDay(dateStr);
        const endOfDay = dateOnlyToUtcEndOfDay(dateStr);
        
        expect(startOfDay.toISOString()).toBe('2026-01-01T00:00:00.000Z');
        expect(endOfDay.toISOString()).toBe('2026-01-01T23:59:59.999Z');
      });
    });

    describe('Scenario: dispute eligibility across DST boundary', () => {
      it('calculates 14-day window correctly before DST', () => {
        const deliveryDateStr = '2026-03-01';
        const start = dateOnlyToUtcStartOfDay(deliveryDateStr);
        const eligibilityMs = start.getTime() + 14 * 24 * 60 * 60 * 1000;
        
        // Eligibility date is 14 days after delivery date starts
        expect(new Date(eligibilityMs).toISOString()).toBe('2026-03-15T00:00:00.000Z');
      });

      it('calculates 14-day window correctly across DST', () => {
        const deliveryDateStr = '2026-02-22';
        const start = dateOnlyToUtcStartOfDay(deliveryDateStr);
        const eligibilityMs = start.getTime() + 14 * 24 * 60 * 60 * 1000;
        
        // Even though DST happens on Mar 8, UTC dates are unaffected
        expect(new Date(eligibilityMs).toISOString()).toBe('2026-03-08T00:00:00.000Z');
      });
    });

    describe('Scenario: on-time delivery across timezones', () => {
      it('milestone on delivery date at any UTC time counts as on-time', () => {
        const deliveryDateStr = '2026-06-15';
        
        // Milestone at start of delivery day
        const milestoneStart = new Date('2026-06-15T00:00:00.000Z');
        expect(isOnOrBeforeDateOnly(milestoneStart, deliveryDateStr)).toBe(true);
        
        // Milestone in middle of delivery day
        const milestoneMiddle = new Date('2026-06-15T12:00:00.000Z');
        expect(isOnOrBeforeDateOnly(milestoneMiddle, deliveryDateStr)).toBe(true);
        
        // Milestone at end of delivery day
        const milestoneEnd = new Date('2026-06-15T23:59:59.999Z');
        expect(isOnOrBeforeDateOnly(milestoneEnd, deliveryDateStr)).toBe(true);
      });

      it('milestone just after delivery day counts as late', () => {
        const deliveryDateStr = '2026-06-15';
        const milestoneAfter = new Date('2026-06-16T00:00:00.000Z');
        
        expect(isOnOrBeforeDateOnly(milestoneAfter, deliveryDateStr)).toBe(false);
      });
    });
  });
});
