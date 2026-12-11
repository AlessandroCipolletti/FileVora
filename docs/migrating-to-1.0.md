# Migrating to Filevora 1.0

This guide is a mechanical checklist for upgrading a host application (such as Boostrad) from Filevora `0.5.x` to `1.0`.

Related ADRs: [ADR 0027](../adr/0027-configuration-surface-1.0.md) (configuration and env vars), [ADR 0028](../adr/0028-public-naming-and-routes-1.0.md) (routes, naming, errors, retention gating), [ADR 0029](../adr/0029-safe-defaults-1.0.md) (safe defaults), [ADR 0030](../adr/0030-experimental-features.md) (experimental features), [ADR 0031](../adr/0031-versioned-events-and-webhooks.md) (versioned events and webhooks), and [ADR 0032](../adr/0032-stability-policy.md) ([stability policy](stability.md)).

---

## 1. Environment variables

Every Filevora environment variable now uses the `FILEVORA_*` prefix, with `REDIS_URL` as the sole exception. All `FILES_*` variables and duplicate pairs are removed without silent fallbacks. `npx filevora doctor --json` emits a `DOCTOR_UNKNOWN_ENV` warning for any leftover `FILES_*` or misspelled `FILEVORA_*` variable in `process.env`.

| Old (`0.5.x`) | New (`1.0`) |
| --- | --- |
| `FILES_ENV` | `FILEVORA_ENV` |
| `FILES_PROVIDER` | Removed (self-hosted database + Redis + S3 is the only architecture) |
| `FILES_RUNTIME` | `FILEVORA_RUNTIME` |
| `FILES_SINGLE_HOST_ACK` | `FILEVORA_SINGLE_HOST_ACK` |
| `FILES_CONFIG_STRICT` | `FILEVORA_CONFIG_STRICT` |
| `FILES_PUBLIC_BASE_URL` | `FILEVORA_PUBLIC_BASE_URL` |
| `FILES_SIGNING_SECRET` | Removed duplicate: use `FILEVORA_SIGNING_SECRET` |
| `FILES_STORAGE_DRIVER` | Removed (storage is always S3-compatible) |
| `FILES_STORAGE_ROOT` | Removed: use `FILEVORA_WORKER_TEMP_DIR` for worker temp/supervisor state |
| `FILES_S3_ENDPOINT` | `FILEVORA_S3_ENDPOINT` |
| `FILES_S3_REGION` | `FILEVORA_S3_REGION` |
| `FILES_S3_BUCKET` | `FILEVORA_S3_BUCKET` |
| `FILES_S3_ACCESS_KEY_ID` | `FILEVORA_S3_ACCESS_KEY_ID` |
| `FILES_S3_SECRET_ACCESS_KEY` | `FILEVORA_S3_SECRET_ACCESS_KEY` |
| `FILES_S3_SESSION_TOKEN` | `FILEVORA_S3_SESSION_TOKEN` |
| `FILES_S3_FORCE_PATH_STYLE` | `FILEVORA_S3_FORCE_PATH_STYLE` |
| `FILES_S3_MULTIPART_THRESHOLD_BYTES` | `FILEVORA_S3_MULTIPART_THRESHOLD_BYTES` |
| `FILES_S3_PART_SIZE_BYTES` | `FILEVORA_S3_PART_SIZE_BYTES` |
| `FILES_S3_SIGNED_URL_TTL_SECONDS` | `FILEVORA_S3_SIGNED_URL_TTL_SECONDS` |
| `FILES_S3_UPLOAD_GRANT_TTL_SECONDS` | `FILEVORA_S3_UPLOAD_GRANT_TTL_SECONDS` |
| `FILES_METADATA_DRIVER` | Removed (URL scheme in `FILEVORA_DATABASE_URL` selects the driver) |
| `FILES_SQLITE_PATH` | Removed duplicate: use `FILEVORA_DATABASE_URL` (e.g. `sqlite://./filevora.sqlite`) |
| `FILES_POSTGRES_URL` | Removed duplicate: use `FILEVORA_DATABASE_URL` |
| `FILES_POSTGRES_SCHEMA` | `FILEVORA_DATABASE_SCHEMA` |
| `FILES_QUEUE_DRIVER` | Removed (queue is always BullMQ on Redis) |
| `FILES_QUEUE_POLL_INTERVAL_MS` | Removed (no replacement; BullMQ uses Redis) |
| `FILES_REDIS_URL` | Removed duplicate: use `REDIS_URL` |
| `FILES_JOB_MAX_ATTEMPTS` | `FILEVORA_JOB_MAX_ATTEMPTS` |
| `FILES_JOB_LEASE_SECONDS` | `FILEVORA_JOB_LEASE_SECONDS` |
| `FILES_JOB_TIMEOUT_SECONDS` | `FILEVORA_JOB_TIMEOUT_SECONDS` |
| `FILES_JOB_BACKOFF_BASE_MS` | `FILEVORA_JOB_BACKOFF_BASE_MS` |
| `FILES_PROCESSING_MODE` | `FILEVORA_PROCESSING_MODE` (`inline` and `cloud` removed; valid: `worker`, `distributed`, `sync` in test) |
| `FILES_WORKER_AUTOSPAWN` | `FILEVORA_WORKER_AUTOSPAWN` |
| `FILES_WORKER_CONCURRENCY` | `FILEVORA_WORKER_CONCURRENCY` |
| `FILES_WORKER_TEMP_DIR` | `FILEVORA_WORKER_TEMP_DIR` |
| `FILES_WORKER_TEMP_MAX_BYTES` | `FILEVORA_WORKER_TEMP_MAX_BYTES` |
| `FILES_WORKER_SHUTDOWN_GRACE_MS` | `FILEVORA_WORKER_SHUTDOWN_GRACE_MS` |
| `FILES_FFMPEG_PATH` | `FILEVORA_FFMPEG_PATH` |
| `FILES_FFPROBE_PATH` | `FILEVORA_FFPROBE_PATH` |
| `FILES_VIDEO_MAX_DURATION_SECONDS` | `FILEVORA_VIDEO_MAX_DURATION_SECONDS` |
| `FILES_VIDEO_MAX_OUTPUT_HEIGHT` | `FILEVORA_VIDEO_MAX_OUTPUT_HEIGHT` |
| `FILES_IMAGE_MAX_PIXELS` | `FILEVORA_IMAGE_MAX_PIXELS` |
| `FILES_UPLOAD_CHUNK_BYTES` | `FILEVORA_UPLOAD_CHUNK_BYTES` |
| `FILES_UPLOAD_SESSION_TTL_SECONDS` | `FILEVORA_UPLOAD_TTL_SECONDS` |
| `FILEVORA_UPLOAD_SESSION_TTL_SECONDS` | `FILEVORA_UPLOAD_TTL_SECONDS` |
| `FILEVORA_DESCRIBE_ASSETS` | `FILEVORA_DESCRIBE_FILES` |
| `FILES_DEFAULT_VISIBILITY` | Removed duplicate: use `FILEVORA_DEFAULT_VISIBILITY` |
| `FILES_KEEP_ORIGINAL` | `FILEVORA_KEEP_ORIGINAL` |
| `FILES_DEFAULT_PRESET` | `FILEVORA_DEFAULT_PRESET` |
| `FILES_THUMBNAIL_WIDTH` | `FILEVORA_THUMBNAIL_WIDTH` |
| `FILES_MAX_FILE_BYTES` | `FILEVORA_MAX_FILE_BYTES` |
| `FILES_ALLOWED_MIME_TYPES` | `FILEVORA_ALLOWED_MIME_TYPES` |
| `FILES_MAX_FILES_PER_BATCH` | `FILEVORA_MAX_FILES_PER_BATCH` |
| `FILES_TENANT_QUOTA_BYTES` | `FILEVORA_TENANT_QUOTA_BYTES` |
| `FILES_ALLOW_PUBLIC_FILES` | `FILEVORA_ALLOW_PUBLIC_FILES` |
| `FILES_RETENTION_ENABLED` | `FILEVORA_RETENTION_ENABLED` |
| `FILES_RETENTION_MAX_AGE_DAYS` | `FILEVORA_RETENTION_MAX_AGE_DAYS` |
| `FILES_UNUSED_RETENTION_DAYS` | `FILEVORA_UNUSED_RETENTION_DAYS` |
| `FILES_INACTIVITY_EVIDENCE` | `FILEVORA_INACTIVITY_EVIDENCE` |
| `FILES_RETENTION_GRACE_DAYS` | `FILEVORA_RETENTION_GRACE_DAYS` |
| `FILES_CLEANUP_INTERVAL_MINUTES` | `FILEVORA_CLEANUP_INTERVAL_MINUTES` |
| `FILES_DELIVERY_URL_TTL_SECONDS` | `FILEVORA_DELIVERY_URL_TTL_SECONDS` |
| `FILES_ACCESS_LOGGING_ENABLED` | `FILEVORA_ACCESS_LOGGING_ENABLED` |
| `FILES_DIAGNOSTICS_AI_ENABLED` | `FILEVORA_DIAGNOSTICS_AI_ENABLED` (experimental) |
| `FILES_DIAGNOSTICS_AI_PROVIDER` | `FILEVORA_DIAGNOSTICS_AI_PROVIDER` (experimental) |
| `FILES_DIAGNOSTICS_AI_MODEL` | `FILEVORA_DIAGNOSTICS_AI_MODEL` (experimental) |
| `FILES_DIAGNOSTICS_AI_MAX_COST_USD` | `FILEVORA_DIAGNOSTICS_AI_MAX_COST_USD` (experimental) |
| `FILES_DIAGNOSTICS_AI_REDACT` | `FILEVORA_DIAGNOSTICS_AI_REDACT` (experimental) |
| `FILES_CLOUD_API_KEY` | Removed (cloud/managed mode removed) |
| `FILES_CLOUD_ENDPOINT` | Removed (cloud/managed mode removed) |
| `FILES_CLOUD_PROJECT_ID` | Removed (cloud/managed mode removed) |
| `FILES_WEBHOOKS_ALLOW_LOOPBACK` | `FILEVORA_WEBHOOKS_ALLOW_LOOPBACK` |

