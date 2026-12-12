---
name: "Filevora 1.1 Trash — Step 02: Migration"
overview: "Additive schema columns/indexes for trash on SQLite/Postgres/MySQL; idempotent grace→trash data migration; schema-drift + upgrade fixtures."
todos:
  - id: columns
    content: "Add trashed_at, purge_after, trash_reason, trashed_by + indexes in host-schema and all dialect migrate paths"
    status: pending
  - id: data-migrate
    content: "Idempotent convert deleted_at+grace_until (bytes present) → trash retention rows; clear deleted_at"
    status: pending
  - id: drift-fixtures
    content: "Update schema-drift check and 1.0.x→1.1 upgrade fixture asserting restorable trashed file"
    status: pending
isProject: true
---

# Step 02 — Migration and data model

**Parent:** `.cursor/plans/filevora-1.1-trash.plan.md`  
**Depends on:** Step 01 (config/types may already reference columns).

## Deliverables

1. Additive columns on assets table for SQLite, PostgreSQL, MySQL via existing migrate machinery (`host-schema.ts` and dialect code).
2. Indexes for tenant+trashed_at listing and purge_after sweep.
3. Idempotent data migration from old retention grace state → trash (`trash_reason='retention'`, `purge_after=grace_until`, clear `deleted_at` when bytes still present).
4. Update `scripts/check-schema-drift.ts` expectations and 0.5.x/1.0.x upgrade fixtures: fixture grace row becomes restorable trashed file; re-migrate is no-op.

## Verify

- `pnpm schema:check` / migrate tests pass.
- Fresh migrate and upgrade from 1.0.x fixture both succeed twice in a row.
