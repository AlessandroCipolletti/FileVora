# Step 01 — ADR, config, encoders (1.9.0)

## Deliverables

- **ADR 0041** (`adr/0041-image-video-placeholders.md`): formats (ThumbHash default, BlurHash opt-in), encoder choice (in-repo port preferred), source rules summary, storage target decision, privacy, defaults (`placeholders.enabled: true` justified in `docs/stability.md`).
- **Config:** Zod `placeholders` section; env `FILEVORA_PLACEHOLDER_*`; `schemas/config.schema.json`; `docs/configuration.md`, `.env.example`, init templates; `pnpm manifest` if CLI flags added later.
- **Module** `packages/filevora/src/placeholders/` (or `processors/placeholders/`):
  - `thumbhash.ts`, `blurhash.ts` — encode from RGBA buffer ≤100×100; license lines in `docs/licenses.md`
  - `dominant.ts` — `#rrggbb`, WCAG luminance → `isDark`, contrast `textColor`
  - `palette.ts` — optional median-cut / k-means on tiny buffer (defer if messy; note in ADR)
  - `types.ts` — `Placeholder`, `PlaceholderSource`, algorithm `v: 1`
- **Tests** `placeholders-encoders.test.ts`: fixtures (opaque, alpha, panorama, tall, 1×1, grayscale, CMYK, 16-bit PNG, HEIC, GIF first frame); decode via reference npm devDeps or vendored decoder snippets in test-only file; assert match tolerances documented in ADR.

## Non-goals this step

- No worker hook, no DB migration, no HTTP fields.

## Done when

- `pnpm run ci` passes; encoders tested against references; ADR merged.