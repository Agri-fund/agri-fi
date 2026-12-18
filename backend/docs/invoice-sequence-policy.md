# Invoice Number Sequence Allocation & Gap Policy

## Overview

Agri-Fi assigns unique, strictly sequential invoice numbers to investor disbursement invoices (Issue #1497). Invoice identifiers are scoped by deployment environment and prefix:

```
<PREFIX>-<ENV_CODE>-<6_DIGIT_SEQUENCE>
```

Examples:
- Production: `INV-PROD-000001`, `INV-PROD-000002`, ...
- Staging: `INV-STAGING-000001`, `INV-STAGING-000002`, ...
- Development: `INV-DEV-000001`, `INV-DEV-000002`, ...
- Test: `INV-TEST-000001`, `INV-TEST-000002`, ...

## Atomic Allocation Mechanism

PostgreSQL native `SEQUENCE` objects (`nextval()`) are intentionally **not** used because they are non-transactional: rolling back a transaction after calling `nextval()` leaves a permanent gap.

Instead, `InvoiceSequenceService` allocates invoice numbers using a row-locked table counter (`invoice_sequences`) inside the **exact same ACID transaction** that persists the `invoices` row:

1. Check idempotently for an existing invoice matching `(environment, payment_distribution_id)`. If present, return it without advancing the counter.
2. Ensure the `(environment, prefix)` row exists in `invoice_sequences`.
3. Lock the row with `SELECT ... FOR UPDATE` (`pessimistic_write`). Concurrent allocation requests for the same environment serialize cleanly on this lock and can never receive duplicate numbers.
4. Increment `last_value = last_value + 1`, persist the `invoices` row, and commit atomically.

## Rollback Behavior

- If any validation, database constraint, or `beforeCommit` step fails before the transaction commits, PostgreSQL rolls back **both** the `invoices` insert and the `invoice_sequences.last_value` increment.
- The next successful allocation receives the exact number that the rolled-back transaction attempted to claim. **Uncommitted transactions never produce gaps.**

## Gap Policy

- **Zero physical deletion:** Issued invoice records in `invoices` must never be deleted.
- **Voiding instead of deletion:** If an issued invoice must be invalidated (e.g., disbursement reversal or billing correction), call `InvoiceSequenceService.voidInvoice(invoiceNumber, reason)`. The row remains in `invoices` with `status = 'voided'` and an audited `void_reason`, keeping the sequence contiguous and auditable.
- **Permitted gaps:** Gaps in `1..MAX(sequence_number)` are only permitted if caused by an explicitly documented historical data migration or legal erasure override, and must be logged during reconciliation.

## Sequence Reconciliation

Run `InvoiceSequenceService.reconcileSequence(environment, prefix)` after restores, backfills, or incident recovery:

- Compares `invoice_sequences.last_value` against `MAX(invoices.sequence_number)`.
- If `last_value < MAX(sequence_number)`, atomically advances `last_value` under `pessimistic_write` lock so subsequent allocations cannot collide.
- Scans `1..MAX(sequence_number)` and reports any missing numbers in `gaps` with `status: 'gaps_detected'` for finance compliance review.
