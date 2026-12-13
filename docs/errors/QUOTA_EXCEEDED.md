# QUOTA_EXCEEDED

The tenant (or owner) storage quota would be exceeded.

Category: `quota`. HTTP 429. Retryable: false.

Counted bytes are originals plus pending uploads (`quota.counts: 'originals'`). Trashed originals still count. Derived versions do not. See [docs/usage-and-quotas.md](../usage-and-quotas.md) and [ADR 0034](../../adr/0034-tenant-usage-and-quotas.md).

## Limit sources

1. **`UploadPolicy.tenantQuotaBytes`** from the host `policy()` callback / `ctx.policy` — a number sets the tenant limit; `null` means unlimited for that tenant; `undefined` falls back to config.
2. **`defaults.tenantQuotaBytes`** / **`FILEVORA_TENANT_QUOTA_BYTES`** — fallback when policy omits a value.
3. **`UploadPolicy.ownerQuotaBytes`** — optional per-owner cap, enforced in addition to the tenant quota (`null` = unlimited for that owner).

## Where it is enforced

Chunked `createUpload`, direct upload (grant and completion), URL import once size is known, `createTextFile` (UTF-8 length), and transform / split / merge when they create new counted original rows. Processing variants are never blocked.

Check and reservation run in the same database transaction. PostgreSQL holds `pg_advisory_xact_lock` for that transaction. MySQL holds `GET_LOCK` until after commit or rollback. SQLite can still overshoot across processes during a file-lock delay. Enforcement never uses the Redis usage cache. A failed URL import stores the same figures on the asset as `filevoraQuotaLimitBytes`, `filevoraQuotaUsedBytes`, `filevoraQuotaRequestedBytes`, and `filevoraQuotaScope` (the thrown error is asynchronous).

## Error context

Additive `context` on the error (and JSON body):

| Field | Meaning |
| --- | --- |
| `limitBytes` | Effective limit that was exceeded |
| `usedBytes` | Counted bytes already reserved or stored |
| `requestedBytes` | Incoming bytes for this operation |
| `scope` | `'tenant'` or `'owner'` |

## Resolutions

- raise_quota: Raise `policy().tenantQuotaBytes` (or the config fallback), delete or permanently purge unneeded files, or empty the trash.
- check_usage: Call `files.getUsage(ctx)` / `GET /usage` for current `quota.usedBytes`, `trash`, and `remainingBytes`.
