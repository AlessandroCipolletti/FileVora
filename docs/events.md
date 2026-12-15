# Event log

A queryable, durable outbox of file lifecycle events. Use it when you have no public webhook URL (local development, internal networks, serverless consumers) or when you need to replay or reconcile what you missed.

Decision record: [ADR 0035](../adr/0035-jobs-and-event-log.md). Agent short form: [docs/agents/events.md](agents/events.md). Webhook wire format: [docs/reference/events.md](reference/events.md).

## Always recorded

Every lifecycle event is written to `filevora_events` whether or not a webhook target is configured. Prefer the same transaction as the state change (outbox). Where that is impossible (worker completion across systems), the event is written with the job-row update (at-least-once).

Webhook delivery is **driven from the outbox**: the row exists first, then the webhook job references the same `eventId`. Failed deliveries appear as `webhook` jobs.

### Call-site guarantees

Every place that writes an event, and what a consumer can rely on:

| Write path | Guarantee |
| --- | --- |
| `audit.*` inside upload completion / trash / restore / purge / emptyTrash / session.create | **Transactional** — same SQL transaction as the mutation; a rollback leaves no event |
| `file.trashed`, `file.restored`, `file.purged` (user trash, restore, purge, emptyTrash) | **Transactional** — written inside the mutation's transaction; the webhook push is enqueued after commit |
| Worker final failure: file row (`failed` / `quarantined`) + job row + `processing.failed` + `job.failed` | **Transactional** — one transaction; a rollback leaves none of them |
| Worker success for `test.hold` and `pdf.split`: file row + job row + `processing.completed` | **Transactional** — one transaction |
| Worker success for `preset`, `recipe`, `transform`, `pdf.merge`: job row + `processing.completed` / `transform.completed` | **Transactional with the job row.** The processor stores variants and the file row first (object storage and SQL cannot share a transaction). If the terminal transaction fails, the job stays active, reconciliation marks it `lost`, and a retry produces the event |
| `description.completed` / `description.failed`: description file state + `describe` job row + event | **Transactional** — one transaction |
| `upload.completed` | **At-least-once after commit.** It follows the malware-scan verdict, a separate step after the upload transaction; the transactional record of the upload itself is `audit.upload.complete` |
| `file.trashed` from the retention sweep (`trashForRetention`) | **At-least-once after commit** — the sweep updates rows without a wrapping transaction |
| `job.retried` (`retryJob` / `retryJobs`) | **At-least-once** — written after the new job is enqueued in BullMQ (Redis cannot join the SQL transaction) |
| Webhook delivery | Always **after** the event row commits, with the same `eventId`. A failed enqueue never removes the event; a failed delivery is a `webhook` job (`WEBHOOK_DELIVERY_FAILED`) |

A worker DB write failure never crashes the job. Filevora emits a process warning (`FILEVORA_JOB_WRITE_FAILED`, outside `env: test`) and reconciliation repairs the row.

## Payload difference vs webhooks

| Channel | Signed URLs |
| --- | --- |
| Event log (`listEvents` / `watchEvents`) | **No** — versions keep name, mime, bytes, dimensions only |
| Live webhook POST | **Yes** — unchanged `schemaVersion: 1` body |

Consumers that need URLs call `getDeliveryUrls` / `POST /files/:fileId/delivery` with a fresh TTL.

Experimental HLS output ([docs/hls.md](hls.md)): when a file has an HLS package, `versions.hls` in the webhook body carries the master playlist `url` (valid `hls.urlTtlSeconds`) and an additive `hls` object (`packageId`, `segmentSeconds`, `segmentFormat`, `audio`, `renditions`). Stored events keep the `hls` object without the URL. Deduplicate across channels with `eventId` / event `id` (they are the same).

## Events written through MCP

Writes made by the MCP server (experimental data tools, [docs/mcp.md](mcp.md)) call the same service methods as HTTP, so they write the same events with the same names, `actor` = the MCP principal id. Stored event rows written during an MCP call also carry `payload.via: "mcp"` (`files.listEvents`, `GET /events`, `GET /events/stream`, MCP `list_events`). Webhook bodies are unchanged and never carry `via`, and rows the worker writes later (for example `processing.completed` after an MCP `import_from_url`) do not carry it either: they are not written during the MCP call.

## Cursor and ordering

Poll with `after=<cursor>`. The cursor is `(created_at, id)`. Production returns only rows older than a **2 second settle window** so concurrent commits cannot leave gaps. Trade-off: up to ~2s visibility latency; identical behavior on SQLite, PostgreSQL, and MySQL.

