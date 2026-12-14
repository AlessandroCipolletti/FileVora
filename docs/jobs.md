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

```mermaid
flowchart LR
  enqueue[Enqueue] --> queued[queued]
  queued --> running[running]
  running -->|retryable error, attempts left| queued
  running --> succeeded[succeeded]
  running --> failed[failed]
  running --> cancelled[cancelled]
  queued --> cancelled
  queued -->|missing from BullMQ| lost[lost]
  running -->|timeout or missing BullMQ| lost
  failed --> retryNew[new job with retry_of]
  cancelled --> retryNew
  lost --> retryNew
```

### Job types

System jobs such as `retention` are not listed. Every tenant type writes its row on enqueue and moves it through `running` (sets `startedAt`), terminal states, and cancel:

| Type | What it does | Enqueued by | Retry-scheduled (`queued` again) | Final failure also writes |
| --- | --- | --- | --- | --- |
| `preset` | Publishes the file's preset versions (image, video, audio, PDF, media library) | upload completion, `process()`, `reprocessFile`, `retryJob` | Yes, for retryable errors (`PROCESSING_TIMEOUT`, `STORAGE_UNAVAILABLE`, …) while attempts remain | file `failed` (or `quarantined`), `processing.failed`, `job.failed` |
| `recipe` | Runs a host `MediaTransform[]` recipe | `process(fileId, { transforms })` | Yes, as `preset` | as `preset` |
| `transform` | Writes a transformed original (copy or replace) | `transform()` | Enqueued with `maxAttempts: 1`; the worker still honors a larger budget (`MALWARE_SCAN_FAILED` is retryable) | as `preset` |
| `pdf.merge` | Merges PDFs into a new file | `mergePdfs()` | No (`maxAttempts: 1`) | merged file `failed`, `processing.failed`, `job.failed` |
| `pdf.split` | Splits a PDF into new files | `splitPdf()` | No (`maxAttempts: 1`) | source back to `ready`, unfinished outputs `failed`, `processing.failed`, `job.failed` |
| `describe` | Writes the description, tags, and embedding | description trigger, `describeFile()`, `reprocessFile({ describe: true })` | No: the provider call retries internally | `description.failed`; the file's processing state is untouched |
| `webhook` | POSTs one logged event to the webhook target | outbox delivery, `events replay`, `retryJob` | Yes: 5xx, 429, and network errors (`WEBHOOK_DELIVERY_FAILED`); other 4xx fail at once | nothing else (the event already exists) |
| `test.hold` | Test-only delay job (`env: test`) | `process(fileId, { delayMs })` | No | file `failed`, `processing.failed`, `job.failed` |
| `hls` (experimental) | Encodes the HLS package (version `hls`) | upload with the `video-hls` preset (or a custom preset whose only operation is `video.hls`), `process()` on such a file, a lone `video.hls` transform, `reprocessFile({ preset: 'video-hls' })`, `retryJob`, restore after trash | Yes, as `preset` (`queue.maxAttempts`); FFmpeg failures (`FFMPEG_FAILED`, `HLS_UNSUPPORTED_SOURCE`) are not retried | file `partially_ready` when another version (or the previous package) is still ready, else `failed`; `processing.failed`, `job.failed`; the partial package is deleted |

Cancel (`cancelJob`) marks the row `cancelled`. For the processing types (`preset`, `recipe`, `transform`, `pdf.merge`, `pdf.split`, `test.hold`, `hls`) it also sets the file's `processing_state` to `failed` (`hls`: see below); cancelling a `describe` or `webhook` job never changes the file. The row and the file state are written first; then a running FFmpeg process is stopped, and the worker that sees it exit keeps the row `cancelled` (no `processing.failed` or `job.failed`). Work that runs without FFmpeg (images, PDFs) cannot be interrupted: when it finishes after the cancel, its success is recorded (`succeeded`, `processing.completed`). A job skipped because its file was trashed mid-flight ends `cancelled`.

An `hls` job (experimental, [docs/hls.md](hls.md)) is an addition to the file's versions, so a cancelled or failed one sets `partially_ready` instead of `failed` while any other version (or the previous HLS package) is still ready. Cancel stops FFmpeg, removes the unfinished package, and keeps the previous one; a package that finishes after the cancel is never switched in. `reprocessFile(fileId, { preset: 'video-hls' })` does not change the file's preset: a later plain `reprocessFile(fileId)` runs the file's own preset again. After a `video.hls` transform the file's preset is `hls`, and a reprocess encodes with that transform's options again. `process()` and the default `reprocessFile` (`onlyFailed: true`) keep a ready package; `onlyFailed: false` and a transform always encode a new one. Progress (`GET /files/:fileId/progress`, polling) follows the FFmpeg encode. Trashing a file cancels its `hls` jobs; restoring it queues the interrupted `hls` job again with the same options.

#### Unknown job types

`JobSummary.type`, the `type` filter, and `jobType` in `job.failed` payloads are open strings: `job-summary.schema.json` and the OpenAPI document declare a plain string, not an enum. Minor releases may add job types (1.4.0 adds the experimental `hls`), as allowed for additive changes in [docs/stability.md](stability.md). Code that switches on the type needs a default branch: treat an unknown type as processing work for its `fileId` and rely on the shared fields (`state`, `errorCode`, `attempts`, timestamps), which mean the same for every type. Do not reject or drop rows or events because of an unknown type.

