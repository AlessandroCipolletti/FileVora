---
name: "Filevora 1.8.0 — Bulk operations and ZIP archives"
overview: "Bulk file operations (id list or list-query filter, sync/async jobs, authorizeMany) and on-the-fly ZIP downloads (stream + optional prepare). Target 1.8.0. Additive only."
todos:
  - id: step-01
    content: "ADR 0040 + schema, config, types, error codes"
    status: completed
  - id: step-02
    content: "Bulk engine: selection, snapshot, sync per-item execution, results"
    status: completed
  - id: step-03
    content: "bulk.* authorize + authorizeMany on handler"
    status: completed
  - id: step-04
    content: "Async bulk job: chunks, resume, cancel, idempotency"
    status: completed
  - id: step-05
    content: "In-repo streaming ZIP writer (STORE, Zip64, descriptors) + format tests"
    status: completed
  - id: step-06
    content: "Archive mint, token, stream route, revalidation, limits"
    status: completed
  - id: step-07
    content: "Archive prepare mode job + cleanup TTL"
    status: completed
  - id: step-08
    content: "HTTP routes, SDK exports, client downloadArchive, React hook, CLI, MCP"
    status: completed
  - id: step-09
    content: "bulk/archive events, telemetry, docs, skill, manifest, recipe"
    status: completed
  - id: step-10
    content: "CHANGELOG Unreleased → 1.8.0 section"
    status: completed
isProject: true
---

# Filevora 1.8.0 — Bulk operations and ZIP archives (master plan)

**Source:** `/Users/cippo/Downloads/filevora-feature-bulk-zip-prompt.md`  
**Depends on:** trash 1.1.0 (ADR 0033), usage 1.2.0 (0034), jobs/events 1.3.0 (0035), HLS 1.4.0 (0036), telemetry 1.5.0 (0037), MCP 1.6.0 (0038), dedup 1.7.0 (0039). Package version at start: `1.7.0`.  
**Stability:** Additive minor under `docs/stability.md` / ADR 0032. No version bump and no `pnpm release` inside substeps.

## Subplans

1. `.cursor/plans/filevora-1.8-bulk-zip-step-01-adr-config-schema.plan.md`
2. `.cursor/plans/filevora-1.8-bulk-zip-step-02-bulk-engine-sync.plan.md`
3. `.cursor/plans/filevora-1.8-bulk-zip-step-03-authorize-many.plan.md`
4. `.cursor/plans/filevora-1.8-bulk-zip-step-04-bulk-async-job.plan.md`
5. `.cursor/plans/filevora-1.8-bulk-zip-step-05-zip-writer.plan.md`
6. `.cursor/plans/filevora-1.8-bulk-zip-step-06-archive-mint-stream.plan.md`
7. `.cursor/plans/filevora-1.8-bulk-zip-step-07-archive-prepare.plan.md`
8. `.cursor/plans/filevora-1.8-bulk-zip-step-08-http-client-cli-mcp.plan.md`
9. `.cursor/plans/filevora-1.8-bulk-zip-step-09-events-telemetry-docs.plan.md`
10. `.cursor/plans/filevora-1.8-bulk-zip-step-10-changelog.plan.md`

## Goal

1. **Bulk operations** — trash, restore, purge, tags, attrs, visibility, favorite, libraryHidden, reprocess on many files selected by `fileIds` or the same `ListQuery` as `GET /files`. Small selections run synchronously; large ones become durable `bulk` jobs with progress, cancel, and per-file reports.
2. **ZIP archives** — mint a short-lived token URL; `GET /content/archive/:token` streams a ZIP assembled from S3 with STORE (+ optional text deflate later), exact `Content-Length` when sizes are known, and optional prepare mode for huge archives.

## Locked design choices

### Authorize operations (match today's HTTP, not prompt typos)

Per-item operations must match `packages/filevora/src/http/route-table.ts` and single-file service paths:

| Bulk op | Per-item `FileOperation` |
| --- | --- |
| trash | `file.trash` |
| restore | `file.restore` |
| purge | `file.purge` |
| tags / attrs / visibility / favorite / libraryHidden | `file.visibility` (same as PATCH tags/attrs today) |
| reprocess | `files.reprocess` |

Bulk-level gate (new): `bulk.trash`, `bulk.restore`, `bulk.purge`, `bulk.tags`, `bulk.attrs`, `bulk.visibility`, `bulk.favorite`, `bulk.libraryHidden`, `bulk.reprocess`.  
Archives: `archive.create` on the request; per file use `delivery.sign` or `file.read` — **prefer `file.read`** for consistency with “can read bytes for delivery” (document in ADR; align tests with `openOriginal` / delivery checks).

