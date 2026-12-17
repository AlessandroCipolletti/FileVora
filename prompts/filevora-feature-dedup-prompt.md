# Feature: Content deduplication (target release: Filevora 1.7.0)

You are working in the Filevora repository (`https://github.com/AlessandroCipolletti/Filevora`). Filevora is a stable 1.x library: a headless TypeScript SDK for the file lifecycle (resumable upload, S3 storage, BullMQ processing, signed delivery, descriptions, semantic search). It is in production inside Boostrad.

This feature ships in **Filevora 1.7.0**, a minor release. It builds on:

- **1.1.0**: trash and restore
- **1.2.0**: usage and quotas
- **1.3.0**: jobs and the event log
- **1.4.0**: HLS, experimental
- **1.5.0**: OpenTelemetry, experimental
- **1.6.0**: the MCP server

If any of these is missing from the branch you start from, stop and tell the maintainer.

Everything must be additive and backward compatible under `docs/stability.md`.

## Goal

Filevora already computes the SHA-256 of every uploaded original. Use it to **recognize content that already exists in the same tenant** and **reuse it instead of storing and processing it again**:

- no second copy of the bytes in the bucket;
- no second FFmpeg, Sharp, Poppler, HLS, or Gemini run for versions that already exist for the same recipe;
- the file is ready almost instantly, and storage and AI costs drop.

Also let hosts **find duplicates** that already exist (for "this file is already in your library" UX and for cleanup), and optionally let a client skip uploading bytes the same user has already uploaded.

**Out of scope** (state it in the ADR and the docs):
- cross-tenant deduplication, which is never done: privacy and side channels;
- perceptual or near-duplicate detection (resized images, re-encoded videos, different EXIF): this is exact byte equality only;
- deduplication of derived versions produced from *different* originals;
- block-level or chunk-level deduplication.

## Read first

- `docs/stability.md`, `adr/0029-safe-defaults-1.0.md`, and the 1.1.0–1.6.0 ADRs (trash, usage, jobs/events, HLS, telemetry, MCP).
- `packages/filevora/src/server/service.ts`: every place the original's checksum is computed and stored. As of 1.5.0 these are `verifyDirectUpload`, `finishRemote` (URL import), `assembleUpload` (chunked), and the session paths around `signSessionParts`. Also read:
  - `createUpload` (the optional client `checksum`, `CHECKSUM_MISMATCH`, idempotency via the unique `(tenant_id, idempotency_key)`)
  - `createTextFile` (checksum is `NULL` today)
  - the variant-writing code (`INSERT INTO variants … checksum`)
  - `delete` / `purge` and `deleteAssetObjects` (deletion by the prefix `{tenant}/{fileId}_`)
  - `transform` with `replace`
  - the description and embedding paths
- `packages/filevora/src/metadata/host-schema.ts` and the migrations. There is **no index on the checksum** today. Versions are unique on `(file_id, name, recipe_id, recipe_version)`.
- `packages/filevora/src/ids.ts`: object keys `{tenantHash}/{fileId}_{version}.{ext}`, and the 1.4.0 HLS package layout under `{fileId}_hls/{packageId}/`.
- `packages/filevora/src/retention/*`, the 1.1.0 trash code, the 1.2.0 usage code, and the 1.3.0 job and event code.

## The core problem: storage is keyed by file, and deletion is by file prefix

Today every object belongs to exactly one file. Purge deletes everything under `{tenant}/{fileId}_`. If file B reuses file A's objects, then purging A (user delete, trash expiry, retention) would delete bytes that B still needs. Likewise, `transform` with `replace: true` on B must never overwrite objects that A uses.

So deduplication requires **reference-aware storage**. This is the heart of the design. Get it right, and record it in an ADR.

### 1. A content layer with reference counting

Add an additive table, for example `filevora_contents`:

| Column | Meaning |
| --- | --- |
| `id` | content id |
| `tenant_id` | tenants never share contents |
| `checksum` | SHA-256 hex of the original bytes |
| `bytes` | size, also part of the identity check |
| `detected_mime` | sniffed type |
| `storage_key` | where the shared original lives |
| `ref_count` | live and trashed files pointing to it |
| `created_at`, `updated_at` | |

- Unique on `(tenant_id, checksum, bytes)`.
- Files get an additive nullable `content_id` column.
- Index files on `(tenant_id, checksum)` for duplicate lookup.

**Shared versions.** Derived versions produced for a content are reusable by any file with the same content and the **same recipe** (`recipe_id` + `recipe_version`, including transform operations and preset options). Choose one model and justify it:

