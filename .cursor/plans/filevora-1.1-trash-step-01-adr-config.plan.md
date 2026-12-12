---
name: "Filevora 1.1 Trash — Step 01: ADR + config"
overview: "Write ADR 0033 and add additive trash config (Zod, env, schema JSON, types, safe-defaults, examples) without changing delete behavior yet."
todos:
  - id: adr
    content: "Write adr/0033-trash-and-restore.md with compatibility, model, restore rules, revocation, quota, pins, concurrency, rejected alternatives, 2.0 default flip"
    status: pending
  - id: config
    content: "Add trash.enabled + trash.retentionDays to schema/load, config.schema.json, .env.example, init templates, docs/stability.md safe-defaults"
    status: pending
  - id: types
    content: "Add FileRecord trash fields and trash-related option types in packages/filevora/src/types (additive optional)"
    status: pending
isProject: true
---

# Step 01 — ADR + configuration

**Parent:** `.cursor/plans/filevora-1.1-trash.plan.md`  
**Do not** change `delete()` behavior or migrations in this step.

## Deliverables

1. **`adr/0033-trash-and-restore.md`** covering:
   - `trash.enabled` default `false`; candidate flip in 2.0
   - data model + retention grace unification
   - restore / `TRASH_EXPIRED`
   - delivery revocation + S3 presigned caveat
   - quota counts trashed bytes
   - pin rules
   - concurrency approach
   - rejected alternatives (e.g. flipping DELETE default in 1.x)
2. **Config:** `trash.enabled` / `FILEVORA_TRASH_ENABLED` (default false); `trash.retentionDays` / `FILEVORA_TRASH_RETENTION_DAYS` (default 30, min 1, max 3650) in Zod + env mapping + `schemas/config.schema.json` + `.env.example` + `filevora init` templates + `docs/configuration.md` mention + stability safe-defaults table.
3. **Types:** optional `trashedAt`, `purgeAfter`, `trashReason` on `FileRecord`; types for trash list filters / delete options as needed (even if unused until later steps).

## Verify

- `pnpm typecheck` passes.
- Config resolves with defaults when unset.
- No behavior change to DELETE yet.
