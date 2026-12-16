---
name: "Filevora 1.13 Smart crop — Step 07: lifecycle"
overview: "Manual focus route, smartCropOnly reprocess, backfill CLI, dedup and archive coverage, and smart-crop telemetry."
todos:
  - id: focus
    content: "files.setFocus and PUT /files/:fileId/focus"
    status: completed
  - id: reprocess
    content: "smartCropOnly on reprocessFile, bulk, and the worker"
    status: completed
  - id: backfill
    content: "filevora smart-crop backfill"
    status: completed
  - id: telemetry
    content: "Span and metrics without coordinates or ids"
    status: completed
  - id: tests
    content: "smart-crop-lifecycle.test.ts"
    status: completed
isProject: false
---

# Step 07 — Manual focus, reprocess, backfill, telemetry

Master: `.cursor/plans/filevora-1.13-smart-crop.plan.md`, sections Lifecycle and Telemetry.

## Manual focus

`FileService.setFocus(fileId, point | null, ctx)` where `point` is `{ x: number, y: number }`.

- Authorize operation `file.focus`. Add it to the `FileOperation` union in `types/index.ts`. An allowlist that does not include it is forbidden. `return true` is unchanged. Mention this in the step 09 changelog notes, not in this step's docs dump.
- Feature disabled: `SMART_CROP_DISABLED`, no write. Add the code to `errors/catalog.ts` and a page `docs/errors/SMART_CROP_DISABLED.md` in the same shape as the other error pages. Run the error-doc generator if that is how pages are produced.
- Not an image (detected mime): `SMART_CROP_UNSUPPORTED` and `docs/errors/SMART_CROP_UNSUPPORTED.md`.
- Non-finite or out of `[0, 1]`: `FOCUS_INVALID` and `docs/errors/FOCUS_INVALID.md`.
- `null` sets `focus_json` to null.
- A point stores `{ "x", "y", "source": "manual" }` in `focus_json`.
- Then queue a processing job with `smartCropOnly: true` for that file only. Do not re-encode HD, STD, SD, thumbnail, optimized, or hd. Follow the `placeholdersOnly` job flag in `worker/run.ts` and `service.ts` `reprocessFile` as the pattern: new optional field, rejected when combined with `placeholdersOnly`.
- Manual recipe id uses the `/m/x/y` suffix from the master plan. `writeContentAwareVariant` is called with `share: false` for that recipe so the shared automatic content version is not replaced.
- Copy-on-write test: two files share content under dedup, one gets a manual focus, the other keeps the automatic smart object key.

HTTP: `PUT /files/:fileId/focus` in `http/route-table.ts` so Next, Express, Fastify, and Hono pick it up. Body `{ x, y }` or `null`. Do not add a hand-written route in the framework adapters.

Client: `setFocus` on `createUploadClient`, next to the other file methods. No UI component.

MCP: add a write-scope tool that calls `setFocus`, described in `mcp/catalog.ts` without sample coordinates that look like a real customer. `get_file` already returns versions; include `focus` and `crop` in the projection when those fields exist. Regenerate MCP docs with `pnpm manifest` if the catalog test requires it.

## Reprocess and bulk

`reprocessFile(fileId, { smartCropOnly: true })`.

- Worker runs only `run.ts` for the configured counterparts. Ready counterparts stay. Failed or missing smart rows are written.
- `onlyFailed: true` together with `smartCropOnly` still retries failed smart rows and skips ready ones.
- Bulk reprocess accepts the same flag and passes it through `bulk/engine.ts`.
- HTTP reprocess body gains optional `smartCropOnly`. OpenAPI picks it up from the route table via `pnpm manifest`.

`smart_crop.skipped` event: when `run.ts` returns `source-too-small`, write an event-log row through the same helper folders use for non-webhook events. Payload: file id, reason code. No box and no coordinates. Do not add a webhook event name.

## Backfill

`filevora smart-crop backfill [--tenant <id>] [--dry-run] [--limit <n>]`.

Follow `cli/placeholders-backfill.ts` and the `placeholders` branch in `cli/main.ts`.

- Selects image files in id order, optional tenant, limit.
- Skips a file that already has ready smart rows for the current `smartCropRecipeId`.
- `--dry-run` prints the count and writes nothing.
- Reads the source the master plan specifies (large enough HD or largest version, otherwise the original).
- Enqueues `smartCropOnly` jobs or performs the work in-process the way placeholder backfill does. Match that command's chunking so a second invocation continues after the last id. Idempotent.
- Register the command in CLI help text that the doc tests scan.

## Dedup, transform, archives, usage

- Dedup: identical bytes and the same smart recipe reuse the content version. A different `ratioSet` in config produces a different `recipe_id` and a new object. Test both.
- Transform `replace: true` with `image.crop` or `image.resize` runs the publisher again and replaces the smart row (the box changes). `replace: false` creates a new file with its own smart versions. If the current transform path already re-queues the preset, add tests only.
- Archives: request version `HD-smart` in a create-archive test. Adjust an allowlist only if the test shows the name is rejected.
- Usage: assert a smart version increases version bytes and does not increase `quota.usedBytes`. If the quota path already ignores version bytes, a focused test is enough.

## Telemetry

Edit `packages/filevora/src/telemetry/catalog.ts` and `index.ts` as the master plan describes.

- Step `smart_crop` on `ProcessingStep` and on `filevora.processing.step` values.
- Span `filevora.processing.smart_crop` with detector and ratio attributes.
- Metrics `filevora.smart_crop.duration` and `filevora.smart_crop.count`.
- No coordinate, file id, or tenant id attribute on those two metrics.
- Record them from `run.ts` around the chain plus the encodes, outcome `success`, `error`, or `skipped`.

Update telemetry doc tables by running `pnpm manifest` if that regenerates them. Do not hand-edit generated catalogs.

## Tests

`packages/filevora/test/smart-crop-lifecycle.test.ts` covers the cases in this file: setFocus override, null clear, auth denial, disabled error, dedup copy-on-write, recipe change, backfill dry-run count, backfill second run is a no-op, bulk `smartCropOnly`, archive version name, telemetry attributes have no `x` or `y` or file id, skip event for a 32 px image.

Do not commit.

## Done when

- The lifecycle test file passes with Redis when the suite requires it. Unit-level pieces that do not need Redis should still run.
- `filevora smart-crop backfill --help` (or the parent help) mentions the command.
- A throw in the detector still leaves the counterpart ready (step 04 test still passes).
