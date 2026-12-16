# REST API Reference

All HTTP routes are served by `createFilesHandler()` from `filevora/http` (mounted under `basePath`, e.g. `/api/files`). The machine-readable OpenAPI 3.1 specification is generated from `packages/filevora/src/http/route-table.ts` at [`schemas/openapi.json`](../../schemas/openapi.json).

## Authentication

- **Principal routes** require `authenticate(request)` to return `{ id, tenantId }` and `authorize({ principal, operation, request })` to return `true`. Missing auth returns `401 UNAUTHORIZED`; denied authorization returns `403 FORBIDDEN`.
- **Token routes** (`GET /content/:token`) verify the HMAC-signed delivery token directly without calling `authenticate`.
- **Public routes** (`GET /public/:fileId/:version`) require `defaults.allowPublicFiles: true` and `visibility: "public"` on the asset.
- **Health route** (`GET /health` when `health: true`) returns the `doctor()` JSON report (`200` when `ok: true`, `503` otherwise) without authentication.

## Routes

<!-- routes:start -->
| Method | Path | Operation | Auth | Stability |
| --- | --- | --- | --- | --- |
| `POST` | `/uploads` | `upload.create` | `principal` | `stable` |
| `POST` | `/uploads/direct` | `upload.create` | `principal` | `stable` |
| `POST` | `/uploads/direct/:uploadId/complete` | `upload.complete` | `principal` | `stable` |
| `GET` | `/uploads/:uploadId` | `upload.read` | `principal` | `stable` |
| `PUT` | `/uploads/:uploadId/parts/:partNumber` | `upload.write` | `principal` | `stable` |
| `POST` | `/uploads/:uploadId/complete` | `upload.complete` | `principal` | `stable` |
| `POST` | `/uploads/:uploadId/abort` | `upload.abort` | `principal` | `stable` |
| `POST` | `/retention/cleanup` | `retention.run` | `principal` | `stable` |
| `POST` | `/files/from-url` | `file.import` | `principal` | `stable` |
| `POST` | `/files/text` | `file.import` | `principal` | `stable` |
| `POST` | `/files/batch` | `file.read` | `principal` | `stable` |
| `POST` | `/files/trash` | `file.trash` | `principal` | `stable` |
| `POST` | `/files/restore` | `file.restore` | `principal` | `stable` |
| `POST` | `/trash/empty` | `trash.empty` | `principal` | `stable` |
| `GET` | `/usage` | `usage.read` | `principal` | `stable` |
| `GET` | `/jobs` | `jobs.read` | `principal` | `stable` |
| `POST` | `/jobs/retry` | `jobs.retry.bulk` | `principal` | `stable` |
| `GET` | `/jobs/:jobId` | `jobs.read` | `principal` | `stable` |
| `POST` | `/jobs/:jobId/retry` | `jobs.retry` | `principal` | `stable` |
| `POST` | `/jobs/:jobId/cancel` | `jobs.cancel` | `principal` | `stable` |
| `GET` | `/events` | `events.read` | `principal` | `stable` |
| `GET` | `/events/stream` | `events.read` | `principal` | `stable` |
| `POST` | `/files/:fileId/reprocess` | `files.reprocess` | `principal` | `stable` |
| `POST` | `/folders` | `folder.create` | `principal` | `stable` |
| `GET` | `/folders/contents` | `folder.contents` | `principal` | `stable` |
| `GET` | `/folders` | `folder.list` | `principal` | `stable` |
| `PATCH` | `/folders/:folderId/parent` | `folder.move` | `principal` | `stable` |
| `PATCH` | `/folders/:folderId` | `folder.rename` | `principal` | `stable` |
| `DELETE` | `/folders/:folderId` | `folder.delete` | `principal` | `stable` |
| `POST` | `/folders/:folderId/trash` | `folder.trash` | `principal` | `stable` |
| `POST` | `/folders/:folderId/restore` | `folder.restore` | `principal` | `stable` |
| `GET` | `/files` | `file.list` | `principal` | `stable` |
| `GET` | `/files/duplicates` | `dedup.report` | `principal` | `stable` |
| `POST` | `/files/semantic-search` | `file.list` | `principal` | `experimental` |
| `POST` | `/files/bulk/trash` | `bulk.trash` | `principal` | `stable` |
| `POST` | `/files/bulk/restore` | `bulk.restore` | `principal` | `stable` |
| `POST` | `/files/bulk/purge` | `bulk.purge` | `principal` | `stable` |
| `POST` | `/files/bulk/tags` | `bulk.tags` | `principal` | `stable` |
| `POST` | `/files/bulk/attrs` | `bulk.attrs` | `principal` | `stable` |
| `POST` | `/files/bulk/visibility` | `bulk.visibility` | `principal` | `stable` |
| `POST` | `/files/bulk/favorite` | `bulk.favorite` | `principal` | `stable` |
| `POST` | `/files/bulk/library-hidden` | `bulk.libraryHidden` | `principal` | `stable` |
| `POST` | `/files/bulk/reprocess` | `bulk.reprocess` | `principal` | `stable` |
| `POST` | `/files/archive` | `archive.create` | `principal` | `stable` |
| `GET` | `/bulk/:bulkId` | `bulk.read` | `principal` | `stable` |
| `GET` | `/archives/:archiveId` | `archive.read` | `principal` | `stable` |
| `POST` | `/archives/:archiveId/cancel` | `archive.cancel` | `principal` | `stable` |
| `GET` | `/files/:fileId/duplicates` | `file.read` | `principal` | `stable` |
| `GET` | `/files/:fileId` | `file.read` | `principal` | `stable` |
| `DELETE` | `/files/:fileId` | `file.delete` | `principal` | `stable` |
| `POST` | `/files/:fileId/trash` | `file.trash` | `principal` | `stable` |
| `PATCH` | `/files/:fileId/parent` | `file.move` | `principal` | `stable` |
| `PATCH` | `/files/:fileId/name` | `file.rename` | `principal` | `stable` |
| `PUT` | `/files/:fileId/focus` | `file.focus` | `principal` | `stable` |
| `POST` | `/files/:fileId/restore` | `file.restore` | `principal` | `stable` |
| `POST` | `/files/:fileId/purge` | `file.purge` | `principal` | `stable` |
| `GET` | `/files/:fileId/versions` | `delivery.sign` | `principal` | `stable` |
| `POST` | `/files/merge-pdf` | `process.request` | `principal` | `stable` |
| `POST` | `/files/:fileId/split` | `process.request` | `principal` | `stable` |
| `POST` | `/files/:fileId/describe` | `process.request` | `principal` | `stable` |
| `POST` | `/files/:fileId/transform` | `process.request` | `principal` | `stable` |
| `GET` | `/files/:fileId/progress` | `job.read` | `principal` | `stable` |
| `POST` | `/files/:fileId/delivery` | `delivery.sign` | `principal` | `stable` |
| `PATCH` | `/files/:fileId/attrs` | `file.visibility` | `principal` | `stable` |
| `PUT` | `/files/:fileId/attrs` | `file.visibility` | `principal` | `stable` |
| `PUT` | `/files/:fileId/tags` | `file.visibility` | `principal` | `stable` |
| `POST` | `/files/:fileId/tags` | `file.visibility` | `principal` | `stable` |
| `DELETE` | `/files/:fileId/tags` | `file.visibility` | `principal` | `stable` |
| `PUT` | `/files/:fileId/favorite` | `file.visibility` | `principal` | `stable` |
| `PUT` | `/files/:fileId/library-hidden` | `file.visibility` | `principal` | `stable` |
| `POST` | `/files/:fileId/proxy` | `delivery.sign` | `principal` | `stable` |
| `POST` | `/files/:fileId/download-ticket` | `delivery.sign` | `principal` | `stable` |
| `PUT` | `/files/:fileId/visibility` | `file.visibility` | `principal` | `stable` |
| `POST` | `/files/:fileId/revoke-urls` | `delivery.revoke` | `principal` | `stable` |
| `GET` | `/content/hls/:token/:hlsPath` | `delivery.sign` | `token` | `experimental` |
| `GET` | `/public/:fileId/hls/:hlsPath` | `delivery.sign` | `token` | `experimental` |
| `GET` | `/public/:fileId/:version` | `delivery.sign` | `token` | `stable` |
| `GET` | `/content/archive/:token` | `delivery.sign` | `token` | `stable` |
| `GET` | `/content/:token` | `delivery.sign` | `token` | `stable` |
| `GET` | `/health` | `health` | `none` | `stable` |
<!-- routes:end -->

