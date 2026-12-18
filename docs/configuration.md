# Configuration

Precedence is explicit options (`FilesOptions`), then `FILEVORA_*` environment variables (plus `REDIS_URL`), then defaults. Filevora does not load `.env` files. Unknown keys in `FilesOptions` fail immediately with `INVALID_CONFIG` (`.strict()` Zod validation). `filevora doctor` warns on unknown `FILEVORA_*` or legacy environment variables and suggests the closest valid name.

See `.env.example` for a starter template. Secrets stay in the host environment. `redactConfig` is what logs and `filevora config validate --json` print.

## Production rules

- Filevora is a self-hosted SDK with no hosted provider, account, or billing.
- `FILEVORA_DATABASE_URL`, `REDIS_URL`, and `FILEVORA_S3_BUCKET` are required.
- SQLite metadata in production requires `singleHostAcknowledged: true` or `FILEVORA_SINGLE_HOST_ACK=true`. Object bytes stay in S3.
- `processing.mode: "worker"` with `spawn: "on-demand"` is rejected when the runtime is serverless or edge.
- `processing.mode: "distributed"` requires PostgreSQL or MySQL/MariaDB and does not auto-spawn a worker (`processing.spawn: "never"`). Deploy `filevora worker` separately.
- `processing.mode: "sync"` is test-only (`env: "test"`). Prefer `filevora/testing`.
- `visibility: "public"` requires `defaults.allowPublicFiles` or `FILEVORA_ALLOW_PUBLIC_FILES=true`.
- S3 part size (`upload.chunkBytes` / `storage.s3.partSizeBytes`) must be at least 5 MiB in production.

## Environment variable to `FilesOptions` mapping

Every server configuration environment variable maps 1:1 to a `FilesOptions` path:

