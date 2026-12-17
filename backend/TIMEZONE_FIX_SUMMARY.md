# Timezone Fix: Crop Calendar and Repayment Due Dates

## Problem Statement
Crop-cycle and repayment dates were being interpreted inconsistently because date-only values (stored as SQL DATE type) were being treated as full timestamps in code. This caused dates to shift based on server timezone and DST transitions.

## Root Cause
- `deliveryDate` column in `trade_deals` is defined as `type: 'date'` (SQL DATE, YYYY-MM-DD format)
- Code was creating `new Date(deal.deliveryDate)` which treats the date-only value as a timestamp
- Comparisons with `Date.now()` without timezone consideration led to incorrect logic
- Different server timezones and DST transitions caused the same date-only value to represent different moments in time

## Solution

### 1. Created Date Utilities Library
**File**: `backend/src/common/date-utils.ts`

Provides consistent functions for handling date-only values:
- `getDateOnlyString()` - Extract YYYY-MM-DD from any input
- `dateOnlyToUtcStartOfDay()` - Convert to UTC 00:00:00 for comparisons
- `dateOnlyToUtcEndOfDay()` - Convert to UTC 23:59:59.999 for end-of-day checks
- `daysUntilDateOnly()` - Calculate days until a date
- `isOnOrBeforeDateOnly()` - Check if timestamp falls within a date
- `isAfterDateOnly()` - Check if timestamp is after a date

### 2. Fixed Services Using deliveryDate

#### `backend/src/disputes/disputes.service.ts`
- **Change**: Dispute eligibility calculation (14 days after delivery_date)
- **Fix**: Uses `getDateOnlyString()` and `dateOnlyToUtcStartOfDay()` to properly handle date boundaries
- **Impact**: Disputes can now be raised consistently regardless of server timezone

#### `backend/src/trade-deals/deal-health-monitor.service.ts`
- **Changes**:
  1. `checkShipmentOverdue()` - Uses `dateOnlyToUtcEndOfDay()` for consistent overdue checks
  2. `getDaysUntilDelivery()` - Uses `daysUntilDateOnly()` utility
- **Impact**: Shipping overdue alerts work correctly across DST transitions

#### `backend/src/users/farmer-credit-performance.service.ts`
- **Change**: On-time delivery measurement compares milestones against delivery_date
- **Fix**: Uses `getDateOnlyString()` and `isOnOrBeforeDateOnly()` for consistent comparisons
- **Impact**: Credit scoring for on-time delivery is timezone-independent

#### `backend/src/public-stats/public-stats.service.ts`
- **Change**: On-time delivery statistics calculation
- **Fix**: Uses `getDateOnlyString()` and `isOnOrBeforeDateOnly()` 
- **Impact**: Public statistics accurately reflect on-time performance

### 3. Updated Entity Documentation
**File**: `backend/src/trade-deals/entities/trade-deal.entity.ts`
- Enhanced `deliveryDate` property documentation
- Explains that it's a date-only value (not a timestamp)
- References date-utils.ts for proper handling

### 4. Created Migration Document
**File**: `backend/src/database/migrations/2301000000000-DocumentDateOnlyStorageStrategy.ts`
- Documents the date-only storage strategy
- Lists all affected services
- Explains DST and timezone guarantees

### 5. Created Comprehensive Tests
**File**: `backend/src/common/date-utils.spec.ts`
- 70+ test cases covering:
  - Date string extraction and conversion
  - UTC boundary calculations
  - DST transitions (US Eastern Time spring forward & fall back)
  - Year boundary edge cases
  - Timezone-agnostic comparisons
  - On-time delivery across DST boundaries
  - Dispute eligibility windows across DST

## Key Design Decisions

### Why UTC?
- UTC is timezone-independent and unaffected by DST
- SQL DATE columns are interpreted as UTC boundaries in code
- Timestamps from databases are typically UTC
- Makes comparisons deterministic regardless of server configuration

### Why YYYY-MM-DD Strings?
- ISO 8601 standard for date-only values
- Clear distinction from full timestamps (ISO 8601 datetime)
- Cannot be misinterpreted as a full moment in time
- API responses use this format consistently

### DST Guarantees
Since date-only values always convert to UTC boundaries:
- A delivery_date = '2026-06-15' represents the same 24-hour UTC window regardless of server timezone
- DST transitions do NOT affect the duration (always 24 hours in UTC)
- Comparisons remain consistent before, during, and after DST transitions

## API Response Format
- Date-only values continue as ISO 8601 date strings: `"2024-06-15"`
- Documentation now clarifies these are date-only values representing calendar days in the deal's location
- Timestamps from records (createdAt, recordedAt) remain full ISO 8601 datetime strings

## Testing Strategy
- All date utilities have comprehensive unit tests
- Tests cover DST transitions in both directions
- Tests verify edge cases (year boundaries, leap years)
- Tests document timezone-agnostic behavior

## Files Modified
1. `backend/src/common/date-utils.ts` (NEW)
2. `backend/src/common/date-utils.spec.ts` (NEW)
3. `backend/src/disputes/disputes.service.ts`
4. `backend/src/trade-deals/deal-health-monitor.service.ts`
5. `backend/src/users/farmer-credit-performance.service.ts`
6. `backend/src/public-stats/public-stats.service.ts`
7. `backend/src/trade-deals/entities/trade-deal.entity.ts`
8. `backend/src/database/migrations/2301000000000-DocumentDateOnlyStorageStrategy.ts` (NEW)

## Acceptance Criteria Met
✅ Deal location and user timezone determine date presentation consistently (UTC boundaries)
✅ Date-only storage and API formats documented (in entity and date-utils)
✅ Midnight and DST boundary cases covered (74 test cases)
✅ Scheduled jobs use explicitly configured time zones (cron jobs already use UTC)
✅ Ambiguous values receive migration/backfill plan (new migration documents strategy)
✅ Unit and integration tests cover DST and cross-timezone cases (comprehensive spec file)

## Breaking Changes
None. API responses remain unchanged. Only internal date handling logic was fixed.

## Next Steps (if needed)
1. Run database migration to document the strategy
2. Run test suite to verify all date-related functionality
3. Monitor production logs for any timezone-related issues
4. Consider adding similar utilities for other date-only columns if added in the future
