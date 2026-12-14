# Feature: Trash and restore (target release: Filevora 1.1.0)

You are working in the Filevora repository (`https://github.com/AlessandroCipolletti/Filevora`). Filevora is a stable 1.x library: a headless TypeScript SDK for the file lifecycle (resumable upload, S3 storage, BullMQ processing, signed delivery, descriptions, semantic search). It is in production inside Boostrad.

Your task is to add **reversible deletion**. A deleted file goes to a per-tenant trash. It can be restored for a configurable number of days. It is permanently purged only when that window ends, or when someone explicitly purges it. This protects end users from "I deleted it by mistake", which almost every media-library product needs.

This is a **minor release (1.1.0)**. Everything must be additive and backward compatible under `docs/stability.md`.

## Read first

Read these before you design anything:

- `docs/stability.md` and `adr/0032-stability-policy.md`: what a minor may and may not change.
- `adr/0029-safe-defaults-1.0.md`, `adr/0028-public-naming-and-routes-1.0.md`, `adr/0031-versioned-events-and-webhooks.md`.
- `packages/filevora/src/server/service.ts`, especially:
  - `delete()`
  - `get()`, `list()`, `getMany()`
  - `getDeliveryUrls()`, `signUrl()`, `signProxyUrl()`, `mintDownloadTicket()`, `openPublic()`, `openOriginal()`
  - `semanticSearch()`
  - the quota query
  - `retentionSweep()`
  - `audit()`
- `packages/filevora/src/retention/cleanup.ts` and `retention/plan.ts`.
- `packages/filevora/src/metadata/host-schema.ts` and the migration code. Also read the schema-drift check (`scripts/check-schema-drift.ts`) and the 0.5.x upgrade fixtures.
- `packages/filevora/src/http/route-table.ts`, `http/index.ts`, `webhooks/payload.ts`, `progress/event.ts`.
- `docs/agents/capabilities.hand.json`, `scripts/generate-manifest.ts`, and the doc-honesty tests.

## How deletion works today (verify each point in the code)

- **`DELETE /files/:fileId` → `files.delete(fileId, ctx)` is immediate and permanent:**
  - the original and every variant are removed from S3
  - the row stays as a tombstone with `deleted_at` set and `processing_state = 'deleted'`
  - variants are marked `deleted`
  - embeddings are deleted
  - an audit row `file.delete` is written
  - the delivery cache is invalidated
- **`deleted_at` is overloaded.** It also marks:
  - aborted uploads
  - expired incomplete uploads
  - files soft-deleted by retention: `deleted_at` + `grace_until`, with bytes still present until the grace period elapses and a later sweep removes them (reason `grace-elapsed`)
- **Read paths exclude rows with `deleted_at IS NOT NULL`.** These include get, list, batch, semantic search, the quota sum, and delivery.

So retention already has a hidden "soft-deleted, bytes still present, purge later" state. Nobody can see or undo it. The trash must become that state, made explicit and reversible.

## Compatibility decision (do not change without an ADR)

In 1.x, `DELETE /files/:fileId` keeps its current meaning **by default**: permanent deletion. Turning it into a soft delete by default would change observable behavior. Bytes would stay in the bucket, quota would change, and data that a host believes is erased would be retained. That is a breaking change.

Therefore:

- **New config `trash.enabled`** (`FILEVORA_TRASH_ENABLED`, default `false`). When `true`, `DELETE /files/:fileId` and `files.delete()` move the file to the trash instead of purging it.
- **The explicit trash operations always work**, regardless of `trash.enabled`: trash, restore, list trash, purge, and empty trash. A host can adopt the trash through the new routes without flipping the flag.
- **Permanent deletion stays available in every configuration.** `DELETE /files/:fileId?permanent=true`, `files.delete(fileId, ctx, { permanent: true })`, and the purge route all bypass the trash. This is required for legal erasure requests (GDPR "right to erasure").
- **Record in the ADR** that the default of `trash.enabled` is a candidate to flip to `true` in 2.0.

## Data model

