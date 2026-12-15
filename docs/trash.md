# Trash and restore

A deleted file can go to a per-tenant trash instead of being erased immediately. While it is in the trash, bytes stay in S3, quota still counts, and the host can restore the file until `purge_after`. After that window, only permanent purge remains.

Decision record: [ADR 0033](../adr/0033-trash-and-restore.md). Agent short form: [docs/agents/trash.md](agents/trash.md).

## Lifecycle

```text
live ──trash──► trashed ──restore──► live
                  │
                  ├──purge / empty trash──► tombstone (permanent)
                  └──purge_after elapsed──► auto-purge ──► tombstone
```

| State | Row meaning |
| --- | --- |
| Live | `deleted_at` null and `trashed_at` null |
| Trashed | `deleted_at` null and `trashed_at` set; `purge_after` is the earliest auto-purge time |
| Tombstone | `deleted_at` set; object bytes gone |

`FileRecord` exposes optional `trashedAt`, `purgeAfter`, and `trashReason` (`user` | `retention` | null).

## Compatibility flag

`FILEVORA_TRASH_ENABLED` / `trash.enabled` defaults to **`false`**.

| Setting | What `DELETE /files/:fileId` and `files.delete()` do |
| --- | --- |
| `false` (default) | Permanent purge, same as Filevora 1.0 |
| `true` | Soft-trash (same as `files.trash`) |

Explicit trash APIs work when the request omits `policy.trashEnabled`, regardless of the process flag: trash, restore, list trash, purge, and empty trash. Hosts can adopt the new routes without flipping DELETE.

A host that serves many tenants from one process can override that flag per request. `policy()` returns optional `trashEnabled` and `trashRetentionDays` (integer 1–3650). Absent fields use the process config. `trashEnabled: false` makes this request's `DELETE` permanent and returns `TRASH_DISABLED` for explicit trash, restore, and empty-trash, writing nothing. `trashEnabled: true` makes `DELETE` soft-trash and, when `trashRetentionDays` is sent, sets `purge_after` from that value. Filevora does not store a per-tenant column. See [ADR 0043](../adr/0043-per-request-trash-policy.md).

Permanent deletion stays available in every configuration:

- `DELETE /files/:fileId?permanent=true`
- `files.delete(fileId, ctx, { permanent: true })`
- `POST /files/:fileId/purge` / `files.purge()`

Use permanent delete for legal erasure (GDPR right to erasure). Never rely on trash retention for that path.

Candidate for 2.0: flip the default of `trash.enabled` to `true` (recorded in ADR 0033).

## Configuration

| Option | Env | Default | Notes |
| --- | --- | --- | --- |
| `trash.enabled` | `FILEVORA_TRASH_ENABLED` | `false` | Only changes what DELETE does |
| `trash.retentionDays` | `FILEVORA_TRASH_RETENTION_DAYS` | `30` | Integer 1–3650; user trash sets `purge_after = trashed_at + retentionDays` |

Do not confuse the two clocks: `trash.retentionDays` is for user trash / soft DELETE; `retention.gracePeriodDays` (`FILEVORA_RETENTION_GRACE_DAYS`, default `7`) is only for retention candidates that land in trash with `trashReason=retention`. `gracePeriodDays = 0` still purges those candidates immediately.

## SDK and HTTP

| Action | SDK | HTTP |
| --- | --- | --- |
| Trash one | `files.trash(fileId, ctx)` | `POST /files/:fileId/trash` |
| Restore one | `files.restore(fileId, ctx)` | `POST /files/:fileId/restore` |
| Purge one | `files.purge(fileId, ctx)` | `POST /files/:fileId/purge` |
| Trash many | `files.trashMany(fileIds, ctx)` | `POST /files/trash` body `{ fileIds }` |
| Restore many | `files.restoreMany(fileIds, ctx)` | `POST /files/restore` body `{ fileIds }` |
| Empty trash | `files.emptyTrash(ctx, { ownerId?, dryRun? })` | `POST /trash/empty` |
| List trash | `files.list({ trashed: 'only', sort: 'trashedAt', … }, ctx)` | `GET /files?trashed=only` |
| Include trashed in get | `files.get(id, ctx, { includeTrashed: true })` | `GET /files/:fileId?trashed=include` |

Batch trash/restore return a per-id result (ok or error code) and are bounded by `FILEVORA_MAX_FILES_PER_BATCH`. Empty trash is tenant-scoped; optional `ownerId` narrows it; `dryRun: true` counts without deleting.

Authorize operations: `file.trash`, `file.restore`, `file.purge`, `trash.empty`. Gate `trash.empty` (and usually `file.purge`) to admins in the host `authorize` callback. There is no handler disable flag like `allowRetentionCleanup` for empty trash.

### Client helpers

`filevora/client` exposes `trash`, `restore`, and `purge` on `createUploadClient()`, plus `trashed` / `sort: 'trashedAt'` on `list()`. React hooks stay upload/progress only; call the client or HTTP routes from the host UI.

## Visibility while trashed

By default a trashed file is invisible:

- `get` / `getMany` / `GET /files/:fileId` → `FILE_NOT_FOUND` unless `includeTrashed` / `?trashed=include`
- `list` / `GET /files` defaults to `trashed=exclude`; use `include` or `only`
- Semantic search never returns trashed rows (embeddings are kept for restore)
- Mutations (transform, describe, tags, favorites, attrs, visibility, …) and progress treat trashed as not found

## Delivery revocation

On trash, Filevora rotates `url_salt` and invalidates the delivery cache. HMAC `/content`, proxy, download-ticket, and `/public` links stop immediately. No new delivery link can be minted while the file is trashed.

**S3 presigned caveat:** S3 cannot revoke an already-issued presigned URL before its TTL. Those URLs remain valid until expiry. Hosts that need instant cut-off should use proxy delivery (`signProxyUrl` / `POST /files/:id/proxy`).

On restore, the file gets a fresh salt. Pre-trash links stay dead; mint new ones.

## Quota

Trashed bytes still count toward the tenant quota. Emptying the trash or purging frees quota.

## Restore rules

- Restore is allowed while `now < purge_after`. After that, restore fails with [`TRASH_EXPIRED`](errors/TRASH_EXPIRED.md) (HTTP 410) even if the sweep has not purged yet.
- Restoring a live file is a no-op that returns the record.
- Restoring a purged or unknown file returns `FILE_NOT_FOUND`.
- Trashing an already trashed file is a no-op; it does not extend `purge_after`.

Restore preserves originals, variants, attrs, tags, favorites, library-hidden, visibility, description, and embeddings.

### Processing after restore

While trashed, workers skip variant, description, and embedding writes. Pending jobs are cancelled or skipped; a running FFmpeg job may be cancelled through `cancelJob`.

On restore, if trash interrupted preset processing, Filevora re-queues the preset automatically. Transform-only interrupts that lost their job payload stay in a host-retriggerable state (call transform again). Descriptions resume when appropriate.

## Pins

- Retention never trashes a pinned file (unchanged pin meaning).
- A user may trash a pinned file explicitly.
- Automatic purge of expired trash ignores the pin (explicit trash wins).

## Incomplete uploads and derived files

Only verified uploads can be trashed. In-progress uploads keep using `POST /uploads/:uploadId/abort`. Trash on an incomplete upload returns [`TRASH_INCOMPLETE_UPLOAD`](errors/TRASH_INCOMPLETE_UPLOAD.md).

Derived files (transform with `replace: false`, split, merge) are independent: trash or restore of the source does not touch them, and the reverse is also true.

## Retention unification

When retention selects a candidate and `gracePeriodDays > 0`, the file moves to trash with `trash_reason = 'retention'` and `purge_after = now + gracePeriodDays`. It is restorable during that window. `gracePeriodDays = 0` still purges immediately.

Expired trash (`purge_after <= now`) is purged **even when `retention.enabled` is false**. The worker cleanup loop (`FILEVORA_CLEANUP_INTERVAL_MINUTES`), `POST /retention/cleanup`, `files.retentionSweep()`, and `filevora trash purge-expired` all purge expired trash. Cleanup reports include additive `trashPurged` / `filesTrashed`.

See [docs/agents/retention.md](agents/retention.md).

## Concurrency

Restore and purge use conditional updates inside a transaction (for example purge only where `trashed_at IS NOT NULL AND purge_after <= now`, restore only where still trashed and `purge_after > now`). Exactly one wins; the loser gets a correct error, not a half-applied state.

## Events, audit, CLI, doctor

Webhook events (additive, `schemaVersion` stays 1): `file.trashed`, `file.restored`, `file.purged`. Bodies may include `trashReason` and `purgeAfter`. Consumers must ignore unknown event types.

Audit rows are written for trash, restore, purge, and empty trash. Retention-triggered trash and automatic purge use a system actor.

CLI:

- `filevora trash purge-expired [--dry-run] [--json]`
- `filevora trash stats --json`

Doctor reports trash enabled / retention days, expired backlog (`DOCTOR_TRASH_EXPIRED_BACKLOG`), and warns when trash is enabled but this process will not auto-run cleanup (`DOCTOR_TRASH_CLEANUP`).

MCP (experimental, [docs/mcp.md](mcp.md)): `list_files` lists trash with the `trashed` filter (scope `read`); `trash_file` and `restore_file` move one file at a time (scope `write`, `authorize` operations `file.trash` / `file.restore`, the same events as HTTP plus `payload.via: "mcp"`). Purge, permanent delete, and empty trash are never MCP tools, in any scope.

Trashed files still reference shared content when [content dedup](dedup.md) is enabled: `ref_count` includes trashed rows until purge. Permanent erasure of shared bytes may require purging every file that still references the content.

## Recommended host UI

1. Default library lists live files only (`trashed=exclude`).
2. A **Deleted** view uses `GET /files?trashed=only` (sort by `trashedAt`) and shows `purgeAfter`.
3. **Restore** calls `POST /files/:fileId/restore` (handle `TRASH_EXPIRED`).
4. **Delete forever** calls purge (`POST /files/:fileId/purge` or `DELETE …?permanent=true`), not trash.
5. Optional **Empty trash** for admins (`POST /trash/empty`), gated in `authorize`.
