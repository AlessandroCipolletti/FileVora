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
| `filevora/testing` | Node `>=22.13` | `createTestFiles()`, `uploadBytes()`, `samplePng()`, `samplePdf()`, `sampleMp4()`, `assertProgress()` |
| `filevora/manifest` | Node / ESM | `getCapabilitiesManifest()` |
| `filevora/types` | TypeScript | Shared types (`FileRecord`, `Principal`, `UploadPolicy`, `DeliveryResult`, `DeliveryTarget`) |

## `createFiles(options, env?)`

Creates a `Files` service instance. Configuration is validated immediately against `schemas/config.schema.json`.

### Key methods on `Files`

- **Uploads**: `createUpload(input, ctx)`, `getUpload(id, ctx)`, `writePart(id, partNumber, bytes, ctx)`, `completeUpload(id, input, ctx)`, `abortUpload(id, ctx)`, `createDirectUpload(input, ctx)`, `completeDirectUpload(id, input, ctx)`, `createFromUrl(input, ctx)`, `createTextFile(input, ctx)`.
- **Files & search**: `get(id, ctx, opts?)`, `getMany(ids, ctx, opts?)`, `list(query, ctx)`, `listFileIds(query, ctx)`, `delete(id, ctx, opts?)`, `trash(id, ctx)`, `restore(id, ctx)`, `purge(id, ctx)`, `trashMany(ids, ctx)`, `restoreMany(ids, ctx)`, `emptyTrash(ctx, opts?)`, `patchAttrs(id, attrs, ctx, mode?)`, `addTags(id, tags, ctx)`, `removeTags(id, tags, ctx)`, `replaceTags(id, tags, ctx)`, `setFavorite(id, favorite, ctx)`, `setLibraryHidden(id, hidden, ctx)`, `semanticSearch(input, ctx)` *(experimental)*. Trash lifecycle details: [docs/trash.md](../trash.md) (`includeTrashed`, `list.trashed`, `delete(..., { permanent })`, `TRASH_EXPIRED`).
- **Usage**: `getUsage(ctx, { ownerId?, fresh? })`, `getUsageAll(ctx, { limit?, cursor?, fresh? })`. Response `UsageReport` (`schemaVersion: 1`). Quota counts originals + pending; see [docs/usage-and-quotas.md](../usage-and-quotas.md).
- **Delivery**: `getDeliveryUrls(id, opts, ctx)`, `signProxyUrl(id, opts, ctx)`, `mintDownloadTicket(id, opts, ctx)`, `openOriginal(token, range?, ip?)`, `openPublic(fileId, version, range?)`, `setVisibility(id, visibility, ctx)`, `revokeUrls(id, ctx)`.
- **Processing**: `process(id, opts, ctx)`, `transform(id, request, ctx)`, `processingSnapshot(id, ctx, opts?)`, `watchProgress(id, ctx, opts?)`, `describeFile(id, ctx)`, `mergePdfs(ids, ctx, describe?)`, `splitPdf(id, ranges, ctx, describe?)`.
- **Operations & diagnostics**: `migrate()`, `doctor()`, `retentionSweep(opts, ctx)`, `close()`. Module-level helpers from `filevora/server`: `redactConfig(config)`, `verifyWebhookSignature(input)`, and `explainError(error, explainer?)` / `Explainer` *(experimental)*.

## Experimental APIs

Features marked `experimental` in `docs/agents/capabilities.json` are shipped and tested, but excluded from the 1.0 semver stability promise (see [ADR 0030](../../adr/0030-experimental-features.md)):

- **Semantic search (`semanticSearch`)**: `files.semanticSearch(input, ctx)`, `client.semanticSearch(input)`, `SemanticSearchFilesInput`, `SemanticSearchFileHit`, `SemanticSearchFilesPage`, `POST /files/semantic-search`, and MCP tool `semantic_search_files`.
- **AI diagnostics (`aiDiagnostics`)**: `explainError(error, explainer?)`, `Explainer`, and `FILEVORA_DIAGNOSTICS_AI_*` (in-process hook only; no built-in LLM provider client).
