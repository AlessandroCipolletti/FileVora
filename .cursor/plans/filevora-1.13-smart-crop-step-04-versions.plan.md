---
name: "Filevora 1.13 Smart crop — Step 04: smart versions"
overview: "media-library and web-optimized write -smart twins through the counterpart encoder. The new argument defaults to off, so existing publishes stay the same."
todos:
  - id: encode
    content: "One encoder function per preset, used by the counterpart and the twin"
    status: completed
  - id: recipe
    content: "recipe id helper and writeContentAwareVariant options"
    status: completed
  - id: publish
    content: "Run smart crop after counterparts when the options bag is enabled"
    status: completed
  - id: tests
    content: "Parity, shared framing, disabled output, failure isolation"
    status: completed
isProject: false
---

# Step 04 — Smart versions in the image pipelines

Master: `.cursor/plans/filevora-1.13-smart-crop.plan.md`, sections Versions and recipes, Crop box, and the failure rules.

Config from the environment is step 05. This step adds an explicit argument so tests can turn the feature on without the env schema.

```ts
interface SmartCropRunOptions {
  enabled: boolean;
  ratioSet: '16:9' | '4:3';
  minTrim: number;
  detectors: Array<'smartcrop' | 'attention' | 'entropy'>;
  versions: string[];
}
```

`publishMediaLibrary` and `publishImagePreset` gain an optional last argument `smartCrop?: SmartCropRunOptions`. Omitted or `enabled: false` must not call `analyzeImage`, must not write a `-smart` name, and must keep counterpart `recipe_id` (`media-library` or `web-optimized`) and `recipe_version` 1.

Find every call site of both functions (`worker/run.ts`, presets, tests) and leave them omitting the argument.

## Encoder reuse

In `processors/media-library.ts`, extract the Sharp chain inside `publishImages` into a function that takes the target spec (`name`, `max`, `format`) and an optional `extract` rectangle. `HD`, `STD`, and `SD` call it without `extract`. Smart twins call it with `extract`. PNG and WebP options stay the literals they are today (`compressionLevel: 9`, `adaptiveFiltering: true`, WebP quality 90).

In `processors/image.ts`, do the same for `publishImageFromPath`. The resize stays width-based (`thumbnail`, `optimized`, `hd`). The `exif === 'none'` → `withMetadata()` branch stays inside that function so the twin takes the same branch.

Do not copy the option objects into the smart-crop module. The smart path calls the processor function.

`packages/filevora/src/smart-crop/run.ts`

- Given an oriented size, the options, and a `FocusDetection`, compute one box with `smartCropBox`.
- For each configured counterpart name, encode the twin `${name}-smart`.
- SD / thumbnail pass `sdMaxLong` of the counterpart max (640 or the thumbnail width). HD / hd do not.
- Catch a failure per twin. Counterparts that already succeeded stay ready. Insert a failed variant row as the master plan describes (`failures.ts`). Empty `storage_key`, `bytes` 0, checksum of an empty buffer, `metadata_json` `{ "cropError": { "code": "SMART_CROP_FAILED", "message": "<short>" } }`. No pixels in the message.
- Short side under 64: write no row. Do not throw. The skip event is step 07 if the event helper is awkward here. Returning `{ skipped: 'source-too-small' }` from `run.ts` is enough for this step. Step 07 records the event.

`packages/filevora/src/smart-crop/recipe.ts`

- `smartCropRecipeId(options, manualPoint?)` using the master plan format.
- Export `SMART_CROP_RECIPE_VERSION = 1`.

## Storage

Extend `writeContentAwareVariant` with optional `recipeId`, `recipeVersion`, `metadataJson`, and `share`. When those are omitted, behavior matches today (preset name, version 1, null metadata, share when `content_id` is set). The asset-version `INSERT` includes `metadata_json` when the column exists (`hasVersionMetadataColumn`). When the column is missing, skip the smart versions and return a failed result with code `INVALID_CONFIG` and message that `filevora migrate` is required. Do not fail the counterparts.

Store `{ "crop": SmartCropMetadata }` on the ready smart row. `v` is 1. Box is normalized. `focus.source` is the detector that won. `trimmedArea` comes from the integer box.

`claimVariantWrite` must receive the smart `recipeId` and `recipeVersion`, not the preset defaults.

Grep readers of variant rows. A failed row with an empty `storage_key` must not be passed to `getObject`. If `loadVariants` filters `status = 'ready'`, leave that filter until step 05, which exposes failed rows on the public type. Tests in this step may read the SQL row directly.

## Tests

`packages/filevora/test/smart-crop-versions.test.ts`

Use the existing local-stack or processor test helpers if they can run Sharp without Redis. If publishing needs the test database, follow an existing image preset test and do not weaken it.

- Flag off: version names for a PNG are exactly the counterpart names, recipe id is the preset, recipe version is 1.
- Flag on, `media-library`, versions `HD,SD`: `HD-smart` is `image/png` and its long side is ≤ 5000 and ≤ the crop long side. `SD-smart` is `image/webp` and its long side is ≤ 640. `STD` has no twin.
- The bytes of `HD-smart` match a direct call of the shared encoder with the same extract and the HD spec. Build that expectation by exporting the encoder only if the test can call it. Otherwise spy by comparing format from Sharp metadata and by asserting there is a single function in `media-library.ts` that both paths call (a comment plus a test that imports the encoder). Exporting the encoder for tests is acceptable when it stays out of the client entry.
- A 16:9 fixture large enough that the SD exception does not grow the box: `HD-smart` and `SD-smart` `crop.box` are equal, and an SD-sized downscale of the HD crop is within a small pixel tolerance of `SD-smart` (Sharp metadata width and height, plus a mean absolute error on a resized comparison if Sharp is available).
- `web-optimized` twins `hd-smart` and `thumbnail-smart` follow that preset's WebP quality 80 and width caps. Assert quality indirectly via the shared encoder (the function receives the same spec object the counterpart uses).
- A detector that throws leaves `HD` ready and `HD-smart` as a failed row with `cropError.code`.
- Changing the spec object the encoder reads (a test-only extra field is not allowed). Instead, pass a different `thumbnailWidth` and assert `thumbnail-smart` follows it the same way `thumbnail` does.

Also run an existing media-library or image preset test if one covers checksums, and keep it green.

Do not commit. Do not add the env vars yet.

## Done when

- Enabled tests produce the four default twin names across the two presets.
- Disabled tests show no twin and no analysis call (inject a detector list and assert it was not invoked when `enabled` is false).
- Counterpart png/webp options are still the original literals inside the shared function.
