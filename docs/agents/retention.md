# Retention and cleanup

Retention is off until `FILEVORA_RETENTION_ENABLED=true`. It also needs `FILEVORA_RETENTION_MAX_AGE_DAYS` or `FILEVORA_UNUSED_RETENTION_DAYS`. `FILEVORA_RETENTION_GRACE_DAYS` defaults to 7. `0` deletes on the first sweep. `FILEVORA_CLEANUP_INTERVAL_MINUTES` defaults to 60.

`maxAgeDays` is measured from creation. `unusedAfterDays` is measured from the last request. A file is removed only when one of those windows has fully elapsed. Pins are kept.

## Last request

Issuing a delivery URL sets `last_accessed_at` on the asset.

That column is `last_accessed_at` on `filevora_assets`. `filevora migrate` adds it when an older database does not have it. Redis is not the source for this timestamp. If the column is empty, cleanup uses `created_at`, so a file is not deleted before the configured lifetime measured from creation. An object that is newer than the cleanup interval is not treated as an orphan.

## What cleanup removes

- Expired assets, including every version object. Stored rows are soft-deleted the same way as `DELETE`: `deleted_at` is set, `processing_state` becomes `deleted`, and version rows become `status = 'deleted'`. Grace `0` removes the objects on that sweep.
- Incomplete uploads older than the upload session TTL.
- Partial download files and version files that have no original, once they are older than the cleanup interval. A fresh encode is left alone.

## How to run it

The worker schedules a BullMQ job on the processing queue at `FILEVORA_CLEANUP_INTERVAL_MINUTES` when retention is enabled. The job is not a dry-run.

On demand:

- `POST /retention/cleanup` with `{ "dryRun": true }` or `{ "dryRun": false }`
- `filevora cleanup --dry-run --json --tenant <id>`

The report lists `filesEligible`, `filesDeleted`, `items`, and `orphans`. A real sweep also appends `/.filevora/cleanup.log`.
