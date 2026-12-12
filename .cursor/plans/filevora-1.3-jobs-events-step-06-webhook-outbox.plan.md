---
name: "Filevora 1.3 Jobs — Step 06: Webhook from outbox"
overview: "Webhook delivery driven from event log row; job references event id."
todos:
  - id: wire
    content: "Replace fire-and-forget notify path; enqueue webhook with eventId"
    status: pending
isProject: true
---

# Step 06 — Webhook delivery from outbox

Commit order item 6. Webhook body still includes URLs; stored payload does not.
