# ADR 0034: Tenant Usage and Quotas

Status: Accepted  
Date: 2026-12-12  
Related: [ADR 0029](0029-safe-defaults-1.0.md), [ADR 0031](0031-versioned-events-and-webhooks.md), [ADR 0032](0032-stability-policy.md), [ADR 0033](0033-trash-and-restore.md)

## Context

Hosts need a single call that answers "how much storage has this tenant (or one owner) used, against what limit, broken down by type, including trash." Today there is no read path: no SDK method, HTTP route, or CLI command.

The existing quota is incomplete in ways that would make a usage report misleading:

1. **One global limit.** `FILEVORA_TENANT_QUOTA_BYTES` / `defaults.tenantQuotaBytes` applies equally to every tenant. Plan-based products cannot set per-tenant limits.
2. **Docs ahead of code.** `docs/errors/QUOTA_EXCEEDED.md` mentions a "policy quota", but `UploadPolicy` has no quota field.
3. **Enforcement gap.** `assertQuota()` runs only on chunked `createUpload()`. Direct upload, URL import, text files, and derived-file paths that create counted originals can bypass the limit.
4. **No usage read API.** Products cannot show a storage bar or "empty the trash to free space" without raw SQL.

Trash shipped in 1.1.0 ([ADR 0033](0033-trash-and-restore.md)): trashed bytes still count toward quota. Usage must surface them separately so hosts can explain why space is still used.

This ships as Filevora **1.2.0**, an additive minor under [ADR 0032](0032-stability-policy.md). The enforcement gap is a documented bug fix, not a breaking change: hosts with no quota configured see no difference.

## Decision

### What usage measures

Report two clearly separated measures:

- **`quota.usedBytes`**: what enforcement counts — the number a product shows against the limit.
- **`storage`**: physical footprint — `originalBytes`, `versionBytes`, `pendingBytes`, `totalBytes`.

**Option A (chosen): quota counts originals plus pending uploads**, as today (`quota.counts: 'originals'`). Variants and derived versions appear only under `storage`. Meaning stays "what you uploaded"; existing enforcement math does not change for hosts that already set a limit.

**Option B (rejected for 1.2.0): count all stored bytes (originals + versions).** More accurate for bucket cost, but users see a 100 MB video "use" 250 MB, and it changes enforcement behavior. A future additive config (`quota.counts: 'all'`) can introduce B without a major version if needed.

### Per-tenant (and per-owner) policy quotas

- **`UploadPolicy.tenantQuotaBytes?: number | null`**, from the host `policy()` callback or `ctx.policy`:
  - `null` — unlimited for this tenant
  - `undefined` — fall back to `defaults.tenantQuotaBytes`
- **`UploadPolicy.ownerQuotaBytes?: number | null`** — optional per-owner cap inside a tenant, enforced in addition to the tenant quota. Fits cleanly as another optional policy field; usage reports an `owner` block with the same shape as `quota` when an `ownerId` filter is used and an owner limit applies.
- Enforcement and reporting always resolve the limit from `ctx.policy` first, then config. The usage response records `quota.source`: `'policy' | 'config' | 'none'`.

### Quota enforcement (bug fix)

Enforce on **every** path that adds counted original/pending bytes:

- chunked upload (already)
- direct upload: at grant with declared size, again at completion with real size
- URL import once size is known
- text files (UTF-8 byte length)
- transform / split / merge outputs that create **new** file rows counted as originals

Processing variants do not count under Option A and are never blocked by quota.

Classify in the CHANGELOG under **Fixed**. Hosts with no quota see no change.

### Concurrency

Two parallel uploads that together exceed the limit must not both pass. Count pending (reserved) bytes in the check. Perform check + reservation in one transaction.

**Amendment (post-1.2.0):** a transaction on one connection is not enough. Postgres and MySQL drivers use a single connection with an in-process queue, so two `FileService` instances could both pass. Enforcement now takes a tenant lock inside that transaction:

- PostgreSQL: `pg_advisory_xact_lock`, released on commit or rollback.
- MySQL: `GET_LOCK`, released after commit or rollback (named locks are not transactional).
- SQLite: file lock only. Two processes can still both pass during a short busy-timeout window.

### Interaction with trash

- Trashed bytes remain stored and **still count** toward `quota.usedBytes` ([ADR 0033](0033-trash-and-restore.md)).
- Usage reports `trash: { files, bytes }` separately so products can prompt "empty trash to free space".
- Purge / empty trash frees quota; restore does not change used bytes (still counted either way).