Add explicit trash state with an **additive** migration on SQLite, PostgreSQL, and MySQL:

| Column | Meaning |
| --- | --- |
| `trashed_at` | timestamp; non-null means the file is in the trash |
| `purge_after` | timestamp; the earliest moment the file may be purged automatically |
| `trash_reason` | `'user'` or `'retention'` |
| `trashed_by` | principal id of the actor; null for retention |

- Add indexes for the queries you will actually run: at least tenant + `trashed_at` for listing, and `purge_after` for the sweep.
- Keep `deleted_at` meaning "permanently gone (tombstone)". A trashed file has `deleted_at IS NULL` and `trashed_at IS NOT NULL`.
- **Unify retention's grace state with the trash.** When retention selects a candidate and `gracePeriodDays > 0`, it moves the file to the trash: `trash_reason = 'retention'`, `purge_after = now + gracePeriodDays`. The existing `grace-elapsed` path becomes "purge expired trash".
- **Data migration for existing rows** in the old grace state (`deleted_at` set, `grace_until` set, bytes still present): convert them into trashed rows with reason `retention` and `purge_after = grace_until`, and clear `deleted_at`. The migration must be idempotent. If you find a reason not to unify, explain it in the ADR and keep the two states clearly separate.
- **Update the schema-drift check and the upgrade fixtures.** A 1.0.x database must migrate to 1.1 with no data loss. Rerunning migrate must be a no-op. Add a fixture row in the old retention-grace state and assert that it becomes a restorable trashed file.

## Behavior

Define each rule below in code, test it, and document it.

### Trashed files are invisible by default

Add one central predicate or helper for "live file" (`deleted_at IS NULL AND trashed_at IS NULL`). Audit every query in the service and the HTTP layer and make it use the helper. A trashed file:

- is not returned by `get`, `getMany`, or `GET /files/:fileId`. These return `FILE_NOT_FOUND`, as today for a deleted file, unless the caller passes the new opt-in `includeTrashed: true` (SDK) or `?trashed=include` (HTTP).
- is not listed by `GET /files`, unless `trashed=include|only` is passed. The default is `exclude`.
- never appears in semantic search results. Embeddings are kept while the file is in the trash, so a restore does not need a new embedding.
- cannot be transformed, described, split, merged, tagged, favorited, have its attributes changed, or have its visibility changed. These operations return `FILE_NOT_FOUND`.
- is not served by `GET /files/:fileId/progress`.

### Delivery stops immediately

When a file is trashed:

- every previously issued link must stop working at once:
  - HMAC `/content` URLs, proxy URLs, and download tickets
  - `/public/:fileId/:version` URLs
  - S3 presigned URLs, as far as is possible (see below)
- rotate the URL salt and invalidate the delivery cache;
- no new link can be minted while the file is in the trash.

S3 presigned URLs cannot be revoked before they expire. Document that they stay valid until their TTL ends, and point hosts that need instant revocation to proxy delivery.

On restore, the file gets a fresh salt. Old links stay dead, and new links must be requested.

### Processing

- No variant, description, or embedding may be written for a file while it is in the trash. Pending jobs for the file are cancelled, or skipped by the worker when it sees the trashed state; choose the approach that fits the existing queue code.
- A running FFmpeg job may be cancelled through the existing `cancelJob` mechanism.
- A restored file must end in a consistent state. If processing was complete, it is `ready` with its versions. If processing was interrupted by the trash, it is re-queued automatically, or left in a clearly documented state that the host can re-trigger. Prefer automatic re-queue.

### Preserved on restore

Restore brings back unchanged:

- the original and the variants
- attrs, tags, favorites, `library-hidden`
- visibility
- the description, and the embeddings

### Quota

Trashed files still occupy storage, so their bytes keep counting toward the tenant quota. Document this. Tell users that emptying the trash frees quota.

### Restore rules

The rules must be deterministic and independent of when the sweep runs:

