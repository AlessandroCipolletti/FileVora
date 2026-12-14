# SDK API Reference

Public entry points exported by `filevora`:

| Entry point | Runtime | Purpose |
| --- | --- | --- |
| `filevora/server` | Node `>=22.13` | `createFiles(options, env?)`, server-side asset, upload, delivery, and processing APIs |
| `filevora/client` | Browser / ESM | `createUploadClient(options)` resumable uploader plus `trash` / `restore` / `purge` / `getUsage` and list `trashed` (zero Node built-ins) |
| `filevora/http` | Node / Fetch | `createFilesHandler(options)`, `handleNodeRequest(handler, req, res)` |
| `filevora/next` | Next.js App Router | `createNextHandlers(options)`, `uploadFormFile(files, form, ctx)` |
| `filevora/express` | Express | `expressMiddleware(handler)` |
| `filevora/fastify` | Fastify | `fastifyPlugin(handler)` |
| `filevora/hono` | Hono | `honoHandler(handler)` |
| `filevora/react` | React `>=18` | Headless upload/progress/usage hooks (`useUpload`, `useFileProgress`, `useUsage`) |
| `filevora/worker` | Node `>=22.13` | `runWorker(options)`, `startWorker(options)` |
| `filevora/testing` | Node `>=22.13` | `createTestFiles()`, `uploadBytes()`, `samplePng()`, `samplePdf()`, `sampleMp4()`, `assertProgress()`, `captureTelemetry()` (experimental OpenTelemetry capture) |
| `filevora/manifest` | Node / ESM | `getCapabilitiesManifest()` |
| `filevora/types` | TypeScript | Shared types (`FileRecord`, `Principal`, `UploadPolicy`, `DeliveryResult`, `DeliveryTarget`) |

## `createFiles(options, env?)`

Creates a `Files` service instance. Configuration is validated immediately against `schemas/config.schema.json`.

### Key methods on `Files`

- **Uploads**: `createUpload(input, ctx)`, `getUpload(id, ctx)`, `writePart(id, partNumber, bytes, ctx)`, `completeUpload(id, input, ctx)`, `abortUpload(id, ctx)`, `createDirectUpload(input, ctx)`, `completeDirectUpload(id, input, ctx)`, `createFromUrl(input, ctx)`, `createTextFile(input, ctx)`.
- **Files & search**: `get(id, ctx, opts?)`, `getMany(ids, ctx, opts?)`, `list(query, ctx)`, `listFileIds(query, ctx)`, `delete(id, ctx, opts?)`, `trash(id, ctx)`, `restore(id, ctx)`, `purge(id, ctx)`, `trashMany(ids, ctx)`, `restoreMany(ids, ctx)`, `emptyTrash(ctx, opts?)`, `patchAttrs(id, attrs, ctx, mode?)`, `addTags(id, tags, ctx)`, `removeTags(id, tags, ctx)`, `replaceTags(id, tags, ctx)`, `setFavorite(id, favorite, ctx)`, `setLibraryHidden(id, hidden, ctx)`, `semanticSearch(input, ctx)` *(experimental)*. Trash lifecycle details: [docs/trash.md](../trash.md) (`includeTrashed`, `list.trashed`, `delete(..., { permanent })`, `TRASH_EXPIRED`).
- **Usage**: `getUsage(ctx, { ownerId?, fresh? })`, `getUsageAll(ctx, { limit?, cursor?, fresh? })`. Response `UsageReport` (`schemaVersion: 1`). Quota counts originals + pending; see [docs/usage-and-quotas.md](../usage-and-quotas.md).
- **Delivery**: `getDeliveryUrls(id, opts, ctx)`, `signProxyUrl(id, opts, ctx)`, `mintDownloadTicket(id, opts, ctx)`, `openOriginal(token, range?, ip?)`, `openPublic(fileId, version, range?)`, `setVisibility(id, visibility, ctx)`, `revokeUrls(id, ctx)`, `getHlsUrl(id, opts, ctx)` *(experimental)*, `getHlsInfo(id, ctx)` *(experimental)*.
- **Processing**: `process(id, opts, ctx)`, `transform(id, request, ctx)` (operation `video.hls` is experimental), `reprocessFile(id, { preset?, onlyFailed?, describe? }, ctx)`, `processingSnapshot(id, ctx, opts?)`, `watchProgress(id, ctx, opts?)`, `describeFile(id, ctx)`, `mergePdfs(ids, ctx, describe?)`, `splitPdf(id, ranges, ctx, describe?)`.
- **Operations & diagnostics**: `migrate()`, `doctor()`, `retentionSweep(opts, ctx)`, `close()`. Module-level helpers from `filevora/server`: `redactConfig(config)`, `verifyWebhookSignature(input)`, and `explainError(error, explainer?)` / `Explainer` *(experimental)*.

## Experimental APIs

Features marked `experimental` in `docs/agents/capabilities.json` are shipped and tested, but excluded from the 1.0 semver stability promise (see [ADR 0030](../../adr/0030-experimental-features.md)):

