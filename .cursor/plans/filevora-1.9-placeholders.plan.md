# Filevora 1.9.0 — Blurred placeholders & dominant color

**Source:** `filevora-feature-placeholders-prompt.md`  
**Target version:** 1.9.0 (minor, additive only)  
**Depends on:** 1.8.0 bulk/archives (branch must include ADR 0040, dedup 1.7, jobs/events 1.3).

## Outcome

Every `FileRecord` (and list/search/progress/webhook surfaces) can expose an optional `placeholder` object: ThumbHash (default), optional BlurHash, dominant color + `isDark` + `textColor`, optional palette, and display `width` / `height` / `aspectRatio`. Computed early in processing (or inline for small images), stored in DB (prefer `filevora_contents` with 1.7 dedup), never fails the file on encoder errors.

## Architecture map (current code)

| Area | Touch points |
| --- | --- |
| Image pipeline | `packages/filevora/src/processors/image.ts` (`loadSharp`, `publishImagePreset`, `rotate()`) |
| Video poster | `processors/ffmpeg.ts`, `processors/frames.ts` (`selectPosterEncoder`, `thumbnailWidth`) |
| PDF page 1 | `processors/pdf-preview.ts` |
| Records | `types/index.ts` `FileRecord`; `server/service.ts` / `list-query.ts` projections |
| Content layer | `metadata/host-schema.ts`, dedup `content_id` in `server/dedup.ts` |
| Progress | `progress/event.ts`, HTTP SSE/JSON `GET /files/:id/progress` |
| Jobs | `worker/run.ts`, BullMQ job types; bulk reprocess 1.8 |
| Client | `packages/filevora/src/client/` (no Node builtins); `frameworks/react.ts` |
| Telemetry | `telemetry/catalog.ts` step + metrics (no hash/color values) |
| MCP / archive | `mcp/project.ts` projections; `archive/manifest.ts` entries |

## Sub-plans (implement in order)

| Step | File | Scope |
| --- | --- | --- |
| 01 | `filevora-1.9-placeholders-step-01-adr-encoders.plan.md` | ADR 0041, config (`placeholders.*`, `FILEVORA_PLACEHOLDER_*`), in-repo ThumbHash/BlurHash + dominant color/palette, reference decoder tests |
| 02 | `filevora-1.9-placeholders-step-02-storage-migration.plan.md` | `placeholder_json` (or columns) on content or asset row, algorithm `v: 1`, migrate + schema checks |
| 03 | `filevora-1.9-placeholders-step-03-compute-image-video-pdf.plan.md` | `computePlaceholder` from oriented image / poster frame / PDF page; worker integration as first processing step |
| 04 | `filevora-1.9-placeholders-step-04-timing-progress-inline.plan.md` | Progress `placeholder` field; optional inline at verify for `inlineMaxBytes`; failures → null |
| 05 | `filevora-1.9-placeholders-step-05-api-exposure.plan.md` | `FileRecord.placeholder`, list/getMany/search, webhooks, events, MCP, archive manifest |
| 06 | `filevora-1.9-placeholders-step-06-client-react.plan.md` | `placeholderToDataURL`, `placeholderStyle`, `usePlaceholder`; tree-shake tests |
| 07 | `filevora-1.9-placeholders-step-07-backfill-doctor.plan.md` | CLI `placeholders backfill`, `reprocessFile({ placeholdersOnly })`, bulk reprocess option, doctor stats |
| 08 | `filevora-1.9-placeholders-step-08-telemetry-docs-manifest.plan.md` | Spans/metrics, `docs/placeholders.md`, agents skill, capabilities, recipes, OpenAPI/schemas |
| 09 | `filevora-1.9-placeholders-step-09-changelog.plan.md` | Unreleased changelog entry for 1.9.0, final review vs prompt |

## Optional (ADR decision gate)

- Color filter `GET /files?color=#rrggbb` + `isDark` — only if index-friendly on PG/MySQL/SQLite; else defer in ADR.
- Palette default off; BlurHash opt-in via `formats`.

## Verification bar

Each step: `pnpm run ci`, targeted tests, commit. Feature complete: `pnpm test:docker`, recipe with list placeholders, manifest regen.

## Status

- [x] Step 01 (`3ef6bbb`)
- [x] Step 02 (`6070048`)
- [x] Step 03 (`6fa181d`)
- [x] Step 04 (`5740c81`, `30ae8b6`)
- [x] Step 05 (`d9334d7`)
- [x] Step 06 (`1720a6f`)
- [x] Step 07 (`088dadb`)
- [x] Step 08 (`3f1d359`)
- [x] Step 09 (`65aeba4`)