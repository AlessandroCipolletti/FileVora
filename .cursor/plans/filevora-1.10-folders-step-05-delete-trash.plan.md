---
name: "Filevora 1.10 Folders — Step 05: delete, trash, restore"
overview: "Permanent folder delete reattaches children. Trash and restore hide and show the folder without touching children. File trash keeps parent_id."
todos:
  - id: delete
    content: "DELETE folder reattaches files and subfolders in one transaction"
    status: completed
  - id: trash
    content: "Trash and restore a folder without cascading"
    status: completed
  - id: file-trash
    content: "File trash and restore leave parent_id unchanged"
    status: completed
  - id: orphan
    content: "A missing parent reads as parentId null on GET"
    status: completed
isProject: true
---

# Step 05 — Delete, trash, restore

Master: `.cursor/plans/filevora-1.10-folders.plan.md`.

Feature off: `deleteFolder`, `trashFolder`, and `restoreFolder` throw `FOLDERS_DISABLED` and write nothing.

These methods do not delete object bytes, versions, embeddings, or file rows.

## Delete

`deleteFolder(id, ctx)` authorizes `folder.delete`. Ignores `FILEVORA_TRASH_ENABLED` and `config.trash.enabled`. One transaction:

1. Load the folder in this tenant or `FOLDER_NOT_FOUND`.
2. `UPDATE filevora_assets SET parent_id = ?, updated_at = ? WHERE tenant_id = ? AND parent_id = ?` with the deleted folder's `parent_id` (possibly null).
3. The same update on `filevora_folders` for child folders.
4. `DELETE FROM filevora_folders WHERE id = ? AND tenant_id = ?`.
5. Event `folder.deleted` with `{ folderId }` only.

Return `{ id, reattachedFiles, reattachedFolders }` using the update counts. Children that were already trashed are reattached too. Their `trashed_at` stays. Do not purge them.

A file that pointed at this folder is still `GET`able by id and now has the deleted folder's parent (null if the folder was at the root).

## Trash and restore

`trashFolder(id, ctx)` authorizes `folder.trash`. Sets `trashed_at` and `updated_at` on that folder row only. Does not change any child's `parent_id`. Does not set `trashed_at` on files or subfolders. Event `folder.trashed`.

`restoreFolder(id, ctx)` authorizes `folder.restore`. Clears `trashed_at`. Event `folder.restored`.

Live folder list (`trashed` default `exclude`) hides a trashed folder. `trashed=only` returns it. `GET /files` with no `parent` still returns the children. `GET /files?parent=<trashedFolderId>` still lists those children, because the filter is the column, not "folder is live". Contents (step 06) is the route that hides a trashed folder.

Restoring the folder makes it show up in the live folder list again with the same children.

## File trash

Do not change file trash, restore, or purge except to assert they leave `parent_id` in place. Purge still removes the file row. If a test shows purge nulls `parent_id` before delete, that is fine as long as the row is gone. Trash then restore must show the same `parent_id`.

## Orphan

If a file's `parent_id` points at a folder row that is not there, `mapFile` still returns that raw id only when the row exists. The master plan says a missing parent reads as `parentId: null` on `GET /files/:id` and is not an error. Resolve that on read: if `parent_id` is non-null and no `filevora_folders` row exists for that id and tenant, return `parentId: null`. Do not write the column on read. Do not do this for a trashed folder: the row exists, so `parentId` stays the trashed folder's id.

## Tests

- Delete a folder that contains a file and a subfolder. Both still exist. The file is fetchable by id. Both point at the deleted folder's parent. Bytes and object key unchanged.
- Trash a folder. Children keep `parent_id`. They appear in `GET /files` / `files.list` with no `parent`. The live folder list omits the folder. Restore puts it back.
- Trash and restore a file. `parent_id` unchanged.
- Feature off: delete throws `FOLDERS_DISABLED` and the folder row (if you inserted one with SQL) is still there. Prefer calling the method with the flag off and zero folders.

Do not commit.
