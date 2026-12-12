# Retention and cleanup

Retention is off until `FILEVORA_RETENTION_ENABLED=true`. It also needs `FILEVORA_RETENTION_MAX_AGE_DAYS` or `FILEVORA_UNUSED_RETENTION_DAYS`. `FILEVORA_RETENTION_GRACE_DAYS` defaults to 7. `0` deletes on the first sweep. `FILEVORA_CLEANUP_INTERVAL_MINUTES` defaults to 60.

`maxAgeDays` is measured from creation. `unusedAfterDays` is measured from the last request. A file is removed only when one of those windows has fully elapsed. Pins are kept from **retention** selection (a user may still trash a pinned file explicitly; see [trash](trash.md)).

## Last request

Issuing a delivery URL sets `last_accessed_at` on the asset.

That column is `last_accessed_at` on `filevora_assets`. `filevora migrate` adds it when an older database does not have it. Redis is not the source for this timestamp. If the column is empty, cleanup uses `created_at`, so a file is not deleted before the configured lifetime measured from creation. An object that is newer than the cleanup interval is not treated as an orphan.

## Retention grace is trash

When retention selects a candidate and `gracePeriodDays > 0`, the file moves to the [trash](../trash.md) with `trash_reason = 'retention'` and `purge_after = now + gracePeriodDays`. It is restorable during that window (`files.restore` / `POST /files/:fileId/restore`). `gracePeriodDays = 0` still purges immediately (no trash stay).

Older databases that had soft-deleted grace rows (`deleted_at` + `grace_until`, bytes still present) are migrated into restorable trashed rows on `filevora migrate`.

## What cleanup removes

- Expired retention candidates: with grace, move to trash (reason `retention`); with grace `0`, permanent purge on that sweep.
- Expired trash (`purge_after <= now`), **even when `retention.enabled` is false**. Pins do not block expired-trash purge.
- Incomplete uploads older than the upload session TTL.
- Partial download files and version files that have no original, once they are older than the cleanup interval. A fresh encode is left alone.

Permanent purge removes S3 objects, embeddings, marks versions deleted, writes the tombstone (`deleted_at`), audits, and invalidates delivery cache — the same path as `files.purge` / permanent DELETE.

## How to run it

The worker always schedules a BullMQ cleanup job on the processing queue at `FILEVORA_CLEANUP_INTERVAL_MINUTES` so expired trash is purged even when retention is off. Retention max-age/unused still no-op inside the planner when retention is disabled. The scheduled job is not a dry-run.

On demand:

- `POST /retention/cleanup` with `{ "dryRun": true }` or `{ "dryRun": false }` (handler opt-in `allowRetentionCleanup: true`)
- `files.retentionSweep()`
- `filevora cleanup --dry-run --json --tenant <id>`
- `filevora trash purge-expired [--dry-run] [--json]` (expired trash only; does not run retention max-age/unused)

The report lists `filesEligible`, `filesDeleted`, `filesTrashed`, `trashPurged`, `items`, and `orphans`. A real sweep also appends `/.filevora/cleanup.log`.