<!-- env-table:start -->
| Environment variable | `FilesOptions` path | Default | Stability |
| --- | --- | --- | --- |
| `FILEVORA_ENV` | `env` | `development` | `stable` |
| `FILEVORA_RUNTIME` | `runtime` | `long-running` | `stable` |
| `FILEVORA_SINGLE_HOST_ACK` | `singleHostAcknowledged` | `false` | `stable` |
| `FILEVORA_CONFIG_STRICT` | `strict` | `true` | `stable` |
| `FILEVORA_PUBLIC_BASE_URL` | `publicBaseUrl` | — | `stable` |
| `FILEVORA_SIGNING_SECRET` | `signingSecrets` | — | `stable` |
| `FILEVORA_DATABASE_URL` | `database.url` | — | `stable` |
| `FILEVORA_DATABASE_SCHEMA` | `database.schema` | `filevora` | `stable` |
| `FILEVORA_AUTO_MIGRATE` | `database.autoMigrate` | `true` | `stable` |
| `REDIS_URL` | `queue.redisUrl` | — | `stable` |
| `FILEVORA_JOB_MAX_ATTEMPTS` | `queue.maxAttempts` | `5` | `stable` |
| `FILEVORA_JOB_LEASE_SECONDS` | `queue.leaseSeconds` | `120` | `stable` |
| `FILEVORA_JOB_TIMEOUT_SECONDS` | `queue.timeoutSeconds` | `3600` | `stable` |
| `FILEVORA_JOB_BACKOFF_BASE_MS` | `queue.backoffBaseMs` | `1000` | `stable` |
| `FILEVORA_S3_ENDPOINT` | `storage.s3.endpoint` | — | `stable` |
| `FILEVORA_S3_REGION` | `storage.s3.region` | `us-east-1` | `stable` |
| `FILEVORA_S3_BUCKET` | `storage.s3.bucket` | — | `stable` |
| `FILEVORA_S3_ACCESS_KEY_ID` | `storage.s3.accessKeyId` | — | `stable` |
| `FILEVORA_S3_SECRET_ACCESS_KEY` | `storage.s3.secretAccessKey` | — | `stable` |
| `FILEVORA_S3_SESSION_TOKEN` | `storage.s3.sessionToken` | — | `stable` |
| `FILEVORA_S3_FORCE_PATH_STYLE` | `storage.s3.forcePathStyle` | `false` | `stable` |
| `FILEVORA_S3_MULTIPART_THRESHOLD_BYTES` | `storage.s3.multipartThresholdBytes` | `16777216` | `stable` |
| `FILEVORA_S3_PART_SIZE_BYTES` | `storage.s3.partSizeBytes` | `8388608` | `stable` |
| `FILEVORA_S3_SIGNED_URL_TTL_SECONDS` | `storage.s3.signedUrlTtlSeconds` | `900` | `stable` |
| `FILEVORA_S3_UPLOAD_GRANT_TTL_SECONDS` | `storage.s3.uploadGrantTtlSeconds` | `900` | `stable` |
| `FILEVORA_PROCESSING_MODE` | `processing.mode` | `worker` | `stable` |
| `FILEVORA_WORKER_AUTOSPAWN` | `processing.spawn` | `true` | `stable` |
| `FILEVORA_WORKER_CONCURRENCY` | `processing.concurrency` | `2` | `stable` |
| `FILEVORA_WORKER_TEMP_DIR` | `processing.tempDir` | — | `stable` |
| `FILEVORA_WORKER_TEMP_MAX_BYTES` | `processing.tempMaxBytes` | `2147483648` | `stable` |
| `FILEVORA_WORKER_SHUTDOWN_GRACE_MS` | `processing.shutdownGraceMs` | `15000` | `stable` |
| `FILEVORA_FFMPEG_PATH` | `processing.ffmpegPath` | `ffmpeg` | `stable` |
| `FILEVORA_FFPROBE_PATH` | `processing.ffprobePath` | `ffprobe` | `stable` |
| `FILEVORA_VIDEO_MAX_DURATION_SECONDS` | `processing.videoMaxDurationSeconds` | `600` | `stable` |
| `FILEVORA_VIDEO_MAX_OUTPUT_HEIGHT` | `processing.videoMaxOutputHeight` | `1080` | `stable` |
| `FILEVORA_IMAGE_MAX_PIXELS` | `processing.imageMaxPixels` | `40000000` | `stable` |
| `FILEVORA_UPLOAD_CHUNK_BYTES` | `upload.chunkBytes` | `8388608` | `stable` |
| `FILEVORA_UPLOAD_TTL_SECONDS` | `upload.ttlSeconds` | `86400` | `stable` |
| `FILEVORA_DELIVERY_URL_TTL_SECONDS` | `delivery.urlTtlSeconds` | `900` | `stable` |
| `FILEVORA_ACCESS_LOGGING_ENABLED` | `delivery.accessLoggingEnabled` | `false` | `stable` |
| `FILEVORA_DELIVERY_URL_CACHE_ENABLED` | `delivery.cacheEnabled` | `true` | `stable` |
| `FILEVORA_DELIVERY_URL_CACHE_TTL_SECONDS` | `delivery.cacheTtlSeconds` | `300` | `stable` |
| `FILEVORA_RETENTION_ENABLED` | `retention.enabled` | `false` | `stable` |
| `FILEVORA_RETENTION_MAX_AGE_DAYS` | `retention.maxAgeDays` | — | `stable` |
| `FILEVORA_UNUSED_RETENTION_DAYS` | `retention.unusedAfterDays` | — | `stable` |
| `FILEVORA_INACTIVITY_EVIDENCE` | `retention.inactivityEvidence` | `application-touch` | `stable` |
| `FILEVORA_RETENTION_GRACE_DAYS` | `retention.gracePeriodDays` | `7` | `stable` |
| `FILEVORA_CLEANUP_INTERVAL_MINUTES` | `retention.cleanupIntervalMinutes` | `60` | `stable` |
| `FILEVORA_TRASH_ENABLED` | `trash.enabled` | `false` | `stable` |
| `FILEVORA_TRASH_RETENTION_DAYS` | `trash.retentionDays` | `30` | `stable` |
| `FILEVORA_DEDUP_MODE` | `dedup.mode` | `off` | `stable` |
| `FILEVORA_DEDUP_SCOPE` | `dedup.scope` | `owner` | `stable` |
| `FILEVORA_DEDUP_INSTANT_UPLOAD` | `dedup.instantUpload` | `false` | `stable` |
| `FILEVORA_DEDUP_DISCLOSE` | `dedup.discloseToUploader` | `false` | `stable` |
| `FILEVORA_DEDUP_REUSE_DESCRIPTIONS` | `dedup.reuseDescriptions` | `true` | `stable` |
| `FILEVORA_BULK_MAX_SYNC_ITEMS` | `bulk.maxSyncItems` | `100` | `stable` |
| `FILEVORA_BULK_MAX_ITEMS` | `bulk.maxItems` | `10000` | `stable` |
| `FILEVORA_BULK_CONCURRENCY` | `bulk.concurrency` | `8` | `stable` |
| `FILEVORA_ARCHIVE_MAX_FILES` | `archive.maxFiles` | `1000` | `stable` |
| `FILEVORA_ARCHIVE_MAX_BYTES` | `archive.maxBytes` | `10737418240` | `stable` |
| `FILEVORA_ARCHIVE_MAX_CONCURRENT` | `archive.maxConcurrentPerTenant` | `2` | `stable` |
| `FILEVORA_ARCHIVE_URL_TTL_SECONDS` | `archive.urlTtlSeconds` | `900` | `stable` |
| `FILEVORA_ARCHIVE_PREPARED_TTL_HOURS` | `archive.preparedTtlHours` | `24` | `stable` |
| `FILEVORA_PLACEHOLDERS_ENABLED` | `placeholders.enabled` | `true` | `stable` |
| `FILEVORA_PLACEHOLDER_FORMATS` | `placeholders.formats` | `thumbhash` | `stable` |
| `FILEVORA_PLACEHOLDER_DOMINANT_COLOR` | `placeholders.dominantColor` | `true` | `stable` |
| `FILEVORA_PLACEHOLDER_PALETTE` | `placeholders.palette` | `false` | `stable` |
| `FILEVORA_PLACEHOLDER_PDF` | `placeholders.pdf` | `existing` | `stable` |
| `FILEVORA_PLACEHOLDER_INLINE_MAX_BYTES` | `placeholders.inlineMaxBytes` | `5242880` | `stable` |
| `FILEVORA_SMART_CROP_ENABLED` | `smartCrop.enabled` | `false` | `stable` |
| `FILEVORA_SMART_CROP_RATIO_SET` | `smartCrop.ratioSet` | `16:9` | `stable` |
| `FILEVORA_SMART_CROP_MIN_TRIM` | `smartCrop.minTrim` | `0.25` | `stable` |
| `FILEVORA_SMART_CROP_DETECTOR` | `smartCrop.detector` | `smartcrop,attention` | `stable` |
| `FILEVORA_SMART_CROP_VERSIONS` | `smartCrop.versions` | `media-library=HD,SD;web-optimized=hd,thumbnail` | `stable` |
| `FILEVORA_SMART_CROP_USE_DESCRIPTIONS` | `smartCrop.useDescriptions` | `false` | `stable` |
| `FILEVORA_USAGE_CACHE_TTL_SECONDS` | `usage.cacheTtlSeconds` | `30` | `stable` |
| `FILEVORA_JOB_HISTORY_DAYS` | `jobs.historyDays` | `30` | `stable` |
| `FILEVORA_JOB_FAILED_RETENTION_DAYS` | `jobs.failedRetentionDays` | `7` | `stable` |
| `FILEVORA_EVENTS_RETENTION_DAYS` | `events.retentionDays` | `7` | `stable` |
| `FILEVORA_EVENTS_MAX_WAIT_SECONDS` | `events.maxWaitSeconds` | `30` | `stable` |
| `FILEVORA_DESCRIBE_FILES` | `descriptions.enabled` | `false` | `stable` |
| `FILEVORA_GEMINI_API_KEY` | `descriptions.apiKey` | — | `stable` |
| `FILEVORA_GEMINI_MODEL` | `descriptions.model` | `gemini-3.5-flash-lite` | `stable` |
| `FILEVORA_DESCRIBE_VIDEO_HEIGHT` | `descriptions.videoHeight` | `720` | `stable` |
| `FILEVORA_EMBEDDING_MODEL` | `search.embeddingModel` | `gemini-embedding-2` | `experimental` |
| `FILEVORA_EMBEDDING_DIMENSIONS` | `search.embeddingDimensions` | `768` | `experimental` |
| `FILEVORA_SEMANTIC_SEARCH_MIN_SCORE` | `search.minScore` | `0.65` | `experimental` |
| `FILEVORA_SEMANTIC_SEARCH_MAX_RESULTS` | `search.maxResults` | `100` | `experimental` |
| `FILEVORA_HLS_RENDITIONS` | `hls.defaultRenditions` | `360,480,720,1080` | `experimental` |
| `FILEVORA_HLS_SEGMENT_SECONDS` | `hls.segmentSeconds` | `6` | `experimental` |
| `FILEVORA_HLS_SEGMENT_DELIVERY` | `hls.segmentDelivery` | `redirect` | `experimental` |
| `FILEVORA_HLS_URL_TTL_SECONDS` | `hls.urlTtlSeconds` | `14400` | `experimental` |
| `FILEVORA_HLS_SEGMENT_URL_TTL_SECONDS` | `hls.segmentUrlTtlSeconds` | `300` | `experimental` |
| `FILEVORA_HLS_BITRATES` | `hls.bitrates` | `built-in` | `experimental` |
| `FILEVORA_OTEL_ENABLED` | `telemetry.enabled` | `true` | `experimental` |
| `FILEVORA_OTEL_RECORD_IDS` | `telemetry.recordIds` | `true` | `experimental` |
| `FILEVORA_OTEL_RECORD_TENANT` | `telemetry.recordTenant` | `false` | `experimental` |
| `FILEVORA_OTEL_METRIC_TENANT_ATTRIBUTE` | `telemetry.metricTenantAttribute` | `false` | `experimental` |
| `FILEVORA_OTEL_SEGMENT_SPANS` | `telemetry.segmentSpans` | `false` | `experimental` |
| `FILEVORA_OTEL_PROPAGATE_WEBHOOKS` | `telemetry.propagateWebhooks` | `false` | `experimental` |
| `FILEVORA_TELEMETRY_SETUP` | `telemetry.setupModule` | — | `experimental` |
| `FILEVORA_MCP_TENANT` | `mcp.tenant` | — | `stable` |
| `FILEVORA_MCP_PRINCIPAL` | `mcp.principal` | `mcp` | `stable` |
| `FILEVORA_MCP_OWNER` | `mcp.owner` | — | `stable` |
| `FILEVORA_MCP_SCOPES` | `mcp.scopes` | `read` | `experimental` |
| `FILEVORA_MCP_MAX_URL_TTL_SECONDS` | `mcp.maxUrlTtlSeconds` | `900` | `experimental` |
| `FILEVORA_MCP_ALLOWED_ORIGINS` | `mcp.allowedOrigins` | — | `experimental` |
| `FILEVORA_MCP_RATE_LIMIT_PER_MINUTE` | `mcp.rateLimitPerMinute` | `120` | `experimental` |
| `FILEVORA_MCP_LIMITS_ON_REDIS_ERROR` | `mcp.limitsOnRedisError` | `allow` | `experimental` |
| `FILEVORA_MCP_UPLOAD_ROOT` | `mcp.uploadRoot` | — | `experimental` |
| `FILEVORA_MCP_MAX_RESULTS` | `mcp.maxResults` | `50` | `experimental` |
| `FILEVORA_MCP_MAX_CONCURRENT_OPERATIONS` | `mcp.maxConcurrentOperations` | `2` | `experimental` |
| `FILEVORA_MCP_MAX_TEXT_BYTES` | `mcp.maxTextBytes` | `65536` | `experimental` |
| `FILEVORA_MCP_MAX_UPLOAD_BYTES` | `mcp.maxUploadBytes` | `104857600` | `experimental` |
| `FILEVORA_DIAGNOSTICS_AI_ENABLED` | `diagnostics.aiEnabled` | `false` | `experimental` |
| `FILEVORA_DIAGNOSTICS_AI_PROVIDER` | `diagnostics.aiProvider` | — | `experimental` |
| `FILEVORA_DIAGNOSTICS_AI_MODEL` | `diagnostics.aiModel` | — | `experimental` |
| `FILEVORA_DIAGNOSTICS_AI_MAX_COST_USD` | `diagnostics.aiMaxCostUsd` | `0` | `experimental` |
| `FILEVORA_DIAGNOSTICS_AI_REDACT` | `diagnostics.aiRedact` | `true` | `experimental` |
| `FILEVORA_EXIF_STRIP` | `safety.exif` | `gps` | `stable` |
| `FILEVORA_TYPE_MAX_BYTES` | `safety.typeMaxBytes` | — | `stable` |
| `FILEVORA_MALWARE_SCAN` | `safety.malwareScan` | `off` | `stable` |
| `FILEVORA_CLAMAV_HOST` | `safety.clamavHost` | `127.0.0.1` | `stable` |
| `FILEVORA_CLAMAV_PORT` | `safety.clamavPort` | `3310` | `stable` |
| `FILEVORA_REMOTE_MAX_BYTES` | `remote.maxBytes` | `104857600` | `stable` |
| `FILEVORA_REMOTE_CONNECT_TIMEOUT_MS` | `remote.connectTimeoutMs` | `10000` | `stable` |
| `FILEVORA_REMOTE_TIMEOUT_MS` | `remote.timeoutMs` | `120000` | `stable` |
| `FILEVORA_REMOTE_MAX_REDIRECTS` | `remote.maxRedirects` | `3` | `stable` |
| `FILEVORA_REMOTE_ALLOWED_PORTS` | `remote.allowedPorts` | `80,443` | `stable` |
| `FILEVORA_REMOTE_ALLOW_PRIVATE` | `remote.allowPrivate` | `false` | `stable` |
| `FILEVORA_REMOTE_HOST_ALLOW` | `remote.allowHosts` | — | `stable` |
| `FILEVORA_REMOTE_HOST_DENY` | `remote.denyHosts` | — | `stable` |
| `FILEVORA_WEBHOOKS_ALLOW_LOOPBACK` | `webhooks.allowLoopback` | `true` | `stable` |
| `FILEVORA_WEBHOOK_URL` | `webhooks.url` | — | `stable` |
| `FILEVORA_WEBHOOK_SECRET` | `webhooks.secret` | — | `stable` |
| `FILEVORA_DEFAULT_VISIBILITY` | `defaults.visibility` | `private` | `stable` |
| `FILEVORA_KEEP_ORIGINAL` | `defaults.preserveOriginal` | `true` | `stable` |
| `FILEVORA_DEFAULT_PRESET` | `defaults.preset` | `web-optimized` | `stable` |
| `FILEVORA_THUMBNAIL_WIDTH` | `defaults.thumbnailWidth` | `480` | `stable` |
| `FILEVORA_MAX_FILE_BYTES` | `defaults.maxFileBytes` | `104857600` | `stable` |
| `FILEVORA_ALLOWED_MIME_TYPES` | `defaults.allowedMimeTypes` | — | `stable` |
| `FILEVORA_MAX_FILES_PER_BATCH` | `defaults.maxFilesPerBatch` | `10` | `stable` |
| `FILEVORA_TENANT_QUOTA_BYTES` | `defaults.tenantQuotaBytes` | — | `stable` |
| `FILEVORA_ALLOW_PUBLIC_FILES` | `defaults.allowPublicFiles` | `false` | `stable` |
| `FILEVORA_FOLDERS` | `defaults.folders` | `false` | `stable` |
| `FILEVORA_PRESETS` | `presets` | — | `stable` |
<!-- env-table:end -->