---

## 2. Configuration options (`FilesOptions`)

All option objects in `createFiles(options)` now use `.strict()` Zod validation. Unknown or removed keys throw `INVALID_CONFIG` instead of being ignored.

| Old (`0.5.x`) | New (`1.0`) |
| --- | --- |
| `provider` | Removed |
| `cloud` (`apiKey`, `endpoint`, `projectId`) | Removed |
| `storage.driver` | Removed (always S3-compatible) |
| `storage.root` | Removed: use `processing.tempDir` |
| `metadata.url` | `database.url` |
| `metadata.schema` | `database.schema` |
| `metadata.autoMigrate` | `database.autoMigrate` |
| `metadata.mode` | Removed (host database is always required) |
| `metadata.driver` | Removed (inferred from `database.url` scheme) |
| `metadata.filename` | Removed: use `database.url` |
| `queue.driver` | Removed (always BullMQ on Redis) |
| `queue.pollIntervalMs` | Removed |
| `processing.mode: 'inline' \| 'cloud'` | Removed (valid: `'worker'`, `'distributed'`, `'sync'` in `env: 'test'`) |
| `upload.sessionTtlSeconds` | `upload.ttlSeconds` |
| `gemini.describeAssets` | `descriptions.enabled` |
| `gemini.apiKey` | `descriptions.apiKey` |
| `gemini.model` | `descriptions.model` |
| `gemini.videoHeight` | `descriptions.videoHeight` |
| `gemini.retryDelayMs` | `descriptions.retryDelayMs` |
| `gemini.fetchImpl` | `descriptions.fetchImpl` |
| `gemini.embeddingModel` | `search.embeddingModel` (experimental) |
| `gemini.embeddingDimensions` | `search.embeddingDimensions` (experimental) |
| `gemini.semanticSearchMinScore` | `search.minScore` (experimental) |
| `gemini.semanticSearchMaxResults` | `search.maxResults` (experimental) |

