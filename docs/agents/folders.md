# Folders

Optional folder tree for a file manager. Stable in 1.x. Decision record: [ADR 0042](../../adr/0042-folders.md).

`FILEVORA_FOLDERS` (`defaults.folders`) defaults to **false**. Leave it off unless the host wants a folder tree. A file id still finds, downloads, trashes, restores, purges, and deletes the same object. There are no MCP tools and no UI component. The browser read is `listFolderContents`.

## Before enabling

Run `filevora migrate`. It creates `filevora_folders` and adds `parent_id` and `display_name` on `filevora_assets`. Existing files stay at the root (`parent_id` null) until something moves them. `display_name` on those rows is the asset id. `original_name` stays the ingest name.

While the flag is false, a parent on create and every folder route return `FOLDERS_DISABLED` and write nothing. `PATCH /files/:fileId/name` still renames. `GET /files` and `GET /files/:fileId` still succeed. `GET /files/:id` on a `fld_` id is `FILE_NOT_FOUND`.

`filevora doctor` check `folders` passes in both states. It does not open the database.

## Names

`displayName` is the public name (`FileRecord.displayName`, contents `name`). `originalName` is the name stored at ingest. Rename updates `display_name` only. The object key and `original_name` stay. Upload `filename` becomes `display_name` when it is usable; otherwise the asset id is stored.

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

`GET /files` with no `parent` is the full tenant list. `parent=root` is files at the root. A folder id is the files in that folder.

`GET /folders/contents` is the browser read: one page of child folders, then files, for one parent (the root when `parent` is absent). It signs ready derived version URLs in process and does not require `delivery.sign`.

`DELETE /folders/:folderId` reattaches child files and folders to the deleted folder's parent. File rows, bytes, versions, and embeddings stay. Delete ignores `trash.enabled`.

## Authorize

An `authorize` callback that returns `true` is unchanged. An allowlist must add:

`folder.create`, `folder.list`, `folder.contents`, `folder.rename`, `folder.move`, `folder.delete`, `folder.trash`, `folder.restore`, `file.move`, `file.rename`.

A missing name is `403 FORBIDDEN`.

## Events

Event log only. Ids only. Unknown names stay safe to ignore. `schemaVersion` stays `1`.

`folder.created` and `folder.moved` carry `{ folderId, parentId }`. `folder.renamed`, `folder.trashed`, `folder.restored`, and `folder.deleted` carry `{ folderId }`. The `file_id` column stays null.

`file.moved` and `file.renamed` carry `{ fileId }` only.

Progress events and webhook bodies for existing file events may include `parentId` (the folder id, or `null` at the root). Those names are not added to the webhook event list. See [docs/events.md](../events.md#folders-110).
