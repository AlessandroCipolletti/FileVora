---
name: "Filevora 1.13 Smart crop"
overview: "Opt-in HD and SD smart-crop versions for images. Default off, so a host that leaves FILEVORA_SMART_CROP_ENABLED unset keeps 1.12 processing. Target release is 1.13.0. Do not bump the package version in the step commits."
todos:
  - id: step-01
    content: "Ratio selection, crop box, ADR 0044 skeleton"
    status: completed
  - id: step-02
    content: "FocusDetector, smartcrop, attention, entropy"
    status: completed
  - id: step-03
    content: "Benchmark harness and labeled set"
    status: completed
  - id: step-04
    content: "Smart versions in media-library and web-optimized"
    status: completed
  - id: step-05
    content: "Config, doctor, public metadata, focus column"
    status: completed
  - id: step-06
    content: "Host detector, description reuse, faces deferred"
    status: completed
  - id: step-07
    content: "Manual focus, reprocess, backfill, lifecycle, telemetry"
    status: completed
  - id: step-08
    content: "Docs, manifest, skill, benchmark numbers"
    status: completed
  - id: step-09
    content: "CHANGELOG Unreleased"
    status: completed
isProject: true
---

# Filevora 1.13.0 — Smart crop

**Source:** `~/Downloads/filevora-feature-smart-crop-prompt.md`  
**Target version:** 1.13.0 (minor, additive). The brief says 1.10.0 because it was written against 1.9. This branch is **1.12.0** (`packages/filevora/package.json`). 1.10.0 is folders (ADR 0042). 1.11.0 and 1.12.0 are already released. Do not bump `packages/filevora/package.json` or `src/version.ts` in the step commits. `pnpm release minor` does that after the changelog is under `## Unreleased`.  
**Next ADR:** **0044**. Do not edit an accepted ADR. 0043 is per-request trash policy.  
**Depends on:** trash (0033), usage (0034), jobs and events (0035), HLS (0036), telemetry (0037), MCP (0038), dedup (0039), bulk and archives (0040), placeholders (0041). All of these are on `master`. Folders (0042) and per-request trash (0043) stay as they are.

## Outcome

When `FILEVORA_SMART_CROP_ENABLED=true`, every image processed by `media-library` or `web-optimized` also gets smart-cropped twins of the configured counterparts. Defaults: `HD-smart` and `SD-smart` (media-library), `hd-smart` and `thumbnail-smart` (web-optimized). Each twin uses the counterpart's format, quality, EXIF policy, and maximum size, after one shared crop. The crop uses the ratio in the active set closest to the oriented source, and it still zooms in when the source already has that ratio.

When the flag is false, image processing does not detect a focus, does not write a `-smart` version, and does not change counterpart bytes, recipe ids, or recipe versions.

## Hard constraints