- **Semantic search (`semanticSearch`)**: `files.semanticSearch(input, ctx)`, `client.semanticSearch(input)`, `SemanticSearchFilesInput`, `SemanticSearchFileHit`, `SemanticSearchFilesPage`, `POST /files/semantic-search`, and MCP tool `semantic_search_files`.
- **AI diagnostics (`aiDiagnostics`)**: `explainError(error, explainer?)`, `Explainer`, and `FILEVORA_DIAGNOSTICS_AI_*` (in-process hook only; no built-in LLM provider client).
- **HLS output (`hlsOutput`, experimental)**: guide [docs/hls.md](../hls.md), decision record [ADR 0036](../../adr/0036-hls-output.md).
  - `files.getHlsUrl(fileId, { expiresIn?, baseUrl? }, ctx): Promise<HlsUrlResult>`: master playlist URL of the file's current package. `HlsUrlResult` is `{ fileId, url, expiresAt, packageId }`. Private files: `{baseUrl}/content/hls/{token}/master.m3u8`, `expiresAt` = now + `expiresIn` (30–86400 s, default `hls.urlTtlSeconds` = 14400; out of range → `INVALID_CONFIG`). Public files: `{baseUrl}/public/{fileId}/hls/master.m3u8`, `expiresAt: null`. `baseUrl` defaults to `publicBaseUrl`. Throws `FILE_NOT_FOUND` for a missing or other-tenant file and `NOT_FOUND` when the file has no ready `hls` version. Does not update `last_accessed_at`.
  - `files.getHlsInfo(fileId, ctx): Promise<HlsInfo>`: package metadata without URLs or storage keys. `HlsInfo` extends `HlsVersionDetails` with `fileId`, `bytes` (whole package), `segmentCount` (media segments of all renditions including audio, init segments excluded), `durationMs` (or `null`), and `createdAt`. Same errors as `getHlsUrl`. Used by `filevora hls inspect` and MCP `get_hls_info`.
  - `HlsVersionDetails` (`filevora/types`): `{ packageId, segmentSeconds, segmentFormat: 'fmp4' | 'ts', audio: 'shared' | 'muxed' | 'none', renditions: Array<{ name, width, height, bitrate, codecs? }> }`. It appears as `hls` on `FileVersionInfo` (detailed views), on `DeliveryTarget` for the `hls` version (`getDeliveryUrls().versions.hls`, whose `url` is the master URL), on `ProgressVersion` in terminal progress snapshots, and in webhook bodies.
  - `files.openHlsPrivate(token, subPath, range?)` and `files.openHlsPublic(fileId, subPath, range?)` back the routes `GET /content/hls/:token/:hlsPath` and `GET /public/:fileId/hls/:hlsPath`; hosts use `createFilesHandler` rather than calling them. They return `HlsDeliveryResult` (`filevora/types`, also re-exported with the other HLS types from `filevora/server`): `{ kind: 'redirect', location, cacheControl }` or `{ kind: 'body', status: 200 | 206, body, contentType, contentLength, contentRange?, cacheControl, acceptRanges? }`.
  - `transform` operation `video.hls`, preset `video-hls` (`listPresets()` marks HLS presets `experimental: true`), version `hls`, job type `hls`, `reprocessFile(id, { preset: 'video-hls' })`, `hls.*` options, and the optional `hlsPackagesDeleted` count on `RetentionReport`.

- **Observability (`observability`, experimental OpenTelemetry traces and metrics)**: guide [docs/observability.md](../observability.md), decision record [ADR 0037](../../adr/0037-observability-opentelemetry.md), catalog [docs/reference/telemetry.md](telemetry.md).
  - `createFiles({ telemetry: { enabled?, tracerProvider?, meterProvider?, recordIds?, recordTenant?, metricTenantAttribute?, segmentSpans?, propagateWebhooks?, setupModule? } })`: defaults `true`, global providers, `true`, `false`, `false`, `false`, `false`, unset ([docs/configuration.md](../configuration.md)). `tracerProvider` / `meterProvider` are typed structurally (`{ getTracer(name, version?, options?) }` / `{ getMeter(name, version?, options?) }`), so the declarations never require `@opentelemetry/api`; real providers satisfy them. They are code-only and never forwarded to the worker child. Types from `filevora/server`: `TelemetryOptions` (the whole `telemetry` section), `TelemetryTracerProvider`, `TelemetryMeterProvider`.
  - `captureTelemetry(options?): Promise<CapturedTelemetry>` from `filevora/testing`: in-memory capture for host tests. `options`: `{ global?: boolean; resolveFrom?: string | URL }`. Returns `{ tracerProvider, meterProvider, spans(): CapturedSpan[], spanNames(): string[], metrics(): Promise<CapturedMetric[]>, reset(): Promise<void>, stop(): Promise<void> }`. Needs `@opentelemetry/api`, `@opentelemetry/sdk-trace` (SDK 3.x) or `@opentelemetry/sdk-trace-base` (SDK 2.x), `@opentelemetry/sdk-metrics`, and `@opentelemetry/context-async-hooks` as dev dependencies of the test; throws `INVALID_CONFIG` naming the missing ones. Types `CapturedTelemetry`, `CapturedSpan`, `CapturedMetric`, `CapturedMetricPoint`, `CaptureTelemetryOptions` are structural. Example: [docs/observability.md](../observability.md#capturetelemetry-in-your-tests).
  - `filevora worker --telemetry-setup <module>` and the doctor checks `otel-api`, `otel-providers`, `otel-privacy`, `otel-worker-setup` ([docs/agents/doctor.md](../agents/doctor.md)); manifest `catalog.telemetry`.

## Storage driver

`StorageDriver` (exported from `filevora/types`) has an optional `deleteObjects(keys): Promise<StorageBatchDeleteResult>` (since 1.4.0, not experimental). The S3 driver sends `DeleteObjects` with up to 1000 keys per request and returns per-key failures in `errors` instead of throwing; missing keys count as deleted. A host driver without it keeps working: Filevora calls `deleteObject` key by key with bounded concurrency. See [adapter contracts](adapter-contracts.md).
