# Filevora 1.10.0 — Folders

**Source:** `~/Downloads/filevora-folders-prompt.md`  
**Target version:** 1.10.0 (minor, additive only). Do not bump `packages/filevora/package.json` or `src/version.ts` in these steps. `pnpm release minor` does that after every step is committed.  
**Depends on:** 1.9.0 (ADR 0041). Next ADR is **0042**. Do not edit an accepted ADR.

## Outcome

An optional folder tree for hosts that want a file-manager UI. A file id still finds, downloads, trashes, restores, purges, and deletes the same object. Hosts that never create a folder see the same list and the same object keys. `FILEVORA_FOLDERS` defaults to false.

## Hard constraints

- Do not change `GET /files/:id`, `DELETE /files/:id`, trash, restore, purge, delivery, transform, semantic search, or webhooks so that a folder id is required. `GET /files/:id` on a `fld_` id is `FILE_NOT_FOUND`.
- Omitting `parentId` on upload, direct upload, URL import, and text-file create stays valid and creates the file at the root. Sending `parentId` (or calling a folder route) while folders are off returns `FOLDERS_DISABLED` and writes nothing.
- `GET /files` with no `parent` query still returns every file in the tenant, including files inside folders and files whose folder is trashed. Do not switch the default to root-only.
- Object keys stay `{tenantHash}/{fileId}_{version}.{ext}` from `assetObjectKey` in `packages/filevora/src/ids.ts`. Rename and move do not copy bytes and do not change the key.
- `original_name` stays the ingest name. `display_name` is a new column. Do not copy `original_name` onto existing rows. Backfill `display_name` with the asset id. Do not write `display_name` into the object, the key, or a version.
- Folders are not originals and not versions. `quota.usedBytes` does not change when a folder is created, renamed, moved, trashed, or deleted.
- Do not reuse `ArchiveCreateInput.folders` (`'none' | 'kind' | 'date'`). That is zip layout.
- Do not change existing error codes or their HTTP statuses. Do not bump webhook or progress `schemaVersion`. New JSON fields are optional.
- Do not store a path string. `parent_id` is the path. Contents walks at most 32 levels.
- No database foreign keys. This schema does not use them.
- Deleting a folder never deletes, trashes, or purges children. Reattach on permanent delete only. No cascade flag.
- No UI component. No MCP data tools. The worker never reads `parent_id` or `display_name`.
- Do not address files by path. File `displayName` is not unique. Two files in one folder may share a public name.
- Do not log signed URLs. Do not mark the capability `tested` before the tests in the step plans exist. This is a stable 1.x feature once those tests exist, not an experimental flag.
- SQL alias `files` is rewritten to `filevora_assets` by `hostSql` (`\bfiles\b`). Query `filevora_folders` by its real name. Do not change that rewrite in a way that touches `filevora_folders`.

## Data model

Additive, idempotent, all three dialects, forward-only. Fresh installs get the objects from `hostStatements`. Existing databases get them from `ALTER` in `migrate.ts` (duplicate-column errors are already ignored).

**`filevora_folders`**

- `id` (`createId('fld')`), `tenant_id`, `parent_id` nullable, `name`, `created_at`, `updated_at`, `trashed_at`.
- Index `(tenant_id, parent_id)`. MySQL prefixes text the same way sibling indexes do; id columns use the existing `id` type (`VARCHAR(64)` on MySQL, `TEXT` elsewhere). Name uses the `label` width (`VARCHAR(191)` on MySQL) but the application limit is 255 characters, so store `name` as `TEXT` / MySQL `VARCHAR(255)` if that fits the dialect helpers, otherwise `TEXT` and enforce 255 in the service.

**`filevora_assets`**