- Additive only. No paid call is added. The only non-local focus source is a subject box parsed from a Gemini description the host already requested. That path is off unless `FILEVORA_SMART_CROP_USE_DESCRIPTIONS=true`.
- The only new required runtime dependency is `smartcrop` (MIT, pure JS). If the published package has transitive dependencies or a native build, vendor the MIT source under `packages/filevora/src/smart-crop/vendor/` and record that in the ADR instead of depending on it. No other detector adds a required dependency. No install-time or run-time download.
- `src/client` must not import `smart-crop`, `smartcrop`, `sharp`, or Node built-ins. The browser bundle test in `packages/filevora/test/foundations.test.ts` enforces this.
- Do not accept a shell string or an FFmpeg argument from a request. The crop is Sharp `extract` plus the existing encoder.
- Do not log coordinates, file names, object keys, or signing secrets. Metrics carry detector name and outcome only.
- Do not bump webhook or progress `schemaVersion`. `crop` and `focus` are optional JSON fields.
- Do not change object keys of existing versions. New keys use `assetObjectKey` / `contentObjectKey`. Hyphen is already kept (`ids.ts` allows `[a-zA-Z0-9_-]`).
- Version names are public API: `HD-smart`, `SD-smart`, `hd-smart`, `thumbnail-smart`. Do not rename them after this release.
- Custom preset version names that end with `-smart` are `INVALID_CONFIG`. Built-in names `HD` / `SD` / `hd` / `thumbnail` do not end with that suffix. The custom-preset regex is lowercase, so `HD-smart` cannot collide with a custom version; `hd-smart` could, and the suffix ban blocks it.
- `STD` and `optimized` do not get twins unless the host lists them in `smartCrop.versions`.
- Video, audio, PDF, and text are skipped. No video smart crop.
- Animated GIF and animated WebP: the counterpart already encodes a still through Sharp (first frame). The twin crops that same first frame. Document this. Do not add a GIF-to-video conversion.
- HEIC still goes through `pngFromHeic` before the crop.
- `FILEVORA_IMAGE_MAX_PIXELS` / `limitInputPixels` still applies. An image over the limit still fails the file the way it does today, before smart crop runs.
- A detector or crop failure must not fail the file and must not delete or replace ready counterparts. The file stays `processing_state = ready` when the counterparts succeeded. Each smart version that failed is a variant row with `status = failed`, `bytes = 0`, `checksum` of an empty buffer, `storage_key = ''`, and `metadata_json.cropError`. `loadVariants` today drops non-ready rows (`service.ts` `status = 'ready'`). Include failed rows so `FileVersionInfo.status` is `failed` and `errorCode` is set. Do not sign a URL for them. Every object read must keep ignoring `storage_key` when it is empty or status is not `ready`.
- A source whose short side is under 64 px after orientation is skipped: no smart row, no retry loop. Write an event-log row `smart_crop.skipped` with `reason: source-too-small` and no coordinates. This is not a webhook event. Do not bump the webhook catalog.
- Smart versions count as version bytes in usage, not as quota. Quota stays the original. Document the extra storage.
- Placeholders are unchanged and still describe the full frame. The analysis decode may be shared when that does not change the placeholder bytes.
- Do not mark `smartCrop` tested in `capabilities.hand.json` before the tests in steps 01–07 exist. Step 08 does that.
- No UI component.

## Modules

New code lives in `packages/filevora/src/smart-crop/`. Processors call it. The client entry does not.

| File | Role |
| --- | --- |
| `ratio.ts` | Sets, tie-break, common-ratio table |
| `box.ts` | `Bmax`, `minTrim` zoom, SD size exception, clamp |
| `types.ts` | `FocusDetector`, `SmartCropMetadata`, `AnalysisImage` |
| `recipe.ts` | `recipe_id` / `recipe_version` for a smart version |
| `detectors/smartcrop.ts` | Default box detector |
| `detectors/attention.ts` | libvips attention point, with the sharp#3675 fallback |
| `detectors/entropy.ts` | libvips entropy point |
| `detectors/chain.ts` | Ordered chain, host function first, attention last if omitted |
| `analyze.ts` | One oriented RGBA analysis image, long side 512 |
| `run.ts` | One box, then one encode per counterpart |
| `failures.ts` | Failed-row insert and skip event |

`packages/filevora/bench/smart-crop.ts` is the benchmark entry. Tests stay under `packages/filevora/test/smart-crop-*.test.ts`.

## Ratio selection

`FILEVORA_SMART_CROP_RATIO_SET` is `16:9` (default) or `4:3`. Anything else is `INVALID_CONFIG`. The message lists the two valid values.

| Set | Landscape | Portrait | Square |
| --- | --- | --- | --- |
| `16:9` | 16:9 | 9:16 | 1:1 |
| `4:3` | 4:3 | 3:4 | 1:1 |

Ratio is oriented width / oriented height. Sharp orientations 5, 6, 7, and 8 swap the stored width and height before this runs. `orientedSize(metadata)` does that swap. The pure function `chooseSmartRatio(width, height, set)` receives pixels that are already oriented.

