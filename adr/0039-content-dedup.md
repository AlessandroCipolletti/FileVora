# ADR 0039: Content deduplication

Status: Accepted  
Date: 2026-12-15  
Related: [ADR 0029](0029-safe-defaults-1.0.md), [ADR 0032](0032-stability-policy.md), [ADR 0033](0033-trash-and-restore.md), [ADR 0034](0034-tenant-usage-and-quotas.md), [ADR 0035](0035-jobs-and-event-log.md), [ADR 0036](0036-hls-output.md), [ADR 0037](0037-observability-opentelemetry.md), [ADR 0038](0038-mcp-server.md)

## Context

SHA-256 of an original is already computed on direct upload, URL import, and chunked complete. Inside one tenant, a later upload of those same bytes is stored and processed again. Hosts also have no way to list exact duplicates when they do not want sharing.

1.7.0 adds exact-byte, per-tenant content deduplication. It is an additive minor under [ADR 0032](0032-stability-policy.md). Defaults keep 1.6 behavior ([ADR 0029](0029-safe-defaults-1.0.md)). Trash ([ADR 0033](0033-trash-and-restore.md)), logical quota ([ADR 0034](0034-tenant-usage-and-quotas.md)), jobs and events ([ADR 0035](0035-jobs-and-event-log.md)), HLS packages ([ADR 0036](0036-hls-output.md)), telemetry ([ADR 0037](0037-observability-opentelemetry.md)), and MCP ([ADR 0038](0038-mcp-server.md)) stay in place.

## Decision

### Content-level versions, not object refcounts

Shared derived bytes are stored as content-level versions, not as a generic `filevora_objects(storage_key, ref_count)` table.

A derived object is meaningful only for one original checksum and one recipe (`recipe_id` + `recipe_version`, including transform ops and preset options). Content-level versions make that the primary key, so deletion is: when no live or trashed file still points at the content, delete the content tree. Per-object refcounts would still need the same recipe identity, and they would not simplify HLS packages (a package is many keys, one logical version).

`filevora_asset_versions` stays the per-file delivery row. A shared row stores the content version's `storage_key` and a nullable `content_version_id`. It is not a second copy of the bytes.

### Tables

`filevora_contents`

| Column | Meaning |
| --- | --- |
| `id` | `createId('cnt')` (`cnt_` + random id) |
| `tenant_id` | never shared across tenants |
| `checksum` | SHA-256 hex of the original |
| `bytes` | size, part of identity |
| `detected_mime` | sniffed type, checked in the lookup |
| `storage_key` | shared original. Null only for text contents |
| `ref_count` | live and trashed files (`deleted_at IS NULL`) with this `content_id` |
| `purge_state` | `active` or `pending` (refcount hit 0, objects not yet removed) |
| `created_at`, `updated_at` | |

The unique key is `(tenant_id, checksum, bytes)` only. MIME is not part of the unique key. MIME is checked in the lookup. A same checksum and size with a different MIME is not a match: that file keeps its own objects and `content_id` null. It does not insert a second content row.

`filevora_content_versions` holds versions keyed by `(content_id, name, recipe_id, recipe_version)`, with their own storage key, probe fields, checksum, status, and `metadata_json` (HLS details).

`filevora_assets.content_id` is nullable. `filevora_asset_versions.content_version_id` is nullable. An index on `(tenant_id, checksum)` on `filevora_assets` serves duplicate lookup. On MySQL, `checksum` is `TEXT`, so that index and the contents unique index use a 64-character prefix (SHA-256 hex). `tenant_id` is `VARCHAR(191)` and is not prefixed, matching the other tenant indexes.

`ref_count` counts live and trashed files. `purge_state` is `active` or `pending`. Object delete runs only after commit, when a locked re-check still shows `ref_count` 0. A concurrent new reference resurrects `purge_state` from `pending` to `active` and keeps the objects. A retry of a zero-ref delete tolerates keys that are already missing.

Migrate creates the tables and the nullable columns. It does not backfill. Existing rows stay `content_id` null. It does not copy or rewrite objects. A second migrate is a no-op. `filevora_contents` and `filevora_content_versions` are queried by those names. The `files` / `variants` rewrite in `host-sql` does not apply to them.

### Keys

New shared objects live under `{tenantPath}/c/{contentId}/…`, so a `{tenantPath}/{fileId}_` prefix deletion cannot remove them.

- Original: `{tenantPath}/c/{contentId}/original.{ext}`
- Version: `{tenantPath}/c/{contentId}/{name}.{ext}`
- HLS: `{tenantPath}/c/{contentId}/hls/{packageId}/…`

`contentObjectKey` builds the original and version keys. `contentHlsPackagePrefix` builds the shared HLS prefix. `assetObjectKey` and `hlsPackagePrefix` (the per-file prefix) are unchanged. Content ids are `createId('cnt')`. An empty id, an id containing `/`, or the segments `.` and `..` are rejected the same way HLS rejects a bad path segment.

Existing files keep their current keys. Migrate never copies or rewrites objects. Backfill is opt-in. Backfill without `--collapse` points a content row at the existing original key. Only `dedup backfill --collapse` deletes redundant copies, and only after verifying the kept object's checksum. That flag is the only path that deletes redundant objects.

### Defaults

Unset options keep 1.6 behavior.