- `parent_id` nullable. Null means the root. Existing rows stay null.
- `display_name` text, not null in practice. Use `TEXT NOT NULL DEFAULT ''` on create and on `ALTER` (MySQL 8.4 and SQLite accept a default). Then `UPDATE filevora_assets SET display_name = id WHERE display_name IS NULL OR display_name = ''`. That backfill must not copy `original_name`.
- Index `(tenant_id, parent_id)` in `postMigrateStatements`, same MySQL prefix style as `filevora_assets_tenant_trashed`.

No `UNIQUE` on `(tenant_id, parent_id, name)`. Postgres treats null `parent_id` as distinct, so two root folders could share a name. Uniqueness is a locked check in the service.

`pnpm schema:check` imports `dist/`. Build, then update `currentSchemaSha256` in `packages/filevora/test/fixtures/schema-0.5.x.json` the way the drift script prints. Extend `schema-upgrade.test.ts` the way `filevora_bulk_runs` / `filevora_archives` were extended.

## Config

`defaults.folders: boolean`, env `FILEVORA_FOLDERS`, default `false`. Map it in `envSchema`, `ENV_OPTION_MAP`, `load.ts`, `schemas/config.schema.json` (via `pnpm manifest` / `scripts/build-schemas.ts`), `.env.example`, and the `filevora init` template. `config-surface.test.ts` `SAMPLE_ENV_VALUES` is `Record<EnvVarKey, string>` and must include the new key.

While false:

- Existing calls behave as before.
- File responses include `parentId: null` and `displayName` (the column; id until someone renames).
- A parent on create, and every folder route, fails with `FOLDERS_DISABLED` and persists nothing.
- `GET /files?parent=` and `GET /folders` are `LIST_QUERY_INVALID` until the feature is on, so a client that does not send `parent` is unchanged.
- `PATCH /files/:id/name` still works. `FOLDERS_DISABLED` does not apply to rename.
- Doctor reports the feature as off and does not fail (`status: 'pass'`, `required: false`).

Turning the flag on does not move existing files.

## Names

