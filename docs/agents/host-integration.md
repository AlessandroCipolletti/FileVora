# Integrate Filevora into another app

Read this when you are adding Filevora to a project you are building. Do not invent a second upload, encode, or signed-URL stack beside it.

Filevora is a library. The host authenticates. Filevora stores library items (binary objects and text assets), encodes versions, and signs download URLs. It does not create accounts, bill, or render UI.

`createFiles` refuses to start unless `FILEVORA_DATABASE_URL` (or `database.url`), `REDIS_URL`, and S3 bucket settings are set. A SQLite database is `sqlite://` plus a file path, or the file path alone. Object bytes are only stored in S3 (MinIO locally). Processing jobs run on BullMQ. Run `npx filevora migrate` once, then `npx filevora worker` as a separate process. Do not encode inside the HTTP process. Gemini descriptions stay off until `FILEVORA_GEMINI_API_KEY` is set.

Your domain tables should store Filevora asset ids. Do not copy encode paths or a second asset table for the same bytes.

Confirm a feature in `docs/agents/capabilities.json` before you tell a user it works. `tested` means a test in this repo asserts it. `npx filevora manifest --json` and `import { readManifest } from 'filevora/manifest'` return the same document, including every HTTP route and error code. `npx filevora doctor --json` checks the host machine. `npx filevora mcp` exposes the diagnostic tools `manifest_lookup`, `validate_config`, `doctor`, `validate_list_query`, and `descriptions_status` on stdio; its experimental data tools (`list_files`, `semantic_search_files`, `get_usage`, ...) act on the tenant the server is started with (`--tenant` / `FILEVORA_MCP_TENANT`) and never take `tenantId` or `env` arguments.

## Wire the host

```ts
import { createFiles } from 'filevora/server';
import { createFilesHandler } from 'filevora/http';

const files = createFiles({
  storage: {
    driver: 's3',
    s3: {
      endpoint: process.env.FILEVORA_S3_ENDPOINT,
      region: process.env.FILEVORA_S3_REGION,
      bucket: process.env.FILEVORA_S3_BUCKET,
      accessKeyId: process.env.FILEVORA_S3_ACCESS_KEY_ID,
      secretAccessKey: process.env.FILEVORA_S3_SECRET_ACCESS_KEY,
      forcePathStyle: true,
    },
  },
  database: { url: process.env.FILEVORA_DATABASE_URL },
  queue: { redisUrl: process.env.REDIS_URL },
  defaults: { preset: 'media-library' },
});

const handler = createFilesHandler({
  files,
  async authenticate(request) {
    const user = await yourAuth(request);
    if (!user) return null;
    return { id: user.id, tenantId: user.workspaceId };
  },
  async authorize() {
    return true;
  },
  async policy() {
    return {};
  },
});
```

`tenantId` is the workspace or organization. `id` is the signed-in user. Ignore `ownerId` and `tenantId` in a request body. Filevora does not store membership or roles. Your app decides who may act for a tenant before it calls a method.

In-process calls use the same rules. Pass `{ principal: { id, tenantId } }` as the last argument. Failures throw `FileSdkError`. Read `error.code`. Do not show `error.message` as the only contract. The catalog lists the cause and the fix for each code.

Run `npx filevora migrate` after you set `FILEVORA_DATABASE_URL`. It creates `filevora_assets`, `filevora_asset_versions`, `filevora_asset_tags`, `filevora_asset_favorites`, `filevora_asset_embeddings`, and `filevora_folders`. Encode jobs need a worker: `REDIS_URL=redis://127.0.0.1:6379 npx filevora worker`.

## One shape

Every call needs the host database, Redis, and S3. Tags, favorites, descriptions, and semantic search use that same database. Descriptions and semantic search also need `FILEVORA_GEMINI_API_KEY`. Without the key those calls return `DESCRIPTION_NOT_CONFIGURED`. Do not retry them unchanged.

## Choose a preset

`FILEVORA_DEFAULT_PRESET` defaults to `web-optimized`. Versions are `thumbnail`, `optimized`, and `hd`.

Set `defaults.preset` or `FILEVORA_DEFAULT_PRESET` to `media-library` when the product needs the standard media ladder. Pass `preset: 'media-library'` on one upload when only that file should use it. `policy.preset`, when set, replaces the preset on that request, including a preset sent by the client. `policy.describe: true` asks for a description for that request. `policy.describe: false` does not.

`media-library` version names:

| Kind | Versions |
| --- | --- |
| Image | `HD` PNG (long edge 5000), `STD` WebP (2500), `SD` WebP (640) |
| Video | `HD` / `STD` / `SD` MP4, `HD_thumb` / `STD_thumb` / `SD_thumb` WebP, `AUDIO` M4A when the file has audio |
| Video with alpha | also `HD_T` / `STD_T` / `SD_T` WebM and `HD_thumb_png` / `STD_thumb_png` / `SD_thumb_png` |
| Audio | `HD` MP3 320 kbps, `SD` MP3 128 kbps |

Request those names in `signUrl`, `signProxyUrl`, and `mintDownloadTicket`. An unknown name is `DELIVERY_NOT_FOUND`. HEIC and HEIF are converted to PNG before the image ladder. If Sharp cannot decode them the job fails with `PROCESSOR_UNAVAILABLE`. A video container with no picture (microphone WebM) is encoded as audio. Pass `createFromUrl` one progressive http(s) file. Do not pass a YouTube watch page, an HLS playlist, or DASH. Resolve those to a file URL in the host first. The importer downloads the bytes and sniffs them. It does not extract a stream.

`media-library` writes no HLS. For adaptive streaming of long videos, add the **experimental** `hls` version with `reprocessFile(fileId, { preset: 'video-hls' })` and play `versions.hls.url`; never sign `/content/:token` for `hls`. See [docs/agents/hls.md](hls.md).

## Product fields

`attrs` are string keys on the asset. At most 64 keys, each value at most 4000 characters, 32 KB together. Keys must match `^[A-Za-z0-9_.:-]{1,64}$`. A key starting with `filevora` is rejected. Read them on `FileRecord.attrs`. Internal keys never appear there.

| Action | Method | HTTP |
| --- | --- | --- |
| Set on create | `metadata` or `attrs` on `createUpload`, `createDirectUpload`, `createFromUrl`, `createTextFile` | same bodies |
| Merge | `patchAttrs(id, attrs, ctx)` | `PATCH /files/:id/attrs` body `{ attrs }` |
| Replace host keys | `patchAttrs(id, attrs, ctx, 'replace')` | `PUT /files/:id/attrs` body `{ attrs }` |

Category defaults to `custom`. Allowed categories: `subject`, `action`, `style`, `purpose`, `emotion`, `kind`, `language`, `custom`.

| Action | Method | HTTP |
| --- | --- | --- |
| Replace manual tags | `replaceTags(id, tags, ctx)` | `PUT /files/:id/tags` |
| Add | `addTags` | `POST /files/:id/tags` |
| Remove manual tags | `removeTags` | `DELETE /files/:id/tags` |

A Gemini description deletes only tags it wrote (`origin` gemini) and leaves manual tags. List with `tags`, `tagsAll`, or `tagCategory` without a Gemini key. `q`, `descriptionStatus`, and `hasDescription` still need `FILEVORA_GEMINI_API_KEY` or the response is `DESCRIPTION_NOT_CONFIGURED`.

`createTextFile({ text, name?, attrs?, visibility? }, ctx)` stores text and does not enqueue an encode. `text` is required and at most 200000 characters. `GET` returns `textContent`. List with `type=text`.

`setFavorite(id, true, ctx)` is per user inside the tenant. List with `favorited=true`. `setLibraryHidden(id, true, ctx)` hides the asset from `GET /files` until `includeHidden=true`. `pinned` is retention only (retention will not trash a pinned file). Do not use it as a favorite. A user may still trash a pinned file explicitly.

## Trash and restore

Use trash for accidental-delete recovery. Do not invent a second soft-delete table.

- Explicit APIs work when the request omits `policy.trashEnabled`: `files.trash` / `POST /files/:fileId/trash`, `restore`, `purge`, `trashMany` / `restoreMany`, `emptyTrash` / `POST /trash/empty`, and `GET /files?trashed=only`. `policy.trashEnabled: false` returns `TRASH_DISABLED` for trash, restore, and empty-trash and writes nothing.
- `FILEVORA_TRASH_ENABLED` defaults to `false`, so `DELETE` / `files.delete()` stay permanent until you opt in, or return `trashEnabled: true` from `policy()` for one tenant. Pass `{ permanent: true }` or call `purge` for legal erasure. `policy.trashRetentionDays` (1–3650) sets `purge_after` for that request.
- `FILEVORA_TRASH_RETENTION_DAYS` is the user-trash window; `FILEVORA_RETENTION_GRACE_DAYS` is only for retention→trash grace — do not mix them.
- Authorize with `file.trash`, `file.restore`, `file.purge`, and `trash.empty`. Restrict empty trash (and usually purge) to admins.
- Client helpers: `createUploadClient().trash` / `restore` / `purge` and `list({ trashed: 'only' })`. Batch/empty are SDK/HTTP only. React has no trash hooks; call the client from the host UI.
- Trashed bytes still count toward quota. Delivery HMAC/proxy/ticket/public stop on trash; already-issued S3 presigns do not — prefer `signProxyUrl` when instant cut-off matters.

