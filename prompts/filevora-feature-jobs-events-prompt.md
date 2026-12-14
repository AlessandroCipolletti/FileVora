# Feature: Job management and a queryable event log (target release: Filevora 1.3.0)

You are working in the Filevora repository (`https://github.com/AlessandroCipolletti/Filevora`). Filevora is a stable 1.x library: a headless TypeScript SDK for the file lifecycle (resumable upload, S3 storage, BullMQ processing, signed delivery, descriptions, semantic search). It is in production inside Boostrad.

This feature ships in **Filevora 1.3.0**, a minor release. It builds on:

- **1.1.0**: trash and restore (`adr/0033-trash-and-restore.md`, `docs/trash.md`)
- **1.2.0**: tenant usage and per-tenant quotas (`docs/usage-and-quotas.md`)

If either is missing from the branch you start from, stop and tell the maintainer.

Everything must be additive and backward compatible under `docs/stability.md`.

## Goal

Give hosts two operational capabilities they do not have today.

1. **Job management.** See which processing jobs are queued, running, or failed for a tenant or a file. Understand why a job failed. Retry a failed job. Cancel a pending or running one. Reprocess a file whose processing failed or is outdated.
2. **A queryable event log.** Read every file lifecycle event (upload completed, processing completed or failed, description completed, trashed, restored, purged, …) by **polling with a cursor**, as an alternative to webhooks. This is for hosts that have no public URL (local development, internal networks, serverless consumers, batch jobs) and for hosts that want to replay or reconcile what they missed.

## Read first

- `docs/stability.md`, `adr/0031-versioned-events-and-webhooks.md`, `adr/0032-stability-policy.md`, and the 1.1.0 and 1.2.0 ADRs.
- `packages/filevora/src/queue/processing-queue.ts` and `queue/job-data.ts`: BullMQ options (`attempts`, exponential backoff, `removeOnComplete: { age: 86400, count: 1000 }`, `removeOnFail: false`), job ids, job types, and `queueScope`.
- `packages/filevora/src/worker/*`: how jobs run, how failures are recorded on the file row, and timeouts.
- `packages/filevora/src/server/service.ts`:
  - `process()`, `getJob()`, `cancelJob()`, `processingSnapshot()`, `transform()`, `normalize()`
  - the description and embedding paths
  - `audit()`
- `packages/filevora/src/webhooks/*`: `notifyAssetEvent()`, `buildWebhookBody()`, `webhookProgress()`, `enqueueWebhookJob()`, and delivery and retry.
- `packages/filevora/src/metadata/host-schema.ts` and `metadata/host-sql.ts`.
- `packages/filevora/src/http/route-table.ts`, `http/index.ts`, `mcp/stdio.ts`, and the CLI.

## Current state (verify each point in the code before relying on it)

1. **Jobs live only in Redis (BullMQ).** There is no job table in the host database.
   - The SDK has `getJob(jobId)`, `cancelJob(jobId)`, and `process(fileId)`, but there are **no HTTP routes** for them, no way to **list** jobs, and no way to retry a failed one.
   - Listing a tenant's jobs from BullMQ would mean scanning a queue shared by every tenant.
2. **Failed jobs are never removed from Redis** (`removeOnFail: false`), so Redis grows without bound. Completed jobs are kept for 1 day or 1000 jobs.
3. **Events are produced only when a webhook target is configured.** `notifyAssetEvent()` returns early when there is no URL or secret, so without webhooks nothing records that an event happened. The call is fire-and-forget: errors are swallowed. An event can be lost silently.
4. **The webhook body embeds signed delivery URLs**: HMAC `/content` URLs, or S3 presigned URLs for private originals. They are fine in a one-shot push. They must **not** be stored durably in an event log, because they are credentials with a TTL.
5. **The webhook job payload in Redis contains the webhook secret.** Any job API must never return job payloads raw.
6. **`audit()` is a silent no-op.** `metadata/host-sql.ts` answers every `INSERT INTO audit_events` with an empty result, because the host database has no audit table. Every "audit row" written by delete, trash, restore, purge, and similar operations is discarded. Confirm this, and check whether the 1.1.0 and 1.2.0 work changed it.

## Design decisions (record them in an ADR; deviate only with a written reason)

### 1. Durable job records in the host database

Add an additive table, for example `filevora_jobs`, on SQLite, PostgreSQL, and MySQL. It is the **source of truth for listing and history**. BullMQ stays the execution engine.

