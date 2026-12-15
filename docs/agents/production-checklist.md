# Production checklist

Verify every item below before serving production traffic with Filevora.

## Secrets and delivery

- Set `FILEVORA_SIGNING_SECRET` to a high-entropy random value. To rotate without breaking active URLs, prepend the new secret in a comma-separated list (`newKey,oldKey`) and remove `oldKey` after `FILEVORA_DELIVERY_URL_TTL_SECONDS` has elapsed.
- Keep `FILEVORA_DEFAULT_VISIBILITY=private` unless the application explicitly serves public assets (`FILEVORA_ALLOW_PUBLIC_FILES=true`).
- Never log `FILEVORA_SIGNING_SECRET`, `FILEVORA_DATABASE_URL`, `REDIS_URL`, `FILEVORA_S3_SECRET_ACCESS_KEY`, `FILEVORA_WEBHOOK_SECRET`, or `FILEVORA_GEMINI_API_KEY`. Use `redactConfig` for diagnostics.
- Use `POST /files/:fileId/revoke-urls` when an asset's access must be revoked before token expiry.

## S3 bucket and CORS

- Use a dedicated bucket with public bucket listing disabled.
- If using direct uploads (`POST /uploads/direct`), configure bucket CORS with exact `AllowedOrigins` and `"ExposeHeaders": ["ETag"]`.
- Enable bucket versioning or object backups according to your RPO, and verify `FILEVORA_S3_PART_SIZE_BYTES` is at least 5 MiB in production.

## Database and Redis

- Prefer PostgreSQL or MySQL over SQLite for multi-host deployments. Production SQLite requires `FILEVORA_SINGLE_HOST_ACK=true` and is limited to one host.
- Run `npx filevora migrate` during deployment before starting new worker or API replicas.
- Configure Redis persistence (AOF/RDB) and eviction policy `noeviction` for BullMQ so queued jobs are not evicted under memory pressure.
- Keep regular backups of the host database (`filevora_assets`, `filevora_asset_versions`, `filevora_asset_tags`, `filevora_asset_favorites`, `filevora_asset_embeddings`).

## Workers and processing

- Run `npx filevora worker` in a separate process (or container) from the HTTP server. Scale horizontally by running multiple worker replicas against the same `REDIS_URL`.
- Tune `FILEVORA_WORKER_CONCURRENCY`, `FILEVORA_JOB_TIMEOUT_SECONDS`, and `FILEVORA_WORKER_TEMP_MAX_BYTES` for your host CPU, RAM, and scratch disk.
- Confirm `ffmpeg`, `ffprobe`, `pdftoppm`, and `soffice` availability with `npx filevora doctor --json` if your workload uses video, audio, PDF page thumbnails, or Office conversion.

## HLS output (experimental)

Only when using `video-hls` / `video.hls` (**experimental**, [docs/agents/hls.md](hls.md)):