| Option | Env | Default |
| --- | --- | --- |
| `dedup.mode` | `FILEVORA_DEDUP_MODE` | `off` (`off` \| `share` \| `return-existing`) |
| `dedup.scope` | `FILEVORA_DEDUP_SCOPE` | `owner` (`owner` \| `tenant`) |
| `dedup.instantUpload` | `FILEVORA_DEDUP_INSTANT_UPLOAD` | `false` |
| `dedup.discloseToUploader` | `FILEVORA_DEDUP_DISCLOSE` | `false` |
| `dedup.reuseDescriptions` | `FILEVORA_DEDUP_REUSE_DESCRIPTIONS` | `true` |

Resolution: `policy.dedup` forces a mode (`off` \| `store` \| `share` \| `return-existing`). Otherwise the request `onDuplicate`. Otherwise `dedup.mode` (`off` means `store`). `policy.dedupForbid` rejects a resolved mode with `DEDUP_NOT_ALLOWED` (403).

### Three behaviors

1. **`store`**: today's path. No content row.
2. **`share`**: new file id, owner, name, attrs, tags, visibility, favorites, preset, webhook, salt, trash, and events. `content_id` points at the existing content. Content versions for the same recipe are reused. Processing is enqueued only for missing versions. If none are missing, `processing_state` is `ready` immediately and a `filevora_jobs` row is written with `state=succeeded` and `descriptor_json.reason="deduplicated"` (no BullMQ job). The temp object is dropped. Quota still counts this file's full logical bytes.
3. **`return-existing`**: return a live file (`deleted_at` and `trashed_at` null) the caller may read. The same owner always matches. Another owner matches only when `scope=tenant` and `authorize` allows `file.read`; otherwise the call falls back to `share`. The pending upload row and its temp objects are deleted. A second file is not created. `duplicateOf` is that file's id.

`deduplicated`, `dedupOutcome` (`shared` \| `returned-existing` \| `stored`), and `duplicateOf` are set only when disclosure allows it. Same-owner matches always disclose. Cross-owner matches disclose only when `dedup.discloseToUploader` is true and the caller may `file.read` the other file. Otherwise all three fields are omitted. Another owner's id, name, or metadata is never returned without `file.read`.

### Instant upload

Instant upload is allowed only when `dedup.instantUpload` is true and a live file of the same owner has the same checksum, byte size, and detected MIME (the client-declared MIME must equal the stored detected MIME). Trashed-only matches do not count. Another owner never matches, even with `scope=tenant`. Instant upload is not proof of possession across owners. A wrong size with a known checksum fails `CHECKSUM_MISMATCH` and does not skip the upload. When instant upload is disabled, the call creates a normal session. There is no MCP tool for this.

### Privacy and erasure

Dedup never crosses tenants. Tenants get separate content rows and objects.

Checksums are fingerprints. They are not put in telemetry attributes or stored event payloads. `FileRecord.checksum` for an authorized reader stays as it is today. `contentId` is not a public `FileRecord` field.

Permanent delete releases the reference. Deleting file A drops A's reference. Bytes remain while any file references them. `purge` and permanent delete report `bytesFreed` and `contentStillReferenced: true` without naming the other files.

### Text files

`createTextFile` stores the SHA-256 of the UTF-8 bytes (today the checksum is null). Text participates in dedup. The text itself stays on each file's `text_content` column, because it is not an object. Sharing skips re-processing and can reuse descriptions. `storage_key` on that content row is null.

### Descriptions

Descriptions are reused only when `dedup.reuseDescriptions` is true and the source description model and description settings match the current config. Columns and the embedding row are copied onto the new file. The source is not mutated. If descriptions are found to depend on filename or attrs, they are not reused, and that limit is documented. When the model or settings differ, the description is regenerated.

### Quota and usage

Quota stays logical: each file counts its full original ([ADR 0034](0034-tenant-usage-and-quotas.md) Option A), including a shared file. `GetUsage.storage` gains `physicalOriginalBytes` and `dedupSavedBytes`. Physical originals are the distinct content bytes plus the originals of files with `content_id` null, without double-counting.

### Jobs, events, and delivery

`upload.completed` and `processing.completed` still fire for a shared file, with additive `deduplicated: true`. The event `schemaVersion` is not bumped; unknown fields are ignored. SSE and poll are terminal immediately when the file is already `ready`.

Tokens, salts, and revocation stay per file. Presigned URLs may point at the shared key. `Content-Disposition` comes from the signing request (the file's name), not from shared object metadata.

### Copy-on-write

Any in-place overwrite of a shared object (today: `transform` with `replace: true`, and any EXIF or processor path that puts an existing shared key) first copies the bytes to `{tenantPath}/{fileId}_{version}.{ext}`, points only that file's version row at the private key, and clears `content_version_id`. The shared object stays.

### Deletion

Permanent delete, purge, trash expiry, retention, empty trash, old HLS package cleanup, and transform replace all drop file-exclusive keys (the `{fileId}_` prefix) immediately. Content keys are removed only after commit when a locked re-check still shows `ref_count` 0.

### Capability

`contentDedup` is `tested`, not experimental. The default is off, dedup is exact-byte only, and the reference-count matrix ships in this version.

### Rejected

Cross-tenant dedup, perceptual or near-duplicate detection, dedup of versions from different originals, block or chunk dedup, hash-only reuse across owners, physical quota, rewriting existing keys during migrate, and a generic `filevora_objects` refcount table.

## Consequences

With `dedup.mode` unset or `off`, storage keys and processing match 1.6. Migrate adds nullable columns and empty tables. It does not share bytes, backfill rows, or move objects. Hosts opt in to sharing, returning an existing file, instant upload, and backfill. Only `dedup backfill --collapse`, after a reviewed dry run, deletes redundant objects.
