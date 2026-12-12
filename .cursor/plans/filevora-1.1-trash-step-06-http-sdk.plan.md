---
name: "Filevora 1.1 Trash — Step 06: HTTP + SDK"
overview: "Wire additive HTTP routes and authorize ops; export SDK methods; client/react helpers only if file-level ops already exist."
todos:
  - id: routes
    content: "Add trash/restore/purge/batch/empty routes; permanent query; trashed list query; route-table order tests"
    status: pending
  - id: authz
    content: "authorize operations file.trash, file.restore, file.purge, trash.empty"
    status: pending
  - id: sdk-client
    content: "Export server SDK methods; add client/react only if non-upload file helpers exist"
    status: pending
isProject: true
---

# Step 06 — HTTP and SDK surface

**Parent:** `.cursor/plans/filevora-1.1-trash.plan.md`  
**Depends on:** Steps 03–05.

## Deliverables

Routes per master plan / source prompt. Static `/files/trash` and `/files/restore` must not collide with `:fileId`. Document that `trash.empty` must be gated by host `authorize` (no `allowRetentionCleanup`-style flag).

## Verify

- Route-table ordering test covers new static paths.
- Typecheck / existing HTTP tests green or extended lightly.
