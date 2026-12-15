# ZIP archives (agent)

Full guide: [docs/archives.md](../archives.md). ADR: [0040](../../adr/0040-bulk-operations-and-zip-archives.md).

## Pick the right path

| Host need | What to call |
| --- | --- |
| Download many files as one ZIP | `files.createArchive` · client `downloadArchive` · `POST /files/archive` |
| Large archives | `mode: 'prepared'` · poll `getArchive` until `status: 'ready'` |
| Cancel prepare job | `cancelArchive` |
| Browser download | Mint URL server-side; token route preserves host `Authorization` on fetch |

Authorize `archive.create` on mint; stream re-checks each file. Use `strictVersion` when callers pin versions.

## Stop conditions

- Selection over `archive.maxFiles` / `archive.maxBytes` → `ARCHIVE_TOO_LARGE`
- More than `archive.maxConcurrentPerTenant` simultaneous streams → `RATE_LIMITED`
- Do not hand-build `/content/archive/` tokens; use `createArchive` / `create_archive_url` (MCP delivery scope, TTL capped)

## Access control

Archive tokens are delivery credentials like `/content/:token`. Revoke by waiting for TTL or cancelling prepared archives; see [access-control.md](../access-control.md).