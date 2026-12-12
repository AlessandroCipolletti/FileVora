---
name: "Filevora 1.2.0 — Tenant usage and quotas"
overview: "Additive getUsage API, per-tenant policy quotas, enforce quota on all creation paths (bug fix), Redis usage cache, trash-aware reporting. Target 1.2.0 after trash 1.1.0."
todos:
  - id: step-01
    content: "ADR + indexes migration for usage aggregates"
    status: completed
  - id: step-02
    content: "UploadPolicy tenantQuotaBytes (+ ownerQuotaBytes if clean) and ctx.policy wiring"
    status: completed
  - id: step-03
    content: "Enforce quota on all creation paths + concurrency"
    status: completed
  - id: step-04
    content: "getUsage computation, byType, trash, Redis cache + invalidation"
    status: completed
  - id: step-05
    content: "SDK/HTTP/CLI/client/React/MCP surface"
    status: completed
  - id: step-06
    content: "Docs, manifest, skill, QUOTA_EXCEEDED accuracy"
    status: completed
  - id: step-07
    content: "Benchmark docs/benchmarks usage large tenant"
    status: completed
  - id: step-08
    content: "Tests matrix + CHANGELOG Unreleased for 1.2.0"
    status: completed
isProject: true
---

# Filevora 1.2.0 — Tenant usage and quotas (master plan)

**Source:** `/Users/cippo/Downloads/filevora-feature-usage-prompt.md`  
**Depends on:** trash 1.1.0 (present).  
**Counting rule (Option A):** quota counts originals + pending uploads (`quota.counts: 'originals'`). Versions reported in `storage` only.

## Subplans

1. `.cursor/plans/filevora-1.2-usage-step-01-adr-migration.plan.md`
2. `.cursor/plans/filevora-1.2-usage-step-02-policy-quota.plan.md`
3. `.cursor/plans/filevora-1.2-usage-step-03-enforcement.plan.md`
4. `.cursor/plans/filevora-1.2-usage-step-04-usage-cache.plan.md`
5. `.cursor/plans/filevora-1.2-usage-step-05-surface.plan.md`
6. `.cursor/plans/filevora-1.2-usage-step-06-docs-manifest.plan.md`
7. `.cursor/plans/filevora-1.2-usage-step-07-benchmark.plan.md`
8. `.cursor/plans/filevora-1.2-usage-step-08-tests-changelog.plan.md`

## Ground rules

Additive except documented quota-enforcement fix. No version bump/release inside substeps. Parent releases `1.2.0`. Prefer graphify → Read/Grep/Glob. Agent-clear docs.
