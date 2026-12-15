# ADR 0040: Bulk operations and ZIP archives

Status: Accepted  
Date: 2026-12-15  
Related: [ADR 0032](0032-stability-policy.md), [ADR 0033](0033-trash-and-restore.md), [ADR 0035](0035-jobs-and-event-log.md), [ADR 0038](0038-mcp-server.md), [ADR 0039](0039-content-dedup.md)

## Context

Hosts need to change many files at once (trash, restore, purge, tags, visibility, favorites, reprocess) without N sequential HTTP calls, and to download many originals as one ZIP for backup or export. Today `trashMany`, `restoreMany`, and `POST /files/batch` cap at `defaults.maxFilesPerBatch` (default 10) and stay unchanged for compatibility.

1.8.0 adds bulk operations with list-query or explicit id selection, sync and async execution, and short-lived ZIP archive URLs that stream from object storage. This is an additive minor under [ADR 0032](0032-stability-policy.md).

## Decision

### Compatibility

- `POST /files/batch`, `POST /files/trash`, `POST /files/restore`, `trashMany`, `restoreMany`, and `FILEVORA_MAX_FILES_PER_BATCH` (default 10) stay as they are. Bulk APIs are new surfaces with separate limits.
- `BatchFileOpResult` is unchanged. Bulk uses `BulkItemResult` with an optional `changed` flag.

### Selection

- Input is **`fileIds`** OR **`filter`** (same fields as `GET /files` / `ListQueryInput`), never both. Ids are deduped and tenant-scoped.
- **Filter** resolves to a fixed id snapshot at start via the internal list path (`parseListQuery`, `listFileIds`). Snapshot semantics: the set is frozen at resolution time; rows created later are not included; trashed/purged rows follow the filter’s `trashed` parameter.
- Filter requires **`expectedCount`** with **exact** equality to the resolved length unless the ADR documents tolerance (default: **exact**). Mismatch → `BULK_SELECTION_CHANGED` before any mutation.
- Empty filter is refused unless **`allowAll: true`** (broad “match everything in tenant” guard).
- **Purge** requires `confirm: 'permanently-delete'`. Filter-based purge requires `expectedCount`. Bulk purge is not exposed on MCP ([ADR 0038](0038-mcp-server.md)).
- **Order:** preserve input order for `fileIds`; ascending `fileId` for filter snapshots.

### Authorization

Per-item operations match today’s HTTP and service paths:

| Bulk op | Per-item `FileOperation` |
| --- | --- |
| trash | `file.trash` |
| restore | `file.restore` |
| purge | `file.purge` |
| tags / attrs / visibility / favorite / libraryHidden | `file.visibility` |
| reprocess | `files.reprocess` |

Bulk-level gate (new): `bulk.trash`, `bulk.restore`, `bulk.purge`, `bulk.tags`, `bulk.attrs`, `bulk.visibility`, `bulk.favorite`, `bulk.libraryHidden`, `bulk.reprocess`.

Archives: `archive.create` on mint; per file prefer **`file.read`** (same as “may read bytes for delivery”), with optional batch callback:

```ts
authorizeMany?: (input: {
  principal: Principal;
  operation: FileOperation;
  files: FileRecord[];
  request?: Request;
}) => Promise<Record<string, boolean>>;
```

When present, the engine batches loaded `FileRecord`s (e.g. 100) and merges decisions. When absent, use per-item `authorize`.

### Execution

- **Sync** when `mode` is `sync` or `auto` and `selection.length <= bulk.maxSyncItems` (default 100, max 500). Bounded concurrency `bulk.concurrency` (default 8) for storage-touching ops.
- **Async** when above `bulk.maxSyncItems`, when `mode: 'async'`, or when selection exceeds `bulk.maxItems` → `BULK_TOO_LARGE`. Async jobs use durable type `bulk` in `filevora_jobs` plus BullMQ, with progress on `filevora_bulk_runs`.
- **Time budget:** if sync work cannot finish within a safe HTTP budget (~55s internal), **fall back to async** and return `{ jobId, bulkId }` rather than hanging the request (documented in `docs/bulk.md`).
- **Idempotency:** `idempotencyKey` + tenant + principal + canonical body hash → replay prior result or `IDEMPOTENCY_CONFLICT`. Stored on **`filevora_bulk_runs`** (`idempotency_key` + unique `(tenant_id, idempotency_key)` when key is non-null). No separate idempotency table.
- **Atomic:** opt-in `atomic: true` only for DB-only ops (tags, attrs, favorite, libraryHidden). Refused for trash, purge, visibility, reprocess → `BULK_ATOMIC_REFUSED`.
- **No bulk SQL shortcuts.** Every item calls existing single-file methods (`trashFile`, `purgeFile`, `addTags`, …).

### ZIP archives