### Performance: indexes, cache, no counters table

Usage is read often (storage bars). Stay cheap on large tenants:

1. **Aggregate queries** over indexed columns (tenant, owner, upload/tombstone state, mime for type/kind). Additive indexes on SQLite, PostgreSQL, and MySQL (this migration).
2. **Optional Redis cache** under `filevora:usage:`, following the delivery URL cache pattern:
   - `usage.cacheTtlSeconds` / `FILEVORA_USAGE_CACHE_TTL_SECONDS`, default `30`, `0` disables
   - invalidate on create, complete, delete, trash, restore, purge, and retention sweep for that tenant
   - **enforcement never reads the cache** — always the database
3. **Rejected: a separately maintained counters table** in 1.2.0. Counters drift and need repair jobs. Revisit when benchmarks on ~100k-file tenants show aggregate queries cannot meet product latency even with indexes + short Redis cache.

### Type breakdown

Use the same classification as list `type` (`image`, `video`, `audio`, `document`, `text`), so `usage.byType` matches `GET /files?type=…`. Add `other` only if some rows match none; document membership. Each entry: `{ files, bytes }` for originals.

### Public surface (additive; later steps)

| Surface | Shape |
| --- | --- |
| SDK | `files.getUsage(ctx, { ownerId?, fresh? })` |
| HTTP | `GET /usage` with optional `ownerId`, `fresh=true` — top-level to avoid colliding with `/files/:fileId`; authorize `usage.read`, and `usage.read.owner` when reading another owner's usage |
| Response | `UsageReport` with `schemaVersion: 1` (new schema, not a change to existing event/webhook versions) |
| CLI | `filevora usage --tenant …` and `filevora usage --all` |
| Client / React | `getUsage` helper; `useUsage` hook (no UI) |
| MCP | read-only `get_usage` when tenant context exists |
| Doctor | default quota, cache enabled; cheap warning when neither config nor policy quota is detectable |

### Events (future work)

`quota.threshold_crossed` (webhook when `usedRatio` crosses configured thresholds) is **not** in 1.2.0. Implement later only if reliable without new infrastructure.

### Configuration (additive)

| Option | Env | Default |
| --- | --- | --- |
| `defaults.tenantQuotaBytes` | `FILEVORA_TENANT_QUOTA_BYTES` | unset (unlimited) — fallback when policy omits a value |
| `usage.cacheTtlSeconds` | `FILEVORA_USAGE_CACHE_TTL_SECONDS` | `30` (`0` disables) |
| `UploadPolicy.tenantQuotaBytes` | host `policy()` | `undefined` → config; `null` → unlimited |
| `UploadPolicy.ownerQuotaBytes` | host `policy()` | `undefined` → no owner cap; `null` → unlimited for that owner |

### Schema migration (this step)

Additive indexes only in 1.2.0 step 01 — no new tables or columns:

| Index | Columns | Purpose |
| --- | --- | --- |
| `filevora_assets_usage_tenant` | `(tenant_id, deleted_at, upload_state, trashed_at)` | tenant quota / pending / trash aggregates |
| `filevora_assets_usage_owner` | `(tenant_id, owner_id, deleted_at, upload_state)` | owner-scoped usage |
| `filevora_assets_usage_mime` | `(tenant_id, deleted_at, detected_mime)` | byType / kind classification (mime-derived) |

Idempotent via existing migrate duplicate handling. Version-byte totals continue to use `filevora_asset_versions` joined through `filevora_asset_versions_file`.

### Rejected alternatives

1. **Option B counting in 1.2.0** — surprising UX and a behavior change for existing quotas; deferred as a possible future `quota.counts` config.
2. **Maintained counters table** — drift risk and repair jobs; revisit after benchmarks.
3. **`GET /files/usage`** — risks collision / confusion with `/files/:fileId`; use top-level `GET /usage`.
4. **Serving enforcement from the Redis usage cache** — would allow overshoot under stale reads; enforcement always hits the DB.

## Consequences

- 1.2.0 adds usage read APIs, per-tenant/owner policy quotas, Redis usage cache, indexes, and docs; existing defaults and error codes stay.
- Quota enforcement on all creation paths is a **Fixed** changelog entry.
- Step order: indexes/ADR → policy fields → enforcement → getUsage + cache → surfaces → docs/manifest → benchmark → tests/CHANGELOG.
- Safe-defaults and stability docs gain `usage.cacheTtlSeconds` when that step lands.
