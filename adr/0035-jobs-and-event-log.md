# ADR 0035: Durable job records and a queryable event log

Status: Accepted  
Date: 2026-12-12  
Related: [ADR 0031](0031-versioned-events-and-webhooks.md), [ADR 0032](0032-stability-policy.md), [ADR 0033](0033-trash-and-restore.md), [ADR 0034](0034-tenant-usage-and-quotas.md)

## Context

Hosts operating Filevora in production need two capabilities that 1.2.0 does not provide:

1. **Job management.** See which processing jobs are queued, running, or failed for a tenant or file; understand failures; retry or cancel; reprocess a file after tooling is fixed.
2. **A queryable event log.** Read every file lifecycle event by polling with a cursor, as an alternative to webhooks (local development, internal networks, serverless consumers, replay).

Today:

- Jobs live only in Redis (BullMQ). There is no durable list, no HTTP for `getJob` / `cancelJob`, and no retry.
- Failed BullMQ jobs use `removeOnFail: false`, so Redis grows without bound.
- `notifyAssetEvent()` returns early when no webhook URL/secret is configured, so events are lost. Failures are swallowed.
- Webhook bodies embed signed delivery URLs (credentials with a TTL). Those must not be stored durably.
- Webhook job payloads in Redis contain the webhook secret; job APIs must never return payloads raw.
- `audit()` inserts into `audit_events`, but `host-sql` answers that INSERT with an empty no-op. Audit is silently discarded.

This ships as Filevora **1.3.0**, an additive minor under [ADR 0032](0032-stability-policy.md).

## Decision

### Durable job records (`filevora_jobs`)

BullMQ remains the execution engine. The host database table `filevora_jobs` is the **source of truth for listing and history**.

Columns: `id` (BullMQ job id), `tenant_id`, `file_id`, `type`, `state` (`queued | running | succeeded | failed | cancelled | lost`), `attempts`, `max_attempts`, `error_code`, `error_message` (redacted, length-capped), timestamps (`queued_at`, `started_at`, `finished_at`, `updated_at`), `retry_of`, `requested_by`, and a safe `descriptor_json` (type + non-secret inputs needed to retry).

Indexes: `(tenant_id, state, queued_at)`, `(tenant_id, file_id)`, `(state, updated_at)`.

**Writes:** row on enqueue; worker updates on start, attempt failure with retry scheduled, success, final failure, cancel. Prefer the same transaction as related file-row changes when one exists. A DB write failure in the worker must not crash the job; log and let reconciliation repair.

**Public projection:** APIs return `JobSummary` only (type, state, file, attempts, error code, redacted message, timestamps, `retryOf`, `requestedBy`). Never return job payloads, webhook secrets, signed URLs, S3 keys, or connection strings. `getJob` enrichments are additive; `result` is always omitted/null in the public projection.

**Job types recorded:** `preset`, `recipe`, `transform`, `pdf.merge`, `pdf.split`, `describe`, `webhook`, `test.hold` (test only). System scheduler jobs such as `retention` are not listed as tenant job history.

**Reconciliation** (cleanup loop): mark `queued`/`running` rows `lost` when missing from BullMQ, or running beyond `FILEVORA_JOB_TIMEOUT_SECONDS` plus a margin. Pre-1.3.0 BullMQ jobs without a DB row are ignored; history starts at 1.3.0.

**Retention:**

- `jobs.historyDays` / `FILEVORA_JOB_HISTORY_DAYS` (default `30`) prunes finished job rows.
- `jobs.failedRetentionDays` / `FILEVORA_JOB_FAILED_RETENTION_DAYS` (default `7`) removes failed jobs from BullMQ (`removeOnFail: { age }`). The DB keeps the history. This fixes unbounded Redis growth (CHANGELOG **Fixed**).

### Retry, cancel, reprocess

- **`retryJob`:** only for `failed`, `cancelled`, or `lost`. Enqueues a **new** job with `retry_of`; does not reopen the old one. Refuse when the file is trashed/purged, or when a newer job of the same kind already succeeded (stale). Idempotent variant writes (overwrite/skip, never duplicate).
- **`cancelJob`:** existing behavior, plus updates the job row; exposed over HTTP.
- **`reprocessFile`:** re-runs processing for `failed` / `partially_ready` / `ready`. Options: `preset`, `onlyFailed` (default true), `describe`. Does not create a second concurrent job for the same file and kind; returns the active job. Built on `process()` without changing `process()`'s public behavior.
- **`retryJobs`:** tenant-scoped bulk retry with filter, `limit`, `dryRun`. Cross-tenant bulk is CLI-only for operators.

New error codes include `JOB_NOT_RETRYABLE` and `EVENTS_CURSOR_EXPIRED` (HTTP 410).

### Event log outbox (`filevora_events`)