New first-class typed options (previously env-only): `delivery.cacheEnabled`, `delivery.cacheTtlSeconds`, `safety.malwareScan`, `safety.clamavHost`, `safety.clamavPort`.

---

## 3. HTTP routes

All upload routes live under `/uploads/*`, all file routes live under `/files/*`, `:sessionId` params are `:uploadId`, and `:assetId` params are `:fileId`.

| Old (`0.5.x`) | New (`1.0`) | Notes |
| --- | --- | --- |
| `POST /sessions` | `POST /uploads` | Operation `upload.create` |
| `GET /sessions/:sessionId` | `GET /uploads/:uploadId` | Operation `upload.read` |
| `PUT /sessions/:sessionId/parts/:partNumber` | `PUT /uploads/:uploadId/parts/:partNumber` | Operation `upload.write` |
| `POST /sessions/:sessionId/complete` | `POST /uploads/:uploadId/complete` | Operation `upload.complete` |
| `POST /sessions/:sessionId/abort` | `POST /uploads/:uploadId/abort` | Operation `upload.abort`; returns `200 { aborted: true }` (was `204`) |
| `POST /uploads/direct/:sessionId/complete` | `POST /uploads/direct/:uploadId/complete` | Operation `upload.complete` |
| `GET /assets` | Removed | Use `GET /files` |
| `POST /assets/from-url` | `POST /files/from-url` | Operation `file.import` |
| `POST /pdf/merge` | `POST /files/merge-pdf` | Operation `process.request` |
| `GET /public/:assetId/:version` | `GET /public/:fileId/:version` | Public content delivery |
| `POST /retention/cleanup` | `POST /retention/cleanup` (**gated**) | Disabled by default (`403 FORBIDDEN`). Pass `allowRetentionCleanup: true` to `createFilesHandler(...)` and restrict `operation === 'retention.run'` in `authorize` |

