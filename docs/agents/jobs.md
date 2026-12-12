# Job management (agent)

Durable list/retry/cancel/reprocess for processing jobs. Full guide: [docs/jobs.md](../jobs.md). ADR: [0035](../../adr/0035-jobs-and-event-log.md).

## Pick the right path

| Host need | What to call |
| --- | --- |
| See failed jobs for a tenant/file | `files.listJobs(ctx, { state: 'failed', fileId? })` · `GET /jobs` |
| Why did this job fail? | `files.getJob(jobId, ctx)` — redacted `errorCode` / `errorMessage` only |
| FFmpeg was missing, now fixed (one file) | `files.retryJob(jobId, ctx)` or `files.reprocessFile(fileId, { onlyFailed: true }, ctx)` |
| Incident: many failures of one type | `files.retryJobs({ type, errorCode?, since? }, ctx, { dryRun?, limit? })` · `POST /jobs/retry` |
| Stop a running encode | `files.cancelJob(jobId, ctx)` |
| Operator across tenants | `filevora jobs retry --failed --all-tenants` (CLI only) |

## Rules

- APIs never return job payloads, webhook secrets, or signed URLs.
- Retry creates a **new** job (`retryOf`); it does not reopen the old row.
- Refuse retry when trashed/purged, still active, or a newer same-kind job already succeeded → `JOB_NOT_RETRYABLE`.
- `lost` means reconciliation could not find the BullMQ job (or timeout); it is retryable.
- Failed webhook deliveries are `type=webhook` jobs (same list/retry APIs).
- Never run bulk retry across tenants from an app request — that is an operator CLI action.

## Retention / doctor

`FILEVORA_JOB_HISTORY_DAYS` (DB) and `FILEVORA_JOB_FAILED_RETENTION_DAYS` (BullMQ). `filevora doctor` reports failed/stuck/lost jobs and the Redis failed set.

## Authorize

`jobs.read`, `jobs.retry`, `jobs.cancel`, `jobs.retry.bulk`, `files.reprocess`.
