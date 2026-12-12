---
name: "Filevora 1.3 Jobs — Step 03: Reconciliation + retention"
overview: "Mark lost jobs; prune job history; BullMQ removeOnFail age; failedRetentionDays."
todos:
  - id: reconcile
    content: "Reconciliation in cleanup/retention loop"
    status: pending
  - id: retention
    content: "historyDays prune + failedRetentionDays BullMQ prune; CHANGELOG Fixed later"
    status: pending
isProject: true
---

# Step 03 — Reconciliation + retention

Commit order item 3. Fixes unbounded Redis failed-job growth.
