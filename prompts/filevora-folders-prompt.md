# Filevora folders

Add an optional folder tree to Filevora without a 2.0 and without changing how a file is read, downloaded, or deleted by its id.

This is a minor 1.x feature. [docs/stability.md](docs/stability.md) and [ADR 0032](adr/0032-stability-policy.md) already allow additive migrations, new routes, and new optional response fields in a minor. A major is required only for a breaking change. Shipping this as 2.0.0 would be wrong if the rules below are kept.

Filevora is already in production. Hosts that never create a folder must observe the same list, the same file record they already depend on, and the same object keys. The tree is for a host that wants a file-manager UI. Code that only knows file ids keeps working.

## Do not change

- `GET /files/:id`, `DELETE /files/:id`, trash, restore, purge, delivery, transform, semantic search, and webhooks. A file id remains sufficient. No call may require a folder id to find a file.
- Upload, direct upload, URL import, and text-file bodies that omit `parentId`. Those calls stay valid and keep creating a file at the root. `parentId` is an optional field. Sending it while folders are off returns `FOLDERS_DISABLED` and creates nothing.
- The default `GET /files` result. With no new query parameter, it still returns the tenant's files exactly as today, whether or not they sit in a folder. Do not switch the default to "root only". That would be a breaking change.
- S3 object keys. They stay `{tenantHash}/{fileId}_{version}.{ext}` from `assetObjectKey` in `packages/filevora/src/ids.ts`. Renaming a file or a folder must not copy bytes and must not change the key.
- `original_name` and everything that already reads it: download `Content-Disposition`, `GET /files` filename filter and sort, webhooks, and archives. The public name is a new column. Renaming does not rewrite `original_name`.
- Quota. Folders are not originals and not versions. `quota.usedBytes` does not change when a folder is created, renamed, or moved.
- The archive option `folders?: 'none' | 'kind' | 'date'` on `ArchiveCreateInput`. That chooses zip layout. Do not reuse that field or that word for this feature.
- Existing error codes and their HTTP statuses.

New response fields are optional additions. [docs/stability.md](docs/stability.md) says consumers ignore unknown JSON fields. Webhook and progress envelopes may gain an optional `parentId`. Do not bump `schemaVersion`.

## Default off

`FILEVORA_FOLDERS` defaults to false. `defaults.folders` in config matches it.

While it is false:

- Every existing call behaves as before.
- File responses include `parentId: null`.
- A request that sets a parent, and every folder route, fails with a new code `FOLDERS_DISABLED`. Do not persist a parent.
- `GET /files` ignores nothing it already understood. A new `parent` query parameter is `LIST_QUERY_INVALID` until the feature is on, so an old client that does not send it is unaffected.
- Doctor reports the feature as off. It does not fail.

Turning it on does not move existing files. Their `parentId` stays null, which means the root. They remain in the unfiltered list.

## Data model

Additive migration only, idempotent, all three dialects, following `hostStatements` in `packages/filevora/src/metadata/host-schema.ts`. Forward-only. No down migration.

New table `filevora_folders`:

- `id` with prefix `fld_`, via `createId`. A folder id must not be accepted as a file id. `GET /files/:id` on a folder id is `FILE_NOT_FOUND`.
- `tenant_id`, `parent_id` nullable, `name`, `created_at`, `updated_at`, `trashed_at`.
- Index `(tenant_id, parent_id)` on `filevora_folders` and on `filevora_assets`.
- No database foreign key unless the surrounding schema already uses one for the same kind of link. Enforce the parent in the service.

New nullable column `filevora_assets.parent_id`. Null means the root. Existing rows stay null.

The path is that parent chain. Do not add a path string column on files or folders. A stored string goes stale when any ancestor is renamed or moved, and rewriting every descendant is the wrong migration. `parent_id` is the saved path. The contents API walks it, at most 32 levels, and returns the chain. Postgres may use a recursive query. SQLite and MySQL may walk parents in the service. Object keys stay free of the path.

New column `filevora_assets.display_name`, text, not null. This is the public name. It is metadata. It is never written to the object, the object key, or a version.

The migration backfills every existing row with that row's asset id. Do not copy `original_name` onto old rows. Projects that already store objects under the asset id keep that id as the public name until someone renames the file.

Every insert sets `display_name` in the same statement that inserts the row:

- Upload: the `filename` from the upload body, after trim, when it is non-empty.
- URL import: the filename that import already resolves (the response filename, otherwise the URL path). Use it after trim when it is non-empty.
- Any other insert that already has a non-empty filename, including text files, split, merge, and a dedup `share` that creates a new row: that filename, after trim.
- When none of those yields a name, set `display_name` to the new asset id.

