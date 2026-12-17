# Audit and event partition rollover

High-volume audit and event tables should be partitioned ahead of their
retention and storage limits. Rollover work must be planned as an operational
change, not performed ad hoc during a traffic spike.

## Operating rules

- Create the next time partition at least one lead window before the current
  partition closes. The lead window must be long enough for migration review,
  rollback, and a second attempt.
- Retention jobs may detach or archive only partitions whose retention window
  has expired and which are not covered by a legal hold.
- Record the partition name, creation time, retention decision, operator, and
  migration revision in the audit log.
- Alert when the next partition is missing, when rollover is inside the lead
  window, or when an eligible old partition cannot be archived.

## Migration and rollback

Rollover migrations should be idempotent and provide a down migration that
removes only the partition created by that migration. Before applying one,
capture the migration status and verify that the target table and partition
key match the expected schema. A rollback must not delete retained data or
remove a partition with an active legal hold.

## Verification checklist

1. Create a future partition and confirm inserts route to it.
2. Mark an old partition as retained and confirm the archive job leaves it in
   place.
3. Remove the hold after the retention date and confirm the archive path is
   observable and repeatable.
4. Exercise the migration down/up path in a disposable database.
