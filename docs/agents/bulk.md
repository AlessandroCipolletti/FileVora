# Bulk operations (agent)

Full guide: [docs/bulk.md](../bulk.md). ADR: [0040](../../adr/0040-bulk-operations-and-zip-archives.md).

## Pick the right path

| Host need | What to call |
| --- | --- |
| Tag or metadata many files | `files.bulk({ operation: 'tags' \| 'attrs' \| …, fileIds })` or filter + `expectedCount` |
| Trash / restore many | `POST /files/bulk/trash` / `restore` · `files.bulk` |
| Legal erasure at scale | `bulk` purge with `confirm: 'permanently-delete'` — not MCP |
| Long-running selection | `mode: 'async'` or `auto` above `bulk.maxSyncItems` · poll `getBulk` / `GET /bulk/:bulkId` |
| Undo batch (≤10 ids) | Legacy `POST /files/trash` body `{ fileIds }` — unchanged limits |

## Stop conditions

- Filter without `expectedCount` (unless `allowAll: true`) → refuse before snapshot
- `atomic: true` with async mode → `INVALID_CONFIG`
- `atomic: true` for trash, purge, visibility, reprocess → `BULK_ATOMIC_REFUSED`
- MCP: only `bulk_update_files` (ids, ≤100, metadata ops) — never purge/trash/filter bulk

## Events for consumers

Subscribe to `bulk.started` / `bulk.completed` for rollups; join per-file `audit.*` / `file.trashed` via `payload.details.bulkId` when present.