### Selection and guards

- `fileIds` OR `filter` (`ListQueryInput`), never both; dedupe ids; tenant scope.
- Filter: resolve to fixed id snapshot at start via `listFileIds` / internal list path using `parseListQuery` (`list-query.ts`). Document snapshot semantics.
- Filter requires `expectedCount` (exact match by default; optional small tolerance only if ADR documents it — default **exact**).
- Empty filter refused unless `allowAll: true`.
- Purge: `confirm: 'permanently-delete'`; filter-based purge requires `expectedCount`; never MCP.
- Order: input order for `fileIds`; ascending `fileId` for filter snapshots.

### Execution

- **Sync** when `mode` is `sync` or `auto` and `selection.length <= bulk.maxSyncItems` (default 100, max 500). Bounded concurrency `bulk.concurrency` (default 8) for storage-touching ops.
- **Async** when above `bulk.maxSyncItems`, above `bulk.maxItems` refused, or `mode: 'async'`. Job type `bulk` in `filevora_jobs` + BullMQ worker handler.
- **Time budget:** if sync work cannot finish within a safe HTTP budget (~55s internal), **switch to async** and return `{ jobId, bulkId }` rather than hanging (document in `docs/bulk.md`).
- **Idempotency:** `idempotencyKey` + tenant + principal + canonical body hash → replay or `IDEMPOTENCY_CONFLICT`.
- **Atomic:** opt-in `atomic: true` only for DB-only ops (tags, attrs, favorite, libraryHidden); refuse for trash/purge/visibility/reprocess.
- Every item calls existing single-file methods (`trashFile`, `purgeFile`, `addTags`, …) — no bulk SQL shortcuts.

### Compatibility

- `POST /files/batch`, `POST /files/trash`, `POST /files/restore`, `trashMany`, `restoreMany`, `runBatchFileOp` limits (`FILEVORA_MAX_FILES_PER_BATCH`, default 10) **unchanged**. Optional internal delegation only if regression tests prove identical behavior.
- `BatchFileOpResult` may gain optional `changed?: boolean` only if existing callers tolerate it; prefer new `BulkItemResult` type for bulk API.

### Archives

- Table `filevora_archives` (or split snapshot JSON column): `archiveId`, tenant, principal, items `{ fileId, version, storageKey, bytes, entryName }`, mode `stream|prepared`, status, expires, prepared object key.
- Token: HMAC like content delivery; route `GET /content/archive/:token` registered **before** `/content/:token` and `/content/hls/...` in the router (extend route-order test).
- **ZIP:** in-repo writer preferred (STORE, UTF-8 names, data descriptors, Zip64, streaming CRC-32). No new required runtime dependency.
- **Revalidation:** at stream start, re-check all entries; recompute `Content-Length`; skip denied/trashed/purged with manifest `skipped`; mid-stream revocation → abort stream + telemetry (rare).
- HLS versions excluded; text assets as `.txt`; version map + `strictVersion`.
- Concurrent streams per tenant: Redis counter `filevora:archive:streams:` (default 2).

### MCP (1.6.0 rules)

- `bulk_update_files` (write scope): tags/attrs/visibility/favorite/libraryHidden only; **ids only**; cap 100; no purge/trash/filter.
- `create_archive_url` (delivery scope): TTL capped like other delivery tools.
- No bulk purge tool.

### Config (additive)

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

### New error codes (minimum)

`BULK_SELECTION_CHANGED`, `BULK_TOO_LARGE`, `ARCHIVE_TOO_LARGE`, reuse `RATE_LIMITED` / `IDEMPOTENCY_CONFLICT` where applicable.

### Capabilities

`bulkOperations` and `zipArchives` → `tested` in `capabilities.hand.json`; regenerate manifest.

## Key code touchpoints

- `packages/filevora/src/server/service.ts` — bulk + archive methods
- `packages/filevora/src/server/list-query.ts` — filter selection
- `packages/filevora/src/jobs/` — `bulk` + `archive` job types, worker
- `packages/filevora/src/http/route-table.ts` + `http/index.ts` — routes and handler
- `packages/filevora/src/storage/s3.ts` — streaming reads with abort
- New: `packages/filevora/src/archive/` (zip writer, naming, manifest)
- New: `packages/filevora/src/bulk/` (selection, engine, store)

## Tests (by subplan)

See prompt “Tests” section; files named by topic (`bulk-sync.test.ts`, `archive-stream.test.ts`, …). Recipe: bulk tag + ZIP download E2E.

## Release (maintainer, after all substeps)

`pnpm test:docker`, push, `pnpm release` for 1.8.0, `graphify` rebuild per user request after release.