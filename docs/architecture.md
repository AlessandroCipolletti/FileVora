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
| `filevora/react` | Browser | `useUpload`, `useFileProgress`, `useUsage`, `useBulkOperation`, `usePlaceholder`. No UI components |

The host application owns identity and business records. Filevora owns bytes, upload sessions, versions, and jobs.

Object bytes are S3 or MinIO. There is no filesystem object store. Metadata is the host database: PostgreSQL, MySQL or MariaDB, or SQLite. Processing jobs are BullMQ on `REDIS_URL`.

Importing the SDK does not spawn a worker. `createFiles` validates configuration and opens the database on the first call. Run `filevora worker` as a separate process. See `adr/0023-stored-s3-redis.md`.

## Internal modules

These files are not a public import path. Hosts keep using `filevora/server`, `filevora/http`, and the other entry points above. The barrels re-export the same names.

| Area | Barrel | Where the work lives |
| --- | --- | --- |
| Server operations | `src/server/service.ts` | `src/server/service-*.ts`. `FileService` delegates. Dedup after verification is `src/server/dedup-verify.ts`. |
| HTTP | `src/http/index.ts` | Handlers in `src/http/routes/`. Route list in `src/http/route-specs/`, concatenated by `src/http/route-table.ts`. Request parsing is `src/http/read-request.ts`. Content and HLS responses are `src/http/send-content.ts`. |
| Doctor | `src/diagnostics/doctor.ts` | Checks in `src/diagnostics/checks/`. |
| Worker | `src/worker/run.ts` | Job branches in `src/worker/jobs/`. Terminal failure and commit are `src/worker/job-terminal.ts`. |
| MCP catalog | `src/mcp/catalog.ts` | Tool specs in `src/mcp/catalog/tools-*.ts`. |
| Errors | `src/errors/catalog.ts` | Categories in `src/errors/catalog/`. |
| Config | `src/config/load.ts`, `src/config/schema.ts` | Env parsing in `src/config/from-env.ts`. Zod sections in `src/config/schema/`. |
| Upload client | `src/client/upload-client.ts` | Methods in `src/client/upload-api.ts`. No Node built-ins. |
| Types | `src/types/index.ts` | `src/types/files.ts`, `uploads.ts`, `jobs.ts`, `bulk.ts`. |
| Telemetry | `src/telemetry/catalog.ts`, `src/telemetry/index.ts` | Tables in `src/telemetry/catalog/`. Helpers in `src/telemetry/surface.ts` and `src/telemetry/recording.ts`. |