Shared trim-then-validate. Empty, blank, or longer than 255 is invalid. Reject `.`, `..`, `/`, `\`, and control characters (`\u0000-\u001F` and `\u007F`). A dot inside a file name is valid (`report.pdf`).

- Folder failures: `FOLDER_NAME_INVALID`.
- File public-name failures: `FILE_NAME_INVALID`. Do not write.

Sibling folder names are unique per parent after trim, checked in the same transaction as insert or rename. Lock the parent the way `lockQuota` locks the tenant (`packages/filevora/src/server/quota.ts`): Postgres `pg_advisory_xact_lock`, MySQL `GET_LOCK` (track and release like quota), SQLite relies on `BEGIN IMMEDIATE`. Use a distinct key prefix (`fvf:`) so folder creates do not take the quota lock. Root (`parent_id` null) locks the tenant root, not a row.

## Rules when the feature is on

- A file and a folder each have at most one parent. Null is the root.
- Move under self or a descendant: `FOLDER_CYCLE`.
- Other tenant or missing parent: `FOLDER_NOT_FOUND`.
- Depth is 1-based from the root. The 32nd nested folder is allowed. The 33rd is `FOLDER_TOO_DEEP`. On move, also reject when the moved folder's deepest descendant would pass 32. Cycle and depth run in the move transaction before the row changes.
- `PATCH /files/:id/parent` with `{ parentId: string | null }` updates the column only.
- Moving or renaming a folder does not rewrite `parent_id` on files except the folder row itself.
- File trash and restore keep `parent_id`. Purge deletes the file row as today.
- `DELETE /folders/:id` is permanent. It does not consult `FILEVORA_TRASH_ENABLED`. One transaction: point child files and child folders at the deleted folder's parent (or null), then delete the folder row. Response includes the reattached file count and folder count.
- Trash hides the folder from the live tree and keeps every child's `parent_id`. Restore puts that folder back. Children are not trashed with it.
- A file whose parent row is gone reads as `parentId: null` on `GET /files/:id`. That is not an error.
- A chain walk that cannot finish within 32 steps is `FOLDER_TOO_DEEP`.

## API

Every route calls a method on the `Files` instance. Add operations to the `FileOperation` union:

`folder.create`, `folder.list`, `folder.contents`, `folder.rename`, `folder.move`, `folder.delete`, `folder.trash`, `folder.restore`, `file.move`, `file.rename`.

`folder.trash` and `folder.restore` are required so an allowlist can tell them from file trash. Document in the changelog that an `authorize` allowlist must include the new names or those calls return forbidden. `return true` is unchanged.

| Method | Path | Body / query | Operation |
| --- | --- | --- | --- |
| POST | `/folders` | `{ name, parentId? }` | `folder.create` |
| GET | `/folders` | `parent=root` or `parent=<id>`, plus the same `trashed`, `limit`, `cursor` rules as `GET /files` | `folder.list` |
| PATCH | `/folders/:id` | `{ name }` | `folder.rename` |
| PATCH | `/folders/:id/parent` | `{ parentId: string \| null }` | `folder.move` |
| DELETE | `/folders/:id` | | `folder.delete` |
| POST | `/folders/:id/trash` | | `folder.trash` |
| POST | `/folders/:id/restore` | | `folder.restore` |
| GET | `/folders/contents` | see below | `folder.contents` |
| PATCH | `/files/:id/parent` | `{ parentId: string \| null }` | `file.move` |
| PATCH | `/files/:id/name` | `{ name }` | `file.rename` |

Register `GET /folders/contents` before any `GET /folders/:id` so `contents` is not captured as an id. Framework adapters mount `HTTP_ROUTES`. Do not add a route by hand in `filevora/next`, `express`, `fastify`, or `hono`.

`parent` is part of the list cursor on `GET /files` and `GET /folders`. Keep the existing `value\nid` cursor when `parent` is absent so in-flight cursors still work. When `parent` is present, encode a cursor that records it. Replaying a cursor with a different `parent`, or replaying an unfiltered cursor with `parent` set, is `LIST_QUERY_INVALID`. Limit defaults to 20 and cannot exceed 100. Do not add `page` to those two lists. Folder list `trashed` matches `GET /files`: default excludes trashed, `trashed=only` returns them.

`GET /files/:id` and list items gain `parentId: string | null` and `displayName: string`. `originalName` stays.

### Inserts accept optional `parentId`

Every `INSERT INTO files` path: chunked upload, direct upload, URL import, text files, PDF split, PDF merge, and a dedup `share` that creates a new row. Set `display_name` in that same statement:

- Upload: trimmed non-empty `filename`.
- URL import: the filename import already resolves (response filename, otherwise the URL path), trimmed when non-empty.
- Any other insert that already has a non-empty filename, including text files, split, merge, and dedup share: that filename, trimmed.
- Otherwise the new asset id.

An idempotency replay returns the original row and does not apply a different `display_name` or `parentId`. Dedup `return-existing` does not rename or move the existing row.

Semantic search is unchanged except that hits use `FileRecord`, so they gain `parentId` and `displayName`. Do not add a folder filter.

### Folder contents

`GET /folders/contents?parent=root` and `?parent=<folderId>`. Omitting `parent` means the root. This does not replace `GET /files`.

- `page` starts at 1, default 1. `0`, negative, or non-integer is `LIST_QUERY_INVALID`.
- `limit` default 50, min 1, max 100. Anything else is `LIST_QUERY_INVALID`.
- One combined sequence: child folders by `name` ascending, then files by `display_name` ascending, `id` breaks ties. Page 2 must not repeat page 1.
- A page past the end is `200` with `items: []` and the real `total`.
- `total` counts live child folders plus live files before paging. Count with the `(tenant_id, parent_id)` index. Do not load the folder into memory to slice it (`LIMIT`/`OFFSET` over `UNION ALL`, or equivalent, on SQLite, Postgres, and MySQL).

Response: `parentId` (`null` at the root), `path` (`{ id, name }[]` from the root down, root first; root request returns `[]`), `items`, `page`, `limit`, `total`.

Folder item: `{ kind: "folder", id, name, parentId, createdAt }`. No bytes, versions, URLs, or description.

File item, only: `kind: "file"`, `id`, `name` (`display_name`, not `originalName`), `bytes` (original `filevora_assets.bytes`), `contentType` (`detectedMime`, else `declaredMime`), `createdAt`, `lastAccessedAt` (existing column, or null; this request must not update it), `description` (stored short description or null; do not call Gemini), `versions`.

`versions`: derived versions that exist and are `ready`. Each `{ name, mimeType, bytes, url, expiresAt }`. Omit the original. Omit failed versions. An HLS package is one entry, `name: "hls"`, `url` the master playlist from `hlsMasterUrl` (same shape as delivery). Do not expand segments.

Sign those URLs in process with `signDeliveryToken` / the same HMAC content path and `delivery.urlTtlSeconds` (30..86400). Do not call S3 `signDownload`. Do not call `mintDeliveryUrls` (it signs the original and writes `last_accessed_at`). Do not write the delivery cache. Signing is part of `folder.contents` and does not also require `delivery.sign`.

Missing or other-tenant folder: `FOLDER_NOT_FOUND`. A trashed folder is `FOLDER_NOT_FOUND` unless `trashed=only`. Default contents are live children only. Feature off: `FOLDERS_DISABLED` and no read.

Client: `listFolderContents({ parent, page, limit })` on `createUploadClient`, plus the other folder and rename/move calls. No UI.

## Errors

Add to `packages/filevora/src/errors/catalog.ts` and a `docs/errors/<CODE>.md` page each. Do not change existing entries.

| Code | HTTP | When |
| --- | --- | --- |
| `FOLDERS_DISABLED` | 409 | Feature off and the caller set a parent or called a folder route. Nothing persisted. |
| `FOLDER_NOT_FOUND` | 404 | Missing parent, other tenant, or trashed folder on contents (unless `trashed=only`). |
| `FOLDER_CYCLE` | 409 | Move under self or a descendant. |
| `FOLDER_NAME_TAKEN` | 409 | Sibling folder already has that name. |
| `FOLDER_NAME_INVALID` | 400 | Empty, blank, too long, `.`, `..`, slash, backslash, or control character. |
| `FOLDER_TOO_DEEP` | 422 | Chain deeper than 32. |
| `FILE_NAME_INVALID` | 400 | Public file name failed the same character rules. |

`LIST_QUERY_INVALID` and `FILE_NOT_FOUND` already exist. Reuse them.

## Events

Event log only (`recordSystemEventRow` / `insertEventRow` inside the mutation transaction). Do not add these names to `WEBHOOK_EVENT_NAMES` or `WEBHOOK_EVENT_SET`. Payloads carry ids only. No URLs, no object keys, no counts.

- `folder.created`, `folder.renamed`, `folder.moved`, `folder.trashed`, `folder.restored`, `folder.deleted` with `{ folderId }` and, when a parent id is the point of the event, `{ folderId, parentId }`. `file_id` column stays null.
- `file.moved` and `file.renamed` with the file id only (`file_id` column set, payload `{ fileId }`).

Webhook and progress envelopes for existing file events may gain optional `parentId`. Do not bump `schemaVersion`.

## Docs and release shape

- `adr/0042-folders.md`.
- `docs/agents/folders.md`, a short section in the list docs, `llms.txt`, `skills/filevora/SKILL.md`.
- Capability `folders: "tested"` in `docs/agents/capabilities.hand.json` only after the tests exist. Allowlist it in `packages/filevora/test/foundations.test.ts`. Run `pnpm manifest`. Do not hand-edit `docs/agents/capabilities.json` or `packages/filevora/capabilities.json`.
- Changelog under `## Unreleased` (the release script stamps 1.10.0). Say that production hosts need `filevora migrate`, that the feature defaults off, that existing files gain `displayName` equal to their id, that a file id still finds the same object, and that authorize allowlists must include the new operation names.
- Do not claim the feature in the README until the tests below exist. After they exist, one short README mention is enough if other stable features are mentioned the same way. Agent docs are the contract.