An idempotency replay returns the original row and does not apply a different `display_name`. A dedup `return-existing` does not rename the existing row.

Folders do not have object bytes, versions, descriptions, or embeddings.

## Rules when the feature is on

- A file has at most one parent folder. Null is the root.
- A folder has at most one parent folder. Null is the root.
- A folder cannot be moved under itself or under a descendant. That is `FOLDER_CYCLE`.
- A parent in another tenant, or a missing parent, is `FOLDER_NOT_FOUND`.
- Folder names are unique among sibling folders of the same parent, after trim. A duplicate is `FOLDER_NAME_TAKEN`. File `originalName` is not unique, and `displayName` is not unique either. Two files in one folder may share a public name. The id is the identity. Do not address files by path.
- Creating, uploading, importing, or copying a file may pass an optional `parentId`. Omitting it leaves the file at the root. The unfiltered list still returns it.
- Moving a file is `PATCH /files/:id/parent` with `{ parentId: string | null }`. It changes the column only.
- Moving or renaming a folder does not rewrite `parent_id` on files except for the folder row itself.
- Trash and restore of a file keep `parent_id`. Purge clears the file row as it does today.
- Deleting a folder never deletes, trashes, or purges the files inside it. Children, both files and subfolders, are reattached to the deleted folder's parent, or to the root when that parent is null. The caller receives the count of reattached files and folders. There is no cascade flag in this version.
- A trashed folder is hidden from the live tree. Reattach happens on permanent delete, not on trash, so restore puts the folder back with the same children.
- Emptying a name, a blank name, and a name longer than 255 characters are `FOLDER_NAME_INVALID`.

## API

Every route calls a method on the `Files` instance, the same way current routes do. Authorize with new operations `folder.create`, `folder.list`, `folder.contents`, `folder.rename`, `folder.move`, `folder.delete`, `file.move`, and `file.rename`. A host that returns true for every operation is unchanged. A host that lists operations must be documented in the changelog, because an allowlist that omits the new names will deny them.

- `POST /folders` body `{ name, parentId? }` creates a folder.
- `GET /folders?parent=root` and `GET /folders?parent=<folderId>` list child folders, not files.
- `PATCH /folders/:id` body `{ name }` renames a folder. The rules are below.
- `PATCH /files/:id/name` body `{ name }` renames a file. It updates `display_name` only. It works while folders are off. `FOLDERS_DISABLED` does not apply to this route.
- `PATCH /folders/:id/parent` body `{ parentId: string | null }` moves.
- `DELETE /folders/:id` permanently deletes the folder and reattaches children as above. This is not the file `DELETE` switch. It does not consult `FILEVORA_TRASH_ENABLED`.
- `POST /folders/:id/trash` and `POST /folders/:id/restore`. Trash hides the folder from the live tree and keeps every child's `parent_id`. Restore puts that folder back. Children are not trashed with it.
- `GET /files?parent=root` and `GET /files?parent=<folderId>` list files in that folder. This parameter is opt-in. Absent `parent` means all files, the current behavior, including files whose folder is trashed.
- `PATCH /files/:id/parent` moves one file.
- `GET /files/:id` gains optional `parentId: string | null` and `displayName: string`. `originalName` stays the ingest name.
- `GET /folders/contents` is the folder browser read. It is specified below. It does not replace `GET /files`.

`parent` is part of the list cursor on `GET /files` and `GET /folders`, the same way `parseListQuery` already binds `sort`, `order`, and filters. Replaying a cursor with a different `parent` is `LIST_QUERY_INVALID`. Those two lists keep cursor pagination: `limit` defaults to 20 and cannot exceed 100. Do not add `page` to them. A folder list respects the same `trashed` values as `GET /files`: default excludes trashed folders, `trashed=only` returns them.

## Folder contents

`GET /folders/contents?parent=root` and `GET /folders/contents?parent=<folderId>` return one page of what is directly inside that folder: child folders and files together. This is the call a host uses to open a folder. Filevora still ships no UI component.

Query:

- `parent` is `root` or a folder id. Omitting it means the root.
- `page` is the page number, starting at 1. Default 1. `0`, a negative, or a non-integer is `LIST_QUERY_INVALID`.
- `limit` is how many items per page. Default 50. Minimum 1. Maximum 100. Anything else is `LIST_QUERY_INVALID`.

The page is one combined sequence, not two independent pages. Order is child folders by name ascending, then files by `display_name` ascending. `id` breaks ties. Page 1 is items 1–50 of that sequence, page 2 is items 51–100, and so on. A page past the end is `200` with `items: []` and the real `total`. Count with the `(tenant_id, parent_id)` index. Do not load the whole folder into memory to slice it.