- **Content-level versions** (preferred): a table of versions keyed by `(content_id, name, recipe_id, recipe_version)`, with their own storage keys. File-level version rows reference them.
- **Object reference counts**: keep file-level version rows, and add a `filevora_objects(storage_key, ref_count)` table that every shared key goes through.

Whichever you choose, **an object is deleted only when no live or trashed file references it**. That covers originals, versions, sprites/VTT, and HLS packages (1.4.0).

**New object keys for shared content** live under a content prefix, for example `{tenantHash}/c/{contentId}/…`, so that file-prefix deletion can never remove them. Existing files keep their current keys. **Never rewrite or move existing objects as part of the migration.**

**Deletion paths become reference-aware.** This includes:
- permanent delete and purge (1.1.0)
- the trash expiry sweep
- retention
- empty trash
- old HLS package cleanup (1.4.0)
- transform `replace: true`

Each one decrements references, and removes objects only at zero. Keep the batched prefix delete from 1.4.0 for objects that a file exclusively owns.

**Concurrency:**
- two uploads of the same content at once must end with one content row and two references;
- a purge that races a new reference must never delete an object the new file needs.

Use the unique constraint plus conditional updates or row locks inside transactions, and test it on SQLite, PostgreSQL, and MySQL. Document the approach, including the case where the object delete happens after the commit (delete outside the transaction only once the reference count is zero, and tolerate retries).

**Copy-on-write.** Any operation that would modify a shared object in place must first give the file its own copy. Today that is `transform` with `replace: true`. Check whether anything else writes in place: re-description, attrs, EXIF stripping of versions, …

### 2. Behavior when a duplicate is detected

Add a config mode and a per-request override:

- **`dedup.mode`** (`FILEVORA_DEDUP_MODE`), default **`off`**, which keeps 1.x behavior exactly: every upload stores and processes its own copy.
- **Per request** `onDuplicate?: 'store' | 'share' | 'return-existing'` on `createUpload`, `createDirectUpload`, `createFromUrl`, and `createTextFile`. The host's `policy()` may force or forbid values, for example forcing `share` for everyone, or never allowing `return-existing`.

The three behaviors:

1. **`store`**: today's behavior. No reuse.
2. **`share`** (the main mode):
   - create a **new file record** with its own id, owner, name, attrs, tags, visibility, favorites, preset, and webhook;
   - point it at the existing content and **reuse every version that already exists for the requested recipe**;
   - queue processing only for missing versions; if nothing is missing, the file is `ready` immediately;
   - drop the newly uploaded bytes (delete the temporary object or parts).
3. **`return-existing`**:
   - return an existing **live** file with the same content, and create nothing;
   - allowed only when the caller may access that file: same owner by default, or tenant-wide only if `dedup.scope = 'tenant'` **and** the host's `authorize` allows `file.read` on it. Otherwise fall back to `share`.
   - This fits "the same user uploaded the same photo twice".

**Scope** (`dedup.scope`, `FILEVORA_DEDUP_SCOPE`): `owner` (default) or `tenant`.
- With `owner`, only files of the same owner are considered.
- With `tenant`, contents are shared across owners of the tenant. That saves more, but has the privacy implications described below.

**Identity check:** checksum **and** size **and** detected MIME must match. A checksum mismatch with the client-declared checksum still fails with `CHECKSUM_MISMATCH`, as today.

**Text files** (`createTextFile`): compute a checksum of the UTF-8 bytes (additive, since it is `NULL` today). Decide whether text files participate in dedup at all (they are stored in the database), and document the choice.

**What is never shared** (per-file, always): name, owner, attrs, tags (manual), favorites, visibility, library-hidden, webhook target, trash state, URL salt and delivery tokens, and the audit and events history.

**What is reused:**
- the original bytes
- versions for identical recipes, including HLS packages
- probe metadata (dimensions, duration)
- **descriptions, AI tags, and embeddings**

Before you decide on the last point, verify that descriptions depend only on content and model, not on the file name or attrs. Reuse them only when the model and description settings match, and add an option to disable AI reuse.

### 3. Pre-upload check ("instant upload"), owner-scoped only

A client that already knows the SHA-256 and size of a file can ask, before sending bytes, whether the content exists. For example: `createUpload({ checksum, bytes, …, onDuplicate: 'share' })` returns `{ status: 'deduplicated', file }` without an upload session.

**Security:** a hash is not proof of possession. If hash-only reuse worked across owners, anyone who learned a file's hash could obtain a copy of another user's private file. This is the classic deduplication attack. Therefore:

- instant upload is allowed only when a matching content is referenced by a live file **of the same owner**;
- it is disabled by default (`dedup.instantUpload`, `FILEVORA_DEDUP_INSTANT_UPLOAD=false`);
- in every other case, the bytes must be uploaded and verified before reuse.

Document this clearly, and test it.

### 4. Privacy and side channels

- **Never across tenants.** Add a test where two tenants upload identical bytes and share nothing: separate content rows and separate objects.
- **Never leak another owner's file.** With `scope: 'tenant'`, the response must not reveal another owner's file id, name, or metadata unless `authorize` allows `file.read` on it. `duplicateOf` is included only when the caller may read that file. Otherwise the response says only `deduplicated: true`, or nothing at all, if `dedup.discloseToUploader` is `false`. Decide the default, preferring not to disclose across owners, and document the existence-oracle risk.
- **Checksums are fingerprints.** Never put them in telemetry spans or metrics (1.5.0) or in stored event payloads (1.3.0). They are already returned on `FileRecord` to authorized callers; keep that unchanged.
- **Legal erasure.** Permanently deleting file A removes A and its reference. If another file B (of the same or another owner) references the same content, the bytes remain as B's content. Document what "erasure" means with dedup enabled, and give the host a way to see whether a content is still referenced (for example `purge` returns `bytesFreed: 0, contentStillReferenced: true`), without revealing who references it.

### 5. Interplay with earlier features

- **Quota and usage (1.2.0).** The quota keeps counting **logical** bytes per file (each file counts its full original), so dedup never lets users exceed their plan and the numbers stay predictable. `GetUsage` gains additive fields: physical original bytes after dedup, and `dedupSavedBytes`. Document both.
- **Trash (1.1.0).** A trashed file keeps its reference. Restore works. Purge releases the reference.
- **Delivery.** Tokens stay per file (with the per-file salt). Revoking B's links never affects A. Presigned S3 URLs point to the shared key, which is fine because the bytes are identical. Make sure nothing relies on per-object ACLs or object metadata that differs between files: for example, `Content-Disposition` with the file name must come from the signing request, not from object metadata. Check this.
- **Jobs and events (1.3.0).**
  - When versions are reused, no job is created, or a job record with state `succeeded` and reason `deduplicated`; choose and document.
  - `upload.completed` and `processing.completed` must **still be emitted** for the new file, so hosts waiting for them do not hang.
  - Add an additive `deduplicated: true` field to their payloads.
  - The progress SSE reaches the terminal state immediately.
- **HLS (1.4.0).** Packages are reusable per content and recipe, and the package cleanup is reference-aware.
- **Telemetry (1.5.0):**
  - metrics `filevora.dedup.hits` (by mode, scope, and outcome) and `filevora.dedup.saved_bytes`;
  - span attribute `filevora.dedup.outcome`;
  - no checksums.
- **MCP (1.6.0):**
  - `import_from_url` and `create_text_file` respect `dedup.mode` and policy;
  - add a read tool `find_duplicates`, scoped to what the principal can read;
  - never add a hash-only instant-upload tool.

### 6. Finding duplicates (works even with `dedup.mode = off`)

- `files.findDuplicates(fileId, ctx)`: the other live files with the same content that the caller may read. Also `GET /files/:fileId/duplicates`.
- `list()` gains a `checksum` filter (with an index), so hosts can check "do I already have this?" before uploading, as an authorized read.
- `files.duplicateReport(ctx, { ownerId?, limit?, cursor? })`: groups of duplicate files in the tenant, with counts and potential savings. Also `GET /files/duplicates`, an admin operation (`dedup.report`).

### 7. Backfill for existing data (opt-in)

Existing files predate the content table. Provide:

- `filevora dedup scan [--tenant] [--json]`: reports duplicate groups and potential savings, and changes nothing.
- `filevora dedup backfill [--tenant] [--dry-run] [--collapse]`:
  - registers existing originals as contents, pointing to their **existing** keys, without moving anything;
  - with `--collapse`, repoints duplicate files to one canonical content and deletes the redundant copies, only after verifying the checksum of the kept object.
  - It must be resumable, batched, and safe to rerun.
  - Collapsing is destructive for redundant objects, so it requires an explicit flag and prints a dry-run summary first.

## Public API (all additive)

### SDK (`filevora/server`)

- `onDuplicate` option on `createUpload`, `createDirectUpload`, `createFromUrl`, `createTextFile`.
- The result of upload completion (and of the instant-upload path) gains `deduplicated?: boolean`, `dedupOutcome?: 'shared' | 'returned-existing' | 'stored'`, and `duplicateOf?: string` (only when readable).
- `FileRecord` gains optional `contentId?: string | null`. Decide whether exposing the content id is useful or a leak; if in doubt, do not expose it publicly.
- `findDuplicates(fileId, ctx)`, `duplicateReport(ctx, options)`, and the `checksum` filter on `list()`.

