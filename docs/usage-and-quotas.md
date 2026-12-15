# Usage and quotas

Read tenant (or owner) storage usage and enforce per-tenant quotas. Products use one call for a "3.2 GB of 5 GB" bar, a type breakdown that matches `GET /files?type=…`, and a trash hint when soft-deleted bytes still count.

Decision record: [ADR 0034](../adr/0034-tenant-usage-and-quotas.md). Agent short form: [docs/agents/usage.md](agents/usage.md).

## What is counted

Two measures are reported separately so hosts never confuse them:

| Field | Meaning |
| --- | --- |
| `quota.usedBytes` | What enforcement counts: **originals + pending uploads** (`quota.counts: 'originals'`). Trashed originals still count. |
| `storage.originalBytes` | Verified original bytes (includes trash). Logical total: each file counts its full `bytes`, including shared duplicates. |
| `storage.physicalOriginalBytes` | Bytes stored once per distinct content (`filevora_contents`) plus originals with no `content_id`. Used for dedup reporting only; **not** quota. |
| `storage.dedupSavedBytes` | `max(0, originalBytes − physicalOriginalBytes)`. Zero when dedup is off or every file is stored separately. See [content dedup](dedup.md). |
| `storage.versionBytes` | Derived versions / variants in `filevora_asset_versions`. **Not** in the quota under Option A. HLS packages (experimental version `hls`, the whole package) count here; the quota still counts originals only. |
| `storage.pendingBytes` | Bytes reserved by uploads still in progress. |
| `storage.totalBytes` | `originalBytes + versionBytes + pendingBytes`. |
| `trash.files` / `trash.bytes` | Soft-deleted rows still on the tenant. Empty or purge them to free quota. |
| `files.count` | Non-tombstone rows (`deleted_at` null): live + trash + pending uploads. **Not** equal to the sum of `byType.*.files`. |

`quota.counts` is always `'originals'` in 1.2.0. A future additive config could introduce `'all'` (originals + versions) without a major version.

Bytes are integers. Format them in the host UI; the API does not return human strings.

When `ownerId` is set, `files` / `byType` / `storage` / `trash` / `quota.usedBytes` are that owner's numbers. `quota.limitBytes` remains the tenant limit (contribution toward the plan). The optional `owner` block mirrors `quota` for `ownerQuotaBytes` when an owner cap applies; otherwise `owner` is `null`.

## Per-tenant (and per-owner) limits

| Source | How | Meaning |
| --- | --- | --- |
| `UploadPolicy.tenantQuotaBytes` | Host `policy()` / `ctx.policy` | Number = limit for this tenant. `null` = unlimited. `undefined` = fall back to config. |
| `defaults.tenantQuotaBytes` | `FILEVORA_TENANT_QUOTA_BYTES` | Fallback when policy omits a value. Unset = unlimited. |
| `UploadPolicy.ownerQuotaBytes` | Host `policy()` | Optional per-owner cap inside the tenant, enforced in addition to the tenant quota. `null` = unlimited for that owner. `undefined` = no owner cap. |

The usage response records `quota.source`: `'policy' | 'config' | 'none'`. When `ownerId` is set and an owner limit applies, `owner` has the same shape as `quota`.

### Policy example (plan from the host database)

```ts
createFilesHandler({
  files,
  authenticate,
  authorize,
  async policy({ principal }) {
    const plan = await db.plans.getForTenant(principal.tenantId);
    return {
      tenantQuotaBytes: plan.storageBytes, // or null for unlimited
      // ownerQuotaBytes: plan.perUserBytes,
    };
  },
});
```

## Enforcement

Quota is enforced on every path that adds counted original/pending bytes:

| Path | When checked |
| --- | --- |
| Chunked upload (`createUpload`) | At grant (declared size) |
| Direct upload | At grant (declared size) and again at completion (real size) |
| URL import (`createFromUrl`) | Once the downloaded size is known |
| Text files (`createTextFile`) | UTF-8 byte length of the text |
| Transform / split / merge | When they create **new** file rows counted as originals (`replace: false`, new PDFs). Variants from processing are never blocked. |

