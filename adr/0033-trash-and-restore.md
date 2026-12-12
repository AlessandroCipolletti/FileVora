# ADR 0033: Trash and Restore

Status: Accepted  
Date: 2026-12-12  
Related: [ADR 0029](0029-safe-defaults-1.0.md), [ADR 0031](0031-versioned-events-and-webhooks.md), [ADR 0032](0032-stability-policy.md)

## Context

`DELETE /files/:fileId` and `files.delete()` permanently remove object bytes and leave a tombstone. Retention already soft-deletes candidates into a grace window (`deleted_at` + `grace_until`) that is invisible and irreversible from the host's point of view. Product hosts need a reversible trash for accidental deletes, without changing the meaning of DELETE for existing 1.x integrations.

Flipping DELETE to soft-delete by default would retain bytes, change quota behavior, and leave data a host believes is erased. That is a breaking change under [ADR 0032](0032-stability-policy.md).

## Decision

### Compatibility

1. **`trash.enabled` defaults to `false`** (`FILEVORA_TRASH_ENABLED`). When false, `DELETE /files/:fileId` and `files.delete()` stay permanent, as in 1.0.
2. When **`trash.enabled` is `true`**, the same DELETE path soft-trashes instead of purging.
3. **Explicit trash APIs always work**, regardless of `trash.enabled`: trash, restore, list trash, purge, and empty trash. Hosts can adopt trash routes without flipping the flag.
4. **Permanent deletion remains available in every configuration** via `DELETE /files/:fileId?permanent=true`, `files.delete(fileId, ctx, { permanent: true })`, and `POST /files/:fileId/purge` / `files.purge()`. Required for legal erasure (GDPR right to erasure).
5. **`schemaVersion` stays `1`** for progress events and webhooks. New event types (`file.trashed`, `file.restored`, `file.purged`) are additive; consumers must ignore unknown events ([ADR 0031](0031-versioned-events-and-webhooks.md)).
6. **Candidate for 2.0:** flip the default of `trash.enabled` to `true`. Recorded here so a major release can change DELETE's default meaning with an explicit migration note.

### Configuration

| Option | Env | Default | Notes |
| --- | --- | --- | --- |
| `trash.enabled` | `FILEVORA_TRASH_ENABLED` | `false` | Only changes what DELETE does |
| `trash.retentionDays` | `FILEVORA_TRASH_RETENTION_DAYS` | `30` | Integer 1–3650; user trash sets `purge_after = trashed_at + retentionDays` |

Retention-trashed files keep using `retention.gracePeriodDays`. `gracePeriodDays = 0` still purges immediately.

### Data model

Additive columns on `filevora_assets` (all three databases):

| Column | Meaning |
| --- | --- |
| `trashed_at` | non-null ⇒ file is in trash |
| `purge_after` | earliest automatic purge time |
| `trash_reason` | `'user'` \| `'retention'` |
| `trashed_by` | actor id; null for retention |

Indexes: `(tenant_id, trashed_at)`, `(purge_after)`.

- **Live file:** `deleted_at IS NULL AND trashed_at IS NULL`.
- **Trashed:** `deleted_at IS NULL AND trashed_at IS NOT NULL`.
- **Tombstone (permanent):** `deleted_at` set.

**Unify retention grace with trash.** When retention selects a candidate and `gracePeriodDays > 0`, move the file to trash with `trash_reason = 'retention'` and `purge_after = now + gracePeriodDays`. The former grace-elapsed path becomes "purge expired trash".

**Migrate existing grace rows** (`deleted_at` set, `grace_until` set, bytes still present) into trashed rows (`reason=retention`, `purge_after=grace_until`, clear `deleted_at`). Idempotent. A 1.0.x database must migrate to 1.1 with no data loss.

### Live-file visibility

One central live-file predicate: `deleted_at IS NULL AND trashed_at IS NULL`. Trashed files are invisible by default:

- `get` / `getMany` / `GET /files/:fileId` return `FILE_NOT_FOUND` unless `includeTrashed` / `?trashed=include`
- `list` / `GET /files` default to `trashed=exclude`; allow `include` or `only`
- semantic search never returns trashed rows (embeddings are retained for restore)
- mutations (transform, describe, tags, favorites, attrs, visibility, …) and progress treat trashed as not found

