# Changelog

## Unreleased

## 1.13.0 - 2026-12-16

### Added

- **Smart-crop versions stay off until the host turns them on.** `FILEVORA_SMART_CROP_ENABLED` (`smartCrop.enabled`) defaults to false. A host that leaves it off keeps the same image processing: no focus detection, no `-smart` version, and the same counterpart bytes. With the flag on, `media-library` gains `HD-smart` and `SD-smart`, and `web-optimized` gains `hd-smart` and `thumbnail-smart`. Each twin uses the same format and max size as its counterpart. Ratio sets are `16:9` (the default) and `4:3`. The twins are for images. Video, audio, PDF, and text are skipped. Design: [ADR 0044](adr/0044-smart-crop.md), [docs/smart-crop.md](docs/smart-crop.md), [docs/agents/smart-crop.md](docs/agents/smart-crop.md).
- **The host can store a focus and read the crop.** A ready smart version carries `crop` (the chosen ratio and the normalized box). The file carries `focus`: the manual point when one is stored, otherwise `crop.focus` of a ready smart version. `PUT /files/:fileId/focus` and `files.setFocus` (the same method is `setFocus` on `createUploadClient`) take `{ x, y }` as fractions from 0 to 1, or JSON `null` to clear the point, and re-encode the smart rows only. The operation is `file.focus`. Hosts that return `true` from `authorize` are unchanged. Allowlists must add `file.focus`. `SMART_CROP_DISABLED`, `SMART_CROP_UNSUPPORTED`, and `FOCUS_INVALID` write nothing when the feature is off, the file is not an image, or the point is missing or outside 0 to 1.
- **Backfill and a smart-crop-only reprocess add the twins to files that already exist.** `filevora smart-crop backfill` writes missing smart versions. With the flag off, the command writes nothing. `reprocessFile({ smartCropOnly: true })`, including bulk reprocess, encodes only the twins.
- **The detector chain defaults to `smartcrop,attention`.** `FILEVORA_SMART_CROP_DETECTOR` is that string. A host passes `smartCrop.detector` as a function on `createFiles`. It runs first and is recorded as `host`. It is not an environment variable. The JSON worker child keeps the string chain. An in-process worker receives the function. Optional description-box reuse is `FILEVORA_SMART_CROP_USE_DESCRIPTIONS` (default false): the same Gemini request the host already makes, no extra call, and no automatic re-crop when the description arrives later. Apply a late box with `reprocessFile({ smartCropOnly: true })`.
- **Built-in faces stay deferred.** The `faces` token returns null. No face model ships with the package. A host passes `smartCrop.detector` for its own face detector.
- **`pnpm bench:smart-crop` measures the crop.** It reads the committed fixture set and writes its report under the system temp directory. The recorded numbers are in [docs/benchmarks/smart-crop.md](docs/benchmarks/smart-crop.md).
- **Telemetry records the detector and the outcome.** The span is `filevora.processing.smart_crop`. The metrics are `filevora.smart_crop.duration` and `filevora.smart_crop.count`, with the detector and the outcome only. Coordinates, file ids, and tenant ids are left off.
- **`filevora migrate` is required before a focus can be stored.** The migration adds nullable `filevora_assets.focus_json` and `description_subject_json`. A subject box is read only when `description_subject_json` exists. Existing rows stay null.
- **`smart_crop.skipped` is an event-log row.** A source whose short side is under 64 px after orientation records that row (reason `source-too-small`) and writes no smart version. The name is not a webhook event.
- **The end-to-end recipe is `smart-crop-e2e`.** It lives in `docs/recipes/smart-crop-e2e/`.

### Changed

- None for a host that leaves the flag off.

## 1.12.0 - 2026-12-16

### Added

- **A request can choose trash without changing the process.** `FILEVORA_TRASH_ENABLED` is still one value for the whole process, and it still defaults to false, so `DELETE` stays permanent for a host that does not send a policy. `UploadPolicy.trashEnabled` and `trashRetentionDays` now apply to that request only. Filevora does not store a per-tenant trash column. Omit both fields and the process config is used, including the existing rule that explicit trash, restore, purge, and empty-trash stay available. Send `trashEnabled: false` and `DELETE` permanently deletes, while trash, restore, and empty-trash return `TRASH_DISABLED` and write nothing. Send `trashEnabled: true` and `DELETE` soft-trashes. `trashRetentionDays` must be an integer from 1 to 3650 or the call is `INVALID_CONFIG` and the file is unchanged. `permanent=true` and purge still delete immediately. The worker that removes expired trash does not read the flag, so a file already in trash is still purged when `purge_after` passes. Design: [ADR 0043](adr/0043-per-request-trash-policy.md), [docs/agents/trash.md](docs/agents/trash.md).
- **The host can choose the preset and stop Gemini before the call.** `policy.preset`, when set, replaces the preset in the upload body and the process default, so a client cannot ask for an encode the plan does not allow. An unknown name is still rejected. `policy.describe: true` asks for a description even if the body says false. `policy.describe: false` does not ask for one, including `POST /files/:id/describe`. Omit `policy.describe` and the body plus `FILEVORA_DESCRIBE_FILES` decide, as before. `setDescriptionAdmit` from `filevora/server` is a function the worker calls in process, after a source copy exists and before Gemini. It is not an environment variable and it is not a webhook. Return `{ accept: false }` and Gemini is not called; the description is stored as `failed` with `DESCRIPTION_FAILED`. Return `{ accept: true, release }` after reserving a slot; `release` runs only when that description does not finish. Do not install the hook and Gemini runs as before. One exception: completing a direct upload without sending `describe` again, while descriptions are enabled, follows `FILEVORA_DESCRIBE_FILES` instead of leaving the choice made at the start of the upload untouched.

### Fixed

- **Direct upload and URL import use the request size cap.** Presigned upload and URL import were checking only the process ceiling, so a workspace with a lower `policy.maxFileBytes` could still store a larger original. The process `defaults.maxFileBytes` remains the ceiling. A lower `policy.maxFileBytes` is now `FILE_TOO_LARGE` before a direct grant is signed, and a downloaded URL larger than that limit is not kept. Chunked upload already used this cap.
- **Deleting a folder cannot give two siblings the same name.** `DELETE /folders/:id` reattaches children to the parent. It now returns `FOLDER_NAME_TAKEN` and writes nothing when a child folder would land next to a folder that already has that name. A child may keep the deleted folder's own name, because that folder is gone. Move and delete take one lock for the tenant tree, so two moves cannot form a cycle and a create cannot land in a folder that delete has already removed.

## 1.10.0 - 2026-12-15

### Added

- **Folders.** Optional folders, default `FILEVORA_FOLDERS=false` / `defaults.folders`. Production hosts run `filevora migrate`. The migration adds `filevora_folders`, `filevora_assets.parent_id` (null, the root), and `filevora_assets.display_name`. Existing rows get `displayName` equal to their id, not `original_name`. A file id still finds the same object. Do not address files by path. Object keys do not change.
- **Routes and client methods.** Create, list, contents, rename, move, delete, trash, and restore for folders, plus file move and file rename. Design: [ADR 0042](adr/0042-folders.md), [docs/agents/folders.md](docs/agents/folders.md).
- **`GET /files`.** Without `parent` the list still returns every file in the tenant, including files inside folders and files whose folder is trashed. `parent=root` or a folder id is opt-in.
- **Rename while off.** `PATCH /files/:id/name` works while folders are off. Sending a folder id, calling a folder route, or moving a file while the flag is off returns `FOLDERS_DISABLED` and writes nothing.
- **Delete and trash.** `DELETE /folders/:id` ignores `FILEVORA_TRASH_ENABLED`, reattaches children to the deleted folder's parent, and deletes only the folder row. Trash hides the folder and keeps every child's `parent_id`. Children are not trashed. No cascade.
- **Events.** New event-log names, ids only. These names are not webhook events. Authorize allowlists must include `folder.create`, `folder.list`, `folder.contents`, `folder.rename`, `folder.move`, `folder.delete`, `folder.trash`, `folder.restore`, `file.move`, and `file.rename`, or those calls are forbidden. Hosts that return `true` are unchanged.
- **Contents.** One page lists folders then files. Ready derived version URLs are signed in process. Listing does not update `last_accessed_at`.

### Changed

- None for hosts that leave the flag off, except additive response fields `parentId` (null) and `displayName` (the id until rename).

## 1.9.0 - 2026-12-15

### Added

- **Placeholders.** Optional `placeholder` on `FileRecord` for image, video, and PDF (page 1 when a render already exists): ThumbHash (default), optional BlurHash, dominant color with `isDark` and `textColor`, optional palette (off by default), and display `width` / `height` / `aspectRatio`. Computed as the first processing step (or inline at upload verification for images ≤ `placeholders.inlineMaxBytes`); encoder failures leave `placeholder` null and never fail the file. Stored as `placeholder_json` on the content row (shared under dedup). Design: [ADR 0041](adr/0041-image-video-placeholders.md), [docs/placeholders.md](docs/placeholders.md).
- **Progress:** `placeholder` on processing progress (SSE and JSON `GET /files/:id/progress`) when available, without overwriting ETA when caching completes.
- **Exposure:** `placeholder` on `list`, `get`, `getMany`, semantic search, webhooks, events, MCP projections (hashes may be omitted), and archive manifest entries — not on delivery or public content routes.
- **Client:** `placeholderToDataURL`, `placeholderStyle` in `filevora/client/placeholders` (tree-shaken from the upload bundle). **React:** `usePlaceholder`.
- **Backfill:** `filevora placeholders backfill`, `files.reprocessFile({ placeholdersOnly: true })`, and doctor `placeholders` stats (prefer thumbnail WebP or poster over originals).
- **Telemetry (experimental):** span `filevora.processing.placeholder`; metrics `filevora.placeholder.duration` and `filevora.processing.step.duration` with `filevora.processing.step=placeholder` (no hash or color values).
- **Config:** `FILEVORA_PLACEHOLDERS_ENABLED`, `FILEVORA_PLACEHOLDER_FORMATS`, `FILEVORA_PLACEHOLDER_DOMINANT_COLOR`, `FILEVORA_PLACEHOLDER_PALETTE`, `FILEVORA_PLACEHOLDER_PDF`, `FILEVORA_PLACEHOLDER_INLINE_MAX_BYTES`.
- **Recipe:** `placeholders-e2e` in `docs/recipes/placeholders-e2e/`.

### Changed

- None.

## 1.8.0 - 2026-12-15

### Fixed

- **Dedup:** Same checksum and bytes with a different detected MIME no longer trips a unique constraint on `filevora_contents`; the upload stores without sharing (`content_id` null), per ADR 0039.
- **Dedup:** `return-existing` completion skips quota when an existing readable file will be returned (instant upload already did; chunked, direct, URL, and text paths now match).

### Added

- Tests covering cross-tenant isolation, MIME identity, description reuse on share, and tenant-quota instant `return-existing` (`dedup-privacy.test.ts`, `dedup-descriptions.test.ts`).
- **Bulk operations.** `files.bulk` / `POST /files/bulk/{trash,restore,purge,tags,attrs,visibility,favorite,library-hidden,reprocess}` on an explicit `fileIds` list or the same `ListQuery` filter as `GET /files` (fixed snapshot, `expectedCount`, `allowAll`). Sync when `selection.length <= bulk.maxSyncItems` (default 100); larger selections or `mode: 'async'` enqueue a durable `bulk` job with resume, cancel, idempotency, and `GET /bulk/:bulkId` (or the job) for the per-item report. Optional `atomic: true` for DB-only ops (tags, attrs, favorite, libraryHidden). Each item reuses the single-file code path (quota, dedup refcount, events, audit). New tables `filevora_bulk_runs`. Design: [ADR 0040](adr/0040-bulk-operations-and-zip-archives.md), [docs/bulk.md](docs/bulk.md).
- **ZIP archives.** `files.createArchive` mints a short-lived `GET /content/archive/:token` URL that streams a STORE Zip64 archive from object storage (exact `Content-Length` when sizes are known), or optional `prepared` mode that uploads the ZIP then serves a presigned URL. Revalidation at stream start and per entry; concurrent streams per tenant default 2. Table `filevora_archives`. [docs/archives.md](docs/archives.md).
- **`authorizeMany`** optional handler callback for batch per-file authorization (bulk items and archive mint).
- **HTTP handler** passes `authorizeMany` on bulk/archive routes and on MCP HTTP.
- **Client:** `bulk`, `getBulk`, `createArchive`, `getArchive`, `downloadArchive` (programmatic `<a download>`; no in-memory ZIP fetch). **React:** `useBulkOperation` polls bulk status.
- **CLI:** `filevora bulk <op> --tenant --ids` (purge needs `--confirm permanently-delete`), `filevora archive create|status` (optional `--prepare`).
- **MCP:** `bulk_update_files` (write scope, ids only, ≤100, metadata ops only) and `create_archive_url` (delivery scope). No bulk purge or filter-based bulk.
- **Events:** `bulk.started`, `bulk.completed` (summary only); `archive.prepared` for prepared mode; per-file audit carries `details.bulkId` when applicable.
- **Telemetry:** spans `filevora.bulk`, `filevora.bulk.chunk`, `filevora.archive.stream`; metrics `filevora.bulk.items`, `filevora.bulk.duration`, `filevora.archive.count`, `filevora.archive.bytes`, `filevora.archive.duration` (no file ids on metrics).
- **Config:** `FILEVORA_BULK_MAX_SYNC_ITEMS`, `FILEVORA_BULK_MAX_ITEMS`, `FILEVORA_BULK_CONCURRENCY`, `FILEVORA_ARCHIVE_MAX_FILES`, `FILEVORA_ARCHIVE_MAX_BYTES`, `FILEVORA_ARCHIVE_MAX_CONCURRENT`, `FILEVORA_ARCHIVE_URL_TTL_SECONDS`, `FILEVORA_ARCHIVE_PREPARED_TTL_HOURS`.
- **Recipe:** `bulk-archive-e2e` in `docs/recipes/bulk-archive-e2e/`.

### Changed

- None (legacy `POST /files/batch`, `POST /files/trash`, and `POST /files/restore` limits and behavior unchanged).

## 1.7.0 - 2026-12-15

### Added

- **Content deduplication (off by default).** `FILEVORA_DEDUP_MODE=off` keeps 1.6 behavior. `share` reuses identical bytes and matching derived versions inside a tenant; `return-existing` returns a live file the caller may read. Per-request `onDuplicate` on create paths. Design: [ADR 0039](adr/0039-content-dedup.md), [docs/dedup.md](docs/dedup.md).
- **Owner-only instant upload** (`FILEVORA_DEDUP_INSTANT_UPLOAD`, default false) and opt-in browser `computeChecksum` on the upload client.
- **Duplicate discovery:** `files.findDuplicates`, tenant `duplicateReport` (`dedup.report`), `GET /files/:fileId/duplicates`, `GET /files/duplicates`, and `list` with a `checksum` filter (works when dedup mode is off).
- **CLI:** `filevora dedup scan` (read-only) and `filevora dedup backfill` (`--collapse` removes redundant objects only after a checksum check on the canonical copy).
- **Usage:** `storage.physicalOriginalBytes` and `storage.dedupSavedBytes` on usage reports (Redis cache prefix `filevora:usage:v2:`). Quota still counts logical original bytes per file.
- **Events and telemetry** for deduplicated uploads (`deduplicated: true` on relevant completions; metrics `filevora.dedup.hits` and `filevora.dedup.saved_bytes` without checksums in payloads).
- **MCP read tool** `find_duplicates`.

### Changed

- Defaults and stable HTTP behavior remain 1.6 unless dedup is enabled.

## 1.6.0 - 2026-12-15

### Breaking (security)

1.6.0 removes every way an MCP client's model could choose the tenant or the server configuration. This breaks some 1.5 `filevora mcp` setups in a minor release: a one-time exception to the stability policy, approved by the maintainer and recorded in [ADR 0038](adr/0038-mcp-server.md#security-exception-to-the-stability-policy) and [docs/stability.md](docs/stability.md#recorded-exceptions). There is no deprecation window and no compatibility mode.

