---
name: "Filevora 1.3 Jobs — Step 05: Event outbox + audit"
overview: "Always write filevora_events; settle-window cursor; audit via events; payloads without URLs."
todos:
  - id: outbox
    content: "events/outbox.ts + notify always writes; shared eventId"
    status: pending
  - id: audit
    content: "audit() writes event-log rows (option a)"
    status: pending
  - id: cursor
    content: "listEvents after= cursor with settle window"
    status: pending
isProject: true
---

# Step 05 — Event log outbox + audit fix

Commit order item 5.
