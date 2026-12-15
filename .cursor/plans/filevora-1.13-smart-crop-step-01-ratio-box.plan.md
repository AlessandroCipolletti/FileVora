---
name: "Filevora 1.13 Smart crop — Step 01: ratio and crop box"
overview: "Pure ratio selection and crop-box math, table tests, and ADR 0044 without benchmark numbers. No pipeline, config, or dependency changes."
todos:
  - id: adr
    content: "Write adr/0044-smart-crop.md with the decisions and a benchmark section left for step 08"
    status: completed
  - id: ratio
    content: "chooseSmartRatio, commonSmartRatioTable, orientedSize"
    status: completed
  - id: box
    content: "smartCropBox with minTrim, clamp, and the SD size exception"
    status: completed
  - id: tests
    content: "smart-crop-ratio.test.ts and smart-crop-box.test.ts"
    status: completed
isProject: true
---

# Step 01 — Ratio selection and crop box

Master: `.cursor/plans/filevora-1.13-smart-crop.plan.md`. Follow that file's ratio table, epsilons, and box rules. Do not re-decide them.

This step does not add a dependency, an environment variable, a version row, or a call from `publishImages` / `publishImagePreset`.

## ADR 0044

Create `adr/0044-smart-crop.md`. Status Accepted. Date 2026-12-16. Related: ADR 0032, 0039, 0040, 0041.

Record the decisions from the master plan:

- Opt-in, default off, byte-identical counterparts when off.
- Two fixed ratio sets, log-space distance, orientation tie-break, the 4:3 and 3:4 examples.
- `Bmax`, `minTrim` zoom, size precedence, one shared box, SD grow exception.
- Detector interface and chain. `smartcrop` is the default. `attention` is the fallback. No paid call. Description reuse is the only non-local source and is off. Built-in `faces` is deferred.
- Manual focus is per file and copy-on-write.
- Names `${counterpart}-smart`. Recipe parameters live in `recipe_id` because `recipe_version` is an integer. `SMART_CROP_RECIPE_VERSION` is 1.
- Dedup, transform, and placeholders interplay from the master plan.
- Rejected: Sharp `cover` alone (no zoom when the ratio already matches), a separate vision API, a different box per version as the normal path, computing a focus for every image while the feature is off.

Add a `## Benchmark` heading whose body is exactly: `Results are filled in step 08 from pnpm bench:smart-crop. The default chain stays smartcrop,attention until the maintainer says otherwise.`

## Code

`packages/filevora/src/smart-crop/ratio.ts`

- Export `SMART_CROP_RATIO_SETS`, `SQUARE_LN_EPS`, `LOG_TIE_EPS`, `SmartCropRatioSet`, `SmartCropRatioId`.
- `chooseSmartRatio(width: number, height: number, set: SmartCropRatioSet): SmartCropRatioId`.
- `orientedSize(width, height, orientation: number | undefined): { width, height }`. Swap when orientation is 5, 6, 7, or 8.
- `COMMON_CAMERA_RATIOS` and `commonSmartRatioTable(set)` as the master plan lists them. The table is produced by calling `chooseSmartRatio`.

`packages/filevora/src/smart-crop/box.ts`

- `smartCropBox` as specified in the master plan. Inputs include normalized or pixel focus `{ x, y }` in source pixels (document the unit in the function comment: source pixels, top-left).
- Return integer pixel box `{ x, y, width, height }`, `trimmedArea`, and `grewForSd: boolean`.
- `normalizeBox(box, sourceWidth, sourceHeight)` for the public metadata shape.
- Short side under 64: return `{ skipped: 'source-too-small' }` instead of a box. Do not throw.

`packages/filevora/src/smart-crop/types.ts`

- The `SmartCropMetadata` and `FocusDetection` types from the master plan. No detector implementation in this step.

Export the public types from `packages/filevora/src/server/index.ts` only if that file already re-exports similar processing types. If it does not, leave them as deep imports for now and export them in step 05 with the rest of the public surface. Prefer not to widen the server entry in this step.

## Tests

`packages/filevora/test/smart-crop-ratio.test.ts`

- The full common-ratio table for both sets, asserted against `commonSmartRatioTable`.
- 4:3 → 16:9 and 3:4 → 9:16 in the `16:9` set.
- In the `4:3` set, a 4:3 source chooses 4:3 and a 16:9 source chooses 4:3.
- Landscape never receives a portrait id, and portrait never receives a landscape id. Square always receives `1:1`.
- A source a few pixels off 4000×3000 (try 4002×3000 and 3998×3000) still chooses 16:9 in the `16:9` set.
- `orientedSize` swaps a 3000×4000 image with orientation 6 into 4000×3000, and `chooseSmartRatio` then treats it as landscape.

`packages/filevora/test/smart-crop-box.test.ts`

- A wide source into 1:1 removes more than `minTrim` via `Bmax` and does not zoom further.
- A 1600×900 source (exact 16:9) with `minTrim` 0.25 has `trimmedArea` within 0.01 of 0.25.
- Focus in the top-left corner clamps the box to `x = 0`, `y = 0`.
- HD call (no `sdMaxLong`) does not grow the box to 5000.
- SD call with `sdMaxLong: 640` on a small source grows toward 640 when `Bmax` allows it, and does not exceed `Bmax` when the source is smaller than 640.
- Short side 32 returns `source-too-small`.

Run the two test files with Node's strip-types runner the same way `packages/filevora/package.json` `test` invokes `scripts/package-tests.ts`, or `node --experimental-strip-types --test` on those files if that is how a single file is run in this repo. Typecheck the new files. Do not run `pnpm release`. Do not commit.

## Done when

- The two test files pass.
- No import of `smart-crop` from `src/processors` or `src/client`.
- ADR 0044 exists and its benchmark section is the placeholder sentence.
