---
name: "Filevora 1.1 Trash — Step 07: Events, CLI, doctor, MCP"
overview: "Add webhook events, audit rows, CLI trash commands, doctor checks; MCP trash/restore or list only — never purge/empty."
todos:
  - id: webhooks-audit
    content: "file.trashed/restored/purged events + schemas; audit for trash/restore/purge/empty"
    status: completed
  - id: cli-doctor
    content: "filevora trash purge-expired/stats; doctor trash status and backlog warnings"
    status: completed
  - id: mcp
    content: "MCP: trash_file/restore_file or trash list filter; never purge/empty tools"
    status: completed
isProject: true
---

# Step 07 — Events, audit, CLI, doctor, MCP

**Parent:** `.cursor/plans/filevora-1.1-trash.plan.md`  
**Depends on:** Steps 03–06.

## Deliverables

1. Webhook events with additive fields; update `schemas/webhook-body.schema.json` and events docs.
2. Audit rows with actor/reason; system actor for retention/auto-purge.
3. CLI + `schemas/cli-output.schema.json` + cli docs.
4. Doctor: enabled/days, expired backlog, missing cleanup loop when trash.enabled.
5. MCP mutations only trash/restore (or read-only list filter if mutations not exposed).

## Verify

- Schema checks / typecheck; CLI help lists new commands.