Distance is `|ln(source) − ln(target)|`.

Constants, exported and used by the tests:

- `SQUARE_LN_EPS = 1e-3`. `|ln(width/height)|` below this is square, and the only target is `1:1`.
- `LOG_TIE_EPS = 1e-4`. Two distances within this are a tie.

Orientation rule, applied before the distance sort:

- A square source only sees `1:1`.
- A landscape source never sees a portrait target (`value < 1`).
- A portrait source never sees a landscape target (`value > 1`).
- The square target stays available to landscape and portrait sources.

On a tie, the target whose orientation matches the source wins. That is why, in the `16:9` set, 4:3 (exactly halfway between 1:1 and 16:9) becomes **16:9**, and 3:4 becomes **9:16**. In the `4:3` set the halfway point is `√(4/3) ≈ 1.1547`, and that source becomes 4:3 (its portrait form becomes 3:4).

`commonSmartRatioTable(set)` maps these source names through `chooseSmartRatio`. Docs and the doc test both call this function. Expected results (do not hand-maintain a second copy in markdown):

`16:9` set: 1:1→1:1, 5:4→1:1, 4:5→1:1, 4:3→16:9, 3:4→9:16, 3:2→16:9, 2:3→9:16, 16:10→16:9, 10:16→9:16, 16:9→16:9, 9:16→9:16, 2:1→16:9, 1:2→9:16, 21:9→16:9, 9:21→9:16.

`4:3` set: 1:1→1:1, 5:4→4:3, 4:5→3:4, 4:3→4:3, 3:4→3:4, 3:2→4:3, 2:3→3:4, 16:10→4:3, 10:16→3:4, 16:9→4:3, 9:16→3:4, 2:1→4:3, 1:2→3:4, 21:9→4:3, 9:21→3:4.

A few pixels off an exact 4:3 still follow the tie when the log distances stay within `LOG_TIE_EPS`. A clearly closer square (5:4 in the `16:9` set) stays square.

## Crop box

One function `smartCropBox(sourceWidth, sourceHeight, ratio, minTrim, focus, sdMaxLong?)`.

`Bmax` is the largest box of the target ratio that fits in the source. If the source is wider than the target, height is the source height and width is `height * ratio`. Otherwise width is the source width and height is `width / ratio`.

`minTrim` defaults to `0.25` and must be from 0 to 0.6 inclusive.

- If `Bmax` already removes at least `minTrim` of the source area, the box size is `Bmax`.
- Otherwise the box keeps the ratio and its area is `(1 - minTrim) * sourceArea` (`width = sqrt(area * ratio)`). An exact 16:9 source therefore keeps 75% of its area.

Size precedence, in this order:

1. Never upscale. The box never exceeds `Bmax`, and the encoder uses `withoutEnlargement: true`.
2. SD exception. The shared box is the one above. `SD-smart` (and `thumbnail-smart`) uses that same box when its long side is at least the counterpart max (640 or 480). When the shared box is shorter than that max and a larger box of the same ratio still fits in `Bmax`, grow it until the long side equals the counterpart max. If even `Bmax` is shorter, keep `Bmax`. HD never grows to chase 5000 or 1920.
3. `minTrim` applies only when it does not violate 1 or 2.

HD and SD share one box whenever the SD exception does not grow it. On a large photo they match, and `SD-smart` is a downscale of the `HD-smart` framing. Each version's `crop.box` is the box that version used, normalized to the oriented source. `trimmedArea` is `1 - boxArea / sourceArea` from the integer pixel box.

Position:

- A box detector (`smartcrop`, and a host or description detector that returns a box) chooses the position of the already computed size. The size is not taken from the detector when it disagrees by more than 2 analysis pixels. In that case keep our size and center it on the detector box.
- A point detector (`attention`, `entropy`, manual focus) centers the box on the point.
- Clamp so the box stays inside the image. Integer pixels via `Math.round`, then clamp `x + width <= sourceWidth` and `y + height <= sourceHeight`.