Details: [docs/agents/trash.md](trash.md) · [docs/trash.md](../trash.md).

## Folders

Leave `FILEVORA_FOLDERS` off unless the host wants a folder tree. It defaults to false. Run `filevora migrate` before turning it on. Existing files stay at the root until moved, and their `displayName` is the asset id. Omitting `parentId` on upload, direct upload, URL import, and text create stays the root. Sending a folder id, calling a folder route, or moving a file while the flag is off returns `FOLDERS_DISABLED` and writes nothing. `PATCH /files/:fileId/name` still renames.

`displayName` is the public name; `originalName` stays the ingest name. `GET /files` with no `parent` returns every file in the tenant, including files inside folders and files whose folder is trashed. `parent=root` is the root only. The browser read is `listFolderContents` / `GET /folders/contents`. Address files by id. Do not address files by path.

Routes: `POST /folders`, `GET /folders?parent=root|id`, `GET /folders/contents`, `PATCH /folders/:folderId`, `PATCH /folders/:folderId/parent`, `DELETE /folders/:folderId`, `POST /folders/:folderId/trash`, `POST /folders/:folderId/restore`, `PATCH /files/:fileId/parent`, `PATCH /files/:fileId/name`. Trash hides the folder and keeps every child's `parent_id`. Children are not trashed. Delete ignores `trash.enabled`, reattaches child files and folders to the deleted folder's parent, and deletes only the folder row. A child folder name that is already used at the destination returns `FOLDER_NAME_TAKEN` and writes nothing. No cascade.

An `authorize` callback that returns `true` is unchanged. An allowlist adds `folder.create`, `folder.list`, `folder.contents`, `folder.rename`, `folder.move`, `folder.delete`, `folder.trash`, `folder.restore`, `file.move`, and `file.rename`. There are no MCP tools and no UI component. The SDK ships no folder component; the host file manager calls `listFolderContents`.

Details: [docs/agents/folders.md](folders.md) · [ADR 0042](../../adr/0042-folders.md).

## Smart crop

Leave `FILEVORA_SMART_CROP_ENABLED` off unless the host wants a tighter image frame. It defaults to false. Counterpart bytes stay the same until it is on. Images only. Video, audio, PDF, and text are skipped. Run `filevora migrate` before turning it on. That adds the focus column. Without it, `setFocus` returns `INVALID_CONFIG` and writes nothing.

With the flag on, `media-library` writes `HD-smart` and `SD-smart`. `web-optimized` writes `hd-smart` and `thumbnail-smart`. `STD` and `optimized` do not get twins unless `FILEVORA_SMART_CROP_VERSIONS` lists them. A counterpart in that list, and a custom preset version, must not already end in `-smart` (`INVALID_CONFIG`).

`files.setFocus(fileId, { x, y }, ctx)`, `PUT /files/:fileId/focus`, and `createUploadClient().setFocus` store fractions from 0 to 1. JSON `null` clears the point. An allowlist must include `file.focus`. `SMART_CROP_DISABLED` (409), `SMART_CROP_UNSUPPORTED` (422), and `FOCUS_INVALID` (400) write nothing.

`filevora smart-crop backfill` and `reprocessFile({ smartCropOnly: true })` add the twins to files that already exist. `smartCropOnly: true` together with `placeholdersOnly: true` is `INVALID_CONFIG`. When the flag is off, backfill writes nothing.

A host `smartCrop.detector` function runs first and is recorded as `host`. It is not an environment variable. The default worker is a child started from JSON, so that function is dropped and the child keeps the string chain (`smartcrop,attention` unless `FILEVORA_SMART_CROP_DETECTOR` changes it). An in-process worker receives the function. Built-in `faces` returns null. No face model ships. Do not add `faces` expecting a detection.

