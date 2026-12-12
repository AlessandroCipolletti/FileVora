# Event log

A queryable, durable outbox of file lifecycle events. Use it when you have no public webhook URL (local development, internal networks, serverless consumers) or when you need to replay or reconcile what you missed.

Decision record: [ADR 0035](../adr/0035-jobs-and-event-log.md). Agent short form: [docs/agents/events.md](agents/events.md). Webhook wire format: [docs/reference/events.md](reference/events.md).

## Always recorded

Every lifecycle event is written to `filevora_events` whether or not a webhook target is configured. Prefer the same transaction as the state change (outbox). Where that is impossible (worker completion across systems), the event is written with the job-row update (at-least-once).

Webhook delivery is **driven from the outbox**: the row exists first, then the webhook job references the same `eventId`. Failed deliveries appear as `webhook` jobs.

## Payload difference vs webhooks

| Channel | Signed URLs |
| --- | --- |
| Event log (`listEvents` / `watchEvents`) | **No** — versions keep name, mime, bytes, dimensions only |
| Live webhook POST | **Yes** — unchanged `schemaVersion: 1` body |

Consumers that need URLs call `getDeliveryUrls` / `POST /files/:fileId/delivery` with a fresh TTL. Deduplicate across channels with `eventId` / event `id` (they are the same).

## Cursor and ordering

Poll with `after=<cursor>`. The cursor is `(created_at, id)`. Production returns only rows older than a **2 second settle window** so concurrent commits cannot leave gaps. Trade-off: up to ~2s visibility latency; identical behavior on SQLite, PostgreSQL, and MySQL.

Guarantees: **at-least-once**, ordered per tenant, dedupe by event id.

A cursor older than `events.retentionDays` returns `EVENTS_CURSOR_EXPIRED` (HTTP 410). Resynchronize from current file state, then resume with a fresh cursor.

## APIs

| Need | Call |
| --- | --- |
| Poll | `files.listEvents(ctx, { after?, types?, fileId?, limit?, waitMs? })` · `GET /events` |
| Long poll | `wait` / `waitMs` up to `events.maxWaitSeconds` (default 30). Redis pub/sub is a wake hint; the DB is source of truth |
| In-process stream | `files.watchEvents(ctx, { after?, types? })` — keeps its own cursor |
| Local follow | `filevora events tail --tenant <id> [--after] [--types] [--json]` |
| Replay to a URL | `filevora events replay --tenant <id> --to <url> --after <cursor> [--secret]` (opt-in; loopback-safe under webhook URL rules) |

Authorize: `events.read` (typically admin / service principal).

## Retention

| Knob | Env | Default |
| --- | --- | --- |
| `events.retentionDays` | `FILEVORA_EVENTS_RETENTION_DAYS` | `7` |
| `events.maxWaitSeconds` | `FILEVORA_EVENTS_MAX_WAIT_SECONDS` | `30` |

## Audit

The event log is the audit trail (ADR option a). `audit()` writes internal types such as `audit.file.trash` with `actor`. There is no separate `filevora_audit` table.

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
