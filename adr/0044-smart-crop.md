# ADR 0044: Smart crop

Status: Accepted  
Date: 2026-12-16  
Related: [ADR 0032](0032-stability-policy.md), [ADR 0039](0039-content-dedup.md), [ADR 0040](0040-bulk-operations-and-zip-archives.md), [ADR 0041](0041-image-video-placeholders.md)

## Context

Image presets already publish fixed counterparts (`HD` / `SD` for media-library, `hd` / `thumbnail` for web-optimized). A host that wants a tighter frame still has to crop by hand. Sharp `cover` removes pixels only when the target ratio differs from the source, so an image that is already 16:9 is scaled and not reframed.

1.13.0 adds opt-in smart-crop twins of those counterparts. This ADR records the algorithm. The Benchmark section records the measured run. Centering stays, and `minTrim` stays `0.25`.

## Decision

### Opt-in

`FILEVORA_SMART_CROP_ENABLED` defaults to false. When it is off, image processing does not detect a focus, does not write a `-smart` version, and does not change counterpart bytes, recipe ids, or recipe versions. Counterparts stay byte-identical to 1.12.

### Ratio sets

`FILEVORA_SMART_CROP_RATIO_SET` is `16:9` (default) or `4:3`. Anything else is `INVALID_CONFIG`. The message lists the two valid values.

| Set | Landscape | Portrait | Square |
| --- | --- | --- | --- |
| `16:9` | 16:9 | 9:16 | 1:1 |
| `4:3` | 4:3 | 3:4 | 1:1 |

Ratio is oriented width / oriented height. Sharp orientations 5, 6, 7, and 8 swap the stored width and height before selection. Distance is `|ln(source) - ln(target)|`.

`|ln(width/height)|` below `1e-3` is square, and the only target is `1:1`. A landscape source never sees a portrait target. A portrait source never sees a landscape target. The square target stays available to landscape and portrait sources. Two distances within `1e-4` are a tie, and the target whose orientation matches the source wins. That is why, in the `16:9` set, 4:3 becomes 16:9 and 3:4 becomes 9:16. In the `4:3` set the halfway point is √(4/3) ≈ 1.1547, and that source becomes 4:3 (its portrait form becomes 3:4).

### Crop box

`Bmax` is the largest box of the target ratio that fits in the source. `minTrim` defaults to `0.25` and must be from 0 to 0.6 inclusive. If `Bmax` already removes at least `minTrim` of the source area, the box size is `Bmax`. Otherwise the box keeps the ratio and its area is `(1 - minTrim)` times the source area. An exact 16:9 source therefore keeps 75% of its area.

Size precedence:

1. Never upscale. The box never exceeds `Bmax`, and the encoder uses `withoutEnlargement: true`.
2. SD exception. HD and SD share one box. `SD-smart` and `thumbnail-smart` use that box when its long side is already at least the counterpart max (640 or 480). When the shared box is shorter, and a larger box of the same ratio still fits in `Bmax`, grow it until the long side equals that max. If even `Bmax` is shorter, keep `Bmax`. HD never grows to chase 5000 or 1920.
3. `minTrim` applies only when it does not violate 1 or 2.

A box detector places the already computed size. A point detector centers the box on the point. The box is clamped inside the image. Integer pixels use `Math.round`, then `x + width <= sourceWidth` and `y + height <= sourceHeight`. `trimmedArea` is `1 - boxArea / sourceArea` from that integer box.

A source whose short side is under 64 px after orientation is skipped: no smart row and no retry loop. The reason is `source-too-small`.

Point detectors do not apply a rule-of-thirds bias in the first implementation (`bias: 'none'`). `FocusDetection.confidence` is still returned. The default chain stays `smartcrop,attention`.

### Detectors

`FocusDetector` receives one oriented RGBA analysis image (long side 512) and the requested box size. It returns a point, an optional box, and a source, or null. Coordinates on that result are normalized to the oriented source, origin top-left.

`FILEVORA_SMART_CROP_DETECTOR` is an ordered chain, default `smartcrop,attention`. Known tokens are `smartcrop`, `attention`, `entropy`, `faces`, and `descriptions`. Any other token is `INVALID_CONFIG`. If `attention` is absent, it is appended. If the host listed it, their order is kept and a second copy is not appended. A `createFiles` option `smartCrop.detector` function runs first and is recorded as `host`. It is not an environment variable. The default worker is an on-demand child started from JSON config, so that function is dropped and the child keeps the string chain; an in-process worker receives the function. The first non-null result wins. A throw is a miss, and the chain continues.

`smartcrop` is the default box detector. `attention` is the fallback point detector. `entropy` is a benchmark baseline and is not in the default chain. No paid call is added. Description reuse is the only non-local source: it reads a subject box already stored on a Gemini description the host requested, and only when `FILEVORA_SMART_CROP_USE_DESCRIPTIONS=true`. It never calls Gemini. A description that lands after the image job has already cropped does not start another crop; the host runs `reprocessFile({ smartCropOnly: true })` after the box is stored. Built-in `faces` is a known token that returns null. An ONNX model would be a download or a vendored binary, which this release will not ship. Doctor warns that the host must pass `smartCrop.detector` when `faces` is listed and no host function is registered. Built-in faces are deferred because a model would be downloaded or vendored, and a host can pass `smartCrop.detector` instead.

