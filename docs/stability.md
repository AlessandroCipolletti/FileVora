# Stability Policy

This document defines Filevora's public API boundary, semantic versioning rules, deprecation policy, database migration guarantees, Node.js support floor, and audited safe defaults for `1.x` releases. See [ADR 0032](../adr/0032-stability-policy.md).

## Public API covered by semver

The following surfaces are covered by semantic versioning starting at `1.0.0`:

- **Package exports and TypeScript types**: all subpaths listed in `package.json` `exports` (`filevora/server`, `filevora/client`, `filevora/http`, `filevora/next`, `filevora/express`, `filevora/fastify`, `filevora/hono`, `filevora/react`, `filevora/worker`, `filevora/types`, `filevora/testing`, and `filevora/manifest`) and their exported runtime symbols and TypeScript types. The experimental `filevora/mcp` subpath is excluded (see "Not public" below).
- **HTTP routes, methods, request shapes, and response shapes**: every route in `HTTP_ROUTES` and `schemas/openapi.json` (see [docs/reference/rest-api.md](reference/rest-api.md)).
- **Error codes and HTTP statuses**: `FileSdkError.code` values and their mapped HTTP status codes (see [docs/reference/errors.md](reference/errors.md)).
- **Progress event and webhook contracts (`schemaVersion: 1`)**: `ProgressEvent` (SSE and JSON polling on `GET /files/:fileId/progress`) and `WebhookBody` envelopes, including `schemaVersion: 1`, `eventId`, `event`, `timestamp`, and HMAC signature headers (`X-Filevora-Signature`, `X-Filevora-Timestamp`, `X-Filevora-Event`). See `schemas/progress-event.schema.json`, `schemas/webhook-body.schema.json`, [docs/reference/events.md](reference/events.md), and [ADR 0031](../adr/0031-versioned-events-and-webhooks.md).
- **Environment variable names and configuration options**: `FILEVORA_*` variables, `REDIS_URL`, and `FilesOptions` (see `schemas/config.schema.json` and [docs/configuration.md](configuration.md)).
- **CLI commands, flags, and `--json` output schemas**: all commands in `CLI_COMMANDS`, their documented flags, exit codes, and `--json` payloads (see `schemas/cli-output.schema.json` and [docs/reference/cli.md](reference/cli.md)).
- **MCP server (`mcpServer`, [ADR 0038](../adr/0038-mcp-server.md))**: the `filevora mcp` stdio transport (MCP over newline-delimited JSON-RPC, dual-era protocol negotiation), the diagnostic tools `manifest_lookup`, `validate_config`, `doctor`, `validate_list_query`, and `descriptions_status` (their names, their listing on stdio, their arguments `manifest_lookup.section` and `validate_list_query.query` with none for the other three, and the required fields of their results: `manifest_lookup` `{ section, value }`, `validate_config` `{ ok }` with `config` or `error`, `validate_list_query` `{ endpoint, descriptions, query }`, `descriptions_status` `{ ready }`, `doctor` the redacted `filevora doctor --json` report; titles, descriptions, annotations, and optional result fields are not covered), the identity rule (MCP tools never accept `tenantId`, `ownerId` as identity, or `env`; the identity comes from the server's configuration (`filevora mcp --tenant`, `--principal`, `--owner`, or `FILEVORA_MCP_TENANT` / `FILEVORA_MCP_PRINCIPAL` / `FILEVORA_MCP_OWNER`) on stdio, or from the host `authenticate` callback over HTTP), and the error code `MCP_IDENTITY_REQUIRED`. The MCP data tools and the rest of the MCP configuration surface are experimental (`mcpDataTools`, below).
- **Manifest schema**: `docs/agents/capabilities.json` and `schemas/capabilities.schema.json`.
- **Database schema as created by `filevora migrate`**: all 12 tables listed in [docs/configuration.md](configuration.md#feature-notes): `filevora_assets`, `filevora_asset_versions`, `filevora_asset_tags`, `filevora_asset_favorites`, `filevora_asset_embeddings`, `filevora_contents`, `filevora_content_versions`, `filevora_jobs`, `filevora_events`, `filevora_folders`, `filevora_bulk_runs`, and `filevora_archives`, and their documented columns. `filevora_assets.parent_id`, `filevora_assets.display_name`, and `filevora_assets.focus_json` are part of that contract ([ADR 0042](../adr/0042-folders.md), [ADR 0044](../adr/0044-smart-crop.md)).

## Not public

The following surfaces are **not** covered by semver and may change in any minor or patch release:

- **Internal modules**: any file under `dist/` or `src/` not exposed through `package.json` `exports`.
- **Table internals beyond the migration contract**: internal index names, query plans, or undocumented internal storage details.
- **Log text**: human-readable log messages, diagnostic prose, and non-JSON CLI formatting.
- **`filevora/mcp` (experimental, ADR 0038)**: the MCP-over-HTTP subpath (`createFilesMcpHandler`, `MCP_TOOL_NAMES`, and its types) and `createNextMcpHandlers` in `filevora/next` may change in minor releases until the MCP data tools (`mcpDataTools`) are promoted to `tested`.
- **`experimental` features**: any feature marked `experimental` in `docs/agents/capabilities.json` (currently `semanticSearch`, `aiDiagnostics`, `hlsOutput`, `observability`, and `mcpDataTools`; see [ADR 0030](../adr/0030-experimental-features.md)). Experimental features are shipped and tested, but their APIs, schemas, and defaults may change in minor releases until promoted to `tested`.
  - **MCP data tools (`mcpDataTools`, experimental, [ADR 0038](../adr/0038-mcp-server.md))**: the MCP data tools, their names, input and output schemas, and annotations (`catalog.mcp.tools` in the manifest and [docs/mcp.md](mcp.md)); the resources and their URIs; `filevora/mcp` and `createNextMcpHandlers`; the scopes `read`, `write`, `delivery`; the limits, including the Redis key layout under `filevora:mcp:` and the `RATE_LIMITED` details; the `mcp.*` options and `FILEVORA_MCP_*` variables other than the stable identity settings `mcp.tenant`, `mcp.principal`, `mcp.owner` (`FILEVORA_MCP_TENANT`, `FILEVORA_MCP_PRINCIPAL`, `FILEVORA_MCP_OWNER`); the `filevora mcp --authorize` module contract; the MCP span and metric names; and the doctor checks `mcp-sdk`, `mcp-identity`, `mcp-scopes`, `mcp-delivery`, `mcp-upload-root` with their codes `DOCTOR_MCP_SDK`, `DOCTOR_MCP_SCOPES`, `DOCTOR_MCP_DELIVERY_BASE_URL`, `DOCTOR_MCP_SIGNING_SECRET`, `DOCTOR_MCP_UPLOAD_ROOT`. Promotion criteria are in ADR 0038 (D20).
  - **Observability (`observability`, experimental, [ADR 0037](../adr/0037-observability-opentelemetry.md))**: the `telemetry.*` options and `FILEVORA_OTEL_*` / `FILEVORA_TELEMETRY_SETUP` variables, `filevora worker --telemetry-setup`, every span name, span event, metric name, unit, and attribute Filevora emits (`catalog.telemetry` in the manifest and [docs/reference/telemetry.md](reference/telemetry.md)), the top-level `telemetry` field in BullMQ job data, `captureTelemetry()` and its types (`CapturedTelemetry`, `CapturedSpan`, `CapturedMetric`, `CapturedMetricPoint`, `CaptureTelemetryOptions`, including `resolveFrom` and `global`) in `filevora/testing`, the `filevora/server` types `TelemetryOptions`, `TelemetryTracerProvider`, and `TelemetryMeterProvider`, and the doctor checks `otel-api`, `otel-providers`, `otel-privacy`, `otel-worker-setup` with their codes `DOCTOR_OTEL_API`, `DOCTOR_OTEL_PROVIDERS`, `DOCTOR_OTEL_WORKER_SETUP`, `DOCTOR_OTEL_SETUP_MODULE`, `DOCTOR_OTEL_DOUBLE_SETUP`. After promotion, renaming or removing a span name, metric name, unit, or attribute is a breaking change.

## Semantic versioning rules

- **Patch (`1.0.x`)**: bug fixes, security fixes, documentation updates, internal refactors, and dependency updates that preserve public behavior and types.
- **Minor (`1.x.0`)**: backwards-compatible additions, including new package exports or optional config options, new HTTP routes or optional request/response fields, new optional properties on `ProgressEvent` or `WebhookBody` (consumers must ignore unknown properties and unknown webhook event types), new job types (`JobSummary.type` and `job.failed` `jobType` are open strings; consumers need a default branch, see [docs/jobs.md](jobs.md#unknown-job-types)), new CLI commands or flags, additive database migrations, and new deprecations.
- **Major (`2.0.0+`)**: breaking changes, including removing or renaming public exports, types, routes, fields, env vars, or CLI flags; changing existing error codes or HTTP status codes; changing `schemaVersion` or the webhook signature scheme; removing deprecated items; non-additive database schema changes; or raising the minimum Node.js version.

## 1.x deprecation policy

- Deprecated APIs, configuration options, environment variables, and routes continue working for **at least one minor release** (`>= 1` minor).
- `filevora doctor` warns when deprecated configuration or environment variables are in use.
- Deprecated items are removed only in the next **major** release (`2.0.0+`).

## Recorded exceptions

The rules above have no general exception. A deviation approved by the maintainer is recorded here and in an ADR; it does not change the rules.

- **1.6.0 — MCP tool identity (security).** The `tenantId` and `env` arguments of the `filevora mcp` tools were removed without a deprecation window, data tools now require a server-configured identity (`MCP_IDENTITY_REQUIRED` otherwise), `retry_job` needs the `write` scope, `list_files`/`describe_file` run the real operations (the old meanings are `validate_list_query` and `descriptions_status`), `validate_config` and `doctor` take no arguments and redact secrets, the 1.5.0 data tools answer a fixed text summary with the data in `structuredContent` and move into the experimental `mcpDataTools`, and unknown `filevora mcp` flags are refused. This one-time exception was approved by the maintainer because the old behaviour let the model choose the tenant and the configuration. The release stays a minor. See [ADR 0038](../adr/0038-mcp-server.md#security-exception-to-the-stability-policy), the [migration guide](mcp.md#migrating-from-15), and the 1.6.0 CHANGELOG.

## Database migrations

- Migrations are **forward-only** (no down migrations).
- Minor releases (`1.x`) only introduce **additive** schema changes so rolling upgrades do not break running workers or HTTP servers.
- `filevora migrate` is **idempotent** and safe to rerun.
- `filevora migrate` always migrates; `FILEVORA_AUTO_MIGRATE=false` only turns off the implicit migration at startup. A host that keeps auto-migrate off can deploy a minor before running `filevora migrate`: existing features keep reading the previous schema, and only a feature that writes a new column fails with `INVALID_CONFIG` until the migration runs (1.4.0: `filevora_asset_versions.metadata_json`, needed by HLS output).

## Node.js support

- Current minimum floor: **Node `>=22.13`** (ESM, with `node:sqlite` support).
- Raising the minimum Node.js version is a **major** release.

## Audited safe defaults

Every default in Filevora is non-destructive and privacy-preserving by default (see [ADR 0029](../adr/0029-safe-defaults-1.0.md)):

| Setting | Env var | Default | Safety rationale |
| --- | --- | --- | --- |
| `transform.replace` | — | `false` | Transforms preserve the source file and create a new `fileId`; overwriting in place requires explicit `replace: true`. |
| `defaults.visibility` | `FILEVORA_DEFAULT_VISIBILITY` | `'private'` | New files are private by default and require signed delivery or authorized access. |
| `defaults.allowPublicFiles` | `FILEVORA_ALLOW_PUBLIC_FILES` | `false` | Public visibility is rejected unless explicitly enabled by the host. |
| `defaults.folders` | `FILEVORA_FOLDERS` | `false` | Folder routes and parent assignment stay off until the host opts in. Existing files stay at the root ([ADR 0042](../adr/0042-folders.md)). |
| `defaults.preserveOriginal` | `FILEVORA_KEEP_ORIGINAL` | `true` | Original uploaded bytes are preserved alongside derived versions. |
| `retention.enabled` | `FILEVORA_RETENTION_ENABLED` | `false` | Automatic deletion is off until explicitly configured with a max age or inactivity TTL. |
| `retention.gracePeriodDays` | `FILEVORA_RETENTION_GRACE_DAYS` | `7` | Retention candidates move to restorable trash for 7 days before auto-purge (`trashReason=retention`); `0` still purges immediately ([ADR 0033](../adr/0033-trash-and-restore.md)). |
| `retention.keepOriginal` | — | `true` | Retention keeps `_original` unless opted out. |
| `trash.enabled` | `FILEVORA_TRASH_ENABLED` | `false` | `DELETE` stays permanent until the host opts into soft-trash; explicit trash APIs still work when the request omits `policy.trashEnabled` ([ADR 0033](../adr/0033-trash-and-restore.md), [ADR 0043](../adr/0043-per-request-trash-policy.md)). |
| `trash.retentionDays` | `FILEVORA_TRASH_RETENTION_DAYS` | `30` | User-trashed files are auto-purged after 30 days (range 1–3650) ([ADR 0033](../adr/0033-trash-and-restore.md)). |
| `dedup.mode` | `FILEVORA_DEDUP_MODE` | `off` | No content sharing until the host sets `share` or `return-existing`; `off` resolves uploads to `store` ([ADR 0039](../adr/0039-content-dedup.md)). |
| `dedup.scope` | `FILEVORA_DEDUP_SCOPE` | `owner` | Dedup lookup stays within the uploader's files unless the host opts into `tenant`. |
| `dedup.instantUpload` | `FILEVORA_DEDUP_INSTANT_UPLOAD` | `false` | Skipping upload bytes requires an explicit opt-in; matches same owner only ([ADR 0039](../adr/0039-content-dedup.md)). |
| `dedup.discloseToUploader` | `FILEVORA_DEDUP_DISCLOSE` | `false` | Cross-owner dedup responses omit another file's id unless disclosure is enabled and the caller may `file.read` that file. |
| `dedup.reuseDescriptions` | `FILEVORA_DEDUP_REUSE_DESCRIPTIONS` | `true` | Reuse copied description rows on `share` when model and settings match; `false` forces regeneration. |
| `bulk.maxSyncItems` | `FILEVORA_BULK_MAX_SYNC_ITEMS` | `100` | Small bulk selections stay on the request thread until the host raises the sync cap (max 500) ([ADR 0040](../adr/0040-bulk-operations-and-zip-archives.md)). |
| `bulk.maxItems` | `FILEVORA_BULK_MAX_ITEMS` | `10000` | Hard cap on bulk selection size; larger lists are refused. |
| `bulk.concurrency` | `FILEVORA_BULK_CONCURRENCY` | `8` | Bounded parallelism for storage-touching bulk work. |
| `archive.maxFiles` | `FILEVORA_ARCHIVE_MAX_FILES` | `1000` | ZIP mint refuses more files per archive unless the host raises the limit. |
| `archive.maxBytes` | `FILEVORA_ARCHIVE_MAX_BYTES` | `10737418240` | ZIP mint refuses archives above 10 GiB total unless raised. |
| `archive.maxConcurrentPerTenant` | `FILEVORA_ARCHIVE_MAX_CONCURRENT` | `2` | Limits simultaneous archive streams per tenant (Redis counter). |
| `archive.urlTtlSeconds` | `FILEVORA_ARCHIVE_URL_TTL_SECONDS` | `900` | Short-lived signed archive URLs (max 86400). |
| `archive.preparedTtlHours` | `FILEVORA_ARCHIVE_PREPARED_TTL_HOURS` | `24` | Prepared-mode object lifetime before cleanup. |
| `placeholders.enabled` | `FILEVORA_PLACEHOLDERS_ENABLED` | `true` | Cheap derived previews on authorized metadata only; disable with `false` or keep colors with `formats: []` ([ADR 0041](../adr/0041-image-video-placeholders.md)). |
| `smartCrop.enabled` | `FILEVORA_SMART_CROP_ENABLED` | `false` | Smart crop stays off until the host opts in. Twins are written only after `filevora migrate` ([ADR 0044](../adr/0044-smart-crop.md)). |
| `smartCrop.ratioSet` | `FILEVORA_SMART_CROP_RATIO_SET` | `16:9` | The other set is `4:3`. An unknown value is `INVALID_CONFIG`. |
| `smartCrop.minTrim` | `FILEVORA_SMART_CROP_MIN_TRIM` | `0.25` | Zoom when the source ratio already matches. Range 0 to 0.6. The measured run left this value ([docs/benchmarks/smart-crop.md](benchmarks/smart-crop.md)). |
| `smartCrop.detector` | `FILEVORA_SMART_CROP_DETECTOR` | `smartcrop,attention` | Local chain. `attention` is appended when missing. No network call. |
| `smartCrop.versions` | `FILEVORA_SMART_CROP_VERSIONS` | `media-library=HD,SD;web-optimized=hd,thumbnail` | Unset uses these counterparts. `STD` and `optimized` get twins only when listed. A name that already ends in `-smart` is `INVALID_CONFIG`. |
| `smartCrop.useDescriptions` | `FILEVORA_SMART_CROP_USE_DESCRIPTIONS` | `false` | A subject box is parsed from a description the host already requested. No extra Gemini request, and no automatic re-crop. |
| `placeholders.formats` | `FILEVORA_PLACEHOLDER_FORMATS` | `thumbhash` | ThumbHash by default; BlurHash is opt-in. Empty list skips hashes but keeps dominant color when enabled. |
| `placeholders.dominantColor` | `FILEVORA_PLACEHOLDER_DOMINANT_COLOR` | `true` | Dominant `#rrggbb`, `isDark`, and `textColor` from the oriented downscale. |
| `placeholders.palette` | `FILEVORA_PLACEHOLDER_PALETTE` | `false` | Optional median-cut palette (up to five colors). |
| `placeholders.pdf` | `FILEVORA_PLACEHOLDER_PDF` | `existing` | PDF placeholders only when page 1 is already rendered unless the host opts into `render`. |
| `placeholders.inlineMaxBytes` | `FILEVORA_PLACEHOLDER_INLINE_MAX_BYTES` | `5242880` | Inline placeholder at upload verification under this size; `0` always uses the worker. |
| `usage.cacheTtlSeconds` | `FILEVORA_USAGE_CACHE_TTL_SECONDS` | `30` | Short Redis cache for `GET /usage` under `filevora:usage:`; `0` disables. Quota enforcement never reads this cache ([ADR 0034](../adr/0034-tenant-usage-and-quotas.md)). |
| `jobs.historyDays` | `FILEVORA_JOB_HISTORY_DAYS` | `30` | Prunes finished `filevora_jobs` rows after this many days ([ADR 0035](../adr/0035-jobs-and-event-log.md)). |
| `jobs.failedRetentionDays` | `FILEVORA_JOB_FAILED_RETENTION_DAYS` | `7` | Removes failed jobs from BullMQ after this many days; the DB keeps history ([ADR 0035](../adr/0035-jobs-and-event-log.md)). |
| `events.retentionDays` | `FILEVORA_EVENTS_RETENTION_DAYS` | `7` | Prunes `filevora_events` rows; cursors older than this return `EVENTS_CURSOR_EXPIRED` ([ADR 0035](../adr/0035-jobs-and-event-log.md)). |
| `events.maxWaitSeconds` | `FILEVORA_EVENTS_MAX_WAIT_SECONDS` | `30` | Upper bound for long-polling `GET /events` ([ADR 0035](../adr/0035-jobs-and-event-log.md)). |
| `hls.segmentDelivery` (experimental) | `FILEVORA_HLS_SEGMENT_DELIVERY` | `'redirect'` | HLS segment bytes are served by S3 through 300 s presigned URLs; the SDK never proxies video bytes unless the host opts into `'proxy'`. |
| `hls.urlTtlSeconds` (experimental) | `FILEVORA_HLS_URL_TTL_SECONDS` | `14400` | Tokenized HLS playlist URLs expire after 4 hours, capped at 86400 s. |
| `telemetry.enabled` (experimental) | `FILEVORA_OTEL_ENABLED` | `true` | A no-op unless the host installs `@opentelemetry/api` and registers an SDK; Filevora never registers providers or exporters ([ADR 0037](../adr/0037-observability-opentelemetry.md)). |
| `telemetry.recordIds` (experimental) | `FILEVORA_OTEL_RECORD_IDS` | `true` | File, job, and event ids on spans only, never on metrics; never tokens, keys, or filenames. |
| `telemetry.recordTenant` (experimental) | `FILEVORA_OTEL_RECORD_TENANT` | `false` | Tenant ids can be customer names; they reach spans only after an explicit opt-in. |
| `telemetry.metricTenantAttribute` (experimental) | `FILEVORA_OTEL_METRIC_TENANT_ATTRIBUTE` | `false` | No per-tenant metric series (cardinality and cost) without an explicit opt-in. |
| `telemetry.segmentSpans` (experimental) | `FILEVORA_OTEL_SEGMENT_SPANS` | `false` | No span per HLS segment request; segments are only counted in metrics. |
| `telemetry.propagateWebhooks` (experimental) | `FILEVORA_OTEL_PROPAGATE_WEBHOOKS` | `false` | Webhook receivers get no trace ids unless the host opts in. |
| `mcp.scopes` (experimental) | `FILEVORA_MCP_SCOPES` | `'read'` | MCP registers read tools only; write and delivery tools need an explicit grant. |
| `mcp.tenant` | `FILEVORA_MCP_TENANT` | unset | Without a server-configured tenant only diagnostic tools work over stdio; data tools return `MCP_IDENTITY_REQUIRED`. Tools never take a tenant from the model. |
| `mcp.limitsOnRedisError` (experimental) | `FILEVORA_MCP_LIMITS_ON_REDIS_ERROR` | `'allow'` | MCP HTTP limits fail open while Redis is down; every call is still authenticated, authorized, and scoped. `deny` fails closed. |
| `mcp.allowedOrigins` (experimental) | `FILEVORA_MCP_ALLOWED_ORIGINS` | unset | The MCP HTTP handler accepts same-origin browser requests only unless origins are listed. |
| `mcp.uploadRoot` (experimental) | `FILEVORA_MCP_UPLOAD_ROOT` | unset | Local-file upload over stdio MCP is disabled until a root directory is configured. |
| `mcp.maxUrlTtlSeconds` (experimental) | `FILEVORA_MCP_MAX_URL_TTL_SECONDS` | `900` | Delivery URLs minted through MCP expire within 15 minutes unless the host raises the cap (max 86400 s). |
| `mcp.rateLimitPerMinute` (experimental) | `FILEVORA_MCP_RATE_LIMIT_PER_MINUTE` | `120` | Bounds a runaway agent: 120 tool calls and resource reads per principal per minute. |
| `mcp.maxConcurrentOperations` (experimental) | `FILEVORA_MCP_MAX_CONCURRENT_OPERATIONS` | `2` | At most two long MCP operations (URL import, reprocess, description, local upload, any `wait: true`) run per principal at once. |
| `mcp.maxResults` (experimental) | `FILEVORA_MCP_MAX_RESULTS` | `50` | Caps every MCP page size and semantic-search total, so one call cannot pull a whole tenant. |
| `mcp.maxTextBytes` (experimental) | `FILEVORA_MCP_MAX_TEXT_BYTES` | `65536` | Text bodies read through MCP resources and text files created through MCP are capped at 64 KiB. |
| `mcp.maxUploadBytes` (experimental) | `FILEVORA_MCP_MAX_UPLOAD_BYTES` | `104857600` | `upload_local_file` reads at most 100 MiB per file, never more than `defaults.maxFileBytes`. |
| `createFilesMcpHandler` `scopes` (HTTP, experimental) | — | `['read']` | The MCP HTTP handler registers read tools only unless the host grants more per principal. |
| `createFilesMcpHandler` `allowedHosts` (HTTP, experimental) | — | loopback + configured hostnames | Requests with any other `Host` header get `403` (DNS-rebinding protection). |
| `allowRetentionCleanup` (HTTP) | — | `false` | `POST /retention/cleanup` returns `403 FORBIDDEN` unless the host opts in on `createFilesHandler`. |
| `safety.exif` | `FILEVORA_EXIF_STRIP` | `'gps'` | Strips GPS location metadata from image versions by default. |
| `remote.allowPrivate` | `FILEVORA_REMOTE_ALLOW_PRIVATE` | `false` | Blocks private, loopback, and cloud metadata IPs on `POST /files/from-url` (SSRF protection). |
| `webhooks.allowLoopback` | `FILEVORA_WEBHOOKS_ALLOW_LOOPBACK` | `false` in production (`true` in dev/test) | Blocks loopback webhook targets in production unless explicitly enabled. |
| `descriptions.enabled` | `FILEVORA_DESCRIBE_FILES` | `false` | No file content is sent to Google Gemini without explicit opt-in. |
| `diagnostics.aiEnabled` | `FILEVORA_DIAGNOSTICS_AI_ENABLED` | `false` | No diagnostic data is sent to an external AI provider without opt-in. |
| `diagnostics.aiRedact` | `FILEVORA_DIAGNOSTICS_AI_REDACT` | `true` | Redacts secrets and connection strings before any diagnostic export. |
| `strict` | `FILEVORA_CONFIG_STRICT` | `true` | Rejects unknown or unsafe configuration rather than silently ignoring it. |
| `singleHostAcknowledged` | `FILEVORA_SINGLE_HOST_ACK` | `false` | Blocks SQLite metadata in production unless single-host deployment is explicitly acknowledged. |
