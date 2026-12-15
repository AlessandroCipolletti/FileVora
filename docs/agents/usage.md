# Tenant usage and quotas

Read storage used against a plan limit. Full guide: [docs/usage-and-quotas.md](../usage-and-quotas.md). ADR: [0034](../../adr/0034-tenant-usage-and-quotas.md).

## Pick the right path

| Host need | What to call |
| --- | --- |
| Storage bar / "used of limit" | `files.getUsage(ctx)` · `GET /usage` · client `getUsage` · React `useUsage` |
| Per-tenant plan limit | `policy()` → `tenantQuotaBytes` (number, or `null` for unlimited). Fallback: `FILEVORA_TENANT_QUOTA_BYTES`. |
| Per-user cap inside a tenant | `policy()` → `ownerQuotaBytes` (optional) |
| Operator dump of every tenant | `filevora usage --all --json` (NDJSON pages; does not load all rows) |
| Fresh numbers after a mutation | `fresh: true` / `?fresh=true` (bypass Redis usage cache) |

## What agents must not mix up

| Concept | Counts toward quota? |
| --- | --- |
| Verified originals | Yes (`quota.counts: 'originals'`) |
| Pending uploads (reserved bytes) | Yes |
| Trashed originals | Yes until purge / empty trash |
| Derived versions / variants | No — only in `storage.versionBytes` |
| HLS packages (experimental version `hls`) | No — the whole package counts in `storage.versionBytes`; roughly doubles a video's stored bytes |
| Shared duplicate originals (dedup) | Yes — each file counts full logical `bytes` in quota and `storage.originalBytes` |

`quota.usedBytes` is what enforcement uses. `storage.physicalOriginalBytes` and `storage.dedupSavedBytes` report how much object storage dedup spared (additive; not used for enforcement). `storage.totalBytes` is the physical footprint (originals + versions + pending).

| Field | Meaning |
| --- | --- |
| `files.count` | Non-tombstone rows (`deleted_at` null): live + trash + pending. **Not** the sum of `byType`. |
| `byType.*.files` | Verified **live** originals matching list `type` (same as `GET /files?type=`). |
| `trash.files` | Soft-deleted rows still on the tenant. |

With `ownerId`, aggregates (`files`, `byType`, `storage`, `trash`, and `quota.usedBytes`) narrow to that owner. `quota.limitBytes` stays the **tenant** limit (that owner's contribution toward the plan). The `owner` block is the optional per-owner cap (`ownerQuotaBytes`) when one applies; otherwise `owner` is `null`.

## Authorize

- `usage.read` — tenant usage, or own `ownerId`
- `usage.read.owner` — another owner's usage; deny → 403

## Enforcement (bug fix in 1.2)

Quota runs on chunked upload, direct upload (grant + complete), URL import, text files, and new originals from transform/split/merge. Variants are never blocked. Check + reservation are transactional. PostgreSQL and MySQL also lock the tenant for that transaction; SQLite can still overshoot across processes. Enforcement never reads the usage cache. Error: [`QUOTA_EXCEEDED`](../errors/QUOTA_EXCEEDED.md) with `context.limitBytes`, `usedBytes`, `requestedBytes`, `scope`.

## Config

| Env / option | Default |
| --- | --- |
| `FILEVORA_TENANT_QUOTA_BYTES` / `defaults.tenantQuotaBytes` | unset (unlimited) |
| `FILEVORA_USAGE_CACHE_TTL_SECONDS` / `usage.cacheTtlSeconds` | `30` (`0` disables) |

## Common mistakes

1. Showing `storage.totalBytes` against the plan limit — use `quota.usedBytes`.
2. Expecting trash to free quota — empty or purge first.
3. Setting only `FILEVORA_TENANT_QUOTA_BYTES` when plans differ per tenant — set `policy().tenantQuotaBytes` from your plans table.
4. Letting every user call `GET /usage?ownerId=` for others — gate `usage.read.owner` to admins.
5. Relying on the Redis usage cache for enforcement — it is read-only for reporting.
6. Treating `files.count` as the sum of `byType` — `files.count` includes trash and pending; `byType` is live verified only (and type buckets can overlap).
