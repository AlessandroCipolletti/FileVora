---
name: "Filevora 1.10 Folders — Step 04: rename and list parent"
overview: "PATCH file name works with folders off. GET /files parent filter is opt-in. Cursor binds parent. FileRecord exposes parentId and displayName."
todos:
  - id: rename
    content: "renameFile updates display_name only"
    status: completed
  - id: list
    content: "Optional parent filter on GET /files without changing the default"
    status: completed
  - id: cursor
    content: "Cursor records parent; mismatch is LIST_QUERY_INVALID"
    status: completed
  - id: record
    content: "List, get, and search return parentId and displayName"
    status: completed
isProject: true
---

# Step 04 — File rename and list parent

Master: `.cursor/plans/filevora-1.10-folders.plan.md`.

## Rename

`renameFile(fileId, { name }, ctx)` authorizes `file.rename`. It does **not** call `requireFolders`. It works while folders are off.

`assertFileDisplayName`. Update `display_name` and `updated_at` only. Do not change `parent_id`, `original_name`, versions, or `original_object_key`. The worker must not gain a read of `display_name`.

Event `file.renamed`, payload `{ fileId }` only, event log, not a webhook name.

Invalid names (`..`, a slash, empty, longer than 255, `\`, control characters, the whole name `.`) throw `FILE_NAME_INVALID` and do not write. `report.pdf` is valid. Two files in one folder may both be renamed to the same `display_name`.

## List filter

`ListQueryInput` and `parseListQuery` gain optional `parent?: string`.

- Absent or empty: do not filter on `parent_id`. This is today's list, including files inside folders and files whose folder is trashed.
- Present while folders are off: `LIST_QUERY_INVALID`. Do not filter.
- `root`: `parent_id IS NULL`.
- A folder id: that `parent_id`, and the folder must exist in the tenant or the list is `FOLDER_NOT_FOUND` (an empty folder is an empty page, not an error). Another tenant's folder id is `FOLDER_NOT_FOUND`.
- Any other token (`/`, `..`, a file id) is `LIST_QUERY_INVALID` for a file id and `FOLDER_NOT_FOUND` for a well-formed missing folder id. A `file_` id used as `parent` is `FOLDER_NOT_FOUND`.

`storedListSql` in `list-query.ts` adds the predicate. Keep every existing filter. Default sort stays as it is today (`filename` still sorts by `original_name`, not `display_name`).

`trashed` behavior is unchanged. `parent=root` still respects `trashed`.

## Cursor

`encodeListCursor` / `decodeCursor` today are `value\nid`. Keep that encoding when `parent` is absent so existing cursors still page an unfiltered list.

When `parent` is set, encode a distinct payload that includes `parent` (base64url JSON `{ v: 2, value, id, parent }` is fine). Decoding:

- v2 cursor with a different `parent` than the request, or a v2 cursor on a request with no `parent`: `LIST_QUERY_INVALID`.
- v1 cursor (`value\nid`) on a request that sets `parent`: `LIST_QUERY_INVALID`.
- v1 cursor with no `parent`: unchanged.

Apply the same parent binding to `listFolders` if step 02 used a different shape. One helper is enough.

Limit stays default 20, max 100. Do not add `page` to `GET /files` or `GET /folders`.

## Projection

`mapFile` sets `parentId` and `displayName` on every `FileRecord` from list, get, getMany, and semantic search. Search stays global. Do not add a folder filter to semantic search.

`GET /files/:id` on a folder id remains `FILE_NOT_FOUND`.

## Tests

- Folders off: `PATCH` name via the service method renames `display_name`. `original_name` and the object key stay. `GET /files?parent=root` is `LIST_QUERY_INVALID`. `GET /files` still returns the file.
- Folders on: create a tree, move a file, rename a folder, fetch the file by id, from the unfiltered list, and from `?parent=<folderId>`.
- Unfiltered list still returns a file that sits in a folder.
- Cursor from `parent=root` replayed with another parent is `LIST_QUERY_INVALID`.
- Two files in one folder can share a display name.
- `..`, `/`, empty, and 256 characters are `FILE_NAME_INVALID`.

Do not commit.
