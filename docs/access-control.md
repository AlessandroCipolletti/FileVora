# Access control

Filevora does not have users, teams, or roles. Your application authenticates the caller. Filevora decides who can fetch bytes.

## Visibility

Each asset is `private` or `public`. The default is `private` (`FILEVORA_DEFAULT_VISIBILITY`). Set it on upload or URL import, and change it later:

```json
PUT /files/:fileId/visibility
{ "visibility": "public" }
```

`public` is rejected unless `FILEVORA_ALLOW_PUBLIC_FILES=true` or `defaults.allowPublicFiles` is set.

`visibility` is a column on `filevora_assets`. A missing row is not public.

## Signed URLs

`FILEVORA_SIGNING_SECRET` is one secret, or a comma-separated list. The first key signs new URLs. Every key verifies, so you can rotate by putting the new key first and leaving the previous key in the list until old URLs expire.

```ts
const signed = await files.signUrl(
  fileId,
  { version: 'thumbnail', expiresIn: 900, download: 'thumb.webp', ip: '203.0.113.4' },
  ctx,
);
```

```ts
import { verifyDeliveryToken } from 'filevora/server';

const claims = verifyDeliveryToken(token, [currentKey, previousKey]);
```

`signProxyUrl` (and `POST /files/:id/proxy`) always returns an HMAC `/content` URL that streams through Filevora, including when S3 could presign. The disposition is `inline`. `mintDownloadTicket` (and `POST /files/:id/download-ticket`) returns a short-lived URL (30–600 seconds, default 120) with `Content-Disposition: attachment` so a browser can download without reading the file in JavaScript.

The token is `base64url(payload).hmac`. The payload contains the asset id, version, expiry, the asset's `url_salt`, and the optional download name and IP. `GET /content/:token` checks the signature, expiry, salt, and IP. Failures are HTTP 403:

| Code | Cause |
| --- | --- |
| `DELIVERY_MALFORMED` | The token is not a signed payload. |
| `DELIVERY_BAD_SIGNATURE` | The HMAC matches none of the configured keys. |
| `DELIVERY_EXPIRED` | `exp` is in the past. |
| `DELIVERY_REVOKED` | The asset salt changed after the token was signed. |
| `DELIVERY_IP_DENIED` | The request IP does not match the `ip` claim. |
| `DELIVERY_NOT_FOUND` | The asset or version is gone. |
| `DELIVERY_PRIVATE` | `/public` was used for a private asset. |

Issuing a signed URL sets `last_accessed_at`, which retention uses as access time.

`POST /files/:fileId/revoke-urls` replaces `url_salt` on `filevora_assets`. Older URLs then return `DELIVERY_REVOKED`.

Trashing a file also rotates `url_salt` and invalidates the delivery cache, so HMAC `/content`, proxy, download-ticket, and `/public` links stop immediately, and no new links can be minted while the file is trashed. Restore mints a fresh salt so pre-trash links stay dead.

**S3 presigned caveat:** S3 cannot revoke an already-issued presigned URL before its TTL ends. Those URLs remain valid until expiry. Hosts that need instant cut-off should use proxy delivery (`signProxyUrl` / `POST /files/:id/proxy`) instead of direct S3 presigns.

## HLS package tokens (experimental)

HLS output ([docs/hls.md](hls.md), [ADR 0036](../adr/0036-hls-output.md)) is **experimental** and uses its own token type. One HLS master URL authorizes every playlist and segment of one package:

- Private: `GET /content/hls/{token}/{path}`. The token is `base64url(payload).hmac` with payload `{ v, f: fileId, p: packageId, exp, s: url_salt, vis: visibility }`, signed with the first `FILEVORA_SIGNING_SECRET` key and verified against every key. The MAC input is prefixed with `filevora.hls.v1.`, so an HLS token is never accepted by `/content/:token` and a delivery token is never accepted by `/content/hls/…`.
- Public: `GET /public/{fileId}/hls/{path}`, no token, no expiry, refused (`DELIVERY_PRIVATE`) unless the file is live and `public`.
- The token is in the **path**, so the relative URIs inside the playlists resolve under it and playlists are never rewritten. HLS routes refuse any query string (`DELIVERY_NOT_FOUND`).
- Lifetime: `hls.urlTtlSeconds` (`FILEVORA_HLS_URL_TTL_SECONDS`, default 14400, max 86400), or `expiresIn` on `files.getHlsUrl` (30–86400). It is longer than `FILEVORA_DELIVERY_URL_TTL_SECONDS` because a viewing session outlasts a download.
- Minting uses the normal delivery path (`files.getHlsUrl`, or `getDeliveryUrls` / `POST /files/:fileId/delivery`, operation `delivery.sign`). The tenant always comes from the file row.

Every HLS request re-checks the file: a changed salt (`revokeUrls`, restore), a changed visibility, or a replaced package (reprocess, `video.hls` transform) is `DELIVERY_REVOKED`; a trashed, deleted, or package-less file is `DELIVERY_NOT_FOUND`; an expired token is `DELIVERY_EXPIRED`. Visibility is part of the token, so `setVisibility` ends private HLS URLs even though it does not rotate the salt. `last_accessed_at` is set only when `master.m3u8` is fetched.