## HLS route notes (experimental)

- Both HLS routes also answer `HEAD`. `GET /public/:fileId/hls` (no sub-path) answers `302 Location: hls/master.m3u8` when the public file has a ready package.
- `:hlsPath` is an allowlist (`master.m3u8`, `{rendition}/index.m3u8`, `{rendition}/init_N.mp4`, `{rendition}/seg_NNNNN.m4s|.ts`). Any other path and any query string answer `403 DELIVERY_NOT_FOUND`.
- Segments answer `302` to a presigned storage URL (`hls.segmentDelivery: 'redirect'`, default) or stream with `Range` support (`'proxy'`). `/content/:token` never serves the `hls` version.
- Headers, token rules, and error codes: [docs/hls.md](../hls.md#delivery).

## Folder filters

- `GET /files` with no `parent` query returns every file in the tenant, including files inside folders and files whose folder is trashed. An absent `parent` does not mean the root.
- `parent=root` lists files at the root. A folder id lists files in that folder.
- The browser read of one folder is `GET /folders/contents`. Trash hides a folder and keeps children's `parent_id`. `DELETE /folders/:folderId` reattaches children and ignores `trash.enabled`. A child folder name already used at the destination returns `FOLDER_NAME_TAKEN` and writes nothing. Guide: [docs/agents/folders.md](../agents/folders.md).

## Trash query notes

- `DELETE /files/:fileId?permanent=true` forces permanent delete (legal erasure) even when `trash.enabled` is true. Default DELETE stays permanent while `trash.enabled` is false.
- `GET /files?trashed=exclude|include|only` (default `exclude`); sort `trashedAt` for the trash view. `GET /files/:fileId?trashed=include` reads a trashed row.
- Full lifecycle: [docs/trash.md](../trash.md).

## Content dedup notes

- `dedup.mode` defaults to `off` (`store`). Set `share` or `return-existing` in config or pass `onDuplicate` on `POST /uploads`, direct upload create, `POST /files/from-url`, and `POST /files/text`.
- `GET /files/duplicates` is registered **before** `GET /files/:fileId` so `duplicates` is not treated as a file id. Authorize `dedup.report`.
- `GET /files/:fileId/duplicates` uses `file.read` and returns only readable matches.
- `GET /files?checksum=<64-char SHA-256 hex>` filters the library by exact checksum (same rules as list).
- Full behavior, instant upload, erasure, and backfill: [docs/dedup.md](../dedup.md).

## Usage query notes

- `GET /usage` is top-level (not under `/files`) so it cannot collide with `/files/:fileId`. Query `ownerId` and `fresh=true`.
- Authorize `usage.read`. When `ownerId` differs from the principal's id, the handler also requires `usage.read.owner` (deny → 403).
- Response `UsageReport` (`schemaVersion: 1`): use `quota.usedBytes` against the plan limit; `storage` for physical footprint; `byType` matches list `type`; `trash` is still counted in quota until purge. See [docs/usage-and-quotas.md](../usage-and-quotas.md).