---

## 4. Payload fields, events, SDK methods, types, React hooks, and MCP tools

### Request & response payloads

| Surface | Old (`0.5.x`) | New (`1.0`) |
| --- | --- | --- |
| `POST /files/batch` request | `{ assetIds }` | `{ fileIds }` |
| `POST /files/batch` response | `{ assets }` | `{ files }` |
| `POST /files/merge-pdf` request | `{ assetIds }` | `{ fileIds }` |
| `POST /files/merge-pdf` response | `{ assetId, jobId, sourceAssetIds }` | `{ fileId, jobId, sourceFileIds }` |
| `POST /files/:fileId/split` response | `{ sourceAssetId, assetIds, jobId }` | `{ sourceFileId, fileIds, jobId }` |
| `POST /files/:fileId/transform` response | `{ launched, jobId, assetId, sourceAssetId, replace }` | `{ launched, jobId, fileId, sourceFileId, replace }` |
| `POST /files/:fileId/revoke-urls` response | `{ assetId, revoked: true }` | `{ fileId, revoked: true }` |
| `DirectUploadGrant` | `sessionId`, `uploadId` (S3 multipart ID) | `uploadId` (Filevora upload ID), `multipartUploadId` (S3 multipart ID) |
| `Upload` (was `UploadSession`) | `assetId`, `fileId` | `fileId` only (`assetId` removed) |
| `FileInfo` (was `AssetInfo`) | `assetId` | `fileId` |
| `FileRecord`, `DeliveryResult` | `asset` (`AssetInfo`) | `info` (`FileInfo`) |
| `DeliveryResult` | `assetId` | `fileId` |
| `files.listFileIds()` (was `listAssetIds()`) response | `{ assetIds, nextCursor }` | `{ fileIds, nextCursor }` |

### Progress events and webhooks

| Surface | Old (`0.5.x`) | New (`1.0`) |
| --- | --- | --- |
| `ProgressEvent` (SSE and JSON) | `{ fileId, assetId, ... }` (unversioned) | `{ schemaVersion: 1, fileId, ... }` (`assetId` removed; see `schemas/progress-event.schema.json`) |
| `WebhookBody` (`POST` JSON body) | Raw `ProgressEvent` | `{ schemaVersion: 1, eventId, event, timestamp, ...ProgressEvent }` (see `schemas/webhook-body.schema.json`) |

- `eventId` (`evt_...`) is generated once before queueing and stays identical across BullMQ retries — use it as your webhook idempotency key.
- `event` matches the `X-Filevora-Event` header (`upload.completed`, `processing.completed`, `processing.failed`, `transform.completed`, `description.completed`, `description.failed`).
- `timestamp` is the ISO-8601 UTC creation timestamp of the event.
- Verify signatures with `verifyWebhookSignature` from `filevora/server` against the raw request body and the `X-Filevora-Timestamp` and `X-Filevora-Signature` headers.