- Restore is allowed while `now < purge_after`. After `purge_after`, restore fails even if the sweep has not purged the file yet. Use a new error code `TRASH_EXPIRED` (HTTP 410), with its doc page.
- Restoring a live file is a no-op that returns the record.
- Restoring a purged or unknown file returns `FILE_NOT_FOUND`.
- Trashing an already trashed file is a no-op that returns the record. It does not extend `purge_after`.

### Pins

Pins keep their current meaning: retention never trashes a pinned file. A user may trash a pinned file explicitly. Automatic purge of an expired trashed file ignores the pin, because the user's explicit trash wins. Document this.

### Incomplete uploads

Only files whose upload is verified can be trashed. For an in-progress upload, the correct operation stays `POST /uploads/:uploadId/abort`. Return a clear existing error code, or add one if none fits, and document it.

### Derived files

Files created from a source (transform with `replace: false`, split, merge) are independent. Trashing or restoring the source does not touch them, and the reverse is also true.

### Purge

Purge performs exactly what `delete()` does today:

- remove the original and the variants from S3
- delete the embeddings
- mark the variants deleted
- write the tombstone
- write the audit row
- invalidate the cache

Factor today's delete into one internal `purgeFile` used by permanent delete, explicit purge, empty trash, and the automatic sweep.

### Concurrency

Restore and purge can race, for example a user restoring while the sweep runs. Use a conditional update inside a transaction: for example, purge only `WHERE trashed_at IS NOT NULL AND purge_after <= now`, and restore only `WHERE trashed_at IS NOT NULL AND purge_after > now`. The loser must get a correct error, not a half-applied state. Test it on all three databases.

### Automatic purge

Expired trash must be purged **even when `retention.enabled` is false**. Otherwise the trash grows forever.

- The worker's periodic cleanup loop (`retention.cleanupIntervalMinutes`) purges files with `purge_after <= now`. Verify how and where that loop runs today, and make the purge part of it whenever the trash has anything to purge.
- `POST /retention/cleanup`, `files.retentionSweep()`, and the CLI also purge expired trash, and report it separately in `CleanupReport` (for example `trashPurged`, plus the existing fields). The new report fields are additive.

## Configuration (additive, `FILEVORA_*` naming)

| Option | Env var | Default | Notes |
| --- | --- | --- | --- |
| `trash.enabled` | `FILEVORA_TRASH_ENABLED` | `false` | Only changes what `DELETE` does. Trash routes always work |
| `trash.retentionDays` | `FILEVORA_TRASH_RETENTION_DAYS` | `30` | Integer, minimum 1, maximum 3650. `purge_after = trashed_at + retentionDays` for user trash |

- Retention-trashed files keep using `retention.gracePeriodDays`. Retention with `gracePeriodDays = 0` keeps purging immediately, as today.
- Add the options to the Zod schema, the env mapping, `schemas/config.schema.json`, `docs/configuration.md`, `.env.example`, and the `filevora init` templates.
- Add the defaults to the audited safe-defaults table in `docs/stability.md`.

## Public API (all additive)

### SDK (`filevora/server`)

- `files.trash(fileId, ctx): Promise<FileRecord>`
- `files.restore(fileId, ctx): Promise<FileRecord>`
- `files.purge(fileId, ctx): Promise<void>`: permanent, works on live or trashed files
- `files.delete(fileId, ctx, options?: { permanent?: boolean })`: the existing method, with a new optional argument. Do not change its return type.
- `files.trashMany(fileIds, ctx)` and `files.restoreMany(fileIds, ctx)`: batch operations bounded by `FILEVORA_MAX_FILES_PER_BATCH`, returning a per-id result (ok, or an error code) instead of failing the whole batch
- `files.emptyTrash(ctx, options?: { ownerId?: string; dryRun?: boolean })`: purges every trashed file in the tenant, optionally only one owner's, and returns a report
- `list()` gains `trashed?: 'exclude' | 'include' | 'only'`. `get()` and `getMany()` gain `includeTrashed?: boolean`.
- `FileRecord` gains optional fields `trashedAt: string | null`, `purgeAfter: string | null`, `trashReason: 'user' | 'retention' | null`.