The worker writes each terminal state in one SQL transaction with its lifecycle event (and the file row where the worker owns it). See [docs/events.md](events.md#call-site-guarantees).

## APIs

| Need | Call |
| --- | --- |
| List jobs | `files.listJobs(ctx, { state?, type?, fileId?, since?, limit?, cursor? })` · `GET /jobs` |
| Get one | `files.getJob(jobId, ctx)` · `GET /jobs/:jobId` |
| Retry one | `files.retryJob(jobId, ctx)` · `POST /jobs/:jobId/retry` |
| Cancel | `files.cancelJob(jobId, ctx)` · `POST /jobs/:jobId/cancel` |
| Reprocess a file | `files.reprocessFile(fileId, { preset?, onlyFailed?, describe? }, ctx)` · `POST /files/:fileId/reprocess` |
| Bulk retry | `files.retryJobs(filter, ctx, { dryRun?, limit? })` · `POST /jobs/retry` |

`getJob` and `cancelJob` keep their 1.x return type, `ProcessingJob`, and add the `JobSummary` fields **additively** (`retryOf`, `requestedBy`, `queuedAt`, `startedAt`, `finishedAt`). Their `state` stays on the `ProcessingJob` vocabulary, so a running job still reads `processing` there; `listJobs`, `retryJob`, and `reprocessFile` return `JobSummary` with `running`. This keeps existing `getJob` callers working under [docs/stability.md](stability.md).

Public projections are `JobSummary` only: type, state, file, attempts, error code, redacted message, timestamps, `retryOf`, `requestedBy`. **Never** payloads, webhook secrets, signed URLs, S3 keys, or connection strings.

## Retry vs reprocess vs bulk

- **Retry** creates a **new** job with `retry_of` set. Allowed only for `failed`, `cancelled`, or `lost`. Refused when the file is trashed/purged, the job is still active, or a newer job of the same kind already succeeded (`JOB_NOT_RETRYABLE`).
- **Reprocess** re-runs processing for `failed` / `partially_ready` / `ready`. Default `onlyFailed: true` keeps **ready** variants and rewrites failed or missing ones; `onlyFailed: false` (CLI `--all-versions`) overwrites ready variants too. While a processing job for the file is queued or running, the file is `queued` or `processing` and `reprocessFile` refuses with `JOB_NOT_RETRYABLE` (409); wait for it or cancel it first. If an active `preset`, `recipe`, or `hls` job exists while the file is already in an allowed state, that job is returned instead of a second one. Optional `describe` re-queues description.
- **Bulk retry** is the incident tool (for example after FFmpeg was broken). Tenant-scoped over HTTP/SDK. Cross-tenant bulk is CLI-only (`filevora jobs retry --failed --all-tenants`).

Variant writes stay idempotent: overwrite or skip, never duplicate versions.

### Example: FFmpeg was missing, now it is installed

```ts
// One file: retry its failed job (a new job, retryOf = the old id).
const failed = await files.listJobs(ctx, { fileId, state: 'failed' });
await files.retryJob(failed.items[0].id, ctx);

// Or redo only the versions that failed or are missing.
await files.reprocessFile(fileId, { onlyFailed: true }, ctx);

// Incident: every video job that failed in the last hour, previewed first.
const since = new Date(Date.now() - 3_600_000).toISOString();
const preview = await files.retryJobs(
  { type: 'preset', errorCode: 'FFMPEG_FAILED', since },
  ctx,
  { dryRun: true, limit: 500 },
);
if (preview.matched > 0) {
  await files.retryJobs({ type: 'preset', errorCode: 'FFMPEG_FAILED', since }, ctx, { limit: 500 });
}
```

Operators can run the same recovery across tenants: `filevora jobs retry --failed --type preset --error-code FFMPEG_FAILED --since <iso> --all-tenants --dry-run`.

## Redaction

`errorMessage` is redacted with the same helpers as config output and capped at 500 characters. Webhook job messages never echo the target URL. Retry descriptors are stored without webhook secrets, request bodies, or signed URLs, so `retryJob` on a `webhook` job re-reads the target from the file or config.

## Retention

| Knob | Env | Default | Effect |
| --- | --- | --- | --- |
| `jobs.historyDays` | `FILEVORA_JOB_HISTORY_DAYS` | `30` | Prunes finished job rows from the DB |
| `jobs.failedRetentionDays` | `FILEVORA_JOB_FAILED_RETENTION_DAYS` | `7` | Removes failed jobs from BullMQ. New jobs carry `removeOnFail: { age }`; the cleanup loop also sweeps older failed jobs (including ones enqueued before 1.3.0) with `queue.clean`. The DB keeps history |

## Monitoring

`filevora doctor` (and `GET /health`) reports failed jobs in the last 24 hours, stuck and lost jobs, the BullMQ failed-set size against `failedRetentionDays`, the event-log size and oldest row, and warns when webhooks are configured but deliveries keep failing.

Since 1.5.0, OpenTelemetry metrics and traces are available as an **experimental** feature ([docs/observability.md](observability.md)): `filevora.job.count` (outcomes `succeeded`, `failed`, `retried`, `cancelled`, `lost` with the error code), `filevora.job.duration`, `filevora.job.wait`, `filevora.job.attempts`, and `filevora.queue.depth` (from worker processes; aggregate with `max`). Each job attempt is a `filevora.job.process` span linked to the request that enqueued it, and a retried job links to the failed attempt. Without OpenTelemetry, poll `doctor()` or `GET /health`, or query `filevora_jobs` directly.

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