- Mint stores a row in **`filevora_archives`** with resolved items `{ fileId, version, storageKey, bytes, entryName }`, mode `stream` or `prepared`, status, expiry, optional `prepared_key`.
- Token: HMAC like content delivery; route `GET /content/archive/:token` registered **before** `/content/:token` and HLS routes.
- **Writer:** in-repo streaming ZIP (**STORE** only in 1.8.0), UTF-8 entry names, data descriptors, **Zip64** when needed, streaming CRC-32. No new required runtime dependency. **Deflate-by-default is rejected** for 1.8.0.
- **Revalidation** at stream start: reload rows, re-check authorization and trash state, recompute `Content-Length`, append denied rows to `skipped` / manifest. Mid-stream revocation aborts the stream and records telemetry (rare).
- **Rejected for 1.8.0:** client-side fetch of full ZIP body, file id lists in URLs, HTTP **Range** on archive responses.
- **Prepare mode** writes a temporary S3 object and serves it via prepared URL; TTL cleanup via `archive.preparedTtlHours` and job/worker hygiene.
- HLS versions excluded from archives. Text assets use `.txt` entry names. Version map + `strictVersion` supported at mint time.
- Concurrent streams per tenant: Redis counter `filevora:archive:streams:` capped by `archive.maxConcurrentPerTenant` (default 2); over limit → `RATE_LIMITED`.
- Hosts should size egress and reverse-proxy timeouts for multi‑gigabyte STORE archives (bandwidth / proxy cost note).

### Configuration

| Option | Env | Default |
| --- | --- | --- |
| `bulk.maxSyncItems` | `FILEVORA_BULK_MAX_SYNC_ITEMS` | 100 (max 500) |
| `bulk.maxItems` | `FILEVORA_BULK_MAX_ITEMS` | 10000 |
| `bulk.concurrency` | `FILEVORA_BULK_CONCURRENCY` | 8 |
| `archive.maxFiles` | `FILEVORA_ARCHIVE_MAX_FILES` | 1000 |
| `archive.maxBytes` | `FILEVORA_ARCHIVE_MAX_BYTES` | 10737418240 |
| `archive.maxConcurrentPerTenant` | `FILEVORA_ARCHIVE_MAX_CONCURRENT` | 2 |
| `archive.urlTtlSeconds` | `FILEVORA_ARCHIVE_URL_TTL_SECONDS` | 900 (max 86400) |
| `archive.preparedTtlHours` | `FILEVORA_ARCHIVE_PREPARED_TTL_HOURS` | 24 |

### Data model (additive migrate)

**`filevora_bulk_runs`**

| Column | Meaning |
| --- | --- |
| `id` | `createId('blk')` |
| `tenant_id`, `principal_id` | scope and actor |
| `operation` | bulk op name (`trash`, `tags`, …) |
| `mode` | `sync` \| `async` |
| `state` | `pending` \| `running` \| `succeeded` \| `failed` \| `cancelled` |
| `selection_json` | ids or filter snapshot metadata |
| `params_json` | op-specific params |
| `report_json` | null until done; per-item results |
| `job_id` | nullable link to `filevora_jobs` |
| `idempotency_key` | nullable |
| `created_at`, `updated_at`, `finished_at` | |

Unique `(tenant_id, idempotency_key)` where key is not null (SQLite/Postgres partial index; MySQL allows multiple NULL keys).

**`filevora_archives`**

| Column | Meaning |
| --- | --- |
| `id` | `createId('arc')` |
| `tenant_id`, `principal_id` | |
| `status` | `active` \| `preparing` \| `ready` \| `failed` \| `cancelled` \| `expired` |
| `mode` | `stream` \| `prepared` |
| `items_json`, `skipped_json` | resolved entries |
| `total_bytes`, `filename` | |
| `manifest_included` | boolean |
| `prepared_key` | nullable S3 key for prepare mode |
| `expires_at` | URL / row lifetime |
| `created_at`, `updated_at` | |

Index `(tenant_id, status, expires_at)`.

Migrate creates tables and indexes only. Existing deployments run `filevora migrate` before enabling bulk or archives.

### MCP (1.6.0 rules)

- `bulk_update_files` (write): tags/attrs/visibility/favorite/libraryHidden only; **ids only**; cap 100; no purge/trash/filter.
- `create_archive_url` (delivery): TTL capped like other delivery tools.
- No bulk purge tool.

### Error codes (minimum)

`BULK_SELECTION_CHANGED`, `BULK_TOO_LARGE`, `BULK_ATOMIC_REFUSED`, `ARCHIVE_TOO_LARGE`, plus existing `RATE_LIMITED`, `IDEMPOTENCY_CONFLICT`, `FORBIDDEN`, `FILE_NOT_FOUND` where applicable.

## Consequences

- New config, tables, types, and error codes land in 1.8.0 step 01; runtime behavior ships in later steps.
- Operators must run migrate and tune bulk/archive limits before exposing new routes.
- Large ZIP streams increase egress and proxy load; prepare mode trades disk for repeat downloads.