### SDK methods, types, React hooks, and MCP tools

| Surface | Old (`0.5.x`) | New (`1.0`) |
| --- | --- | --- |
| `filevora/server` method | `files.createUploadSession(...)` | `files.createUpload(...)` |
| `filevora/server` method | `files.getUploadSession(...)` | `files.getUpload(...)` |
| `filevora/server` method | `files.describeAsset(...)` | `files.describeFile(...)` |
| `filevora/server` method | `files.createTextAsset(...)` | `files.createTextFile(...)` |
| `filevora/server` method | `files.listAssetIds(...)` | `files.listFileIds(...)` (returns `{ fileIds, nextCursor }`) |
| `filevora/types` type | `UploadSession` | `Upload` |
| `filevora/types` types | `AssetInfo`, `AssetVersionInfo`, `AssetKind`, `AssetProcessingStatus` | `FileInfo`, `FileVersionInfo`, `FileKind`, `FileProcessingStatus` |
| `filevora/types` & `filevora/server` types | `AssetTransform`, `AssetTransformInput`, `AssetTransformOperation` | `FileTransform`, `FileTransformInput`, `FileTransformOperation` |
| `filevora/server` schema & type | `assetTransformSchema`, `CreateSessionInput` | `fileTransformSchema`, `CreateUploadInput` |
| `filevora/types` type | `MultipartSession` | `MultipartUpload` |
| `filevora/server` `DeliveryClaims` | `assetId` | `fileId` |
| `filevora/client` `ResumeRecord` | `sessionId` | `uploadId` |
| `filevora/server` `MalwareScanInput` | `assetId` | `fileId` |
| `filevora/types` `FileOperation` | `'session.create'`, `'session.read'`, `'session.write'`, `'session.complete'`, `'session.abort'` | `'upload.create'`, `'upload.read'`, `'upload.write'`, `'upload.complete'`, `'upload.abort'` |
| `filevora/http` `MatchedRoute` | `route.sessionId` | `route.uploadId` |
| `filevora/types` type | `ManagedProvider` | Removed |
| `filevora/react` hook | `useAssetProgress` | `useFileProgress` |
| `filevora mcp` tool | `semantic_search_assets` | `semantic_search_files` (experimental) |
| `filevora mcp` tool | `describe_asset` | `describe_file` |

Internal database table names (`filevora_assets`, `filevora_asset_versions`, `filevora_asset_tags`, `filevora_asset_favorites`, `filevora_asset_embeddings`) are **unchanged**.

---

## 5. Error codes

| Old (`0.5.x`) | New (`1.0`) |
| --- | --- |
| `ASSET_NOT_FOUND` | `FILE_NOT_FOUND` |
| `UPLOAD_SESSION_EXPIRED` | `UPLOAD_EXPIRED` |
| `FEATURE_NOT_AVAILABLE` | Removed (managed/cloud mode removed) |
| `WORKER_NOT_RUNNING` | Removed |
| `FEATURE_REQUIRES_STORED_MODE` | Removed (missing `FILEVORA_DATABASE_URL` throws `INVALID_CONFIG`) |
| `INVALID_STORAGE_KEY` | Removed |
| `DESCRIPTION_REQUIRES_DATABASE` | Removed (missing `FILEVORA_GEMINI_API_KEY` throws `DESCRIPTION_NOT_CONFIGURED`) |

---

## 6. Changed defaults

| Behavior | Old default (`0.5.x`) | New default (`1.0`) | One-line change to keep old behavior |
| --- | --- | --- | --- |
| `POST /files/:fileId/transform` and `files.transform()` `replace` | `true` (overwrote source file in place) | `false` (preserves source file and creates a new `fileId`) | Pass `replace: true` in the transform body / `files.transform(fileId, { ..., replace: true }, ctx)` |
| `POST /retention/cleanup` on `createFilesHandler` | Always enabled | Disabled (`403 FORBIDDEN`) | Pass `allowRetentionCleanup: true` to `createFilesHandler({ ..., allowRetentionCleanup: true })` and restrict `operation === 'retention.run'` in `authorize` |

