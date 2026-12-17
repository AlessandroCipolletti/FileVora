# Feature: Automatic smart-crop versions for images (target release: Filevora 1.10.0)

You are working in the Filevora repository (`https://github.com/AlessandroCipolletti/Filevora`). Filevora is a stable 1.x library: a headless TypeScript SDK for the file lifecycle (resumable upload, S3 storage, BullMQ processing, signed delivery, descriptions, semantic search). It is in production inside Boostrad, which uses the `media-library` preset.

This feature ships in **Filevora 1.10.0**, a minor release. It builds on 1.1.0–1.9.0:

- trash
- usage
- jobs and events
- HLS
- telemetry
- MCP
- dedup
- bulk and archives
- placeholders

If any of these is missing from the branch you start from, stop and tell the maintainer.

Everything must be additive and backward compatible under `docs/stability.md`.

## Goal

When enabled with an environment variable, every **image** gets **two extra versions** that contain only the most interesting part of the picture, automatically, with no user input:

- a smart-cropped **HD** version, and
- a smart-cropped **SD** version,

each with the **same maximum size, format, and encoding settings as its non-cropped counterpart**, cropped to the **standard aspect ratio closest to the original**, chosen from a configurable **ratio set**:

- **`16:9` set** (default): **16:9**, **9:16**, or **1:1**;
- **`4:3` set**: **4:3**, **3:4**, or **1:1**.

The square ratio is always part of both sets. The set is chosen with `FILEVORA_SMART_CROP_RATIO_SET`.

The crop must be meaningful **even when the original is already exactly one of the ratios in the active set**. In that case the crop zooms in on the interesting region instead of doing nothing.

The default focus detector is **smartcrop.js**, which was rated better than Sharp's `attention` strategy in a public, informal comparison. `attention` stays as the automatic fallback. The benchmark in §6 must confirm the choice on real data.

Constraints:
- **no paid external calls** by default;
- everything runs locally inside the worker;
- quality must be measurable, not assumed.

**Out of scope** for this release (separate work):
- watermarking
- animated GIF → MP4/WebP conversion
- video smart crop
- manual crop UIs

Manual focus *overrides* through the API are in scope (see below), because they are cheap and make the automatic result correctable.

## Read first

- `docs/stability.md`, `adr/0029-safe-defaults-1.0.md`, and the 1.3.0 (jobs, reprocess), 1.7.0 (content-level versions), 1.8.0 (bulk reprocess), and 1.9.0 (placeholders) ADRs.
- `packages/filevora/src/presets/catalog.ts`. The relevant presets as of 1.5.0:
  - **`media-library`**: `HD` (long side ≤ 5000 px), `STD` (≤ 2500 px), and `SD` (≤ 640 px);
  - **`web-optimized`**: `thumbnail` (480), `optimized` (1280), and `hd` (1920).
- `packages/filevora/src/processors/media-library.ts`:
  - the image ladder constants `IMAGE_HD = 5000`, `IMAGE_STD = 2500`, `IMAGE_SD = 640`;
  - the formats: **HD is PNG**, STD and SD are **WebP quality 90**;
  - the `fit()` sizing (long side, never enlarge);
  - `.rotate()` for EXIF orientation;
  - `limitInputPixels`;
  - how version rows are inserted (`variants`, with width and height).
- `packages/filevora/src/processors/image.ts`: `publishImagePreset` for `web-optimized`, `pngFromHeic`, `loadSharp` (Sharp is optional), and the EXIF policy (`FILEVORA_EXIF_STRIP`).
- `packages/filevora/src/transform/*`: the `image.crop` and `image.resize` operations and `assertRecipe`.
- Sharp's `resize({ fit: 'cover', position: sharp.strategy.attention })`, and the `attentionX` / `attentionY` values it reports in the output info. Read the libvips `smartcrop` implementation, and **check sharp issue #3675**, which reports wrong `attention_x`/`attention_y` values in some resize cases. Your implementation must not depend on that bug: test the coordinates.

## Background: what Sharp can and cannot do

