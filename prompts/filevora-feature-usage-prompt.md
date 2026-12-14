# Feature: Tenant usage endpoint and per-tenant quotas (target release: Filevora 1.2.0)

You are working in the Filevora repository (`https://github.com/AlessandroCipolletti/Filevora`). Filevora is a stable 1.x library: a headless TypeScript SDK for the file lifecycle (resumable upload, S3 storage, BullMQ processing, signed delivery, descriptions, semantic search). It is in production inside Boostrad.

Your task is to let a host **read storage usage and quota for a tenant**, and optionally for one owner inside it. A product should be able to show "You have used 3.2 GB of 5 GB", a breakdown by file type, and how much is left, with one call.

While doing this, you will make the quota itself honest and complete. Today it is incomplete in ways that would make the usage numbers misleading.

This feature ships in **Filevora 1.2.0**, a minor release. It comes after 1.1.0, which adds the trash and restore feature. Everything must be additive and backward compatible under `docs/stability.md`. The one exception, quota enforcement on paths that skip it today, is a documented bug fix (see "Quota enforcement").

## Read first

- `docs/stability.md`, `adr/0029-safe-defaults-1.0.md`, `adr/0031-versioned-events-and-webhooks.md`, and `adr/0032-stability-policy.md`.
- `packages/filevora/src/server/service.ts`:
  - `assertQuota()`
  - `createUpload()`, `createDirectUpload()`, `completeDirectUpload()`, `createFromUrl()`, `createTextFile()`
  - `transform()`, split and merge
  - the worker paths that write variants
  - `list()` and `server/list-query.ts`, for how file types are classified (`image`, `video`, `document`, `audio`, `text`)
- `packages/filevora/src/types/index.ts`: `UploadPolicy`, `FileRecord`, `FileKind`.
- `packages/filevora/src/http/index.ts` (the `policy` callback and how `ctx.policy` reaches the service), `http/route-table.ts`.
- `packages/filevora/src/metadata/host-schema.ts` (the files table and `filevora_asset_versions.bytes`) and the migration and schema-drift code.
- `docs/errors/QUOTA_EXCEEDED.md`, `docs/configuration.md`, and `docs/agents/capabilities.hand.json`.
- The trash feature shipped in 1.1.0 (`adr/0033-trash-and-restore.md`, `docs/trash.md`). Read it. Usage in 1.2.0 must account for trashed files (see below).

## Current state (verify each point in the code before relying on it)

1. **The quota is one global number.** `FILEVORA_TENANT_QUOTA_BYTES` / `defaults.tenantQuotaBytes` applies to every tenant equally. Products with plans (free 1 GB, pro 50 GB) cannot express per-tenant quotas.
2. **`docs/errors/QUOTA_EXCEEDED.md` mentions a "policy quota" that does not exist.** `UploadPolicy` only has `ownerId`, `maxFileBytes`, `allowedMimeTypes`, and `preset`.
3. **`assertQuota()` is called only from `createUpload()`** (the chunked upload). As far as can be seen, these paths do not check the quota:
   - direct S3 upload (`createDirectUpload` / `completeDirectUpload`)
   - URL import (`createFromUrl`)
   - text files
   - transform outputs, split, and merge

   Confirm this and list every creation path.
4. **The quota counts only the `bytes` column of the files table**, which looks like original bytes, plus pending uploads. Variants (`filevora_asset_versions.bytes`) are not counted, although they occupy the same bucket. For video, variants can exceed the original.
5. **There is no way to read usage**: no SDK method, no route, no CLI command.

## Design decisions (record them in an ADR; deviate only with a written reason)

### What "usage" measures

Report two clearly separated measures, so hosts never confuse them:

- **`quota.usedBytes`**: what the quota enforcement counts. This is the number a product shows against the limit.
- **`storage`**: what is physically stored, broken down into:
  - `originalBytes`: originals
  - `versionBytes`: derived versions and variants
  - `totalBytes`: the sum
  - `pendingBytes`: bytes reserved by uploads in progress

Then decide, in the ADR, what the quota should count from now on:

- **Option A (recommended): originals plus pending uploads, as today.** The user-facing meaning stays "what you uploaded". Users understand it, it is predictable, and it does not change existing behavior. Variants are reported in `storage` for operators.
- **Option B: everything stored, originals plus versions.** This is more accurate for cost, but users get surprised: a 100 MB video "uses" 250 MB. It is also a behavior change.

