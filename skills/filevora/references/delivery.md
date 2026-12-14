# Private vs public delivery

Assets default to `visibility: "private"` (`FILEVORA_DEFAULT_VISIBILITY`). A missing asset row is always treated as private.

## Private assets

- Signed with `FILEVORA_SIGNING_SECRET` (comma-separated list for key rotation: first key signs, every key verifies).
- `getDeliveryUrls` / `GET /files/:fileId/versions`: S3 may presign the private original; derivatives use HMAC `/content/:token` URLs.
- `signProxyUrl` / `POST /files/:fileId/proxy`: always returns an HMAC `/content/:token` URL (`Content-Disposition: inline`) streamed through Filevora. Use when the client cannot reach S3 directly.
- `mintDownloadTicket` / `POST /files/:fileId/download-ticket`: short-lived HMAC URL (`Content-Disposition: attachment`, TTL 30–600s, default 120s). Open with browser navigation, not `fetch`.
- `POST /files/:fileId/revoke-urls` rotates the asset's `url_salt`, immediately invalidating older tokens (`DELIVERY_REVOKED`).
- Trash also rotates `url_salt` and invalidates the delivery cache, so HMAC `/content`, proxy, download-ticket, and `/public` links stop immediately. Already-issued S3 presigned URLs remain valid until TTL — use `signProxyUrl` when instant cut-off matters. Restore mints a fresh salt (pre-trash links stay dead). See [docs/trash.md](../../../docs/trash.md).
- Never persist signed URLs in browser storage or the resume store. Call `signUrl` or `history()` to refetch them.

## Public assets

- Requires `FILEVORA_ALLOW_PUBLIC_FILES=true` (`defaults.allowPublicFiles: true`).
- Served at `/public/:fileId/:version` with no principal and no expiry. Private assets on `/public` return HTTP 403 (`DELIVERY_PRIVATE`).

## HLS (experimental)

- The `hls` version is never served by `/content/:token` (403 `DELIVERY_NOT_FOUND`). Get the player URL from `files.getHlsUrl` or `versions.hls.url`: private `/content/hls/{token}/master.m3u8` (expires after `FILEVORA_HLS_URL_TTL_SECONDS`, default 14400 s), public `/public/{fileId}/hls/master.m3u8`.
- HLS URLs take no query string. Revoke, trash, visibility change, and reprocess invalidate private HLS URLs. See [docs/agents/hls.md](../../../docs/agents/hls.md).

## Delivery URL cache

Ready delivery URL maps are cached in Redis under `filevora:delivery:` (`FILEVORA_DELIVERY_URL_CACHE_ENABLED`, default `true`; `FILEVORA_DELIVERY_URL_CACHE_TTL_SECONDS`, default `300`) and invalidated when the asset changes.
