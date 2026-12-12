---
name: "Filevora 1.3 Jobs — Step 01: ADR + migrations"
overview: "ADR 0035 for jobs + event outbox; additive filevora_jobs, filevora_events, filevora_event_cursors tables and indexes; config knobs; error codes."
todos:
  - id: adr
    content: "ADR 0035: DB job records, outbox, settle-window cursor, audit=events, retention, rejected alternatives"
    status: in_progress
  - id: schema
    content: "host-schema + migrate tables/indexes; schema-drift fixture update"
    status: pending
  - id: config
    content: "jobs.historyDays, jobs.failedRetentionDays, events.retentionDays, events.maxWaitSeconds + env"
    status: pending
isProject: true
---

# Step 01 — ADR + migrations + config

Commit order item 1. No job/event write behavior yet beyond schema and config defaults.
