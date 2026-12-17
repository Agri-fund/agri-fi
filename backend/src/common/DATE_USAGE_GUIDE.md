# Date Handling Guide for Date-Only Columns

## Quick Reference

### When you have a date-only value (like `deliveryDate`)

❌ **WRONG**:
```typescript
const deliveryDate = new Date(deal.deliveryDate);  // Treats DATE as timestamp!
const days = (deliveryDate.getTime() - Date.now()) / ...;
```

✅ **RIGHT**:
```typescript
import { getDateOnlyString, daysUntilDateOnly } from '../common/date-utils';

const dateStr = getDateOnlyString(deal.deliveryDate);  // Extract YYYY-MM-DD
const days = daysUntilDateOnly(dateStr);  // Use utility
```

---

## Common Scenarios

### Scenario 1: Check if a milestone was on time (before delivery date)

❌ **WRONG**:
```typescript
const deliveryDate = new Date(deal.deliveryDate);
const onTime = milestone.recordedAt <= deliveryDate;  // Breaks in different timezones!
```

✅ **RIGHT**:
```typescript
import { getDateOnlyString, isOnOrBeforeDateOnly } from '../common/date-utils';

const dateStr = getDateOnlyString(deal.deliveryDate);
const onTime = isOnOrBeforeDateOnly(milestone.recordedAt, dateStr);
```

---

### Scenario 2: Check if shipment is overdue (past the end of delivery date)

❌ **WRONG**:
```typescript
const deliveryDate = new Date(deal.deliveryDate);
const overdue = Date.now() > deliveryDate;  // Off by one day!
```

✅ **RIGHT**:
```typescript
import { getDateOnlyString, isAfterDateOnly } from '../common/date-utils';

const dateStr = getDateOnlyString(deal.deliveryDate);
const overdue = isAfterDateOnly(new Date(), dateStr);
```

---

### Scenario 3: Calculate days until delivery

❌ **WRONG**:
```typescript
const deliveryDate = new Date(deal.deliveryDate);
const daysUntil = Math.ceil((deliveryDate - Date.now()) / (24*60*60*1000));
```

✅ **RIGHT**:
```typescript
import { getDateOnlyString, daysUntilDateOnly } from '../common/date-utils';

const dateStr = getDateOnlyString(deal.deliveryDate);
const daysUntil = daysUntilDateOnly(dateStr);
```

---

### Scenario 4: Calculate a date + N days (e.g., dispute eligibility = delivery + 14 days)

❌ **WRONG**:
```typescript
const deliveryDate = new Date(deal.deliveryDate);
const disputeEligible = new Date(deliveryDate.getTime() + 14 * 24 * 60 * 60 * 1000);
// This breaks across DST!
```

✅ **RIGHT**:
```typescript
import { getDateOnlyString, dateOnlyToUtcStartOfDay } from '../common/date-utils';

const dateStr = getDateOnlyString(deal.deliveryDate);
const startOfDay = dateOnlyToUtcStartOfDay(dateStr);
const disputeEligibleMs = startOfDay.getTime() + 14 * 24 * 60 * 60 * 1000;
const isEligible = Date.now() >= disputeEligibleMs;
```

---

## Available Utilities

### `getDateOnlyString(value: Date | string | null): string`
Extracts YYYY-MM-DD from any input.
```typescript
getDateOnlyString(new Date('2026-06-15T14:30:00Z'));  // → '2026-06-15'
getDateOnlyString('2026-06-15T14:30:00Z');  // → '2026-06-15'
getDateOnlyString('2026-06-15');  // → '2026-06-15'
getDateOnlyString(null);  // → today's date as YYYY-MM-DD
```

### `dateOnlyToUtcStartOfDay(dateStr: string): Date`
Converts YYYY-MM-DD to 00:00:00.000 UTC.
```typescript
const start = dateOnlyToUtcStartOfDay('2026-06-15');
// → Date object representing 2026-06-15T00:00:00.000Z
```

### `dateOnlyToUtcEndOfDay(dateStr: string): Date`
Converts YYYY-MM-DD to 23:59:59.999 UTC.
```typescript
const end = dateOnlyToUtcEndOfDay('2026-06-15');
// → Date object representing 2026-06-15T23:59:59.999Z
```

### `daysUntilDateOnly(dateStr: string): number`
Days from now until the date (can be negative for past dates).
```typescript
daysUntilDateOnly('2026-06-20');  // → 3 (if today is 2026-06-17)
daysUntilDateOnly('2026-06-10');  // → -7 (if today is 2026-06-17)
```

### `isOnOrBeforeDateOnly(timestamp: Date, dateStr: string): boolean`
Check if timestamp falls within the calendar day.
```typescript
const milestone = new Date('2026-06-15T12:00:00Z');
isOnOrBeforeDateOnly(milestone, '2026-06-15');  // → true
isOnOrBeforeDateOnly(milestone, '2026-06-14');  // → false
```

### `isAfterDateOnly(timestamp: Date, dateStr: string): boolean`
Check if timestamp is after the end of the calendar day.
```typescript
const now = new Date('2026-06-16T00:00:00Z');
isAfterDateOnly(now, '2026-06-15');  // → true
isAfterDateOnly(now, '2026-06-16');  // → false
```

---

## Why This Matters

### The Problem
SQL DATE columns store calendar days (YYYY-MM-DD), not specific moments in time. But JavaScript's Date object treats numbers as milliseconds since Unix epoch in a specific timezone.

### The Solution
Always convert date-only values to UTC boundaries before comparing with timestamps. This makes the logic timezone-independent.

### Example: Why It Matters
Imagine `deliveryDate = '2026-06-15'` and you want to check "is the milestone on time?"

**Server in UTC**: Milestone at 2026-06-15T14:00:00Z → On time ✓
**Server in UTC-5** (EST): Same milestone might be interpreted differently without proper handling → Off time ✗

**With our utilities**: Both interpret it the same way (UTC boundary) → Consistent ✓

---

## Rules of Thumb

1. **Never** do `new Date(deal.deliveryDate)` - it treats DATE as timestamp
2. **Always** extract YYYY-MM-DD first with `getDateOnlyString()`
3. **Always** convert to UTC boundaries before comparing with timestamps
4. **Always** use the utility functions - they handle DST, leap years, year boundaries
5. **Always** document that a field is date-only in comments and API docs

---

## Testing

All date utilities are tested in `src/common/date-utils.spec.ts`:
- 74 test cases covering DST transitions
- Edge cases: year boundaries, leap years
- Timezone-agnostic behavior verification

Run tests:
```bash
npm run test -- src/common/date-utils.spec.ts
```

---

## Questions?

For detailed strategy and design decisions, see:
- `src/common/date-utils.ts` (strategy documentation in comments)
- `backend/TIMEZONE_FIX_SUMMARY.md` (implementation details)
- `src/database/migrations/2301000000000-DocumentDateOnlyStorageStrategy.ts` (migration notes)