**Suggested columns:**
- `id` (the BullMQ job id), `tenant_id`, `file_id`
- `type`: processing/preset, transform, description, embedding, import, normalize, webhook, … Use the real list from the code.
- `state`: `queued | running | succeeded | failed | cancelled | lost`
- `attempts`, `max_attempts`
- `error_code` (from the error catalog), `error_message` (redacted, length-capped)
- `queued_at`, `started_at`, `finished_at`, `updated_at`
- `retry_of` (the job id it retries)
- `requested_by` (principal id or `system`)

**Indexes:** tenant + state + `queued_at`; tenant + file; state + `updated_at` (for stuck detection).

**Writes:**
- The row is written when the job is enqueued and updated by the worker at each transition: start, attempt failure with retry scheduled, success, final failure, cancel.
- Write in the same transaction as the related file-row change where one exists.
- A DB write failure in the worker must not crash the job. Log it, and let reconciliation fix it.

**Reconciliation:**
- A periodic check (inside the existing cleanup loop) marks a job `lost` when it is `queued` or `running` in the database but missing from BullMQ, or running beyond `FILEVORA_JOB_TIMEOUT_SECONDS` plus a margin with no worker lease.
- It also creates no duplicates when it finds BullMQ jobs that have no DB row (older jobs, from before the upgrade). Either import them, or ignore them and document that history starts at 1.3.0.

**Retention:**
- `jobs.historyDays` (`FILEVORA_JOB_HISTORY_DAYS`, default `30`) prunes finished job rows.
- Failed jobs are also **removed from BullMQ** after `jobs.failedRetentionDays` (`FILEVORA_JOB_FAILED_RETENTION_DAYS`, default `7`), since the DB record now keeps the history. This fixes the unbounded Redis growth. List it under "Fixed" in the CHANGELOG.

**Never expose job payloads.** The API returns a projection: type, state, file, attempts, error code, a redacted message, and timestamps. Webhook secrets, signed URLs, S3 keys, and connection strings never appear. Use the existing `redactValue` helpers. Add a test that fails if a secret appears in any job API output.

### 2. Retry, cancel, reprocess

- **Retry** (`retryJob(jobId)`): allowed only for `failed`, `cancelled`, or `lost` jobs. It enqueues a **new** job with `retry_of` set, and the same type and inputs (read from the stored BullMQ data or a safe stored descriptor). It does not reopen the old one.
  - Refuse with a clear error when the file is trashed or purged, or when a newer job of the same kind already succeeded for that file (the retry would be stale). Use existing codes where they fit. Add new ones (for example `JOB_NOT_RETRYABLE`) with doc pages if needed.
  - Retries must be **idempotent** in effect: writing versions that already exist must overwrite or skip cleanly, never duplicate. Check the variant-writing code for this.
- **Cancel** (`cancelJob(jobId)`): exists today. Expose it over HTTP, and make it update the job row.
- **Reprocess a file** (`reprocessFile(fileId, options)`): re-runs processing for a file in `failed`, `partially_ready`, or `ready` state.
  - Options:
    - `preset`: default the file's current preset
    - `onlyFailed: true`: default; re-run only the versions that failed or are missing
    - `describe`: also re-run the description and the embedding
  - Typical use: FFmpeg or Poppler was missing and is now installed, or a preset changed.
  - It must not create a second concurrent job for the same file and kind. Return the existing active job instead.
  - Check how `process()` works today, and build `reprocessFile` on it, or rename internally, without changing `process()`'s public behavior.
- **Bulk retry** (`retryJobs(filter)`): retries every failed job matching a filter (type, error code, time range), capped by a `limit`, and returns a report with a `dryRun` option. This is the incident-recovery tool, for example after FFmpeg was broken for an hour. It is tenant-scoped, and a separate CLI variant works across tenants for operators.

### 3. The event log: a transactional outbox

Add an additive table, for example `filevora_events`.

**Columns:**
- `id`: a cursor-safe, sortable id (see "Ordering")
- `tenant_id`, `file_id` (nullable for tenant-level events)
- `type`: the same names as webhook events (`upload.completed`, `processing.completed`, `processing.failed`, `transform.completed`, `description.completed`, `description.failed`, `file.trashed`, `file.restored`, `file.purged`, plus anything added in 1.2.0), plus new job events (see below)
- `schema_version`
- `payload_json`
- `actor`: principal id or `system`
- `created_at`

