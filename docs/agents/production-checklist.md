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

## Upload safety, retention, trash, and webhooks

- Keep `FILEVORA_EXIF_STRIP=gps` (default) or `all` to strip location metadata from image derivatives.
- Enable `FILEVORA_MALWARE_SCAN=clamav` with a reachable `clamd` (`FILEVORA_CLAMAV_HOST`, `FILEVORA_CLAMAV_PORT`) if accepting untrusted public uploads.
- Configure `FILEVORA_MAX_FILE_BYTES`, `FILEVORA_TYPE_MAX_BYTES`, and `FILEVORA_TENANT_QUOTA_BYTES` to cap storage and encode cost. Prefer per-tenant limits from your plans table via `policy().tenantQuotaBytes` (`null` = unlimited for that tenant). Optional `ownerQuotaBytes` for per-user caps. Expose `GET /usage` / `files.getUsage` for storage bars; gate `usage.read.owner` to admins. See [docs/agents/usage.md](usage.md).
- Decide whether `FILEVORA_TRASH_ENABLED` should be `true` (DELETE soft-trashes) or left `false` (1.0 permanent DELETE). Explicit trash/restore/purge routes work either way. Set `FILEVORA_TRASH_RETENTION_DAYS` (user trash, default 30) separately from `FILEVORA_RETENTION_GRACE_DAYS` (retention→trash grace). Ensure a worker runs so the cleanup loop can purge expired trash even when retention is off. Gate `trash.empty` / `file.purge` in `authorize` (typically admins). Use permanent delete for legal erasure — never trash alone. See [docs/agents/trash.md](trash.md).
- Enable retention (`FILEVORA_RETENTION_ENABLED=true`, `FILEVORA_RETENTION_MAX_AGE_DAYS`, `FILEVORA_UNUSED_RETENTION_DAYS`) if temporary or unused assets should expire automatically. Grace > 0 moves candidates to trash. Keep `allowRetentionCleanup` disabled (`false`) on public HTTP handlers unless `authorize` restricts `retention.run` to admin or cron principals.
- If using webhooks, set `FILEVORA_WEBHOOK_SECRET`, keep `FILEVORA_WEBHOOKS_ALLOW_LOOPBACK=false` in production, and verify incoming signatures with `verifyWebhookSignature`. Delivery is driven from the event outbox (shared `eventId`). Monitor failed `webhook` jobs.
- Set `FILEVORA_JOB_HISTORY_DAYS` / `FILEVORA_JOB_FAILED_RETENTION_DAYS` and `FILEVORA_EVENTS_RETENTION_DAYS`. Persist consumer cursors for `listEvents` / `watchEvents`. Gate `jobs.retry.bulk` and `events.read` to admins. See [docs/agents/jobs.md](jobs.md) and [docs/agents/events.md](events.md).
- If using Gemini descriptions or semantic search (`FILEVORA_GEMINI_API_KEY`), confirm user disclosure and privacy consent for sending derivatives to Google.
