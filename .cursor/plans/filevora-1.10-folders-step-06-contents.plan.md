---
name: "Filevora 1.10 Folders — Step 06: folder contents"
overview: "Paged mixed folder and file read. Path chain. Derived URLs signed in process without touching last_accessed_at."
todos:
  - id: query
    content: "UNION page ordered folders then files, counted with the parent index"
    status: completed
  - id: path
    content: "Ancestor path, max 32, names are stored labels"
    status: completed
  - id: sign
    content: "Ready derived versions only, HMAC, no mintDeliveryUrls"
    status: completed
  - id: tests
    content: "Paging, validation, access timestamp, ancestor rename"
    status: completed
isProject: true
---

# Step 06 — Folder contents

Master: `.cursor/plans/filevora-1.10-folders.plan.md`. Read the contents section there. This step is the service method. Step 07 mounts the route.

`listFolderContents({ parent?, page?, limit?, trashed? }, ctx)` authorizes `folder.contents`. Feature off: `FOLDERS_DISABLED` and no SELECT against folders (a file read to sign URLs must not happen either).

## Query

- Omitted `parent` or `root`: root. `parentId` in the response is null. `path` is `[]`.
- A folder id: load it in this tenant. Missing or other tenant: `FOLDER_NOT_FOUND`. `trashed_at` set and `trashed` is not `only`: `FOLDER_NOT_FOUND`. `trashed=only` reads that trashed folder.
- Default children are live: folders with `trashed_at` null, files passing the same live predicate `GET /files` uses (`LIVE_FILE_PREDICATE` in `live-file.ts`), not aborted uploads.
- `page` default 1. `0`, negative, or non-integer: `LIST_QUERY_INVALID`.
- `limit` default 50, minimum 1, maximum 100. Else `LIST_QUERY_INVALID`.

One sequence, not two pages. Order: folders first (`name ASC`, `id ASC`), then files (`display_name ASC`, `id ASC`).

Implement with SQL the three dialects share:

- `COUNT(*)` on `filevora_folders` plus `COUNT(*)` on `filevora_assets`, both filtered by `tenant_id` and parent. That is `total`.
- A `UNION ALL` of the two projections with a sort key (`0` for folder, `1` for file), `ORDER BY`, `LIMIT`, `OFFSET` of `(page - 1) * limit`.

Do not `SELECT` the whole folder and slice in JavaScript. A page past the end returns `200` with `items: []` and the real `total`.

Select only the columns the projection needs. For files that includes `bytes`, `detected_mime`, `declared_mime`, `created_at`, `last_accessed_at`, `description_short`, `display_name`, `url_salt`, `visibility`. Do not select `text_content`, checksums, or object keys into the response.

## Path

Walk `parent_id` from the requested folder to the root, at most 32 steps, then reverse so the root-most ancestor is first. Each entry is `{ id, name }` from the stored folder name, not a joined string. A missing ancestor stops the walk and returns the chain that still exists (do not throw on an orphan mid-chain unless the walk exceeds 32, which is `FOLDER_TOO_DEEP`). Renaming an ancestor must show the new name on the next call without any file `UPDATE`.

## File item

`{ kind: "file", id, name, bytes, contentType, createdAt, lastAccessedAt, description, versions }`.

- `name` is `display_name`. Do not add `originalName`.
- `contentType` is `detected_mime` when set, otherwise `declared_mime`.
- `description` is `description_short` or null. Do not call Gemini.
- `versions`: rows in `filevora_asset_versions` for that file with `status = 'ready'` and `name` not the original. If the original is not stored as a version row, just skip a row whose name is `original`. Each item `{ name, mimeType, bytes, url, expiresAt }`. Failed rows are omitted. HLS: if the ready version is the HLS package, emit one item `name: "hls"` whose `url` is `hlsMasterUrl` from `packages/filevora/src/security/hls-token.ts` (the same inputs `signHlsUrl` uses: base URL, signing secret, file id, package id, salt, visibility, exp). Do not expand segments. Do not call `getHlsUrl` or `signHlsUrl` if those authorize `delivery.sign` or touch access time. Call `hlsMasterUrl` directly.

## Signing

For a normal ready version, build the URL the way `FileService.contentPath` does: `signDeliveryToken` in `packages/filevora/src/security/delivery.ts` with the file id, version name, `url_salt`, and `exp = now + delivery.urlTtlSeconds`. Prefix `publicBaseUrl`. `expiresAt` is the ISO time of `exp`.

Do not call `mintDeliveryUrls`. Do not call `touchAccess`. Do not write `last_accessed_at`. Do not call `invalidateDeliveryCache` or the delivery URL cache writer. Do not call S3 `signDownload`. A page of 50 files is the contents query, a versions query for those ids, and local HMAC.

`folder.contents` is the only authorize operation. Do not also require `delivery.sign`.

This request must not update `updated_at` either.

## Tests

Use a file that already has a ready derived version if the local stack can publish one without FFmpeg (a thumbnail row inserted into `filevora_asset_versions` is enough). Assert:

- Path from the root, then a page that lists a child folder before a child file.
- File fields are exactly the projection. No `originalName`, no `textContent`, no checksum, no object key, no original URL.
- The derived version has `url` and `expiresAt`.
- `page` defaults to 1 and `limit` defaults to 50.
- `limit=101` and `page=0` are `LIST_QUERY_INVALID`.
- With 51 items, page 2 does not repeat page 1, and `total` is 51.
- Before and after the call, `last_accessed_at` is unchanged.
- Rename an ancestor folder. The next contents `path[].name` is the new name. File rows are unchanged.
- Feature off is `FOLDERS_DISABLED`.
- A trashed folder is `FOLDER_NOT_FOUND` unless `trashed=only`.

Do not commit.
