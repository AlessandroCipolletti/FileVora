---
name: "Filevora 1.7 Dedup — Step 02: Reference-aware deletion"
overview: "Make every object-deletion path honor content refcounts and copy-on-write. Sharing stays disabled. Files with content_id null keep today's prefix delete."
todos:
  - id: refcount
    content: "Transaction helpers to attach, detach, and finalize content refs on SQLite, Postgres, and MySQL"
    status: completed
  - id: delete-paths
    content: "Wire purge, trash expiry, retention, empty trash, and HLS package cleanup"
    status: completed
  - id: cow
    content: "Copy-on-write before any in-place overwrite of a shared key"
    status: completed
  - id: tests
    content: "dedup-refcount tests including purge-vs-reference races on three databases"
    status: completed
isProject: true
---

# Step 02 — Reference-aware deletion and copy-on-write

Master: `.cursor/plans/filevora-1.7-dedup.plan.md`. ADR from step 01 is the contract.  
Do **not** turn on `dedup.mode` or auto-create contents during upload. Tests insert content rows and `content_id` themselves. `content_id` null must keep today's `deleteAssetObjects` prefix delete (`packages/filevora/src/server/service.ts`).

## Refcount rules

`ref_count` = files with that `content_id` and `deleted_at IS NULL` (live and trashed).

Helpers in a new module `packages/filevora/src/server/content-ref.ts` (called from `FileService`, retention, and HLS cleanup):

- `attachContent(sql, contentId)` — lock the content row, if `purge_state='pending'` set it back to `active`, increment `ref_count`.
- `detachContent(sql, contentId)` — lock, decrement (never below 0), if the result is 0 set `purge_state='pending'` and return `{ release: true }`. Do not delete objects inside the transaction.
- `claimContentRelease(sql, contentId)` — lock; if `ref_count=0` and `purge_state='pending'`, delete the content row and its `filevora_content_versions` rows and return the storage keys to delete. If `ref_count>0`, return nothing.

Locking:

- PostgreSQL: `SELECT … FOR UPDATE` on the content row inside the caller's transaction.
- MySQL: `SELECT … FOR UPDATE`.
- SQLite: `BEGIN IMMEDIATE` (the existing transaction helper). Update with a compare on `ref_count`.

Object delete runs **after commit**, via the existing batched `deleteKeys` / `deleteByPrefix`. Include the original `storage_key` even when it is a legacy file key (backfill). Delete the content prefix `{tenantPath}/c/{contentId}/` as well. Missing keys are success. If delete fails, leave the DB rows already removed only when the claim committed; a retry must tolerate missing keys and missing rows. If claim loses the race (refcount went back up), delete nothing.

A file with `content_id` set still deletes **its own** exclusive prefix `{tenantPath}/{fileId}_` (COW copies, multipart leftovers). Never pass a content key to that prefix delete.

## Paths to wire

Search and update every caller that removes objects:

- `FileService.deleteAssetObjects` and the permanent-delete / purge path (`service.ts`, around the `deleteAssetObjects` call near the purge implementation).
- Trash expiry sweep and empty trash (1.1.0).
- Retention (`packages/filevora/src/retention/cleanup.ts`).
- HLS old-package cleanup (`packages/filevora/src/hls/publish.ts`). A package under `{fileId}_hls/` is still file-exclusive. A package under `{tenantPath}/c/{contentId}/hls/` is removed only with the content release. Do not delete a shared HLS prefix from a single file's purge.

Permanent delete of a file that still has siblings sets `contentStillReferenced: true` and `bytesFreed: 0` for the shared objects (exclusive COW keys still count as freed). Add these fields as optional on the existing purge/delete result type so old callers keep working. Do not list other file ids.

## Copy-on-write

Before any `put` that overwrites a key shared with a content version (or a key equal to `filevora_contents.storage_key` while `ref_count>1` or another file points at it):

1. Copy the object to `assetObjectKey(tenant, fileId, version, ext)`.
2. Update only this file's version row: new `storage_key`, `content_version_id = null`.
3. Then write the new bytes to the private key.

Known site: `transform` with `replace: true` (`packages/filevora/src/transform/apply.ts` and the service transform path). Also grep processors for EXIF strip or version overwrite (`exif`, `putObject` of an existing variant key). Description and attr updates are column writes, not object writes; leave them.

If the file is the sole referrer, overwriting the content key is still forbidden: write the private key and detach, so a racing second reference cannot observe a half-written object. The content object stays as the other reference will see it. If the sole referrer then detaches to zero, step-02 release deletes the old content object.

## Tests

`packages/filevora/test/dedup-refcount.test.ts` using the local stack (S3/MinIO when the suite has it; follow `trash` or `usage` tests for how they talk to storage):

1. Two files, one content, shared original key. Purge A. B can still read the original and every shared version. Content row remains, `ref_count=1`.
2. Purge B. Objects are gone. Content row is gone.
3. Same for trash-expiry, retention, and empty trash (call the same service functions the product uses).
4. `transform` `replace: true` on B leaves A's version bytes unchanged.
5. Parallel: one transaction detaches to zero while another attaches. The object is still readable afterward. Run on SQLite always. Run on Postgres and MySQL when `FILEVORA_DATABASE_URL` / the docker test env points at them (same pattern as existing multi-db tests). Do not skip by weakening assertions; skip the extra dialects only when the test harness already skips them for missing services.

`dedup.mode` stays `off`. Uploads in unrelated tests must not create content rows.

## Done when

- Every deletion path above is reference-aware.
- COW covers transform replace and any other in-place object write found.
- Tests in this step pass.
- Default uploads still use `{fileId}_` keys and prefix delete.
