# Events Reference

Filevora emits two public, versioned event contracts: real-time processing progress over SSE (with JSON polling fallback) and optional signed HTTP webhooks. Both are part of the 1.0 public API and carry `schemaVersion: 1`.

Generated JSON Schemas:

- Progress event: [`schemas/progress-event.schema.json`](../../schemas/progress-event.schema.json)
- Webhook body: [`schemas/webhook-body.schema.json`](../../schemas/webhook-body.schema.json)

## Progress SSE (`GET /files/:fileId/progress`)

Consumed with `fetch` so the host `Authorization` header is preserved (see [ADR 0017](../../adr/0017-processing-progress-channel.md)). Pass `Accept: application/json` to poll a single snapshot instead of opening an SSE stream.

Each SSE `data:` frame (and JSON snapshot) is a `ProgressEvent`:

```json
{
  "schemaVersion": 1,
  "fileId": "file_...",
  "jobId": "job_...",
  "phase": "processing",
  "state": "ready",
  "percentage": 100,
  "etaMs": 0,
  "quiet": false,
  "terminal": true,
  "versions": {
    "_original": { "version": "_original", "status": "ready", "url": "https://..." },
    "thumbnail": { "version": "thumbnail", "status": "ready", "url": "https://..." }
  }
}
```

- `schemaVersion`: `1` on every emitted event.
- `fileId`: stable file id.
- `parentId`: folder id, or `null` when the file is at the root. Additive in 1.10. `schemaVersion` stays `1`.
- `jobId`: active processing job id, or `null`.
- `phase`: `"upload" | "download" | "processing"`.
- `state`: current upload or processing state string (for example `uploading`, `downloading`, `queued`, `processing`, `ready`, `partially_ready`, `failed`, `quarantined`, `deleted`).
- `percentage`: `0..100`, or `null` when indeterminate.
- `etaMs`: estimated milliseconds remaining, or `null`.
- `quiet`: `true` for fast jobs (images, documents) that emit only the terminal event.
- `terminal`: `true` when processing has finished and the stream will close (unless a requested description is still pending).
- `errorCode`: optional safe catalog error code when failed.
- `versions`: populated on terminal success when `baseUrl` is available; `_original` is preserved even if a derived encode fails.
- `description`: optional `{ status: "pending" | "done" | "failed", terminal: boolean, errorCode?: "DESCRIPTION_FAILED" }`, present only when a description was requested.

## Webhooks

Configure per-upload (`webhook: { url, secret? }`) or globally (`FILEVORA_WEBHOOK_URL`, `FILEVORA_WEBHOOK_SECRET`). Loopback targets are blocked in `production` unless `FILEVORA_WEBHOOKS_ALLOW_LOOPBACK=true`.

### Event types

- `upload.completed` — the original is stored and verified.
- `processing.completed` — processing finished and variants are published. Progress and webhook bodies may include `placeholder` on the file projection when configured (metadata only; not on delivery routes).
- `processing.failed` — processing failed (includes a safe catalog `errorCode`; never raw stack traces or secrets).
- `transform.completed` — an on-demand transform finished.
- `description.completed` / `description.failed` — optional Gemini description finished or failed (never changes the asset's `state` or `terminal`).
- `file.trashed` — the file entered trash (user trash, DELETE when `trash.enabled`, or retention grace). Includes optional `trashReason` (`user` | `retention`) and `purgeAfter`.
- `file.restored` — the file left trash and is live again.
- `file.purged` — the file was permanently removed from trash (explicit purge, empty trash, or the automatic expired-trash sweep). May include `trashReason` and `purgeAfter` from before the purge.
- `job.failed` — a processing job reached final failure after all attempts (includes `jobId`, `jobType`, safe `errorCode`).
- `job.retried` — a host retried a failed/cancelled/lost job (new job id + `retryOf`).
- `bulk.started` / `bulk.completed` — rollup for a bulk run (counts, `bulkId`, operation, mode, state; no per-file id lists). Per-file lifecycle events stay unchanged; `audit.*` may include `details.bulkId`.
- `archive.prepared` — a prepared-mode ZIP is ready in object storage (`archiveId`, file count, bytes, filename).

Event-log names that are not webhook events: `folder.created`, `folder.renamed`, `folder.moved`, `folder.trashed`, `folder.restored`, `folder.deleted`, `file.moved`, and `file.renamed`. Payloads carry ids only (no signed URLs). Folder events use `{ folderId }`, and `{ folderId, parentId }` when a parent id is the point of the event. The event row `file_id` stays null. `file.moved` and `file.renamed` use `{ fileId }` only. Unknown names stay safe to ignore. See [docs/events.md](../events.md#folders-110).

The same events are written to the durable event log (`filevora_events` / `files.listEvents`) whether or not a webhook URL is configured. Stored log payloads omit signed URLs; live webhook POSTs still include them. The log row `id` equals the webhook body's `eventId`. Event-log entry shape: [`schemas/event-log-entry.schema.json`](../../schemas/event-log-entry.schema.json). Job projections: [`schemas/job-summary.schema.json`](../../schemas/job-summary.schema.json). See [docs/events.md](../events.md).

Consumers must ignore unknown event types (see schema evolution below).

### Request headers and signature verification

Every webhook `POST` includes:

- `Content-Type: application/json`
- `X-Filevora-Event`: event type (matches `body.event`)
- `X-Filevora-Timestamp`: unix epoch seconds when the request was sent
- `X-Filevora-Signature`: `sha256=<hex>`, HMAC-SHA256 of `${timestamp}.${rawBody}` using the webhook secret

Verify incoming requests with `verifyWebhookSignature({ secret, body, timestamp, signature })` from `filevora/server`, passing the raw request body before JSON parsing.

### Webhook body (`WebhookBody`)

Every webhook body extends `ProgressEvent` with an event envelope:

```json
{
  "schemaVersion": 1,
  "eventId": "evt_...",
  "event": "processing.completed",
  "timestamp": "2026-12-11T12:00:00.000Z",
  "fileId": "file_...",
  "jobId": "job_...",
  "phase": "processing",
  "state": "ready",
  "percentage": null,
  "etaMs": null,
  "quiet": true,
  "terminal": true,
  "versions": {
    "_original": { "version": "_original", "status": "ready", "url": "https://..." },
    "thumbnail": { "version": "thumbnail", "status": "ready", "url": "https://..." }
  }
}
```

- `schemaVersion`: `1`.
- `parentId`: optional folder id on file events, or `null` at the root. Same `schemaVersion`.
- `eventId`: unique opaque id (`evt_...`) generated once per event; use it as an idempotency key across BullMQ delivery retries.
- `event`: webhook event type, matching `X-Filevora-Event`.
- `timestamp`: ISO-8601 UTC timestamp when the event was created.
- `trashReason` / `purgeAfter`: optional additive fields on trash lifecycle events (`file.trashed`, `file.purged`).

## Schema evolution rules

See [ADR 0031](../../adr/0031-versioned-events-and-webhooks.md).

- **Minor releases (`1.x`)** may add new optional fields to `ProgressEvent` or `WebhookBody`, and may add new webhook event types. Consumers must ignore unknown properties and unknown event types.
- **Major releases (`2.0+`)** are required to remove or rename fields, change existing field types, change the signature scheme, or bump `schemaVersion` above `1`.
