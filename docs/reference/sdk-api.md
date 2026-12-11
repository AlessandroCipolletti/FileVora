# SDK API Reference

Public entry points exported by `filevora`:

| Entry point | Runtime | Purpose |
| --- | --- | --- |
| `filevora/server` | Node `>=22.13` | `createFiles(options, env?)`, server-side asset, upload, delivery, and processing APIs |
| `filevora/client` | Browser / ESM | `createUploadClient(options)` resumable uploader (zero Node built-ins) |
| `filevora/http` | Node / Fetch | `createFilesHandler(options)`, `handleNodeRequest(handler, req, res)` |
| `filevora/next` | Next.js App Router | `createNextHandlers(options)`, `uploadFormFile(files, form, ctx)` |
| `filevora/express` | Express | `expressMiddleware(handler)` |
| `filevora/fastify` | Fastify | `fastifyPlugin(handler)` |
| `filevora/hono` | Hono | `honoHandler(handler)` |
| `filevora/react` | React `>=18` | Headless upload/progress hooks |
| `filevora/worker` | Node `>=22.13` | `runWorker(options)`, `startWorker(options)` |
| `filevora/testing` | Node `>=22.13` | `createTestFiles()`, `uploadBytes()`, `samplePng()`, `samplePdf()`, `sampleMp4()`, `assertProgress()` |
| `filevora/manifest` | Node / ESM | `getCapabilitiesManifest()` |
| `filevora/types` | TypeScript | Shared types (`FileRecord`, `Principal`, `UploadPolicy`, `DeliveryResult`, `DeliveryTarget`) |

## `createFiles(options, env?)`

Creates a `Files` service instance. Configuration is validated immediately against `schemas/config.schema.json`.

### Key methods on `Files`

- **Uploads**: `createUploadSession(input, ctx)`, `getUploadSession(id, ctx)`, `writePart(id, partNumber, bytes, ctx)`, `completeUpload(id, input, ctx)`, `abortUpload(id, ctx)`, `createDirectUpload(input, ctx)`, `completeDirectUpload(id, input, ctx)`, `createFromUrl(input, ctx)`, `createTextAsset(input, ctx)`.
- **Assets & search**: `get(id, ctx, opts?)`, `getMany(ids, ctx)`, `list(query, ctx)`, `listAssetIds(query, ctx)`, `delete(id, ctx)`, `patchAttrs(id, attrs, ctx, mode?)`, `addTags(id, tags, ctx)`, `removeTags(id, tags, ctx)`, `replaceTags(id, tags, ctx)`, `setFavorite(id, favorite, ctx)`, `setLibraryHidden(id, hidden, ctx)`, `semanticSearch(input, ctx)`.
- **Delivery**: `getDeliveryUrls(id, opts, ctx)`, `signProxyUrl(id, opts, ctx)`, `mintDownloadTicket(id, opts, ctx)`, `openOriginal(token, range?, ip?)`, `openPublic(assetId, version, range?)`, `setVisibility(id, visibility, ctx)`, `revokeUrls(id, ctx)`.
- **Processing**: `process(id, opts, ctx)`, `transform(id, request, ctx)`, `processingSnapshot(id, ctx, opts?)`, `watchProgress(id, ctx, opts?)`, `describeAsset(id, ctx)`, `mergePdfs(ids, ctx, describe?)`, `splitPdf(id, ranges, ctx, describe?)`.
- **Operations**: `migrate()`, `doctor()`, `retentionSweep(opts, ctx)`, `close()`.
