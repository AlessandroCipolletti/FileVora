# Smart crop

Opt-in twins of the image counterparts. Off by default (`FILEVORA_SMART_CROP_ENABLED` / `smartCrop.enabled`). When it is off, image processing does not detect a focus, does not write a `-smart` version, and does not change counterpart bytes.

Agent page: [docs/agents/smart-crop.md](agents/smart-crop.md). Measured numbers: [docs/benchmarks/smart-crop.md](benchmarks/smart-crop.md). Decision record: [ADR 0044](../adr/0044-smart-crop.md).

## Enable

Run `filevora migrate` before turning the flag on. It adds the focus column. Without that column, `setFocus` fails with `INVALID_CONFIG` and writes nothing.

```bash
FILEVORA_SMART_CROP_ENABLED=true
```

```ts
import { createFiles } from 'filevora/server';

const files = createFiles({
  smartCrop: { enabled: true },
});
```

| Env | Option | Default |
| --- | --- | --- |
| `FILEVORA_SMART_CROP_ENABLED` | `smartCrop.enabled` | `false` |
| `FILEVORA_SMART_CROP_RATIO_SET` | `smartCrop.ratioSet` | `16:9` |
| `FILEVORA_SMART_CROP_MIN_TRIM` | `smartCrop.minTrim` | `0.25` |
| `FILEVORA_SMART_CROP_DETECTOR` | `smartCrop.detector` | `smartcrop,attention` |
| `FILEVORA_SMART_CROP_VERSIONS` | `smartCrop.versions` | `media-library=HD,SD;web-optimized=hd,thumbnail` |
| `FILEVORA_SMART_CROP_USE_DESCRIPTIONS` | `smartCrop.useDescriptions` | `false` |

`FILEVORA_SMART_CROP_RATIO_SET` is `16:9` or `4:3`. Anything else is `INVALID_CONFIG`. `FILEVORA_SMART_CROP_MIN_TRIM` must be from 0 to 0.6. `filevora doctor` check `smart-crop` passes when the feature is off. When it is on, the check reports the ratio set, `minTrim`, and the chain, and it counts image assets that still lack a ready smart version. The fix text points at `filevora smart-crop backfill`.

## Ratio sets

Ratio is oriented width / oriented height. Sharp orientations 5, 6, 7, and 8 swap the stored width and height before the choice. Distance is `|ln(source) - ln(target)|`.

| Set | Landscape | Portrait | Square |
| --- | --- | --- | --- |
| `16:9` | 16:9 | 9:16 | 1:1 |
| `4:3` | 4:3 | 3:4 | 1:1 |

`|ln(width/height)|` below `1e-3` is square, and the only target is `1:1`. A landscape source never sees a portrait target. A portrait source never sees a landscape target. The square target stays available to both.

Two distances within `1e-4` are a tie, and the target whose orientation matches the source wins. Do not widen that epsilon. In the `16:9` set, 4:3 becomes 16:9 and 3:4 becomes 9:16. Exact 4000×3000 is 4:3 and chooses 16:9. 3998×3000 is outside the tie (the gap is about `1e-3`) and chooses `1:1`. In the `4:3` set the halfway point is √(4/3) ≈ 1.1547, and that source becomes 4:3 (its portrait form becomes 3:4).

## Common camera ratios

`commonSmartRatioTable` chooses these targets. `packages/filevora/test/smart-crop-ratio.test.ts` reads this table.

| Source | 16:9 set | 4:3 set |
| --- | --- | --- |
| 1:1 | 1:1 | 1:1 |
| 5:4 | 1:1 | 4:3 |
| 4:5 | 1:1 | 3:4 |
| 4:3 | 16:9 | 4:3 |
| 3:4 | 9:16 | 3:4 |
| 3:2 | 16:9 | 4:3 |
| 2:3 | 9:16 | 3:4 |
| 16:10 | 16:9 | 4:3 |
| 10:16 | 9:16 | 3:4 |
| 16:9 | 16:9 | 4:3 |
| 9:16 | 9:16 | 3:4 |
| 2:1 | 16:9 | 4:3 |
| 1:2 | 9:16 | 3:4 |
| 21:9 | 16:9 | 4:3 |
| 9:21 | 9:16 | 3:4 |

## minTrim

`minTrim` defaults to `0.25`. `Bmax` is the largest box of the target ratio that fits in the source. If `Bmax` already removes at least `minTrim` of the source area, the box size is `Bmax`. Otherwise the box keeps the ratio and its area is `(1 - minTrim)` times the source area. An exact 16:9 source therefore keeps 75% of its area: the crop still zooms when the source ratio already matches the target.

