---
name: "Filevora 1.8 Bulk/ZIP — Step 01: ADR + config + schema"
overview: "ADR 0040, additive DB tables, config/env/schema, FileOperation and public types, error codes. No runtime behavior yet beyond migrate."
todos:
  - id: adr
    content: "Write adr/0040-bulk-operations-and-zip-archives.md"
    status: completed
  - id: config
    content: "bulk.* and archive.* in Zod, load.ts, config.schema.json, .env.example, init template"
    status: completed
  - id: schema
    content: "filevora_bulk_runs, filevora_archives (+ indexes); schema-upgrade + schema:check"
    status: completed
  - id: types
    content: "Extend FileOperation, Bulk*/Archive* types in types/index.ts"
    status: completed
  - id: errors
    content: "BULK_*, ARCHIVE_* error codes + stubs in docs/errors/"
    status: completed
isProject: true
---

# Step 01 — ADR + config + schema

Master: `.cursor/plans/filevora-1.8-bulk-zip.plan.md`.

## ADR 0040

Next number after 0039. Record:

- Selection snapshot, `expectedCount`, `allowAll`, purge confirm string.
- Per-item reuse of single-file service methods; rejected bulk SQL shortcuts.
- `authorizeMany` optional callback shape.
- Sync vs async thresholds; time-budget fallback to async.
- Atomic mode scope (DB-only).
- ZIP: in-repo STORE writer, Zip64, data descriptors, revalidation at stream start; rejected deflate-by-default, client fetch of full ZIP, id lists in URLs, Range in 1.8.0.
- Prepare mode temp S3 object + TTL cleanup.
- Bandwidth / proxy cost note.

## Config

Add `bulk` and `archive` sections to `packages/filevora/src/config/schema.ts` and `load.ts` with env mapping per master plan. Update `schemas/config.schema.json`, `scripts/build-schemas.ts` if generated, `docs/configuration.md`, `docs/stability.md` safe-defaults table, `.env.example`, `filevora init` template.

## Schema (additive)

In `host-schema.ts` / `migrate.ts`:

**`filevora_bulk_runs`**

- `id` (`blk_…`), `tenant_id`, `principal_id`, `operation`, `mode` (`sync|async`), `state` (`pending|running|succeeded|failed|cancelled`), `selection_json` (ids or filter snapshot metadata), `params_json`, `report_json` (nullable until done), `job_id` (nullable), `idempotency_key` (nullable), `created_at`, `updated_at`, `finished_at`.
- Unique `(tenant_id, idempotency_key)` where key not null.

**`filevora_archives`**

- `id` (`arc_…`), `tenant_id`, `principal_id`, `status` (`active|preparing|ready|failed|cancelled|expired`), `mode` (`stream|prepared`), `items_json`, `skipped_json`, `total_bytes`, `filename`, `manifest_included`, `prepared_key` (nullable), `expires_at`, `created_at`, `updated_at`.
- Index `(tenant_id, status, expires_at)`.

Idempotency store for bulk may share `filevora_bulk_runs` row or a small `filevora_idempotency` pattern — pick one in ADR and stay consistent.

Refresh `schema-0.5.x.json` SHA via project script; extend `schema-upgrade.test.ts`.

## Types

Extend `FileOperation` with `bulk.*`, `archive.create`, `archive.read`, `archive.cancel`, `bulk.read`.

Export `BulkOperation`, `BulkInput`, `BulkItemResult`, `BulkResult`, `BulkJobRef`, `ArchiveGrant`, `ArchiveItem`, `ArchiveSkipped`, handler `authorizeMany` type (optional on `FilesHandlerOptions` in step 03 — declare type here).

## Errors

Register in `errors/codes` (or existing registry): `BULK_SELECTION_CHANGED`, `BULK_TOO_LARGE`, `BULK_ATOMIC_REFUSED`, `ARCHIVE_TOO_LARGE`, etc. Add minimal `docs/errors/*.md` pages.

## Done when

- `pnpm schema:check` and config surface tests updated.
- No HTTP routes or service methods wired yet.
- No package version bump.