### Restore rules

- Restore is allowed while `now < purge_after`. After that, restore fails with `TRASH_EXPIRED` (HTTP 410) even if the sweep has not purged yet.
- Restoring a live file is a no-op that returns the record.
- Restoring a purged or unknown file returns `FILE_NOT_FOUND`.
- Trashing an already trashed file is a no-op; it does not extend `purge_after`.
- Restore preserves originals, variants, attrs, tags, favorites, library-hidden, visibility, description, and embeddings.

### Delivery revocation

On trash: rotate URL salt, invalidate the delivery cache, refuse new delivery links. HMAC `/content`, proxy, download tickets, and `/public` links stop immediately.

**S3 presigned caveat:** S3 cannot revoke a presigned URL before its TTL. Document that those URLs remain valid until expiry; hosts that need instant revocation should use proxy delivery. On restore, mint a fresh salt so old links stay dead.

### Processing

While trashed, no variant, description, or embedding writes. Pending jobs are cancelled or skipped by the worker; a running FFmpeg job may use existing `cancelJob`. On restore, prefer automatic re-queue when trash interrupted processing; otherwise leave a clearly documented host-retriggerable state.

### Quota

Trashed bytes still count toward tenant quota. Emptying the trash (or purging) frees quota.

### Pins

- Retention never trashes a pinned file (unchanged meaning of pin).
- A user may trash a pinned file explicitly.
- Automatic purge of expired trash ignores the pin (explicit trash wins).

### Incomplete uploads and derived files

- Only verified uploads may be trashed. In-progress uploads keep using abort (`POST /uploads/:uploadId/abort`), not trash.
- Derived files (transform with `replace: false`, split, merge) are independent of their source: trash/restore of one does not touch the other.

### Purge

Permanent purge matches today's `delete()`: remove S3 objects, delete embeddings, mark variants deleted, write the tombstone, audit, invalidate delivery cache. Factor that path into an internal `purgeFile` shared by permanent DELETE, explicit purge, empty trash, and the automatic sweep.

### Concurrency

Restore and purge can race with the sweep. Use conditional updates inside transactions, for example:

- purge only `WHERE trashed_at IS NOT NULL AND purge_after <= now`
- restore only `WHERE trashed_at IS NOT NULL AND purge_after > now`

The loser gets a correct error, not a half-applied state. Behavior is tested on SQLite, PostgreSQL, and MySQL.

### Automatic purge

Expired trash (`purge_after <= now`) is purged even when `retention.enabled` is false, via the cleanup interval, `retentionSweep` / CLI / `POST /retention/cleanup`. `CleanupReport` gains additive `trashPurged` (and related fields).

### HTTP surface (additive)

Keep both permanent paths:

- `DELETE /files/:fileId?permanent=true` — familiar method for legal erasure
- `POST /files/:fileId/purge` — explicit trash-lifecycle permanent delete

Authorize operations: `file.trash`, `file.restore`, `file.purge`, `trash.empty`. MCP may expose trash/restore or list filters only — never purge or empty-trash tools.

### Rejected alternatives

1. **Flipping DELETE to soft-delete by default in 1.x** — changes observable retention of bytes and quota; breaking under the stability policy. Deferred to a possible 2.0 default flip of `trash.enabled`.
2. **Keeping retention grace as a separate invisible state** — two soft-delete models would confuse hosts and leave retention deletes unrestorable. Unified into trash with `trash_reason = 'retention'`.
3. **Making `trash.enabled` control whether trash APIs exist** — would block gradual adoption. Explicit trash routes always work; the flag only changes DELETE.

## Consequences

- 1.1.0 is an additive minor: new config, columns, APIs, events, and docs; existing DELETE semantics unchanged until a host sets `trash.enabled=true`.
- Safe-defaults table documents `trash.enabled=false` and `trash.retentionDays=30`.
- Implementing steps follow: migration, service APIs, retention unification, delivery/jobs, HTTP/SDK, events/CLI/doctor, docs/manifest, tests, CHANGELOG.
