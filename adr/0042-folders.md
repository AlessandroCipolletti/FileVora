# ADR 0042: Folders

Status: Accepted  
Date: 2026-12-15  
Related: [ADR 0032](0032-stability-policy.md), [ADR 0033](0033-trash-and-restore.md), [ADR 0039](0039-content-dedup.md)

## Context

Hosts that build a file manager need a folder tree. A file id already finds, downloads, trashes, restores, purges, and deletes the object. Forcing a folder id onto those calls, or hiding files that sit inside a folder from `GET /files`, would break every 1.x integration that never asked for folders.

1.10.0 adds an optional tree as an additive minor under [ADR 0032](0032-stability-policy.md). This ADR records the flag, the columns, naming, move and delete rules, and what was rejected. Routes and service methods land in later steps. This step ships the decision, the migration, the public types, and the error codes.

## Decision

### Flag

`defaults.folders` (`FILEVORA_FOLDERS`) defaults to **false**.

While it is false, existing calls behave as they do today. A file response may include `parentId: null` and `displayName`. Setting a parent on create, or calling a folder route, returns `FOLDERS_DISABLED` and writes nothing. `PATCH /files/:id/name` still renames; the flag does not apply to that call. Turning the flag on does not move existing files. They stay at the root (`parent_id` null).

A file id remains sufficient. `GET /files/:id`, `DELETE /files/:id`, trash, restore, purge, delivery, transform, semantic search, and webhooks do not require a folder id. `GET /files/:id` on a `fld_` id is `FILE_NOT_FOUND`.

### Data model

No path column. `parent_id` is the path. Null is the root. A file and a folder each have at most one parent.

`filevora migrate` is forward-only and idempotent on SQLite, PostgreSQL, and MySQL:

- New table `filevora_folders`: `id` (`fld_` prefix), `tenant_id`, nullable `parent_id`, `name`, `created_at`, `updated_at`, `trashed_at`.
- `filevora_assets.parent_id` nullable. Existing rows stay null.
- `filevora_assets.display_name` `TEXT NOT NULL DEFAULT ''`. Then:

```sql
UPDATE filevora_assets
SET display_name = id
WHERE display_name IS NULL OR display_name = ''
```

That backfill copies the asset id. It does not copy `original_name`. `original_name` stays the ingest name. `display_name` is not written into the object, the key, or a version.

Indexes: `(tenant_id, parent_id)` on both tables. No database foreign keys. No `UNIQUE (tenant_id, parent_id, name)`. PostgreSQL treats null `parent_id` as distinct, so a unique index would allow two root folders to share a name. Sibling uniqueness is a lock in the service (`fvf:` prefix, separate from the quota lock), checked in the same transaction as insert or rename.

Object keys stay `{tenantHash}/{fileId}_{version}.{ext}`. Rename and move do not copy bytes and do not change the key.

Folders are not originals and not versions. `quota.usedBytes` does not change when a folder is created, renamed, moved, trashed, or deleted.

`ArchiveCreateInput.folders` (`'none' | 'kind' | 'date'`) is zip layout. It is not this tree.

### Names

Trim, then validate. Empty, blank, or longer than 255 is invalid. Reject `.`, `..`, `/`, `\`, and control characters (`U+0000`–`U+001F` and `U+007F`). A dot inside a file name is valid (`report.pdf`). Folder failures are `FOLDER_NAME_INVALID`. File public-name failures are `FILE_NAME_INVALID` and write nothing. File `displayName` is not unique: two files in one folder may share a public name.

### Delete, trash, depth

Deleting a folder never deletes, trashes, or purges children. There is no cascade flag. Permanent delete (`DELETE /folders/:id`) does not consult `FILEVORA_TRASH_ENABLED`. One transaction reattaches child files and child folders to the deleted folder's parent (or null), then deletes the folder row.

Trash hides the folder from the live tree and keeps every child's `parent_id`. Restore puts that folder back. Children are not trashed with it.

Depth is 1-based from the root. The 32nd nested folder is allowed. The 33rd is `FOLDER_TOO_DEEP`. A move that would push the folder's deepest descendant past 32 is the same error. Move under self or a descendant is `FOLDER_CYCLE`. A missing parent, another tenant, or a trashed folder on a live contents read is `FOLDER_NOT_FOUND`. A file whose parent row is gone reads as `parentId: null`. That is not an error.

### Contents

`GET /folders/contents` is a paged mixed read: child folders by name, then files by `display_name`. It does not replace `GET /files`. `GET /files` with no `parent` query still returns every file in the tenant, including files inside folders and files whose folder is trashed.

Derived ready versions on a contents file item are signed in process with the delivery HMAC and `delivery.urlTtlSeconds`. That signing does not call `mintDeliveryUrls` (which signs the original and writes `last_accessed_at`) and does not call S3 `signDownload`.

### Rejected

- Root-only `GET /files` as the new default.
- Addressing a file by path.
- Symlinks, or a second parent.
- MCP data tools for folders.
- A UI component in this SDK.
- A 2.0 bump. The change is additive and off by default.

## Consequences

Production hosts run `filevora migrate` before they rely on the new columns. Existing files gain `displayName` equal to their id and `parentId: null`. Authorize allowlists must include the new operation names (`folder.*`, `file.move`, `file.rename`) or those calls return forbidden. `return true` is unchanged. The worker does not read `parent_id` or `display_name`.
