# REST API Reference

All HTTP routes are served by `createFilesHandler()` from `filevora/http` (mounted under `basePath`, e.g. `/api/files`). The machine-readable OpenAPI 3.1 specification is generated from `packages/filevora/src/http/route-table.ts` at [`schemas/openapi.json`](../../schemas/openapi.json).

## Authentication

- **Principal routes** require `authenticate(request)` to return `{ id, tenantId }` and `authorize({ principal, operation, request })` to return `true`. Missing auth returns `401 UNAUTHORIZED`; denied authorization returns `403 FORBIDDEN`.
- **Token routes** (`GET /content/:token`) verify the HMAC-signed delivery token directly without calling `authenticate`.
- **Public routes** (`GET /public/:assetId/:version`) require `defaults.allowPublicFiles: true` and `visibility: "public"` on the asset.
- **Health route** (`GET /health` when `health: true`) returns the `doctor()` JSON report (`200` when `ok: true`, `503` otherwise) without authentication.

## Routes

<!-- routes:start -->
| Method | Path | Operation | Auth |
| --- | --- | --- | --- |
| `POST` | `/sessions` | `session.create` | `principal` |
| `GET` | `/sessions/:sessionId` | `session.read` | `principal` |
| `PUT` | `/sessions/:sessionId/parts/:partNumber` | `session.write` | `principal` |
| `POST` | `/sessions/:sessionId/complete` | `session.complete` | `principal` |
| `POST` | `/sessions/:sessionId/abort` | `session.abort` | `principal` |
| `GET` | `/assets` | `file.list` | `principal` |
| `POST` | `/retention/cleanup` | `retention.run` | `principal` |
| `POST` | `/assets/from-url` | `file.import` | `principal` |
| `POST` | `/files/text` | `file.import` | `principal` |
| `POST` | `/files/batch` | `file.read` | `principal` |
| `GET` | `/files` | `file.list` | `principal` |
| `POST` | `/files/semantic-search` | `file.list` | `principal` |
| `GET` | `/files/:fileId` | `file.read` | `principal` |
| `DELETE` | `/files/:fileId` | `file.delete` | `principal` |
| `GET` | `/files/:fileId/versions` | `delivery.sign` | `principal` |
| `POST` | `/uploads/direct` | `session.create` | `principal` |
| `POST` | `/uploads/direct/:sessionId/complete` | `session.complete` | `principal` |
| `POST` | `/pdf/merge` | `process.request` | `principal` |
| `POST` | `/files/:fileId/split` | `process.request` | `principal` |
| `POST` | `/files/:fileId/describe` | `process.request` | `principal` |
| `POST` | `/files/:fileId/transform` | `process.request` | `principal` |
| `GET` | `/files/:fileId/progress` | `job.read` | `principal` |
| `POST` | `/files/:fileId/delivery` | `delivery.sign` | `principal` |
| `PATCH` | `/files/:fileId/attrs` | `file.visibility` | `principal` |
| `PUT` | `/files/:fileId/attrs` | `file.visibility` | `principal` |
| `PUT` | `/files/:fileId/tags` | `file.visibility` | `principal` |
| `POST` | `/files/:fileId/tags` | `file.visibility` | `principal` |
| `DELETE` | `/files/:fileId/tags` | `file.visibility` | `principal` |
| `PUT` | `/files/:fileId/favorite` | `file.visibility` | `principal` |
| `PUT` | `/files/:fileId/library-hidden` | `file.visibility` | `principal` |
| `POST` | `/files/:fileId/proxy` | `delivery.sign` | `principal` |
| `POST` | `/files/:fileId/download-ticket` | `delivery.sign` | `principal` |
| `PUT` | `/files/:fileId/visibility` | `file.visibility` | `principal` |
| `POST` | `/files/:fileId/revoke-urls` | `delivery.revoke` | `principal` |
| `GET` | `/public/:assetId/:version` | `delivery.sign` | `token` |
| `GET` | `/content/:token` | `delivery.sign` | `token` |
| `GET` | `/health` | `health` | `none` |
<!-- routes:end -->
