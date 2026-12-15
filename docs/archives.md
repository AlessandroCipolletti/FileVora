# ZIP archives

Mint a short-lived URL; `GET /content/archive/:token` streams a ZIP assembled from object storage (STORE, Zip64, UTF-8 names, optional `manifest.json`). Prepared mode builds the ZIP in the background and serves it from a signed object URL. Decision record: [ADR 0040](../adr/0040-bulk-operations-and-zip-archives.md).

## Flow

1. `POST /files/archive` (`files.createArchive`) — authorize `archive.create`; per file uses read/delivery checks at mint and again at stream start.
2. Client downloads `grant.url` (stream mode) or polls `GET /archives/:archiveId` for prepared `ready` + `url`.
3. Token route is registered **before** `/content/:token` so paths do not collide.

Revalidation at stream start skips trashed, removed, or unauthorized files and records them in `skipped`; mid-stream revocation aborts the body. HLS renditions are excluded. Concurrent streams per tenant default to 2 (`archive.maxConcurrentPerTenant`).

## Security

Entry names are sanitized (zip-slip safe). Archive tokens are HMAC-signed like other delivery URLs; see [access-control.md](access-control.md). Object keys and prepared storage paths never appear in events or MCP projections.

## Events

- `archive.prepared` — prepared mode only when the object is ready (`archiveId`, `mode: 'prepared'`, `fileCount`, `totalBytes`, `filename`).

## Limits

`archive.maxFiles`, `archive.maxBytes`, `archive.urlTtlSeconds`, `archive.preparedTtlHours` — [configuration.md](configuration.md).

Agent short form: [docs/agents/archives.md](agents/archives.md).