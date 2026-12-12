---
name: "Filevora 1.2 Usage — Step 01: ADR + migration"
overview: "Write ADR for usage/quotas; additive indexes for tenant/owner/state/kind aggregates; no behavior change yet."
todos:
  - id: adr
    content: "ADR next free number: Option A counting, per-tenant policy, enforcement bugfix, concurrency, cache, trash, rejected counters"
    status: completed
  - id: indexes
    content: "Additive indexes for usage aggregates on all dialects; schema-drift update"
    status: completed
isProject: true
---

# Step 01 — ADR + indexes

Follow source prompt Design decisions + Performance index requirements. Do not change enforcement or APIs yet.
