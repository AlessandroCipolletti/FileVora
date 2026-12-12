---
name: "Filevora 1.3 Jobs — Step 02: Job records + worker"
overview: "Write/update filevora_jobs on enqueue and worker transitions; never expose payloads."
todos:
  - id: store
    content: "jobs/store.ts insert/update/project JobSummary (redacted)"
    status: pending
  - id: wire
    content: "dispatchJob + enqueue paths + worker start/retry/success/fail/cancel"
    status: pending
isProject: true
---

# Step 02 — Job row writes

Commit order item 2.