Response:

- `parentId`: `null` at the root, otherwise the requested folder id.
- `path`: `{ id, name }[]` from the root down to the requested folder, root first. The root request returns `[]`. Each entry is an ancestor the caller can open. Names are the stored labels, not a joined string.
- `items`: the page. A folder entry is `{ kind: "folder", id, name, parentId, createdAt }`. A file entry is the asset projection below. Folders have no bytes, versions, URLs, or description.
- `page`, `limit`, `total`. `total` counts live child folders plus live files, before paging.

File entry, only the fields below. Do not return the full `FileRecord`. Do not return `textContent`, checksums, or object keys.

- `kind`: `"file"`.
- `id`.
- `name`: `display_name`, the public name. Do not put `originalName` on this projection.
- `bytes`: the original object size, `filevora_assets.bytes`. Not the sum of versions.
- `contentType`: `detectedMime`, or `declaredMime` when detection has not run.
- `createdAt`.
- `lastAccessedAt`: the existing `last_accessed_at` column, or `null` when it has never been set. Filevora already writes that column when delivery URLs are minted and when delivered bytes are read. Read it here. Do not add a second timestamp. This request must not update the column. Opening a folder is not a request for each file.
- `description`: the stored short description, or `null`. Do not call Gemini while listing.
- `versions`: an array of derived versions that already exist and are `ready`. Each item is `{ name, mimeType, bytes, url, expiresAt }`. Omit the original. Omit failed versions. An HLS package is one entry, `name: "hls"`, `url` the master playlist, the same URL shape delivery already mints. Do not expand segments.

Sign those derived URLs in process, with the same HMAC content path and TTL rules as variant delivery (`delivery.urlTtlSeconds`, between 30 and 86400 seconds). Do not call S3 `signDownload`. Do not call `mintDeliveryUrls`, because that method also signs the original and writes `last_accessed_at`. Do not write the delivery cache as a side effect of this list. A page of 50 files stays a database read plus local signing.

A missing or other-tenant folder is `FOLDER_NOT_FOUND`. A trashed folder is `FOLDER_NOT_FOUND` on this route unless `trashed=only`. Default contents are live children only. Feature off is `FOLDERS_DISABLED` and reads nothing.

Authorize with `folder.contents`. Document it next to the other new operation names. A host allowlist that omits it denies the route. Signing the derived URLs is part of this operation. It does not also require the delivery operation.

Client: `listFolderContents({ parent, page, limit })` on `createUploadClient`. No UI.

Every path that inserts a file row accepts optional `parentId`: chunked upload, direct upload, URL import, text files, PDF split/merge, and a dedup `share` that creates a new row. A dedup `return-existing` returns the existing row and does not move it. An idempotency replay returns the original row and does not apply a different `parentId`.

Semantic search is unchanged. Hits already carry the file record, so they gain `parentId` and stay global. Do not add a folder filter to that experimental route in this change.

The worker never reads `parent_id`. Jobs and object bytes do not include the folder.

Folder routes accept the same `authenticate` principal as file routes. `tenantId` comes from the principal, never from the body. Framework adapters that mount the route table pick up the new routes. Do not add a route by hand in `filevora/next`, `express`, `fastify`, or `hono`.

Client: add the same calls on `createUploadClient`. Do not build a UI component.

MCP data tools stay out of this change. They are experimental and are not required for the HTTP contract.

## Concurrency and names

Enforce sibling folder names in the same transaction as the insert or rename. Do not use a SQL `UNIQUE` on nullable `parent_id`. Postgres treats those nulls as distinct, so two root folders could share a name. Lock the parent the way quota locks the tenant, then check the sibling name.

