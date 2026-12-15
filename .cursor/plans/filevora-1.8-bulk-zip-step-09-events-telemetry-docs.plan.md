---
name: "Filevora 1.8 Bulk/ZIP — Step 09: Events, telemetry, docs, manifest"
overview: "bulk.started/completed, archive events, OTel spans/metrics, full docs, skill, capabilities, recipe."
todos:
  - id: events
    content: "bulk.started/completed, archive.prepared; bulkId on per-file audit payload"
    status: completed
  - id: telemetry
    content: "Spans and metrics per prompt; no ids on metrics"
    status: completed
  - id: docs
    content: "docs/bulk.md, docs/archives.md, agents/*.md, cross-links"
    status: completed
  - id: manifest
    content: "capabilities.hand.json bulkOperations + zipArchives; pnpm manifest"
    status: completed
  - id: recipe
    content: "Recipe bulk tag + ZIP E2E"
    status: completed
  - id: tests
    content: "feature-docs, foundations allowlist, telemetry tests"
    status: completed
isProject: true
---

# Step 09 — Events, telemetry, docs, manifest

## Events

Additive types `bulk.started`, `bulk.completed` (summary only, no file id lists). `archive.prepared` for prepare mode. Per-file events unchanged; add `bulkId` in audit payload field (additive in payload).

## Telemetry

Spans: `filevora.bulk`, `filevora.bulk.chunk`, `filevora.archive.stream`.  
Metrics: `filevora.bulk.items`, `filevora.bulk.duration`, `filevora.archive.count`, `filevora.archive.bytes`, `filevora.archive.duration`.

## Documentation

Per prompt list: README, llms.txt, access-control (archive tokens), security (zip-slip, guards), events.md, OpenAPI, production-checklist.

## Skill

`skills/filevora/SKILL.md` — need → bulk/archive rows + stop conditions for `expectedCount` / `allowAll`.

## Integration JSON

Add `bulk` and `archives` to `filevora.integration.json` mapping.

## Recipe

Under `docs/recipes` or scripts/recipes — bulk tags on N files + downloadArchive.

## Done when

`pnpm manifest:check`, `pnpm run ci` pass with new tests.