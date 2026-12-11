# REST API Reference

All HTTP routes are served by `createFilesHandler()` from `filevora/http` (mounted under `basePath`, e.g. `/api/files`). The machine-readable OpenAPI 3.1 specification is generated from `packages/filevora/src/http/route-table.ts` at [`schemas/openapi.json`](../../schemas/openapi.json).

## Authentication

- **Principal routes** require `authenticate(request)` to return `{ id, tenantId }` and `authorize({ principal, operation, request })` to return `true`. Missing auth returns `401 UNAUTHORIZED`; denied authorization returns `403 FORBIDDEN`.
- **Token routes** (`GET /content/:token`) verify the HMAC-signed delivery token directly without calling `authenticate`.
- **Public routes** (`GET /public/:assetId/:version`) require `defaults.allowPublicFiles: true` and `visibility: "public"` on the asset.
- **Health route** (`GET /health` when `health: true`) returns the `doctor()` JSON report (`200` when `ok: true`, `503` otherwise) without authentication.

## Route groups

- **Resumable uploads**: `POST /sessions`, `GET /sessions/:sessionId`, `PUT /sessions/:sessionId/parts/:partNumber`, `POST /sessions/:sessionId/complete`, `DELETE /sessions/:sessionId`.
- **Direct-to-S3 uploads**: `POST /direct-uploads`, `POST /direct-uploads/:sessionId/complete`.
- **Asset creation**: `POST /assets/from-url`, `POST /files/text`.
- **Asset listing & lookup**: `GET /assets`, `GET /files`, `POST /files/batch`, `POST /files/semantic-search`, `GET /files/:fileId`, `DELETE /files/:fileId`.
- **Progress & versions**: `GET /files/:fileId/progress` (SSE by default; JSON with `Accept: application/json`), `GET /files/:fileId/versions`, `POST /files/:fileId/delivery`, `POST /files/:fileId/proxy`, `POST /files/:fileId/download-ticket`.
- **Processing & transforms**: `POST /files/:fileId/transform`, `POST /files/:fileId/describe`, `POST /files/:fileId/split`, `POST /pdfs/merge`.
- **Metadata & visibility**: `PATCH /files/:fileId/attrs`, `PUT /files/:fileId/attrs`, `PUT /files/:fileId/tags`, `POST /files/:fileId/tags`, `DELETE /files/:fileId/tags`, `PUT /files/:fileId/favorite`, `PUT /files/:fileId/library-hidden`, `PUT /files/:fileId/visibility`, `POST /files/:fileId/revoke-urls`.
- **Maintenance**: `POST /retention/cleanup`.
