# 0028 — Public Naming and HTTP Routes for 1.0

- **Status:** Accepted
- **Date:** 2026-12-11
- **Context:** Filevora 1.0 preparation (Workstream 2)

## Context

Prior to 1.0, Filevora's public HTTP routes, payload fields, TypeScript types, SDK methods, React hooks, MCP tools, and error codes mixed three overlapping vocabularies: `session` (`/sessions`, `UploadSession`, `createUploadSession`), `asset` (`/assets`, `assetId`, `assetIds`, `ASSET_NOT_FOUND`, `useAssetProgress`, `semantic_search_assets`), and `file` (`/files`, `FileRecord`, `createFiles`). In addition, `POST /retention/cleanup` was exposed on the HTTP handler without an explicit handler-level opt-in, and several error codes from pre-ADR-0023 modes (`FEATURE_REQUIRES_STORED_MODE`, `DESCRIPTION_REQUIRES_DATABASE`, `WORKER_NOT_RUNNING`, `INVALID_STORAGE_KEY`) were dead.

## Decision

1. **Standardize HTTP routes on `/uploads/*` and `/files/*`:**
   - `POST /sessions` -> `POST /uploads`
   - `GET /sessions/:sessionId` -> `GET /uploads/:uploadId`
   - `PUT /sessions/:sessionId/parts/:partNumber` -> `PUT /uploads/:uploadId/parts/:partNumber`
   - `POST /sessions/:sessionId/complete` -> `POST /uploads/:uploadId/complete`
   - `POST /sessions/:sessionId/abort` -> `POST /uploads/:uploadId/abort` (kept as `POST .../abort` to mirror `POST .../complete`)
   - `POST /uploads/direct` and `POST /uploads/direct/:uploadId/complete` are registered before `/uploads/:uploadId` in `HTTP_ROUTES` so static `direct` never collides with `:uploadId`.
   - Remove `GET /assets` (`GET /files` is the single list route).
   - `POST /assets/from-url` -> `POST /files/from-url`
   - `POST /pdf/merge` -> `POST /files/merge-pdf`
   - `GET /public/:assetId/:version` -> `GET /public/:fileId/:version`
   - All `:assetId` path params become `:fileId`; all `:sessionId` path params become `:uploadId`.

2. **Standardize public vocabulary on `file` and `upload`:**
   - Request/response bodies use `fileId`, `fileIds`, `sourceFileId`, `sourceFileIds`, `files`, and `uploadId` (with `multipartUploadId` for S3's own multipart upload ID in `DirectUploadGrant`).
   - Progress events (`ProgressEvent`, SSE, webhooks) carry `fileId` only (removing duplicate `assetId`).
   - `FileOperation` uses `upload.create`, `upload.read`, `upload.write`, `upload.complete`, `upload.abort`.
   - SDK types and methods: `Upload` (was `UploadSession`), `createUpload` (was `createUploadSession`), `getUpload` (was `getUploadSession`), `describeFile` (was `describeAsset`), `createTextFile` (was `createTextAsset`). `Files`, `createFiles`, and `FileRecord` remain unchanged.
   - React hook: `useFileProgress` (was `useAssetProgress`).
   - MCP tools: `semantic_search_files` (was `semantic_search_assets`) and `describe_file` (was `describe_asset`).
   - Internal database table names (`filevora_assets`, `filevora_asset_versions`, `filevora_asset_tags`, `filevora_asset_favorites`, `filevora_asset_embeddings`) remain unchanged.

3. **Clean up error codes:**
   - Rename `ASSET_NOT_FOUND` -> `FILE_NOT_FOUND`. Keep `NOT_FOUND` for unknown routes/uploads/generic resources and `FILE_NOT_FOUND` for missing files in a tenant.
   - Rename `UPLOAD_SESSION_EXPIRED` -> `UPLOAD_EXPIRED` to align with `UPLOAD_PART_MISSING` and `UPLOAD_SIZE_MISMATCH`.
   - Remove dead error codes: `WORKER_NOT_RUNNING`, `FEATURE_REQUIRES_STORED_MODE`, `INVALID_STORAGE_KEY`, `DESCRIPTION_REQUIRES_DATABASE`.

4. **Gate `POST /retention/cleanup`:**
   - `createFilesHandler` adds `allowRetentionCleanup?: boolean` defaulting to `false`. When disabled, `POST /retention/cleanup` returns `403 FORBIDDEN`. When opted in (`allowRetentionCleanup: true`), `authorize` is still required with `operation: 'retention.run'`.

## Consequences

- Breaking change for pre-1.0 callers using `/sessions`, `/assets`, `/pdf/merge`, `assetId`/`assetIds`, `createUploadSession`, `useAssetProgress`, `ASSET_NOT_FOUND`, or `UPLOAD_SESSION_EXPIRED`.
- Single, predictable vocabulary across HTTP, SDK, React, MCP, error codes, and generated OpenAPI/manifest schemas.
