---
name: "Filevora 1.1 Trash — Step 04: Retention unification"
overview: "Retention grace moves files to trash; grace-elapsed becomes expired-trash purge; cleanup loop purges trash even if retention.enabled=false; CleanupReport.trashPurged."
todos:
  - id: plan-cleanup
    content: "Update planRetention/runCleanup to trash with reason retention when grace>0; purge expired trash"
    status: pending
  - id: sweep-loop
    content: "Ensure worker cleanup interval and retentionSweep/CLI/POST cleanup purge expired trash independently of retention.enabled"
    status: pending
  - id: report
    content: "Add additive trashPurged (and related) fields to CleanupReport"
    status: pending
isProject: true
---

# Step 04 — Retention unification + auto purge

**Parent:** `.cursor/plans/filevora-1.1-trash.plan.md`  
**Depends on:** Step 03 (`purgeFile`, trash columns).

## Deliverables

1. Retention with `gracePeriodDays > 0` → move to trash (`trash_reason='retention'`, `purge_after=now+grace`), not old deleted_at+grace_until soft-delete.
2. `gracePeriodDays=0` still immediate purge.
3. Pins: retention never trashes pinned; expired trash purge ignores pin.
4. Expired trash purge (`purge_after <= now`) runs even when `retention.enabled=false`.
5. `CleanupReport` additive fields (e.g. `trashPurged`); webhooks for purged can wait for step 07 if cleaner, but call purgeFile so audit exists.

## Verify

- Retention unit/plan tests updated; typecheck.