Point detectors do not apply a rule-of-thirds bias in the first implementation (`bias: 'none'`). Step 08 runs the benchmark with and without a bias and turns it on only if hit rate rises by more than 2 points on the committed set without dropping another tag by more than 2 points. Otherwise the ADR says centering won.

Do not lower `minTrim` from detector confidence in the first implementation. `FocusDetection.confidence` is still returned. Step 08 may add a conservative shrink-reduction for low scores if the hard-case hit rate is poor, and the ADR records the choice. The default chain stays `smartcrop,attention` either way.

## Detectors

```ts
interface AnalysisImage {
  width: number;
  height: number;
  data: Uint8Array; // RGBA, length width * height * 4
  sourceWidth: number;
  sourceHeight: number;
}

interface FocusDetection {
  x: number;
  y: number;
  confidence?: number;
  box?: { x: number; y: number; width: number; height: number };
  source: 'smartcrop' | 'attention' | 'entropy' | 'faces' | 'descriptions' | 'host' | 'manual';
}

type FocusDetector = (image: AnalysisImage, request: { width: number; height: number }) => Promise<FocusDetection | null>;
```

Coordinates on `FocusDetection` are normalized to the oriented source, origin top-left.

`analyzeImage` builds one analysis image per file: `rotate()`, long side 512, `fit: 'inside'`, `withoutEnlargement: true`, `ensureAlpha()`, `.raw()`. Scale positions back with `sourceWidth / analysisWidth`.

Chain, `FILEVORA_SMART_CROP_DETECTOR`, default `smartcrop,attention`:

- Known tokens: `smartcrop`, `attention`, `entropy`, `faces`, `descriptions`. Any other token is `INVALID_CONFIG`.
- If `attention` is absent, append it. If the user listed it, keep their order and do not append a second copy.
- A `createFiles` option `smartCrop.detector` function runs first and is recorded as `host`. It is not an environment variable.
- The first result that is non-null wins. A throw is a miss, and the chain continues. The error is not logged with pixels.
- `descriptions` runs only when `useDescriptions` is true. It never calls Gemini. It reads a box already stored on the description. No box means a miss.
- `faces` is a known token and is not bundled. It returns null. Doctor warns that the host must pass `smartCrop.detector`. ADR 0044 records the deferral: an ONNX model would be a download or a vendored binary, which this release will not ship.

`smartcrop` (default):

- Runtime dependency, or vendored MIT source if the npm package is not dependency-free.
- Call `crop(image, { width, height, minScale: 1 })` on the analysis RGBA. `width` and `height` are the algorithm box scaled to the analysis image.
- Use `topCrop` position. Same input, same box. No canvas.

`attention`:

- Sharp `resize` with `fit: 'cover'` and `position: sharp.strategy.attention` on the analysis image.
- Read `attentionX` / `attentionY` from the output info.
- Test a synthetic fixture (flat background, one bright disk at a known center) at analysis long sides 128, 256, 512, and 1024. The point must land within 15% of the analysis diagonal of the disk center.
- If that fails because of sharp#3675, do not ship the raw coordinates. Fallback: run attention `cover` toward a box much smaller than the analysis image (32×32, or the same ratio at that long side) and, if the info point is still wrong, scan the attention crop's placement by comparing a luminance-centroid of the high-saturation or high-luminance region on the analysis image. Document the method that actually passes the fixture in the detector file and in the ADR. The fixture test is the contract.

`entropy`: same point path with `sharp.strategy.entropy`. Benchmark baseline. Not in the default chain.

Manual focus is not a detector in the chain. When `focus_json.source` is `manual`, skip detection and center the box on that point. Source in metadata is `manual`.

## Versions and recipes

