# Access control

No users, teams, or roles. The host authenticates. Filevora only distinguishes `public` and `private` assets.

- Default visibility is `private` via `FILEVORA_DEFAULT_VISIBILITY`. Upload and `POST /files/from-url` accept `visibility`. `PUT /files/:fileId/visibility` changes it. Public requires `FILEVORA_ALLOW_PUBLIC_FILES=true`.
- `visibility` and `url_salt` are columns on `filevora_assets`. Migrations add `url_salt` on Postgres, MySQL, and SQLite.
- `FILEVORA_SIGNING_SECRET` is one secret or a comma-separated list. Index 0 signs. All entries verify.
- `files.signUrl(fileId, { version, expiresIn, download?, ip?, baseUrl? }, ctx)` returns `{ url, expiresAt }` and sets `last_accessed_at`.
- `files.signProxyUrl(fileId, { version?, expiresIn?, baseUrl? }, ctx)` and `POST /files/:id/proxy` always return an HMAC `/content` URL with inline disposition. Use it when the caller must not be sent to the bucket. S3 presign is skipped.
- `files.mintDownloadTicket(fileId, { version?, filename?, expiresIn?, baseUrl? }, ctx)` and `POST /files/:id/download-ticket` return an attachment URL. TTL is 30–600 seconds, default 120. Outside that range is `INVALID_CONFIG`. The browser should navigate to the URL.
- Ready delivery maps are cached in Redis under `filevora:delivery:`. `FILEVORA_DELIVERY_URL_CACHE_ENABLED=false` turns the cache off. `FILEVORA_DELIVERY_URL_CACHE_TTL_SECONDS` defaults to 300. Delete, visibility change, revoke, and a finished encode drop the asset's keys. Delivery does not fail when the cache fails.
- `verifyDeliveryToken(token, secrets)` throws `DELIVERY_MALFORMED`, `DELIVERY_BAD_SIGNATURE`, or `DELIVERY_EXPIRED`.
- `GET /content/:token` also enforces the asset salt and optional IP. Salt mismatch is `DELIVERY_REVOKED`. IP mismatch is `DELIVERY_IP_DENIED`. Missing target is `DELIVERY_NOT_FOUND`. All of these are HTTP 403.
- `POST /files/:fileId/revoke-urls` rotates `url_salt`.
- Trash also rotates `url_salt` and invalidates the delivery cache; HMAC/proxy/ticket/public stop immediately. Already-issued S3 presigned URLs remain valid until TTL — use proxy delivery for instant cut-off. Restore mints a fresh salt.
- Private responses (progress, webhooks, versions) use `/content` tokens. S3 originals use a presigned URL, not a bare object URL.
- Public responses use `/public/:fileId/:version`. That route is unauthenticated and returns `DELIVERY_PRIVATE` unless visibility is `public`.
- `signTestDeliveryUrl` from `filevora/testing` signs with `filevora-test-signing-secret`.
- Doctor check `signing` warns `DOCTOR_SIGNING_SECRET` when private mode has no secret. Init writes the secret and `FILEVORA_DEFAULT_VISIBILITY=private`.

- `POST /retention/cleanup` is disabled by default (`allowRetentionCleanup: false`) and returns `403 FORBIDDEN`. Opt in with `allowRetentionCleanup: true` on `createFilesHandler` and gate `operation === 'retention.run'` in `authorize` to admin/cron principals.
- Trash authorize ops: `file.trash`, `file.restore`, `file.purge`, `trash.empty`. `POST /trash/empty` has no handler disable flag — gate `trash.empty` in `authorize` (admins). Optional `ownerId` / `dryRun` on the body.
- Folder authorize ops: `folder.create`, `folder.list`, `folder.contents`, `folder.rename`, `folder.move`, `folder.delete`, `folder.trash`, `folder.restore`, `file.move`, `file.rename`. A callback that returns `true` is unchanged. An allowlist that omits a name returns `FORBIDDEN` for that call. Guide: [docs/agents/folders.md](folders.md).
- Smart-crop authorize op: `file.focus` (`PUT /files/:fileId/focus`, `files.setFocus`). A callback that returns `true` is unchanged. An allowlist that omits it returns `FORBIDDEN` and the point is not saved. The feature stays off until `FILEVORA_SMART_CROP_ENABLED=true`, after `filevora migrate`. Guide: [docs/agents/smart-crop.md](smart-crop.md).

Human table and examples: [docs/access-control.md](../access-control.md).
