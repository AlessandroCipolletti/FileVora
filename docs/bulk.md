# Bulk operations

Apply trash, restore, purge, tags, attrs, visibility, favorite, library-hidden, or reprocess to many files in one request. Selection is either an explicit `fileIds` list or the same filter object as `GET /files` (a fixed id snapshot at start). Decision record: [ADR 0040](../adr/0040-bulk-operations-and-zip-archives.md).

## Modes

| Mode | When |
| --- | --- |
| `auto` (default) | Sync when `selection.length <= bulk.maxSyncItems` (default 100), else async job |
| `sync` | Always inline (refused above `maxSyncItems`) |
| `async` | Always enqueue a durable `bulk` job |

When sync work cannot finish within about **55 seconds**, Filevora **falls back to async** automatically and returns `{ bulkId, jobId }` with partial progress saved on the bulk run (same as choosing async up front for large selections).

## HTTP and SDK

| Operation | Route | SDK |
| --- | --- | --- |
| Any bulk op | `POST /files/bulk/<operation>` | `files.bulk(input, ctx)` |
| Poll report | `GET /bulk/:bulkId` | `files.getBulk(bulkId, ctx)` |

Authorize `bulk.<operation>` for the request plus per-file operations (`file.trash`, `file.visibility`, `files.reprocess`, …). Optional `authorizeMany({ principal, operation, files })` on the handler batches per-file decisions; denied items are `FORBIDDEN` and skipped.

Filter-based selection requires `expectedCount` (exact match to the snapshot size) unless `allowAll: true` for an intentional full-tenant sweep. A mismatch returns `BULK_SELECTION_CHANGED` without side effects. Purge requires `confirm: 'permanently-delete'` and never runs through MCP.

**Idempotency:** `idempotencyKey` with the same body replays the prior result; the same key with a different body returns `IDEMPOTENCY_CONFLICT`.

**Atomic mode:** `atomic: true` applies only to sync DB-only operations (tags, attrs, favorite, libraryHidden) inside one database transaction; one failure rolls back all items. Refused for trash, purge, visibility, reprocess, and async runs.

A 10,000-file bulk trash still emits one `file.trashed` (and webhook, if configured) **per file** — plan for webhook queue volume.

Legacy id-list helpers `POST /files/batch` (read), `POST /files/trash`, and `POST /files/restore` stay limited to `FILEVORA_MAX_FILES_PER_BATCH` (default 10); use the bulk API for larger selections.

## Events

- `bulk.started` — summary counts only (`bulkId`, `operation`, `mode`, `total`, optional `jobId`).
- `bulk.completed` — summary only (`succeeded`, `failed`, `skipped`, `state`); no per-file id lists.
- Per-file lifecycle and `audit.*` rows are unchanged; when the change runs inside a bulk execution, `audit` payloads include `details.bulkId`.

## Limits

See [configuration.md](configuration.md) (`bulk.maxSyncItems`, `bulk.maxItems`, `bulk.concurrency`). `POST /files/batch` and `POST /files/trash` batch limits are unchanged.

Agent short form: [docs/agents/bulk.md](agents/bulk.md).