- **`tenantId` is removed** from `semantic_search_files`, `get_usage`, `list_jobs`, `get_job`, `list_events`, `retry_job`, and `get_hls_info`, and **`env` from every tool** (including `validate_config` and `doctor`). `ownerId` remains only as the `get_usage` owner filter. A call that still passes one fails input validation with a hint (`tenantId is not accepted. tenantId, ownerId and env are not tool arguments since Filevora 1.6.0; ...`); values are never echoed.
- **Data tools need a server-side identity:** `filevora mcp --tenant <id>` (or `FILEVORA_MCP_TENANT`) on stdio, the host `authenticate` callback over HTTP. Without one they return the new error `MCP_IDENTITY_REQUIRED`; they stay listed, with the description prefixed `Requires a server-configured tenant.` One stdio process serves one tenant.
- **`retry_job` needs the `write` scope** (`--scopes read,write`). The default scope is `read`, and `retry_job` is no longer listed by default.
- **`list_files` and `describe_file` run the real operations** (list the tenant's files; describe one file with Gemini, scope `write`). Their 1.5 meanings are now `validate_list_query { query }` and `descriptions_status {}`.
- **`validate_config` and `doctor` take no arguments**, check the server's own configuration, and redact secrets (1.5 `validate_config` returned signing secrets, S3 keys, the Gemini key, and database/Redis passwords). On a broken configuration `validate_config` answers `{ ok: false, error }` instead of an error result.
- **Data tools answer a fixed text summary** with the data in `structuredContent` (allowlisted projections, with an `outputSchema`) instead of the service JSON. This covers `get_usage`, `list_jobs`, `get_job`, `list_events`, and `retry_job` (and the already experimental `semantic_search_files` and `get_hls_info`). These tools move into the experimental `mcpDataTools` capability. Their inputs are bounded (`fileId` at most 128 characters, `limit` an integer from 1 to 100, enums for status filters, capped strings and arrays), and page sizes and the `semantic_search_files` total are clamped by `FILEVORA_MCP_MAX_RESULTS` (default 50, reported as `meta.limit`). `list_events.types` still accepts the 1.5 comma-separated string; `list_jobs` still returns `items`.
- **Unknown `filevora mcp` flags exit 1 with `INVALID_CONFIG`** (1.5 ignored all arguments), so a typo such as `--tenat` cannot start a server without the intended identity. `--json` still works.

Migration ([docs/mcp.md#migrating-from-15](docs/mcp.md#migrating-from-15) has before/after for each item):

1. Install the optional peer: `npm i @modelcontextprotocol/server@^2.5.0`.
2. Start the server with its identity: `filevora mcp --tenant <tenantId> [--principal <actorId>] [--owner <ownerId>] [--scopes read,write]`, or add `FILEVORA_MCP_TENANT` (and optionally `FILEVORA_MCP_PRINCIPAL`, `FILEVORA_MCP_OWNER`, `FILEVORA_MCP_SCOPES`) to the `env` block of the client configuration (Claude Code, `.mcp.json`, Claude Desktop, Cursor). Run one server per tenant, or serve MCP over HTTP (below) so each user gets the tenant of their login.
3. Remove `tenantId` and `env` (and `ownerId`, except for `get_usage`) from prompts, scripts, and tool-call fixtures. Put settings that were passed through `env` into the server process environment and check them with `validate_config` / `doctor`.
4. Replace 1.5 `list_files { query }` checks with `validate_list_query` and `describe_file {}` status checks with `descriptions_status`.
5. Read results from `structuredContent`, not from the text.
6. Check `filevora mcp` arguments: remove any that are not in `filevora mcp --help`.

### Upgrade from 1.5

No database migration and no new required configuration. If you used `filevora mcp`, apply the migration above; the command now needs the optional peer `@modelcontextprotocol/server` `^2.5.0` (without it, or with 2.0–2.4, it prints an install hint and exits 1; `filevora` still imports without it). What a host may notice without using MCP:

- **`filevora doctor`, `files.doctor()`, and `GET /health` list five more checks** (`mcp-sdk`, `mcp-identity`, `mcp-scopes`, `mcp-delivery`, `mcp-upload-root`) after the `otel-*` ones. They are never required, so `ok`, the HTTP status, and the exit code are unchanged, and they all pass unless `FILEVORA_MCP_*` settings are configured.
- **URL imports and webhook targets on more address ranges are refused** with `REMOTE_URL_BLOCKED` (benchmarking, documentation, reserved, and IPv6 transition addresses; see **Security**).
- **A body parser mounted before `expressMiddleware` or `fastifyPlugin` is now an error** (`INVALID_CONFIG`, passed to `next` in Express) instead of an empty body reaching the handler.
- **`fastifyPlugin` now also routes `/` of its context and replaces Fastify's body parsers in it.** Register it with a `prefix` and plain `register`; without a prefix it also answers the app's `/`, and wrapped in `fastify-plugin` it replaces the body parsers of the whole app ([docs/frameworks.md](docs/frameworks.md)).

### Added

- **MCP server on the official SDK.** `filevora mcp` runs on `@modelcontextprotocol/server` 2.x (new **optional** peer dependency `^2.5.0`, loaded lazily; versions before 2.5 are refused with the install hint). Both protocol eras are negotiated by the SDK: the `2026-07-28` revision (`server/discover`) and the 2025-era `initialize` handshake (`2024-10-07` to `2025-11-25`). Calls run concurrently with cancellation and progress notifications. The transport, the diagnostic tool names and arguments, and the identity rule are the stable `mcpServer` surface; everything below marked experimental is `mcpDataTools`.
- **Identity, scopes, and configuration.** The identity flags and variables are stable; the rest is experimental. `filevora mcp --tenant`, `--principal` (default `mcp`), `--owner`, `--scopes` (`read` default, `write`, `delivery`), `--authorize <module>`, `--upload-root <dir>`, `--list-tools [--json]`, and `--help`. Identity values are 1–256 characters without control characters and are never echoed in errors, stderr, or doctor output (`validate_config` shows the configured tenant and owner). Thirteen `mcp.*` options and `FILEVORA_MCP_*` variables: `TENANT`, `PRINCIPAL`, `OWNER`, `SCOPES`, `MAX_URL_TTL_SECONDS` (900), `ALLOWED_ORIGINS`, `RATE_LIMIT_PER_MINUTE` (120), `MAX_CONCURRENT_OPERATIONS` (2), `LIMITS_ON_REDIS_ERROR` (`allow`), `UPLOAD_ROOT`, `MAX_RESULTS` (50), `MAX_TEXT_BYTES` (65536), `MAX_UPLOAD_BYTES` (100 MiB, never above `FILEVORA_MAX_FILE_BYTES`). All are in `schemas/config.schema.json`, `.env.example`, and the `filevora init` template.
- **`--authorize <module>` (experimental).** A local module (path or `file:` URL, no package names) exporting `authorize(input)` and optionally `policy`. Every data tool and file resource asks it with the HTTP route operation names (`file.list`, `file.import`, `delivery.sign`, ...); `get_usage` for another owner also asks `usage.read.owner`. Only a literal `true` allows; a deny or throw is `FORBIDDEN`. A module that fails to load exits 1 without echoing its path.
- **Read tools (experimental):** `list_files`, `get_file` (new), `semantic_search_files`, `get_usage`, `list_jobs`, `get_job`, `list_events`, `get_hls_info`. Closed input schemas, `outputSchema`, annotations, pagination with `nextCursor` and `meta.limit`.
- **Diagnostic tools `validate_list_query { query }` and `descriptions_status {}` (stable)** carry the 1.5 meanings of `list_files` and `describe_file`. Like `validate_config` and `doctor`, they are served on stdio only.
- **Write tools (experimental, scope `write`):** `create_text_file`, `set_tags`, `set_attrs`, `set_visibility`, `trash_file`, `restore_file`, `retry_job`, `describe_file`, and the long tools `import_from_url` and `reprocess_file`. Each runs the same service call as its HTTP route. `import_from_url` applies the SSRF rules of `POST /files/from-url` on every redirect hop; `reprocess_file` rebuilds only failed versions. Both take an optional bounded wait (`wait`, `waitSeconds` up to 120) with progress notifications, report `state` (`queued`, `ready`, `partially_ready`, `failed`, `timeout`) and `errorCode`, and a cancel ends the wait (not the import). There is no purge, delete, or empty-trash tool, and no tool takes `metadata` or `webhook`. `create_text_file` strips control, bidi, and zero-width characters and path components from the name (`INVALID_CONFIG` when nothing, `.`, or `..` is left) and caps the text at `FILEVORA_MCP_MAX_TEXT_BYTES` (`FILE_TOO_LARGE`). Annotations follow the MCP definitions: `set_tags`, `set_attrs`, `set_visibility`, `trash_file`, `describe_file`, and `reprocess_file` are destructive; `retry_job` is open-world.
- **Delivery tools (experimental, scope `delivery`):** `get_delivery_url` and `get_hls_url` return bearer links with the TTL capped by `FILEVORA_MCP_MAX_URL_TTL_SECONDS` (`capped` reports a cut). Links are built only on `FILEVORA_PUBLIC_BASE_URL` (stdio) or the handler's `deliveryBaseUrl` (HTTP); without a usable base, or with one that has credentials, a query, or a fragment, the tools answer `INVALID_CONFIG`. Over stdio, the server needs the app's `FILEVORA_SIGNING_SECRET` for its links to validate. The file and version are checked before signing, so the model never gets a dead link.
- **`upload_local_file` (experimental, stdio only, scope `write`).** Off unless `--upload-root` / `FILEVORA_MCP_UPLOAD_ROOT` names a directory (the file system root and missing directories exit 1 at startup). The path must lead to a regular, singly linked file inside the root; escapes, symlinks leaving the root, hard links, special files, hidden files and directories, and key, keystore, and credentials files all get one identical `FORBIDDEN` ([rules](docs/mcp.md#local-uploads-upload_local_file)). Size capped by `FILEVORA_MCP_MAX_UPLOAD_BYTES`; per-part progress; a cancel or a file that changes while read aborts the upload. The path and root never appear in results, errors, logs, or telemetry.
- **Resources (experimental):** `filevora://files/{fileId}` (the `get_file` JSON; `resources/list` pages the tenant's files), `filevora://files/{fileId}/text` (text body capped at `FILEVORA_MCP_MAX_TEXT_BYTES` without splitting a character, `_meta` `filevora/truncated` and `filevora/totalBytes` when cut), `filevora://manifest`, and `filevora://docs/llms.txt`. File resources need the identity and the `read` scope and pass `authorize` before any read; every unreadable URI gets the same not-found error.
- **Streamable HTTP handler (experimental):** `createFilesMcpHandler` in the new `filevora/mcp` subpath (also `MCP_TOOL_NAMES` and the types `McpHandlerOptions`, `McpHttpHandler`, `McpHttpAuthorizeInput`, `McpAuthorizeInput`, `McpProtectedResourceOptions`, `McpToolDescriptor`, `McpLimits`, `McpScope`), and `createNextMcpHandlers` in `filevora/next`. Stateless (no session ids), both protocol eras. Identity only from the host `authenticate` (401 with `WWW-Authenticate`; principals are validated, read once, and frozen), plus `authorize`, `policy`, and `scopes` (array or per-principal function). Before `authenticate`: a Host allowlist (loopback plus the configured public hosts; `allowedHosts` replaces it, so a host on its own domain without `FILEVORA_PUBLIC_BASE_URL` must set it), Origin and `Sec-Fetch-Site` checks (`allowedOrigins`), `POST` only, and a body cap (`maxBodyBytes`, 1 MiB). Optional RFC 9728 protected-resource metadata. Request rules: [docs/mcp.md#mount-over-http](docs/mcp.md#mount-over-http). Over HTTP the only diagnostic tool is `manifest_lookup`, and `upload_local_file` is never served. Mount with `expressMiddleware`, `fastifyPlugin`, or `honoHandler` (`app.all('/mcp', ...)`, before any body parser).
- **Limits (experimental):** a per-principal call budget (`FILEVORA_MCP_RATE_LIMIT_PER_MINUTE`, also counting resource reads) checked before `authorize`, and concurrency slots for long or waiting tools (`FILEVORA_MCP_MAX_CONCURRENT_OPERATIONS`); `limits` on the HTTP handler overrides them. Over HTTP they are **shared across all instances through Redis** on `REDIS_URL` (`filevora:mcp:` keys, each with a TTL; Redis 5 or newer), at one bounded round trip per call. When Redis is unavailable calls are allowed (`FILEVORA_MCP_LIMITS_ON_REDIS_ERROR=allow`, the default) or refused (`deny`). On stdio limits are per process. Design: [docs/mcp.md#limits](docs/mcp.md#limits), ADR 0038 (D16). Over the limit a call returns the new error code `RATE_LIMITED` (429, retryable, `retryAfterSeconds`); there is no transport-level 429.
- **Error codes:** `MCP_IDENTITY_REQUIRED` (401, stable) and `RATE_LIMITED` (429, experimental), with pages under `docs/errors/`.
- **Telemetry (experimental, ADR 0037 rules):** span `filevora.mcp.tool` (service spans nest under it), counters `filevora.mcp.tool.calls` and `filevora.mcp.limit.unavailable`, attributes `filevora.mcp.tool`, `.scope`, `.transport`, `.limit`, `.limit.decision`. No arguments, URLs, paths, names, content, or principal. Grafana dashboard row "MCP (experimental)". The MCP SDK's own instrumentation stays off.
- **`via: 'mcp'` on events (experimental):** event rows stored while an MCP data tool runs carry `payload.via = 'mcp'` (`files.listEvents`, `GET /events`, `GET /events/stream`, `list_events`). Webhook bodies do not, and neither do rows the queue worker writes later.
- **Doctor checks (experimental, never required):** `mcp-sdk` (`DOCTOR_MCP_SDK`), `mcp-identity`, `mcp-scopes` (`DOCTOR_MCP_SCOPES` when `write` or `delivery` is granted), `mcp-delivery` (`DOCTOR_MCP_DELIVERY_BASE_URL` without a usable `FILEVORA_PUBLIC_BASE_URL`, `DOCTOR_MCP_SIGNING_SECRET` without `FILEVORA_SIGNING_SECRET`, so links would fail with `DELIVERY_BAD_SIGNATURE`), and `mcp-upload-root` (`DOCTOR_MCP_UPLOAD_ROOT`). They never print the tenant, principal, owner, URL, or path.
- **Manifest:** `catalog.mcp` in `filevora manifest --json`, `readManifest()`, `filevora://manifest`, and `manifest_lookup` (tools with scopes, operations, annotations, input and output schemas, shared output schemas by `$ref`, resources, transports, identity, scopes, limits, error codes, never-exposed list). Capability `mcpDataTools` is `"experimental"` (`mcpServer` stays `tested`) and is listed in `experimental_features`.
- **`llms.txt` ships in the npm package** (served as `filevora://docs/llms.txt`).
- **Docs and recipe:** [docs/mcp.md](docs/mcp.md) (install, client configurations, identity and scopes, mounting over HTTP for each framework, connecting a client to the HTTP endpoint, limits, local uploads, migration; the tool catalog is generated from the code) and [docs/agents/mcp.md](docs/agents/mcp.md); MCP sections in security, access control, compatibility, frameworks, events, the production checklist, the skill, and `llms*.txt`; [ADR 0038](adr/0038-mcp-server.md). New recipe `examples/mcp-stdio` drives the stdio server with the official client; `examples/express-minimal` mounts the HTTP handler at `/mcp`.

### Changed

- **`expressMiddleware`, `fastifyPlugin`, and `honoHandler` accept any `(request: Request) => Promise<Response>`** (type widening; `createFilesHandler` still fits).
- **`fastifyPlugin` routes `/` and `/*` of its context** (was `/*` only) and replaces Fastify's body parsers inside its own plugin context (registration rules under **Upgrade from 1.5**).
- **`manifest_lookup`:** `section` is limited to 200 characters, prototype names (`constructor`, `__proto__`, ...) return `null` (1.5 returned a malformed result), and the description recommends a dotted section such as `catalog.mcp.tools`. Diagnostic tools also return `structuredContent` (text unchanged).
- **`REMOTE_URL_BLOCKED`** cause text names reserved, benchmarking, documentation, and IPv6 transition addresses (see **Security**).

### Fixed

- **`filevora mcp` works with MCP clients.** The 1.5 server read `Content-Length`-framed messages until stdin closed, so a client that kept stdin open never finished `initialize`. It now speaks newline-delimited JSON-RPC as messages arrive, writes only JSON-RPC to stdout (console output from dependencies goes to stderr), and exits 0 on stdin EOF, `SIGTERM`, or `SIGINT`, also with a call in flight (5 s backstop). It negotiates the protocol revision, answers `ping` (2025 era), and reports the package version (1.5 answered a fixed `2024-11-05` and `0.1.0`). A custom script that wrote `Content-Length` frames must write one JSON message per line.
- **`files.close()` waits for in-flight URL imports** it aborts (up to 5 s). Before, an aborted import recorded its failure after the database was closed, which reopened SQLite, leaked a connection, and recreated deleted temporary directories.
- **`FILEVORA_DATABASE_URL=sqlite:/abs/path.sqlite`** (one slash) opens `/abs/path.sqlite`, like `sqlite:///abs/path.sqlite` and `file:/abs/path.sqlite`. Before, it was read as the relative file path `sqlite:/abs/path.sqlite` and created a `sqlite:` directory tree under the working directory.
- **`fastifyPlugin` on real Fastify:** Fastify's default JSON parser consumed the body before the route, so JSON requests (`POST /files/text`, MCP, ...) reached the handler empty; the bare prefix path (`POST /mcp`) answered 404; a throwing handler now gets a 500 on the hijacked reply and the server keeps serving.
- **Node adapter (`expressMiddleware`, `fastifyPlugin`):** a request whose body a parser already read fails with `INVALID_CONFIG` ("Mount the Filevora handler before any body parser", passed to `next` in Express) instead of reaching the handler with an empty body.

### Security

- **SSRF address checks** (URL import over HTTP and MCP, webhook targets) now refuse addresses that were treated as public: `198.18.0.0/15`; the Oracle Cloud (`192.0.0.192`) and Azure WireServer (`168.63.129.16`) metadata endpoints; `192.0.0.0/24`, `192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`, `192.88.99.0/24`; and IPv6 forms that embed a blocked IPv4 address or are not routable (IPv4-compatible `::/96`, IPv4-translated `::ffff:0:0:0/96`, NAT64 `64:ff9b::/96` and `64:ff9b:1::/48`, 6to4 `2002::/16`, Teredo, `2001:db8::/32`, `3fff::/20`, `100::/64`, site-local `fec0::/10`). On IPv6-only subnets with NAT64 those forms could reach internal IPv4 addresses. IPv6 addresses with a trailing dotted quad are parsed correctly. `FILEVORA_REMOTE_ALLOW_PRIVATE=true` opens `198.18.0.0/15` and `fec0::/10` like other private space, never reserved or metadata addresses.
- **Redaction** (`redactString`, `redactValue`, `redactConfig`; used in logs, error context, telemetry attributes, and doctor output) also removes passwords containing `@` or `/`, tokens used as URL user names, `Basic` credentials, JWTs, `ASIA` session keys, GitHub tokens, and secret-named `NAME=value` / JSON pairs. `Bearer` now needs a token-shaped value, and provider patterns are case-sensitive, so prose and lowercase look-alikes are kept. A few more telemetry attribute values may be dropped.
- **MCP results, errors, and `filevora mcp` stderr** are scrubbed of the server's own secret values, and non-Filevora error messages are pattern-redacted (1.5 returned them as-is). Job error messages and event payload strings in MCP results lose URLs, storage keys, and credential-shaped text, and payload keys naming URLs, secrets, tokens, or keys are dropped in any casing.
- **`files.listJobs(ctx, filter)`** ignores a `tenantId` key in an untyped filter; the principal's tenant always wins.

### Experimental scope

`mcpDataTools` covers the data tools (names, input and output schemas, annotations), the resources and their URIs, the scopes, the `--authorize` module contract, `upload_local_file` and `--upload-root`, the `mcp.*` options and `FILEVORA_MCP_*` variables except the identity ones, `filevora/mcp` and `createNextMcpHandlers`, the limits (including the `filevora:mcp:` Redis keys and the `RATE_LIMITED` details), `catalog.mcp`, the `filevora.mcp.*` span and metrics, `payload.via`, and the `mcp-*` doctor checks and `DOCTOR_MCP_*` codes. They may change in a minor release and are outside the 1.x semver promise ([ADR 0030](adr/0030-experimental-features.md), [docs/stability.md](docs/stability.md)); promotion criteria are in ADR 0038 (D20). Stable (`mcpServer`): the stdio transport, the diagnostic tools `manifest_lookup`, `validate_config`, `doctor`, `validate_list_query`, and `descriptions_status` (names, arguments, required result fields), the identity rule with `--tenant` / `--principal` / `--owner` and `FILEVORA_MCP_TENANT` / `_PRINCIPAL` / `_OWNER` (options `mcp.tenant`, `mcp.principal`, `mcp.owner`; marked stable in the generated configuration table) as the way to configure it, and `MCP_IDENTITY_REQUIRED`. Everything under **Fixed** and **Security** is stable.

### Privacy

- MCP tools never return file bodies (except the text resource, capped), signed URLs other than the ones the delivery tools mint, storage keys, or other tenants' data. Returned user content (names, tags, attrs, descriptions, text, event payloads) is capped, stripped of control and bidi characters, flagged `truncated` when cut, and described as untrusted in the tool descriptions.
- Telemetry, logs, and stderr never carry tool arguments, URLs, paths, file names, content, identity values, or the principal. Tenant ids follow the 1.5 telemetry rules (off by default).

### Known limitations

- No `subscriptions/listen` and no resource subscriptions; no binary resources (files are reached through delivery links).
- The HTTP limiter needs Redis 5 or newer. Input that fails schema validation is rejected before the limiter and is not counted or traced.
- `upload_local_file` narrows but does not close races by a local attacker who can write inside the upload root (out of the threat model; Linux checks the opened descriptor through `/proc/self/fd`). Checks are weaker on Windows (no `O_NOFOLLOW`; 8.3 short names are refused, not resolved). Plain text files cannot be uploaded this way (`create_text_file` instead).
- The HTTP handler sets no read timeout; it relies on the server's (Node `requestTimeout`). CORS is not handled (`OPTIONS` gets 405).
- Cursors are keyset positions, not encrypted; they only page the server tenant's rows.
- Events the queue worker writes after an MCP call (asynchronous processing) have no `via`.

### Tests

- New MCP suites: transport in both eras and SDK-absent runs, identity and `authorize`, security (removed arguments at any depth, prototype keys, seeded-secret redaction, cross-tenant ids and cursors), read, write, delivery, import (a 33-URL SSRF table with HTTP parity, redirects, DNS rebinding), `upload_local_file` (escape table, file system race scenarios, descriptor leaks), resources, HTTP (Host, Origin, bodies, principals, interleaved concurrency, every framework adapter, real Fastify 5), limits against the services Redis (parallel races on two instances, script reload, circuit and fail-open/deny), telemetry, events, and docs/manifest agreement with the code.
- `remote-url` tests no longer depend on how fast the machine is.

## 1.5.0 - 2026-12-14

### Upgrade from 1.4

Nothing is required: no database migration, no new required configuration, and no change to routes, responses, events, webhook bodies or signatures, error codes, or existing defaults. Everything under **Added** is experimental and inactive until the host registers an OpenTelemetry SDK. What a host may notice without opting in:

- **`filevora doctor`, `files.doctor()`, and `GET /health` list four more checks** (`otel-api`, `otel-providers`, `otel-privacy`, `otel-worker-setup`) after the existing ones. `ok`, the HTTP status, and the exit code are unchanged. If `@opentelemetry/api` resolves from `filevora` (installed directly, or hoisted as a transitive dependency) and no SDK is registered, `otel-providers` reports `warn` (`DOCTOR_OTEL_PROVIDERS`). Set `FILEVORA_OTEL_ENABLED=false` when you do not want telemetry, or update a CI step that fails on any `warn`.
- **`filevora worker` now stops gracefully on `SIGTERM` / `SIGINT`** (see **Changed**). Give long FFmpeg and HLS jobs enough shutdown time, for example Kubernetes `terminationGracePeriodSeconds`.
- **Rolling upgrades work in both directions:** 1.4.x workers ignore the new top-level `telemetry` job field and run the job; 1.5.0 workers run jobs enqueued without it.

To opt in ([docs/observability.md](docs/observability.md), agent summary [docs/agents/observability.md](docs/agents/observability.md)):

1. Install `@opentelemetry/api` and an SDK with an exporter, and load a setup module before the app (`node --import ./otel-setup.mjs`, or `instrumentation.ts` in Next.js), or pass `telemetry.tracerProvider` / `telemetry.meterProvider`.
2. Give the workers the same setup: `FILEVORA_TELEMETRY_SETUP=./otel-setup.mjs` for the autospawned child (`processing.mode: 'worker'`), `filevora worker --telemetry-setup ./otel-setup.mjs` for standalone workers. Without it, traces stop at the queue.
3. Redact the host's own HTTP, fetch/undici, AWS SDK, and Redis instrumentations ([guide section](docs/observability.md#redacting-the-hosts-own-instrumentation)): they can record `/content/:token` paths, presigned URLs, and object keys.
4. Check with `files.doctor()` or `GET /health` in the host process (a bare `npx filevora doctor` has no SDK), and in tests with `captureTelemetry()` from `filevora/testing`.

### Added

- **Observability with OpenTelemetry (experimental, [ADR 0037](adr/0037-observability-opentelemetry.md)).** Traces and metrics through `@opentelemetry/api`, a new **optional** peer dependency (`^1.9.0`), using the providers the host registers or the ones passed in `telemetry.tracerProvider` / `telemetry.meterProvider`. Filevora never registers providers, exporters, propagators, or context managers (only `captureTelemetry()` does, on request) and never imports an SDK. Without the API every telemetry call is a no-op and nothing is loaded; with the API and no SDK only the API's no-op cost remains. A throwing provider, propagator, processor, or exporter never changes the result of an operation. Capability `observability` is `"experimental"`; the full catalog is [docs/reference/telemetry.md](docs/reference/telemetry.md).
  - **Options and env vars** (default in parentheses): `telemetry.enabled` / `FILEVORA_OTEL_ENABLED` (`true`; `false` turns everything off with the API installed), `telemetry.tracerProvider` and `telemetry.meterProvider` (code-only, never passed to the worker child; default: the global providers), `telemetry.recordIds` / `FILEVORA_OTEL_RECORD_IDS` (`true`: file, job, BullMQ message, and event ids on spans, never on metrics), `telemetry.recordTenant` / `FILEVORA_OTEL_RECORD_TENANT` (`false`), `telemetry.metricTenantAttribute` / `FILEVORA_OTEL_METRIC_TENANT_ATTRIBUTE` (`false`: one series per tenant), `telemetry.segmentSpans` / `FILEVORA_OTEL_SEGMENT_SPANS` (`false`: a span per HLS segment request), `telemetry.propagateWebhooks` / `FILEVORA_OTEL_PROPAGATE_WEBHOOKS` (`false`: `traceparent` / `tracestate` on webhook requests), and `telemetry.setupModule` / `FILEVORA_TELEMETRY_SETUP` (unset). All are in `schemas/config.schema.json`, `.env.example`, and the `filevora init` env template. `filevora/server` exports the types `TelemetryOptions`, `TelemetryTracerProvider`, and `TelemetryMeterProvider` (structural: the declarations never require `@opentelemetry/api`).
  - **Spans:** a `filevora.<operation>` span per route-table operation, for HTTP routes and the matching SDK methods (an SDK method called inside an active operation reuses its span; `http.route` is set on the host's server span); `filevora.delivery.serve` for token, public, and HLS delivery (HLS segments only with `segmentSpans`); `filevora.events.stream` for SSE setup (polls inside long polls and streams open no spans); `filevora.upload.sniff` / `.assemble` / `.scan` and the URL-import download `filevora.upload.download`; `filevora.job.enqueue` (PRODUCER) and `filevora.job.process` (CONSUMER): a queued job starts a new trace linked to its enqueue span, a job retried with `retryJob` / `retryJobs` also links to the failed attempt (`filevora.link.type` `enqueue` / `retry_of`), and sync mode makes the job a child of the request; `filevora.processing.probe` / `.ffmpeg` / `.sharp` / `.poppler` / `.soffice`; `filevora.hls.publish` and `filevora.hls.upload`; `filevora.storage.<operation>` for each built-in S3 driver call; `filevora.ai.describe` and `filevora.ai.embed` (Gemini, token counts when returned); `filevora.webhook.deliver`; `filevora.db.migrate`, `filevora.retention.sweep`, `filevora.trash.purge_expired`, `filevora.jobs.reconcile`, and `filevora.usage.compute`; and a `filevora.event.written` span event per event-log row. A 4xx `FileSdkError` leaves the status unset and sets `error.type` / `filevora.error.code`; 5xx, unknown errors, and failed job attempts set ERROR; recorded exceptions carry only the error catalog message.
  - **16 metrics:** `filevora.upload.count`, `.upload.size`, `.upload.duration`, `filevora.job.count`, `.job.duration`, `.job.wait`, `.job.attempts`, `filevora.queue.depth` (observable gauge, worker processes only, read at most every 15 s; aggregate with `max`), `filevora.processing.step.duration`, `filevora.delivery.count` and `.delivery.bytes` (HTTP delivery only), `filevora.storage.operation.duration`, `filevora.webhook.delivery.count`, `filevora.quota.rejections`, `filevora.trash.operations`, and `filevora.events.written`. UCUM units, explicit bucket advice, bounded attributes, no ids. A meter provider registered after `createFiles` is picked up on the next call, except by the queue-depth gauge, which needs it at worker start.
  - **Worker setup:** `filevora worker --telemetry-setup <module>` (or `FILEVORA_TELEMETRY_SETUP`; the flag wins) imports the setup module before the CLI loads anything else. It takes a relative path, an absolute path, or a `file:` URL (not a package name), and exits 1, naming only the module's file, when the module is missing, throws, or does not load within 30 s (POSIX, Windows drive, UNC, and `file:` URL paths inside the module's own error are cut to their last segment). With `telemetry.setupModule` set and telemetry enabled, the autospawned child starts with `node --import <module>`; a module that does not resolve, or a child that exits non-zero within 10 s, emits a process warning with code `FILEVORA_TELEMETRY_SETUP` (once per process). Both workers call `forceFlush()` on the providers before exit (2 s cap).
  - **Doctor checks** (never required): `otel-api` (warns `DOCTOR_OTEL_API` when providers or a setup module are configured but the API is missing), `otel-providers` (warns `DOCTOR_OTEL_PROVIDERS` when telemetry is enabled, the API is installed, and the tracer or the meter provider is the API no-op), `otel-privacy` (always passes, lists the privacy flags), and `otel-worker-setup` (warns `DOCTOR_OTEL_SETUP_MODULE` when the setup module does not resolve, `DOCTOR_OTEL_DOUBLE_SETUP` when it is also preloaded through `NODE_OPTIONS`, and `DOCTOR_OTEL_WORKER_SETUP` when a provider is registered in this process, `processing.mode` is `worker` or `distributed`, and no setup module or `NODE_OPTIONS` preload is configured; the doctor cannot see a separate worker's flags, and says so for `distributed` and for `worker` with autospawn off). `files.doctor()` and `GET /health` check the instance's explicit providers. Details: [docs/agents/doctor.md](docs/agents/doctor.md).
  - **`captureTelemetry()`** in `filevora/testing` (types `CapturedTelemetry`, `CapturedSpan`, `CapturedMetric`, `CapturedMetricPoint`, `CaptureTelemetryOptions`): in-memory spans and metrics for host tests, built from the host's dev dependencies (`@opentelemetry/sdk-trace` 3.x or `@opentelemetry/sdk-trace-base` 2.x, `@opentelemetry/sdk-metrics`, `@opentelemetry/context-async-hooks`; `resolveFrom` for monorepos). It installs a context manager only when none is active, registers global providers (and a W3C propagator) only with `{ global: true }`, and `stop()` restores the previous globals.
  - **Manifest:** `catalog.telemetry` (`scope`, `experimental`, `spans`, `spanEvents`, `metrics` with units and buckets, `attributes` with value rules) in `filevora manifest` and `capabilities.json`; `docs/reference/telemetry.md` is generated from it.
  - **Dashboard, alerts, and benchmark** (repository files, not in the npm package): Grafana dashboard [docs/observability/grafana-dashboard.json](docs/observability/grafana-dashboard.json) and seven Prometheus alert rules [docs/observability/alerts.yaml](docs/observability/alerts.yaml) (minimum-volume guards on the ratio alerts, runbooks in the guide), both for the default OTLP-to-Prometheus names; overhead benchmark `scripts/bench-telemetry.ts` with results in [docs/benchmarks/observability.md](docs/benchmarks/observability.md) (one Apple M5 Max laptop, API and no SDK: about 0.38 µs more per span than without the API, throughput within ±3%).

### Changed

- **`filevora worker` stops gracefully on `SIGTERM` / `SIGINT` (stable behaviour, not experimental).** The active job finishes, queue connections close, telemetry is flushed, and the process exits 0. A second signal exits at once (143 / 130). Before, a signal killed the worker immediately.
- **New optional peer dependency `@opentelemetry/api` `^1.9.0`.** Nothing to install when you do not want telemetry.
- **Processing job data can carry a top-level `telemetry` field** (W3C `traceparent`, optional `tracestate`, and retry links; never baggage). It is written only when the enqueue span is recording or a retry link exists; otherwise job data is exactly the 1.4 shape. It is never part of `payload`, `getJob` / `listJobs`, events, or webhook bodies. `schemaVersion` stays `1`.
- **A failed queued attempt whose span was sampled writes the Redis key** `filevora:otel:job:{queueName}:{jobId}` (one `traceparent`, TTL `jobs.failedRetentionDays`) on the BullMQ connection, for the `retry_of` link. Nothing is written without a recording SDK.
- **Webhook requests are unchanged** unless `propagateWebhooks` is set; a host fetch/undici instrumentation can still add its own trace headers.
- `filevora worker --help` lists `--telemetry-setup`, and the `filevora worker` row of [docs/reference/cli.md](docs/reference/cli.md) documents all its flags. `delivery.accessLoggingEnabled` is unchanged and still emits nothing; telemetry does not read it.

### Fixed

- **A bounded `filevora worker` run (`--once`, `--max-jobs`, `--max-idle-ms`) now exits.** The cached BullMQ queue connection opened for the retention scheduler kept the process alive after the worker returned. The CLI now closes its queue connections after the run, with a 5-second backstop exit for a handle a dependency leaves open.
- **Credentials in URLs of any scheme are redacted from error and diagnostic messages.** `redactString` (used for storage, FFmpeg, AI, and telemetry setup errors) removed `user:password@` only from `postgres://` / `postgresql://` URLs; `mysql://`, `redis://`, `rediss://`, `amqp://`, and other `scheme://user:password@` forms are now `[redacted]` too. URLs without credentials (`redis://127.0.0.1:6379`) are unchanged.
- **Concurrent first database calls on a new `createFiles` instance share one open.** Before, each concurrent first call opened its own backend: extra connection pools that were never closed, and one startup migration per call.
- Repository tooling: the manifest generator no longer reads `$'` and `` $` `` in generated text as replacement patterns (they had corrupted the attribute patterns of the new telemetry reference before release).

### Experimental scope

Span names, metric names, units, attributes, the `telemetry.*` options, `FILEVORA_OTEL_*` / `FILEVORA_TELEMETRY_SETUP`, `--telemetry-setup`, `captureTelemetry()`, the `otel-*` doctor checks and `DOCTOR_OTEL_*` codes, the job-data `telemetry` field, the retry-link Redis key, and `catalog.telemetry` may change in a minor release. They are outside the 1.x semver promise ([ADR 0030](adr/0030-experimental-features.md), [docs/stability.md](docs/stability.md)); promotion criteria are in ADR 0037. No schema URL is set yet. Everything under **Fixed** and the worker signal handling are stable.

### Privacy

- Filevora never records delivery or HLS tokens, URLs that contain them, presigned URLs, object keys or bucket names, secrets, database or Redis URLs, file contents, text bodies, descriptions, tags, prompts, filenames, attrs, IP addresses, webhook URLs, FFmpeg/Poppler/LibreOffice arguments or output, or dynamic error messages and stacks. Every attribute passes an allowlist with a value shape per key; a value that fails it or looks like a secret is dropped, never rewritten. Tenant ids are off by default on spans and on metrics.
- **The host's own instrumentation is not redacted by Filevora** (upgrade step 3 above).

### Known limitations

- No trace id on stored events (no `filevora_events` column); correlate through the `filevora.event.written` span events. A write inside a transaction that rolls back still leaves its span event and count.
- Custom `StorageDriver` implementations get no storage spans or metrics; only the built-in S3 driver is instrumented. Database queries are not instrumented (use the host's `pg` / `mysql2` instrumentation).
- `filevora.delivery.bytes` is the response `Content-Length` (an aborted download counts in full; 302 and `HEAD` count nothing). Direct SDK `open*` calls are not in the delivery metrics.
- Detecting the API's no-op meter provider is heuristic (identity with the API's no-op meter, else a `Noop…` constructor name).
- `filevora.queue.depth` has no per-job-type breakdown, and a worker shorter than one export interval reports none.
- No logs: no logger option and no OpenTelemetry Logs bridge in this release.
- Retry links exist only when the failed attempt was sampled and its Redis key has not expired.
- The alert rules were checked by tests against the metric catalog and parsed as YAML, but not run through `promtool`; run `promtool check rules docs/observability/alerts.yaml` before loading them.

### Tests

- Traces for every instrumented path (HTTP, SDK, delivery including HLS, lifecycle, queue propagation and retry links, worker CLI and embedded child with a setup module, processing, storage, AI, webhooks) and metrics for every instrument, against an in-memory SDK 3.x.
- A privacy and cardinality harness runs every flow with seeded secrets and asserts that none appears, in plain, URL-encoded, base64, or hex form, in any span, attribute, event, status, or metric point, and that each metric stays under a series bound.
- The same flows with the API absent (resolution blocked), with the API and no SDK, and with throwing tracers, meters, propagators, processors, and exporters, compared with a telemetry-off baseline. A CI guard bounds the per-call overhead.
- Doctor checks, `captureTelemetry()`, `catalog.telemetry` against the names the flows emit, the guide's metric table and redaction example (executed), and the dashboard and alert queries against the catalog.

## 1.4.0 - 2026-12-14

### Added

- **HLS output (experimental).** Filevora can package an uploaded video as HLS VOD: H.264 High renditions (`libx264`) and AAC-LC audio (one shared audio rendition by default, or `muxed`), fMP4/CMAF segments by default or MPEG-TS, all renditions from one FFmpeg process with keyframes aligned on the segment length. The default ladder is 360p/480p/720p/1080p, named by the short side. Renditions above the source or `FILEVORA_VIDEO_MAX_OUTPUT_HEIGHT` are dropped, so nothing is upscaled; a source below every rung gets one rendition at its own size. Source metadata and chapters are stripped. A package comes from:
  - the `video-hls` preset at upload;
  - the `video.hls` transform operation (`renditions`, `segmentSeconds`, `audio`, `segmentFormat`, `bitrates`), which must be the only operation and accepts only videos;
  - `reprocessFile(fileId, { preset: 'video-hls' })`, `POST /files/:fileId/reprocess` with `{ "preset": "video-hls" }`, or `filevora reprocess <fileId> --tenant <id> --preset video-hls`, which add a package and keep the file's other versions;
  - a custom preset with one `video.hls` operation, alone or with `video.poster` / `video.thumbnails` / `video.sprite`.

  The package is version `hls` (mime `application/vnd.apple.mpegurl`, `bytes` = whole package). Its `HlsVersionDetails` (`packageId`, `segmentSeconds`, `segmentFormat`, `audio`, and `renditions` with size, bitrate, and `CODECS`) appear on detailed `FileVersionInfo`, `getDeliveryUrls().versions.hls`, terminal progress snapshots, and webhook bodies (`versions.hls.hls`). Each publish writes a new package: segments upload while FFmpeg encodes, the master playlist last, then one transaction switches the database to it and the previous package is deleted. The cleanup sweep removes packages left by crashed encodes and counts them in the new optional `RetentionReport.hlsPackagesDeleted`.

  Private files are served at `GET|HEAD /content/hls/{token}/…`. The token in the path is scoped to one package and answers 403 after `hls.urlTtlSeconds`, trash or purge, `revokeUrls`, a visibility change, or a new package. Public files use `GET|HEAD /public/{fileId}/hls/…`, and `GET /public/{fileId}/hls` redirects (302) to the master playlist. Playlists are always proxied; segments redirect to a presigned S3 URL by default, or stream with Range support in proxy mode. HLS URLs take no query string. `/content/{token}`, and so `signUrl`, does not serve the `hls` version (403 `DELIVERY_NOT_FOUND`).

  Also new:
  - SDK: `files.getHlsUrl()`, `files.getHlsInfo()`, `files.openHlsPrivate()`, and `files.openHlsPublic()`; types `HlsVersionDetails`, `HlsUrlResult`, `HlsInfo`, and `HlsDeliveryResult` (from `filevora/types` and `filevora/server`); optional `hls` on `FileVersionInfo`, `DeliveryTarget`, and `ProgressVersion`. `listPresets()` marks HLS presets `experimental: true`.
  - Jobs: job type `hls`, with progress, cancel, retry, trash/restore handling, and usage accounting.
  - Config: `hls.*` options and `FILEVORA_HLS_RENDITIONS`, `FILEVORA_HLS_SEGMENT_SECONDS`, `FILEVORA_HLS_SEGMENT_DELIVERY`, `FILEVORA_HLS_URL_TTL_SECONDS`, `FILEVORA_HLS_SEGMENT_URL_TTL_SECONDS`, and `FILEVORA_HLS_BITRATES`.
  - Error code `HLS_UNSUPPORTED_SOURCE` (422).
  - CLI `filevora hls inspect <fileId> --tenant <id> [--json]` and `filevora reprocess --preset <name>`; read-only MCP tool `get_hls_info`.
  - Doctor checks `ffmpeg-hls` (`hls` muxer, fMP4, `libx264`, `aac`, FFmpeg version) `hls-limits` (estimated encode time of the longest allowed video against `FILEVORA_JOB_TIMEOUT_SECONDS`), and `hls-schema` (warns `DOCTOR_HLS_SCHEMA` while `filevora_asset_versions.metadata_json` is missing).
  - Capability `hlsOutput`. The OpenAPI document (with the HLS content types, 302 redirect, and 206 responses) and the config, progress, webhook, and CLI output JSON Schemas include the new routes, options, and fields.

  Requires FFmpeg 4.2 or newer (by feature analysis; 6.1 or newer recommended; tested with 9.1). Package structure and HTTP behaviour are tested; playback in browsers and players is not. The feature is excluded from the 1.x semver promise ([ADR 0036](adr/0036-hls-output.md), [ADR 0030](adr/0030-experimental-features.md)). See [docs/hls.md](docs/hls.md) and [docs/agents/hls.md](docs/agents/hls.md). Encode times are in [docs/benchmarks/hls.md](docs/benchmarks/hls.md), measured on one Apple M5 Max laptop with synthetic content; no CI runner was measured.
- **Batched object deletion.** Permanent delete, purge, retention cleanup, transform with `replace: true`, chunked-upload part cleanup, and HLS package replacement delete with S3 `DeleteObjects`: up to 1,000 keys per request, failures reported per key. The optional `StorageDriver.deleteObjects(keys)` returns `StorageBatchDeleteResult` (`{ deleted, errors }`). A custom driver without it, or an S3-compatible store that answers `DeleteObjects` with 501, gets `deleteObject` calls key by key at bounded concurrency. The S3 emulator behind `filevora/testing` supports `DeleteObjects`. See [docs/reference/adapter-contracts.md](docs/reference/adapter-contracts.md).

### Changed

- **New nullable column `filevora_asset_versions.metadata_json`** (HLS package details). Auto-migrate (the default) adds it at startup. With `FILEVORA_AUTO_MIGRATE=false` this release still runs on the 1.3 schema: file versions, delivery URLs, events, and webhooks load without the column (it is detected from the database catalog), and only HLS publishing fails, with `INVALID_CONFIG` "Run filevora migrate", until `filevora migrate` adds it. A running instance picks up the column within a minute, or at once after `files.migrate()`.
- **Storage failures while deleting chunked-upload parts (on upload completion and abort) or the previous versions of a transform with `replace: true` now fail with `STORAGE_UNAVAILABLE`** (503, retryable) instead of the raw storage SDK error, which the HTTP adapter answered with a generic fallback.
- **Files can now become `partially_ready` from the worker.** When an `hls` job fails or is cancelled and the file still has other ready versions (or a previous package), the file is `partially_ready`; otherwise it is `failed`. Before this release no worker path wrote `partially_ready`.
- **`listJobs` can return job type `hls`.** It applies to uploads, `process()`, transforms, reprocesses, and restores of HLS-only presets. The upload's job keeps the id `preset_{fileId}`. Job types are plain strings; hosts that switch on `type` need a default branch ([docs/jobs.md](docs/jobs.md)).
- **`createNextHandlers` (`filevora/next`) also returns `HEAD`** (the same handler).
- **The S3 emulator behind `filevora/testing` honours `Range`** (206/416). It stores the uploaded `Content-Type`, returns it on GET and HEAD, and applies `response-content-type` on presigned GETs.

### Fixed

- **`filevora migrate` and `files.migrate()` migrate even when `FILEVORA_AUTO_MIGRATE=false`.** They opened the database with the same setting, so with auto-migrate off they reported success without creating or altering anything. `FILEVORA_AUTO_MIGRATE=false` now only turns off the implicit migration at startup, as documented.
- **Cancelling a running processing job no longer records it as failed.** `cancelJob` now writes the cancelled job row and file state in one transaction before it stops the runner, and a worker failure that follows never overwrites a `cancelled` row. So a cancel no longer produces `processing.failed` or `job.failed`. `cancelJob` no longer throws when BullMQ reports the running job as locked by its worker.
- **Named video presets record their FFmpeg process**, so `cancelJob` can stop them. This covers `video-480p`, `video-720p`, `video-1080p`, and custom presets with `video.resize`, `video.crop`, or `video.trim`. Before this release their encode ran to the end after a cancel.
- **`filevora reprocess` flags.** `--help` now lists `--all-versions` (rebuild ready versions), which the CLI has accepted since 1.3.0; `--only-failed` stays the default. Passing both flags, omitting the file id, or giving `--tenant` without a value now exits 2 with a usage message (before, `--tenant` could be taken as the file id and the request failed later with exit 1).
- **`filevora doctor` cannot hang on a stuck binary.** The `ffmpeg` and `ffprobe` checks and the FFmpeg encoder probe (also used by the worker) time out after 10 seconds.
- **`process(fileId, {}, ctx)` runs the preset again, as documented, and no longer leaves a file `queued` forever.** It reused the upload's per-file preset job id. Once that job had finished, BullMQ (which keeps finished ids for a day) dropped the new job, yet the file was marked `queued`. A finished upload job now gets a new run under its own job id; a still queued or running upload job is joined and returned. `process()` and `reprocessFile()` mark the file `queued` before the job is enqueued (and put the old state back if enqueueing fails), so a fast worker's final state is never overwritten by a late `queued`.
- **`describeFile()` on media that is still finishing its later versions is no longer lost.** The retrigger was left to the worker, whose last description check could already have passed. It now queues at once when the optimized version exists. A retrigger right after a description finished is no longer dropped because the finished job was still completing in BullMQ (it waits up to 5 seconds for that job to leave BullMQ).
- **`runWorker({ once })` / `filevora worker --once` returns on an empty queue.** The retention scheduler's next run (always delayed) counted as pending work, so a bounded run waited up to `retention.cleanupIntervalMinutes`.
- **The orphan sweep keeps objects of unknown age.** A listing without a modification time counted as 1970, so the cleanup that runs when a worker starts could delete the parts of an upload in progress. (The HLS package sweep still removes an unreferenced package of unknown age, because it also requires that no job of the file is queued or running.)
- **The embedded worker child stops when its parent dies** (IPC disconnect or a changed parent pid) instead of living on as an orphan that takes queue jobs, and a stop signal received during worker startup is no longer lost.

### Tests

- HLS: ladder and config validation, FFmpeg arguments, and package structure parsed with `m3u8-parser` and probed with `ffprobe` (aligned segment boundaries, stripped metadata, TS and silent sources). Also covered: atomic publish and concurrent publishes on SQLite, PostgreSQL, and MySQL; the stale-package sweep; every delivery route (tokens, revocation, redirect and proxy, Range, HEAD, cache headers); job type `hls` with cancel and retry in sync and queue mode; doctor checks, `hls inspect` output against its JSON Schema, and MCP `get_hls_info`.
- 1.4.0 on a 1.3 schema with auto-migrate off: files, delivery, events, and webhooks load, HLS fails with `INVALID_CONFIG` until `filevora migrate` (which now migrates with `FILEVORA_AUTO_MIGRATE=false`), and column detection inside a transaction on SQLite, PostgreSQL, and MySQL. `schemas/config.schema.json` lists every `FilesOptions` group.
- Batched deletion against the S3 emulator and MinIO, including per-key failures, a custom driver whose `deleteObjects` throws, the prefix guard, and the per-key fallback.
- HLS tokens signed with the right key but carrying a malformed or incomplete payload, or a swapped payload, are refused; a failed master playlist upload keeps the previous package; the doctor `hls-schema` check on PostgreSQL; the doctor returning on an `ffmpeg` that never answers.
- Cancelling a running `video-720p` preset job ends `cancelled`, not `failed`.
- `process()` joining a live upload preset job and re-running a finished one, a bounded worker run returning on a queue that holds only the retention schedule, a pre-aborted worker run returning, the orphan sweep keeping objects of unknown age, and the embedded worker child exiting after its parent is killed.
- Timing-dependent tests (remote URL import, FFmpeg runner lookup, HLS publish polling, description retrigger, the description SSE stream, the `useUsage` hook) no longer depend on how fast the machine is.

## 1.3.3 - 2026-12-13

### Added

- **`GET /events/stream` (SSE).** The tenant event log as Server-Sent Events, authorized with `events.read`. Every message carries `id: <cursor>`, so a reconnecting `EventSource` resumes from `Last-Event-ID` without gaps or duplicates. An expired cursor answers `410 EVENTS_CURSOR_EXPIRED` before the stream opens. `listEvents` and `watchEvents` accept an `AbortSignal`.
- **Error code `WEBHOOK_DELIVERY_FAILED`** (HTTP 502, retryable) on failed `webhook` jobs, with a doc page.
- **`reconcileJobsAndEvents` reports `prunedFailedQueueJobs`.**
- JSON Schemas `job-summary.schema.json` and `event-log-entry.schema.json`, CLI `--json` branches for jobs/events pages, and OpenAPI response shapes for jobs/events routes.
- Tests for reprocess/`onlyFailed`, reconciliation, cursor concurrency on PostgreSQL/MySQL, long poll, `watchEvents` resume, replay URL safety, outbox rollback, audit readability, and HTTP 410.
- Tests for every tenant job type's transitions (`preset`, `recipe`, `transform`, `pdf.merge`, `pdf.split`, `describe`, `webhook`, `test.hold`), retry after the cause is fixed, BullMQ failed-job removal while the DB row stays, exactly-one lifecycle events with and without webhooks, an event surviving a failed webhook enqueue, long-poll early return and `maxWaitSeconds` cap, replay with fresh URLs, SSE resume and authorization, authorization of every jobs/events route, and JSON Schema validation of job and event outputs.

### Fixed

- **Terminal job states commit with their events.** The worker writes the job row, the lifecycle event, `job.failed`, and (where the worker owns it) the file row in one SQL transaction; a rollback leaves none of them. Webhook enqueue runs after commit. A failed terminal write no longer crashes the job: the row is reconciled to `lost`.
- **Failures of `pdf.merge`, `pdf.split`, `test.hold`, and description jobs update their job rows.** They were thrown outside the worker's failure handler, so rows stayed `running` and files stayed `processing`. A failed split now returns the source PDF to `ready` and fails only the unfinished outputs.
- **Webhook jobs record retry-scheduled attempts** (`queued` while BullMQ retries 5xx/429/network errors) instead of `failed` on the first error, and job error messages never echo the webhook URL.
- **Describe jobs end `failed` when the description fails** (they ended `succeeded`). Cancelling a `describe` or `webhook` job no longer marks the file's processing as `failed`.
- **Sync mode no longer overwrites a committed terminal job state** (for example a trashed, skipped job ending `succeeded` instead of `cancelled`).
- **`file.trashed`, `file.restored`, and `file.purged` are written in the same transaction as the trash, restore, or purge**, so a committed change always has its event and a rolled-back one never does.
- **Long polling returns as soon as a visible event exists** and is no longer emptied by a wake that arrives inside the settle window or before the writer commits; wakes are published after commit.
- **Failed BullMQ jobs are also swept by the cleanup loop** after `jobs.failedRetentionDays`, including jobs enqueued before 1.3.0 without `removeOnFail` age. The DB row keeps the history.
- **A throwing host malware scanner fails a transform with `MALWARE_SCAN_FAILED`** (retryable), as on upload, instead of a non-retryable `FFMPEG_FAILED`.

- **`reprocessFile({ onlyFailed })` actually skips ready variants.** The flag is threaded into preset/recipe/media publish paths; non-ready variant rows are replaced so a failed FFmpeg/image version can be redone after tooling is fixed.
- **Job reconciliation no longer leaves active DB rows stuck** when BullMQ already finished (or the job is missing). Those rows become `lost` and are retryable. Prune counts for job history and events are reported correctly.
- **`getJob` / `cancelJob` expose additive durable fields** (`retryOf`, `requestedBy`, `queuedAt`, `startedAt`, `finishedAt`) from `filevora_jobs`. Contextual enqueues pass `requestedBy` from the principal.

### Documentation

- `docs/jobs.md`: per-type transition table, state diagram, `getJob` additive fields, redaction, monitoring; operator metrics export is listed as future work (no metrics hook exists). `docs/events.md`: full call-site guarantee inventory and SSE. ADR 0035 addendum.

## 1.3.2 - 2026-12-13

### Fixed

- **Failed URL imports no longer keep quota.** A remote import that fails after bytes were recorded now clears those bytes and is excluded from `quota.usedBytes` (`upload_state = 'expired'`). The row stays readable so `get()` can still return `filevoraImportError`, plus `filevoraQuotaLimitBytes`, `filevoraQuotaUsedBytes`, `filevoraQuotaRequestedBytes`, and `filevoraQuotaScope` when the failure is `QUOTA_EXCEEDED`.
- **Quota checks serialize across database connections.** PostgreSQL takes `pg_advisory_xact_lock` for the tenant inside the reservation transaction. MySQL takes `GET_LOCK` and releases it after commit or rollback. SQLite still relies on its file lock, so two processes can overshoot during a short busy-timeout window.
- **`filevora doctor` warns when no default tenant quota is set** (`DOCTOR_QUOTA_UNSET`). Host `policy().tenantQuotaBytes` still applies; doctor cannot see that callback.

### Tests

- Quota enforcement covers merge/split, owner-scope `QUOTA_EXCEEDED`, failed URL-import quota release, version presets under a full tenant quota, and two-connection races on PostgreSQL and MySQL.
- Usage report tests assert `byType` files/bytes (including `other`), exact `versionBytes`, CLI `--all` paging past the 50-tenant page size, React `useUsage` against a live handler, and JSON Schema validation of `UsageReport`.
- `scripts/benchmark-usage.ts` records `EXPLAIN (ANALYZE, BUFFERS)` for the quota aggregate; [docs/benchmarks/usage.md](docs/benchmarks/usage.md) includes a measured plan that uses a usage index.

## 1.3.1 - 2026-12-13

### Fixed

- **Usage Redis cache keys are scoped by `queueScope`.** Matches BullMQ isolation so parallel workers/tests sharing Redis do not invalidate each other's `filevora:usage:` entries. Empty scope keeps the previous key shape in production.

## 1.3.0 - 2026-12-13

### Added

- **Job management (1.3.0).** Durable `filevora_jobs` alongside BullMQ: `files.listJobs` / `getJob` / `retryJob` / `cancelJob` / `reprocessFile` / `retryJobs`, HTTP `GET|POST /jobs*` and `POST /files/:fileId/reprocess`, CLI `jobs` / `reprocess`, MCP `list_jobs` / `get_job` / `retry_job`. Public projections never include payloads, webhook secrets, or signed URLs. States include `lost` (reconciliation). Config: `FILEVORA_JOB_HISTORY_DAYS` (default 30), `FILEVORA_JOB_FAILED_RETENTION_DAYS` (default 7). Authorize `jobs.read` / `jobs.retry` / `jobs.cancel` / `jobs.retry.bulk` / `files.reprocess`. See [ADR 0035](adr/0035-jobs-and-event-log.md) and [docs/jobs.md](docs/jobs.md).
- **Queryable event log (1.3.0).** `filevora_events` outbox always records lifecycle events (with or without webhooks). `files.listEvents` / `watchEvents` / `replayEvents`, `GET /events` (optional long poll), CLI `events tail` / `events replay`, MCP `list_events`. Settle-window cursor `(created_at, id)`; payloads without signed URLs; shared `eventId` with webhook bodies. Audit via the event log (`audit.*` types). Config: `FILEVORA_EVENTS_RETENTION_DAYS` (default 7), `FILEVORA_EVENTS_MAX_WAIT_SECONDS` (default 30). `EVENTS_CURSOR_EXPIRED` (410). See [docs/events.md](docs/events.md).
- **Doctor checks for jobs and the event log (1.3.0).** Reports failed jobs (24h), stuck/lost jobs, BullMQ failed-set vs retention, event-log size/oldest age, and warns when configured webhooks keep failing delivery.

### Fixed

- **Failed BullMQ jobs no longer accumulate forever.** `removeOnFail` is now aged by `jobs.failedRetentionDays` (default 7 days). Durable history lives in `filevora_jobs`.
- **Lifecycle events are recorded even when no webhook URL/secret is configured**, and webhook delivery is driven from the outbox so a committed state change has a logged event.
- **`audit()` persists** through the event log instead of a silent no-op against a missing `audit_events` table.

## 1.2.0 - 2026-12-12

### Added

- **Tenant usage and per-tenant quotas (1.2.0).** `files.getUsage` / `GET /usage` / `filevora usage` / client `getUsage` / React `useUsage` / MCP `get_usage` return a versioned `UsageReport` (`schemaVersion: 1`) with `quota` (originals + pending, `counts: 'originals'`), `storage` (originals, versions, pending), `byType` aligned with list `type`, and `trash`. Per-tenant limits via `UploadPolicy.tenantQuotaBytes` (`null` = unlimited, `undefined` = `FILEVORA_TENANT_QUOTA_BYTES` fallback); optional `ownerQuotaBytes`. Redis cache under `filevora:usage:` (`FILEVORA_USAGE_CACHE_TTL_SECONDS`, default `30`); enforcement never uses it. Authorize `usage.read` / `usage.read.owner`. See [ADR 0034](adr/0034-tenant-usage-and-quotas.md) and [docs/usage-and-quotas.md](docs/usage-and-quotas.md).

### Fixed

- **Quota enforcement on every creation path.** `QUOTA_EXCEEDED` was only checked on chunked `createUpload`. Direct upload (grant and completion), URL import, text files, and transform/split/merge that create new counted originals now enforce the same limit, with `context.limitBytes` / `usedBytes` / `requestedBytes` / `scope`. Hosts with no quota configured see no change. Check and reservation run in the same transaction; pending reserved bytes shrink the concurrency window.
- **Usage file counts under host-sql.** Aggregate `COUNT(*) AS files` was rewritten to `AS filevora_assets` by the `files` → `filevora_assets` table alias, so `UsageReport` file counts stayed at 0 while byte sums were correct. Counts now use `AS file_count`.

## 1.1.0 - 2026-12-12

### Added

- **Trash and restore as an additive 1.1 feature.** Soft-delete, restore, purge, and empty trash with no breaking changes to 1.0 defaults. `trash.enabled` / `FILEVORA_TRASH_ENABLED` defaults to `false`, so `DELETE /files/:fileId` and `files.delete()` stay permanent. Explicit trash APIs always work regardless of the flag. Permanent erasure remains available via `?permanent=true`, `{ permanent: true }`, `purge`, and empty trash. See [ADR 0033](adr/0033-trash-and-restore.md) and [docs/trash.md](docs/trash.md).
- **Trash configuration.** `trash.enabled` (`FILEVORA_TRASH_ENABLED`, default `false`) and `trash.retentionDays` (`FILEVORA_TRASH_RETENTION_DAYS`, default `30`, range 1–3650) in Zod options, env map, `schemas/config.schema.json`, configuration docs, and safe-defaults tables.
- **Additive schema columns and 1.0→1.1 migration.** `trashed_at`, `purge_after`, `trash_reason` (`user` \| `retention`), and `trashed_by` on `filevora_assets`, with indexes on `(tenant_id, trashed_at)` and `(purge_after)`. Existing retention grace rows (`deleted_at` + `grace_until` with bytes present) migrate idempotently into trash (`reason=retention`, clear `deleted_at`).
- **SDK and HTTP trash APIs.** `files.trash` / `restore` / `purge`, `trashMany` / `restoreMany`, `emptyTrash`, `delete(..., { permanent? })`, list `trashed` / sort `trashedAt`, and get/getMany `includeTrashed`. Routes: `POST /files/:fileId/trash|restore|purge`, `POST /files/trash|restore`, `POST /trash/empty`, `GET /files?trashed=`, `DELETE …?permanent=true`. Authorize ops: `file.trash`, `file.restore`, `file.purge`, `trash.empty`. Client helpers: `trash`, `restore`, `purge` plus list filters.
- **Trash lifecycle visibility and side effects.** Live-file predicate (`deleted_at` and `trashed_at` both null); trashed files are invisible by default (`FILE_NOT_FOUND`). Delivery salt rotates and cache invalidates on trash; restore mints a fresh salt. Processing jobs cancel/skip while trashed; restore re-queues interrupted presets. Quota still counts trashed bytes until purge. Errors: `TRASH_EXPIRED` (410), `TRASH_INCOMPLETE_UPLOAD`.
- **Webhooks, CLI, doctor, and MCP.** Events `file.trashed`, `file.restored`, `file.purged` (`schemaVersion` stays `1`). CLI: `filevora trash purge-expired`, `filevora trash stats`. Doctor checks for trash config, cleanup loop, and expired backlog. MCP may list with a `trashed` filter and never exposes purge or empty-trash tools.
- **Agent and reference docs for trash.** `docs/trash.md`, `docs/agents/trash.md` (path picker, two retention clocks, common mistakes), skill/llms/README/host-integration/retention/access-control/production-checklist updates, OpenAPI and error pages, capability `trash` marked `tested`, and ADR 0033.

### Changed

- **Unified retention grace with trash.** When `gracePeriodDays > 0`, retention candidates move to trash (`trash_reason=retention`) instead of an irreversible grace tombstone. Expired trash (`purge_after <= now`) auto-purges even when `retention.enabled` is false; cleanup reports include additive `trashPurged` / `filesTrashed`. `gracePeriodDays = 0` still purges immediately. Pins: retention never trashes pinned files; user trash may; expired auto-purge ignores pin.

## 1.0.1 - 2026-12-12

### Changed

- **Flipped maintenance status from `pre-1.0` to `active`.** Matches the stable `1.x` line after `1.0.0`; regenerates the README maintenance section.

## 1.0.0 - 2026-12-12

Upgrading from `0.5.x`? Follow the step-by-step [Migrating to 1.0](docs/migrating-to-1.0.md) guide.

### Breaking

- **Unified environment variables to `FILEVORA_*` (with `REDIS_URL` as the sole exception).** All legacy `FILES_*` environment variables have been renamed to `FILEVORA_*` (`FILES_POSTGRES_SCHEMA` is now `FILEVORA_DATABASE_SCHEMA`, `FILES_S3_*` is now `FILEVORA_S3_*`, etc.). Duplicate env vars (`FILES_SIGNING_SECRET`, `FILES_DEFAULT_VISIBILITY`, `FILES_REDIS_URL`, `FILES_POSTGRES_URL`, `FILES_SQLITE_PATH`) have been removed.
- **Removed dead configuration options and `FEATURE_NOT_AVAILABLE`.** Removed `provider` / `FILES_PROVIDER`, `cloud` / `FILES_CLOUD_*`, `ManagedProvider`, `storage.driver` / `FILES_STORAGE_DRIVER`, `storage.root` / `FILES_STORAGE_ROOT`, `metadata.driver` / `FILES_METADATA_DRIVER`, `metadata.mode`, `metadata.filename`, `queue.driver` / `FILES_QUEUE_DRIVER`, `queue.pollIntervalMs` / `FILES_QUEUE_POLL_INTERVAL_MS`, `processing.mode: 'inline' | 'cloud'`, `FEATURE_NOT_AVAILABLE`, and `modes: ['stored']` from the HTTP route table. Worker supervisor state now lives under `processing.tempDir` (`FILEVORA_WORKER_TEMP_DIR`).
- **Coherent `.strict()` `FilesOptions` groups.** Renamed `metadata` to `database` (`{ url, schema, autoMigrate }`), split `gemini` into `descriptions` (`{ enabled, apiKey, model, videoHeight, retryDelayMs, fetchImpl }`) and `search` (`{ embeddingModel, embeddingDimensions, minScore, maxResults }`), added `delivery.cacheEnabled` / `delivery.cacheTtlSeconds` (`FILEVORA_DELIVERY_URL_CACHE_ENABLED`, `FILEVORA_DELIVERY_URL_CACHE_TTL_SECONDS`) and `safety.malwareScan` / `safety.clamavHost` / `safety.clamavPort`, and enabled `.strict()` Zod validation on all option objects so unknown keys throw `INVALID_CONFIG`.
- **`filevora doctor` warns on unknown `FILEVORA_*` and legacy `FILES_*` env vars** (`DOCTOR_UNKNOWN_ENV`) with the closest valid variable name. See [ADR 0027](adr/0027-configuration-surface-1.0.md).
- **Standardized HTTP routes and public vocabulary on `file` and `upload`.** Renamed `/sessions/*` to `/uploads/*`, `/uploads/direct/:sessionId/complete` to `/uploads/direct/:uploadId/complete`, `POST /assets/from-url` to `POST /files/from-url`, `POST /pdf/merge` to `POST /files/merge-pdf`, `GET /public/:assetId/:version` to `GET /public/:fileId/:version`, and removed `GET /assets`. Renamed public payload/event fields (`assetId` -> `fileId`, `assetIds` -> `fileIds`, `sourceAssetId` -> `sourceFileId`, `sourceAssetIds` -> `sourceFileIds`, `assets` -> `files`, `DirectUploadGrant.sessionId` -> `uploadId`, `FileRecord.asset` / `DeliveryResult.asset` -> `info`, `DeliveryClaims.assetId` -> `fileId`, `ResumeRecord.sessionId` -> `uploadId`, `MalwareScanInput.assetId` -> `fileId`), SDK methods/types (`UploadSession` -> `Upload`, `CreateSessionInput` -> `CreateUploadInput`, `MultipartSession` -> `MultipartUpload`, `AssetInfo` -> `FileInfo`, `AssetVersionInfo` -> `FileVersionInfo`, `AssetKind` -> `FileKind`, `AssetProcessingStatus` -> `FileProcessingStatus`, `AssetTransform` -> `FileTransform`, `AssetTransformInput` -> `FileTransformInput`, `AssetTransformOperation` -> `FileTransformOperation`, `assetTransformSchema` -> `fileTransformSchema`, `createUploadSession` -> `createUpload`, `getUploadSession` -> `getUpload`, `describeAsset` -> `describeFile`, `createTextAsset` -> `createTextFile`, `listAssetIds` -> `listFileIds`), config/env vars (`upload.sessionTtlSeconds` -> `upload.ttlSeconds`, `FILEVORA_UPLOAD_SESSION_TTL_SECONDS` -> `FILEVORA_UPLOAD_TTL_SECONDS`, `FILEVORA_DESCRIBE_ASSETS` -> `FILEVORA_DESCRIBE_FILES`), `FileOperation` (`session.*` -> `upload.*`), React hook (`useAssetProgress` -> `useFileProgress`), and MCP tools (`semantic_search_assets` -> `semantic_search_files`, `describe_asset` -> `describe_file`). Internal DB table names (`filevora_assets`, etc.) are unchanged.
- **Cleaned up error catalog.** Renamed `ASSET_NOT_FOUND` -> `FILE_NOT_FOUND` and `UPLOAD_SESSION_EXPIRED` -> `UPLOAD_EXPIRED`, and removed dead error codes (`WORKER_NOT_RUNNING`, `FEATURE_REQUIRES_STORED_MODE`, `INVALID_STORAGE_KEY`, `DESCRIPTION_REQUIRES_DATABASE`).
- **Gated `POST /retention/cleanup` behind explicit handler opt-in.** `createFilesHandler` now defaults `allowRetentionCleanup` to `false` (returning `403 FORBIDDEN`). Opt in with `allowRetentionCleanup: true` and restrict `operation: 'retention.run'` in `authorize`. See [ADR 0028](adr/0028-public-naming-and-routes-1.0.md).
- **Changed `transform.replace` default from `true` to `false`.** `POST /files/:fileId/transform` and `files.transform()` now preserve the source file and create a new `fileId` by default. Pass `replace: true` explicitly to overwrite the existing file in place. See [ADR 0029](adr/0029-safe-defaults-1.0.md).
- **Versioned `ProgressEvent` and `WebhookBody` contracts (`schemaVersion: 1`).** Every `ProgressEvent` (SSE and JSON) and webhook body now includes `schemaVersion: 1`. Every webhook `POST` body also includes a unique `eventId` (for idempotent consumers across retries), `event` (matching `X-Filevora-Event`), and `timestamp` (ISO-8601). Generated JSON Schemas `schemas/progress-event.schema.json` and `schemas/webhook-body.schema.json` are shipped in `packages/filevora/schemas/` and validated against real emitted events in tests. See [ADR 0031](adr/0031-versioned-events-and-webhooks.md).

### Changed

- **Recorded Boostrad production usage.** [Boostrad](https://boostrad.ai) runs Filevora `1.0.0` in production since 2026-12-11; `docs/agents/capabilities.hand.json` and the generated README production section now say so.
- **Added 0.5.x -> 1.0 schema upgrade tests and ongoing CI schema-drift check.** Committed a static 0.5.5 schema DDL + seeded data fixture (`packages/filevora/test/fixtures/schema-0.5.x.json`) covering all five host tables (`filevora_assets`, `filevora_asset_versions`, `filevora_asset_tags`, `filevora_asset_favorites`, `filevora_asset_embeddings`), added upgrade tests (`packages/filevora/test/schema-upgrade.test.ts`) verifying lossless migration and idempotency across SQLite, PostgreSQL, and MySQL, and wired `pnpm schema:check` (`scripts/check-schema-drift.ts`) into `pnpm run ci` and GitHub Actions so schema changes without updating the upgrade fixture fail CI.
- **Added `docs/stability.md` and `adr/0032-stability-policy.md` (superseding `adr/0015-support-policy.md`).** Defined the `1.x` public API boundary, non-public surfaces, semver rules, deprecation policy (`>=1` minor release, `doctor` warnings, removal in next major), forward-only additive database migrations, Node `>=22.13` floor, and the complete audited safe defaults table; linked from `README.md`, `llms.txt`, `llms-full.txt`, `skills/filevora/SKILL.md`, and `AGENTS.md`.
- **Added `experimental` feature status to the capability manifest and marked `semanticSearch` and `aiDiagnostics` experimental.** Features marked `experimental` in `docs/agents/capabilities.json` are shipped and covered by automated tests, but excluded from the 1.0 semver stability promise. Added `@experimental` JSDoc to semantic search and `explainError`/`Explainer` APIs, marked `POST /files/semantic-search`, `FILEVORA_EMBEDDING_*`, `FILEVORA_SEMANTIC_SEARCH_*`, `FILEVORA_DIAGNOSTICS_AI_*`, and MCP tool `semantic_search_files` as experimental across OpenAPI, reference docs, `README.md`, `llms.txt`, `llms-full.txt`, `skills/filevora/SKILL.md`, and `filevora.integration.json`, removed unused duplicate legacy webhook helpers (`signWebhook`, `verifyWebhook`, `assertWebhookTarget`) from `src/diagnostics/explain.ts`, and added an automated doc test enforcing experimental labeling. See [ADR 0030](adr/0030-experimental-features.md).
- **Cleaned up stale release-specific and milestone documentation.** Removed release-specific wording from `docs/agents/install.md`, replaced the historical milestone diary in `docs/verification.md` and `docs/agents/verification.md` with a current verification guide (CI jobs, Docker suite, recipes, schema upgrade tests, and doc tests), removed stale pre-1.0 references (`GET /assets`, `metadata.url`, `FILES_*`) across `docs/`, and aligned `AGENTS.md` with the 1.0 env vars, routes, stability policy, and experimental status.

## 0.5.5 - 2026-12-11

### Added

- `pnpm release rc` publishes a release candidate (`0.2.1-rc.0`, then `rc.1`) on the `next` dist-tag. `pnpm release prerelease` still publishes `beta` on that same tag.
- CI hardening: Node 22/24 test matrix in `.github/workflows/ci.yml` (via `node-version` input on `.github/actions/setup/action.yml`), `.github/dependabot.yml` (npm and GitHub Actions), `.github/workflows/monthly.yml` scheduled monthly full run, and expanded CI consistency assertions in `scripts/docker-services.test.ts`.
- Documentation-honesty tests (`packages/filevora/test/docs.test.ts` and `packages/filevora/test/feature-docs.test.ts`) enforcing relative markdown link resolution, export/CLI/route/error doc parity, README production/maintenance parity, zero placeholder strings, recipe entrypoints, and schema/manifest sync.
- Machine-readable agent artifacts: `llms-full.txt`, generated JSON Schemas and OpenAPI 3.1 spec under `schemas/` and `packages/filevora/schemas/` (`capabilities.schema.json`, `config.schema.json`, `cli-output.schema.json`, `diagnostics.schema.json`, `integration.schema.json`, `openapi.json`) checked by `pnpm manifest:check`, six reference pages under `docs/reference/` (`sdk-api.md`, `rest-api.md`, `cli.md`, `events.md`, `errors.md`, `adapter-contracts.md`), and `adr/0026-generated-schemas-openapi.md`.
- Documented 60-second zero-infrastructure evaluation path (`Try it in 60 seconds (no Docker)`) using `filevora/testing` in `README.md`, `docs/quickstart.md`, `docs/agents/testing.md`, and `llms.txt`, with an automated test proving upload, image preset, and delivery URLs run without Redis or Docker.
- Restructured `README.md` with Fit / not a fit, Compatibility table, Install with an agent, and source-of-truth notice; added `docs/compatibility.md`, `docs/limitations.md`, `docs/quickstart.md`, `docs/agents/production-checklist.md`, and `docs/agents/coexistence-payvora.md`.
- Production usage evidence (`productionUsage`, derived `productionVerified`) and `maintenance` policy in `docs/agents/capabilities.hand.json`, `capabilities.schema.json`, and generated `README.md` marker regions (`<!-- production-usage:start -->`, `<!-- maintenance:start -->`), documented in `adr/0024-production-usage-evidence.md`.
- Runnable examples replace the five placeholders: `express-minimal` (Express 5 with `filevora/express`), `nestjs-minimal` (Nest-style controller, no Nest runtime installed), `nextjs-minimal` (App Router route module served without a Next build), `s3-compatible`, and `distributed-postgres` (Postgres metadata, BullMQ, and a worker loop). Each example that serves HTTP takes `--check`, which uploads a PNG over HTTP with zero infrastructure and prints `{"ok":true,"recipe":"<id>"}`.
- `pnpm run recipes` (`scripts/recipes.ts`) runs every recipe in its own process, checks the JSON success line, validates `filevora.integration.json` against its recipe list, and fails when an example README still says it is a placeholder. `RECIPES_REQUIRE_SERVICES=1` turns a skipped Postgres recipe into a failure. A new CI `recipes` job runs it against Redis, Postgres 16, and MinIO.
- `filevora.integration.json` at the repo root, shipped in the npm package, and `schemas/integration.schema.json` describe the capabilities, required services, optional binaries, recipes, and manual steps.
- Agent skill at `skills/filevora/SKILL.md` with a 9-step integration procedure, feature opt-in table, stop conditions, and topic references under `skills/filevora/references/`, linked from `llms.txt`, `README.md`, and `AGENTS.md`.
- ADR 0025 records the zero-infrastructure evaluation path (`createTestFiles()` from `filevora/testing`, sync processing only when `env` is `test`). A docs test checks that ADR numbers are unique and contiguous from 0000.

### Changed

- Agent docs, `AGENTS.md`, and the capability notes match the published package and the stored contract: a host database, Redis, and S3. Milestone tests are named for what they cover. Networked S3, Postgres, MySQL, and Gemini tests skip with a reason when their service is not configured. The Node example sets SQLite with `metadata.url`.

- `pnpm run recipes` now needs Redis. It reads `REDIS_URL` and checks that Redis answers before the first recipe starts, even for examples that otherwise run in-process. When Redis is missing it exits non-zero with a message that names `pnpm services:up` and `pnpm test:docker`.

### Fixed

- `pnpm release` accepts `filevora.integration.json` and `schemas/` in the npm tarball. Those files are part of the published package.
- `filevora.integration.json` listed 9 capabilities. It now lists 31, including presets, transform, URL import, direct upload, progress, webhooks, access control, descriptions, semantic search, list filters, host fields, malware scan, EXIF strip, framework helpers, test helpers, and MCP. A new optional `capability_requirements` field (in `schemas/integration.schema.json`) names the FFmpeg, Poppler, LibreOffice, ClamAV, and Gemini key each capability needs. Six features that had tests but no manifest entry (`malwareScan`, `exifStrip`, `urlImport`, `transform`, `mcpServer`, `testHelpers`) are now `tested` in `capabilities.hand.json`. `packages/filevora/test/feature-docs.test.ts` fails when a capability has no tested feature, or a tested feature is neither a capability nor in the short internal allowlist.

- The CI note in `capabilities.hand.json` described only Node 22. It now lists each job, its Node version, and its services, plus the monthly Node 22/24 run. `scripts/docker-services.test.ts` reads the Node versions from the CI matrices and fails when the note or `runtimes.node.verifiedOn` omits one.

- A failed recipe in `pnpm run recipes` reports its exit code, its signal, or a timeout, with the last stderr lines. It used to report only `exit signal`. `fixture-app` now reads `REDIS_URL` like the other examples instead of a hard-coded port.

## 0.5.4 - 2026-12-11

### Fixed

- The Node example test starts an in-process S3 emulator instead of reading `FILEVORA_S3_ENDPOINT`, so it passes when that variable is unset.
- The packed-tarball smoke test checks `filevora worker` against the current stored config (`FILEVORA_DATABASE_URL` plus `REDIS_URL`) and no longer uses the removed filesystem-only mode.

## 0.5.3 - 2026-12-06

### Fixed

- `createFiles` JSDoc and the `FileService` class note now match the stored contract: database URL, Redis, and S3 are required. The old SQLite-and-local-object-directory example is gone.

## 0.5.2 - 2026-12-06

### Fixed

- Remote downloads work again on current Node: the pinned DNS lookup now returns an address list when Happy Eyeballs asks for every address.

## 0.5.1 - 2026-12-06

### Changed

- Error text and agent docs no longer describe a filesystem store, a missing Redis, or a second metadata mode. Favorites and embedding cleanup always use the host database.

## 0.5.0 - 2026-12-06

### Changed

- Filevora now requires a host database (`FILEVORA_DATABASE_URL`), Redis (`REDIS_URL`), and S3 or MinIO. `createFiles` throws `INVALID_CONFIG` when any of those is missing.
- Processing jobs always use BullMQ. Run `filevora worker` as a separate process. `processing.mode=sync` remains available only when `env` is `test`.
- Object bytes are stored only in S3. Filesystem object storage and the filesystem queue are removed.
- Gemini descriptions stay optional and run only when `FILEVORA_GEMINI_API_KEY` is set.
- See ADR [0023](adr/0023-stored-s3-redis.md).

## 0.4.0 - 2026-12-05

### Added

- Builtin preset `media-library` (HD / STD / SD ladder for image, video, and audio, including alpha WebM and source thumbs). Opt in with `FILES_DEFAULT_PRESET=media-library` or `defaults.preset`.
- Host string attributes on create paths, with `PATCH` merge and `PUT` replace. Keys starting with `filevora` are rejected on host input.
- Manual tags in stored mode (`replaceTags` / `addTags` / `removeTags`). Gemini describe replaces only Gemini-origin tags and leaves manual tags.
- Text assets (`createTextAsset` / `POST /files/text`) with no encode job. List filter `type=text`.
- Per-principal favorites and library hide (`setFavorite`, `setLibraryHidden`, list `favorited` / `includeHidden`). Favorites need stored mode.
- `signProxyUrl` / `POST /files/:id/proxy` (always HMAC inline content) and `mintDownloadTicket` / `POST /files/:id/download-ticket` (short attachment URL).
- Optional Redis delivery URL cache under `filevora:delivery:` when `REDIS_URL` is set (`FILEVORA_DELIVERY_URL_CACHE_ENABLED`, `FILEVORA_DELIVERY_URL_CACHE_TTL_SECONDS`).
- HEIC/HEIF decode via Sharp before the image ladder; audio-only containers (no picture) encode as audio.
- Agent host-integration guide and index updates for automatic integrators. See ADR [0022](adr/0022-boostrad-file-parity.md).

### Changed

- Migrate also creates `filevora_asset_favorites` and ensures tag `origin` for manual vs Gemini tags.
- Tag list filters need stored mode but no longer require a Gemini API key. Description search filters still do.

## 0.3.0 - 2026-12-03

### Added

- A filesystem processing queue when `REDIS_URL` is unset. Jobs, live progress, and FFmpeg runner pids live under `{storageRoot}/.filevora/`. `REDIS_URL` still selects BullMQ. `filevora doctor` warns, and names the filesystem queue, when Redis is unset. See ADR [0021](adr/0021-filesystem-queue.md).
- `filevora worker` accepts `--once`, `--max-jobs=N`, `--max-idle-ms=M`, and `--config=path`.

### Fixed

- `cancelJob` sends `SIGTERM` to the FFmpeg process recorded for that job.
- A description is marked `done` only after its tags are stored and the embedding attempt has finished. `description.error` stores the catalog message, never the provider reply.

## 0.2.0 - 2026-11-30

### Fixed

- Descriptions now start in every processing path. Before, an asset that asked for a description could stay `pending` for ever: a custom preset that publishes a version named `optimized` never started it, a transform that replaced the original never started it, and a recipe started it only through the `optimized` hook. The trigger is now idempotent and runs when a job finishes in every path. It does nothing for an asset that did not ask for a description, for one that is already `done` or `failed`, or while a description job for the asset is queued or running (sync mode included).

### Added

- Description progress. Progress snapshots (JSON and SSE) and webhook bodies get an optional `description` object, `{ status: "pending" | "done" | "failed", terminal, errorCode? }`, only for assets that asked for a description. `errorCode` is the constant `DESCRIPTION_FAILED` (new error catalog entry and `docs/errors/DESCRIPTION_FAILED.md`), never the provider message. `state` and `terminal` still describe processing only, and a failed description never changes them. Existing fields and events are unchanged.
- The SSE progress stream, and `files.watchProgress()`, stay open for an asset with a pending description until `description.terminal` is true. `WatchProgressOptions.descriptionTimeoutMs` (default 600000) closes the stream if a description never starts. Assets without a description close as before.
- Webhook events `description.completed` and `description.failed`, sent once when a requested description finishes.
- ADR [0020](adr/0020-description-trigger-and-progress.md).

### Notes

- Assets created before this change whose description is still `pending` stay `pending` until a description is requested again with `POST /files/:assetId/describe`. There is no automatic backfill.

## 0.1.2 - 2026-11-27

### Fixed

- `filevora --version`, `filevora doctor`, and the capability manifest reported `0.1.0` in the `0.1.1` package. The runtime version constant now matches `package.json`, and `pnpm release` updates it together with `package.json`.

### Documentation

- New agent guide `docs/agents/feedback-and-contributions.md` for agents in applications that use Filevora. It explains how to tell a misuse from a bug, report a security issue privately, open an issue with a reproduction, and open a pull request with the checks to run. It is linked from `llms.txt` and from the README "For coding agents" section.
- The README states the GitHub repository URL in the Install and "Develop this repository" sections.

## 0.1.1 - 2026-11-26

### Documentation

- The README "Install" section documents `npm install filevora`, the package page at https://www.npmjs.com/package/filevora, and `npx filevora --help`.

## 0.1.0 - 2026-11-26

### Library methods

- Every feature is a typed in-process method on `createFiles()` from `filevora/server`. The README section "Library methods" lists each one with its options, errors, and an example. The HTTP handler calls these methods, so validation and error codes match.
- New `files.getMany(assetIds, ctx)` (used by `POST /files/batch`), `files.watchProgress(fileId, ctx, opts)` (the async iterator behind the SSE progress stream), `files.doctor()` (used by `GET /health`), `files.migrate()`, and `files.listPresets()`. New `verifyWebhookSignature` for received webhooks.
- `ctx.policy` (`UploadPolicy`) narrows `createUploadSession` limits and sets the owner, as the HTTP `policy` callback does. Missing session fields, a missing import `url`, and an invalid visibility now throw `INVALID_CONFIG` from the methods, not only from HTTP.
- `filevora/server` also exports `FileSdkError`, `isFileSdkError`, `redactConfig`, `explainError`, and the types `TransformRequest`, `TransformLaunch`, `DirectUploadGrant`, `OpenedContent`, `WatchProgressOptions`, `ListQueryInput`, `ProgressEvent`, `CleanupReport`, `DoctorReport`, and `WebhookRequest`.
- The manifest entry for `POST /files/batch` now matches the handler: body `{ assetIds }`, response `{ assets }`.

### Semantic search

- `POST /files/semantic-search` finds assets by meaning. It takes a natural-language `query` in any language, the `GET /files` structured filters, `minScore` (default 0.65, provisional), `maxResults` (default 100, cap across pages), `limit`, and `cursor`. Each hit has a `score`. Ordering is score descending, then id descending, and the cursor is tied to the query.
- Stored mode only. When a description finishes, the file and its description are embedded together in one `gemini-embedding-2` request at 768 dimensions and written to `filevora_asset_embeddings`, whose new `source` column says `file+description` or `description`. Images are rendered to a JPEG (PNG with transparency) with a 1024 px long edge by our own pipeline, video uses the optimized MP4, audio is sent as MP3 or WAV when it already is one within 180 s, otherwise converted by ffmpeg to a mono MP3 trimmed to 180 s for embedding only, and PDFs are sent as they are up to 6 pages. A file over a limit, of another type, or that cannot be read is embedded as its description only and logged; it never fails the asset. The query is embedded with the same model. `POST /files/:id/describe` replaces it. Delete and retention remove it. There is no bulk reindex: run describe again after changing the model or dimensions.
- The `minScore` default is 0.65 and provisional: one live run of the text fixture with `gemini-embedding-2` gave precision 0.77 and recall 0.82 there (0.55 gave precision 0.06). It stays provisional until a real-files calibration run confirms it.
- The calibration test sweeps `minScore` 0.50 to 0.80 in 0.01 steps with precision, recall, F1 and the best F1, and prints the top 5 results per query (relevant or not), the labeled files missed in the top 10, and the files that were not sent with their description. A real-files mode reads your files from `FILEVORA_CALIBRATION_FILES_DIR` and a `labels.json` with only queries; missing descriptions are generated with the describe code and cached in the gitignored folder.
- New env vars `FILEVORA_EMBEDDING_MODEL`, `FILEVORA_EMBEDDING_DIMENSIONS`, `FILEVORA_SEMANTIC_SEARCH_MIN_SCORE`, and `FILEVORA_SEMANTIC_SEARCH_MAX_RESULTS`. New errors `SEMANTIC_SEARCH_QUERY_INVALID` and `EMBEDDING_UNAVAILABLE`. `createUploadClient().semanticSearch` and the live MCP tool `semantic_search_assets`.
- `EMBEDDING_UNAVAILABLE` names Google's answer: the message and `context` (`geminiHttpStatus`, `geminiStatus`, `geminiMessage`, `geminiReason`) carry the HTTP status and Google's error text, never the key. Google 400, 401, 402, and 403 are `retryable: false` with a fix for the key, billing, or permission; 429 and 5xx stay retryable. `FILEVORA_EMBEDDING_MODEL` also accepts the `models/…` resource form. Error context and logs redact Google API keys (`AIza…`).
- Every public name of this feature says `semantic`, so it is not confused with the `q` keyword filter of `GET /files`: library method `files.semanticSearch`, client method `semanticSearch`, route `POST /files/semantic-search`, MCP tool `semantic_search_assets`, types `SemanticSearchFilesInput`, `SemanticSearchFilesPage`, `SemanticSearchFileHit`, config keys `gemini.semanticSearchMinScore` and `gemini.semanticSearchMaxResults`, and error code `SEMANTIC_SEARCH_QUERY_INVALID`. The earlier `search` names do not exist; there are no aliases.

### List filters

- `GET /files` accepts `type` (`image`, `video`, `document`, `audio`), `createdFrom`/`createdTo`, `updatedFrom`/`updatedTo`, `tags` (any-of), `tagsAll` (all-of), `tagCategory` or `category:tag`, `q`, `mime`, `filename`, `sizeMin`/`sizeMax`, `durationMin`/`durationMax`, `widthMin`/`heightMin`, `status`, `descriptionStatus`, `visibility`, `preset`, `hasDescription`, `sort`, and `order`.
- `document` means PDF, text, CSV, and Office files. `q` is a case-insensitive `LIKE` over the short and long description. Every word must match. There is no separate search endpoint and no full-text or vector index.
- The default sort stays `created` descending, with `id` as the tiebreaker. Description filters (`tag`, `tags`, `tagsAll`, `tagCategory`, `q`, `descriptionStatus`, `hasDescription`) need stored mode and `FILEVORA_GEMINI_API_KEY`. Lite mode returns `DESCRIPTION_REQUIRES_DATABASE`. A missing key returns `DESCRIPTION_NOT_CONFIGURED`. The other filters work in lite and stored mode.
- `createUploadClient().list` sends the query. `list_files` on the MCP server validates it. Indexes for the new columns are created by `filevora migrate` on PostgreSQL, MySQL/MariaDB, and SQLite.

### Gemini asset descriptions

- `FILEVORA_GEMINI_API_KEY` and `describe` on upload, URL import, direct S3 registration, PDF merge, and PDF split queue a Gemini description. `FILEVORA_DESCRIBE_ASSETS` defaults to false. `describe: false` overrides a true default.
- Stored mode only. Lite mode returns `DESCRIPTION_REQUIRES_DATABASE`. A request with `describe: true` and no key returns `DESCRIPTION_NOT_CONFIGURED`.
- The asset row stores `description_long` (3000), `description_short` (300), status, error, model, and time. Tags live in `filevora_asset_tags`. A failed description does not fail the asset. `GET /files?tag=` filters stored assets. `POST /files/:id/describe` runs it again.
- Images use the 1280px derivative, video the optimized H.264 proxy (`FILEVORA_DESCRIBE_VIDEO_HEIGHT`, default 720), audio a mono AAC copy, and PDFs the original. The default model is `gemini-3.5-flash-lite`. Content is sent to Google only when a description runs.

### Thumbnail width

- `FILES_THUMBNAIL_WIDTH` and `defaults.thumbnailWidth` set the web-optimized image thumbnail, the built-in `thumbnail` preset, and the legacy video poster. Allowed values are 320 and 480. The default changed from 320 to 480. Optimized 1280, HD 1920, and video 720/1080 are unchanged. Any other value is `INVALID_CONFIG`.

### Framework helpers

- `filevora/next`, `filevora/express`, `filevora/fastify`, and `filevora/hono` adapt the existing request handler. They do not render UI.
- `filevora/react` exports `useUpload` and `useAssetProgress`. React is an optional peer dependency. The hooks keep no markup.
- `uploadDirect`, `waitForProcessing`, and `fetchSigned` stay on `filevora/client`, which does not import Node builtins.

### Direct S3 upload

- `POST /uploads/direct` signs a single PUT or a multipart part list. The client uploads to S3. `POST /uploads/direct/:sessionId/complete` heads the object, checks size and sniffed type, applies the EXIF policy, runs the malware scanner, and queues the same preset, progress, and webhook path as a normal upload.
- Signed URLs expire after `uploadGrantTtlSeconds`. Files larger than `maxFileBytes` are rejected. The bucket CORS configuration must expose `ETag`. `createUploadClient().uploadDirect` performs the flow. Filesystem storage cannot sign an upload.

### Audio tools

- `audio.transcode` writes MP3, AAC, Opus, or WAV at a chosen bitrate. `audio.loudnorm` applies EBU R128 via ffmpeg `loudnorm` (`I=-23`, `TP=-1.5`, `LRA=11`).
- `audio.waveform` stores a PNG and a JSON peak map. `audio.describe` stores duration, codec, sample rate, channels, and bitrate.
- Presets: `audio-mp3`, `audio-aac`, `audio-loudnorm`, `audio-waveform`, and `audio-describe`. The same operations can be sent without a preset.

### PDF tools

- `pdf.text` and the `pdf-text` preset store a JSON description: document metadata and the text of each page.
- `POST /pdf/merge` joins PDF assets into one new asset. `POST /files/:id/split` writes one new asset per page range. Both use the storage driver and the same processing job, progress, and webhook path as other work.
- `office-pdf` converts Word, PowerPoint, and Excel with LibreOffice (`soffice`). The check is optional. `filevora doctor` warns when it is missing, and a conversion fails with `PROCESSOR_UNAVAILABLE`.

### PDF page thumbnails

- `pdf.pages` renders selected pages, or every page, to PNG, JPEG, or WebP. `dpi`, `width`, and `height` set the size. Presets `pdf-pages` and `pdf-cover` do the same.
- Rendering uses Poppler's `pdftoppm`. Install `poppler-utils` or `brew install poppler`. `filevora doctor` warns when it is missing. A page-image job then fails with `PROCESSOR_UNAVAILABLE`. Text extraction does not need Poppler.

### Video thumbnails

- `video.poster` accepts `atMs` or `atPercent`. `video.thumbnails` writes numbered WebP frames. `video.sprite` writes a contact sheet plus a WebVTT file and a JSON timeline.
- Presets `poster`, `thumbnails`, and `sprites` publish those versions in lite and stored mode. The same operations can be sent without a preset. They use the storage driver, so filesystem and S3 behave the same way.

### Example server

- `examples/node-minimal` runs the preset in process when `REDIS_URL` is unset. A complete upload does not fail closed waiting for a queue.

### M0 — Foundations

- Public package `filevora` with imports `filevora/server`, `filevora/client`, `filevora/http`, `filevora/worker`, and `filevora/types`.
- Typed configuration, secret redaction, and the stable error catalog.
- `managed`, `hybrid`, and cloud processing fail with `FEATURE_NOT_AVAILABLE`.
- CLI: `filevora capabilities --json` and `filevora config validate --json`.
- Upload storage, the browser client, and the worker are not implemented. Calling them fails closed.

### M1 — Local storage and metadata

- Filesystem driver with opaque keys, SQLite migrations, and tenant-scoped create, read, list, and delete.
- HTTP chunked upload and HMAC download tokens. A signed URL stops working after delete.
- `examples/node-minimal` uploads a PNG and reads it back after a process restart.
- S3, Postgres, the browser client, and the worker remain unavailable.

### M2 — Browser client and resumable uploads

- `createUploadClient` sends parts, reports progress, and can pause, resume, cancel, and retry.
- A second client with the same resume store finishes an interrupted upload. The checksum matches and the file is not duplicated.
- Expired and unknown sessions fail with catalog errors.
- Two files can be in flight together. IndexedDB resume records round-trip in the test environment.

### M3 — Queue and embedded worker

- SQLite jobs use leases, retries, and idempotency keys.
- The first queued job spawns one child worker. A second call reuses the live pid.
- Killing that child releases the lease. The job succeeds once, with `attempts >= 2`.
- Preset jobs fail with `PROCESSOR_UNAVAILABLE` because no image or video processor is registered.
- `filevora doctor --json` reports Node, config, storage, SQLite, and FFmpeg. FFmpeg is a warning when missing.

### M4 — Image variants

- Sharp writes `thumbnail` (`FILES_THUMBNAIL_WIDTH`, default 480), `optimized` (1280), and `hd` (1920) WebP variants.
- Variants are not enlarged past the source. A second job does not publish duplicate rows.
- Private delivery tokens return the WebP bytes. The original checksum is unchanged.
- Images over `imageMaxPixels` fail the job and leave no variant. The original remains.

### M5 — Video and audio

- FFmpeg and ffprobe are spawned with argument arrays and `shell: false`. A missing binary fails with `FFMPEG_NOT_FOUND`.
- Video presets write an H.264 MP4 capped at the source size and a WebP poster. Sharp encodes the poster. FFmpeg is not asked for a WebP encoder.
- A 240p source does not get an HD variant. Audio presets write AAC in an M4A file.
- Typed trim and transcode recipes are allowlisted. A timeout kills FFmpeg with `PROCESSING_TIMEOUT`. Aborting the signal kills it with `CANCELLED`.
- The integration test records the FFmpeg pid and checks its parent is the worker child. A metadata read during that encode returned in under one second.

### M6 — S3-compatible storage

- The S3 driver signs multipart part URLs and download URLs. The AWS SDK is optional and is loaded only when the driver is selected.
- Tests upload through the browser client straight to an in-process path-style emulator. The secret is absent from the session JSON and the PUT URL. The downloaded bytes match the PNG.
- Filesystem uploads still complete in the same test file.
- `filevora init --profile local-s3` writes a MinIO Compose file and does not start Docker. MinIO itself was not run.

### M7 — Postgres queue on PGlite

- Placeholder conversion, schema, claim with `FOR UPDATE SKIP LOCKED`, and idempotent variant insert.
- Two in-process claimers against one PGlite database take one job. Two publishers leave one variant row. Both see the same S3 object.
- This did not start a networked Postgres server, and `createFiles` still opens SQLite.

### M8 — PDF and tabular fixtures

- A fixture PDF with a `Tj` string returns `Hello Filevora`. A page with no text returns `OCR_NOT_CONFIGURED` and an empty string. An `/Encrypt` dictionary throws `PDF_ENCRYPTED`.
- CSV and XLSX normalization return accepted and rejected row counts. Invalid values are masked as `***`.
- This extractor is not a general PDF renderer and does not write page images.

### M9 — Retention

- Dry-run reports an old file and leaves it readable. A pin removes it from the eligible set.
- A real sweep with a zero grace period deletes the bytes.
- A file with no touch timestamp is not eligible for inactivity deletion.

### M10 — Diagnostics and webhooks

- `explainError` redacts the report, keeps the original error code, and drops the suggestion if the explainer throws.
- Webhook HMAC signatures expire after five minutes. Production rejects loopback and private targets.
- A missing FFmpeg binary throws `FFMPEG_NOT_FOUND` with its catalog path. No live model API was called.

### M11 — Hardening notes

- Declared PNG bytes that are not a PNG fail before a file is stored.
- The 1×1 PNG fixture measured 46 ms in an isolated run and 81 ms in the full suite on darwin, Node v26.5.0. See `docs/benchmarks/baseline.md`.
- `npm pack --dry-run` listed 118 files for `filevora@0.1.0`. The package was not published.

### Follow-up — CI, previews, and release checks

- GitHub Actions installs FFmpeg and Poppler and starts Postgres 16 and MinIO. The workflow now splits typecheck, lint, knip, circular, build, and the Redis, S3, Postgres, and MySQL tests into separate jobs.
- Networked S3 runs when `FILEVORA_S3_ENDPOINT`, `FILEVORA_S3_BUCKET`, and the access keys are set. Networked Postgres runs when `FILEVORA_POSTGRES_URL` is set. On this machine both tests skipped: Docker was unavailable and `psql` was not installed. PGlite and the in-process S3 emulator remain the local proof. `createFiles` still opens SQLite.
- PDF normalize stores a PNG of page 1 when `pdftoppm` succeeds. Poppler 26.04.0 rendered the fixture at 200×200. A missing binary returns `preview.available: false` with `PROCESSOR_UNAVAILABLE` and still returns extracted text.
- Video posters are `image/webp`. FFmpeg encodes them only when `ffmpeg -encoders` lists libwebp. FFmpeg 8.1.2 on this machine does not, so Sharp encodes the poster. `doctor` check `ffmpeg-webp` warns and does not fail the report.
- `pnpm run ci` typechecks, runs ESLint and Prettier, runs knip, and runs madge. The pre-commit hook runs that script. Bare `pnpm ci` is reserved by pnpm and does not run the script.
- The full package suite on darwin, Node v26.5.0, reported 44 tests, 42 passed, 2 skipped, 0 failed. One run printed `benchmark_image_ms=88`. A later run printed `benchmark_image_ms=107`. See `docs/benchmarks/baseline.md`.
- After a clean `dist` rebuild, `npm pack --dry-run` listed 115 files, unpacked size 520.1 kB, shasum `a649bb820347927872a41f4875d58c5bcab7c8f5`. The tarball was deleted. The package was not published.
- No new error codes. Existing `docs/errors/*.md` still match the catalog.

### Vite library build

- `pnpm build` emits JavaScript with Vite 8 library mode, one ES module per source file, and writes `.d.ts` during that build. `tsc` typechecks and no longer emits JavaScript.
- `pnpm dev` watches the library build. `pnpm dev:client` serves the browser client at `http://127.0.0.1:5173`. That page is not published.
- Public imports are unchanged. The worker child is still `dist/worker/child.js`. The published client bundle still has no Node built-ins.

### Client progress and history

- Upload tasks report percent and bytes. `watchProcessing` follows video and audio jobs over SSE, with JSON polling as fallback. Image jobs emit one terminal event.
- `history()` is in memory for the page load and refetches short-lived delivery URLs. `pending()` lists resume-store sessions after a refresh.
- Host env vars are documented in `.env.example`. `uploadClientOptionsFromEnv` reads them in the host process.

### Lite and stored metadata

- `FILEVORA_METADATA_MODE=lite` is the default. It uses object storage and Redis and does not create a database file.
- `GET /files/:assetId` probes `{assetId}_{version}.{ext}`. `?detailed=true` includes dimensions. Responses include `asset` (`AssetInfo`).
- List, retention, and `filevora migrate` return `FEATURE_REQUIRES_STORED_MODE` in lite, with the env change, migrate command, and doctor check.
- Omitting `FILEVORA_DATABASE_URL` stays in lite. Setting it selects stored mode. `postgres://` and `postgresql://` use PostgreSQL, `mysql://` and `mariadb://` use MySQL or MariaDB, and `sqlite://` or a file path uses SQLite. An unknown scheme, or stored mode with no database, returns `INVALID_CONFIG` and names those three.
- `createFiles` and `npx filevora migrate` create only `filevora_assets` and `filevora_asset_versions`. Auto-migrate is on unless `FILEVORA_AUTO_MIGRATE=false`.
- `POST /files/batch` accepts up to 20 ids in lite.

### Init and doctor

- `filevora init` is flag-driven. It detects the framework and package manager, writes handler, client, and env files, and prints the migrate step. `--dry-run` writes nothing. Existing files need `--force`.
- `filevora doctor` checks mode, a storage round trip, Redis and BullMQ, stored-mode database migration, ffmpeg and ffprobe, the malware scanner, and webhook settings. Failed checks include a stable code and a fix. `health: true` exposes the report on `GET /health`.

### Capability manifest

- `docs/agents/capabilities.json` now includes a generated catalog of exports, HTTP routes, config and env settings, error codes, and the progress event. `pnpm manifest:check` fails when the committed file is stale.
- `filevora manifest --json` and `filevora/manifest` expose it. `filevora mcp` serves manifest lookup, config validation, and doctor over stdio without an extra dependency.

### Retention cleanup

- Delivery URLs update `last_accessed_at`. Stored mode keeps it on `filevora_assets`. Lite mode keeps it on the asset card and, when that timestamp is missing, uses creation time so files are not deleted early.
- `POST /retention/cleanup` and `filevora cleanup --dry-run` report expired assets and old orphans. A BullMQ job repeats at `FILES_CLEANUP_INTERVAL_MINUTES` when retention is enabled.

### Completion webhooks

- Optional `FILEVORA_WEBHOOK_URL` and `FILEVORA_WEBHOOK_SECRET`, or a per-request `webhook` object.
- Events are `upload.completed`, `processing.completed`, `processing.failed`, and `transform.completed`. The body is the progress event, signed with `X-Filevora-Timestamp` and `X-Filevora-Signature`.
- Delivery retries through BullMQ. Targets use the URL-import SSRF checks. Localhost requires `FILES_WEBHOOKS_ALLOW_LOOPBACK`.

### Test helpers

- `filevora/testing` exports `createTestFiles`, image, PDF, and video fixtures, `uploadBytes`, and `assertProgress`.
- `processing.mode: "sync"` finishes the job in the caller. It is available only when `env` is `test` and does not open Redis.

### Upload safety

- Optional malware scan after the original is stored and before encoding. No scanner skips the check. `FILEVORA_MALWARE_SCAN=clamav` uses ClamAV INSTREAM. Infected files return `MALWARE_DETECTED` and are quarantined.
- `FILEVORA_EXIF_STRIP` defaults to `gps` for image versions. `all` drops metadata and `none` keeps it.
- `FILEVORA_TYPE_MAX_BYTES` limits size by the sniffed type.

### Named presets

- Built-in presets: `web-optimized` (default; thumbnail, optimized, hd), `thumbnail`, `avatar`, `og-image`, `hero`, `social-square`, `video-480p`, `video-720p`, `video-1080p`, `video-preview`, and `poster`.
- Upload and URL import store the preset's versions next to `_original`. `POST /files/:assetId/transform` accepts `preset`. Single-output presets can be followed by `operations`. Unknown or incompatible names return `TRANSFORM_REJECTED` with `validPresets`.
- Custom presets are `presets` in config or `FILEVORA_PRESETS` JSON, validated like transform operations. See `docs/presets.md`.

### Packed install smoke

- GitHub Actions job `test-pack` installs the packed tarball in a fresh directory and checks the CLI, a lite filesystem upload, a stored SQLite upload, and a lite S3 upload.

### Config and client waits

- S3 environment variables are `FILES_S3_*`. `FILES_POSTGRES_SCHEMA` is created and used as the Postgres search path.
- `waitForProcessing` keeps polling while a URL import is still `uploading` with `processingState: "none"`.
- An unreachable `REDIS_URL` fails with `INVALID_CONFIG` instead of retrying without a limit.

### Init templates

- Generated handlers set `basePath: '/api/files'`, the same path as `filevora/upload-snippet.ts`. The Fastify plugin calls `reply.hijack()` before writing the raw response.

### Package entry points

- `filevora` runs the CLI. `filevora worker` polls BullMQ using `REDIS_URL` or `FILEVORA_CONFIG_PATH`. A missing Redis URL fails with `INVALID_CONFIG` instead of importing `redis-memory-server`.
- `exports` include `require` so Node 22.13+ can load the ESM entry points from CommonJS. The `node:sqlite` experimental warning is suppressed. The filter is a called function so the library build keeps it.

### S3 asset IO

- Presets, transforms, uploads, delivery, and retention read and write through the storage driver. Sharp and FFmpeg use a temporary file, then the bytes go back to S3.
- Lite cards use the same `.filevora/` keys in the bucket when storage is S3. A missing card stays private.
- The embedded worker config keeps `storage.s3`. `GET /health` and `filevora doctor` probe that bucket with a write, read, and delete.
- `test/s3-matrix.test.ts` runs those flows against MinIO in the `test-s3` job for lite and stored mode.

### Signed delivery

- Assets are `private` by default (`FILEVORA_DEFAULT_VISIBILITY`). `PUT /files/:assetId/visibility` changes it. A missing lite asset card stays private.
- `FILEVORA_SIGNING_SECRET` signs `/content` URLs. A comma-separated list rotates keys: the first signs, all of them verify. `signUrl` and `verifyDeliveryToken` are the SDK helpers.
- Private progress, webhook, and version URLs are signed. S3 originals are presigned. Public assets use `/public/:assetId/:version`.
- `POST /files/:assetId/revoke-urls` rotates `url_salt` (a column in stored mode, a field on the lite card). Expired, tampered, revoked, and IP-bound URLs return HTTP 403 with `DELIVERY_*` codes.
- Issuing a signed URL updates `last_accessed_at`. See `docs/access-control.md`.

### Transform an existing asset

- `POST /files/:assetId/transform` accepts one config object and returns `{ launched, jobId, assetId }` immediately. The job uses the BullMQ queue.
- `replace` defaults to true and keeps the asset id. `false` creates a new id. Lite mode finds `{assetId}_original.*`. Stored mode reads the metadata database.
- Operations: `image.resize`, `image.crop`, `video.resize`, `video.crop`, `video.trim`, `pdf.removePages`. Invalid configs return `TRANSFORM_REJECTED` with `field`, `reason`, `detectedType`, and `validOperations`.
- Progress events for upload, URL download, and transforms share `phase`, `percentage`, `etaMs`, and `terminal`. The terminal success event adds `versions` with signed URLs. Older fields `fileId`, `state`, `quiet`, and `terminal` stay.

### Import from a URL

- `POST /assets/from-url` and `createUploadClient().fromUrl(url)` return `assetId` before the download finishes.
- The SDK streams the response, sniffs the bytes, stores `{assetId}_original.{ext}`, and queues the same encoding jobs in lite and stored mode.
- Progress uses `state: "downloading"` and then the processing states. Rejected URLs use `REMOTE_URL_SCHEME`, `REMOTE_URL_CREDENTIALS`, `REMOTE_URL_PORT`, `REMOTE_URL_HOST`, `REMOTE_URL_BLOCKED`, `REMOTE_URL_REDIRECT`, and `REMOTE_URL_TIMEOUT`.

### BullMQ processing queue

- Encoding jobs go to Redis through BullMQ. `REDIS_URL` is the queue. Asset ids and version metadata stay in SQLite (`FILES_SQLITE_PATH`).
- Object keys are `{tenantHash}/{assetId}_{version}.{ext}`.
- `GET /assets` lists asset ids for the authenticated tenant.
- Several `filevora worker` processes can share one `REDIS_URL`. `processing.concurrency` is how many jobs one process runs at once.
