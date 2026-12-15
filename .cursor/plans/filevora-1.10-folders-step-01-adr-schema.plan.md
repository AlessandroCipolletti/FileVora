---
name: "Filevora 1.10 Folders — Step 01: ADR + schema"
overview: "ADR 0042, FILEVORA_FOLDERS default off, additive folders table and asset columns, public types, error codes. No folder routes or service methods yet."
todos:
  - id: adr
    content: "Write adr/0042-folders.md"
    status: completed
  - id: config
    content: "defaults.folders and FILEVORA_FOLDERS default false"
    status: completed
  - id: schema
    content: "filevora_folders, parent_id, display_name, indexes, backfill, schema:check"
    status: completed
  - id: types
    content: "FileOperation, FileRecord.parentId and displayName, folder result types"
    status: completed
  - id: errors
    content: "FOLDERS_DISABLED and the other new codes plus docs/errors pages"
    status: completed
isProject: true
---

# Step 01 — ADR + config + schema + types + errors

Master: `.cursor/plans/filevora-1.10-folders.plan.md`. Read that file's hard constraints before editing.

This step does not add HTTP routes, service methods, or client calls. Existing inserts must keep working: `display_name` has a default, `parent_id` stays null when omitted.

## ADR 0042

Create `adr/0042-folders.md`. Status Accepted. Date today. Related: ADR 0032, 0033, 0039. Record:

- Optional tree, default off, file id remains sufficient.
- No path column, no object-key change, no `original_name` rewrite, no quota change.
- Sibling uniqueness is a lock, not a SQL UNIQUE, because null `parent_id` is distinct in Postgres.
- Delete reattaches children. Trash does not. No cascade flag.
- Contents is a paged mixed read with in-process HMAC signing, not `mintDeliveryUrls`.
- `ArchiveCreateInput.folders` is unrelated zip layout.
- Rejected: root-only `GET /files`, path-based get, symlinks, a second parent, MCP tools, a UI component, a 2.0 bump.

## Config

In `packages/filevora/src/config/schema.ts` and `load.ts`:

- `defaults.folders: boolean`, default `false`.
- Env `FILEVORA_FOLDERS` via the existing `boolString` helper, mapped in `ENV_OPTION_MAP` to `defaults.folders`.
- Thread it through `ResolvedConfig.defaults` and the resolve function next to `allowPublicFiles`.

Also update:

- `.env.example`
- `packages/filevora/src/cli/init-app.ts` template (`FILEVORA_FOLDERS=false`)
- `docs/configuration.md` one short paragraph: default off, `filevora migrate` adds the table, turning it on does not move files
- `docs/stability.md` safe-defaults table: `FILEVORA_FOLDERS=false`
- `packages/filevora/test/config-surface.test.ts` `SAMPLE_ENV_VALUES` must include `FILEVORA_FOLDERS: 'false'`

Run `pnpm manifest` so `schemas/config.schema.json` and the OpenAPI error list pick up the new env var and error codes. Do not hand-edit generated capability JSON.

## Schema

`packages/filevora/src/metadata/host-schema.ts`:

- Comment that 1.10.0 adds `filevora_folders` and `filevora_assets.parent_id` / `display_name` (adr/0042).
- Add `parent_id` (nullable id type) and `display_name` (`TEXT NOT NULL DEFAULT ''`, MySQL included) to the `filevora_assets` `CREATE TABLE`.
- New `CREATE TABLE IF NOT EXISTS filevora_folders` with `id`, `tenant_id`, `parent_id`, `name`, `created_at`, `updated_at`, `trashed_at`. No foreign keys.
- Indexes in `postMigrateStatements`: `filevora_folders_tenant_parent` and `filevora_assets_tenant_parent` on `(tenant_id, parent_id)`. MySQL uses the same prefix style as `filevora_assets_tenant_trashed` when the column is TEXT. If `parent_id` uses the id type (`VARCHAR(64)` on MySQL), index it without a prefix, matching `session_id` unique indexes.

`packages/filevora/src/metadata/migrate.ts`, inside the existing try/catch that ignores duplicate columns:

- `ALTER TABLE filevora_assets ADD COLUMN parent_id <id type>`
- `ALTER TABLE filevora_assets ADD COLUMN display_name TEXT NOT NULL DEFAULT ''` (MySQL: `VARCHAR`/`TEXT` with the same default the dialect accepts)
- After the alters, always run:

```sql
UPDATE filevora_assets
SET display_name = id
WHERE display_name IS NULL OR display_name = ''
```

Do not set `display_name` from `original_name`. Do not set `parent_id` on existing rows.

`scripts/check-schema-drift.ts` reads `dist/`. After the schema edit, `pnpm build`, run `pnpm schema:check`, and write the printed sha into `packages/filevora/test/fixtures/schema-0.5.x.json` `currentSchemaSha256`.

Extend `packages/filevora/test/schema-upgrade.test.ts`: a database that already has asset rows, then `migrate`, has `parent_id` null, `display_name` equal to `id`, `original_name` unchanged, and `filevora_folders` present. Idempotent second migrate. Follow the bulk/archive assertions already in that file. SQLite is required here; Postgres and MySQL if that file already runs them.

## Types

`packages/filevora/src/types/index.ts`:

- Extend `FileOperation` with `folder.create`, `folder.list`, `folder.contents`, `folder.rename`, `folder.move`, `folder.delete`, `folder.trash`, `folder.restore`, `file.move`, `file.rename`.
- On `FileRecord`: `parentId: string | null` and `displayName: string`.
- Add `FolderRecord` (`id`, `tenantId`, `parentId`, `name`, `createdAt`, `updatedAt`, `trashedAt`) and the contents item types from the master plan (`kind: "folder" | "file"`, file fields listed there). Export them from the server entry if `FileRecord` is exported from there.

Do not map the new `FileRecord` fields in `mapFile` yet if that would require a column read this step cannot guarantee in every test double. If `mapFile` is the only projection, add the fields now, reading `parent_id` and `display_name` and falling back to `null` and `row.id` when the property is missing, so older row fixtures in tests do not crash. Prefer the fallback.

## Errors

Add the seven codes from the master plan to `packages/filevora/src/errors/catalog.ts` with the HTTP statuses in that table. Write `docs/errors/<CODE>.md` for each in the same shape as `docs/errors/BULK_TOO_LARGE.md`. If `scripts/generate-error-docs.ts` rewrites every page from the catalog, run it and keep the diff limited to the new pages plus any harmless catalog-driven refresh. Do not change existing code text.

## Done when

- `pnpm schema:check` passes.
- `pnpm exec tsc` / the package typecheck is clean for the files you touched. Fix `SAMPLE_ENV_VALUES` and any exhaustive `FileOperation` switches the compiler reports. An exhaustive switch that must learn the new operations should reject them with the existing forbidden/not-implemented path only if that switch is an allowlist of implemented routes. Do not stub HTTP handlers in this step; if a switch is exhaustive, add the operations to the union only and update the switch so typecheck passes without new behavior (for example a `never` default that still throws `NOT_FOUND`). Prefer not to invent routes.
- A migration test proves backfill.
- No folder route returns data yet.
- No package version bump. Do not commit (the parent agent commits).