- `npx filevora doctor --json`: `ffmpeg-hls` passes on every worker (FFmpeg 4.2+, 6.1+ recommended, `hls` muxer with fMP4, `libx264`, `aac`) and `hls-limits` passes for your longest allowed video.
- Raise `FILEVORA_VIDEO_MAX_DURATION_SECONDS` (default 600) and `FILEVORA_JOB_TIMEOUT_SECONDS` together for long videos; use at least the value `hls-limits` names. A timeout is retried from the start up to `FILEVORA_JOB_MAX_ATTEMPTS` times, so a too-short timeout wastes whole encodes.
- Worker sizing: each encode keeps several cores busy; set `FILEVORA_WORKER_CONCURRENCY` to what the machine can encode in parallel. Size `FILEVORA_WORKER_TEMP_DIR` for the largest original plus a segment backlog (`FILEVORA_WORKER_TEMP_MAX_BYTES` is not enforced for HLS).
- Redirect mode (default `FILEVORA_HLS_SEGMENT_DELIVERY=redirect`): bucket CORS allows `GET` and `HEAD` from the player origin (`"*"` when the player page is on a different origin than the API; see [docs/hls.md](../hls.md#bucket-cors-for-redirect-mode)). Or set `proxy` and serve segment bytes through the API.
- Your API's CORS middleware allows `GET`/`HEAD` on `/content/hls/*` and `/public/*/hls/*` when the player page is on another origin. Proxies and CDNs pass the path unchanged and add no query string.
- TTLs: `FILEVORA_HLS_URL_TTL_SECONDS` (default 14400) covers your longest viewing session, or the player refreshes the master URL; keep `FILEVORA_HLS_SEGMENT_URL_TTL_SECONDS` short (default 300), it bounds how long a revoked viewer can still fetch redirected segments.
- Keep every signing secret that signed live HLS URLs in `FILEVORA_SIGNING_SECRET` for `FILEVORA_HLS_URL_TTL_SECONDS` after rotating, not only for the delivery TTL.
- Storage cost: plan for roughly 2× stored bytes per HLS video and thousands of objects per long video (PUT, LIST, DELETE costs). HLS bytes show in `storage.versionBytes`, not in quotas.
- Keep a worker running: its scheduled cleanup (every `FILEVORA_CLEANUP_INTERVAL_MINUTES`, all tenants) also sweeps stale HLS packages left by an interrupted publish. `npx filevora cleanup --tenant <id>` does the same for one tenant.
- Do not raise CDN cache times above the response headers (public HLS: 60 s; private HLS: never in shared caches).

## Observability (experimental)

Only when the host runs OpenTelemetry (**experimental**, [docs/agents/observability.md](observability.md), full guide [docs/observability.md](../observability.md)):

- `@opentelemetry/api` (`^1.9.0`) is installed next to `filevora`, and the host registers its SDK before the app loads (`node --import ./otel-setup.mjs`). `GET /health` or `files.doctor()`: `otel-api` and `otel-providers` pass. Hosts without telemetry set `FILEVORA_OTEL_ENABLED=false`.
- Every worker loads the same setup: `filevora worker --telemetry-setup ./otel-setup.mjs`, `FILEVORA_TELEMETRY_SETUP` (also for the autospawned child), or `NODE_OPTIONS=--import=...`, never two of them. Doctor `otel-worker-setup` passes. Workers use their own `OTEL_SERVICE_NAME` (the autospawned child inherits the parent's environment: set it in a wrapper setup module, [example](../observability.md#rules-for-every-worker)). Restart workers after a setup change.
- `terminationGracePeriodSeconds` (or your orchestrator's stop timeout) exceeds the longest job, so `SIGTERM` lets the worker finish the job and flush telemetry.
- The host's HTTP, undici/fetch, AWS SDK, and Redis instrumentations are redacted or disabled ([docs/observability.md](../observability.md#redacting-the-hosts-own-instrumentation)): no `/content/{token}` path, object key, or webhook URL in a trace.
- Sampling: parent-based ratio for requests; a higher ratio in workers, whose job spans start new traces ([Sampling](../observability.md#sampling)).
- Privacy flags are a decision, not a default change: `FILEVORA_OTEL_RECORD_TENANT` and `FILEVORA_OTEL_METRIC_TENANT_ATTRIBUTE` stay `false` unless the user accepts tenant ids in traces and the metric cost; `FILEVORA_OTEL_PROPAGATE_WEBHOOKS` stays `false` unless receivers should see trace ids.
- Dashboards aggregate `filevora.queue.depth` with `max`, exclude `filevora.processing.step="s3"` when summing processing time, and expect one `delayed` job (the retention scheduler).
- Alert at least on the job failure ratio (`filevora.job.count` with `filevora.outcome` `failed` or `lost`), waiting queue depth growth, webhook failures (`filevora.webhook.delivery.count`), quota rejections, and delivery 5xx (`filevora.delivery.count`). Ready-made: [Grafana dashboard](../observability/grafana-dashboard.json) and [Prometheus alert rules](../observability/alerts.yaml) (default OTLP → Prometheus names, thresholds marked `PLACEHOLDER` to tune; [details](../observability.md#dashboards-and-alerts)).
- Overhead is measured in [docs/benchmarks/observability.md](../benchmarks/observability.md); size nothing extra for the API without an SDK.

## MCP server (experimental data tools)

Only when the host lets AI agents call Filevora (**experimental** MCP data tools, [docs/agents/mcp.md](mcp.md), full guide [docs/mcp.md](../mcp.md)):

- `@modelcontextprotocol/server` (`^2.5.0`) is installed next to `filevora`; `filevora doctor` `mcp-sdk` passes.
- stdio: every client config sets `--tenant` (or `FILEVORA_MCP_TENANT`); secrets live in the `env` block or the process environment, never in `args` or a committed `.mcp.json`. HTTP: `authenticate` returns the signed-in principal; `authorize` and `policy` are the files handler's.
- Scopes are a decision: `read` by default; `write` and `delivery` only where the user agreed (`DOCTOR_MCP_SCOPES` warns). MCP clients do not auto-approve `write` or `delivery` tools.
- HTTP: `FILEVORA_PUBLIC_BASE_URL` or `allowedHosts` matches the public host (any other `Host` gets 403); browser origins are in `allowedOrigins`; the handler is mounted before any body parser; reverse proxies forward the original `Host`.
- `delivery`: `FILEVORA_PUBLIC_BASE_URL` (stdio) or `deliveryBaseUrl` (HTTP) points at the files handler (`mcp-delivery` passes), and the MCP process has the files handler's `FILEVORA_SIGNING_SECRET`; `FILEVORA_MCP_MAX_URL_TTL_SECONDS` stays short (default 900).
- Limits: `FILEVORA_MCP_RATE_LIMIT_PER_MINUTE` and `FILEVORA_MCP_MAX_CONCURRENT_OPERATIONS` fit the expected agents; Redis is 5 or later; alert on `filevora.mcp.limit.unavailable`; choose `FILEVORA_MCP_LIMITS_ON_REDIS_ERROR=deny` if limits must hold during a Redis outage.
- `FILEVORA_MCP_UPLOAD_ROOT` is unset in production unless a dedicated directory with nothing secret in it is meant for the model (`mcp-upload-root` warns in production).

## Upload safety, retention, trash, and webhooks

- Keep `FILEVORA_EXIF_STRIP=gps` (default) or `all` to strip location metadata from image derivatives.
- Enable `FILEVORA_MALWARE_SCAN=clamav` with a reachable `clamd` (`FILEVORA_CLAMAV_HOST`, `FILEVORA_CLAMAV_PORT`) if accepting untrusted public uploads.
- Configure `FILEVORA_MAX_FILE_BYTES`, `FILEVORA_TYPE_MAX_BYTES`, and `FILEVORA_TENANT_QUOTA_BYTES` to cap storage and encode cost. Prefer per-tenant limits from your plans table via `policy().tenantQuotaBytes` (`null` = unlimited for that tenant). Optional `ownerQuotaBytes` for per-user caps. Expose `GET /usage` / `files.getUsage` for storage bars; gate `usage.read.owner` to admins. See [docs/agents/usage.md](usage.md).
- Decide whether `FILEVORA_TRASH_ENABLED` should be `true` (DELETE soft-trashes) or left `false` (1.0 permanent DELETE). Explicit trash/restore/purge routes work either way. Set `FILEVORA_TRASH_RETENTION_DAYS` (user trash, default 30) separately from `FILEVORA_RETENTION_GRACE_DAYS` (retention→trash grace). Ensure a worker runs so the cleanup loop can purge expired trash even when retention is off. Gate `trash.empty` / `file.purge` in `authorize` (typically admins). Use permanent delete for legal erasure — never trash alone. See [docs/agents/trash.md](trash.md).
- Leave `FILEVORA_DEDUP_MODE=off` until the product wants shared storage; then choose `share` or `return-existing` deliberately. Do not enable `FILEVORA_DEDUP_SCOPE=tenant` or `FILEVORA_DEDUP_INSTANT_UPLOAD=true` without an explicit privacy decision. Gate `dedup.report` on `GET /files/duplicates`. Run `filevora dedup backfill --dry-run` before any `--collapse`. See [docs/agents/dedup.md](dedup.md).
- Enable retention (`FILEVORA_RETENTION_ENABLED=true`, `FILEVORA_RETENTION_MAX_AGE_DAYS`, `FILEVORA_UNUSED_RETENTION_DAYS`) if temporary or unused assets should expire automatically. Grace > 0 moves candidates to trash. Keep `allowRetentionCleanup` disabled (`false`) on public HTTP handlers unless `authorize` restricts `retention.run` to admin or cron principals.
- If using webhooks, set `FILEVORA_WEBHOOK_SECRET`, keep `FILEVORA_WEBHOOKS_ALLOW_LOOPBACK=false` in production, and verify incoming signatures with `verifyWebhookSignature`. Delivery is driven from the event outbox (shared `eventId`). Monitor failed `webhook` jobs.
- Set `FILEVORA_JOB_HISTORY_DAYS` / `FILEVORA_JOB_FAILED_RETENTION_DAYS` and `FILEVORA_EVENTS_RETENTION_DAYS`. Persist consumer cursors for `listEvents` / `watchEvents`. Gate `jobs.retry.bulk` and `events.read` to admins. See [docs/agents/jobs.md](jobs.md) and [docs/agents/events.md](events.md).
- Gate `bulk.*` and `archive.create` in `authorize` for operator roles; cap `bulk.maxItems` / `archive.maxBytes` for your product. Filter-based bulk requires `expectedCount` (or explicit `allowAll`) so agents do not sweep the whole library by mistake. See [docs/agents/bulk.md](bulk.md) and [docs/agents/archives.md](archives.md).
- If using Gemini descriptions or semantic search (`FILEVORA_GEMINI_API_KEY`), confirm user disclosure and privacy consent for sending derivatives to Google.
