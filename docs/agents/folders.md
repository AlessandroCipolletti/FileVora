# Folders

Optional folder tree for a file manager. Stable in 1.x. Decision record: [ADR 0042](../../adr/0042-folders.md).

`FILEVORA_FOLDERS` (`defaults.folders`) defaults to **false**. Leave it off unless the host wants a folder tree. A file id still finds, downloads, trashes, restores, purges, and deletes the same object. Do not address files by path. The SDK ships no folder component and no MCP tools. A host file manager calls `listFolderContents`.

## Before enabling

Run `filevora migrate`. It creates `filevora_folders` and adds `parent_id` and `display_name` on `filevora_assets`. Existing files stay at the root (`parent_id` null) until something moves them. `display_name` on those rows is the asset id. `original_name` stays the ingest name.

Omitting `parentId` on upload, direct upload, URL import, and text create stays valid and creates the file at the root, including while the flag is false. Sending a folder id, calling a folder route, or `PATCH /files/:fileId/parent` while the flag is false returns `FOLDERS_DISABLED` and writes nothing. `PATCH /files/:fileId/name` still renames. `GET /files` and `GET /files/:fileId` still succeed, and those responses include `parentId: null` and `displayName` (the asset id until rename). `GET /files/:id` on a `fld_` id is `FILE_NOT_FOUND`. A folder id is never required on get, delete, trash, restore, purge, delivery, transform, semantic search, or webhooks.

`filevora doctor` check `folders` passes in both states. It does not open the database.

## Names

`displayName` is the public name (`FileRecord.displayName`, contents `name`). `originalName` is the name stored at ingest. Rename updates `display_name` only. The object key stays `{tenantHash}/{fileId}_{version}.{ext}`, and `original_name` stays. Rename and move do not copy bytes. `GET /files?filename=` and sort `filename` still match `originalName`, not `displayName`. Upload `filename` becomes `display_name` when it is usable; otherwise the asset id is stored. Two files in one folder may share a `displayName`. Sibling folder names are unique under the same parent, including the root.

Creating, renaming, moving, trashing, or deleting a folder does not change `quota.usedBytes`. The 32nd nested folder is allowed. The 33rd is `FOLDER_TOO_DEEP`.

## Routes

| Need | HTTP | SDK | Client |
| --- | --- | --- | --- |
| Create | `POST /folders` | `files.createFolder` | `createFolder` |
| List children | `GET /folders?parent=root\|id` | `files.listFolders` | `listFolders` |
| Browser read | `GET /folders/contents` | `files.listFolderContents` | `listFolderContents` |
| Rename folder | `PATCH /folders/:folderId` | `files.renameFolder` | `renameFolder` |
| Move folder | `PATCH /folders/:folderId/parent` | `files.moveFolder` | `moveFolder` |
| Delete folder | `DELETE /folders/:folderId` | `files.deleteFolder` | `deleteFolder` |
| Trash folder | `POST /folders/:folderId/trash` | `files.trashFolder` | `trashFolder` |
| Restore folder | `POST /folders/:folderId/restore` | `files.restoreFolder` | `restoreFolder` |
| Move file | `PATCH /files/:fileId/parent` | `files.moveFile` | `moveFile` |
| Rename file | `PATCH /files/:fileId/name` | `files.renameFile` | `renameFile` |

`GET /files` with no `parent` returns every file in the tenant, including files inside folders and files whose folder is trashed. Do not treat a missing `parent` as the root. `parent=root` is files at the root. A folder id is the files in that folder.

`GET /folders/contents` (`listFolderContents`) is the browser read: one page of child folders, then files, for one parent (the root when `parent` is absent). `page` defaults to 1. `limit` defaults to 50 and cannot exceed 100. Contents default to live children. A trashed folder is `FOLDER_NOT_FOUND` unless `trashed=only`. The HTTP query and `files.listFolderContents` accept `trashed`. `createUploadClient().listFolderContents` takes `parent`, `page`, and `limit`. It signs ready derived version URLs in process and does not require `delivery.sign`. Listing does not update `last_accessed_at`. `path` is a breadcrumb of `{ id, name }` from the root (empty at the root). It is not a file address.

`POST /folders/:folderId/trash` hides that folder from the live tree and keeps every child's `parent_id`. Children are not trashed or deleted. Restore puts the folder back. `DELETE /folders/:folderId` is permanent. It ignores `FILEVORA_TRASH_ENABLED` / `trash.enabled`, reattaches child files and child folders to the deleted folder's parent, and deletes only the folder row. If a child folder would share a name with a folder already at that destination, the delete returns `FOLDER_NAME_TAKEN` and writes nothing. A child may keep the deleted folder's own name. File rows, bytes, versions, and embeddings stay. There is no cascade. Move and delete take one lock for the tenant tree, so two moves cannot form a cycle.

## Authorize

An `authorize` callback that returns `true` is unchanged. An allowlist must add:

`folder.create`, `folder.list`, `folder.contents`, `folder.rename`, `folder.move`, `folder.delete`, `folder.trash`, `folder.restore`, `file.move`, `file.rename`.

A missing name is `403 FORBIDDEN`.

## Events

Event log only. Ids only. Unknown names stay safe to ignore. `schemaVersion` stays `1`.

`folder.created` and `folder.moved` carry `{ folderId, parentId }`. `folder.renamed`, `folder.trashed`, `folder.restored`, and `folder.deleted` carry `{ folderId }`. The `file_id` column stays null.

`file.moved` and `file.renamed` carry `{ fileId }` only.

Progress events and webhook bodies for existing file events may include `parentId` (the folder id, or `null` at the root). Those names are not added to the webhook event list. See [docs/events.md](../events.md#folders-110).