Counterpart tables stay the single encoding spec. Refactor by moving the existing Sharp chain into a function both call. Do not change png/webp options.

`media-library` (`processors/media-library.ts`):

- `HD`: long side ≤ 5000, PNG `compressionLevel: 9`, `adaptiveFiltering: true`
- `STD`: long side ≤ 2500, WebP quality 90 (no twin unless configured)
- `SD`: long side ≤ 640, WebP quality 90

`web-optimized` (`processors/image.ts`):

- `thumbnail`: width 480 (configurable thumbnail width), WebP quality 80
- `optimized`: width 1280, WebP quality 80 (no twin unless configured)
- `hd`: width 1920, WebP quality 80
- EXIF: `withMetadata()` only when `exif === 'none'`, matching the current branch. The twin uses that same branch.

The twin name is `${counterpart}-smart`. Encode with `rotate().extract(box).resize(same arguments as the counterpart).png|webp(same options)`.

`recipe_version` is an integer column. Parameter identity therefore lives in `recipe_id`, and the algorithm generation lives in `recipe_version`. Dedup matches both.

- Automatic: `smart-crop/v1/${ratioSet}/${minTrim}/${detectorChain}`
- Manual focus: append `/m/${x.toFixed(4)}/${y.toFixed(4)}`
- `recipe_version`: `1` (`SMART_CROP_RECIPE_VERSION`)

`minTrim` is formatted with `Number(minTrim.toFixed(4))` so `0.25` stays stable. `ratioSet` keeps the colon (`16:9`). The id is under the MySQL `VARCHAR(255)` key limit.

`writeContentAwareVariant` (`server/content-variant.ts`) hardcodes `recipe_id` to the preset name and `recipe_version` to 1, and it does not write `metadata_json` on the asset version row. Extend it with optional `recipeId`, `recipeVersion`, `metadataJson`, and `share`. Defaults preserve every current caller: preset name, version 1, null metadata, share when `content_id` is set.

Manual focus is copy-on-write: `share: false`, so the object key is the file key and `content_version_id` is null. The recipe id contains the manual point, so the shared automatic content version is not overwritten. Two files with the same bytes and the same manual point may still share; that matches "reuse only when everything matches".

Automatic focus is not computed when smart crop is off and no manual focus is stored. `FileRecord.focus` is the manual point when set, otherwise the `crop.focus` of a ready smart version. It is omitted when neither exists.

## Public metadata

```ts
interface SmartCropBoxNorm { x: number; y: number; width: number; height: number }

interface SmartCropMetadata {
  v: 1;
  ratio: '16:9' | '9:16' | '1:1' | '4:3' | '3:4';
  box: SmartCropBoxNorm;
  focus: { x: number; y: number; source: 'smartcrop' | 'attention' | 'entropy' | 'faces' | 'descriptions' | 'host' | 'manual' };
  trimmedArea: number;
}
```

`FileVersionInfo.crop?: SmartCropMetadata` on smart versions only.  
`FileRecord.focus?: { x: number; y: number; source: SmartCropMetadata['focus']['source'] }`.

Stored on the version as `metadata_json`: `{ "crop": SmartCropMetadata }`. Parse it the way `hls` parses its metadata. A failed row uses `{ "cropError": { "code": string, "message": string } }` and surfaces `errorCode`.

Manual focus column, additive, all three dialects: `filevora_assets.focus_json` nullable text. Null on existing rows. `filevora migrate` adds it and a second migrate is a no-op. No foreign key. `pnpm schema:check` updates `currentSchemaSha256` in `packages/filevora/test/fixtures/schema-0.5.x.json` after `pnpm build`.

`PUT /files/:fileId/focus` body `{ "x": number, "y": number }` or `null`. Both numbers are finite and in `[0, 1]`. Operation name `file.focus`. `null` clears the column. The call re-queues only the smart versions (`smartCropOnly: true`). Feature off: `SMART_CROP_DISABLED`, nothing written. Not an image: `SMART_CROP_UNSUPPORTED`, nothing written. Out of range: `INVALID_CONFIG` is already the config code; use `FOCUS_INVALID` so an agent can tell a bad point from a bad environment variable.