### HTTP (`filevora/http`)

| Route | SDK |
| --- | --- |
| `POST /files/:fileId/trash` | `trash` |
| `POST /files/:fileId/restore` | `restore` |
| `DELETE /files/:fileId?permanent=true` | permanent delete |
| `POST /files/:fileId/purge` | `purge` (equivalent to the above; keep both only if you have a reason, otherwise pick one and record it in the ADR) |
| `POST /files/trash` with `{ fileIds }` | `trashMany` |
| `POST /files/restore` with `{ fileIds }` | `restoreMany` |
| `POST /trash/empty` | `emptyTrash` |
| `GET /files?trashed=only` | the trash view; sortable by `trashedAt`, and each item shows `purgeAfter` |

- Check that the new static routes (`/files/trash`, `/files/restore`) cannot collide with `/files/:fileId` patterns, and that the route-table ordering test covers them.
- **Authorization:** each route has its own `authorize` operation (`file.trash`, `file.restore`, `file.purge`, `trash.empty`). The host decides who may do what. For example, users may trash and restore, but only admins may empty the trash.
- **`POST /trash/empty`** is tenant-wide and destructive. Do not add a handler flag like `allowRetentionCleanup`, because emptying the trash is a normal end-user action. Instead, document clearly that `authorize` must gate `trash.empty`, and that `ownerId` narrows it.

### Client and React

Check what `filevora/client` and `filevora/react` expose for file operations today. If they have file-level helpers (beyond upload), add `trash`, `restore`, and `purge` helpers, plus a `trashed` option for listing. If they are upload-only, do not add them. Document how a host calls the HTTP routes instead.

### Events and webhooks (additive event types, `schemaVersion` stays 1)

- New webhook events: `file.trashed`, `file.restored`, `file.purged`. The body follows the existing envelope (`schemaVersion`, `eventId`, `event`, `timestamp`, `fileId`, …). Add `trashReason` and `purgeAfter` where they apply. `file.purged` is also sent when the automatic sweep purges a file.
- Update `schemas/webhook-body.schema.json`, `docs/reference/events.md`, and the webhook docs.
- Remind consumers that unknown event types must be ignored, as the stability policy already says.

### Audit

Write an audit row for trash, restore, purge, and empty trash, with the actor and the reason. Retention-triggered trash and the automatic purge use a system actor.

### MCP

If the MCP server exposes file mutations, add `trash_file` and `restore_file` with the same authorization model. If it is read-only plus describe, add only read access to the trash, through the list filter. Never add a purge or empty-trash tool to MCP.

### CLI

Add `filevora trash purge-expired [--dry-run] [--json]` and `filevora trash stats --json` (counts and bytes per tenant). Add them to `schemas/cli-output.schema.json` and `docs/reference/cli.md`.

### Doctor

`filevora doctor` reports:
- whether the trash is enabled, and the retention days
- the number of expired files waiting for purge, warning when that backlog is large or old, which means the cleanup loop is not running
- a warning when `trash.enabled` is true but no worker or cleanup loop is configured to purge

## Documentation

- **`docs/trash.md`**, a new guide covering:
  - the lifecycle diagram live → trashed → (restored | purged)
  - the compatibility flag
  - delivery revocation and the S3 presigned caveat
  - quota
  - pins
  - retention unification
  - the legal-erasure path (`permanent=true`)
  - concurrency guarantees
  - a recommended UI flow for hosts: a "Deleted" view, "Restore", and "Delete forever"
- **`docs/agents/trash.md`**: the short agent version.
- **Skill** (`skills/filevora/SKILL.md` and its references):
  - add "undo deletes / recycle bin" → trash to the need → feature table
  - add a stop condition: never use trash for a legal erasure request; use permanent delete
- **Other docs:**
  - README feature list
  - `llms.txt` and `llms-full.txt`
  - `docs/agents/host-integration.md`
  - the retention docs (to explain the unification)
  - `docs/access-control.md`
  - `docs/agents/production-checklist.md` (decide on `trash.enabled`, and make sure the cleanup loop runs)
  - the reference pages
  - OpenAPI
  - `docs/errors/TRASH_EXPIRED.md` and any other new error code
