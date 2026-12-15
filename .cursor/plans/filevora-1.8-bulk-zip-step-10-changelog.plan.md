---
name: "Filevora 1.8 Bulk/ZIP — Step 10: CHANGELOG"
overview: "Move Unreleased content into 1.8.0 section with accurate Added bullets."
todos:
  - id: changelog
    content: "CHANGELOG.md 1.8.0 - date, Added bulk + archives + authorizeMany + CLI"
    status: completed
isProject: true
---

# Step 10 — CHANGELOG

## CHANGELOG.md

Create `## 1.8.0 - YYYY-MM-DD` with **Added** bullets mirroring prompt:

- Bulk operations (operations list, sync/async, filter selection, idempotency, atomic DB-only)
- ZIP archives stream + prepare
- `authorizeMany`
- Client `downloadArchive`, React `useBulkOperation`
- CLI `bulk`, `archive`
- MCP tools (scoped, capped)
- Config vars table summary
- Link ADR 0040, `docs/bulk.md`, `docs/archives.md`

**Changed:** none (unless implementation forced a doc-only clarification).

Clear **Unreleased** of 1.8-only items; leave unrelated Unreleased fixes if any.

## Done when

Changelog matches shipped code and doc-honesty tests.

Do **not** bump `package.json` version or run `pnpm release` (maintainer).