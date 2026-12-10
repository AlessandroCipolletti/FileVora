# Architecture

Filevora is one npm package. Public imports:

| Import | Runs in | Responsibility |
| --- | --- | --- |
| `filevora/server` | Node | Configuration, uploads, processing, and delivery |
| `filevora/http` | Node | Host-authenticated HTTP adapter |
| `filevora/client` | Browser | Upload helper. No server secrets |
| `filevora/worker` | Node | BullMQ job processor. Not started on import |
| `filevora/types` | Either | Shared types |
| `filevora/testing` | Node | SQLite, an in-process S3 emulator, and synchronous processing for tests |
| `filevora/manifest` | Node | The capability manifest |
| `filevora/next`, `filevora/express`, `filevora/fastify`, `filevora/hono` | Node | Framework adapters. No UI |
| `filevora/react` | Browser | `useUpload` and `useAssetProgress`. No UI components |

The host application owns identity and business records. Filevora owns bytes, upload sessions, versions, and jobs.

Object bytes are S3 or MinIO. There is no filesystem object store. Metadata is the host database: PostgreSQL, MySQL or MariaDB, or SQLite. Processing jobs are BullMQ on `REDIS_URL`. `provider: "managed"` and `provider: "hybrid"` throw `FEATURE_NOT_AVAILABLE`.

Importing the SDK does not spawn a worker. `createFiles` validates configuration and opens the database on the first call. Run `filevora worker` as a separate process. See `adr/0023-stored-s3-redis.md`.
