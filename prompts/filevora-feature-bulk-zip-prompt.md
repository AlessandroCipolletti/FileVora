# Feature: Bulk operations and on-the-fly ZIP downloads (target release: Filevora 1.8.0)

You are working in the Filevora repository (`https://github.com/AlessandroCipolletti/Filevora`). Filevora is a stable 1.x library: a headless TypeScript SDK for the file lifecycle (resumable upload, S3 storage, BullMQ processing, signed delivery, descriptions, semantic search). It is in production inside Boostrad.

This feature ships in **Filevora 1.8.0**, a minor release. It builds on:

- **1.1.0**: trash and restore
- **1.2.0**: usage and quotas
- **1.3.0**: jobs and the event log
- **1.4.0**: HLS, experimental
- **1.5.0**: OpenTelemetry, experimental
- **1.6.0**: the MCP server
- **1.7.0**: content deduplication

If any of these is missing from the branch you start from, stop and tell the maintainer.

Everything must be additive and backward compatible under `docs/stability.md`.

## Goal

Media-library products constantly need "select many → act". Add two capabilities:

1. **Bulk operations** on many files at once: trash, restore, permanently delete, add/remove/replace tags, patch attributes, change visibility, favorite/unfavorite, hide from library, and reprocess. Files can be selected **by id list** (a user's checkbox selection) or **by filter** ("all videos tagged `draft` older than 30 days"). Small selections run synchronously. Large ones run as tracked jobs with progress, cancel, and a per-file report.
2. **ZIP downloads generated on the fly**: a user selects files (or a filter), and the browser downloads one `.zip` streamed straight from S3 through Filevora. No temp files, no buffering whole files in memory. There is also an optional "prepare" mode for huge archives.

## Read first

- `docs/stability.md` and the 1.1.0–1.7.0 ADRs, especially 1.1.0 (trash, `trashMany`/`restoreMany`), 1.3.0 (jobs, event log, retry), 1.6.0 (MCP scopes), and 1.7.0 (reference-aware deletion).
- `packages/filevora/src/server/service.ts`:
  - `getMany` / `readMany`, `trashMany`, `restoreMany`, and the private `runBatchFileOp`. As of 1.5.0 it runs items sequentially. It caps the list at `defaults.maxFilesPerBatch` (default **10**, maximum **100**, `FILEVORA_MAX_FILES_PER_BATCH`), and it fails an oversize list with `INVALID_CONFIG`.
  - the single-file methods you will reuse: trash, restore, purge/delete, tags, attrs, visibility, favorite, library-hidden, reprocess (1.3.0)
  - delivery: `signUrl`, `mintDownloadTicket`, `openOriginal`, the `/content` streaming code with `Range`
- `packages/filevora/src/server/list-query.ts`: the `GET /files` filter language. Bulk selection by filter must use exactly the same parser and semantics.
- `packages/filevora/src/http/route-table.ts`: existing `POST /files/batch` (a **read**: `getMany`), `POST /files/trash`, `POST /files/restore`, `POST /trash/empty`. Do not change their behavior.
- `packages/filevora/src/storage/s3.ts`: streaming reads (`openObject` or equivalent), and whether it supports backpressure and abort.
- The 1.3.0 job records and `jobs` API, and the 1.6.0 MCP tool scopes.

## Part 1: Bulk operations

### 1. Selection

A bulk request selects files in one of two ways:

- **`fileIds: string[]`**: an explicit list, deduplicated, validated, and tenant-scoped.
- **`filter: ListQuery`**: the same object `GET /files` accepts (type, tags, dates, size, mime, visibility, `trashed`, …), parsed by the **same** `list-query` code.
  - **Snapshot semantics:** the filter is resolved to a fixed id set when the bulk operation starts. Files that start matching later are not included, and files that stop matching are still processed if they were in the snapshot, provided they still pass the per-item checks. Document it.
  - **Safety guard:** a filter-based request must carry `expectedCount`, the number the UI showed the user. If the snapshot differs by more than a small tolerance (exact by default), fail with a new error code such as `BULK_SELECTION_CHANGED`, and change nothing. This prevents "delete all" from hitting far more files than the user saw.
  - An **empty filter** (match everything) is refused unless `allowAll: true` is passed explicitly.

### 2. Operations (each reuses the single-file code path)

| Operation | Params | Authorize operation (per item) |
| --- | --- | --- |
| `trash` | — | `file.trash` |
| `restore` | — | `file.restore` |
| `purge` (permanent) | `confirm: 'permanently-delete'` | `file.purge` |
| `tags` | `add?`, `remove?`, `replace?` (manual tags only) | `file.tags` (use the existing name) |
| `attrs` | `set?`, `unset?` (merge, never a blind overwrite) | `file.attrs` |
| `visibility` | `visibility: 'private' \| 'public'` | `file.visibility` |
| `favorite` | `favorite: boolean` (per principal) | `file.favorite` |
| `libraryHidden` | `hidden: boolean` | `file.libraryHidden` |
| `reprocess` | `preset?`, `onlyFailed?`, `describe?` (1.3.0) | `files.reprocess` |

Use the operation names that already exist in the route table and `authorize`. Do not invent new ones for existing single-file actions.

- **Every item goes through the same code as the single-file action.** There is no bulk SQL shortcut that skips:
  - validation
  - quota and policy checks (for example `public` still needs `FILEVORA_ALLOW_PUBLIC_FILES`)
  - trash semantics
  - 1.7.0 reference counting
  - delivery revocation
  - events
  - audit
  - usage-cache invalidation

  Batch these internally where it is safe (cache invalidations and usage refreshes once per chunk), but never change their outcome.
- **Authorization.** The bulk request itself needs a `bulk.<operation>` authorize call, so a host can, for example, forbid bulk purge entirely. Then **each item** is authorized with its single-file operation and its `FileRecord`. Checking thousands of items one by one is slow, so add an optional handler callback `authorizeMany({ principal, operation, files })` that returns per-file decisions. When it is absent, fall back to per-item `authorize`. Items that are denied are reported as `FORBIDDEN` and skipped. They never fail the whole batch.
- **Purge** requires the explicit `confirm` value, has its own `bulk.purge` operation, and is **never** available from MCP (1.6.0) or from filter-based selection without `expectedCount`.

### 3. Execution modes

- **Synchronous:** when the selection is at most `bulk.maxSyncItems` (`FILEVORA_BULK_MAX_SYNC_ITEMS`, default `100`, maximum `500`), run the operation inside the request and return per-item results.
  - Use bounded concurrency (`bulk.concurrency`, default `8`) for storage-touching operations, and chunked transactions for database-only operations.
  - Respect the request time: if the work cannot finish within a safe budget, switch to async (see below), or refuse with a clear error. Decide which, and document it.
- **Asynchronous:** larger selections, up to `bulk.maxItems` (`FILEVORA_BULK_MAX_ITEMS`, default `10000`), or any request with `mode: 'async'`, become a **1.3.0 job** of type `bulk`. That gives you `GET /jobs/:jobId` for progress, cancel, and the job history.
  - The job stores the id snapshot and a cursor, processes in chunks, and is **resumable** after a worker crash: no item is processed twice, since every operation is idempotent per item.
  - On cancel, it stops at the next chunk boundary and reports what was done.
  - The final report (per-item outcome, counts by outcome and error code) is readable through `GET /bulk/:bulkId`, or through the job. Store it with the job history retention.
- **Idempotency.** Bulk requests accept an `idempotencyKey`. A repeated request with the same key and body returns the original result or job. The same key with a different body returns `IDEMPOTENCY_CONFLICT`.
- **Atomicity.** The default is **per-item** (partial success is normal and reported). For synchronous **database-only** operations (tags, attrs, favorite, libraryHidden), add an opt-in `atomic: true`: all items commit in one transaction or none do. Never offer atomic mode for operations that touch storage or delivery (trash, purge, visibility, reprocess). Document why.

### 4. Results

- Per item: `{ fileId, ok, errorCode?, changed? }`, where `changed: false` means it was already in the requested state (idempotent no-op).
- Summary: counts by `ok` and by error code, the duration, and, for async, the job id.
- The order follows the input order for `fileIds`, and id order for filters.

### 5. Events, audit, telemetry

- **Per-file events stay exactly as for single-file actions** (`file.trashed`, …). Consumers must not see different events because an action was done in bulk.
- **Additive events** `bulk.started` and `bulk.completed` (with summary counts and no file lists) go to the event log and, if configured, to webhooks.
- **Webhook volume:** a 10,000-file bulk trash produces 10,000 webhooks. Document it, and make sure webhook delivery stays rate-bounded through the queue.
- **Audit and the event actor** record the principal and an additive `bulkId` on every per-file event.
- **Telemetry (1.5.0):** a span per bulk request and per chunk; metrics `filevora.bulk.items` (by operation and outcome) and `filevora.bulk.duration`. No ids on metrics.

### 6. Compatibility with existing batch endpoints

- `POST /files/batch` (read), `POST /files/trash`, and `POST /files/restore` keep their exact behavior, limits, and error codes, including `INVALID_CONFIG` when the list is too long. Document them as the simple id-list forms, and point to the bulk API for more.
- `trashMany` and `restoreMany` stay as they are. Internally they may delegate to the new engine only if their observable behavior is identical (test it).

## Part 2: ZIP archives

### 1. Two ways to get an archive

- **Stream** (default): the client asks Filevora to **mint an archive URL** for a selection. The browser opens it with a normal GET (an `<a href>` or `window.location`), and Filevora streams a ZIP built on the fly from S3 objects. Nothing is written to disk or kept whole in memory.
- **Prepare** (optional, for huge archives or hosts whose HTTP layer cannot stream long responses, such as some serverless platforms): a 1.3.0 job builds the ZIP into a **temporary S3 object**, then exposes a short-lived presigned URL.
  - Temporary archives expire (`archive.preparedTtlHours`, default `24`) and are deleted by the cleanup sweep.
  - They are not counted in the quota, and are reported separately in usage if that is easy. Otherwise document it.
  - An `archive.prepared` event fires when the archive is ready.

### 2. Minting

`files.createArchive(ctx, { fileIds? | filter?, expectedCount?, version?, naming?, folders?, includeManifest?, filename?, mode? })`:

- **Selection** follows the same rules as bulk (snapshot, `expectedCount` for filters, no empty filter without `allowAll`).
- **Authorization:** `archive.create` for the request, and each file is checked with the existing **delivery/read** operation (with `authorizeMany` if available). Files that are denied, trashed, purged, or still processing without the requested version are **left out** and listed in the result (`skipped: [{ fileId, reason }]`), not silently dropped.
- **`version`** chooses what goes in for each file:
  - `'_original'` (default)
  - a named version (`'hd'`, `'720p'`, …), falling back to `_original` when it is missing, or skipped if `strictVersion: true`
  - or a per-kind map (`{ image: 'hd', video: '720p', default: '_original' }`)

  HLS packages (1.4.0) are **not** archived. Use an MP4 version. Text files are included as `.txt`.
- **The snapshot is stored server-side** in an additive table, for example `filevora_archives`, with id, tenant, principal, items (file id, version, object key, size, entry name), mode, expiry, and status. The URL carries a short signed token referencing it, because a long id list does not fit in a URL. The token TTL is `archive.urlTtlSeconds` (default `900`, maximum `86400`).
- **The result** includes the URL, `expiresAt`, `archiveId`, file count, `skipped`, and **the exact archive size in bytes** when known (see below), so the UI can show "Download 1.8 GB (42 files)".
- **Limits:**
  - `archive.maxFiles` (`FILEVORA_ARCHIVE_MAX_FILES`, default `1000`)
  - `archive.maxBytes` (`FILEVORA_ARCHIVE_MAX_BYTES`, default e.g. 10 GB for stream, configurable)
  - concurrent archive streams per tenant (`archive.maxConcurrentPerTenant`, default `2`)

  Exceeding a limit fails with a new code such as `ARCHIVE_TOO_LARGE` or `RATE_LIMITED` (reuse it if 1.6.0 added it), with the limits in the error details.

### 3. Streaming the ZIP

`GET /content/archive/:token` streams the archive.

- **Format.** ZIP with the **STORE** method (no compression) by default. Media files are already compressed, deflating them wastes CPU, and STORE makes the output size **deterministic**.
  - Optionally deflate text-like entries (`.txt`, `.csv`, `.json`, PDF) with `compress: 'text'`. If you implement it, drop the exact-size promise for those archives.
  - Use **Zip64** when any entry or the total exceeds 4 GiB, or when there are more than 65,535 entries.
  - Use **data descriptors** (CRC-32 computed while streaming, written after each entry) so nothing needs to be read twice.
  - Set the UTF-8 file-name flag.
  - Write correct DOS timestamps, taken from the file's `createdAt` (document which date you use).
- **Exact `Content-Length`.** With STORE and known object sizes, the archive length can be computed before streaming. Send it, so browsers show real progress. Test that the computed length equals the bytes actually sent, including the Zip64 cases.
- **Implementation.** Decide in the ADR between:
  - a small, well-tested in-repo streaming ZIP writer (STORE + Zip64 + data descriptors + streaming CRC-32, about a few hundred lines);
  - a dependency (for example `yazl` / `archiver` / `zip-stream`).

  The package policy is no new **required** runtime dependency unless justified. If you add one, it must stream with backpressure, support Zip64, and run in Node 22+. Prefer the in-repo writer if it stays small and is fuzz-tested against real unzip tools.
- **Backpressure and abort:**
  - read S3 objects one at a time as streams, and pipe them with backpressure;
  - never buffer a whole file;
  - when the client disconnects, abort the current S3 read and stop;
  - memory use must stay roughly constant whatever the archive size, so add a test that measures it.
- **At stream time:** re-check each file before writing its entry. If it was trashed, purged, or its visibility changed in a way that revokes access since minting, skip it, and record that in the manifest (below). The entry list and sizes are fixed at minting, so if a file disappears you cannot keep the promised `Content-Length`. Decide and document how to handle that, for example:
  - write a placeholder entry of the same size (not acceptable);
  - fail the stream;
  - or revalidate all items at the start of the stream (before sending headers), and recompute the length then.

  Prefer revalidating at the start of the stream. A change in the middle of the stream is rare: abort cleanly, and make the error visible in telemetry and events.
- **Entry names:**
  - default `naming: 'original'` uses the uploaded name;
  - sanitize everything: strip path separators, `..`, absolute paths, control characters, and Windows-reserved names and characters; cap the length; preserve the extension, or fix it from the detected MIME;
  - make names unique (`photo.jpg`, `photo (2).jpg`, …);
  - other options: `naming: 'id'` (`{fileId}.{ext}`), and `folders: 'none' | 'kind' | 'date'` (for example `images/`, `videos/`, or `2026/12/`);
  - add a fuzz test for path traversal and zip-slip names.
- **`manifest.json`** (`includeManifest`, default `true`), the last entry in the archive: archive id, creation time, and one entry per file (fileId, name in the ZIP, version, bytes, mime, sha256 of the included object if known), plus `skipped` with reasons. It is useful for agents and for import back elsewhere. Never include signed URLs or secrets.
- **Headers:**
  - `Content-Type: application/zip`
  - `Content-Disposition: attachment; filename*=UTF-8''…`, with the sanitized `filename` (default `filevora-<date>.zip`)
  - `Cache-Control: no-store`
- **Range and resume** are out of scope in this release. A deterministic STORE layout would make them possible later, but the CRCs are only known after streaming. Note it in the ADR as future work.
- **Delivery modes:** archives always stream **through Filevora** (proxy bandwidth), since the ZIP is assembled server-side. Document the bandwidth cost, and recommend `prepare` mode (presigned S3 download) for very large archives or high traffic.
- **Access logging and `last_accessed_at`:** update them once per file per archive, not per byte. Respect the 1.4.0 debounce rules.

### 4. Interplay with earlier features

- **Trash (1.1.0):** trashed files are skipped unless the selection explicitly says `trashed: 'only'`. Downloading the trash is allowed, and useful before emptying it.
- **Usage (1.2.0):** archives do not change usage. Prepared temporary objects are reported separately or excluded (documented).
- **Jobs and events (1.3.0):** prepare mode and async bulk are jobs, with progress, cancel, retry, and events.
- **HLS (1.4.0):** packages are excluded. Use MP4 versions.
- **Telemetry (1.5.0):** a span per archive stream (files, bytes, duration, outcome); metrics `filevora.archive.count`, `filevora.archive.bytes`, `filevora.archive.duration`. No file names, tokens, or checksums.
- **MCP (1.6.0):**
  - expose `bulk_update_files` in the **write** scope, for tags, attrs, visibility, favorite, and libraryHidden only, with a low cap (for example 100) and id lists only (no filters, no purge, no trash, unless you justify trash with a cap);
  - expose `create_archive_url` in the **delivery** scope with the same TTL cap as other delivery links;
  - never expose bulk purge.
- **Dedup (1.7.0):** bulk purge and trash go through reference-aware deletion. Archives may contain the same bytes twice under different names. That is correct; do not dedupe entries.

## Public API (all additive)

### SDK (`filevora/server`)

- `bulk(ctx, { operation, fileIds? | filter?, expectedCount?, allowAll?, params, mode?: 'auto' | 'sync' | 'async', atomic?, idempotencyKey? }): Promise<BulkResult | BulkJob>`. Add typed convenience wrappers if they read better (`bulkTrash`, `bulkTags`, …), but keep one engine.
- `getBulk(bulkId, ctx)`: the status and the report.
- `createArchive(ctx, options): Promise<ArchiveGrant>`, `getArchive(archiveId, ctx)`, `cancelArchive(archiveId, ctx)` (for prepare mode).

### HTTP

| Route | Notes |
| --- | --- |
| `POST /files/bulk/trash` · `/bulk/restore` · `/bulk/purge` · `/bulk/tags` · `/bulk/attrs` · `/bulk/visibility` · `/bulk/favorite` · `/bulk/library-hidden` · `/bulk/reprocess` | One route per operation, so OpenAPI and `authorize` stay explicit. Choose `POST /files/bulk/:operation` with a validated enum only if the route table handles it more cleanly, and record the choice |
| `GET /bulk/:bulkId` | Status and report |
| `POST /files/archive` | Mint. Returns `ArchiveGrant` |
| `GET /archives/:archiveId` | Status (prepare mode), skipped files |
| `POST /archives/:archiveId/cancel` | Prepare mode |
| `GET /content/archive/:token` | The streamed ZIP, token-authorized like `/content/:token` |

Check that none of the new static paths collides with `/files/:fileId`, `/content/:token`, or the 1.4.0 HLS routes, and extend the route-ordering test.

### Handler options

- `authorizeMany?` (optional, batched authorization).
- Nothing else is required. The existing `authenticate`, `authorize`, and `policy` keep working.

### Client and React

- `client.downloadArchive(selection, options)`: calls `POST /files/archive`, then starts the browser download from the returned URL (an anchor click, never a `fetch` of the whole body into memory), and returns the grant.
- An optional React hook `useBulkOperation(client)` that returns `{ run, progress, result, cancel }` and polls `GET /bulk/:bulkId` (or the 1.3.0 event log) for async jobs. It renders no UI.
- Keep `filevora/client` free of Node built-ins.

### CLI

- `filevora bulk <operation> --tenant <id> (--ids <file> | --filter <json>) --expected-count <n> [--dry-run] [--json]`, for operators, where `--dry-run` resolves the snapshot and prints counts without acting.
- `filevora archive create --tenant <id> … [--prepare]` and `filevora archive status <id>`.

Add them to `schemas/cli-output.schema.json` and `docs/reference/cli.md`.

## Configuration (additive, `FILEVORA_*` naming)

| Option | Env var | Default |
| --- | --- | --- |
| `bulk.maxSyncItems` | `FILEVORA_BULK_MAX_SYNC_ITEMS` | `100` (maximum 500) |
| `bulk.maxItems` | `FILEVORA_BULK_MAX_ITEMS` | `10000` |
| `bulk.concurrency` | `FILEVORA_BULK_CONCURRENCY` | `8` |
| `archive.maxFiles` | `FILEVORA_ARCHIVE_MAX_FILES` | `1000` |
| `archive.maxBytes` | `FILEVORA_ARCHIVE_MAX_BYTES` | `10737418240` (10 GiB) |
| `archive.maxConcurrentPerTenant` | `FILEVORA_ARCHIVE_MAX_CONCURRENT` | `2` |
| `archive.urlTtlSeconds` | `FILEVORA_ARCHIVE_URL_TTL_SECONDS` | `900` (maximum 86400) |
| `archive.preparedTtlHours` | `FILEVORA_ARCHIVE_PREPARED_TTL_HOURS` | `24` |

Update the Zod schema, the env mapping, `schemas/config.schema.json`, `docs/configuration.md`, `.env.example`, the init templates, and the safe-defaults table in `docs/stability.md`. `FILEVORA_MAX_FILES_PER_BATCH` keeps governing only the existing simple batch endpoints.

## Documentation

- **`docs/bulk.md`**, covering:
  - selection by ids vs filter, snapshot semantics, `expectedCount` and `allowAll`
  - the operation table with authorize operations
  - sync vs async, chunking, resume, cancel
  - idempotency
  - atomic mode and its limits
  - results and error codes
  - events and webhook volume
  - `authorizeMany`
  - a recommended UX ("Select all 3,214 matching files", confirmation for purge)
  - the existing simple batch endpoints
- **`docs/archives.md`**, covering:
  - stream vs prepare
  - selection and version choice
  - naming, folders, sanitization
  - the manifest
  - exact size and progress
  - limits
  - bandwidth cost
  - skipped files
  - revalidation and failure behavior
  - no resume
  - examples for a download button
- **`docs/agents/bulk.md` and `docs/agents/archives.md`**: the short agent versions.
- **Skill:** add need → feature rows: "select many / delete all / tag many" → bulk; "download as zip" → archive. Add stop conditions:
  - never run a filter-based bulk purge or trash without showing the user the count first and passing `expectedCount`;
  - never use `allowAll` without explicit user intent.
- **Other docs:**
  - README feature list
  - `llms.txt` and `llms-full.txt`
  - `docs/access-control.md` (archive tokens)
  - `docs/security.md` (zip-slip naming, selection guards, purge confirmation)
  - `docs/agents/production-checklist.md` (limits, bandwidth, prepare mode on serverless)
  - `docs/reference/events.md`
  - OpenAPI and the reference pages
  - doc pages for every new error code
- **Manifest:**
  - add `bulkOperations` and `zipArchives` with status `tested`
  - add `bulk` and `archives` to `filevora.integration.json` and to the mapping
  - regenerate with `pnpm manifest`
- **ADR** (next free number), covering:
  - selection, snapshot, and guards
  - per-item reuse of single-file paths
  - `authorizeMany`
  - sync/async thresholds and resumability
  - atomic mode scope
  - the ZIP format choices (STORE, Zip64, data descriptors, exact length)
  - the in-repo writer vs a dependency
  - revalidation at the start of the stream
  - naming and sanitization
  - the manifest
  - prepare mode
  - rejected alternatives: bulk SQL shortcuts, deflate by default, fetching the ZIP into memory on the client, putting id lists in URLs, Range support now
- **`CHANGELOG.md`, `Unreleased` (to be released as 1.8.0):**
  - Added: bulk operations, ZIP archives (stream and prepare), `authorizeMany`, client download helper, CLI
  - Changed: none

## Tests

Name files by topic (`bulk-sync.test.ts`, `bulk-async.test.ts`, `bulk-authorize.test.ts`, `archive-stream.test.ts`, `archive-zip-format.test.ts`, `archive-prepare.test.ts`, …). Cover at least:

**Bulk**

1. Every operation by id list, synchronously: per-item results, `changed: false` for no-ops, and the same events, audit, and revocation as single-file actions (compare against the single-file path).
2. Filter selection: the snapshot is taken at start, `expectedCount` mismatch returns `BULK_SELECTION_CHANGED` with nothing changed, and an empty filter without `allowAll` is refused.
3. Per-item authorization: denied items are reported `FORBIDDEN` and skipped; `bulk.<operation>` denial refuses the whole request; `authorizeMany` is used when present and gives the same outcome as per-item `authorize`.
4. Async: above the sync threshold a `bulk` job is created; progress advances; cancel stops at a chunk boundary; a simulated worker crash resumes without reprocessing items; the report is complete.
5. Idempotency key replays and conflicts.
6. Atomic mode: a failure on one item rolls back all items for database-only operations; it is refused for trash, purge, visibility, and reprocess.
7. Purge requires `confirm`, is reference-aware (1.7.0 shared content survives), and is not reachable through MCP.
8. Visibility to `public` without `FILEVORA_ALLOW_PUBLIC_FILES` fails per item. Quotas and policy are enforced per item.
9. The existing `POST /files/batch`, `POST /files/trash`, `POST /files/restore`, `trashMany`, and `restoreMany` behave exactly as before (regression).
10. Tenant isolation: ids from another tenant are reported as not found, never acted on.

**Archives**

11. The streamed ZIP opens with real tools: `unzip -t`, Python `zipfile`, and, if available in CI, `7z` and macOS `ditto`/Archive Utility through documented manual checks. Content and CRC match the source objects.
12. Zip64: an archive whose total exceeds 4 GiB, using a sparse or synthetic object source in the emulator so CI does not move real gigabytes, and one with more than 65,535 entries (tiny files). Both validate.
13. `Content-Length` equals the bytes sent in every case tested.
14. Memory stays bounded while streaming a large synthetic archive: measure RSS growth.
15. Client disconnect aborts the S3 read promptly.
16. Naming: duplicates become unique; traversal, absolute, control-character, and reserved names are sanitized (fuzz test); extensions are corrected from the MIME; folders modes work.
17. Version choice: a named version, fallback to `_original`, `strictVersion` skipping, the per-kind map, HLS excluded, and text files as `.txt`.
18. Skipped files (denied, trashed, processing, purged after minting) are listed in the grant and in `manifest.json`. Revalidation at the start of the stream recomputes the length. A deletion in the middle of the stream aborts cleanly, with telemetry and an event.
19. Tokens: expired, tampered, or other-tenant tokens are refused, and the token TTL is capped.
20. Limits: `maxFiles`, `maxBytes`, and the concurrent-streams limit each give their error with details.
21. Prepare mode: a job builds the object, a presigned URL works, `archive.prepared` fires, expiry cleanup deletes the object, and cancel stops the job.
22. MCP: `bulk_update_files` respects scope and cap; `create_archive_url` respects the delivery scope and the TTL cap; no purge tool exists.
23. Telemetry: spans and metrics appear, with no names, tokens, or checksums.
24. The client `downloadArchive` triggers a navigation, not a `fetch` of the body, and the bundle has no Node built-ins.
25. Upgrade: a 1.7.x database migrates additively, and rerunning migrate is a no-op.
26. The doc-honesty tests pass with every new route, env var, CLI command, schema, error code, and capability.

## Ground rules

- Additive only. No renames or removals. The existing batch endpoints and methods are unchanged.
- Every bulk item uses the single-file code path. No shortcut may skip validation, quota, authorization, events, audit, revocation, or reference counting.
- No new required runtime dependency without an ADR justification.
- Never publish. Never run `pnpm release`. Do not change the package version. The maintainer releases 1.8.0.
- Edit `capabilities.hand.json` and regenerate. Never edit generated files by hand.
- `pnpm run ci`, `pnpm test` (with `REDIS_URL`), `pnpm test:docker`, and `pnpm run recipes` must pass. Add a recipe that runs a bulk tag operation and downloads a ZIP end to end.
- Commit in logical steps, in this order:
  1. the bulk engine (selection, snapshot, per-item execution, results)
  2. authorization, including `authorizeMany`
  3. the async bulk job, resume, cancel, and idempotency
  4. the streaming ZIP writer, with format tests
  5. archive minting, streaming, and revalidation
  6. prepare mode
  7. HTTP, client, React, CLI, and MCP
  8. events, telemetry, docs, manifest, and skill
  9. CHANGELOG

## Final report

At the end, report:

- what changed, per commit
- the ZIP writer choice and its validation results with real unzip tools
- the memory measurements for large archives
- the sync and async thresholds, and the measured throughput for each operation
- every deviation from this prompt and why
- open questions for the maintainer, for example: should archives get Range and resume support later, and should `maxFilesPerBatch` be raised in 2.0?