The box never exceeds `Bmax`, and the encoder uses `withoutEnlargement: true`. HD and SD share one box. `SD-smart` and `thumbnail-smart` use that box when its long side is already at least the counterpart max (640 or the thumbnail width). When the shared box is shorter, and a larger box of the same ratio still fits, the SD twin grows until the long side equals that max. HD never grows to chase 5000 or 1920.

A source whose short side is under 64 px after orientation is skipped. No smart row is written. The reason is `source-too-small`.

The benchmark left `minTrim` at 0.25. Small-subject images and `portrait-on-wide.png` were already hits, so a lower trim was not adopted. See [docs/benchmarks/smart-crop.md](benchmarks/smart-crop.md).

## Formats and max sizes

Each twin uses the counterpart's format, quality, and EXIF policy, after one shared crop. `STD` and `optimized` do not get twins unless `FILEVORA_SMART_CROP_VERSIONS` lists them. A counterpart name in that list, and a custom preset version, must not already end in `-smart` (`INVALID_CONFIG`). `HD-smart` cannot be a custom version: custom names are lowercase.

| Preset | Counterpart | Twin | Resize | Format |
| --- | --- | --- | --- | --- |
| `media-library` | `HD` | `HD-smart` | long side 5000 | PNG, compression 9 |
| `media-library` | `SD` | `SD-smart` | long side 640 | WebP, quality 90 |
| `web-optimized` | `hd` | `hd-smart` | width 1920 | WebP, quality 80 |
| `web-optimized` | `thumbnail` | `thumbnail-smart` | width `FILEVORA_THUMBNAIL_WIDTH` (320 or 480, default 480) | WebP, quality 80 |

Web-optimized resizes by width. Media-library fits the long side inside the max. Neither enlarges the source.

## Detectors

`FILEVORA_SMART_CROP_DETECTOR` is an ordered chain. The default is `smartcrop,attention`. Known tokens are `smartcrop`, `attention`, `entropy`, `faces`, and `descriptions`. Any other token is `INVALID_CONFIG`. If `attention` is absent, it is appended. The first non-null result wins. A throw is a miss, and the chain continues.

`smartcrop` is the default box detector. It places the box this page already sized. `attention` is the fallback point detector: the luminance centroid of the high-luminance region on a 512 px analysis image. `entropy` is a benchmark baseline and is not in the default chain. The [benchmark](benchmarks/smart-crop.md) kept `smartcrop,attention`. Attention's hit rate was 2.1 points higher, which is under the 5-point line for changing the chain.

A `createFiles` option `smartCrop.detector` function runs first and is recorded as `host`. It is not an environment variable. The default worker is an on-demand child started from JSON config, so that function is dropped and the child keeps the string chain. An in-process worker receives the function.

`faces` is a known token that returns null. No face model ships with the package. Doctor warns when `faces` is listed and no host function is registered. Pass `smartCrop.detector` if you have your own face detector.

## Descriptions

`FILEVORA_SMART_CROP_USE_DESCRIPTIONS` defaults to `false`. When it is true and descriptions are already enabled, the existing Gemini prompt may also return a subject box `{ x, y, width, height }` normalized to the image. That is the same request. Filevora does not call Gemini again for the crop. If the image job runs before that response is stored, the local chain is used. A description that arrives later does not re-crop. `reprocessFile({ smartCropOnly: true })` is how a host applies a late box. Leave the flag off unless descriptions are already on and the user agrees. See [docs/descriptions.md](descriptions.md).

## Manual focus

`files.setFocus(fileId, { x, y }, ctx)` stores a point and re-encodes the smart rows only. `PUT /files/:fileId/focus` is the same call. `x` and `y` are fractions of the oriented width and height, from 0 to 1. JSON `null` clears the point. `createUploadClient().setFocus` sends the same body. An allowlist must include `file.focus`.

`SMART_CROP_DISABLED` (409) means the feature is off. `SMART_CROP_UNSUPPORTED` (422) means the file is not an image. `FOCUS_INVALID` (400) means the point is missing or outside 0 to 1. Those three write nothing.

Manual focus skips detection. The box is centered on the point, and the metadata source is `manual`.

