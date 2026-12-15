---
name: "Filevora 1.10 Folders — Step 02: folder service"
overview: "Files methods for create, list, rename, and move. Name rules, parent lock, cycle, depth, events. Feature-off gate."
todos:
  - id: names
    content: "Shared folder and file name validators"
    status: completed
  - id: lock
    content: "Parent advisory lock distinct from quota"
    status: completed
  - id: crud
    content: "createFolder, listFolders, renameFolder, moveFolder"
    status: completed
  - id: events
    content: "folder.created, folder.renamed, folder.moved in the event log"
    status: completed
  - id: tests
    content: "Cycle, cross-tenant, sibling names, depth, feature off"
    status: completed
isProject: true
---

# Step 02 — Folder service

Master: `.cursor/plans/filevora-1.10-folders.plan.md`.

Add methods on `FileService` in `packages/filevora/src/server/service.ts` (or a sibling module it calls, if the file is past a size where a new `packages/filevora/src/server/folders.ts` keeps the SQL out of the class). The HTTP step will call these methods. Export them on the `Files` public type in `packages/filevora/src/server/index.ts` the same way `trash` is exported.

## Gate

`requireFolders(config)` throws `FOLDERS_DISABLED` when `config.defaults.folders` is false. Create, list, rename, and move call it before any write or read. List must not query folders when the flag is off.

## Names

`packages/filevora/src/server/folder-name.ts`:

- `assertFolderName(raw: unknown): string` trims, then rejects empty, length > 255, `.`, `..`, `/`, `\`, and control characters with `FOLDER_NAME_INVALID`.
- `assertFileDisplayName` uses the same rules and `FILE_NAME_INVALID`. A dot inside the name is valid. This step only needs the folder validator at runtime. Export the file validator for step 04.

## Lock

`lockFolderParent(sql, tenantId, parentId: string | null)` inside the caller's transaction. Copy the dialect branches of `lockQuota` with key prefix `fvf:` and a hash of `tenantId + parentId` (`root` when null). Postgres `pg_advisory_xact_lock`. MySQL `GET_LOCK` and the existing quota-lock tracker if that tracker is what releases the lock on commit; if the tracker is quota-specific, release `GET_LOCK` the same way rather than skipping release. SQLite: no extra statement (the transaction's `BEGIN IMMEDIATE` serializes). Do not call `lockQuota`.

## Parent check

In the same transaction, after the lock:

- `parentId` null is the root. No row lookup.
- Otherwise load `filevora_folders` where `id` and `tenant_id` match. Missing row: `FOLDER_NOT_FOUND`. Do not accept a file id as a parent.
- Walk ancestors for cycle and depth. Cap the walk at 33. Seeing the folder being moved: `FOLDER_CYCLE`. Depth of the node being placed (ancestors + itself) > 32: `FOLDER_TOO_DEEP`. On move, add the height of the subtree being moved (its deepest descendant). A create has subtree height 0.

## Sibling name

After the lock, before insert or rename:

```sql
SELECT id FROM filevora_folders
WHERE tenant_id = ? AND name = ?
  AND ((? IS NULL AND parent_id IS NULL) OR parent_id = ?)
  AND id <> ?
```

Bind `parentId` twice. Exclude the folder being renamed. A hit is `FOLDER_NAME_TAKEN`. Two root folders with the same name must fail. The same name under a different parent is allowed.

## Methods

All take `RequestContext` and call `ctx.authorize` with the matching operation when `authorize` is set, same pattern as `trash`. Tenant id comes from `ctx.principal.tenantId`, never from the body.

- `createFolder({ name, parentId? }, ctx)` → `FolderRecord`. `createId('fld')`. Insert in a transaction with the lock, parent check, depth check, and sibling check. Event `folder.created`.
- `listFolders({ parent, limit?, cursor?, trashed? }, ctx)`. `parent` is required as `root` or a folder id. Unknown `parent` values are `LIST_QUERY_INVALID`. `root` means `parent_id IS NULL`. Limit default 20, max 100, same parser style as `parseListQuery`. `trashed` default `exclude`. Cursor records `parent` (step 04's file-list cursor can share a helper if it already exists; otherwise a small base64url JSON `{ parent, value, id }` is enough). Replaying it with a different `parent` is `LIST_QUERY_INVALID`. Order by `name`, then `id`. Return `{ items, nextCursor }`. Child folders only, not files.
- `renameFolder(id, { name }, ctx)`. Same name rules and sibling check. Does not change `parent_id` on files or on child folders. Event `folder.renamed`.
- `moveFolder(id, { parentId: string | null }, ctx)`. Cycle, depth, sibling name at the destination, then update `parent_id` and `updated_at` on that folder row only. Event `folder.moved` with `{ folderId, parentId }`.

Missing folder in this tenant: `FOLDER_NOT_FOUND`.

## Events

Inside the transaction, `recordSystemEventRow` from `packages/filevora/src/webhooks/notify.ts` with `webhook` omitted or false, `deferWake: true`, `fileId` null, payload ids only. After commit, `publishCommittedWake` only. Do not add the types to `WEBHOOK_EVENT_SET`.

## Tests

New `packages/filevora/test/folders-service.test.ts` using the same local stack as other service tests (`test/local-stack.ts`). Enable folders in that file's config. Cover:

- Feature off: create throws `FOLDERS_DISABLED` and inserts no row.
- Two root folders cannot share a name (`FOLDER_NAME_TAKEN`). The same name under another parent works.
- Cross-tenant parent is `FOLDER_NOT_FOUND`.
- Move under self and under a descendant is `FOLDER_CYCLE`.
- A 33rd nested folder is `FOLDER_TOO_DEEP`. The 32nd succeeds.
- `.`, `..`, `/`, `\`, blank, and 256 characters are `FOLDER_NAME_INVALID`.
- Rename does not change a child's `parent_id`.

SQLite is enough in this step if the stack helper is SQLite-only. Do not weaken other tests. Do not commit.