- **Manifest:**
  - add a `trash` feature with status `tested` in `capabilities.hand.json`, with a note
  - add `trash` to the `capabilities` list in `filevora.integration.json` and to the integration ↔ capabilities mapping
  - regenerate with `pnpm manifest`
- **ADR `0033-trash-and-restore.md`**, covering:
  - the opt-in default and the plan for 2.0
  - the data model and the unification with retention grace
  - the restore rules and `TRASH_EXPIRED`
  - the revocation behavior
  - the quota choice
  - the pin rule
  - the concurrency approach
  - the rejected alternatives
- **`CHANGELOG.md`**: an `Unreleased` entry for 1.1.0. Mark it clearly as additive with no breaking changes.

## Tests

Name test files by topic (for example `trash.test.ts`, `trash-retention.test.ts`, `trash-delivery.test.ts`). Cover at least:

1. With `trash.enabled=false`, `DELETE` still purges immediately, exactly as in 1.0. This is a regression test for compatibility.
2. With `trash.enabled=true`, `DELETE` trashes; `?permanent=true` purges.
3. Trash, then restore, gives back an identical file: bytes, versions, attrs, tags, favorites, hidden flag, visibility, description, and embeddings.
4. A trashed file is excluded from:
   - get and getMany
   - list, with each `trashed` mode tested
   - semantic search
   - progress
   - every mutation route
5. Every delivery URL type issued before the trash fails after it: HMAC content, proxy, download ticket, public. The delivery cache is invalidated. After restore, old URLs still fail and new ones work.
6. A job queued or running when the file is trashed does not publish variants. After restore, the file reaches `ready`.
7. Restore after `purge_after` returns `TRASH_EXPIRED` even before the sweep. Restore of a purged file returns `FILE_NOT_FOUND`. Repeated trash and restore are no-ops.
8. Concurrent restore and purge: exactly one wins, with no partial state. Run this on SQLite, PostgreSQL, and MySQL, in the service jobs.
9. The automatic sweep purges expired trash with `retention.enabled=false`. The report counts it, and `file.purged` webhooks fire.
10. Retention with grace moves files to the trash with reason `retention`. They are restorable during the grace period. `gracePeriodDays=0` still purges immediately.
11. An upgrade from a 1.0.x database, with a fixture row in the old grace state, migrates into a restorable trashed file. Rerunning migrate is a no-op.
12. Quota counts trashed bytes. After empty trash, the quota is freed.
13. Batch trash and restore return per-id results, and the batch limit is enforced.
14. Emptying the trash respects tenant scope and the `ownerId` filter. Dry run deletes nothing.
15. Authorization: each new route calls `authorize` with its own operation name, and a deny returns 403.
16. Webhook bodies for the three new events validate against the JSON schema.
17. The doc-honesty tests pass with the new routes, env vars, error code, CLI commands, and capability.

## Ground rules

- Additive changes only. Do not rename or remove anything public. Do not change the meaning of any existing default. Do not change `schemaVersion`.
- Never publish. Never run `pnpm release`. Do not change the package version. The maintainer releases 1.1.0.
- Edit `capabilities.hand.json` and regenerate. Never edit generated files by hand.
- `pnpm run ci`, `pnpm test` (with `REDIS_URL`), `pnpm test:docker`, and `pnpm run recipes` must pass.
- Commit in logical steps, in this order:
  1. migration and data model
  2. service, purge refactor, and predicate audit
  3. retention unification
  4. HTTP and SDK surface
  5. events, audit, CLI, and doctor
  6. docs, manifest, and skill
  7. tests for the new databases
  8. CHANGELOG

## Final report

At the end, report:

- what changed, per commit
- every place where you deviated from this prompt, and why
- every query or code path you changed while auditing the "live file" predicate, as a list, so a reviewer can check that nothing was missed
- any open question the maintainer should decide before releasing 1.1.0