Implement A. Make the counting rule explicit in the docs and in the response (`quota.counts: 'originals'`). That way a future option (`quota.counts: 'all'` via config) can be added additively.

### Per-tenant quota

Add a way for the host to set the quota per request context, coming from its own plan data:

- **`UploadPolicy` gains `tenantQuotaBytes?: number | null`**, returned by the host's `policy()` callback in the HTTP handler or set in `ctx.policy` for in-process calls.
  - `null` means unlimited for this tenant.
  - `undefined` falls back to `defaults.tenantQuotaBytes`.
  - This makes the existing error doc true.
- **Optionally `ownerQuotaBytes?: number | null`**, a quota per owner inside a tenant (per-user limits in a workspace), enforced in addition to the tenant quota. Implement it only if it fits cleanly. If it does, usage must report it too (see the response shape).
- **Where the limit comes from.** The service uses `ctx.policy` everywhere it enforces or reports the quota. Report which source the limit came from (`'policy' | 'config' | 'none'`), so a host can debug "why is my limit 5 GB?".

### Quota enforcement (bug fix)

Enforce the quota on **every** path that adds counted bytes:

- chunked upload, as today
- direct upload: at grant time with the declared size, and again at completion with the real size
- URL import: once the size is known
- text files, which count their text length in bytes
- and, only if originals are counted for them, transform, split, and merge outputs that create new files

Variants produced by processing do not count under option A, so they are never blocked.

Classify this in the CHANGELOG under **Fixed**: the quota was documented as a tenant storage quota but could be bypassed through other upload paths. Hosts that set no quota see no difference.

**Concurrency:** two parallel uploads must not both pass a check that only one of them fits. Count pending uploads (reserved bytes) in the check, as the error doc says, and do the check and the reservation atomically: a transaction, or a conditional insert. Document the guarantee and its limits, for example a small overshoot window across separate processes on SQLite. Test it.

### Interaction with the trash (shipped in 1.1.0)

- Trashed bytes are still stored, so they still count toward the quota, as the 1.1.0 trash ADR says.
- Usage reports them separately (`trash.files`, `trash.bytes`), so the product can say "1.1 GB are in the trash; empty it to free space".

If, when you start, the 1.1.0 trash work is not in the branch you are on, stop and tell the maintainer. 1.2.0 builds on 1.1.0.

### Performance

Usage is read often: a storage bar is shown on many pages. It must stay cheap on large tenants.

- Compute it with aggregate queries over indexed columns (tenant, owner, state, kind). Add the indexes you need through an additive migration on SQLite, PostgreSQL, and MySQL, and check the query plans on PostgreSQL and MySQL.
- Add an optional short cache in the existing Redis, under a `filevora:usage:` prefix:
  - `usage.cacheTtlSeconds` / `FILEVORA_USAGE_CACHE_TTL_SECONDS`, default `30`, `0` disables
  - invalidated on every create, complete, delete, trash, restore, purge, and retention sweep for that tenant
  - follow the pattern of the delivery URL cache
- Quota **enforcement** must never use the cache. It always reads the database.
- Do not introduce a separately maintained counters table in this release. Counters drift and need repair jobs. Mention it in the ADR as a rejected alternative, and say when it would become worth it (benchmark numbers).
- Add a benchmark to `docs/benchmarks/` for usage on a large tenant (for example 100k files) on PostgreSQL.

### Type breakdown

Use the same classification as the list filter `type` (`image`, `video`, `audio`, `document`, `text`), so the numbers in a "by type" view match what `GET /files?type=…` returns. Add `other` only if some files fit none of them, and document what goes there. Each entry has `files` and `bytes` (originals). Add a test proving the consistency: for each type, `usage.byType[type].files` equals the count from `list({ type })` (without pagination).

## Public API (all additive)

### SDK (`filevora/server`)

`files.getUsage(ctx, options?: { ownerId?: string; fresh?: boolean }): Promise<UsageReport>`

- tenant from `ctx.principal.tenantId`
- `ownerId` narrows to one owner
- `fresh: true` bypasses the cache

### HTTP (`filevora/http`)

`GET /usage`, with optional query `ownerId` and `fresh=true`.

- **Route name:** `GET /usage` is the proposal. If the route-table conventions point elsewhere (for example `GET /files/usage`), choose consistently, record it in the ADR, and make sure it cannot collide with `/files/:fileId`.
- **Authorization:** `authorize` operation `usage.read`. A request with `ownerId` different from the principal's own id is a separate operation (`usage.read.owner`), so a host can let users see only their own usage while admins see anyone's. Document this clearly.