See [docs/stability.md](stability.md#audited-safe-defaults) for the complete audited safe-defaults table.

---

## 7. Removed features and options

- **Managed / cloud mode (`provider`, `cloud`, `FILES_PROVIDER`, `FILES_CLOUD_*`, `ManagedProvider`, `FEATURE_NOT_AVAILABLE`)**: removed. Filevora is a self-hosted SDK using your database, Redis, and S3-compatible bucket.
- **Dead driver/mode switches (`storage.driver`, `storage.root`, `metadata.mode`, `metadata.driver`, `metadata.filename`, `queue.driver`, `queue.pollIntervalMs`, `processing.mode: 'inline' | 'cloud'`)**: removed. Configure `database.url` (scheme picks PostgreSQL, MySQL/MariaDB, or SQLite), `queue.redisUrl`, `storage.s3`, and `processing.tempDir`.
- **`GET /assets`**: removed. Use `GET /files` (or `files.listFileIds()` in process).
- **Unused legacy webhook helpers (`signWebhook`, `verifyWebhook`, `assertWebhookTarget`)**: removed from internal diagnostics. Use `verifyWebhookSignature` from `filevora/server`.

---

## 8. Experimental features

`docs/agents/capabilities.json` introduces the `experimental` feature status: shipped and covered by automated tests, but **excluded from the 1.0 semver stability promise** (behavior, defaults, config keys, or signatures may change in minor releases). See [ADR 0030](../adr/0030-experimental-features.md).

Two features are labeled `experimental` in 1.0:

- **`semanticSearch`**: `POST /files/semantic-search`, `files.semanticSearch`, `client.semanticSearch`, MCP tool `semantic_search_files`, `FILEVORA_EMBEDDING_MODEL`, `FILEVORA_EMBEDDING_DIMENSIONS`, `FILEVORA_SEMANTIC_SEARCH_MIN_SCORE` (provisional `0.65`), `FILEVORA_SEMANTIC_SEARCH_MAX_RESULTS`.
- **`aiDiagnostics`**: `explainError(error, explainer?)`, `Explainer`, `FILEVORA_DIAGNOSTICS_AI_*` (redacting in-process hook only; no built-in LLM provider client).

---

## 9. Upgrade checklist

1. **Update environment variables**: rename all `FILES_*` variables to `FILEVORA_*` (and `FILES_REDIS_URL` to `REDIS_URL`), drop duplicates and removed variables, and update `.env` / deployment secrets.
2. **Update server config and HTTP handler**: rename `metadata` -> `database` and split `gemini` -> `descriptions` + `search`; remove dead keys so `.strict()` validation passes; update `authorize` checks from `session.*` to `upload.*`; add `allowRetentionCleanup: true` on `createFilesHandler` only if you expose `POST /retention/cleanup`.
3. **Update client, SDK, React, and MCP calls**: switch routes to `/uploads/*`, `/files/from-url`, `/files/merge-pdf`, `/public/:fileId/:version`, and `GET /files`; update payloads to `fileId`/`fileIds`/`files`/`uploadId`/`multipartUploadId`; rename SDK methods (`createUpload`, `getUpload`, `describeFile`, `createTextFile`), React hook (`useFileProgress`), and MCP tools (`semantic_search_files`, `describe_file`); add `replace: true` on any transform that intentionally overwrites in place.
4. **Update webhook consumers and progress listeners**: read `fileId` (not `assetId`), expect `schemaVersion: 1`, deduplicate retried webhook deliveries using `body.eventId`, and read `body.event` / `body.timestamp`.
5. **Update error handling**: replace `ASSET_NOT_FOUND` with `FILE_NOT_FOUND`, replace `UPLOAD_SESSION_EXPIRED` with `UPLOAD_EXPIRED`, and remove branches for removed error codes.
6. **Run database migrations**: execute `npx filevora migrate` (idempotent; existing `0.5.x` rows in `filevora_assets`, `filevora_asset_versions`, `filevora_asset_tags`, `filevora_asset_favorites`, and `filevora_asset_embeddings` are preserved losslessly).
7. **Run doctor**: execute `npx filevora doctor --json` and verify `ok: true` with zero `DOCTOR_UNKNOWN_ENV` warnings.