## Tests the prompt requires

Do not weaken existing tests. Run new tests on SQLite and, where the suite already does, Postgres and MySQL.

- Migrate a database that already has files. `parent_id` null, `display_name` equals id, `original_name` and the object key unchanged. `GET /files` returns the same ids.
- Feature off: folder routes and `parentId` on create return `FOLDERS_DISABLED` and create nothing. `GET /files` and `GET /files/:id` succeed. `PATCH /files/:id/name` renames.
- Create a tree, move a file, rename a folder, fetch the file by id from the unfiltered list and from `?parent=`.
- Reject a cycle, a cross-tenant parent, and a duplicate sibling folder name.
- Delete a folder: every contained file still exists, is fetchable by id, and points at the deleted folder's parent.
- Trash a folder: children keep `parent_id` and still appear in `GET /files` with no `parent`. Restore shows the folder in the live tree again.
- Idempotent upload replay with a different `parentId` leaves the file where it was created.
- Two root folders cannot share a name. A 33rd nested folder is `FOLDER_TOO_DEEP`.
- Trash a file, restore it, `parent_id` unchanged.
- Quota unchanged by creating a folder.
- Contents: path from the root, mixed page (folders then files), file fields, derived ready version has `url` and `expiresAt`, no original URL.
- `page` defaults to 1, `limit` defaults to 50. `limit=101` and `page=0` are `LIST_QUERY_INVALID`. Page 2 does not repeat page 1. `total` counts the whole folder.
- Listing a folder does not change `last_accessed_at`.
- Renaming an ancestor changes `path[].name` on the next contents call without rewriting file rows.
- Upload `filename` becomes `display_name`. No usable filename stores the asset id. URL import stores the resolved filename, or the id when the import has none.
- `PATCH /files/:id/name` with `report.pdf` updates `display_name` only. `..`, a slash, an empty name, and a name longer than 255 are `FILE_NAME_INVALID`. Object key and `original_name` stay. Two files in one folder may share the new name.

