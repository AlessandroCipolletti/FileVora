# Step 09 — Changelog & release prep (1.9.0)

## CHANGELOG

Under `## Unreleased`:

- Added: placeholders (ThumbHash, optional BlurHash, dominant color, dimensions), progress field, client helpers, React hook, backfill, config env vars.
- Changed: none.

## Final review checklist (vs prompt)

- [ ] All test files listed in prompt exist and pass in docker
- [ ] ADR 0041 complete; deviations documented
- [ ] Optional color filter: shipped or explicitly deferred in ADR
- [ ] `pnpm test:docker`, `pnpm run recipes` with new recipe
- [ ] Agent docs and skill updated

## Note

Maintainer runs `pnpm release 1.9.0` after merge; agent does not release.