Reject `.`, `..`, `/`, `\`, and control characters in a folder name, in addition to the empty and 255-character checks. The name is a label, not a path segment the server joins. A folder rename (`PATCH /folders/:id`) uses that same check and returns `FOLDER_NAME_INVALID`.

A file public name uses the same empty, blank, 255-character, slash, backslash, and control-character checks. The whole name `.` or `..` is invalid. A dot inside the name is valid, so `report.pdf` is accepted. Trim before saving. An invalid file name is `FILE_NAME_INVALID` and does not write. File public names are not unique among siblings. Renaming a file does not change `parent_id`, `original_name`, versions, or object keys. The worker never reads `display_name`.

`file.renamed` is a new event. The payload is the file id only, same as the other new events. Unknown event names stay safe for old consumers.

A chain of parents deeper than 32 is `FOLDER_TOO_DEEP`. The cycle check and the depth check run in the move transaction before the row is updated.

Reattach on folder delete is one transaction: point child files and child folders at the deleted folder's parent, then remove the folder row. A file whose parent row is already gone reads as `parentId: null` and is not an error on `GET /files/:id`.

New events, safe for old consumers because unknown event names are ignored: `folder.created`, `folder.renamed`, `folder.moved`, `folder.trashed`, `folder.restored`, `folder.deleted`, and `file.moved`. Payloads carry ids only. No URLs, no object keys.

New error codes go through the existing error catalog and the generated OpenAPI document, the same path bulk operations used. Add the operations to the `FileOperation` union in `packages/filevora/src/types/index.ts`. Document in the changelog that an `authorize` allowlist must include the new names or those calls return forbidden. Hosts that authorize with `return true` are unchanged.

## Docs and release shape

- New ADR `adr/0042-folders.md`. Do not edit an accepted ADR in place.
- Mark the feature in `docs/agents/capabilities.hand.json`, add it to the allowlist in `packages/filevora/test/foundations.test.ts`, then run `pnpm manifest`. Do not hand-edit the generated capability files. Status is `tested` only after the tests below exist. Until then do not claim it in the README.
- Agent page `docs/agents/folders.md` and a short section in the list docs. State that `GET /files` without `parent` is unchanged.
- Changelog entry under the next minor. Say that production hosts need `filevora migrate`, that the folder feature defaults off, that existing files gain `displayName` equal to their id, and that a file id still finds the same object.
- `pnpm schema:check` must pass. Update the schema drift fixture the way previous additive tables did (`filevora_bulk_runs`, `filevora_archives`).

## Tests

Add focused tests. Do not weaken existing ones.

- Migrate a database that already has files. Those files have `parent_id` null and `display_name` equal to their id. `original_name` and the object key are unchanged. `GET /files` returns the same ids as before the migration.
- With the feature off, folder routes and `parentId` on create return `FOLDERS_DISABLED`. `GET /files` and `GET /files/:id` still succeed. `PATCH /files/:id/name` still renames.
- Create a tree, move a file, rename a folder, and fetch the file by id from the root list and from `?parent=`.
- Reject a cycle, a cross-tenant parent, and a duplicate sibling folder name.
- Delete a folder and assert every contained file still exists, is still fetchable by id, and now points at the deleted folder's parent.
- Trash a folder and assert its children keep `parent_id` and still appear in `GET /files` with no `parent` filter. Restore the folder and assert the live tree shows it again.
- Replay an idempotent upload with a different `parentId` and assert the file stays where it was created.
- Two root folders cannot share a name. A 33rd nested folder is `FOLDER_TOO_DEEP`.
- Trash a file, restore it, and assert `parent_id` is unchanged.
- Quota is unchanged by creating a folder.
- `GET /folders/contents?parent=` returns the path from the root, then a page that mixes child folders and files in that order. Each file has `id`, `name` (`display_name`), `bytes`, `contentType`, `createdAt`, `lastAccessedAt`, `description`, and `versions` without the original. A derived ready version includes `url` and `expiresAt`.
- `page` defaults to 1 and `limit` defaults to 50. `limit=101` and `page=0` are `LIST_QUERY_INVALID`. Page 2 does not repeat page 1. `total` counts the whole folder.
- Listing a folder does not change `last_accessed_at` and does not include an original URL.
- Renaming an ancestor changes `path[].name` on the next contents call without rewriting file rows.
- A new upload with `filename` stores that string as `display_name`. A create with no usable filename stores the asset id. A URL import stores the resolved filename, or the id when the import has none.
- `PATCH /files/:id/name` with `report.pdf` updates `display_name` only. `..`, a slash, an empty name, and a name longer than 255 characters are `FILE_NAME_INVALID`. The object key and `original_name` stay put. Two files in one folder may share the new name.
- Run the new tests on SQLite and, where the suite already does, Postgres and MySQL.

## Stop

- Do not put the folder path into the object key, and do not store the path as a string column.
- Do not make `GET /files` root-only, and do not change its cursor pagination. An added `displayName` field is fine. Do not replace that list with the folder-contents projection.
- Do not copy `original_name` into `display_name` for rows that already exist. Do not write `display_name` into the object key or the object bytes.
- Do not build a UI component. The contents route is the library's folder browser.
- Do not delete file bytes because a folder was deleted.
- Do not add a second parent, a symlink, or a path-based get.
- Do not log file ids in a new way that includes signed URLs.
- Do not mark the feature `tested` without the tests, and do not mark it experimental to avoid those tests. This is a stable 1.x addition once the tests exist.
