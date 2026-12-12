# Job management

Durable job history for processing work: list, inspect, retry, cancel, and reprocess. BullMQ remains the execution engine; `filevora_jobs` is the source of truth for listing and history.

Decision record: [ADR 0035](../adr/0035-jobs-and-event-log.md). Agent short form: [docs/agents/jobs.md](agents/jobs.md).

## Lifecycle and states

| State | Meaning |
| --- | --- |
| `queued` | Written on enqueue; waiting for a worker (or scheduled for another attempt). |
| `running` | Worker started the job. |
| `succeeded` | Terminal success. |
| `failed` | Terminal failure after attempts are exhausted (or non-retryable error). |
| `cancelled` | Host or trash cancelled the job. |
| `lost` | Reconciliation: missing from BullMQ, or running past `FILEVORA_JOB_TIMEOUT_SECONDS` plus a margin. |

Job types recorded as tenant history: `preset`, `recipe`, `transform`, `pdf.merge`, `pdf.split`, `describe`, `webhook`, `test.hold` (test only). System jobs such as `retention` are not listed.

## APIs

| Need | Call |
| --- | --- |
| List jobs | `files.listJobs(ctx, { state?, type?, fileId?, since?, limit?, cursor? })` · `GET /jobs` |
| Get one | `files.getJob(jobId, ctx)` · `GET /jobs/:jobId` |
| Retry one | `files.retryJob(jobId, ctx)` · `POST /jobs/:jobId/retry` |
| Cancel | `files.cancelJob(jobId, ctx)` · `POST /jobs/:jobId/cancel` |
| Reprocess a file | `files.reprocessFile(fileId, { preset?, onlyFailed?, describe? }, ctx)` · `POST /files/:fileId/reprocess` |
| Bulk retry | `files.retryJobs(filter, ctx, { dryRun?, limit? })` · `POST /jobs/retry` |

Public projections are `JobSummary` only: type, state, file, attempts, error code, redacted message, timestamps, `retryOf`, `requestedBy`. **Never** payloads, webhook secrets, signed URLs, S3 keys, or connection strings.

## Retry vs reprocess vs bulk

- **Retry** creates a **new** job with `retry_of` set. Allowed only for `failed`, `cancelled`, or `lost`. Refused when the file is trashed/purged, the job is still active, or a newer job of the same kind already succeeded (`JOB_NOT_RETRYABLE`).
- **Reprocess** re-runs processing for `failed` / `partially_ready` / `ready`. Default `onlyFailed: true`. If an active job of the same kind exists, that job is returned. Optional `describe` re-queues description.
- **Bulk retry** is the incident tool (for example after FFmpeg was broken). Tenant-scoped over HTTP/SDK. Cross-tenant bulk is CLI-only (`filevora jobs retry --failed --all-tenants`).

Variant writes stay idempotent: overwrite or skip, never duplicate versions.

## Retention

| Knob | Env | Default | Effect |
| --- | --- | --- | --- |
| `jobs.historyDays` | `FILEVORA_JOB_HISTORY_DAYS` | `30` | Prunes finished job rows from the DB |
| `jobs.failedRetentionDays` | `FILEVORA_JOB_FAILED_RETENTION_DAYS` | `7` | Removes failed jobs from BullMQ (`removeOnFail` age). The DB keeps history |

## Authorize

| Operation | Typical policy |
| --- | --- |
| `jobs.read` | End users: jobs for their files; admins: tenant-wide |
| `jobs.retry` / `jobs.cancel` | Same scope as the job's file |
| `jobs.retry.bulk` | Admin |
| `files.reprocess` | End users for own files; admins broader |

## CLI

```bash
filevora jobs list --tenant <id> [--state failed] [--type preset] [--json]
filevora jobs retry <jobId> --tenant <id>
filevora jobs retry --failed --tenant <id> [--type] [--error-code] [--dry-run] [--limit]
filevora jobs cancel <jobId> --tenant <id>
filevora reprocess <fileId> --tenant <id> [--describe]
```