**Always record, independent of webhooks.** Every event is written to the log whether or not a webhook target exists. Write the event in the **same transaction** as the state change that causes it, wherever a transaction exists (outbox pattern). Then a committed state change always has its event, and a rolled-back one never does. Where no transaction is possible (for example worker completion across systems), write the event in the same transaction as the job-row update. Document every place where at-least-once is the best available guarantee.

**Payload without credentials.** The stored payload is the webhook body envelope (`schemaVersion`, `eventId`, `event`, `timestamp`, `fileId`, state, versions, …) **without signed URLs**. The versions list carries names, mime types, bytes, and dimensions, but no `url`.
- Consumers get fresh URLs with `getDeliveryUrls`.
- Webhook pushes keep their current body, with URLs, unchanged.
- Document the difference explicitly.

**One event id everywhere.** The event's `id` equals the webhook body's `eventId` for the same event. A consumer using both channels can deduplicate. Webhook delivery should be **driven from the event log**: the outbox row exists first, and the webhook job references it. This replaces the fire-and-forget `notifyAssetEvent` path. A webhook then cannot exist without a logged event, and failed deliveries are visible as `webhook` jobs.

**Ordering and the cursor (get this right).** Consumers poll `after=<cursor>` and must never miss an event. Plain auto-increment ids or timestamps are **not** safe: concurrent transactions can commit out of order, so a consumer that already read id 105 can later miss id 104 when it commits. Choose and document a correct approach, for example one of these:
- a per-tenant monotonic sequence assigned under a row lock or `SELECT … FOR UPDATE` on a per-tenant counter;
- returning only events older than a small settle window (for example 2 seconds), with a cursor of `(created_at, id)`;
- or a database-specific commit-order mechanism.

Explain the trade-off in the ADR. Add a concurrency test on PostgreSQL and MySQL that proves a polling consumer sees every event exactly once in cursor order, while many writers commit concurrently.

**Retention.** `events.retentionDays` (`FILEVORA_EVENTS_RETENTION_DAYS`, default `7`) prunes old events in the cleanup loop. A cursor older than the retention window returns a specific error (for example `EVENTS_CURSOR_EXPIRED`, HTTP 410), so a consumer knows it must resynchronize from current state instead of silently skipping.

**Real audit.** Every event carries `actor`. Decide in the ADR between two options, and implement the choice:
- (a) the event log is the audit trail, and `audit()` writes events, with internal-only event types if needed;
- (b) a separate `filevora_audit` table.

Either way, `audit()` stops being a no-op. Prefer (a), to avoid two tables that record the same facts.

### 4. Job events

Add event types for job outcomes that hosts care about: at least `job.failed` (final failure after all attempts) and `job.retried`. Add `job.succeeded` only if it is not redundant with `processing.completed` and similar events. They appear in the event log and, if configured, as webhooks. New event types are additive (consumers ignore unknown types, as the stability policy says).

## Public API (all additive)

### SDK (`filevora/server`)

**Jobs:**
- `files.listJobs(ctx, { state?, type?, fileId?, since?, limit?, cursor? }): Promise<Page<JobSummary>>`
- `files.getJob(jobId, ctx)`: exists today. Return the richer `JobSummary` additively.
- `files.retryJob(jobId, ctx): Promise<JobSummary>`
- `files.cancelJob(jobId, ctx)`: exists today.
- `files.reprocessFile(fileId, options, ctx): Promise<JobSummary>`
- `files.retryJobs(filter, ctx, { dryRun?, limit? }): Promise<RetryReport>`

**Events:**
- `files.listEvents(ctx, { after?, types?, fileId?, limit?, waitMs? }): Promise<{ events, nextCursor }>`
- `files.watchEvents(ctx, { after?, types? }): AsyncIterable<FilevoraEvent>`: an async iterator for in-process consumers, like `watchProgress`. It keeps its own cursor and handles reconnection.

### HTTP (`filevora/http`)

| Route | SDK |
| --- | --- |
| `GET /jobs?state=&type=&fileId=&since=&limit=&cursor=` | `listJobs` |
| `GET /jobs/:jobId` | `getJob` |
| `POST /jobs/:jobId/retry` | `retryJob` |
| `POST /jobs/:jobId/cancel` | `cancelJob` |
| `POST /jobs/retry` with a filter body | `retryJobs` |
| `POST /files/:fileId/reprocess` | `reprocessFile` |
| `GET /events?after=&types=&fileId=&limit=&wait=` | `listEvents`, with optional **long polling**: `wait` up to e.g. 30 s returns as soon as a new event exists or the wait ends. Use Redis pub/sub as the wake-up hint and the database as the source of truth |

