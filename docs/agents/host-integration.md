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

Run `npx filevora migrate` after you set `FILEVORA_DATABASE_URL`. It creates all 12 Filevora tables; the canonical list is in [docs/configuration.md](../configuration.md#feature-notes). Encode jobs need a worker: `REDIS_URL=redis://127.0.0.1:6379 npx filevora worker`.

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

- `FILEVORA_TRASH_ENABLED` defaults to `false`: `DELETE` is permanent. Explicit trash APIs work when the request omits `policy.trashEnabled`.
- Use `permanent=true` or `purge` for legal erasure, never trash alone.
- Authorize `file.trash`, `file.restore`, `file.purge`, `trash.empty`; gate empty trash to admins.

Full rules, two clocks, routes, and client helpers: [docs/agents/trash.md](trash.md) · [docs/trash.md](../trash.md).

## Folders

Optional folder tree, off by default (`FILEVORA_FOLDERS`). Run `filevora migrate` first. Address files by id, never by path. The SDK ships no folder component and no MCP tools.

Routes, naming, trash/delete behavior, and the 10 allowlist operations: [docs/agents/folders.md](folders.md) · [ADR 0042](../../adr/0042-folders.md).

## Smart crop

Optional tighter image twins, off by default (`FILEVORA_SMART_CROP_ENABLED`). Run `filevora migrate` first. Images only. An allowlist needs `file.focus` for `setFocus`. `faces` returns null and no face model ships. Do not promise a perfect crop.

Versions, focus, detector chain, and backfill: [docs/agents/smart-crop.md](smart-crop.md) · [ADR 0044](../../adr/0044-smart-crop.md).

## Content deduplication

Exact-byte reuse is **off by default** (`FILEVORA_DEDUP_MODE=off`). Do not enable `dedup.scope=tenant` or `dedup.instantUpload` without an explicit product choice. Run `dedup backfill --dry-run` before `--collapse`.

Modes, commands, and report routes: [docs/agents/dedup.md](dedup.md) · [docs/dedup.md](../dedup.md).

## Usage and quotas

Show a storage bar and enforce plan limits without raw SQL. Quota counts originals + pending; use `quota.usedBytes` for the bar. Set per-tenant limits in `policy().tenantQuotaBytes` (`null` = unlimited). Authorize `usage.read`; another owner's usage needs `usage.read.owner`.

Methods, cache, and report fields: [docs/agents/usage.md](usage.md) · [docs/usage-and-quotas.md](../usage-and-quotas.md).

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
- Do not enable `FILEVORA_FOLDERS` unless the host wants a folder tree. Do not address files by path ([docs/agents/folders.md](folders.md)).
- Do not turn on `FILEVORA_SMART_CROP_ENABLED` without `filevora migrate` or omit `file.focus` from an allowlist. Do not add `faces`; a `smartCrop.detector` function does not survive the JSON worker child ([docs/agents/smart-crop.md](smart-crop.md)).
