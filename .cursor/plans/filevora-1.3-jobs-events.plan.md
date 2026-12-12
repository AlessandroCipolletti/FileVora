---
name: "Filevora 1.3.0 — Jobs and event log"
overview: "Durable job records, retry/cancel/reprocess APIs, transactional event outbox with cursor polling, webhook delivery from outbox. Target 1.3.0."
todos:
  - id: step-01
    content: "ADR + filevora_jobs + filevora_events migrations/indexes"
    status: in_progress
  - id: step-02
    content: "Job row writes from enqueue/worker"
    status: pending
  - id: step-03
    content: "Reconciliation + Redis fail retention fix"
    status: pending
  - id: step-04
    content: "retryJob, cancel updates, reprocessFile, bulk retry"
    status: pending
  - id: step-05
    content: "Event outbox, cursor, audit fix"
    status: pending
  - id: step-06
    content: "Webhook delivery from outbox"
    status: pending
  - id: step-07
    content: "HTTP/SDK/CLI/MCP surfaces + authorize ops"
    status: pending
  - id: step-08
    content: "Docs, manifest, skill"
    status: pending
  - id: step-09
    content: "Tests, CHANGELOG, ci"
    status: pending
isProject: true
---

# Filevora 1.3.0 — Jobs and event log

**Source:** `/Users/cippo/Downloads/filevora-feature-jobs-events-prompt.md`  
**Depends on:** 1.1 trash, 1.2 usage (present).

Step plans: `filevora-1.3-jobs-events-step-01` … `step-09`.

Follow source prompt design: durable `filevora_jobs`, outbox `filevora_events`, cursor-safe ordering (settle window), never expose payloads/secrets/URLs in job/event APIs. Parent releases `1.3.0`.