### Response shape (`UsageReport`, versioned)

Proposal:

```json
{
  "schemaVersion": 1,
  "tenantId": "acme",
  "ownerId": null,
  "generatedAt": "2026-12-12T10:00:00.000Z",
  "cached": false,
  "quota": {
    "limitBytes": 5368709120,
    "usedBytes": 3435973837,
    "remainingBytes": 1932735283,
    "usedRatio": 0.64,
    "counts": "originals",
    "source": "policy"
  },
  "owner": null,
  "files": { "count": 1243 },
  "byType": {
    "image": { "files": 1100, "bytes": 1288490188 },
    "video": { "files": 40, "bytes": 1932735283 },
    "audio": { "files": 30, "bytes": 107374182 },
    "document": { "files": 70, "bytes": 107374182 },
    "text": { "files": 3, "bytes": 2048 }
  },
  "storage": {
    "originalBytes": 3435973837,
    "versionBytes": 2147483648,
    "pendingBytes": 0,
    "totalBytes": 5583457485
  },
  "trash": { "files": 12, "bytes": 1181116006 }
}
```

- `limitBytes`, `remainingBytes`, and `usedRatio` are `null` when there is no limit. `remainingBytes` never goes below 0.
- When `ownerQuotaBytes` is implemented and `ownerId` is given, `owner` has the same shape as `quota`.
- Bytes are integers. Document that a client formats them; do not return pre-formatted strings.
- Add a JSON schema `schemas/usage-report.schema.json`, generated or validated in tests, and wire it into the OpenAPI response.

### CLI

`filevora usage --tenant <id> [--owner <id>] [--json]`, plus `filevora usage --all --json` for operators. The latter lists every tenant with its usage, paginated or streamed, and must not load everything into memory. Add both to `schemas/cli-output.schema.json` and `docs/reference/cli.md`.

### Client and React

Check what `filevora/client` and `filevora/react` expose. Today they look upload-focused (`createUploadClient`, `useUpload`, `useFileProgress`). Add:

- a small `getUsage()` helper on the client, if the client already talks to the handler beyond uploads, or a minimal standalone helper that sends the host `Authorization` header like the progress stream does;
- a `useUsage(client, { ownerId? })` React hook that returns `{ usage, loading, error, refresh }` and renders no UI.

Keep `filevora/client` free of Node built-ins (the existing test enforces it).

### MCP

Add a read-only `get_usage` tool if the MCP server has tenant context. Otherwise document why not.

### Doctor

`filevora doctor` reports:
- whether a default quota is configured
- whether the usage cache is enabled
- a warning when `defaults.tenantQuotaBytes` is unset and the handler's `policy()` is never seen to set `tenantQuotaBytes`, if that can be detected cheaply. Otherwise skip this warning.

### Events (optional; additive if you implement it)

You may add a webhook `quota.threshold_crossed`, emitted when a tenant's `usedRatio` crosses configured thresholds upward (for example `usage.alertThresholds: [0.8, 1.0]`), at most once per crossing. Implement it only if it can be made reliable without new infrastructure. Otherwise list it in the ADR as future work. Do not half-implement it.

## Configuration (additive, `FILEVORA_*` naming)

| Option | Env var | Default | Notes |
| --- | --- | --- | --- |
| `defaults.tenantQuotaBytes` | `FILEVORA_TENANT_QUOTA_BYTES` | unset (unlimited) | Existing. Now the fallback when the policy sets no per-tenant value |
| `usage.cacheTtlSeconds` | `FILEVORA_USAGE_CACHE_TTL_SECONDS` | `30` | `0` disables the cache. Enforcement never uses it |
| `UploadPolicy.tenantQuotaBytes` | (host `policy()`) | `undefined` | `null` = unlimited for that tenant |
| `UploadPolicy.ownerQuotaBytes` | (host `policy()`) | `undefined` | Only if implemented |

Update the Zod schema, the env mapping, `schemas/config.schema.json`, `docs/configuration.md`, `.env.example`, the init templates, and the safe-defaults table in `docs/stability.md`.

## Documentation

