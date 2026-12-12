# Trash and restore

Reversible deletion. Full guide: [docs/trash.md](../trash.md). ADR: [0033](../../adr/0033-trash-and-restore.md).

## Defaults

- `FILEVORA_TRASH_ENABLED` / `trash.enabled` = `false` → `DELETE` / `files.delete()` stay permanent (1.0 behavior).
- Explicit trash APIs always work: trash, restore, list trash, purge, empty trash.
- `FILEVORA_TRASH_RETENTION_DAYS` / `trash.retentionDays` = `30` (1–3650) for user trash `purge_after`.
- Legal erasure: `DELETE /files/:fileId?permanent=true`, `files.delete(id, ctx, { permanent: true })`, or `purge`. Never use trash for GDPR erasure.

## Routes and SDK

| Need | Call |
| --- | --- |
| Trash | `POST /files/:fileId/trash` · `files.trash` · client `trash` |
| Restore | `POST /files/:fileId/restore` · `files.restore` · client `restore` |
| Purge | `POST /files/:fileId/purge` · `files.purge` · client `purge` |
| Batch | `POST /files/trash` / `POST /files/restore` · `trashMany` / `restoreMany` |
| Empty | `POST /trash/empty` · `emptyTrash({ ownerId?, dryRun? })` |
| Trash view | `GET /files?trashed=only` · `list({ trashed: 'only', sort: 'trashedAt' })` |

Authorize: `file.trash`, `file.restore`, `file.purge`, `trash.empty`. Gate `trash.empty` / purge to admins. No handler disable flag for empty trash.

## Behavior agents must not miss

- Trashed files are invisible by default (`FILE_NOT_FOUND`); list with `trashed=exclude|include|only`; get with `includeTrashed` / `?trashed=include`.
- Semantic search never returns trashed rows. Embeddings stay for restore.
- Delivery: salt rotated on trash; HMAC/proxy/ticket/public die immediately. S3 presigns already issued stay valid until TTL — use proxy for instant cut-off. Restore mints a fresh salt.
- Quota still counts trashed bytes until purge / empty trash.
- Restore after `purge_after` → `TRASH_EXPIRED` (410) even before sweep. Incomplete upload → `TRASH_INCOMPLETE_UPLOAD` (use abort).
- Pins: retention never trashes pinned; user may trash pinned; expired auto-purge ignores pin.
- Retention grace (`gracePeriodDays > 0`) moves candidates to trash with `trashReason=retention`. Expired trash purges even when `retention.enabled=false` (worker cleanup interval).
- Events: `file.trashed`, `file.restored`, `file.purged` (`schemaVersion: 1`). MCP: list filter only — never purge/empty tools.
- CLI: `filevora trash purge-expired`, `filevora trash stats`. Doctor: trash / trash-cleanup / trash-expired-backlog checks.