With `hls.segmentDelivery: 'redirect'` (default) segments are `302` redirects to S3 presigned URLs valid `hls.segmentUrlTtlSeconds` (default 300 s); the same presigned caveat applies to those (below). `proxy` streams segments through Filevora and gives an instant cut-off. A `/content/:token` URL signed for the `hls` version answers `DELIVERY_NOT_FOUND`.

## Delivery links through MCP (experimental)

The MCP data tools ([docs/mcp.md](mcp.md#delivery-links), experimental) mint links only with the `delivery` scope: `get_delivery_url` (a signed `/content` URL, through `files.signUrl`) and `get_hls_url` (the HLS master URL, through `files.getHlsUrl`). Both run the `delivery.sign` operation through `authorize`, and the tenant is the MCP server's (stdio `--tenant`) or the authenticated principal's (HTTP), never a tool argument.

- The TTL is capped by `FILEVORA_MCP_MAX_URL_TTL_SECONDS` (default 900, 30 to 86400), lower than the usual delivery TTL because the link passes through a model's context.
- The base URL is `FILEVORA_PUBLIC_BASE_URL` (stdio) or the handler's `deliveryBaseUrl` (HTTP), never a request header. Without one the tools answer `INVALID_CONFIG`.
- The links are ordinary delivery tokens: trash and `revokeUrls` end them, and a visibility change also ends a private HLS link, as described above.
- The MCP process signs with its own `FILEVORA_SIGNING_SECRET`; the files handler that serves the link must hold the same key, or the link fails with `DELIVERY_BAD_SIGNATURE`.
- No MCP tool returns a signed URL outside these two tools, and none revokes URLs.

## What a client receives

Private assets: progress events, webhooks, and the versions route return signed `/content` URLs. The original is an S3 presigned URL instead of a raw object URL. A URL with no signature cannot read the object. Cold `GET /content` and `GET /public` read the object through S3, including `Range`.

Public assets: those same responses use `/public/:fileId/:version`. That route does not require a principal and does not expire. It still refuses private assets.

Tests can mint a URL with `signTestDeliveryUrl` from `filevora/testing`. The test signing secret is `filevora-test-signing-secret`.

`filevora doctor` warns with `DOCTOR_SIGNING_SECRET` when the default visibility is private and no signing secret is set. `filevora init` writes `FILEVORA_DEFAULT_VISIBILITY=private` and a placeholder `FILEVORA_SIGNING_SECRET`.

## Retention cleanup route

`POST /retention/cleanup` is disabled by default in `createFilesHandler` and returns `403 FORBIDDEN`. To expose it over HTTP, pass `allowRetentionCleanup: true` to `createFilesHandler` and restrict `operation === 'retention.run'` in your `authorize` callback to admin or cron principals.

## Trash routes

Trash, restore, purge, and empty-trash use dedicated authorize operations: `file.trash`, `file.restore`, `file.purge`, and `trash.empty`. Hosts typically allow users to trash and restore their own files, and restrict `file.purge` / `trash.empty` to admins.

`POST /trash/empty` is tenant-wide and destructive. Unlike retention cleanup, there is no `allowRetentionCleanup`-style handler flag — gate it only in `authorize` (`operation === 'trash.empty'`). Optional body `ownerId` narrows the purge to one owner; `dryRun: true` counts without deleting.

## Folder routes

Folder and file-tree calls use `folder.create`, `folder.list`, `folder.contents`, `folder.rename`, `folder.move`, `folder.delete`, `folder.trash`, `folder.restore`, `file.move`, and `file.rename`. An `authorize` callback that returns `true` is unchanged: those calls are allowed. An allowlist that omits one of these names returns `403 FORBIDDEN` for that call. Details: [docs/agents/folders.md](agents/folders.md).

## Smart crop focus

`PUT /files/:fileId/focus` and `files.setFocus` use authorize operation `file.focus`. An allowlist that omits it returns `403 FORBIDDEN` and writes nothing. A callback that returns `true` is unchanged. The feature stays off until `FILEVORA_SMART_CROP_ENABLED=true`, after `filevora migrate`. Details: [docs/agents/smart-crop.md](agents/smart-crop.md).

## Content dedup routes

`GET /files/duplicates` calls `duplicateReport` and uses authorize operation **`dedup.report`**. Deny it for normal users if the tenant-wide duplicate inventory should be operator-only. `GET /files/:fileId/duplicates` reuses **`file.read`** and returns only files the principal may read.

Upload dedup modes are controlled by config (`dedup.mode`), per-request `onDuplicate`, and `UploadPolicy.dedup` / `dedupForbid`. Cross-owner disclosure of `duplicateOf` requires `file.read` on the other file and `dedup.discloseToUploader=true`. Details: [docs/dedup.md](dedup.md).

## Archive tokens

`POST /files/archive` returns a URL under `GET /content/archive/:token`. Tokens are HMAC-signed delivery credentials (same secret list as `/content/:token`). They expire with `archive.urlTtlSeconds` (default 900). Prepared mode may also return a presigned object URL when status is `ready`; treat it like any other short-lived download link. See [archives.md](archives.md).

