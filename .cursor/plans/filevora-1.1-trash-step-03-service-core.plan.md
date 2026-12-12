---
name: "Filevora 1.1 Trash — Step 03: Service core"
overview: "Central live-file predicate, factor purgeFile from delete, implement trash/restore/purge/emptyTrash/batch; wire delete({permanent}) and trash.enabled."
todos:
  - id: predicate
    content: "Add live-file helper; audit all service queries that used deleted_at IS NULL only"
    status: completed
  - id: purge-factor
    content: "Factor today's delete into internal purgeFile used by permanent delete/purge/empty/sweep"
    status: completed
  - id: apis
    content: "Implement trash, restore, purge, emptyTrash, trashMany, restoreMany; delete options; no-ops and TRASH_EXPIRED"
    status: completed
isProject: true
---

# Step 03 — Service core (predicate + purge + trash APIs)

**Parent:** `.cursor/plans/filevora-1.1-trash.plan.md`  
**Depends on:** Steps 01–02.

## Deliverables

1. Central predicate/helper: live = `deleted_at IS NULL AND trashed_at IS NULL`. Opt-in `includeTrashed` / list `trashed` modes.
2. Audit and update every service query path (get, getMany, list, semanticSearch, quota, mutations, progress, delivery minting, etc.).
3. `purgeFile` = today's permanent delete (S3, embeddings, variants deleted, tombstone, audit, cache invalidate).
4. `trash` / `restore` / `purge` / `emptyTrash` / batch variants with concurrency-safe conditional updates.
5. `delete(fileId, ctx, { permanent? })`: default permanent if `!trash.enabled`; trash if enabled; permanent always when `permanent: true`.
6. Incomplete uploads cannot be trashed; incomplete-upload error; derived files independent.

## Verify

- Typecheck; smoke unit tests if any already exist for delete; no HTTP wiring required yet unless needed for compile.
