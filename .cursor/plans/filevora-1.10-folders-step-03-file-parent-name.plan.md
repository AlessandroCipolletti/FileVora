---
name: "Filevora 1.10 Folders — Step 03: file parent and display name"
overview: "Every asset insert sets display_name and optional parent_id. Idempotency and dedup stay put. Move one file. Quota unchanged."
todos:
  - id: inserts
    content: "Set display_name and parent_id on every INSERT INTO files"
    status: completed
  - id: idem
    content: "Replay ignores a different parentId and display_name"
    status: completed
  - id: dedup
    content: "share sets them on the new row; return-existing does not move or rename"
    status: completed
  - id: move
    content: "moveFile updates parent_id only and emits file.moved"
    status: completed
  - id: quota
    content: "Creating a folder does not change quota.usedBytes"
    status: completed
isProject: true
---

# Step 03 — File parent and display name

Master: `.cursor/plans/filevora-1.10-folders.plan.md`.

## Display name helper

`displayNameForInsert(filename: string | null | undefined, fileId: string): string` in `folder-name.ts`. Trim. If the trimmed value passes `assertFileDisplayName`, use it. If it is empty, use `fileId`. If it is non-empty but invalid (slash, `..`, longer than 255), fail the insert with `FILE_NAME_INVALID` rather than storing the id. Upload and import already reject some bad filenames; do not silently swap those for the id.

Call it from every asset insert. Grep `INSERT INTO files` in `packages/filevora/src` (service, dedup, pdf split/merge). Known sites include `service.ts` around the chunked create, direct upload, URL import, text create, PDF split, PDF merge, and `dedup.ts` share. There is no second code path that inserts an asset and skips the column.

`parent_id` is null when `parentId` is omitted. When it is set:

- Folders off: throw `FOLDERS_DISABLED` before the insert and before quota reservation. Create nothing.
- Folders on: the parent must be a folder in this tenant (`FOLDER_NOT_FOUND` otherwise) and the file's depth (parent chain + the file, counted as a level only if you count folders; a file under a depth-32 folder is allowed because the limit is on folder chains, not files). Do not reject a file for folder depth. Reject only a missing or foreign parent.

Put `display_name` and `parent_id` in the same `INSERT` column list. Do not `UPDATE` them afterwards on the happy path.

## Idempotency

Find the idempotency replay (upload session `idempotency_key`). A replay returns the original row. It must not run the insert again and must not `UPDATE` `parent_id` or `display_name` when the replay body differs.

## Dedup

- `return-existing`: return the existing row. Do not change its `parent_id` or `display_name`.
- `share` that inserts a new asset row: set `display_name` from that request's filename and `parent_id` from that request's `parentId`, with the same feature-off and parent checks.

## Move file

`moveFile(fileId, { parentId: string | null }, ctx)` authorizes `file.move`. Feature off: `FOLDERS_DISABLED` and no write. Updates `parent_id` and `updated_at` only. Does not change `original_name`, `display_name`, versions, or `original_object_key`. Missing file: `FILE_NOT_FOUND`. A folder id passed as the file id: `FILE_NOT_FOUND`. Parent rules match create. Event `file.moved` via `recordSystemEventRow` inside the transaction, `fileId` set, payload `{ fileId }` only, not a webhook type.

`mapFile` must return `parentId` and `displayName` from the row (`display_name` empty falls back to `id` only for rows the backfill has not seen).

## Quota

Creating, renaming, or moving a folder must not call `assertQuota` and must not change `bytes`. Add a test that reads `files.getUsage` (or the quota sum helper the suite already uses) before and after `createFolder` and expects the same `usedBytes`.

## Tests

Extend `folders-service.test.ts` or add `folders-files.test.ts`:

- Upload (the suite's smallest create helper) with `filename: "notes.txt"` stores that `display_name`. A create with no usable filename stores the asset id.
- URL import stores the resolved filename, or the id when the import has none. Use the existing URL-import test helper if one exists; do not add a network fetch.
- `parentId` while folders are off does not insert a row (`FOLDERS_DISABLED`).
- `parentId` while folders are on places the file. `GET` by id shows that `parentId`.
- Idempotent replay with a different `parentId` keeps the original parent.
- Dedup `return-existing` does not move or rename. Dedup `share` on a new row keeps the requested parent and name. Skip a dedup case if the test stack cannot enable `share` without Redis; the local stack used by dedup tests is the one to copy.
- `moveFile` changes only `parent_id`. Object key and `original_name` stay.
- Quota unchanged by `createFolder`.

Do not commit.
