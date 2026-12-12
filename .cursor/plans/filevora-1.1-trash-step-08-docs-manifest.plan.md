---
name: "Filevora 1.1 Trash — Step 08: Docs + manifest"
overview: "Agent-ready docs, skill, llms, capability trash tested, OpenAPI, error pages; regenerate manifests."
todos:
  - id: guides
    content: "docs/trash.md + docs/agents/trash.md + skill/llms/README/host-integration/retention/access/production-checklist"
    status: pending
  - id: reference
    content: "OpenAPI, TRASH_EXPIRED error page, reference updates"
    status: pending
  - id: manifest
    content: "capabilities.hand.json trash tested; integration mapping; pnpm manifest"
    status: pending
isProject: true
---

# Step 08 — Documentation and manifest

**Parent:** `.cursor/plans/filevora-1.1-trash.plan.md`  
**Depends on:** Steps 01–07 (surface must exist to document honestly).

## Deliverables

All documentation bullets from the source prompt. Capability `trash` with status `tested` only if foundations allowlist will accept it in step 09 — if allowlist requires a test name first, add the hand.json entry and ensure step 09 adds foundations allowlist + tests before marking tested, or mark and allowlist together in 09. Prefer: add feature to hand.json here with note; foundations allowlist in step 09 with tests.

## Verify

- `pnpm manifest` + `pnpm manifest:check`.
- Doc honesty tests may fail until step 09 — fix or defer with clear note.
