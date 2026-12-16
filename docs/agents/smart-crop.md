# Smart crop (agent)

Full guide: [docs/smart-crop.md](../smart-crop.md). Numbers: [docs/benchmarks/smart-crop.md](../benchmarks/smart-crop.md). ADR: [0044](../../adr/0044-smart-crop.md).

Enable it when the host wants a tighter frame of an image (a square or vertical thumbnail that follows the subject). Leave it off otherwise. The default is off, and counterpart bytes do not change until it is on. Images only. Video, audio, PDF, and text are skipped.

## Enable

Run `filevora migrate` first. It adds the focus column. Then set `FILEVORA_SMART_CROP_ENABLED=true` (`smartCrop.enabled`). `filevora doctor` check `smart-crop` is optional (`required: false`).

| Env | Option | Default |
| --- | --- | --- |
| `FILEVORA_SMART_CROP_ENABLED` | `smartCrop.enabled` | `false` |
| `FILEVORA_SMART_CROP_RATIO_SET` | `smartCrop.ratioSet` | `16:9` (`16:9` or `4:3`) |
| `FILEVORA_SMART_CROP_MIN_TRIM` | `smartCrop.minTrim` | `0.25` (0 to 0.6) |
| `FILEVORA_SMART_CROP_DETECTOR` | `smartCrop.detector` | `smartcrop,attention` |
| `FILEVORA_SMART_CROP_VERSIONS` | `smartCrop.versions` | `media-library=HD,SD;web-optimized=hd,thumbnail` |
| `FILEVORA_SMART_CROP_USE_DESCRIPTIONS` | `smartCrop.useDescriptions` | `false` |

```ts
createFiles({
  smartCrop: { enabled: true },
});
```

A host function is `smartCrop.detector` on `createFiles`. It runs first and is recorded as `host`. It is not an environment variable. The default worker is a child started from JSON, so that function is dropped and the child keeps the string chain. An in-process worker receives the function.

## Versions

The twin name is the counterpart plus `-smart`:

| Preset | Counterparts | Twins |
| --- | --- | --- |
| `media-library` | `HD`, `SD` | `HD-smart`, `SD-smart` |
| `web-optimized` | `hd`, `thumbnail` | `hd-smart`, `thumbnail-smart` |

`STD` and `optimized` do not get twins unless `FILEVORA_SMART_CROP_VERSIONS` lists them. A counterpart name in that list, and a custom preset version, must not already end in `-smart` (`INVALID_CONFIG`). `HD-smart` cannot be a custom version: custom names are lowercase.

Read the chosen ratio and the normalized box on the smart version: `file.info.versions['hd-smart'].crop` (or `HD-smart`). `crop.ratio` is the target. `crop.box` is `{ x, y, width, height }` as fractions of the oriented source, origin top-left. `file.focus` is the manual point when one is stored, otherwise `crop.focus` of a ready smart version.

## setFocus

`files.setFocus(fileId, { x, y }, ctx)` or `PUT /files/:fileId/focus` with `{ "x": 0.72, "y": 0.35 }`. `x` and `y` are fractions from 0 to 1. Send JSON `null` to clear the point. The same method is `setFocus` on `createUploadClient`. An allowlist must include `file.focus`. A disabled feature is `SMART_CROP_DISABLED` (409). A non-image is `SMART_CROP_UNSUPPORTED` (422). A bad point is `FOCUS_INVALID` (400). Nothing is saved in those cases.

The call skips detection, centers the box on that point, and re-encodes the smart rows only. Counterparts stay.

Use the point as percentages for a CSS cover crop of a full-frame version:

```ts
const position = `${file.focus.x * 100}% ${file.focus.y * 100}%`;
// object-fit: cover; object-position: 72% 35% when focus is { x: 0.72, y: 0.35 }
```

## Backfill

`filevora smart-crop backfill [--tenant <id>] [--dry-run] [--limit <n>]`. `--dry-run` counts and writes nothing. A second run skips files that already have ready smart rows for the current recipe. When the flag is off, the command writes nothing.

`files.reprocessFile(fileId, { smartCropOnly: true }, ctx)` encodes only the twins. `POST /files/:fileId/reprocess` accepts `{ "smartCropOnly": true }`. `smartCropOnly: true` together with `placeholdersOnly: true` is `INVALID_CONFIG`.

Backfill crops a large HD stand-in when that stand-in is big enough, so it does not pull a multi-hundred-megapixel original. The normalized box is relative to the image that was read.

## Stop

- The feature is off by default. Images only. Video, audio, PDF, and text are skipped.
- Built-in `faces` is deferred. The token returns null, and no face model ships. Do not add `faces` to the chain expecting a detection.
- A host `smartCrop.detector` function is dropped on the JSON worker child. The child keeps the string chain. An in-process worker receives the function.
- Do not set `FILEVORA_SMART_CROP_USE_DESCRIPTIONS=true` unless descriptions are already on and the user agrees. It does not add a Gemini request. It asks the existing description for a subject box. A description that arrives after the crop does not re-crop. Apply a late box with `reprocessFile({ smartCropOnly: true })`.
- Do not promise a perfect crop. Detection can miss. The measured hit rates are in [docs/benchmarks/smart-crop.md](../benchmarks/smart-crop.md).
