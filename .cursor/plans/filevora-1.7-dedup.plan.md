---
name: "Filevora 1.7.0 — Content deduplication"
overview: "Exact-byte, per-tenant content dedup with reference-counted shared objects, off by default. Share or return an existing file, owner-only instant upload, duplicate finding, and opt-in backfill. Target 1.7.0."
todos:
  - id: step-01
    content: "ADR 0039 + contents/content_versions schema, content_id, checksum index, key helpers"
    status: completed
  - id: step-02
    content: "Reference-aware deletion and copy-on-write, with tests, before sharing is enabled"
    status: completed
  - id: step-03
    content: "dedup.mode / onDuplicate share and return-existing on all create paths"
    status: completed
  - id: step-04
    content: "Owner-only instant upload and browser computeChecksum"
    status: completed
  - id: step-05
    content: "findDuplicates, duplicate report, list checksum filter, HTTP routes"
    status: completed
  - id: step-06
    content: "dedup scan, backfill, doctor integrity"
    status: completed
  - id: step-07
    content: "Usage physical bytes, events, telemetry, MCP find_duplicates"
    status: completed
  - id: step-08
    content: "Docs, skill, manifest, OpenAPI, security cross-links"
    status: completed
  - id: step-09
    content: "CHANGELOG Unreleased for 1.7.0"
    status: completed
isProject: true
---

# Filevora 1.7.0 — Content deduplication (master plan)

**Source:** `/Users/cippo/Downloads/filevora-feature-dedup-prompt.md`  
**Depends on:** trash 1.1.0, usage 1.2.0, jobs/events 1.3.0, HLS 1.4.0, telemetry 1.5.0, MCP 1.6.0. Package version at start: `1.6.0`. All of those ADRs exist (`adr/0033`–`adr/0038`).  
**Stability:** Additive minor under `docs/stability.md` / ADR 0032. Defaults keep 1.6 behavior. No version bump and no `pnpm release` inside substeps. The parent releases `1.7.0` after every substep is committed.

## Subplans

1. `.cursor/plans/filevora-1.7-dedup-step-01-adr-migration.plan.md`
2. `.cursor/plans/filevora-1.7-dedup-step-02-refcount-deletion.plan.md`
3. `.cursor/plans/filevora-1.7-dedup-step-03-share-return.plan.md`
4. `.cursor/plans/filevora-1.7-dedup-step-04-instant-client.plan.md`
5. `.cursor/plans/filevora-1.7-dedup-step-05-find-duplicates.plan.md`
6. `.cursor/plans/filevora-1.7-dedup-step-06-backfill-doctor.plan.md`
7. `.cursor/plans/filevora-1.7-dedup-step-07-usage-events-mcp.plan.md`
8. `.cursor/plans/filevora-1.7-dedup-step-08-docs-manifest.plan.md`
9. `.cursor/plans/filevora-1.7-dedup-step-09-changelog.plan.md`

## Goal

SHA-256 of an original (already computed on direct, URL import, and chunked complete) identifies bytes inside one tenant. A later upload can reuse those bytes and the derived versions of the same recipe instead of storing and processing them again. Hosts can also list duplicates when dedup is off.

## Locked design

### Shared-version model: content-level versions

Chosen over a generic `filevora_objects(storage_key, ref_count)` table.

A derived object is meaningful only for one original checksum and one recipe (`recipe_id` + `recipe_version`, including transform ops and preset options). Content-level versions make that the primary key, so deletion is "when no live or trashed file still points at the content, delete the content tree." Per-object refcounts would still need the same recipe identity and would not simplify HLS packages (a package is many keys, one logical version).

`filevora_asset_versions` stays the per-file delivery row. Shared rows store the content version's `storage_key` and a nullable `content_version_id`. They are not a second copy of the bytes.

### Tables (additive)

`filevora_contents`

