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

