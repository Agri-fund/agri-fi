import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Migration: Document date-only storage strategy for trade deals.
 * 
 * # Problem
 * Trade deal dates (delivery_date, etc.) represent calendar days in the deal's
 * location. These are date-only values (YYYY-MM-DD), not full timestamps with
 * timezone information. However, code was treating them as full timestamps,
 * leading to timezone-related bugs where dates would shift based on server
 * timezone and DST transitions.
 *
 * # Solution
 * Establish and document a consistent strategy for handling date-only values:
 * - Store date-only columns as SQL DATE type (already done in earlier migrations)
 * - In application code, always convert dates to UTC before comparing with timestamps
 * - Use utility functions in src/common/date-utils.ts for all date operations
 * - Never treat date-only values as full timestamps
 * - Always use YYYY-MM-DD string format for internal date-only operations
 *
 * # Implementation
 * Key functions in date-utils.ts:
 * - getDateOnlyString(value): Extract YYYY-MM-DD from any date input
 * - dateOnlyToUtcStartOfDay(dateStr): Convert to UTC 00:00:00 for comparisons
 * - dateOnlyToUtcEndOfDay(dateStr): Convert to UTC 23:59:59.999 for end-of-day checks
 * - isOnOrBeforeDateOnly(timestamp, dateStr): Check if timestamp falls within date
 * - daysUntilDateOnly(dateStr): Calculate days until a date
 *
 * # Affected Areas
 * - disputes.service.ts: dispute eligibility (14 days after delivery_date)
 * - deal-health-monitor.service.ts: shipment overdue checks
 * - farmer-credit-performance.service.ts: on-time delivery measurement
 * - public-stats.service.ts: on-time delivery statistics
 *
 * # DST and Timezone Guarantees
 * Since date-only values always convert to UTC boundaries, they are unaffected
 * by timezone offsets or DST transitions. A delivery_date = '2026-06-15' always
 * represents the same 24-hour UTC window regardless of server timezone or DST.
 *
 * # API Response Format
 * Date-only values continue to be sent as ISO 8601 date strings (YYYY-MM-DD)
 * in API responses, with explicit documentation that these are date-only values
 * representing calendar days in the deal's location timezone.
 */
export class DocumentDateOnlyStorageStrategy2301000000000
  implements MigrationInterface
{
  public async up(queryRunner: QueryRunner): Promise<void> {
    // This is a documentation-only migration.
    // The actual schema is correct (delivery_date as DATE type).
    // This migration establishes the strategy for handling dates in code.
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // No schema changes to roll back.
  }
}