## Config

| Option | Env | Default |
| --- | --- | --- |
| `smartCrop.enabled` | `FILEVORA_SMART_CROP_ENABLED` | `false` |
| `smartCrop.ratioSet` | `FILEVORA_SMART_CROP_RATIO_SET` | `16:9` |
| `smartCrop.minTrim` | `FILEVORA_SMART_CROP_MIN_TRIM` | `0.25` |
| `smartCrop.detector` | `FILEVORA_SMART_CROP_DETECTOR` | `smartcrop,attention` |
| `smartCrop.versions` | `FILEVORA_SMART_CROP_VERSIONS` | media-library `HD,SD`; web-optimized `hd,thumbnail` |
| `smartCrop.useDescriptions` | `FILEVORA_SMART_CROP_USE_DESCRIPTIONS` | `false` |

`smartCrop.detector` in `createFiles` options is either that string or a `FocusDetector` function. The function is not in the JSON schema. `build-schemas.ts` must skip `z.custom` / the function branch so `config.schema.json` stays a string chain.

Versions env form, only when set: `media-library=HD,SD;web-optimized=hd,thumbnail`. Unset means the defaults above. A preset that is absent gets no twins. Names match `/^[A-Za-z0-9][A-Za-z0-9_-]{0,40}$/` and must not already end with `-smart`.

Thread the object through `config/schema.ts`, `config/load.ts` `ENV_OPTION_MAP`, `ResolvedConfig`, `.env.example`, `cli/init-app.ts`, `docs/configuration.md`, `docs/stability.md` safe-defaults (`FILEVORA_SMART_CROP_ENABLED=false`), and `SAMPLE_ENV_VALUES` in `config-surface.test.ts`.

Doctor check id `smart-crop`, `required: false`:

- Off: pass, say it is off, do not count rows.
- On: pass with ratio set, `minTrim`, and the chain. Warn when `faces` is in the chain and no host detector function is registered. Warn when `useDescriptions` is true while descriptions are off. Warn when `attention` is required and Sharp cannot be loaded.
- On: count image assets whose preset is configured for twins and that lack a ready smart version at the current recipe id. The fix text points at `filevora smart-crop backfill`.

## Lifecycle

- Detection runs once inside the image publish function, after HEIC conversion and orientation, before the smart encodes. Counterparts keep their current loop. Smart encodes follow, inside a try/catch per version.
- `replace: true` on a transform that changes pixels already re-enters the preset publisher. That recomputes the crop. Add a test. Do not add a second crop path if the publisher already runs.
- `replace: false` creates a new file, which gets its own crop.
- Dedup `share` reuses a content version only when name, `recipe_id`, and `recipe_version` match. A config change (set, trim, chain, algorithm version) is a different `recipe_id`, so reprocess writes new twins.
- `reprocessFile(fileId, { smartCropOnly: true })` and bulk reprocess with the same flag encode only the twins. `placeholdersOnly: true` together with `smartCropOnly: true` is `INVALID_CONFIG`.
- CLI `filevora smart-crop backfill [--tenant <id>] [--dry-run] [--limit <n>]`. Chunked by file id, resumable, idempotent when the current recipe is already ready. `--dry-run` counts and writes nothing. Source bytes: the largest ready non-smart raster version whose long side is at least the largest configured counterpart max, or at least 90% of the original long side when the original dimensions are known. Otherwise the original. If the original is missing, use the best remaining raster and record `source: version` on the crop metadata only as an internal field if it fits without breaking the public `crop` shape. Prefer not to add a public field: the bytes still match the box algorithm on the image that was read, and the normalized box is relative to that image. Document that backfill crops the HD stand-in when the stand-in is large enough, so it does not pull a multi-hundred-megapixel original.
- Archives already select versions by name. Add a test that `HD-smart` can be chosen. Change the archive allowlist only if one exists.
- Usage: no code change if version bytes are already outside quota. Confirm with a test or a doc sentence backed by the existing quota path.

