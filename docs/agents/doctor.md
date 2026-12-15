# filevora doctor

`filevora doctor --json` checks the process that would run Filevora. Exit code is 1 when any required check fails.

Each check has `id`, `status` (`pass`, `fail`, or `warn`), `code`, `explanation`, and `fix`.

| Check | What it does |
| --- | --- |
| `config` | Validates the resolved configuration. |
| `mode` | Reports stored metadata and the database driver. |
| `storage` | Writes, reads, and deletes a probe object in the S3 bucket. |
| `metadata` | Connects and reads `filevora_assets`. |
| `redis` | Pings Redis and reads the BullMQ queue. An unset URL fails with `DOCTOR_REDIS_UNSET`. |
| `ffmpeg` / `ffprobe` | Looks for both binaries. |
| `ffmpeg-hls` | Experimental HLS output. When `ffmpeg` answers, checks for the `hls` muxer with fMP4 segments, `libx264`, the native `aac` encoder, and FFmpeg 4.2 or newer (git snapshots without a release number are judged by their libavformat version). Warns `DOCTOR_FFMPEG_HLS` naming what is missing. Never downloads anything. |
| `hls-limits` | Experimental HLS output. Estimates the encode time of a video as long as `FILEVORA_VIDEO_MAX_DURATION_SECONDS` with the configured ladder (`FILEVORA_HLS_RENDITIONS` up to `FILEVORA_VIDEO_MAX_OUTPUT_HEIGHT`): about one second per second of 1080p-equivalent video, summed over the renditions (default ladder ≈ 1.75 × the duration), at least 0.5 × the duration. Warns `DOCTOR_HLS_LIMITS` when the estimate is longer than `FILEVORA_JOB_TIMEOUT_SECONDS`; the fix names the timeout to set. A rough planning figure, not a measurement of this machine; measured numbers are in [docs/benchmarks/hls.md](../benchmarks/hls.md). |
| `hls-schema` | Experimental HLS output. After `metadata` passes, checks that `filevora_asset_versions.metadata_json` (added in 1.4.0) exists. Warns `DOCTOR_HLS_SCHEMA` when it is missing, which happens only with `FILEVORA_AUTO_MIGRATE=false` before `filevora migrate` has run: uploads, reads, and delivery keep working, HLS publishes fail with `INVALID_CONFIG`. The fix is `npx filevora migrate`. On SQLite the doctor migrates first, so this check passes there. |
| `scanner` | When `FILEVORA_MALWARE_SCAN=clamav`, opens a TCP connection to clamd. |
| `webhook` | Checks that a configured URL has a secret and passes the URL-import SSRF rules. |
| `signing` | Warns `DOCTOR_SIGNING_SECRET` when visibility is private and `FILEVORA_SIGNING_SECRET` is unset. |
| `trash` | Reports whether trash is enabled and the retention days. |
| `folders` | Always passes. When `FILEVORA_FOLDERS` is false, folder routes return `FOLDERS_DISABLED`. When it is true, `filevora migrate` has to have created `filevora_folders`, and existing files stay at the root until moved. Does not open the database. |
| `trash-cleanup` | Warns `DOCTOR_TRASH_CLEANUP` when trash is enabled but this process will not auto-run the cleanup loop (distributed / no autosspawn). |
| `trash-expired-backlog` | Counts expired trash waiting for purge; warns `DOCTOR_TRASH_EXPIRED_BACKLOG` when the backlog is large or stale. |
| `jobs-failed-24h` | Counts `filevora_jobs` with `state=failed` in the last 24 hours; warns `DOCTOR_JOBS_FAILED_24H` when the count is high. |
| `jobs-stuck` | Counts queued/running jobs older than the processing timeout (+ margin); warns `DOCTOR_JOBS_STUCK` when any remain. |
| `jobs-lost` | Counts `lost` jobs; warns `DOCTOR_JOBS_LOST` when many accumulate. |
| `jobs-redis-failed` | Reports BullMQ failed-set size vs `FILEVORA_JOB_FAILED_RETENTION_DAYS`; warns `DOCTOR_JOBS_REDIS_FAILED` when the set is large or older than retention. |
| `events-log` | Reports event-log row count and oldest age vs `FILEVORA_EVENTS_RETENTION_DAYS`; warns `DOCTOR_EVENTS_LOG` when retention looks stalled. |
| `webhook-delivery` | When a webhook URL is set, counts failed `webhook` jobs in the last 24 hours; warns `DOCTOR_WEBHOOK_DELIVERY` when delivery keeps failing. |
| `otel-api` | Experimental telemetry. Reports whether `@opentelemetry/api` resolves and its version (`@opentelemetry/api 1.10.0 installed`). Missing API passes (`not installed; telemetry is a no-op`) unless the telemetry options set `tracerProvider`, `meterProvider`, or `setupModule`: then it warns `DOCTOR_OTEL_API`. Fix: install `@opentelemetry/api` next to `filevora`. |
| `otel-providers` | Experimental telemetry. Message `tracer: registered\|none; meter: registered\|none` for the explicit `telemetry.tracerProvider` / `telemetry.meterProvider` or the global providers (the delegate of the API's proxy tracer provider). Warns `DOCTOR_OTEL_PROVIDERS` when telemetry is enabled, the API is installed, and either provider is the API no-op (a class name starting with `Noop` appears to be the no-op). The doctor checks the process it runs in: `npx filevora doctor` usually has no SDK unless started with `node --import ./otel-setup.mjs`, while `files.doctor()` and `GET /health` report the host process. Fix: register an SDK before `createFiles`, pass the providers, or set `FILEVORA_OTEL_ENABLED=false`. |
| `otel-privacy` | Experimental telemetry. Always passes. Message lists the effective flags: `recordIds=…, recordTenant=…, metricTenantAttribute=…, segmentSpans=…, propagateWebhooks=…`. |
| `otel-worker-setup` | Experimental telemetry. Passes with `worker runs in-process` for `processing.mode: sync`, `telemetry is disabled`, `worker setup module: <file name>`, or `NODE_OPTIONS preload detected` (`--import`, `--require`, or `--loader` in `NODE_OPTIONS`). Warns `DOCTOR_OTEL_WORKER_SETUP` when telemetry is active in this process (API installed, a provider registered), jobs run in a worker process (`worker` or `distributed` mode), and no setup is configured: traces then break at the queue. Warns `DOCTOR_OTEL_SETUP_MODULE` when `telemetry.setupModule` / `FILEVORA_TELEMETRY_SETUP` does not resolve (the message names the file only, never a path). Warns `DOCTOR_OTEL_DOUBLE_SETUP` when both a setup module and a `NODE_OPTIONS` preload are set, because the SDK may start twice in the worker. Fix: set `FILEVORA_TELEMETRY_SETUP=./otel-setup.mjs` (or `filevora worker --telemetry-setup ./otel-setup.mjs`), or `NODE_OPTIONS=--import=./otel-setup.mjs`, but not both. In `distributed` mode, and in `worker` mode with autospawn off (`FILEVORA_WORKER_AUTOSPAWN=false`), the doctor cannot see the flags of other `filevora worker` processes: the warning is then expected when every worker starts with `--telemetry-setup` or a `NODE_OPTIONS` preload. |
| `mcp-sdk` | Experimental MCP. Reports whether the optional MCP server SDK peer resolves and its version. Missing passes (`only needed for filevora mcp / createFilesMcpHandler`) unless `FILEVORA_MCP_TENANT` is set or scopes beyond `read` are configured: then it warns `DOCTOR_MCP_SDK` with the install hint. |
| `mcp-identity` | Experimental MCP. Always passes and never prints the value. With `FILEVORA_MCP_TENANT`: `filevora mcp data tools use the configured tenant`. Without: `filevora mcp` serves diagnostic tools only; data tools return `MCP_IDENTITY_REQUIRED`. |
| `mcp-scopes` | Experimental MCP. Lists the configured scopes. Warns `DOCTOR_MCP_SCOPES` when `write` or `delivery` is enabled (`FILEVORA_MCP_SCOPES`). |
| `mcp-delivery` | Experimental MCP. Passes when the `delivery` scope is not granted (`delivery scope not granted: no delivery tools`) or when `FILEVORA_PUBLIC_BASE_URL` is an absolute http(s) URL without credentials, query, or fragment. Warns `DOCTOR_MCP_DELIVERY_BASE_URL` when `delivery` is granted and it is not: `filevora mcp` then answers `INVALID_CONFIG` from `get_delivery_url` and `get_hls_url` (`createFilesMcpHandler` can pass `deliveryBaseUrl` instead). With a usable URL, warns `DOCTOR_MCP_SIGNING_SECRET` when `FILEVORA_SIGNING_SECRET` is not set (outside `test`): the files handler would reject the links with `DELIVERY_BAD_SIGNATURE`. Never prints the URL or the secret. |
| `mcp-upload-root` | Experimental MCP. Unset passes (`upload_local_file disabled`). Set: fails `DOCTOR_MCP_UPLOAD_ROOT` when it is not an existing directory or is the file system root, warns `DOCTOR_MCP_UPLOAD_ROOT` in production, else passes. Never prints the path. |

The four `otel-*` checks are experimental and never required: they do not change `ok` or the exit code. They never print paths, URLs, or secrets. With `@opentelemetry/api` installed (often transitively) and no SDK registered, `otel-providers` warns by default because `telemetry.enabled` defaults to `true`; set `FILEVORA_OTEL_ENABLED=false` when the host does not use telemetry. Setup and fixes: [docs/observability.md](../observability.md#verify). The five `mcp-*` checks are experimental and never required either; they read only the server's own `FILEVORA_MCP_*` settings and never print the tenant, principal, owner, or upload root.

`runDoctor` from `filevora/server` is not a public export. Import it from the package diagnostics through the CLI, or mount the health route:

```ts
const handler = createFilesHandler({
  files,
  health: true,
  authenticate,
  authorize,
  policy,
});
```

`GET /health` returns the same JSON. Pass `{ path: '/ready' }` to move it. The route does not require a principal. A required failure responds with HTTP 503.
