---
name: "Filevora 1.1 Trash — Step 09: Tests"
overview: "Implement the full trash test matrix from the feature prompt; allowlist trash in foundations; ensure ci/docker paths covered."
todos:
  - id: suites
    content: "trash.test.ts, trash-retention, trash-delivery, concurrency across DBs, upgrade fixture, authz, webhooks, doc-honesty"
    status: pending
  - id: foundations
    content: "Allowlist trash capability in foundations.test.ts; pnpm manifest:check"
    status: pending
  - id: verify
    content: "pnpm run ci and Redis tests; docker where required for multi-DB concurrency"
    status: pending
isProject: true
---

# Step 09 — Tests

**Parent:** `.cursor/plans/filevora-1.1-trash.plan.md`  
**Depends on:** Steps 01–08.

## Deliverables

Cover prompt tests 1–17. Name files by topic (`trash.test.ts`, `trash-retention.test.ts`, `trash-delivery.test.ts`, …). Multi-DB concurrency for restore vs purge. Foundations allowlist for `trash` capability.

## Verify

- `pnpm run ci`
- `REDIS_URL=... pnpm test` (or project preflight)
- Multi-DB coverage via existing docker/service jobs patterns