### HTTP

- `onDuplicate` in the bodies of `POST /uploads`, `POST /uploads/direct`, `POST /files/from-url`, `POST /files/text`.
- `GET /files/:fileId/duplicates`, `GET /files/duplicates`, `GET /files?checksum=`.
- Make sure the static `/files/duplicates` cannot collide with `/files/:fileId`, and extend the route-ordering test.
- **Authorization:** `file.read` for per-file duplicates (checked for each returned file), `dedup.report` for the tenant report. Instant upload uses the existing upload operation, plus the owner rule.

### Client and React

`createUploadClient` gains an opt-in `computeChecksum: true` that hashes the file in the browser (Web Crypto, streamed in chunks for large files, with progress) and sends it with `createUpload`, which enables instant upload when the server allows it. Keep `filevora/client` free of Node built-ins. Document the CPU cost on large files.

### CLI

`filevora dedup scan` and `filevora dedup backfill`, as above. Add both to `schemas/cli-output.schema.json` and `docs/reference/cli.md`.

### Doctor

`filevora doctor` reports:
- the dedup mode, scope, instant-upload flag, and disclosure setting
- whether the backfill has run (the share of files with a `content_id`)
- reference-count integrity, through a cheap sampled check, or a full one with `--deep`: no content with `ref_count` different from the actual references, and no orphaned content objects

## Configuration (additive, `FILEVORA_*` naming)

| Option | Env var | Default | Notes |
| --- | --- | --- | --- |
| `dedup.mode` | `FILEVORA_DEDUP_MODE` | `off` | `off` / `share` / `return-existing`. Default for requests without `onDuplicate` |
| `dedup.scope` | `FILEVORA_DEDUP_SCOPE` | `owner` | `owner` / `tenant`. Never cross-tenant |
| `dedup.instantUpload` | `FILEVORA_DEDUP_INSTANT_UPLOAD` | `false` | Owner-scoped only, whatever the scope |
| `dedup.discloseToUploader` | `FILEVORA_DEDUP_DISCLOSE` | `false` across owners | Whether `deduplicated: true` is reported when the match belongs to another owner |
| `dedup.reuseDescriptions` | `FILEVORA_DEDUP_REUSE_DESCRIPTIONS` | `true` | Only when model and settings match |

Update the Zod schema, the env mapping, `schemas/config.schema.json`, `docs/configuration.md`, `.env.example`, the init templates, and the safe-defaults table in `docs/stability.md`.

## Documentation

- **`docs/dedup.md`**, covering:
  - what is compared (exact bytes, per tenant)
  - the three behaviors and when to use each
  - owner vs tenant scope
  - instant upload and why it is owner-only
  - what is shared and what is per-file
  - reference-aware deletion and what erasure means with dedup
  - quota (logical) vs physical storage in usage
  - interplay with trash, HLS, jobs and events, descriptions
  - finding duplicates and the report
  - backfill
  - a recommended UX ("You already uploaded this file. Use the existing one?")
  - out of scope
- **`docs/agents/dedup.md`**: the short agent version.
- **Skill:** add a need → feature row: "avoid duplicate uploads / reuse identical files / save storage" → `dedup.mode` + `onDuplicate`. Add stop conditions:
  - never enable `scope: 'tenant'` or `instantUpload` without the user's explicit decision;
  - never run `dedup backfill --collapse` without a reviewed dry run.
- **Other docs:**
  - README feature list
  - `llms.txt` and `llms-full.txt`
  - `docs/trash.md` and `docs/usage-and-quotas.md` (cross-links)
  - `docs/access-control.md` and `docs/security.md` (the dedup attack, the existence oracle, the mitigations)
  - `docs/agents/production-checklist.md`
  - the reference pages and OpenAPI
  - doc pages for any new error code
- **Manifest:**
  - add `contentDedup` with status `tested`, or `experimental` if you judge the reference-counting model should prove itself in production first (justify the choice in the ADR)
  - add `dedup` to `filevora.integration.json` and to the mapping
  - regenerate with `pnpm manifest`
- **ADR** (next free number), covering:
  - the content layer and reference counting
  - content-level versions vs object reference counts
  - key layout and no migration of existing objects
  - copy-on-write
  - the three behaviors and the defaults
  - scope
  - instant upload and possession
  - privacy and side channels
  - erasure semantics
  - logical quota
  - descriptions reuse
  - backfill
  - rejected alternatives: cross-tenant dedup, hash-only reuse across owners, physical quota, rewriting existing keys, perceptual dedup
