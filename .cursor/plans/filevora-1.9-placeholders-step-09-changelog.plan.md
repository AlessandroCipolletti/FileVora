# Step 09 — Changelog & release prep (1.9.0)

## CHANGELOG

Under `## Unreleased`:

- Added: placeholders (ThumbHash, optional BlurHash, dominant color, dimensions), progress field, client helpers, React hook, backfill, config env vars.
- Changed: none.

## Final review checklist (vs prompt)

- [x] All test files listed in prompt exist and pass in docker
- [x] ADR 0041 complete; color filter deferred in ADR
- [x] `pnpm test:docker` green; `placeholders-e2e` recipe registered
- [x] Agent docs and skill updated

## Note

Maintainer runs `pnpm release 1.9.0` after merge; agent does not release.