## Code-only `FilesOptions`

These options are passed in TypeScript (`FilesOptions`) and do not have environment variable counterparts:

- `signingSecret` — single signing secret alternative to `signingSecrets` (`FILEVORA_SIGNING_SECRET` supports a comma-separated list for key rotation).
- `upload.partConcurrency` — parallel upload parts per file (default `4`).
- `upload.fileConcurrency` — parallel files per batch (default `3`).
- `upload.retryMaxAttempts` — retry attempts per failed part (default `5`).
- `retention.keepOriginal` — keep original object during retention sweeps (default `true`).
- `descriptions.retryDelayMs` — base retry delay for Gemini requests in milliseconds (default `200`).
- `descriptions.fetchImpl` — custom `fetch` implementation for Gemini requests (for tests or proxies).
- `safety.scanner` — custom `MalwareScanner` instance (`{ scan(input) }`).
- `telemetry.tracerProvider` / `telemetry.meterProvider` — experimental: OpenTelemetry providers to use instead of the global ones (see Telemetry below and [docs/observability.md](observability.md#explicit-providers)).

## Browser client environment variables

`FILEVORA_RESUME_STRATEGY`, `FILEVORA_RESUME_PERSIST_BLOB`, `FILEVORA_RESUME_MAX_PERSISTED_BYTES`, `FILEVORA_PROGRESS_CHANNEL`, and `FILEVORA_PROGRESS_POLL_MS` are for the host process. Pass them through `uploadClientOptionsFromEnv`. The browser bundle does not read `process.env`.

## Feature notes

- **Database**: `FILEVORA_DATABASE_URL` selects the driver by URL scheme: `postgres://` or `postgresql://` for PostgreSQL, `mysql://` or `mariadb://` for MySQL or MariaDB, and `sqlite://` or a file path for SQLite. For SQLite, `sqlite:///abs/path.sqlite`, `sqlite:/abs/path.sqlite`, `file:///abs/path.sqlite`, and `/abs/path.sqlite` all name the same file; `sqlite://data/app.sqlite` and `data/app.sqlite` are relative to the working directory. `FILEVORA_DATABASE_SCHEMA` (default `filevora`) sets the Postgres schema. `npx filevora migrate` creates these 12 tables: `filevora_assets`, `filevora_asset_versions`, `filevora_asset_tags`, `filevora_asset_favorites`, `filevora_asset_embeddings`, `filevora_contents`, `filevora_content_versions`, `filevora_jobs`, `filevora_events`, `filevora_folders`, `filevora_bulk_runs`, and `filevora_archives`. This is the canonical list; other docs link here. `FILEVORA_AUTO_MIGRATE` defaults to `true`.
- **Storage**: S3-compatible object storage (`FILEVORA_S3_BUCKET`, `FILEVORA_S3_REGION`, `FILEVORA_S3_ENDPOINT`, `FILEVORA_S3_ACCESS_KEY_ID`, `FILEVORA_S3_SECRET_ACCESS_KEY`). Object keys use `{tenantHash}/{fileId}_{version}.{ext}`. Processing copies an object to `processing.tempDir` (`FILEVORA_WORKER_TEMP_DIR`) for Sharp or FFmpeg and writes the result back to S3.
- **Queue & worker**: `REDIS_URL` is required for the BullMQ processing queue. Asset ids are not stored in Redis. Workers: `REDIS_URL=redis://127.0.0.1:6379 npx filevora worker`.
- **Presets & thumbnails**: Built-in names, custom presets, and `FILEVORA_PRESETS` are in `docs/presets.md`. `FILEVORA_THUMBNAIL_WIDTH` (or `defaults.thumbnailWidth`) is `320` or `480` (default `480`). Any other value fails with `INVALID_CONFIG`.
- **Descriptions & semantic search (experimental)**: `FILEVORA_GEMINI_API_KEY` enables asset descriptions and semantic search. `FILEVORA_DESCRIBE_FILES` defaults to `false`. `FILEVORA_GEMINI_MODEL` defaults to `gemini-3.5-flash-lite`. `FILEVORA_DESCRIBE_VIDEO_HEIGHT` defaults to `720`. Semantic search is **experimental** (excluded from the 1.0 semver stability promise) and uses `FILEVORA_EMBEDDING_MODEL` (`gemini-embedding-2`), `FILEVORA_EMBEDDING_DIMENSIONS` (`768`), `FILEVORA_SEMANTIC_SEARCH_MIN_SCORE` (`0.65`), and `FILEVORA_SEMANTIC_SEARCH_MAX_RESULTS` (`100`). See `docs/descriptions.md` and `docs/search.md`.
- **AI diagnostics (experimental)**: `FILEVORA_DIAGNOSTICS_AI_*` (`diagnostics.aiEnabled`, `diagnostics.aiProvider`, `diagnostics.aiModel`, `diagnostics.aiMaxCostUsd`, `diagnostics.aiRedact`) and `explainError(error, explainer?)` are **experimental** (in-process `Explainer` hook only; no built-in LLM provider client). See `adr/0030-experimental-features.md`.
- **Delivery & cache**: Private downloads use `FILEVORA_SIGNING_SECRET` (comma-separated for key rotation). `FILEVORA_DEFAULT_VISIBILITY` defaults to `private`. `FILEVORA_DELIVERY_URL_CACHE_ENABLED` defaults to `true`, with TTL `FILEVORA_DELIVERY_URL_CACHE_TTL_SECONDS` (`300`), stored in Redis under `filevora:delivery:`. See `docs/access-control.md`.
- **Trash**: `FILEVORA_TRASH_ENABLED` (`trash.enabled`, default `false`) only changes what `DELETE /files/:fileId` / `files.delete()` does when the request omits `policy.trashEnabled` — permanent by default, soft-trash when enabled. Explicit trash/restore/purge APIs work in that case. A request may set `policy.trashEnabled` and `policy.trashRetentionDays` (1–3650). `trashEnabled: false` returns `TRASH_DISABLED` for trash, restore, and empty-trash. `FILEVORA_TRASH_RETENTION_DAYS` (`trash.retentionDays`, default `30`, range 1–3650) sets `purge_after` for user trash when the request omits `trashRetentionDays`; retention-trashed files still use `retention.gracePeriodDays`. See [ADR 0033](../adr/0033-trash-and-restore.md) and [ADR 0043](../adr/0043-per-request-trash-policy.md).
- **Content dedup**: `FILEVORA_DEDUP_MODE` (`dedup.mode`, default `off`) keeps 1.6 storage until the host sets `share` or `return-existing`. Per-upload `onDuplicate` overrides when policy allows. `FILEVORA_DEDUP_SCOPE` (`dedup.scope`, default `owner`) limits lookup to the uploader unless the host opts into `tenant`. `FILEVORA_DEDUP_INSTANT_UPLOAD` (`dedup.instantUpload`, default `false`) skips bytes on `createUpload` for same-owner matches only. `FILEVORA_DEDUP_DISCLOSE` (`dedup.discloseToUploader`, default `false`) gates cross-owner `duplicateOf` metadata. `FILEVORA_DEDUP_REUSE_DESCRIPTIONS` (`dedup.reuseDescriptions`, default `true`) copies descriptions on `share` when model and settings match. Run `filevora migrate` before enabling sharing — tables `filevora_contents` and `filevora_content_versions` must exist. Guide: [docs/dedup.md](dedup.md); agent short form: [docs/agents/dedup.md](agents/dedup.md); [ADR 0039](../adr/0039-content-dedup.md).
- **Bulk operations & ZIP archives (1.8)**: `bulk.*` and `archive.*` cap selection size, sync vs async thresholds, archive bytes, concurrent streams per tenant, and signed URL lifetime. Defaults keep existing batch endpoints (`FILEVORA_MAX_FILES_PER_BATCH`, default `10`) unchanged. Run `filevora migrate` before use — tables `filevora_bulk_runs` and `filevora_archives` must exist. See [ADR 0040](../adr/0040-bulk-operations-and-zip-archives.md).
- **Folders (1.10)**: `FILEVORA_FOLDERS` (`defaults.folders`, default `false`) is an optional folder tree. `filevora migrate` adds `filevora_folders` plus `parent_id` and `display_name` on `filevora_assets`. Turning the flag on does not move existing files. Routes, allowlist operations, and naming: [docs/agents/folders.md](agents/folders.md). Decision record: [ADR 0042](../adr/0042-folders.md).
- **Placeholders (1.9)**: `placeholders.*` control ThumbHash (default), optional BlurHash, dominant color, palette, PDF behavior, and inline vs worker timing. `FILEVORA_PLACEHOLDERS_ENABLED` (`placeholders.enabled`, default `true`) computes placeholders on images and video when Sharp and processing allow; set `false` to disable. `FILEVORA_PLACEHOLDER_FORMATS` (`placeholders.formats`, default `thumbhash`) is a comma list (`thumbhash`, `blurhash`, or empty for hash-free color-only placeholders). `FILEVORA_PLACEHOLDER_DOMINANT_COLOR` (`placeholders.dominantColor`, default `true`) adds `dominantColor`, `isDark`, and `textColor`. `FILEVORA_PLACEHOLDER_PALETTE` (`placeholders.palette`, default `false`) enables a median-cut palette (up to five colors). `FILEVORA_PLACEHOLDER_PDF` (`placeholders.pdf`, default `existing`) uses page 1 only when normalize or a preset already rendered it (`off` \| `existing` \| `render`). `FILEVORA_PLACEHOLDER_INLINE_MAX_BYTES` (`placeholders.inlineMaxBytes`, default `5242880`, `0` = always worker) sets the inline threshold at upload verification. See [ADR 0041](../adr/0041-image-video-placeholders.md).
- **Smart crop (1.13)**: off by default (`FILEVORA_SMART_CROP_ENABLED` / `smartCrop.enabled`). `-smart` twins appear only after `filevora migrate` and the flag. `smartCrop.ratioSet`, `smartCrop.minTrim`, `smartCrop.detector`, `smartCrop.versions`, and `smartCrop.useDescriptions` stay at `16:9`, `0.25`, `smartcrop,attention`, media-library `HD,SD` plus web-optimized `hd,thumbnail`, and `false`. Guide: [docs/smart-crop.md](smart-crop.md). Agent page: [docs/agents/smart-crop.md](agents/smart-crop.md). Decision record: [ADR 0044](../adr/0044-smart-crop.md).
- **HLS output (experimental)**: options under `hls` and their `FILEVORA_HLS_*` variables are **experimental** (excluded from the 1.x semver stability promise, [ADR 0030](../adr/0030-experimental-features.md)). Invalid values fail with `INVALID_CONFIG`; the error names the variable and never echoes its value. Guide: [docs/hls.md](hls.md); decision record: [ADR 0036](../adr/0036-hls-output.md). Long videos also need `FILEVORA_VIDEO_MAX_DURATION_SECONDS` and `FILEVORA_JOB_TIMEOUT_SECONDS` raised together (`filevora doctor` check `hls-limits`).
  - `hls.defaultRenditions` (`FILEVORA_HLS_RENDITIONS`, default `360,480,720,1080`): comma-separated short-side targets in pixels, even integers 144–2160, 1–6 unique values. A rendition label is the short side (`720p` on a portrait video is 720x1280). Renditions larger than the source or than `processing.videoMaxOutputHeight` are dropped; the source is never upscaled.
  - `hls.segmentSeconds` (`FILEVORA_HLS_SEGMENT_SECONDS`, default `6`): segment length, integer 2–10. Keyframes are aligned across renditions on this interval.
  - `hls.segmentDelivery` (`FILEVORA_HLS_SEGMENT_DELIVERY`, default `redirect`): `redirect` answers segment requests with a short-lived presigned S3 URL; `proxy` streams segment bytes through the SDK.
  - `hls.urlTtlSeconds` (`FILEVORA_HLS_URL_TTL_SECONDS`, default `14400`): lifetime of the tokenized playlist URL, integer 60–86400.
  - `hls.segmentUrlTtlSeconds` (`FILEVORA_HLS_SEGMENT_URL_TTL_SECONDS`, default `300`): lifetime of each presigned segment URL in `redirect` mode, integer 30–3600, at most `hls.urlTtlSeconds`.
  - `hls.bitrates` (`FILEVORA_HLS_BITRATES`, default built-in table): JSON object mapping a short side to a video bitrate in bits per second (100000–50000000), merged over the built-in table `{"360":800000,"480":1400000,"720":2800000,"1080":5000000,"1440":9000000,"2160":16000000}`. Other sizes scale 5 Mbps at 1080p by pixel count, clamped to 200 kbps–20 Mbps.
- **Telemetry (experimental)**: options under `telemetry` and their `FILEVORA_OTEL_*` / `FILEVORA_TELEMETRY_SETUP` variables are **experimental** (excluded from the 1.x semver stability promise, [ADR 0030](../adr/0030-experimental-features.md)). Guide: [docs/observability.md](observability.md); decision record: [ADR 0037](../adr/0037-observability-opentelemetry.md); catalog of spans, metrics, and attributes: [docs/reference/telemetry.md](reference/telemetry.md). Filevora emits OpenTelemetry traces and metrics through the host's providers when the optional peer `@opentelemetry/api` (`^1.9.0`) is installed. Without it, or without a registered SDK, every call is a no-op. Filevora never registers providers, exporters, propagators, or context managers, and never sets `service.name`.
  - `telemetry.enabled` (`FILEVORA_OTEL_ENABLED`, default `true`): `false` turns every Filevora span and metric into a no-op even when providers are registered, and Filevora then never loads `@opentelemetry/api`. With the API installed and no SDK, the `otel-providers` doctor check (also in `GET /health`) warns until you register an SDK or set this to `false`.
  - `telemetry.tracerProvider` (code-only): a tracer provider to use instead of the global one (`trace.getTracerProvider()`). A context manager must still be registered for parent/child spans across `await`. Never forwarded to the worker child; `redactConfig` prints it as `[provider]`.
  - `telemetry.meterProvider` (code-only): a meter provider to use instead of the global one. Never forwarded to the worker child; `redactConfig` prints it as `[provider]`. A global meter provider registered after `createFiles` is picked up on the next metric call, except for the worker's `filevora.queue.depth` gauge, which needs it at worker start.
  - `telemetry.recordIds` (`FILEVORA_OTEL_RECORD_IDS`, default `true`): record file, job, BullMQ message, and event ids on spans. Ids are never metric attributes.
  - `telemetry.recordTenant` (`FILEVORA_OTEL_RECORD_TENANT`, default `false`): record the tenant id on spans. Only identifier-shaped values (`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`) are recorded; others are dropped. Retention jobs use tenant `system`.
  - `telemetry.metricTenantAttribute` (`FILEVORA_OTEL_METRIC_TENANT_ATTRIBUTE`, default `false`): add the tenant id to upload, quota, job, trash, and event metric points. Multiplies metric series by the number of tenants: raises cardinality and cost.
  - `telemetry.segmentSpans` (`FILEVORA_OTEL_SEGMENT_SPANS`, default `false`): create `filevora.delivery.serve` spans for HLS segment and init requests. Segments are always counted in `filevora.delivery.count`; playlists always get spans.
  - `telemetry.propagateWebhooks` (`FILEVORA_OTEL_PROPAGATE_WEBHOOKS`, default `false`): add `traceparent` / `tracestate` headers (never baggage) to webhook requests. The receiver then sees your trace ids. The signature and body are unchanged.
  - `telemetry.setupModule` (`FILEVORA_TELEMETRY_SETUP`, unset by default): a module (path relative to the working directory, absolute path, or `file:` URL; not a package name) that registers the OpenTelemetry SDK in worker processes before Filevora loads. The autospawned worker receives it as `--import` with an absolute `file:` URL; `filevora worker` imports it before the CLI loads (also through `--telemetry-setup`, which wins). The CLI reads only the flag and the variable for this, not `FILEVORA_OTEL_ENABLED` or a `--config` file. Do not also set `NODE_OPTIONS=--import=...` (the SDK would start twice; doctor `DOCTOR_OTEL_DOUBLE_SETUP`). Restart workers after changing it. See [Worker setup](observability.md#worker-setup).
- **MCP server (experimental)**: options under `mcp` and their `FILEVORA_MCP_*` variables are **experimental** (excluded from the 1.x semver stability promise, [ADR 0030](../adr/0030-experimental-features.md)), except the identity settings `mcp.tenant`, `mcp.principal`, and `mcp.owner` (`FILEVORA_MCP_TENANT`, `FILEVORA_MCP_PRINCIPAL`, `FILEVORA_MCP_OWNER`), which are stable: they configure the stable identity rule ([docs/stability.md](stability.md)). They configure `filevora mcp` (stdio) and the MCP HTTP handler. Defaults are least privilege. Identity never comes from a tool argument: over stdio it comes only from these settings or the `filevora mcp` flags, which win over the variables; over HTTP it comes from the host `authenticate` callback. An invalid value makes `filevora mcp` exit 1 with `INVALID_CONFIG`; error messages never echo the value. Guide: [docs/mcp.md](mcp.md).
  - `mcp.tenant` (`FILEVORA_MCP_TENANT`, `--tenant`, unset by default): the tenant every stdio data tool acts on. Unset: only diagnostic tools work; data tools return `MCP_IDENTITY_REQUIRED`. 1 to 256 characters, no control characters. `filevora mcp --list-tools --json` reports `tenantConfigured` and never prints the value.
  - `mcp.principal` (`FILEVORA_MCP_PRINCIPAL`, `--principal`, default `mcp`): the stdio principal id (the actor recorded in events, the `authorize` input). Needs a tenant.
  - `mcp.owner` (`FILEVORA_MCP_OWNER`, `--owner`, unset by default): owner of files created through stdio MCP (quota owner, default `get_usage` owner). Unset: the service default (the principal id). Needs a tenant.
  - `mcp.scopes` (`FILEVORA_MCP_SCOPES`, `--scopes`, default `read`): comma list of `read`, `write`, `delivery`. Scopes decide which data tools are registered; an unknown scope is `INVALID_CONFIG`.
  - `mcp.maxUrlTtlSeconds` (`FILEVORA_MCP_MAX_URL_TTL_SECONDS`, default `900`, 30 to 86400): upper bound for delivery URLs minted through MCP.
  - `mcp.allowedOrigins` (`FILEVORA_MCP_ALLOWED_ORIGINS`, unset by default): comma list of browser origins the MCP HTTP handler accepts. Unset: same-origin requests only.
  - `mcp.rateLimitPerMinute` (`FILEVORA_MCP_RATE_LIMIT_PER_MINUTE`, default `120`, 1 to 100000): tool calls and resource reads per principal per minute. HTTP: shared across instances through Redis; stdio: per process.
  - `mcp.limitsOnRedisError` (`FILEVORA_MCP_LIMITS_ON_REDIS_ERROR`, default `allow`): what the HTTP limits do while Redis is unavailable: `allow` (fail open) or `deny` (fail closed with `RATE_LIMITED`).
  - `mcp.uploadRoot` (`FILEVORA_MCP_UPLOAD_ROOT`, `--upload-root`, unset by default): the only directory stdio MCP may read local files from. Unset: local-file upload is disabled.
  - `mcp.maxResults` (`FILEVORA_MCP_MAX_RESULTS`, default `50`, 1 to 100): cap for every `limit` / `maxResults` tool argument.
  - `mcp.maxConcurrentOperations` (`FILEVORA_MCP_MAX_CONCURRENT_OPERATIONS`, default `2`, 1 to 20): long operations running at once per principal.
  - `mcp.maxTextBytes` (`FILEVORA_MCP_MAX_TEXT_BYTES`, default `65536`, 1 to 1048576): cap for text bodies returned through MCP.
  - `mcp.maxUploadBytes` (`FILEVORA_MCP_MAX_UPLOAD_BYTES`, default `104857600`): cap for one local-file upload; never above `defaults.maxFileBytes`.
- **Delivery access logging**: `delivery.accessLoggingEnabled` (`FILEVORA_ACCESS_LOGGING_ENABLED`, default `false`) is a stable option that emits nothing today; telemetry does not read it. Delivery visibility comes from the experimental `filevora.delivery.serve` spans and `filevora.delivery.*` metrics ([docs/observability.md](observability.md)).
- **Remote URL import**: `POST /files/from-url` imports an http or https file URL. The default size cap is 100 MiB (`FILEVORA_REMOTE_MAX_BYTES` or `FILEVORA_MAX_FILE_BYTES`, whichever is smaller). Private addresses are blocked unless `FILEVORA_REMOTE_ALLOW_PRIVATE=true` (redirects can never target private addresses).