Guarantees: **at-least-once**, ordered per tenant, dedupe by event id.

A cursor older than `events.retentionDays` returns `EVENTS_CURSOR_EXPIRED` (HTTP 410). Resynchronize from current file state, then resume with a fresh cursor.

## APIs

| Need | Call |
| --- | --- |
| Poll | `files.listEvents(ctx, { after?, types?, fileId?, limit?, waitMs? })` · `GET /events` |
| Long poll | `wait` / `waitMs` up to `events.maxWaitSeconds` (default 30). Returns as soon as a visible event exists, or empty when the wait ends. Redis pub/sub is a wake hint (published after commit); the DB is source of truth, so a missed or early wake only delays the answer, it never loses an event |
| In-process stream | `files.watchEvents(ctx, { after?, types?, fileId?, signal? })` — keeps its own cursor |
| Server-Sent Events | `GET /events/stream?after=&types=&fileId=` — each message is `id: <cursor>` + `data: <event JSON>`; a reconnecting `EventSource` resumes from `Last-Event-ID` (the header wins over `?after=`). An expired cursor answers `410` before the stream opens. `: keepalive` comments every 15 s |
| Local follow | `filevora events tail --tenant <id> [--after] [--types] [--json]` |
| Replay to a URL | `filevora events replay --tenant <id> --to <url> --after <cursor> [--secret]` (opt-in; loopback-safe under webhook URL rules) |

Authorize: `events.read` for both `GET /events` and `GET /events/stream` (typically admin / service principal).

## Retention

| Knob | Env | Default |
| --- | --- | --- |
| `events.retentionDays` | `FILEVORA_EVENTS_RETENTION_DAYS` | `7` |
| `events.maxWaitSeconds` | `FILEVORA_EVENTS_MAX_WAIT_SECONDS` | `30` |

## Audit

The event log is the audit trail (ADR option a). `audit()` writes internal types such as `audit.file.trash` with `actor`. There is no separate `filevora_audit` table.

## Bulk and archives (1.8.0)

| Type | When |
| --- | --- |
| `bulk.started` | A bulk run begins (sync inline or async worker); payload has counts and `bulkId`, not file id lists |
| `bulk.completed` | Terminal bulk summary (`succeeded`, `failed`, `skipped`, `state`) |
| `archive.prepared` | Prepared-mode archive object is ready on storage |

Per-file `file.trashed` / `audit.*` events are unchanged. When the mutation ran inside a bulk execution, `audit` payloads include `details.bulkId`. Guides: [bulk.md](bulk.md), [archives.md](archives.md).

## Folders (1.10)

Event log only. These names are not webhook events (`WEBHOOK_EVENT_NAMES` is unchanged). Payloads carry ids only: no signed URLs, no object keys, no counts. Unknown names stay safe to store and to ignore.

| Type | Payload | `file_id` column |
| --- | --- | --- |
| `folder.created` | `{ folderId, parentId }` | null |
| `folder.renamed` | `{ folderId }` | null |
| `folder.moved` | `{ folderId, parentId }` | null |
| `folder.trashed` | `{ folderId }` | null |
| `folder.restored` | `{ folderId }` | null |
| `folder.deleted` | `{ folderId }` | null |
| `file.moved` | `{ fileId }` | the file id |
| `file.renamed` | `{ fileId }` | the file id |

`parentId` is present when a parent id is the point of the event (`folder.created`, `folder.moved`). Progress events and webhook bodies for existing file events may also include optional `parentId` (the file's folder, or `null` at the root). `schemaVersion` stays `1`. Guide: [docs/agents/folders.md](agents/folders.md).

## Sample consumer loop

```ts
let after: string | undefined = loadCursor(); // persist between runs
for (;;) {
  const page = await files.listEvents(ctx, {
    after,
    waitMs: 25_000,
    limit: 100,
  });
  for (const event of page.events) {
    await handle(event); // idempotent on event.id
  }
  if (page.nextCursor) {
    after = page.nextCursor;
    saveCursor(after);
  }
}
```

## Browser or edge consumer (SSE)

```ts
// The host forwards cookies/Authorization; EventSource resends Last-Event-ID itself.
const source = new EventSource('/api/files/events/stream?types=processing.completed');
source.onmessage = (message) => {
  const event = JSON.parse(message.data); // FilevoraEvent, dedupe on event.id
  handle(event);
};
```

Server-side consumers that set headers can use `fetch` and pass `Last-Event-ID` (the last `id:` they processed) to resume.