Do not set `FILEVORA_SMART_CROP_USE_DESCRIPTIONS=true` unless descriptions are already on and the user agrees. It does not add a Gemini request. A description that arrives later does not re-crop. Apply a late box with `reprocessFile({ smartCropOnly: true })`. Do not promise a perfect crop.

Details: [docs/agents/smart-crop.md](smart-crop.md) · [ADR 0044](../../adr/0044-smart-crop.md).

## Content deduplication

Exact-byte reuse is **off by default** (`FILEVORA_DEDUP_MODE=off`). Opt in with `dedup.mode: 'share' | 'return-existing'` or per-upload `onDuplicate`. Do not enable `dedup.scope=tenant` or `dedup.instantUpload` without an explicit product choice.

- `share` — new file row, shared `content_id`, logical quota still counts full bytes.
- `return-existing` — reuse one readable live row when scope and `file.read` allow it.
- `findDuplicates` / `GET /files/:fileId/duplicates` · tenant report `GET /files/duplicates` (authorize `dedup.report`) · `list({ checksum })`.
- `filevora dedup scan` inventories duplicates; `dedup backfill --dry-run` before `--collapse`.

Details: [docs/agents/dedup.md](dedup.md) · [docs/dedup.md](../dedup.md).

## Usage and quotas

Show a storage bar and enforce plan limits without raw SQL.

- `files.getUsage(ctx, { ownerId?, fresh? })` / `GET /usage` returns `UsageReport` (`quota`, `storage`, `byType`, `trash`). Quota counts originals + pending (`quota.counts: 'originals'`). Versions are in `storage.versionBytes` only. Use `quota.usedBytes` for the bar, not `storage.totalBytes`. `files.count` includes trash and pending; `byType` matches live list `type` only.
- Set per-tenant limits in `policy()`: `tenantQuotaBytes` (number, or `null` for unlimited). Omit it to fall back to `FILEVORA_TENANT_QUOTA_BYTES`. Optional `ownerQuotaBytes` for per-user caps.
- Authorize `usage.read`; reading another owner's usage needs `usage.read.owner`.
- Client: `getUsage`. React: `useUsage(client)` (no UI). CLI: `filevora usage --tenant …` / `--all`. MCP: `get_usage`.

Details: [docs/agents/usage.md](usage.md) · [docs/usage-and-quotas.md](../usage-and-quotas.md).

## Hand a file to a browser or another service

| Goal | Call | Result |
| --- | --- | --- |
| Default delivery | `getDeliveryUrls` or `GET /files/:id/versions` | S3 may presign the private original. Other versions use `/content/:token`. |
| Always stream through Filevora | `signProxyUrl` or `POST /files/:id/proxy` | HMAC URL, `Content-Disposition: inline`. Use this when the caller cannot read the bucket. |
| Browser save dialog | `mintDownloadTicket` or `POST /files/:id/download-ticket` | HMAC URL, `Content-Disposition: attachment`. TTL 30–600 seconds, default 120. Open it with navigation, not `fetch` into a blob. |

`POST /files/:id/revoke-urls` invalidates older tokens. Ready delivery maps are cached in Redis under `filevora:delivery:` and dropped when the asset changes. Set `FILEVORA_DELIVERY_URL_CACHE_ENABLED=false` to sign on every request. Delivery still works if that cache read fails.

## Do not

- Do not read `tenantId` from the JSON body.
- Do not pass a shell string or a raw FFmpeg argument list. Use a preset name or a transform operation from the catalog.
- Do not log signing secrets, database URLs, or cloud keys. `redactConfig` is the safe dump.
- Do not store a signed URL and reuse it after revoke or expiry. Call `signUrl` or `history()` again.
- Do not mark a capability `tested` in this repo unless a test asserts it.
- Do not use trash for legal erasure; use permanent delete or purge.
- Do not enable `FILEVORA_FOLDERS` unless the host wants a folder tree. The SDK ships no folder component; a host file manager calls `listFolderContents`. Do not address files by path.
- Do not turn on `FILEVORA_SMART_CROP_ENABLED` without `filevora migrate`, and do not add `file.focus` late: an allowlist that omits it forbids `setFocus`. Do not add `faces` to the detector chain, and do not expect a `smartCrop.detector` function to survive the JSON worker child. Do not set `FILEVORA_SMART_CROP_USE_DESCRIPTIONS` unless descriptions are already on and the user agrees. That flag does not add a Gemini request and does not re-crop later.