| Column | Meaning |
| --- | --- |
| `id` | `cnt_` + random id |
| `tenant_id` | never shared across tenants |
| `checksum` | SHA-256 hex of the original |
| `bytes` | size, part of identity |
| `detected_mime` | sniffed type, part of identity |
| `storage_key` | shared original. Null only for text contents (see below) |
| `ref_count` | live **and** trashed files (`deleted_at IS NULL`) with this `content_id` |
| `purge_state` | `active` or `pending` (refcount hit 0, objects not yet removed) |
| `created_at`, `updated_at` | |

Unique: `(tenant_id, checksum, bytes)`. MIME is checked in the lookup, not in the unique key (the prompt's constraint). A same checksum+size with a different MIME is **not** a match: that file keeps its own objects and `content_id` null. It does not insert a second content row.

`filevora_content_versions`: versions keyed by `(content_id, name, recipe_id, recipe_version)` with their own storage keys, probe fields, checksum, status, `metadata_json` (HLS details).

`filevora_assets.content_id` nullable. `filevora_asset_versions.content_version_id` nullable. Index `(tenant_id, checksum)` on assets for duplicate lookup.

### Keys

New shared objects live under `{tenantPath}/c/{contentId}/…` so `{tenantPath}/{fileId}_` prefix deletion can never remove them.

- Original: `{tenantPath}/c/{contentId}/original.{ext}`
- Version: `{tenantPath}/c/{contentId}/{name}.{ext}`
- HLS: `{tenantPath}/c/{contentId}/hls/{packageId}/…`

Existing files keep their current keys. Migrate never copies or rewrites objects. Backfill without `--collapse` points a content row at the **existing** original key. Only `dedup backfill --collapse` deletes redundant copies, after verifying the kept object's checksum.

### Defaults (1.6 behavior when unset)

| Option | Env | Default |
| --- | --- | --- |
| `dedup.mode` | `FILEVORA_DEDUP_MODE` | `off` (`off` \| `share` \| `return-existing`) |
| `dedup.scope` | `FILEVORA_DEDUP_SCOPE` | `owner` (`owner` \| `tenant`) |
| `dedup.instantUpload` | `FILEVORA_DEDUP_INSTANT_UPLOAD` | `false` |
| `dedup.discloseToUploader` | `FILEVORA_DEDUP_DISCLOSE` | `false` |
| `dedup.reuseDescriptions` | `FILEVORA_DEDUP_REUSE_DESCRIPTIONS` | `true` |

Resolution: `policy.dedup` forces a mode (`off` \| `store` \| `share` \| `return-existing`). Else the request `onDuplicate`. Else `dedup.mode` (`off` means `store`). `policy.dedupForbid` rejects a resolved mode with `DEDUP_NOT_ALLOWED` (403).

### Three behaviors

1. **`store`**: today's path. No content row.
2. **`share`**: new file id, owner, name, attrs, tags, visibility, favorites, preset, webhook, salt, trash, events. `content_id` points at the existing content. Reuse content versions for the same recipe. Enqueue processing only for missing versions. If none are missing, `processing_state=ready` immediately and write a `filevora_jobs` row `state=succeeded` with `descriptor_json.reason="deduplicated"` (no BullMQ job). Drop the temp object. Quota still counts this file's full logical bytes.
3. **`return-existing`**: return a **live** file (`deleted_at` and `trashed_at` null) the caller may read. Same owner always. Another owner only when `scope=tenant` **and** `authorize` allows `file.read`; otherwise fall back to `share`. Delete the pending upload row and its temp objects. Do not create a second file. `duplicateOf` is that file's id.

`deduplicated`, `dedupOutcome` (`shared` \| `returned-existing` \| `stored`), and `duplicateOf` are set only when disclosure allows it. Same-owner matches always disclose. Cross-owner matches disclose only when `dedup.discloseToUploader` is true **and** the caller may `file.read` the other file. Otherwise omit all three fields. Never return another owner's id, name, or metadata without `file.read`.

### Instant upload

Allowed only when `dedup.instantUpload` is true **and** a **live file of the same owner** has the same checksum, byte size, and detected MIME (client-declared MIME must equal the stored detected MIME). Trashed-only matches do not count. Another owner never matches, even with `scope=tenant`. Wrong size with a known checksum fails `CHECKSUM_MISMATCH` and does not skip the upload. Disabled: the call creates a normal session. No MCP tool for this.

### Privacy

- Never across tenants. Separate content rows and objects. Test this.
- Checksums are fingerprints. Do not put them in telemetry attributes or stored event payloads. `FileRecord.checksum` for an authorized reader stays as it is today.
- Do **not** add `contentId` to public `FileRecord`.
- Permanent delete releases the reference. If another file still references the content, bytes remain. `purge` / permanent delete report `bytesFreed` and `contentStillReferenced: true` without revealing who references it.

### Text files

`createTextFile` stores SHA-256 of the UTF-8 bytes (today checksum is null). Text participates in dedup. The text itself stays on each file's `text_content` column, because it is not an object. Sharing skips re-processing and can reuse descriptions. `storage_key` on that content is null. Document this deviation.

### Descriptions

Reuse only when `dedup.reuseDescriptions` is true and the source description model **and** description settings match the current config. Copy columns and the embedding row onto the **new** file. Do not mutate the source. If descriptions are found to depend on filename or attrs, do not reuse them and document that. Regenerating when the model or settings differ is required.

### Quota and usage

Quota stays logical: each file counts its full original (ADR 0034 Option A), including a shared file. `GetUsage.storage` gains `physicalOriginalBytes` and `dedupSavedBytes`. Physical originals are distinct content bytes plus originals of files with `content_id` null, without double-counting.

### Jobs, events, progress

`upload.completed` and `processing.completed` still fire for a shared file, with additive `deduplicated: true`. Do not bump event `schemaVersion` (unknown fields are ignored). SSE/poll is terminal immediately when the file is already `ready`.

### Delivery

Tokens, salts, and revocation stay per file. Presigned URLs may point at the shared key. `Content-Disposition` must come from the signing request (the file's name), not from shared object metadata. Confirm this in step 03 and fix it if object metadata carries the name.

### Copy-on-write

Any in-place overwrite of a shared object (today: `transform` with `replace: true`, and any EXIF/processor path that `put`s an existing shared key) first copies the bytes to `{tenantPath}/{fileId}_{version}.{ext}`, points only that file's version row at the private key, and clears `content_version_id`. The shared object stays.

### Deletion (all of these)

Permanent delete, purge, trash expiry, retention, empty trash, old HLS package cleanup, transform replace. Each drops file-exclusive keys (`{fileId}_` prefix) immediately. Content keys are removed only after commit when a locked re-check still shows `ref_count=0`. A concurrent new reference must resurrect `purge_state` from `pending` to `active` and keep the objects. Retries of a zero-ref delete must tolerate already-missing keys.

### Capability status

`contentDedup: "tested"` in `capabilities.hand.json`, then `pnpm manifest`. Justified in the ADR: default off, exact-byte only, and the reference-count matrix is part of this release. Not experimental. Add the id to the `foundations.test.ts` tested allowlist.

### Out of scope (ADR + docs)

Cross-tenant dedup, perceptual/near-duplicate detection, dedup of versions from different originals, block/chunk dedup, hash-only reuse across owners, physical quota, rewriting existing keys during migrate.

## Ground rules

- Additive only. `dedup.mode=off` matches 1.6 storage keys and processing.
- Never move existing objects except `backfill --collapse`.
- Edit `docs/agents/capabilities.hand.json` only. Never hand-edit generated manifests.
- Do not log signing secrets, S3 secrets, database URLs, or checksums in telemetry/events.
- Do not trust `ownerId` or `tenantId` from a browser body.
- Agent-facing docs: `docs/dedup.md`, `docs/agents/dedup.md`, and a skill row. Stop conditions: never enable `scope=tenant` or `instantUpload` without an explicit user decision; never run `dedup backfill --collapse` without a reviewed dry run.