- **`docs/usage-and-quotas.md`**, a new guide covering:
  - what is counted and what is not (originals vs versions vs pending vs trash)
  - per-tenant quotas through `policy()`, with an example that reads a plan from the host database
  - enforcement points and the concurrency guarantee
  - the cache and freshness
  - how to build a "3.2 GB of 5 GB" bar and an "empty the trash to free space" hint
  - authorization (`usage.read` vs `usage.read.owner`)
- **`docs/agents/usage.md`**: the short agent version.
- **`docs/errors/QUOTA_EXCEEDED.md`**: make it accurate. Name the policy field, the enforcement points, and how to read current usage. Add a `details` payload on the error (`limitBytes`, `usedBytes`, `requestedBytes`) if errors support structured details. That is an additive field.
- **Other docs:**
  - README feature list
  - `llms.txt` and `llms-full.txt`
  - the skill, with a need → feature row "show storage used / plan limits" → `getUsage` + `policy().tenantQuotaBytes"`
  - `docs/agents/host-integration.md`
  - `docs/agents/production-checklist.md` (set per-tenant quotas from your plans)
  - the reference pages and OpenAPI
- **Manifest:**
  - add `tenantUsage` (and `perTenantQuota`, if you split them) with status `tested` in `capabilities.hand.json`
  - add `usage` to the capabilities in `filevora.integration.json` and to the integration ↔ capabilities mapping
  - regenerate with `pnpm manifest`
- **ADR** (next free number): what is counted, per-tenant quotas, enforcement on all paths as a bug fix, concurrency, the cache, the type breakdown, the trash interplay, and the rejected alternatives (counters table, quota on all stored bytes).
- **`CHANGELOG.md`, `Unreleased` (to be released as 1.2.0):** "Added" for the usage API and the per-tenant quota; "Fixed" for enforcement on all creation paths.

## Tests

Name files by topic (`usage.test.ts`, `quota-enforcement.test.ts`, …). Cover at least:

1. Empty tenant: zeros everywhere, `limitBytes` from config or `null`.
2. After uploads of each type, `byType` and `quota.usedBytes` are exact, and match `list({ type })` per type.
3. `storage.versionBytes` matches the sum of the version rows after processing, and is not counted in `quota.usedBytes`.
4. Pending uploads appear in `pendingBytes` and count toward the quota. Aborting releases them.
5. A per-tenant `policy().tenantQuotaBytes` overrides the config default. `null` means unlimited. `source` is correct in each case.
6. Quota enforcement on every creation path (chunked, direct at grant and at completion, URL import, text, and transform/split/merge if counted), each with `QUOTA_EXCEEDED` and the details payload.
7. Concurrency: two parallel uploads that fit only one at a time. Exactly one succeeds, on SQLite, PostgreSQL, and MySQL (the latter in the service jobs).
8. Owner scope: `ownerId` narrows the numbers. `usage.read.owner` is requested for another owner, and a deny returns 403.
9. Cache: a second read within the TTL is `cached: true`. Any mutation for the tenant invalidates it. `fresh=true` bypasses it. Enforcement ignores it.
10. Trash interplay, if the trash exists: trashed bytes are in `trash` and still in `quota.usedBytes`; after purge both drop.
11. Tenant isolation: usage never includes another tenant's files.
12. The CLI `--json` output validates against the schema. `--all` pages through many tenants without loading all rows.
13. The client helper and the React hook work against the handler, and the client bundle still has no Node built-ins.
14. The doc-honesty tests pass with the new route, env var, CLI command, schema, and capability.

## Ground rules

- Additive only, except the documented quota-enforcement fix. No renames, no removals, no change to existing defaults, error codes, HTTP statuses, or `schemaVersion` of existing payloads.
- Never publish. Never run `pnpm release`. Do not change the package version. The maintainer releases 1.2.0.
- Edit `capabilities.hand.json` and regenerate. Never edit generated files by hand.
- `pnpm run ci`, `pnpm test` (with `REDIS_URL`), `pnpm test:docker`, and `pnpm run recipes` must pass.
- Commit in logical steps, in this order:
  1. migration and indexes
  2. per-tenant quota in the policy and the context
  3. enforcement on all paths, with concurrency
  4. the usage computation and the cache
  5. SDK, HTTP, CLI, client, React, and MCP surface
  6. docs, manifest, and skill
  7. benchmark
  8. CHANGELOG

## Final report

At the end, report:

- what changed, per commit
- every creation path you found and how the quota is enforced on each
- the benchmark numbers
- every deviation from this prompt and why
- open questions for the maintainer (for example: should a future major switch the quota to count all stored bytes?)
