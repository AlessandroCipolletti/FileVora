---
name: "Filevora 1.1 Trash — Step 05: Delivery + jobs"
overview: "On trash: rotate URL salt, invalidate delivery cache, block new links; cancel/skip processing; on restore fresh salt and re-queue if needed."
todos:
  - id: delivery
    content: "Revoke HMAC/proxy/ticket/public minting; rotate salt; invalidate cache; document S3 presigned caveat in code comments/docs hook"
    status: completed
  - id: jobs
    content: "Cancel or skip pending/running jobs for trashed files; restore re-queues interrupted processing"
    status: completed
isProject: true
---

# Step 05 — Delivery revocation and processing

**Parent:** `.cursor/plans/filevora-1.1-trash.plan.md`  
**Depends on:** Step 03.

## Deliverables

1. Trash path rotates `url_salt`, invalidates delivery cache; refuse minting while trashed.
2. Content/proxy/ticket/public handlers treat trashed as not found / unauthorized as appropriate.
3. Pending jobs cancelled or skipped when trashed; use existing `cancelJob` for running FFmpeg when feasible.
4. Restore: new salt; if processing was interrupted, prefer automatic re-queue to reach `ready`.

## Verify

- Typecheck; existing delivery tests still pass or are updated minimally.
