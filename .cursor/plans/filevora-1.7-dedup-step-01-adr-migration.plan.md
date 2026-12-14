---
name: "Filevora 1.7 Dedup — Step 01: ADR + migration"
overview: "ADR 0039 and additive content tables, content_id, checksum index, and content key helpers. No upload or delete behavior change."
todos:
  - id: adr
    content: "Write adr/0039-content-dedup.md covering every locked decision in the master plan"
    status: completed
  - id: schema
    content: "Add filevora_contents, filevora_content_versions, content_id, content_version_id, indexes on all dialects"
    status: completed
  - id: keys
    content: "contentObjectKey and content HLS prefix helpers plus unit tests"
    status: completed
  - id: upgrade
    content: "schema-upgrade assertions and currentSchemaSha256 refresh; migrate is a no-op the second time"
    status: completed
isProject: true
---

# Step 01 — ADR + migration

Master plan: `.cursor/plans/filevora-1.7-dedup.plan.md`.  
Source: `/Users/cippo/Downloads/filevora-feature-dedup-prompt.md`.  
Do not enable sharing, change deletion, or bump the package version.

## ADR

Create `adr/0039-content-dedup.md` (next free number after 0038). Status Accepted. Date today. Related: 0029, 0032, 0033, 0034, 0035, 0036, 0037, 0038.

Record, in the same terms as the master plan:

- Content-level versions, and why not `filevora_objects` refcounts.
- Key layout `{tenantPath}/c/{contentId}/…`. Migrate does not move objects.
- `ref_count` includes live and trashed files. `purge_state` `active|pending`. Object delete only after commit when a re-check still shows zero.
- Copy-on-write for in-place writes.
- Modes `off` (default) / `share` / `return-existing`, scope `owner` (default) / `tenant`, instant upload off, disclose false across owners, reuse descriptions true.
- Instant upload is owner-only and is not proof of possession across owners.
- Erasure: deleting A drops A's reference; bytes remain while any file references them; purge reports `contentStillReferenced` without naming the other files.
- Quota stays logical. Usage will add physical bytes and `dedupSavedBytes` (later step).
- Text files: checksum of UTF-8, per-file `text_content`, null `storage_key`.
- Descriptions reused only when model and settings match.
- Backfill is opt-in; `--collapse` is the only path that deletes redundant objects.
- Rejected: cross-tenant dedup, hash-only reuse across owners, physical quota, rewriting existing keys, perceptual dedup.
- `contentId` is not a public `FileRecord` field.
- `contentDedup` is `tested` because the default is off and the refcount matrix ships in this version.

## Schema

Follow `packages/filevora/src/metadata/host-schema.ts` and `migrate.ts`. Fresh `CREATE TABLE` and upgrade `ALTER` must both end at the same columns (duplicate-column errors are already ignored).

On `filevora_assets`: `content_id` nullable text (MySQL `VARCHAR(64)`).

On `filevora_asset_versions`: `content_version_id` nullable text.

New table `filevora_contents`:

- `id`, `tenant_id`, `checksum`, `bytes`, `detected_mime`, `storage_key` nullable, `ref_count` integer not null default 0, `purge_state` not null default `'active'`, `created_at`, `updated_at`.
- Unique index on `(tenant_id, checksum, bytes)`. MySQL prefix lengths: tenant and checksum use the same prefix style as other indexes in this file (`VARCHAR` prefix where required).

New table `filevora_content_versions`:

- `id`, `content_id`, `tenant_id`, `name`, `recipe_id`, `recipe_version`, `storage_key`, `mime`, `bytes`, `checksum`, `width`, `height`, `duration_ms`, `status`, `metadata_json`, `created_at`.
- Unique `(content_id, name, recipe_id, recipe_version)`.

Index for duplicate lookup: `(tenant_id, checksum)` on `filevora_assets`, in `postMigrateStatements`, MySQL prefix on checksum.

Do not rewrite SQL through the `files`/`variants` aliases for these new tables. Query them by their real names. `\bfiles\b` in `host-sql.ts` must not match them.

No backfill in `migrate`. Existing rows stay `content_id` null. Second `migrate` is a no-op.

## Keys

In `packages/filevora/src/ids.ts`:

- `contentObjectKey(tenantId, contentId, name, ext)` → `{tenantPath(tenantId)}/c/{contentId}/{safeName}.{safeExt}`.
- Reject empty or unsafe content ids the same way HLS rejects bad package ids (no slashes, no `.` / `..`).

In `packages/filevora/src/hls/keys.ts`:

- `contentHlsPackagePrefix(tenantId, contentId, packageId)` → `{tenantPath}/c/{contentId}/hls/{packageId}/`.
- Leave `hlsPackagePrefix` (file prefix) unchanged.

Content ids use `createId('cnt')`.

## Upgrade fixture

- `packages/filevora/test/schema-upgrade.test.ts`: after migrate from the 0.5.x fixture, assert `content_id`, both new tables, and the checksum index exist on SQLite. If the file already runs Postgres and MySQL, assert there too.
- Recompute `currentSchemaSha256` in `packages/filevora/test/fixtures/schema-0.5.x.json` so `pnpm schema:check` passes. Do not hand-invent the hash; run the same computation as `scripts/check-schema-drift.ts` (build first, because it imports `dist/`).

## Tests

`packages/filevora/test/dedup-schema.test.ts`:

- Migrate twice on SQLite.
- Insert a content and a content version; unique constraint rejects a duplicate `(tenant, checksum, bytes)` and a duplicate recipe tuple.
- `contentObjectKey` does not start with `{fileId}_` and is not deleted by a prefix `{tenantPath}/{fileId}_`.

## Done when

- ADR exists and matches this plan.
- `pnpm schema:check` passes.
- New tests pass.
- No service, HTTP, or config behavior change.
- No changelog version bump.