`smartcrop` 2.0.5 is a direct dependency. The package is MIT, has no runtime dependencies, and has no native binding. The adapter calls `crop` with the analysis RGBA and `{ width, height, minScale: 1 }`, supplies its own pixel operations, and does not use a canvas.

`attention` returns the luminance centroid of the high-luminance region on the analysis image. Sharp `attentionX` / `attentionY` are not used: a square cover omits them, and on a raw buffer they stay in the resized image rather than the source (sharp#3675). `entropy` does not reuse that centroid. Libvips entropy leaves those coordinates at 0, and a cover crop only slides along one axis, so the offset cannot be mapped into source coordinates. The entropy point is the center of the window whose red, green, and blue histograms have the highest average Shannon entropy. A textured corner and a smooth bright disk therefore land on different points.

### Manual focus

Manual focus is per file. It is not a detector in the chain. When `focus_json.source` is `manual`, detection is skipped and the box is centered on that point. The source in metadata is `manual`. Storage is copy-on-write (`share: false`), so the object key is the file key and the shared automatic content version is not overwritten.

### Names and recipes

The twin name is `${counterpart}-smart`: `HD-smart`, `SD-smart`, `hd-smart`, and `thumbnail-smart`. Those names are public API and are not renamed after this release. Custom preset version names that end with `-smart` are `INVALID_CONFIG`. `STD` and `optimized` do not get twins unless the host lists them.

`recipe_version` is an integer column. Parameter identity lives in `recipe_id`, and the algorithm generation lives in `recipe_version`. Automatic ids are `smart-crop/v1/${ratioSet}/${minTrim}/${detectorChain}`. Manual focus appends `/m/${x}/${y}`. `SMART_CROP_RECIPE_VERSION` is 1.

### Dedup, transforms, and placeholders

Dedup shares a content version only when the version name, `recipe_id`, and `recipe_version` match ([ADR 0039](0039-content-dedup.md)). A change of set, trim, chain, or algorithm version is a different recipe id, so reprocess writes new twins. `replace: true` on a transform that changes pixels recomputes the crop because the preset publisher runs again. `replace: false` creates a new file, which gets its own crop.

Placeholders are unchanged and still describe the full frame ([ADR 0041](0041-image-video-placeholders.md)).

Smart versions count as version bytes in usage, not as quota. Quota stays the original.

A detector or crop failure does not fail the file and does not delete or replace ready counterparts. Archives can select a smart version by name ([ADR 0040](0040-bulk-operations-and-zip-archives.md)).

### Rejected

- Sharp `cover` alone. It does not zoom when the source ratio already matches the target.
- A separate vision API. The only non-local source is a box parsed from a description the host already requested, and that path is off by default.
- A different box per version as the normal path. HD and SD share one box unless the SD size exception grows it.
- Computing a focus for every image while the feature is off.

## Consequences

The ratio and crop-box functions follow this ADR. Later steps add detectors, the benchmark harness, publishers, configuration, manual focus, and docs. The flag stays off by default. The feature is not part of the 1.0 semver promise until it is marked tested ([ADR 0032](0032-stability-policy.md)).

## Benchmark

Measured on 2026-12-16 with `pnpm bench:smart-crop` on the committed fixtures (24 images, both ratio sets, `minTrim` 0.25, no SD grow). The default chain stays `smartcrop,attention`. Attention's hit rate is 1.000 and smartcrop's is 0.979, a gap of 2.1 hit-rate points. That is under 5 points, so the chain does not change. The full breakdown is in [docs/benchmarks/smart-crop.md](../docs/benchmarks/smart-crop.md).

| Detector | Hit rate | Retention | Mean focus distance | Mean ms |
| --- | ---: | ---: | ---: | ---: |
| smartcrop | 0.979 | 0.995 | 0.112 | 7.5 |
| attention | 1.000 | 0.998 | 0.087 | 4.6 |
| entropy | 1.000 | 0.999 | 0.103 | 7.9 |

Each detector row is 48 crops (24 images × two sets). Detector misses were 0. The only crop under the 0.9 hit line was smartcrop on `group-wide.png` in the `4:3` set (ratio `4:3`, retention 0.859).

Point detectors stay centered (`bias: none`). `box.ts` centers the box on the focus point and has no thirds argument. Adding one would change that placement. Attention and entropy are already at hit rate 1.000, so a thirds bias cannot gain more than 2 hit-rate points.

`minTrim` stays `0.25`. Small-subject samples and `portrait-on-wide.png` were hits for every detector on both sets, so a lower trim was not adopted. No low-score shrink was added.

Analysis of the same 24 images (`analyzeImage`, long side 512, after one warmup) averaged 3.96 ms. On `portrait-center.png` (360×640) the media-library encoder wrote HD 2353 bytes and SD 3192 bytes (5545 together) and the twins HD-smart 2030 and SD-smart 3068 (5098 together). Those sizes are that generated fixture, not a camera photo. See [docs/smart-crop.md](../docs/smart-crop.md#storage).
