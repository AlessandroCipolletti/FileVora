# Adapter Contracts

Filevora separates object bytes, asset metadata, and job execution behind three infrastructure contracts (see [ADR 0023](../../adr/0023-stored-s3-redis.md)).

## Object storage (`StorageDriver`)

- **Supported backend**: S3 and S3-compatible services (MinIO, Cloudflare R2, Backblaze B2, DigitalOcean Spaces) via `@aws-sdk/client-s3`. Local filesystem storage is unsupported.
- **Key layout**: `{tenantHash}/{fileId}_{version}.{ext}`. Keys are deterministic and never derived from user-supplied paths.
- **Operations**: `putObject`, `getObject` (with optional byte range), `headObject`, `deleteObject`, multipart upload initiation/part/completion, and presigned `GET` / `PUT` URLs.
- **Batched delete** (optional `deleteObjects(keys)`): the S3 driver sends `DeleteObjects` with up to 1000 keys per request and returns per-key failures instead of throwing; a host driver without it is called with `deleteObject` key by key.

## Metadata (`FILEVORA_DATABASE_URL`)

- **Supported backends**: PostgreSQL (`postgres://` / `postgresql://`, requires `pg`), MySQL/MariaDB (`mysql://` / `mariadb://`, requires `mysql2`), and SQLite (`sqlite://` or file path; single-host only, requires `singleHostAcknowledged: true` in `production`).
- **Tables**: `filevora_assets`, `filevora_asset_versions`, `filevora_asset_tags`, `filevora_asset_favorites`, `filevora_asset_embeddings`.
- **Invariants**: The asset registry always lives in the host SQL database, never in Redis. Every query is scoped to `principal.tenantId`.

## Queue & worker (`REDIS_URL`)

- **Supported backend**: BullMQ on Redis (`REDIS_URL`).
- **Scope**: Queues encoding, transform, PDF, retention, and optional description jobs; optionally caches signed delivery URL maps under `filevora:delivery:`.
- **Execution**: In production, run `npx filevora worker` in a separate process (`processing.mode: "distributed"` or `"worker"`). `processing.mode: "sync"` is only allowed when `env: "test"` (used by `filevora/testing`).
