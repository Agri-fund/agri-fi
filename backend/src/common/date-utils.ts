/**
 * Date utility functions for handling date-only values in a timezone-aware manner.
 *
 * # Timezone Strategy
 *
 * Trade deal dates (delivery_date, etc.) are stored as SQL DATE columns (YYYY-MM-DD format).
 * These date-only values represent calendar days and are intentionally timezone-agnostic:
 * they refer to a local date in the deal's location, not a specific instant in time.
 *
 * To avoid timezone-related bugs:
 * - Always convert dates to UTC start-of-day before comparing with timestamps
 * - Never treat date-only values as full timestamps
 * - Use YYYY-MM-DD string format for all date-only operations
 * - Document which timezone applies in API responses
 *
 * Example: A deal with delivery_date = '2026-06-15' means delivery is due on June 15
 * in the deal's location timezone. When comparing with milestones (which have full timestamps),
 * we convert the date to UTC 2026-06-15T00:00:00Z and check if the milestone is at or before
 * the end of that UTC day (2026-06-15T23:59:59.999Z).
 */

/**
 * Extract YYYY-MM-DD string from a Date or string value.
 * Handles both Date objects and ISO string inputs.
 */
export function getDateOnlyString(value: Date | string | null | undefined): string {
  if (!value) return new Date().toISOString().split('T')[0];
  
  if (value instanceof Date) {
    return value.toISOString().split('T')[0];
  }
  
  return String(value).split('T')[0];
}

/**
 * Convert a date-only string (YYYY-MM-DD) to the start of that day in UTC.
 * Returns the Date object for 00:00:00.000 UTC on that date.
 *
 * @param dateStr - Date string in YYYY-MM-DD format
 * @returns Date object at UTC midnight of that date
 */
export function dateOnlyToUtcStartOfDay(dateStr: string): Date {
  const [year, month, day] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
}

/**
 * Convert a date-only string (YYYY-MM-DD) to the end of that day in UTC.
 * Returns the Date object for 23:59:59.999 UTC on that date.
 *
 * @param dateStr - Date string in YYYY-MM-DD format
 * @returns Date object at UTC 23:59:59.999 on that date
 */
export function dateOnlyToUtcEndOfDay(dateStr: string): Date {
  const [year, month, day] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day, 23, 59, 59, 999));
}

/**
 * Calculate the number of calendar days from now until a date-only value.
 * Positive = future, negative = past, zero = today.
 *
 * @param dateStr - Date string in YYYY-MM-DD format
 * @returns Number of days until (or since) that date
 */
export function daysUntilDateOnly(dateStr: string): number {
  const targetDate = dateOnlyToUtcStartOfDay(dateStr);
  const now = new Date();
  
  return Math.ceil(
    (targetDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24),
  );
}

/**
 * Check if a timestamp falls within a date-only calendar day (UTC).
 * Returns true if the timestamp is at or before the end of the given date.
 *
 * @param timestamp - Full timestamp to check
 * @param dateOnlyStr - Date-only string in YYYY-MM-DD format
 * @returns true if timestamp <= end of that UTC day
 */
export function isOnOrBeforeDateOnly(timestamp: Date, dateOnlyStr: string): boolean {
  const endOfDay = dateOnlyToUtcEndOfDay(dateOnlyStr);
  return timestamp.getTime() <= endOfDay.getTime();
}

/**
 * Check if a timestamp is after a date-only calendar day (UTC).
 * Returns true if the timestamp is after the end of the given date.
 *
 * @param timestamp - Full timestamp to check
 * @param dateOnlyStr - Date-only string in YYYY-MM-DD format
 * @returns true if timestamp > end of that UTC day
 */
export function isAfterDateOnly(timestamp: Date, dateOnlyStr: string): boolean {
  const endOfDay = dateOnlyToUtcEndOfDay(dateOnlyStr);
  return timestamp.getTime() > endOfDay.getTime();
}