## Telemetry

Follow `filevora.processing.placeholder` in `telemetry/catalog.ts` and `telemetry/index.ts`.

- Add processing step `smart_crop`.
- Dedicated span `filevora.processing.smart_crop`, not the shared processing-step map (that map cannot carry a detector attribute). Attributes: `filevora.processing.step=smart_crop`, `filevora.outcome`, `filevora.smart_crop.detector`, `filevora.smart_crop.ratio`. No file id, tenant id, coordinates, or names.
- Metrics: histogram `filevora.smart_crop.duration` (seconds) and counter `filevora.smart_crop.count`. Attributes: `filevora.smart_crop.detector`, `filevora.outcome`. Detector values are the source union. Outcome uses the existing `filevora.outcome` values (`success`, `error`, `skipped`).
- Also record `filevora.processing.step.duration` with step `smart_crop`, same as placeholder, without the detector attribute on that shared metric.

## Description reuse

When `useDescriptions` is true and descriptions are already enabled, extend the existing description prompt so the same Gemini response may include a subject box `{ x, y, width, height }` normalized. Parse it. Do not add a request. If the crop job runs before that response is stored, use the local chain. Do not re-crop when the description arrives later. Document that `reprocessFile({ smartCropOnly: true })` is how a host applies a late box. A test asserts the Gemini client is not called an extra time.

## Benchmark

`pnpm bench:smart-crop` runs `node --experimental-strip-types packages/filevora/bench/smart-crop.ts`.

Committed set: `packages/filevora/test/fixtures/smart-crop/`. Generated PNGs (Sharp), about 24 images, long side 640, plus `labels.json`. Subjects are labeled rectangles or ellipses: portrait, group, product, landscape, small subject, text, portrait-on-wide. License: generated in-repo, not downloaded.

`labels.json`:

```json
{ "images": [{ "file": "portrait-wide.png", "subject": { "x": 0.4, "y": 0.1, "width": 0.2, "height": 0.35 }, "tags": ["portrait", "small-subject"] }] }
```

Subject boxes are normalized. `--dir <folder>` reads that folder's `labels.json` and does not require the files to live in git.

Report, per detector, per source orientation, per target ratio: subject retention (intersection / subject area), hit rate (retention ≥ 0.9), mean focus distance to the subject center as a fraction of the diagonal, and mean milliseconds. Write JSON next to an HTML contact sheet under `os.tmpdir()/filevora-smart-crop-<pid>/`. The HTML shows the original with the labeled box and each detector's crop.

CI test runs the committed set (it is small) and checks that the JSON and HTML exist. It does not assert a minimum hit rate.

Step 08 writes the numbers into `docs/benchmarks/smart-crop.md` and ADR 0044 from a real run. Do not invent numbers. Do not change the default chain if `attention` wins by more than 5 hit-rate points. Report that and leave `smartcrop,attention` in place.

## Docs and manifest (step 08)

