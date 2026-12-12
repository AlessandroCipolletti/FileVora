# ADR 0029: Safe defaults for 1.0

- Status: Accepted
- Date: 2026-12-11
- Related: [ADR 0033](0033-trash-and-restore.md) (trash defaults and retention-grace unification in 1.1)

## Context

Prior to 1.0, `POST /files/:fileId/transform` and `files.transform()` defaulted `replace` to `true`, overwriting the source file and its database row in place unless the caller remembered to pass `replace: false`. For a 1.0 release, no default may destroy or expose user data without explicit opt-in.

## Decision

1. Change `transform.replace` default from `true` to `false` across `parseAssetTransform`, `expandTransform`, and `FilesService.transform`. Transforms now create a new `fileId` and preserve the source asset unless `replace: true` is passed explicitly.
2. Audit all remaining configuration defaults in `packages/filevora/src/config/load.ts` and `packages/filevora/src/http/index.ts` and lock them as the 1.0 safe-defaults baseline.

## Audited defaults table

| Setting | Env var | Default | Safety rationale |
| --- | --- | --- | --- |
| `transform.replace` | — | `false` | Transforms preserve the source file and create a new `fileId`; overwriting in place requires explicit `replace: true`. |
| `defaults.visibility` | `FILEVORA_DEFAULT_VISIBILITY` | `'private'` | New files are private by default and require signed delivery or authorized access. |
| `defaults.allowPublicFiles` | `FILEVORA_ALLOW_PUBLIC_FILES` | `false` | Public visibility is rejected unless explicitly enabled by the host. |
| `defaults.preserveOriginal` | `FILEVORA_KEEP_ORIGINAL` | `true` | Original uploaded bytes are preserved alongside derived versions. |
| `retention.enabled` | `FILEVORA_RETENTION_ENABLED` | `false` | Automatic deletion is off until explicitly configured with a max age or inactivity TTL. |
| `retention.gracePeriodDays` | `FILEVORA_RETENTION_GRACE_DAYS` | `7` | Retention candidates move to restorable trash for 7 days before auto-purge (`trashReason=retention` as of 1.1 / ADR 0033); `0` still purges immediately. |
| `retention.keepOriginal` | — | `true` | Retention keeps `_original` unless opted out. |
| `allowRetentionCleanup` (HTTP) | — | `false` | `POST /retention/cleanup` returns `403 FORBIDDEN` unless the host opts in on `createFilesHandler`. |
| `safety.exif` | `FILEVORA_EXIF_STRIP` | `'gps'` | Strips GPS location metadata from image versions by default. |
| `remote.allowPrivate` | `FILEVORA_REMOTE_ALLOW_PRIVATE` | `false` | Blocks private, loopback, and cloud metadata IPs on `POST /files/from-url` (SSRF protection). |
| `webhooks.allowLoopback` | `FILEVORA_WEBHOOKS_ALLOW_LOOPBACK` | `false` in production (`true` in dev/test) | Blocks loopback webhook targets in production unless explicitly enabled. |
| `descriptions.enabled` | `FILEVORA_DESCRIBE_ASSETS` | `false` | No file content is sent to Google Gemini without explicit opt-in. |
| `diagnostics.aiEnabled` | `FILEVORA_DIAGNOSTICS_AI_ENABLED` | `false` | No diagnostic data is sent to an external AI provider without opt-in. |
| `diagnostics.aiRedact` | `FILEVORA_DIAGNOSTICS_AI_REDACT` | `true` | Redacts secrets and connection strings before any diagnostic export. |
| `strict` | `FILEVORA_CONFIG_STRICT` | `true` | Rejects unknown or unsafe configuration rather than silently ignoring it. |
| `singleHostAcknowledged` | `FILEVORA_SINGLE_HOST_ACK` | `false` | Blocks SQLite metadata in production unless single-host deployment is explicitly acknowledged. |

## Consequences

- Breaking change for callers that omitted `replace` on `POST /files/:fileId/transform` or `files.transform()` and expected in-place replacement; they must now pass `replace: true`.
- Every default in the SDK is non-destructive and privacy-preserving by default.
