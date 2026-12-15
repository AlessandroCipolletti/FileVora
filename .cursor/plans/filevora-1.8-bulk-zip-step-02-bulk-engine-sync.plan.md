---
name: "Filevora 1.8 Bulk/ZIP — Step 02: Bulk engine (sync)"
overview: "Resolve selection, run sync bulk operations by delegating to single-file service methods, return per-item results and summary."
todos:
  - id: selection
    content: "resolveBulkSelection(fileIds|filter) with snapshot, expectedCount, allowAll guards"
    status: pending
  - id: engine
    content: "bulk() sync path with concurrency pool and operation dispatch table"
    status: pending
  - id: results
    content: "BulkItemResult changed flag, summary counts, persist sync report to bulk_runs"
    status: pending
  - id: tests
    content: "bulk-sync.test.ts — each op, no-ops, tenant isolation, regression batch endpoints"
    status: pending
isProject: true
---

# Step 02 — Bulk engine (sync)

Depends on step 01 tables/types. No HTTP yet — call `files.bulk()` from tests.

## Module layout

- `packages/filevora/src/bulk/selection.ts` — `resolveBulkSelection(ctx, input)` → `{ fileIds, snapshotAt }`
- `packages/filevora/src/bulk/engine.ts` — `runBulkSync(files, ctx, plan)`
- Wire into `FileService` as `bulk()` and thin wrappers optional later.

## Selection

- Reuse `parseListQuery` + existing list id query (same predicates as `list`, including `trashed` default).
- `expectedCount` exact equality with resolved length → else `BULK_SELECTION_CHANGED` before any mutation.
- `allowAll` required when filter would match “everything” (document detection: no restrictive predicates).
- Cross-tenant ids: per-item `NOT_FOUND` / existing file-not-found code, never mutate.

## Operations

Dispatch to existing methods:

- `trashFile`, `restoreFile`, `purgeFile` (check confirm in params)
- `addTags`/`removeTags`/`replaceTags`, `patchAttrs`/`replaceAttrs` (merge semantics)
- `setVisibility`, `setFavorite`, `setLibraryHidden`
- `reprocessFile` with preset/onlyFailed/describe

Capture `changed: false` when service returns unchanged state (may need light hooks or compare before/after).

## Concurrency

Use `p-limit` pattern or small in-repo pool at `bulk.concurrency` for storage-touching ops; sequential OK for first slice if pool omitted (prefer pool).

## Limits

Refuse when `fileIds.length > bulk.maxItems`. Sync when `<= bulk.maxSyncItems`.

## Events

Defer bulk.started/completed to step 09; per-file events must fire exactly as single-file paths (test in this step).

## Tests

`bulk-sync.test.ts` per prompt items 1, 2 (sync path), 6 (atomic refused for trash — partial), 9, 10.

## Done when

All sync operations work via SDK; existing `trashMany` unchanged.