- `position: attention` picks which part of an image to keep when resizing **to a different aspect ratio** with `fit: 'cover'`. libvips scores regions by luminance frequency, saturation, and skin tones, and centers the crop on the point of maximum interest.
- If the target aspect ratio equals the source's, `cover` only scales: **nothing is cropped**. So Sharp alone cannot produce the "zoom on the interesting part" this feature needs when the original is already 16:9, 9:16, or 1:1.
- Sharp does not return a bounding box of the subject. It returns at most the interest point (`attentionX`, `attentionY`).
- Public evidence on its quality:
  - it beats `entropy` on a salient-object benchmark (lovell/sharp#295);
  - it is often rated "good" in informal comparisons (humanmade/tachyon#54);
  - but it misses the subject on hard cases, for example portrait photos forced into a wide ratio, small subjects, or busy backgrounds (captain-coaster#398).

  Design for that: keep the crop conservative, make the detector pluggable, and measure.

## Design decisions (record them in an ADR; deviate only with a written reason)

### 1. Choosing the target ratio

- **Ratio sets.** `FILEVORA_SMART_CROP_RATIO_SET` selects one of two fixed sets. The square is always included, and there is no free-form ratio list: two well-defined sets keep the version semantics predictable.

  | Value | Landscape | Portrait | Square |
  | --- | --- | --- | --- |
  | `16:9` (default) | 16:9 | 9:16 | 1:1 |
  | `4:3` | 4:3 | 3:4 | 1:1 |

  Any other value fails config validation with `INVALID_CONFIG` and a hint listing the two valid values.
- **Distance:** within the active set, choose the ratio closest to the source in **log space**, `|ln(sourceRatio) − ln(targetRatio)|`, where the ratio is width / height **after EXIF orientation**. Log space treats wide and tall symmetrically.
- **Ties preserve orientation (a required rule, not a preference):**
  - a landscape source never gets a portrait target, and a portrait source never gets a landscape target;
  - when a landscape source is equally close to the square and to the landscape ratio, it gets the **landscape** ratio, and likewise for portrait;
  - concretely, in the `16:9` set, **4:3 → 16:9** and **3:4 → 9:16** (in log space 4:3 is exactly halfway between 1:1 and 16:9, so this rule decides it);
  - in the `4:3` set, the halfway point is about 1.155:1 (√(4/3)), which also goes to 4:3, and its portrait form to 3:4;
  - a source that is exactly square always gets 1:1.

  Use a small epsilon for the equality test, so floating-point noise or a few pixels of difference never flips a decision.
- **Document both sets** with a table of common camera ratios (1:1, 5:4, 4:3, 3:2, 16:10, 16:9, 2:1, 21:9, and their portrait forms) and the target ratio each one gets in each set. Generate the table from the same function the code uses, so the docs cannot drift.
- **Recipe identity:** the ratio set is part of the smart versions' recipe identity (see §4). Switching the set produces new recipes, and the backfill/reprocess can regenerate the twins. The version names (`HD-smart`, `SD-smart`) do not change with the set. The `crop.ratio` metadata on each version tells which ratio was used.

### 2. Computing the crop box (one algorithm for both cases)

Let `S` be the source (oriented) and `R` the chosen target ratio.

1. **The largest box of ratio `R`** that fits inside `S` is `Bmax`.
2. **The area-trim rule** guarantees a real crop even when `S` already has ratio `R`:
   - `minTrim` (`FILEVORA_SMART_CROP_MIN_TRIM`, default `0.25`, range 0–0.6) is the minimum fraction of the source area the smart crop must remove;
   - if `Bmax` already removes at least `minTrim` of the area (because the ratio change trims enough), use `Bmax`;
   - otherwise shrink the box, keeping ratio `R`, until it removes exactly `minTrim` of the area (zoom in);
   - so an original that is already 16:9 gets a 16:9 crop covering 75% of its area, centered on the interest.
3. **Never shrink below what the output needs:**
   - **HD:** if the zoomed box would be smaller than the counterpart's target size, it is fine to output smaller than the counterpart's maximum (we never upscale). Record the real width and height.
   - **SD:** if the box is smaller than the SD size (640 long side for `media-library`), reduce the zoom so the SD crop still reaches its counterpart's size when the source allows it.
   - Document this precedence: no upscale first, then reaching the SD size, then `minTrim`.
4. **Position:**
   - with a **box-based** detector (the default `smartcrop`), the detector chooses the position of the box of the size computed above (see §3);
   - with a **point-based** detector (`attention`, `entropy`, manual focus), center the box on the focus point.

   Clamp the box inside the image in both cases. For point-based detectors, apply a small rule-of-thirds bias only if the benchmark (§6) shows it helps. Otherwise keep pure centering.
5. **Same box for HD and SD:** compute one crop box in source coordinates and derive both versions from it. Then SD is exactly a downscale of HD's framing, which matters for responsive `srcset` use.
6. **Tiny images:** if the source is too small for a meaningful crop (for example the short side is under 64 px), skip the smart versions, and record why.

### 3. Finding the focus point: pluggable local detectors, no paid calls

Define an internal interface `FocusDetector`: `(image) → { x, y, confidence?, box? }`, with normalized coordinates on the oriented image. Run the detection **once per file** on an analysis copy (for example long side 512 px, shrink-on-load, oriented), and scale the result back.

Built-in detectors:

- **`smartcrop`** (the **default**): [smartcrop.js](https://github.com/jwagner/smartcrop.js) (MIT, pure JavaScript, no native code). It scores edges, skin tones, and saturation, and adds a rule-of-thirds composition term. In a public informal comparison it was rated better than Sharp's `attention` (humanmade/tachyon#54), which is why it is the default.
  - **Dependency:** since it is the default, it cannot be an optional peer that is usually missing. Add `smartcrop` as a **regular runtime dependency**, or vendor its source with the license notice. Both are acceptable because it is small, pure JS, and dependency-free. Record the choice in the ADR, and confirm it adds no native build step and no transitive dependencies.
  - **Input:** run it on the raw RGBA pixels of the oriented analysis image (Sharp provides them with `.raw()`), through a small image adapter. Do not use a canvas.
  - **Use its box, not only a point.** smartcrop.js searches crop *positions* for a requested crop size. Ask it for exactly the box computed in §2, scaled to the analysis image, with `minScale: 1` so it does not change the size, and use the position it returns (`topCrop`). This uses its composition scoring instead of only centering on a point. Report the box center as the focus point.
  - **Determinism:** the same input gives the same crop. Test it.
- **`attention`** (the fallback): libvips attention through Sharp. Read the interest point reliably: verify `attentionX`/`attentionY` against a synthetic fixture (a bright object at a known position on a flat background) at several analysis sizes, because of sharp#3675. If the reported point is unreliable in some cases, compute the point another way, for example call libvips smartcrop on the analysis image with a box much smaller than the image and take the box center. Document what you chose.
- **`entropy`:** libvips entropy, through the same mechanism. Mostly a benchmark baseline.
- **`faces`** (optional, off by default): a small local face detector, for example a compact ONNX face model through `onnxruntime-node`, as an optional peer. When faces are found, the focus is the weighted center of the face boxes, and the crop should keep all faces when possible. Implement it only if you can keep it optional, lazily loaded, with no network download at install or run time (the model file is provided by the host or vendored with a compatible license), and covered by tests. Otherwise define the interface, document how a host can plug its own detector, and defer the built-in one in the ADR.
- **Host-provided detector:** allow `smartCrop.detector` in `createFiles` options to be a function implementing `FocusDetector`. This lets hosts bring their own model without Filevora depending on it.
- **`descriptions`** (optional, **off** by default, and the only non-local source): if the host has **already enabled Gemini descriptions** (which are already paid and already send the image), the description prompt may also ask for the main subject's bounding box, and the crop can use it. There is no extra call: it is part of the existing request. Enable it only with `FILEVORA_SMART_CROP_USE_DESCRIPTIONS=true`. If the description is not ready when the crop runs, use the local detector, and optionally re-crop when the description arrives (document the choice). Never make a separate paid call for cropping.

**Chain and fallback.** `FILEVORA_SMART_CROP_DETECTOR` is an ordered list. The default is **`smartcrop,attention`**; other examples are `faces,smartcrop,attention` or `attention`. The first detector that returns a confident result wins, and `attention` is always the final fallback, for example if smartcrop throws on an unusual input. Record which detector produced the focus.

The **box-based** detectors (`smartcrop`, and `faces` or host detectors when they return boxes) place the crop box themselves. The **point-based** detectors (`attention`, `entropy`) give a focus point, and the box is centered on it as described in §2.

**Manual override** (cheap, additive, correctable): `files.setFocus(fileId, { x, y } | null, ctx)` / `PUT /files/:fileId/focus` stores a manual focus. It is the top priority for that file, and it re-queues only the smart versions. `null` clears it. Authorize it as `file.focus` (or reuse the attrs operation if that fits the naming rules better; record the choice).

### 4. The new versions

- **Enabling:** `FILEVORA_SMART_CROP_ENABLED` (default `false`). When `false`, nothing changes anywhere, and the processing is byte-identical to 1.9.
- **Which counterparts:** `FILEVORA_SMART_CROP_VERSIONS` defines which existing versions get a smart twin. Defaults:
  - `media-library`: `HD,SD`
  - `web-optimized`: `hd,thumbnail`

  The setting is a per-preset map in the options object, with a simple env form. Presets that are not listed get no smart versions.
- **Names:** the counterpart name plus a fixed suffix: **`HD-smart`** and **`SD-smart`** for `media-library`, `hd-smart` and `thumbnail-smart` for `web-optimized`. Check that these names cannot collide with existing or custom version names, and that `-` is allowed in version names and storage keys. Otherwise choose another separator and document it. Version names are public API after release, so choose carefully.
- **Same settings as the counterpart:**
  - the same maximum long side (5000 / 640 for `media-library`; 1920 / 480 for `web-optimized`), never enlarged;
  - the same format and quality (HD PNG, SD WebP q90 for `media-library`, and whatever `web-optimized` uses);
  - the same EXIF policy, color handling, and metadata stripping.

  Implement it by **reusing the counterpart's encoding code path** with an `extract` step first, not by copying settings, so future changes to the counterpart apply to the twin automatically.
- **Recipe identity:** the smart versions get their own `recipe_id`/`recipe_version`, which include the crop parameters (ratio set, `minTrim`, detector chain, focus source, algorithm version). So:
  - 1.7.0 dedup reuses them only when everything matches;
  - changing the config produces new recipes;
  - reprocess can tell which are stale.
- **Metadata on each smart version** (additive, on `FileVersionInfo`):

  ```json
  "crop": {
    "v": 1,
    "ratio": "16:9",
    "box": { "x": 0.08, "y": 0.11, "width": 0.84, "height": 0.75 },
    "focus": { "x": 0.52, "y": 0.43, "source": "attention" },
    "trimmedArea": 0.25
  }
  ```

  The box is normalized to the oriented source, so a frontend can also use the focus point for CSS `object-position` on the non-cropped versions.
- **File-level focus** (additive `FileRecord.focus?: { x, y, source }`): computed even when the smart versions are disabled? Decide. Computing it costs a little CPU on every image. Prefer computing it only when smart crop is enabled or a manual focus is set, and document it.
- **Images only.** Skip video, audio, PDF, and text files. Animated GIF/WebP: crop the first frame only if the counterpart pipeline already flattens animations to a still. Otherwise skip, and document it. HEIC goes through the existing conversion. Very large images respect `FILEVORA_IMAGE_MAX_PIXELS`.
- **Failure isolation:** a detector or crop failure must not fail the file or the counterpart versions. The smart versions are marked failed (or skipped with a reason), and the 1.3.0 jobs show it. `reprocessFile` can retry them.

### 5. Processing and lifecycle integration

- Run the focus detection once per file, inside the image processing job, after orientation and before encoding the smart versions. Reuse the decoded image or analysis copy where the pipeline allows it, to avoid decoding the original twice.
- **1.9.0 placeholders:** no change. The placeholder still describes the full image. Optionally reuse the same analysis copy.
- **1.7.0 dedup:** the focus and smart versions are content-level, and reused for identical content with the same recipe. A manual focus is **per file**: it overrides the shared focus for that file only, and produces file-specific smart versions (copy-on-write).
- **Transform:**
  - `replace: true` with an operation that changes the image (crop, resize) recomputes the focus and the smart versions;
  - a new file from `replace: false` gets its own.
- **Reprocess (1.3.0) and bulk (1.8.0):** `reprocessFile(fileId, { smartCropOnly: true })` and bulk `reprocess` with the same flag. A **backfill** CLI `filevora smart-crop backfill [--tenant] [--dry-run] [--limit]` adds smart versions to existing images, as a chunked, resumable job. It reads the existing **HD** (or the largest existing version) instead of the original when that preserves enough resolution. Otherwise it reads the original.
- **Archives (1.8.0):** smart versions are selectable by name, like any version.
- **Usage (1.2.0):** smart versions count as version bytes, not quota. Document the extra storage (roughly +60–80% of the HD+SD bytes).
- **Telemetry (1.5.0):** a step span `smart_crop` (detector, ratio, outcome, duration); metrics `filevora.smart_crop.duration` and `filevora.smart_crop.count` by detector and outcome. No coordinates, file names, or ids on metrics.
- **MCP (1.6.0):** `get_file` may include the `focus` and the smart version names. `PUT focus` is in the `write` scope, if exposed at all.

### 6. Measuring quality (mandatory)

"Good enough" must be measured, not assumed. Build an evaluation harness:

- **`pnpm bench:smart-crop`** runs every available detector on a labeled image set and reports:
  - **subject retention**: the share of the labeled subject box inside the crop
  - **hit rate**: crop contains at least 90% of the subject box
  - **mean focus distance** to the subject center
  - **time per image**
  
  It reports by detector, by source orientation, and by target ratio.
- **Dataset:**
  - commit a **small, license-clean** labeled set (generated or CC0 images with hand-labeled subject boxes in a JSON file, about 30–60 images covering portraits, groups, products, landscapes, small subjects, text and graphics, and portrait → wide cases);
  - support `--dir <folder>` with a `labels.json`, so the maintainer can run the benchmark on **real Boostrad images** locally without committing them.
- **Visual report:** an HTML contact sheet (original with the labeled box, then each detector's crop side by side), written to a temp folder, for quick human review.
- **Confirming the default:** the maintainer chose `smartcrop,attention` as the default chain. Use the benchmark to **confirm** it on both ratio sets, and to decide whether point-based detectors get a rule-of-thirds bias. Record the numbers in `docs/benchmarks/smart-crop.md` and in the ADR.
  - **Do not change the default on your own.** If the benchmark shows `attention` beating `smartcrop` clearly (for example by more than 5 points of hit rate on the committed set), keep `smartcrop` as the default, report the numbers prominently in the final report, and let the maintainer decide.
  - **Hard cases:** if the hit rate is poor on the hardest cases (portrait photos with a small subject), consider handling them more conservatively, for example lowering `minTrim` when the detector's score is low. Document what you did.

## Configuration (additive, `FILEVORA_*` naming)

| Option | Env var | Default | Notes |
| --- | --- | --- | --- |
| `smartCrop.enabled` | `FILEVORA_SMART_CROP_ENABLED` | `false` | Master switch. `false` = byte-identical to 1.9 |
| `smartCrop.ratioSet` | `FILEVORA_SMART_CROP_RATIO_SET` | `16:9` | `16:9` → {16:9, 9:16, 1:1}; `4:3` → {4:3, 3:4, 1:1}. Square is always included |
| `smartCrop.minTrim` | `FILEVORA_SMART_CROP_MIN_TRIM` | `0.25` | Minimum area removed; enables zoom when the ratio already matches |
| `smartCrop.detector` | `FILEVORA_SMART_CROP_DETECTOR` | `smartcrop,attention` | Ordered chain; `attention` is always the final fallback; also accepts a host function |
| `smartCrop.versions` | `FILEVORA_SMART_CROP_VERSIONS` | `HD,SD` (media-library), `hd,thumbnail` (web-optimized) | Which counterparts get a `-smart` twin |
| `smartCrop.useDescriptions` | `FILEVORA_SMART_CROP_USE_DESCRIPTIONS` | `false` | Reuse the subject box from already-enabled Gemini descriptions. No extra call |

Update the Zod schema (validate the ratio syntax, range, and unknown detectors), the env mapping, `schemas/config.schema.json`, `docs/configuration.md`, `.env.example`, the init templates, and the safe-defaults table in `docs/stability.md`.

`filevora doctor` reports:
- whether smart crop is enabled, with the ratio set, `minTrim`, and the detector chain
- whether each optional detector's peer dependency or model is available
- a warning when a configured detector is unavailable
- the number of images missing smart versions, so operators know to run the backfill

## Documentation

- **`docs/smart-crop.md`**, covering:
  - what the feature does, and how to enable it
  - the two ratio sets, how to choose between them, the common-ratios table for each set, and the orientation-preserving tie rule (4:3 → 16:9, 3:4 → 9:16 in the `16:9` set)
  - the zoom rule (`minTrim`) when the original already matches
  - HD and SD sizes and formats (same as counterparts; never upscaled)
  - detectors: the default `smartcrop` and why it was chosen, the `attention` fallback and where it fails, the optional `faces` detector, host detectors, and description reuse (the only non-local source, off by default)
  - the manual focus override
  - version names and crop metadata (with an `object-position` example)
  - storage cost
  - backfill and reprocess
  - benchmark results and how to run the benchmark on your own images
  - limitations
- **`docs/agents/smart-crop.md`**: the short agent version.
- **Skill:** add a need → feature row: "auto-crop / focal point / square or vertical thumbnails" → `FILEVORA_SMART_CROP_ENABLED` + `-smart` versions. Add stop conditions:
  - never enable `useDescriptions` unless descriptions are already enabled and the user agrees;
  - never promise perfect subject detection; point to the benchmark.
- **Other docs:**
  - README feature list
  - `llms.txt` and `llms-full.txt`
  - `docs/presets.md` (the smart twins of `media-library` and `web-optimized`)
  - `docs/descriptions.md` (subject-box reuse)
  - `docs/licenses.md` (smartcrop.js and any model)
  - `docs/reference/*`, OpenAPI, and the JSON schemas (`crop` on versions, `focus` on files, the focus route)
- **Manifest:**
  - add `smartCrop` with status `tested`, or `experimental` if the benchmark shows that quality still needs production validation (justify the choice)
  - add `smart_crop` to `filevora.integration.json` and to the mapping
  - regenerate with `pnpm manifest`
- **ADR** (next free number), covering:
  - ratio selection and tie-breaking
  - the crop-box algorithm and the `minTrim` zoom
  - size precedence
  - one box for HD and SD
  - the detector interface and chain
  - why no paid calls (and the description-reuse exception)
  - manual override
  - naming
  - recipe identity
  - interplay with dedup, transform, and placeholders
  - benchmark method and results
  - rejected alternatives: Sharp `cover` alone (no zoom), a separate paid vision API, cropping per version independently, computing focus for every image when the feature is disabled
- **`CHANGELOG.md`, `Unreleased` (to be released as 1.10.0):**
  - Added: smart-crop versions (opt-in), focus metadata, manual focus, detector interface, benchmark, backfill
  - Changed: none

## Tests

Name files by topic (`smart-crop-ratio.test.ts`, `smart-crop-box.test.ts`, `smart-crop-detectors.test.ts`, `smart-crop-versions.test.ts`, `smart-crop-lifecycle.test.ts`, …). Cover at least:

1. **Ratio selection, for both sets:**
   - a table test over common ratios and their portrait forms, for both the `16:9` and the `4:3` set;
   - in the `16:9` set, **4:3 → 16:9** and **3:4 → 9:16**;
   - in the `4:3` set, 4:3 and 3:4 sources are zoomed (they already match), and 16:9 → 4:3;
   - a landscape source never gets a portrait ratio, and vice versa;
   - a square source always gets 1:1;
   - values a few pixels off an exact tie still follow the orientation rule;
   - EXIF-rotated inputs use the oriented ratio;
   - an invalid `FILEVORA_SMART_CROP_RATIO_SET` fails config validation;
   - switching the set changes the recipe identity, so reprocess regenerates the twins.
2. **Crop box:**
   - a ratio change that already trims ≥ `minTrim` uses `Bmax`;
   - an original already at 16:9, 9:16, or 1:1 is zoomed to remove exactly `minTrim`;
   - the box is centered on the focus and clamped at the edges (focus in a corner);
   - the size precedence holds (no upscale, SD size reached when possible);
   - tiny images are skipped.
3. **Same framing:** the `SD-smart` pixels equal a downscale of the `HD-smart` framing (compare the crop boxes and a perceptual check).
4. **Counterpart parity:**
   - `HD-smart` has the same format (PNG), maximum long side, and encoding settings as `HD`;
   - `SD-smart` matches `SD` (WebP q90, ≤ 640);
   - the same holds for the `web-optimized` twins;
   - changing the counterpart's encoder settings in a test changes the twin too (shared code path).
5. **Detectors:**
   - `smartcrop` is the default, is called with the exact box size (`minScale: 1`), returns deterministic boxes, adds no native dependency, and falls back to `attention` when it throws;
   - `attention` returns the known point on synthetic fixtures at several analysis sizes (regression for sharp#3675);
   - `faces` (if implemented) loads lazily and fail at doctor/config time when missing;
   - the chain falls back to `attention`;
   - a host detector is used when provided.
6. **Description reuse:** used only when both flags are on and a box exists; otherwise the local detector runs. No additional Gemini request is ever made (assert the request count).
7. **Manual focus:** `setFocus` overrides the automatic focus and re-queues only the smart versions; `null` clears it; authorization is enforced; with dedup, the override is file-specific (copy-on-write).
8. **Disabled:** with `FILEVORA_SMART_CROP_ENABLED=false`, the processing output (versions, bytes, recipes) is identical to 1.9. Regression on a fixture set.
9. **Failure isolation:** a throwing detector leaves the counterpart versions ready and the smart versions failed or skipped, with a reason. Reprocess retries them.
10. **Lifecycle:**
    - `transform` with `replace: true` and a crop recomputes;
    - dedup reuses the smart versions for identical content and config, and recomputes when the config changes (new recipe);
    - backfill adds the twins from the existing HD, is resumable and idempotent, and `--dry-run` counts;
    - bulk `reprocess` with `smartCropOnly` works;
    - archives can select the `-smart` versions.
11. **Metadata:** `crop` on versions and `focus` on the file validate against the JSON schemas, and appear in `get`, `list`, the progress terminal event, and webhook bodies (additively).
12. **Telemetry:** spans and metrics are present, with no coordinates or ids on metrics.
13. **Benchmark harness:** runs on the committed set in CI (fast mode), produces the metrics JSON and the HTML report, and `--dir` works with a temporary labeled folder.
14. **Upgrade:** a 1.9.x database migrates additively, and rerunning migrate is a no-op.
15. The doc-honesty tests pass with every new env var, route, CLI command, version name, schema field, and capability.

## Ground rules

- Additive only. With the feature disabled, behavior is byte-identical to 1.9.
- No paid external calls. The only non-local source is the reuse of an already-enabled description request, off by default.
- The only new required runtime dependency allowed is `smartcrop` (pure JS, MIT, no transitive dependencies), or its vendored source. Any other detector is a lazily loaded optional peer, with no network downloads.
- Never publish. Never run `pnpm release`. Do not change the package version. The maintainer releases 1.10.0.
- Edit `capabilities.hand.json` and regenerate. Never edit generated files by hand.
- `pnpm run ci`, `pnpm test` (with `REDIS_URL`), `pnpm test:docker`, and `pnpm run recipes` must pass. Add a recipe that enables smart crop, uploads a 4:3, a 3:4, and a 16:9 image, and prints the chosen ratios and crop boxes for both ratio sets.
- Commit in logical steps, in this order:
  1. ratio selection and the crop-box algorithm (pure functions, with table tests)
  2. the detector interface plus `smartcrop` (default, box-based), `attention`, and `entropy`, with determinism and coordinate tests
  3. the benchmark harness and the labeled set
  4. the smart versions in the `media-library` and `web-optimized` pipelines, sharing the counterpart encoders
  5. config, doctor, and metadata
  6. optional detectors (`faces`, if feasible), the host detector, description reuse
  7. manual focus, reprocess, backfill, and integration with dedup, transform, bulk, archives, and telemetry
  8. docs, manifest, skill, and benchmark results
  9. CHANGELOG

## Final report

At the end, report:

- what changed, per commit
- the ratio table actually produced for common camera ratios, for both sets
- the benchmark results per detector (hit rate, retention, time), and the default chain chosen because of them
- the measured CPU time and memory per image for the analysis and for the two extra versions
- the storage overhead measured on the fixture set
- every deviation from this prompt and why
- open questions for the maintainer, for example: should `minTrim` differ between HD and SD, and should smart crop default to on in 2.0?