- **`CHANGELOG.md`, `Unreleased` (to be released as 1.7.0):**
  - Added: content deduplication (off by default), duplicate finding, backfill, client checksum
  - Changed: none (all defaults keep 1.x behavior)

## Tests

Name files by topic (`dedup-share.test.ts`, `dedup-return-existing.test.ts`, `dedup-refcount.test.ts`, `dedup-privacy.test.ts`, `dedup-backfill.test.ts`, …). Cover at least:

1. With `dedup.mode = off`, uploads behave exactly as in 1.6: regression, including storage keys and processing.
2. `share`: a second upload of identical bytes creates a new file with its own metadata, stores no new object, starts no processing job, is `ready` at once, and its versions are byte-identical to the first file's.
3. `share` with a different preset reuses the shared versions and processes only the missing ones.
4. `return-existing` returns the existing file for the same owner. For another owner it falls back to `share`, unless tenant scope **and** `authorize` allow reading the existing file.
5. Identity: same checksum but different size or MIME is not a match (simulate it, since a real SHA-256 collision is not available).
6. **Reference counting:**
   - purge A while B references the content: B still works (download every version, HLS playback paths);
   - purge B: objects are removed;
   - the same via trash expiry, retention, and empty trash.
7. **Copy-on-write:** `transform` with `replace: true` on B leaves A's versions untouched.
8. **Concurrency** on SQLite, PostgreSQL, and MySQL:
   - parallel identical uploads produce one content with the right `ref_count`;
   - a purge racing a new reference never deletes needed objects.
9. **Privacy:**
   - two tenants with identical bytes share nothing;
   - with tenant scope, the uploader never receives another owner's file id or metadata without read permission;
   - with `discloseToUploader: false`, no `deduplicated` flag appears across owners;
   - checksums appear in no telemetry and no stored event payload.
10. **Instant upload:**
    - works for the same owner with a matching live file;
    - is refused for another owner, for a trashed-only match (decide and document), and when disabled;
    - a wrong size with the right hash is refused.
11. **Erasure:** permanent delete reports whether the content is still referenced, without revealing by whom.
12. **Usage:** the quota counts logical bytes for both files, and usage reports physical bytes and `dedupSavedBytes` correctly.
13. **Events and jobs:** the deduplicated file still emits `upload.completed` and `processing.completed` with `deduplicated: true`, and the job behavior matches the docs.
14. **Descriptions:** reused when the model matches, regenerated when the model or settings differ, and never reused when `reuseDescriptions` is false.
15. **`findDuplicates`, the report, and the `checksum` filter** respect authorization and pagination.
16. **Backfill:**
    - `scan` changes nothing;
    - `backfill` registers contents without moving objects;
    - `--collapse` keeps one verified copy, repoints the files, deletes the redundant objects, and is resumable and idempotent.
17. **Doctor** detects a corrupted reference count and an orphaned content object.
18. **The client checksum** works in the browser bundle (Web Crypto), streams large files, and adds no Node built-ins.
19. **Upgrade:** a 1.6.x database migrates additively, and rerunning migrate is a no-op.
20. The doc-honesty tests pass with every new route, env var, CLI command, capability, and error code.

## Ground rules

- Additive only. No renames or removals. With the defaults, behavior is identical to 1.6.
- Never move, rename, or rewrite existing objects in a migration. Only the explicit `backfill --collapse` deletes redundant copies.
- Never publish. Never run `pnpm release`. Do not change the package version. The maintainer releases 1.7.0.
- Edit `capabilities.hand.json` and regenerate. Never edit generated files by hand.
- `pnpm run ci`, `pnpm test` (with `REDIS_URL`), `pnpm test:docker`, and `pnpm run recipes` must pass.
- Commit in logical steps, in this order:
  1. migrations (contents, `content_id`, checksum index, shared versions or object references)
  2. reference-aware deletion everywhere, plus copy-on-write, with tests, **before** any sharing is enabled
  3. the `share` and `return-existing` paths
  4. instant upload and the client checksum
  5. `findDuplicates`, the report, and the list filter
  6. backfill, scan, and doctor
  7. integration with usage, events, telemetry, and MCP
  8. docs, manifest, and skill
  9. CHANGELOG

## Final report

At the end, report:

- what changed, per commit
- the model chosen for shared versions, and why
- every deletion path made reference-aware
- the concurrency approach and the test results on the three databases
- the privacy defaults chosen
- every deviation from this prompt and why
- open questions for the maintainer, for example: should `dedup.mode` default to `share` in 2.0, and should text files participate?