`QUOTA_EXCEEDED` is HTTP 429, not retryable. The error `context` includes `limitBytes`, `usedBytes`, `requestedBytes`, and `scope` (`tenant` or `owner`). See [docs/errors/QUOTA_EXCEEDED.md](errors/QUOTA_EXCEEDED.md).

**Concurrency:** check and reservation run in the same database transaction, under a tenant lock. PostgreSQL uses `pg_advisory_xact_lock` (held until commit or rollback). MySQL uses `GET_LOCK` on the same key and releases it after commit or rollback. Two connections therefore cannot both pass a check that only one reservation fits. SQLite uses its file lock; two processes can still both pass during a short busy-timeout window, so a small overshoot remains there. Pending reserved bytes shrink that window. Enforcement **never** reads the Redis usage cache.

## Reading usage

| Surface | Call |
| --- | --- |
| SDK | `files.getUsage(ctx, { ownerId?, fresh? })` |
| HTTP | `GET /usage?ownerId=&fresh=true` (top-level; does not collide with `/files/:fileId`) |
| CLI | `filevora usage --tenant <id> [--owner <id>] [--json]`; `filevora usage --all [--json]` (NDJSON pages, does not load all tenants into memory) |
| Client | `createUploadClient().getUsage({ ownerId?, fresh? })` |
| React | `useUsage(client, { ownerId? })` → `{ usage, loading, error, refresh }` (no UI) |
| MCP | read-only `get_usage` for the server-configured tenant (`filevora mcp --tenant`); optional `ownerId` filter (another owner needs `usage.read.owner`); default owner `--owner` |
| Schema | [`schemas/usage-report.schema.json`](../schemas/usage-report.schema.json) |

Authorize: `usage.read` for the tenant (or own `ownerId`). Reading another owner's usage requires `usage.read.owner`; a deny returns 403.

### Building a storage bar

```ts
const usage = await files.getUsage(ctx);
const limit = usage.quota.limitBytes;
const used = usage.quota.usedBytes;
// usedRatio is null when unlimited; never above 1 when limited.
const label =
  limit == null
    ? formatBytes(used)
    : `${formatBytes(used)} of ${formatBytes(limit)}`;
if (usage.trash.bytes > 0) {
  // "X are in the trash; empty it to free space"
}
```

## Type breakdown

`byType` uses the same classification as `GET /files?type=` (`image`, `video`, `audio`, `document`, `text`). Each bucket is `{ files, bytes }` for verified **live** originals (trash excluded, same default as list). `other` appears only when some verified live files match none of those types. Buckets can overlap the same way list filters do (`document` includes `text/plain`; `type=text` is the narrower text-asset filter), so do not sum `byType` file counts and expect `files.count`.

For each type, `usage.byType[type].files` equals the count from `list({ type })` without pagination limits (same filters).

## Cache

| Option | Env | Default |
| --- | --- | --- |
| `usage.cacheTtlSeconds` | `FILEVORA_USAGE_CACHE_TTL_SECONDS` | `30` (`0` disables) |

Reports may be cached under `filevora:usage:v2:` in Redis. Mutations (create, complete, abort, delete, trash, restore, purge, retention sweep, and dedup share) invalidate that tenant. `fresh: true` / `?fresh=true` bypasses the cache. Cached responses set `cached: true`. **Enforcement always hits the database.**

## Doctor

`filevora doctor` reports whether a default tenant quota is configured and whether the usage cache is enabled. An unset `FILEVORA_TENANT_QUOTA_BYTES` is a warning (`DOCTOR_QUOTA_UNSET`): the host may still set `policy().tenantQuotaBytes`, which doctor cannot see.

## Configuration summary

| Option | Env | Default |
| --- | --- | --- |
| `defaults.tenantQuotaBytes` | `FILEVORA_TENANT_QUOTA_BYTES` | unset (unlimited) |
| `usage.cacheTtlSeconds` | `FILEVORA_USAGE_CACHE_TTL_SECONDS` | `30` |
| `UploadPolicy.tenantQuotaBytes` | host `policy()` | `undefined` → config |
| `UploadPolicy.ownerQuotaBytes` | host `policy()` | `undefined` → no owner cap |
