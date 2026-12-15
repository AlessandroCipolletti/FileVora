# Trash and restore

Reversible deletion for accidental deletes. Full guide: [docs/trash.md](../trash.md). ADR: [0033](../../adr/0033-trash-and-restore.md).

## Pick the right path

| Host need | What to call |
| --- | --- |
| Recycle bin / undo delete | Explicit trash APIs (`POST …/trash`, `restore`, `GET /files?trashed=only`). Available when the request omits `policy.trashEnabled`. |
| Make `DELETE` soft-trash | Set `FILEVORA_TRASH_ENABLED=true` (default `false` keeps 1.0 permanent DELETE), or return `trashEnabled: true` from `policy()` for that tenant. |
| Legal erasure (GDPR) | `DELETE …?permanent=true`, `files.delete(id, ctx, { permanent: true })`, or `purge`. **Never trash alone.** |
| Incomplete upload | `POST /uploads/:uploadId/abort` — trash returns `TRASH_INCOMPLETE_UPLOAD`. |

## Two clocks (do not mix)

| Clock | Env | Applies to |
| --- | --- | --- |
| User trash window | `FILEVORA_TRASH_RETENTION_DAYS` (default `30`, range 1–3650) | Files trashed by user / soft DELETE |
| Retention grace | `FILEVORA_RETENTION_GRACE_DAYS` (default `7`) | Retention candidates → trash with `trashReason=retention`; `0` still purges immediately |

Expired trash auto-purges even when `retention.enabled=false`. Keep a worker (or cron cleanup) running.

## Defaults

- `FILEVORA_TRASH_ENABLED` / `trash.enabled` = `false` → `DELETE` / `files.delete()` stay permanent when the request omits `policy.trashEnabled`.
- Explicit trash APIs stay available when `trashEnabled` is omitted, even if the process flag is false.
- `policy.trashEnabled: true` makes `DELETE` soft-trash for that request. `policy.trashEnabled: false` makes `DELETE` permanent and returns `TRASH_DISABLED` (409) for trash, batch trash, restore, and empty-trash, with no write. `policy.trashRetentionDays` (integer 1–3650) sets `purge_after`; omit it to use `FILEVORA_TRASH_RETENTION_DAYS`. The host sends these on `policy()`. Filevora does not store them. `permanent=true` and `purge` still erase immediately. Expired rows still purge after `purge_after` when a tenant later turns the flag off.
- Run `filevora migrate` before relying on trash columns (`trashed_at`, `purge_after`, …).

## Routes and SDK

| Need | Call |
| --- | --- |
| Trash | `POST /files/:fileId/trash` · `files.trash` · client `trash` |
| Restore | `POST /files/:fileId/restore` · `files.restore` · client `restore` |
| Purge one | `POST /files/:fileId/purge` · `files.purge` · client `purge` |
| Permanent DELETE | `DELETE /files/:fileId?permanent=true` · `files.delete(id, ctx, { permanent: true })` |
| Batch | `POST /files/trash` / `POST /files/restore` body `{ fileIds }` · `trashMany` / `restoreMany` (SDK only; no client helpers) |
| Empty | `POST /trash/empty` body `{ ownerId?, dryRun? }` · `emptyTrash` (SDK only) |
| Trash view | `GET /files?trashed=only` · `list({ trashed: 'only', sort: 'trashedAt' })` |
| Read one trashed | `GET /files/:fileId?trashed=include` · `get`/`getMany` with `includeTrashed: true` |

Authorize: `file.trash`, `file.restore`, `file.purge`, `trash.empty`. Gate `trash.empty` / purge to admins. No handler disable flag for empty trash.

React has no trash hooks — call `filevora/client` or HTTP from the host UI.

## Behavior agents must not miss

- Trashed files are invisible by default (`FILE_NOT_FOUND`); list with `trashed=exclude|include|only`; get with `includeTrashed` / `?trashed=include`.
- Semantic search never returns trashed rows. Embeddings stay for restore.
- Delivery: salt rotated on trash; HMAC/proxy/ticket/public die immediately. S3 presigns already issued stay valid until TTL — use proxy for instant cut-off. Restore mints a fresh salt.
- Quota still counts trashed bytes until purge / empty trash.
- Restore after `purge_after` → `TRASH_EXPIRED` (410) even before sweep. Re-trash is a no-op (does not extend `purge_after`).
- Pins: retention never trashes pinned; user may trash pinned; expired auto-purge ignores pin.
- Derived files (transform `replace: false`, split, merge) are independent of source trash/restore.
- Retention grace (`gracePeriodDays > 0`) moves candidates to trash with `trashReason=retention`.
- Events: `file.trashed`, `file.restored`, `file.purged` (`schemaVersion: 1`). MCP (experimental): `list_files` `trashed` filter (scope `read`), `trash_file` / `restore_file` for one file (scope `write`) — never purge, permanent delete, or empty-trash tools.
- CLI: `filevora trash purge-expired`, `filevora trash stats`. Doctor: trash / trash-cleanup / trash-expired-backlog checks.

## Common mistakes

1. Using trash for legal erasure — use permanent delete / purge.
2. Setting only `FILEVORA_TRASH_ENABLED` and forgetting a Deleted UI (`trashed=only`) or authorize ops.
3. Confusing `TRASH_RETENTION_DAYS` with `RETENTION_GRACE_DAYS`.
4. Expecting already-issued S3 presigned URLs to die on trash — they do not; use proxy delivery.
5. Enabling trash without a worker/cleanup loop — expired trash will backlog (`filevora doctor`).