- `docs/smart-crop.md` and `docs/agents/smart-crop.md` covering every section in the brief: enablement, both sets, the generated ratio table, the tie rule, `minTrim`, sizes and formats, detectors, manual focus, `object-position` from `focus`, storage, backfill, reprocess, benchmark, limitations.
- Skill row in `skills/filevora/SKILL.md`: need "auto-crop / focal point / square or vertical thumbnails" → `FILEVORA_SMART_CROP_ENABLED` and the `-smart` versions. Stop conditions: do not turn on `useDescriptions` unless descriptions are already on and the user agrees; do not promise perfect detection; point at the benchmark.
- README feature list, `llms.txt`, `llms-full.txt`, `docs/presets.md`, `docs/descriptions.md`, `docs/licenses.md`, `docs/configuration.md`, `docs/stability.md`.
- Reference, OpenAPI, and JSON schemas via `pnpm manifest` after the public types exist. Edit `scripts/build-schemas.ts` where the file and version schemas are built. Do not hand-edit generated JSON.
- `docs/agents/capabilities.hand.json`: `"smartCrop": "tested"` plus a one-paragraph note. Allowlist the id in `packages/filevora/test/foundations.test.ts`.
- `filevora.integration.json`: capability `smart_crop`. Map it in `CAPABILITY_FEATURES` inside `packages/filevora/test/feature-docs.test.ts` to `['smartCrop']`. No extra binary in `capability_requirements` (`smartcrop` ships in the package; Sharp is already required for image processing). `pnpm build` copies the integration file into `packages/filevora/`.
- Recipe `docs/recipes/smart-crop-e2e/run.ts`, registered in `scripts/recipes.ts` and in `filevora.integration.json` recipes. It enables smart crop, uploads a 4:3, a 3:4, and a 16:9 image, and prints the chosen ratios and crop boxes for both ratio sets. Follow `docs/recipes/placeholders-e2e/run.ts`.
- ADR 0044 starts in step 01 (decisions). Step 08 fills the benchmark numbers and the thirds-bias / low-score decision.

## Tests

Names: `smart-crop-ratio.test.ts`, `smart-crop-box.test.ts`, `smart-crop-detectors.test.ts`, `smart-crop-versions.test.ts`, `smart-crop-lifecycle.test.ts`, plus the benchmark test. Cover the 15 groups in the brief. Group 14 is the focus column migration. Group 15 is the existing doc-honesty tests (`config-surface`, routes, CLI help, feature-docs, foundations).

## Step split

Nine steps, one commit each. A later step can assume the earlier step's tests pass. None of them turn the flag on by default. The split follows the brief's commit order, with two adjustments:

- ADR 0044 is created in step 01, not step 08, so the algorithm does not drift. Step 08 only fills measured results.
- Public `crop` / `focus` fields are step 05. Step 04 already stores `metadata_json`, so step 05 is a projection and config pass, not a second encoder.

| Step | Plan file | Leaves the tree like this |
| --- | --- | --- |
| 01 | `filevora-1.13-smart-crop-step-01-ratio-box.plan.md` | Pure functions and ADR. No pipeline change. |
| 02 | `filevora-1.13-smart-crop-step-02-detectors.plan.md` | Detectors callable from tests. Not used by `publishImages`. |
| 03 | `filevora-1.13-smart-crop-step-03-benchmark.plan.md` | `pnpm bench:smart-crop` works. Still not in the pipeline. |
| 04 | `filevora-1.13-smart-crop-step-04-versions.plan.md` | Publishers accept an options bag defaulting to off. |
| 05 | `filevora-1.13-smart-crop-step-05-config-metadata.plan.md` | Env, doctor, `FileRecord.focus`, `FileVersionInfo.crop`, migration. |
| 06 | `filevora-1.13-smart-crop-step-06-host-descriptions.plan.md` | Host function and description box. Faces deferred. |
| 07 | `filevora-1.13-smart-crop-step-07-lifecycle.plan.md` | `setFocus`, reprocess, backfill, dedup, bulk, archives, telemetry. |
| 08 | `filevora-1.13-smart-crop-step-08-docs-manifest.plan.md` | Docs, skill, manifest, recipe, benchmark write-up. |
| 09 | `filevora-1.13-smart-crop-step-09-changelog.plan.md` | `## Unreleased` only. No version bump. |

## Release note for the parent agent

The feature brief says not to run `pnpm release`. The maintainer's request for this session overrides that: after step 09, push `master` and run `pnpm release minor` so the published version is 1.13.0. Step agents must not release, push, or bump the version.