- Choose whether to also offer `GET /events/stream` (SSE) in this release, consistent with how progress SSE works. If you add it, it must resume from `Last-Event-ID`.
- Check that `/jobs/retry` cannot collide with `/jobs/:jobId`, and extend the route-ordering test.
- **Authorization:** each route has its own `authorize` operation: `jobs.read`, `jobs.retry`, `jobs.cancel`, `jobs.retry.bulk`, `files.reprocess`, `events.read`. Document a recommended policy: end users may see and retry jobs for their own files, while bulk retry and the tenant event log are admin operations.

### CLI

- `filevora jobs list [--tenant] [--state failed] [--type] [--json]`
- `filevora jobs retry <jobId>`
- `filevora jobs retry --failed [--type] [--error-code] [--since] [--tenant | --all-tenants] [--dry-run] [--limit]`
- `filevora jobs cancel <jobId>`
- `filevora reprocess <fileId> [--only-failed] [--describe]`
- `filevora events tail [--tenant] [--after] [--types] [--json]`: follows the log, which is useful in development without a public URL
- `filevora events replay --to <webhookUrl> --after <cursor>`: re-sends logged events to a webhook target with fresh signed URLs. This is for recovering a consumer that was down. Make it opt-in and loopback-safe under the existing webhook URL rules.

Add all of them to `schemas/cli-output.schema.json` and `docs/reference/cli.md`.

### MCP

Add read-only tools `list_jobs`, `get_job`, `list_events`, and, if the MCP server has tenant context and authorization, `retry_job`. Never add bulk retry or replay to MCP.

### Doctor and metrics

`filevora doctor` reports:
- counts of failed jobs (last 24 h), stuck jobs, and lost jobs
- the Redis failed-set size vs the configured retention
- the event-log size and the age of its oldest row
- a warning when webhooks are configured but delivery jobs keep failing

If an operator metrics hook exists, expose the same numbers. Otherwise list it as future work.

## Configuration (additive, `FILEVORA_*` naming)

| Option | Env var | Default | Notes |
| --- | --- | --- | --- |
| `jobs.historyDays` | `FILEVORA_JOB_HISTORY_DAYS` | `30` | Prunes finished job rows |
| `jobs.failedRetentionDays` | `FILEVORA_JOB_FAILED_RETENTION_DAYS` | `7` | Removes failed jobs from BullMQ. The DB keeps the history |
| `events.retentionDays` | `FILEVORA_EVENTS_RETENTION_DAYS` | `7` | Prunes the event log |
| `events.maxWaitSeconds` | `FILEVORA_EVENTS_MAX_WAIT_SECONDS` | `30` | Upper bound for long polling |

Update the Zod schema, the env mapping, `schemas/config.schema.json`, `docs/configuration.md`, `.env.example`, the init templates, and the safe-defaults table in `docs/stability.md`.

## Documentation

- **`docs/jobs.md`**, covering:
  - the job lifecycle and states, including `lost`
  - what each job type does
  - retry vs reprocess vs bulk retry, with examples ("FFmpeg was missing, now fixed")
  - idempotency
  - redaction
  - history and Redis retention
- **`docs/events.md`**, covering:
  - the event log as an alternative to webhooks
  - polling with a cursor, a sample consumer loop that stores its cursor, and long polling
  - `watchEvents`
  - delivery guarantees: at-least-once, ordering per tenant, deduplication by event id
  - the payload difference vs webhooks (no URLs: call `getDeliveryUrls`)
  - retention and `EVENTS_CURSOR_EXPIRED`
  - `events tail` for local development
  - `events replay`
- **`docs/agents/jobs.md` and `docs/agents/events.md`**: the short agent versions.
- **Skill rows:**
  - "processing failed / retry" → `retryJob` / `reprocessFile`
  - "no public webhook URL" → the event log with `listEvents` or `watchEvents`
- **Skill stop condition:** never use bulk retry across tenants from an app request; it is an operator CLI action.
- **Other docs:**
  - README feature list
  - `llms.txt` and `llms-full.txt`
  - webhook docs (event ids shared with the log, delivery driven from the outbox, failed deliveries visible as jobs)
  - `docs/reference/events.md` (event log payload schema)
  - `docs/agents/production-checklist.md` (retention values, monitoring failed jobs, consumer cursor storage)
  - OpenAPI and the reference pages
  - doc pages for every new error code