## Sub-plans (implement in order)

| Step | File | Scope |
| --- | --- | --- |
| 01 | `filevora-1.10-folders-step-01-adr-schema.plan.md` | ADR 0042, config, migration, types, errors, schema drift. No routes yet. |
| 02 | `filevora-1.10-folders-step-02-folder-service.plan.md` | Create, list, rename, move. Names, lock, cycle, depth, events. |
| 03 | `filevora-1.10-folders-step-03-file-parent-name.plan.md` | `display_name` and optional `parentId` on every insert. Idempotency, dedup, move file, quota. |
| 04 | `filevora-1.10-folders-step-04-rename-list.plan.md` | File rename, `GET /files?parent=`, cursor binding, `FileRecord` fields. |
| 05 | `filevora-1.10-folders-step-05-delete-trash.plan.md` | Folder delete reattach, trash, restore. File trash keeps `parent_id`. |
| 06 | `filevora-1.10-folders-step-06-contents.plan.md` | Combined contents page and in-process derived URL signing. |
| 07 | `filevora-1.10-folders-step-07-http-client.plan.md` | Route table, handler, client, OpenAPI. |
| 08 | `filevora-1.10-folders-step-08-docs-manifest.plan.md` | Doctor, webhook/progress `parentId`, agent docs, capability, manifest. |
| 09 | `filevora-1.10-folders-step-09-tests-changelog.plan.md` | Prompt test matrix gaps, Unreleased changelog. No version bump. |

## Status

- [x] Step 01
- [ ] Step 02
- [ ] Step 03
- [ ] Step 04
- [ ] Step 05
- [ ] Step 06
- [ ] Step 07
- [ ] Step 08
- [ ] Step 09
