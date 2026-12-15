# Bulk operations

Apply trash, restore, purge, tags, attrs, visibility, favorite, library-hidden, or reprocess to many files in one request. Selection is either an explicit `fileIds` list or the same filter object as `GET /files` (a fixed id snapshot at start). Decision record: [ADR 0040](../adr/0040-bulk-operations-and-zip-archives.md).

## Modes

| Mode | When |
| --- | --- |
| `auto` (default) | Sync when `selection.length <= bulk.maxSyncItems` (default 100), else async job |
| `sync` | Always inline (refused above `maxSyncItems`) |
| `async` | Always enqueue a durable `bulk` job |

Large sync workloads that cannot finish within a safe HTTP budget should switch to async and return `{ bulkId, jobId }` rather than hanging the connection (host proxies may use shorter timeouts than Filevora).

## HTTP and SDK

| Operation | Route | SDK |
| --- | --- | --- |
| Any bulk op | `POST /files/bulk/<operation>` | `files.bulk(input, ctx)` |
| Poll report | `GET /bulk/:bulkId` | `files.getBulk(bulkId, ctx)` |

Authorize `bulk.<operation>` for the request plus per-file operations (`file.trash`, `file.visibility`, `files.reprocess`, …). Filter-based selection requires `expectedCount` (exact match to the snapshot size) unless `allowAll: true` for an intentional full-tenant sweep. Purge requires `confirm: 'permanently-delete'` and never runs through MCP.

## Events

- `bulk.started` — summary counts only (`bulkId`, `operation`, `mode`, `total`, optional `jobId`).
- `bulk.completed` — summary only (`succeeded`, `failed`, `skipped`, `state`); no per-file id lists.
- Per-file lifecycle and `audit.*` rows are unchanged; when the change runs inside a bulk execution, `audit` payloads include `details.bulkId`.

## Limits

See [configuration.md](configuration.md) (`bulk.maxSyncItems`, `bulk.maxItems`, `bulk.concurrency`). `POST /files/batch` and `POST /files/trash` batch limits are unchanged.

Agent short form: [docs/agents/bulk.md](agents/bulk.md).