Always record lifecycle events whether or not a webhook target exists. Prefer writing the event in the **same transaction** as the state change (outbox). Where that is impossible (worker completion across systems), write the event in the same transaction as the job-row update (at-least-once). Call-site inventory: [docs/events.md](../docs/events.md#call-site-guarantees). `GET /events/stream` (SSE) shipped after 1.3.0; see the addendum below.

**Payload:** webhook envelope shape (`schemaVersion`, `eventId`, `event`, `timestamp`, `fileId`, state, versions metadata, …) **without signed URLs**. Version entries keep name, mime, bytes, dimensions; no `url`. Consumers call `getDeliveryUrls` for fresh URLs. Live webhook POSTs keep URLs unchanged.

**Shared id:** event row `id` equals webhook body `eventId`. Webhook delivery is **driven from the outbox**: row first, then webhook job references it. Failed deliveries appear as `webhook` jobs.

**Job events:** at least `job.failed` and `job.retried`. Omit `job.succeeded` when redundant with `processing.completed` / similar.

**Ordering / cursor (settle window):** pollers use `after=<cursor>` where the cursor is `(created_at, id)`. `listEvents` returns only rows with `created_at` older than a **2 second settle window**, ordered by `(created_at, id)`. This prevents missing events that commit after a later-id row was already observed.

Trade-off vs per-tenant sequence locks: settle window adds up to ~2s visibility latency and works identically on SQLite, PostgreSQL, and MySQL without dialect-specific `FOR UPDATE` counters. A concurrency test on PostgreSQL and MySQL proves exactly-once cursor delivery under concurrent writers.

**Retention:** `events.retentionDays` / `FILEVORA_EVENTS_RETENTION_DAYS` (default `7`). A cursor older than the retention window returns `EVENTS_CURSOR_EXPIRED` (410). Long poll wait is capped by `events.maxWaitSeconds` / `FILEVORA_EVENTS_MAX_WAIT_SECONDS` (default `30`); Redis pub/sub is a wake-up hint, the DB is source of truth.

### Audit = event log (option a)

The event log is the audit trail. `audit()` writes internal event types (for example `audit.session.create`, `audit.file.trash`) with `actor`, instead of the discarded `audit_events` INSERT. No separate `filevora_audit` table.

### Rejected alternatives

- **Scanning BullMQ for tenant lists:** the queue is shared across tenants; not a safe or efficient list API.
- **Storing signed URLs in the event log:** URLs are time-limited credentials.
- **Auto-increment or bare timestamp cursors:** concurrent commits can leave gaps for pollers.
- **Separate audit table:** duplicates the same facts as the outbox.

## Consequences

- Additive tables and indexes via `filevora migrate`; rerunning migrate is a no-op.
- New SDK methods, HTTP routes, CLI commands, and MCP read tools (see release docs).
- Webhook `schemaVersion: 1` body shape unchanged (still includes URLs on the wire).
- Package version is not bumped in this work; the maintainer releases 1.3.0.

## Addendum (Unreleased, after 1.3.2)

Recorded here rather than in a new ADR because it completes decisions this ADR already made; nothing above is reversed.

- **SSE ships.** `GET /events/stream` (operation `events.read`) streams the event log as Server-Sent Events, consistent with progress SSE. Each message carries `id: <cursor>`; a reconnect resumes from `Last-Event-ID` (header wins over `?after=`), so a client sees no gap and no duplicate. The cursor is validated before the stream opens, so an expired cursor still answers `410 EVENTS_CURSOR_EXPIRED`.
- **Terminal job writes are transactional.** The worker commits the job row, the lifecycle event, `job.failed` on final failure, and the file row where the worker owns it (final failure, `test.hold`, `pdf.split`, description state) in one SQL transaction. Webhook enqueue, the long-poll wake, and cache invalidation run after commit. For `preset` / `recipe` / `transform` / `pdf.merge` success, the processor writes variants and the file row before the terminal transaction (object storage cannot join it); if that transaction fails the job is reconciled to `lost` and a retry emits the event. `file.trashed` / `file.restored` / `file.purged` now commit inside the mutation's transaction. The full inventory lives in [docs/events.md](../docs/events.md#call-site-guarantees).
- **Long-poll wakes are hints only.** Wakes are published after commit; `listEvents` re-checks the database until a visible event exists or the wait ends, which also covers the settle window.
- **Failed BullMQ retention is swept explicitly.** `removeOnFail.age` is lazy in BullMQ and absent on pre-1.3 jobs, so the cleanup loop also runs `queue.clean(failedRetentionDays, …, 'failed')`.
- **`getJob` stays additive.** It keeps the `ProcessingJob` type and state vocabulary (`processing`), with `JobSummary` fields added; flipping its `state` to `running` would break 1.x callers.
- **Metrics hook: future work.** No operator metrics hook exists; doctor and `GET /health` expose the job and event-log numbers.
- **New error code** `WEBHOOK_DELIVERY_FAILED` for failed webhook jobs (previously an uncatalogued code).
