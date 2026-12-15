---
name: "Filevora 1.7 Dedup — Step 09: CHANGELOG"
overview: "Unreleased notes for 1.7.0 content dedup. No version bump and no npm publish in this step."
todos:
  - id: changelog
    content: "CHANGELOG Unreleased Added section for content dedup, duplicate finding, backfill, and client checksum"
    status: completed
isProject: true
---

# Step 09 — CHANGELOG

Edit `CHANGELOG.md` only, plus a test that asserts the changelog mentions the feature if the repo has one.

Under `## [Unreleased]`, **Added**:

- Content deduplication, off by default (`FILEVORA_DEDUP_MODE=off`). `share` reuses identical bytes and matching versions inside a tenant. `return-existing` returns a live file the caller may read. Per-request `onDuplicate`.
- Owner-only instant upload (`FILEVORA_DEDUP_INSTANT_UPLOAD`, default false) and opt-in browser `computeChecksum`.
- `findDuplicates`, `GET /files/duplicates`, `GET /files/:fileId/duplicates`, and `list` `checksum` filter.
- `filevora dedup scan` and `filevora dedup backfill` (`--collapse` deletes redundant copies only after a checksum check).
- Usage fields `storage.physicalOriginalBytes` and `storage.dedupSavedBytes`. Quota still counts logical bytes per file.
- MCP read tool `find_duplicates`.

**Changed:** none. Defaults keep 1.6 behavior.

**Fixed:** none, unless a step actually fixed a bug. Do not invent one.

Do not set the package version to `1.7.0`. Do not run `pnpm release`. The parent release does that after this step is committed.

Mention the ADR: `adr/0039-content-dedup.md`.

## Done when

- The Unreleased section is accurate and does not claim a breaking change.
- `pnpm run ci` is the bar before the parent release; this step itself should not leave changelog tests failing.