- **JSON schemas:** `schemas/job-summary.schema.json` and `schemas/event-log-entry.schema.json`, generated or validated in tests.
- **Manifest:**
  - add `jobManagement` and `eventLog` with status `tested`
  - add `jobs` and `event_log` to `filevora.integration.json` and to the integration ↔ capabilities mapping
  - regenerate with `pnpm manifest`
- **ADR** (next free number), covering:
  - job records in the DB vs BullMQ-only
  - retry vs new job
  - reconciliation and `lost`
  - outbox and transactional writes
  - the cursor-ordering approach and why
  - no URLs in stored payloads
  - shared event ids and webhook delivery from the outbox
  - the audit decision
  - retention
  - rejected alternatives (scanning BullMQ, storing signed URLs, auto-increment cursors)
- **`CHANGELOG.md`, `Unreleased` (to be released as 1.3.0):**
  - Added: jobs API, reprocess, bulk retry, event log, long polling, CLI, MCP
  - Fixed: failed jobs accumulating in Redis without bound; events lost when no webhook was configured or when notify failed; audit records silently discarded

## Tests

Name files by topic (`jobs.test.ts`, `job-retry.test.ts`, `reprocess.test.ts`, `events.test.ts`, `events-cursor.test.ts`, `outbox.test.ts`, …). Cover at least:

1. Each job type writes a job row on enqueue and updates it on start, retry-scheduled, success, final failure, and cancel.
2. `listJobs` filters by state, type, and file, paginates, and never shows another tenant's jobs.
3. No job API output contains a webhook secret, signed URL, S3 key, or connection string. Seed them and assert they are absent.
4. A failed job can be retried: a new job with `retry_of` is created, succeeds after the cause is fixed (for example a fake missing FFmpeg that becomes available), and the file ends `ready` without duplicate versions.
5. Retry is refused for a trashed or purged file, for a running job, and for a stale job.
6. `reprocessFile` with `onlyFailed` re-runs only the missing versions. A second call while one is active returns the same job.
7. Bulk retry respects the filter, the limit, `dryRun`, and the tenant scope.
8. Reconciliation marks a job `lost` when its BullMQ job disappears or exceeds the timeout. A lost job can be retried.
9. Failed jobs are removed from BullMQ after `failedRetentionDays`, while the DB row remains. Finished job rows are pruned after `historyDays`.
10. Every lifecycle action writes exactly one event, with webhooks configured and without them.
11. Transactionality: a state change that rolls back leaves no event. A committed one always has its event, including when the webhook enqueue fails.
12. Event payloads contain no URLs. The webhook body for the same event has the same `eventId` and still contains URLs.
13. **Cursor correctness under concurrency** on SQLite, PostgreSQL, and MySQL: many concurrent writers and one polling consumer, which sees every event exactly once in cursor order.
14. Long polling returns early when an event arrives and returns empty at the wait limit. `wait` is capped by `maxWaitSeconds`.
15. A cursor older than retention returns `EVENTS_CURSOR_EXPIRED`.
16. `watchEvents` resumes after a simulated disconnect without gaps or duplicates.
17. `events replay` re-sends events with fresh URLs, and respects webhook URL safety rules.
18. `audit()` now persists, and audit or actor data is readable as the ADR decides.
19. Authorization: each new route calls `authorize` with its own operation, and a deny returns 403.
20. The upgrade test: a 1.2.x database migrates to 1.3 additively, and rerunning migrate is a no-op.
21. The doc-honesty tests pass with every new route, env var, CLI command, schema, error code, and capability.

## Ground rules

- Additive only. No renames or removals. No change to existing defaults, error codes, HTTP statuses, or the webhook body and `schemaVersion`. The webhook body keeps its URLs.
- Never publish. Never run `pnpm release`. Do not change the package version. The maintainer releases 1.3.0.
- Edit `capabilities.hand.json` and regenerate. Never edit generated files by hand.
- `pnpm run ci`, `pnpm test` (with `REDIS_URL`), `pnpm test:docker`, and `pnpm run recipes` must pass.
- Commit in logical steps, in this order:
  1. migrations
  2. job records and worker transitions
  3. reconciliation and retention
  4. retry, cancel, reprocess, and bulk retry
  5. the event-log outbox and the audit fix
  6. webhook delivery from the outbox
  7. HTTP, SDK, long polling, CLI, and MCP
  8. docs, schemas, manifest, and skill
  9. CHANGELOG

## Final report

At the end, report:

- what changed, per commit
- the list of job types found and how each records its state
- every place where an event is written, and whether it is transactional or at-least-once
- the cursor approach chosen and the concurrency test results
- every deviation from this prompt and why
- open questions for the maintainer