`FileRecord.focus` is that manual point when one is stored. Otherwise it is `crop.focus` of a ready smart version. It is omitted when neither exists. `FileVersionInfo.crop` on a smart version is `{ v, ratio, box, focus, trimmedArea }`. `box` and `focus` are fractions of the oriented source, origin top-left.

A full-frame version can use the same point as a CSS cover position. `focus.x` and `focus.y` are already fractions, so multiply by 100 for percentages:

```html
<img
  alt=""
  style="object-fit: cover; object-position: 72% 35%"
/>
```

`72% 35%` is `focus.x * 100` and `focus.y * 100` when `focus` is `{ x: 0.72, y: 0.35 }`.

```ts
const objectPosition = `${file.focus.x * 100}% ${file.focus.y * 100}%`;
```

## Storage

Smart version bytes count as version storage, not as quota. Quota stays the original.

The bench does not print byte sizes. They were measured for one committed fixture, `portrait-center.png` (360×640), with `encodeMediaLibraryImage` on the `16:9` set. smartcrop chose `9:16`. The box was 312×554 (`minTrim` 0.25, no SD grow). HD is PNG at compression 9. SD is WebP at quality 90. Analysis of this file, in the same timed pass as the other fixtures, was 3.75 ms. The mean analysis time across all 24 committed images (Sharp long side 512, after one warmup) was 3.96 ms. Detector milliseconds are in the [benchmark](benchmarks/smart-crop.md) and are separate from that resize.

| Version | Pixels | Bytes |
| --- | --- | ---: |
| HD | 360×640 | 2353 |
| SD | 360×640 | 3192 |
| HD-smart | 312×554 | 2030 |
| SD-smart | 312×554 | 3068 |

HD+SD is 5545 bytes. The two extra versions are 5098 bytes together. The source long side is 640, so the full-frame HD and SD copies are not resized. This file is a generated graphic. The absolute sizes are not a camera-photo estimate.

## Backfill and reprocess

`filevora smart-crop backfill [--tenant <id>] [--dry-run] [--limit <n>]` writes missing smart versions for image files, in id order. It skips a file that already has ready smart rows for the current recipe. `--dry-run` counts and writes nothing. When smart crop is off, the command writes nothing.

The bytes it crops are the largest ready non-smart raster whose long side is at least the largest configured counterpart max, or at least 90% of the original long side when those dimensions are known. Otherwise it uses the original. When the original is missing, it uses the best remaining raster. A large HD stand-in is enough, so backfill does not pull a multi-hundred-megapixel original. The normalized box is relative to the image that was read.

`files.reprocessFile(fileId, { smartCropOnly: true }, ctx)` and bulk reprocess with the same flag encode only the twins. `POST /files/:fileId/reprocess` accepts `{ "smartCropOnly": true }`. `smartCropOnly: true` together with `placeholdersOnly: true` is `INVALID_CONFIG`.

`replace: true` on a transform that changes pixels runs the preset publisher again, so the crop is recomputed. `replace: false` creates a new file, which gets its own crop. Dedup shares a content version only when the version name, recipe id, and recipe version match. A change of set, trim, chain, or algorithm version is a different recipe id, so reprocess writes new twins.

Recipe ids look like `smart-crop/v1/16:9/0.25/smartcrop,attention`. Manual focus appends `/m/${x}/${y}`.

## Benchmark

```bash
pnpm bench:smart-crop --dir packages/filevora/test/fixtures/smart-crop
```

`--dir` reads that folder's `labels.json`. `--set` is `16:9` or `4:3` (default: both). `--detectors` defaults to `smartcrop,attention,entropy`. The bench uses `minTrim` 0.25 and does not grow for SD. It prints a table, then writes `metrics.json` and `index.html` under `os.tmpdir()/filevora-smart-crop-<pid>/`. The numbers from the committed set are in [docs/benchmarks/smart-crop.md](benchmarks/smart-crop.md).

## Limitations

- Images only. Video, audio, PDF, and text are skipped. There is no video smart crop.
- Animated GIF and WebP encode the first frame Sharp decodes. The twin crops that frame.
- Detection is not perfect. One committed image (`group-wide.png`, `4:3` set, smartcrop) kept 0.859 of the labeled subject, under the 0.9 hit line. Do not promise a perfect crop.
- The feature is off by default. Built-in `faces` returns null. No ONNX or face model is downloaded or vendored.
- A detector or crop failure does not fail the file and does not replace ready counterparts. The failed smart row can carry `SMART_CROP_FAILED`.
- Placeholders still describe the full frame.
