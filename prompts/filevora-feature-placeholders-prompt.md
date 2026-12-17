# Feature: Blurred placeholders and dominant color for images and video (target release: Filevora 1.9.0)

You are working in the Filevora repository (`https://github.com/AlessandroCipolletti/Filevora`). Filevora is a stable 1.x library: a headless TypeScript SDK for the file lifecycle (resumable upload, S3 storage, BullMQ processing, signed delivery, descriptions, semantic search). It is in production inside Boostrad.

This feature ships in **Filevora 1.9.0**, a minor release. It builds on:

- **1.1.0**: trash and restore
- **1.2.0**: usage and quotas
- **1.3.0**: jobs and the event log
- **1.4.0**: HLS, experimental
- **1.5.0**: OpenTelemetry, experimental
- **1.6.0**: the MCP server
- **1.7.0**: content deduplication
- **1.8.0**: bulk operations and ZIP archives

If any of these is missing from the branch you start from, stop and tell the maintainer.

Everything must be additive and backward compatible under `docs/stability.md`.

## Goal

Every grid of images or videos needs something to show **before** the real image or poster loads: a tiny blurred preview with the right colors and aspect ratio, or at least a background color. Without it, layouts jump and grids flash white or grey. Frontend developers look for this in every media API.

For every image and video (and, where cheap, PDF first pages), Filevora computes and stores:

- a **ThumbHash** (default): about 25 bytes, encodes a blurred preview, the **aspect ratio**, and **alpha**, decodable in the browser in well under a millisecond;
- optionally a **BlurHash**, for compatibility with the many frontend components that already consume BlurHash;
- the **dominant color** as `#rrggbb`, plus whether the image is dark or light (useful for overlaying text), and optionally a small palette;
- the display **width, height, and aspect ratio** of the source as shown (after EXIF orientation).

These values are returned with the file metadata (single file, lists, batch reads, progress, webhooks), so a grid can render placeholders **from the list response alone**, with no extra request per item.

## Read first

- `docs/stability.md`, `adr/0029-safe-defaults-1.0.md`, and the 1.1.0–1.8.0 ADRs (especially 1.3.0 jobs and events, 1.7.0 content layer, 1.8.0 bulk).
- `packages/filevora/src/processors/image.ts`:
  - `publishImagePreset` and its Sharp pipeline (`limitInputPixels`, `.rotate()`)
  - `pngFromHeic`
  - `loadSharp` (Sharp is an optional dependency)
- `packages/filevora/src/processors/ffmpeg.ts` and `processors/frames.ts`: how the **poster** frame is chosen and encoded (`selectPosterEncoder`, the `thumbnailWidth` resize), and the `poster`, `thumbnails`, and `sprites` operations.
- `packages/filevora/src/processors/pdf-preview.ts`: the page-1 PNG rendered with `pdftoppm` during normalize.
- `packages/filevora/src/types/index.ts`: `FileRecord` (today it has **no** top-level width or height; dimensions live on `FileVersionInfo`), `FileVariant`, `ProgressEvent`, and the webhook body types.
- `packages/filevora/src/server/service.ts` and `server/list-query.ts`: where `FileRecord` is built from a row (`toRecord` or equivalent), list projection, `getMany`, `processingSnapshot`, and the 1.6.0 MCP projections.
- `packages/filevora/src/metadata/host-schema.ts` and the migrations, the 1.7.0 content table, and the worker job types.

## Design decisions (record them in an ADR; deviate only with a written reason)

### 1. Formats

- **ThumbHash is the default.** It encodes aspect ratio and alpha, and its colors are more accurate than BlurHash's. It returns a compact base64 string.
- **BlurHash is optional** (`placeholders.formats: ['thumbhash', 'blurhash']`), for hosts whose frontend already uses BlurHash components. Use components `4×3` by default, adjusted to the aspect ratio (for example `x = 4`, `y = round(4 / aspect)`, clamped to 1–9). Document the choice.
- **Dominant color:**
  - use Sharp's `stats().dominant` (or an equivalent you justify), output as `#rrggbb`;
  - for images with transparency, ignore fully transparent pixels, or document what happens with them;
  - add `isDark` from relative luminance (WCAG formula) with a documented threshold;
  - add `textColor` (`#000000` or `#ffffff`, whichever has better contrast against the dominant color).
- **Palette (optional):** `placeholders.palette: true` returns up to 5 colors with their weights. Implement it only with a small, deterministic algorithm (median cut or a few k-means iterations on the tiny image). If that is not clean, defer it and record that in the ADR.
- **Implementation choice.** Decide between ported in-repo encoders (ThumbHash is about 200 lines and BlurHash about 100; both reference implementations are permissively licensed, so keep the license notice in `docs/licenses.md`) and the npm packages `thumbhash` / `blurhash` (MIT, no dependencies). The package policy avoids new **required** runtime dependencies. Tiny MIT packages are acceptable if justified, but the in-repo port is preferred if it matches the reference output exactly.
- **Correctness.** Test the encoders **against the reference decoders**: decode the hash and compare it with the reference implementation's decode of the same input (byte-exact for ThumbHash, or within a documented tolerance), on fixtures covering:
  - opaque, alpha, very wide (panorama), very tall
  - tiny (1×1), grayscale, CMYK JPEG
  - 16-bit PNG, HEIC, animated GIF/WebP

### 2. What the placeholder is computed from

The placeholder must look like **what the user will see first**:

- **Images:** the original, decoded with Sharp, **auto-oriented with EXIF** (`rotate()`), downscaled to at most 100×100 (the ThumbHash input limit) with a fast shrink-on-load, keeping the aspect ratio. For HEIC, use the same conversion path as today. For animated GIF/WebP, use the first frame.
- **Video:** the **same frame as the poster** (reuse the poster frame-selection logic, so the placeholder matches the poster the UI shows next). If the preset produces no poster, extract one frame with the same selection rule, at small size and without storing it. Rotation metadata (displaymatrix/rotate side data) must be honored, so portrait phone videos are not sideways.
- **PDF** (optional, enabled by default only if the page-1 PNG is already produced by normalize or a preset): from page 1. Otherwise skip it, and do not render pages just for a placeholder unless `placeholders.pdf: 'render'` is set.
- **Audio, text, tabular, Office files without a rendered page:** no placeholder (`placeholder: null`). The UI uses an icon.
- **SVG:** if Filevora accepts SVG today, rasterize safely through the existing image path. Otherwise skip it. Never rasterize untrusted SVG with external references enabled.

Record the **display dimensions** (after orientation) as `width`, `height`, and `aspectRatio` (rounded, as a number). For video, use the display aspect ratio including the sample aspect ratio, not the raw coded size.

### 3. When it is computed

The placeholder is most valuable while the heavy processing is still running. So:

- compute it as the **first, fast step** of processing for images and videos, **before** encoding versions. For example, a high-priority lightweight job type `placeholder`, or the first stage of the existing processing job, if the queue does not support priorities cleanly;
- as soon as it is stored, emit it on the progress stream (`GET /files/:fileId/progress`, SSE and JSON) as an additive `placeholder` field, so a UI that is waiting can switch from a grey box to the blurred preview long before the encodes finish;
- optionally, for **small images** (under `placeholders.inlineMaxBytes`, default e.g. 5 MB), compute it **inline** at upload verification, so `completeUpload` already returns it. Measure the latency cost and pick a sensible default. If inline adds noticeable latency, default to the worker.

A failure to compute the placeholder must **never** fail the file or its processing. Record it (telemetry, a debug field), and leave `placeholder: null`.

**Limits:** respect `FILEVORA_IMAGE_MAX_PIXELS`, and use Sharp's `limitInputPixels`. The placeholder step must be cheap even for 100-megapixel images, through shrink-on-load. Add a per-step timeout.

### 4. Storage

- Add additive columns to the files table, or to the **1.7.0 content table**, since the placeholder depends only on content and orientation. Then deduplicated files reuse it for free. Decide, and document it.
  - Suggested: `placeholder_json` (compact JSON: thumbhash, blurhash, dominant color, isDark, textColor, palette, width, height, aspectRatio, source, algorithm version) **or** separate typed columns if you also add the color filter below.
- Include an **algorithm version** (`v: 1`), so a future encoder change can trigger a backfill without guessing.
- Placeholders are tiny (well under 200 bytes per file). Keep them in the database, not in S3.

### 5. Exposure (additive fields everywhere a file is described)

```json
"placeholder": {
  "v": 1,
  "thumbhash": "3OcRJYB4d3h/iIeHeEh3eIhw+j2w",
  "blurhash": "LEHV6nWB2yk8pyo0adR*.7kCMdnj",
  "dominantColor": "#4a6b8c",
  "isDark": true,
  "textColor": "#ffffff",
  "palette": [{ "color": "#4a6b8c", "weight": 0.41 }],
  "width": 4032,
  "height": 3024,
  "aspectRatio": 1.3333,
  "source": "original"
}
```

- `FileRecord.placeholder?: Placeholder | null`. It appears in `get`, `getMany` / `POST /files/batch`, **`list` / `GET /files`** (no extra query per row), and semantic search hits.
- **`ProgressEvent`:** an additive `placeholder` field once available, and in the terminal event.
- **Webhook bodies and the 1.3.0 event log payloads:** include `placeholder` in `upload.completed` / `processing.completed` (it is small and contains no credentials). Decide whether a separate `placeholder.ready` event is useful, or whether the progress field is enough. Prefer not adding an event type unless there is a clear consumer.
- **1.6.0 MCP:** `get_file` and `list_files` projections may include `dominantColor`, `aspectRatio`, and dimensions. The hash itself is of little use to a model; include it only if the projection policy allows it.
- **1.8.0 archives:** add the placeholder to the archive `manifest.json` entries, if cheap.
- **Telemetry (1.5.0):** a span step `placeholder` (duration, outcome, format) and a metric `filevora.placeholder.duration`. **Never** put hash or color values in telemetry.

### 6. Privacy

A ThumbHash is a recognizable low-resolution thumbnail of a possibly private image. It must be visible only where the file metadata is already visible:

- authorized API responses
- the host's own webhooks and event log

It must never appear in public, unauthenticated responses for private files, in logs, or in telemetry. Note it in `docs/security.md`. A host that considers even blurred previews sensitive can disable placeholders with `FILEVORA_PLACEHOLDERS_ENABLED=false`, or keep only the dominant color with `formats: []` and `dominantColor: true`.

### 7. Client helpers (browser, no Node built-ins)

- **`filevora/client`:**
  - `placeholderToDataURL(placeholder, { format?: 'thumbhash' | 'blurhash', width?: number }): string`, which decodes to a small PNG data URL using the ThumbHash and BlurHash decoders. Implement it with a tiny PNG encoder or a canvas, depending on environment support. Document a fallback when neither is available.
  - `placeholderStyle(placeholder): { backgroundColor, aspectRatio }` for CSS.
  - **Tree-shaking:** importing the upload client must not pull the decoders in. Check the bundle with the existing esbuild test.
- **`filevora/react`:** `usePlaceholder(placeholder)` returns `{ src, backgroundColor, aspectRatio, textColor }`, memoized, and renders no UI (consistent with the no-components rule). Document a ten-line example `<img>` that fades from the placeholder to the real image.
- Add tests for the decoders in a browser-like environment (or in Node with the same pure-JS path), and include them in the existing bundle and no-Node-built-ins checks.

### 8. Backfill for existing files

Existing files have no placeholder. Provide:

- **CLI** `filevora placeholders backfill [--tenant] [--kind image,video] [--dry-run] [--limit] [--json]`:
  - runs as a **1.3.0 job** (or a 1.8.0 bulk `reprocess` variant), chunked, resumable, and rate-limited;
  - computes placeholders **from the smallest existing version that is large enough** (for example the `thumbnail` WebP or the poster), not from the original, to save bandwidth and CPU;
  - falls back to the original only when no suitable version exists;
  - records the `source` it used.
- **SDK/HTTP:** let `reprocessFile` (1.3.0) take an option `placeholdersOnly: true`, and let bulk `reprocess` (1.8.0) pass it.
- **`filevora doctor`:** reports how many image and video files have no placeholder, so operators know to run the backfill.

### 9. Lifecycle interplay

- **Transform:**
  - `replace: false` creates a new file, which gets its own placeholder;
  - `replace: true` that changes appearance or aspect (crop, resize, trim affecting the poster frame) **recomputes** it;
  - operations that cannot change the display (for example re-encoding audio) leave it unchanged.
- **Dedup (1.7.0):** shared contents reuse the placeholder. A copy-on-write transform recomputes it for the file that changed.
- **Trash, restore, purge (1.1.0):** no special handling. The placeholder lives and dies with the row or content.
- **HLS (1.4.0):** a video's placeholder is the same whether it plays as MP4 or HLS.
- **Bulk (1.8.0):** bulk `reprocess` with `placeholdersOnly` recomputes many files at once.
- **Usage (1.2.0):** no change (it lives in the database and is negligible).

### 10. Optional: filter and sort by color

If it fits cleanly, add an additive `GET /files` filter `color=#rrggbb` with a tolerance (for example `colorDistance` in CIELAB ΔE, default 20) that matches on the dominant color, plus `isDark=true|false`. That needs typed, indexed columns (or a bucketed hue/lightness column) rather than JSON. Implement it only if the queries stay index-friendly on all three databases. Otherwise record it as future work in the ADR. Do not ship a full-table scan.

## Configuration (additive, `FILEVORA_*` naming)

| Option | Env var | Default | Notes |
| --- | --- | --- | --- |
| `placeholders.enabled` | `FILEVORA_PLACEHOLDERS_ENABLED` | `true` | Cheap and additive. Set `false` to disable entirely |
| `placeholders.formats` | `FILEVORA_PLACEHOLDER_FORMATS` | `thumbhash` | Comma list: `thumbhash`, `blurhash`, or empty |
| `placeholders.dominantColor` | `FILEVORA_PLACEHOLDER_DOMINANT_COLOR` | `true` | Includes `isDark` and `textColor` |
| `placeholders.palette` | `FILEVORA_PLACEHOLDER_PALETTE` | `false` | Up to 5 colors |
| `placeholders.pdf` | `FILEVORA_PLACEHOLDER_PDF` | `existing` | `off` / `existing` (only if page 1 is already rendered) / `render` |
| `placeholders.inlineMaxBytes` | `FILEVORA_PLACEHOLDER_INLINE_MAX_BYTES` | measured; e.g. `5242880` or `0` | `0` = always in the worker |

Justify `enabled: true` as the default in the ADR: the values are derived, small, cheap to compute, and visible only to callers who can already see the file, and the safe-defaults table in `docs/stability.md` must say so. If on review you judge the blurred preview too sensitive to enable by default, default to `dominantColor` only and say why.

Update the Zod schema, the env mapping, `schemas/config.schema.json`, `docs/configuration.md`, `.env.example`, the init templates, and the safe-defaults table.

## Documentation

- **`docs/placeholders.md`**, covering:
  - what is computed, and for which kinds
  - ThumbHash vs BlurHash, and when to enable BlurHash
  - dominant color, `isDark`, `textColor`, palette
  - the source frame for video (same as the poster) and EXIF orientation
  - when it becomes available (the progress field, inline for small images)
  - where it appears in the API (list, get, progress, webhooks)
  - client helpers and the React hook, with a fade-in example and a CSS aspect-ratio example to prevent layout shift
  - backfill
  - privacy
  - configuration
  - the optional color filter, if shipped
- **`docs/agents/placeholders.md`**: the short agent version.
- **Skill:** add a need → feature row: "blurred placeholder / LQIP / blurhash / dominant color / avoid layout shift" → `placeholder` on `FileRecord` + `placeholderToDataURL` / `usePlaceholder`. Note: do not add a separate request per item; the list already includes it.
- **Other docs:**
  - README feature list
  - `llms.txt` and `llms-full.txt`
  - `docs/presets.md` (placeholders are independent of presets)
  - `docs/frameworks.md` (React hook)
  - `docs/security.md` (privacy note)
  - `docs/licenses.md` (encoder origins)
  - `docs/reference/events.md` (progress and webhook fields)
  - OpenAPI and the JSON schemas (`placeholder` object on `FileRecord`, progress event, and webhook body)
  - the reference pages
- **Manifest:**
  - add `placeholders` with status `tested`
  - add `placeholders` to `filevora.integration.json` and to the mapping
  - regenerate with `pnpm manifest`
- **ADR** (next free number), covering:
  - formats and defaults
  - the encoder implementation choice
  - the source rules (orientation, poster frame, PDF)
  - timing (first step, progress field, inline threshold)
  - storage location (row vs content)
  - algorithm versioning
  - exposure and privacy
  - client decoding
  - backfill from existing versions
  - rejected alternatives: storing tiny JPEGs in S3, a request per item, computing from the original during backfill, rendering PDFs just for placeholders by default

  If you ship the color filter, also cover its indexing.
- **`CHANGELOG.md`, `Unreleased` (to be released as 1.9.0):**
  - Added: placeholders (ThumbHash, optional BlurHash, dominant color, dimensions), client decoding helpers, React hook, backfill, the progress field
  - Changed: none

## Tests

Name files by topic (`placeholders-image.test.ts`, `placeholders-video.test.ts`, `placeholders-encoders.test.ts`, `placeholders-api.test.ts`, `placeholders-backfill.test.ts`, `placeholders-client.test.ts`, …). Generate the fixtures at test time where possible (Sharp and FFmpeg), and commit only tiny fixtures. Cover at least:

1. **Encoders** match the reference implementations on the fixture set (opaque, alpha, panorama, tall, 1×1, grayscale, CMYK, 16-bit PNG, HEIC, animated first frame). Hash length and format are valid.
2. **EXIF orientation:** a JPEG with orientation 6 produces a placeholder and dimensions for the rotated (portrait) image.
3. **Video:** the placeholder comes from the same frame as the poster. A rotated phone video has portrait dimensions. A preset without a poster still gets a placeholder without storing an extra version.
4. **Dominant color** is stable for solid-color fixtures (an exact hex), and `isDark` and `textColor` are correct on dark and light fixtures. Transparent pixels behave as documented.
5. **PDF:** a placeholder exists when page 1 is already rendered, there is none with `pdf: 'off'`, and `render` works when Poppler is present.
6. **Audio, text, tabular:** `placeholder: null`, and nothing fails.
7. **Timing:**
   - the progress stream delivers `placeholder` **before** the terminal event on a slow fake encode;
   - with the inline threshold, `completeUpload` returns it for a small image;
   - a placeholder failure (a corrupt image that still passes sniffing, or a fake Sharp error) leaves the file processing normally with `placeholder: null`.
8. **API exposure:** `get`, `getMany`, `list` (in one query; assert the query count if feasible), semantic-search hits, the terminal progress event, webhook bodies, event-log payloads, and the archive manifest all include it. MCP projections follow the policy.
9. **Privacy:** placeholders never appear in telemetry spans or metrics, and never in unauthenticated responses for private files.
10. **Transform:**
    - `replace: true` with a crop recomputes the placeholder, with a new aspect ratio;
    - `replace: false` gives the new file its own.
11. **Dedup:** a deduplicated upload reuses the placeholder without recomputing it (assert no Sharp call).
12. **Backfill:**
    - `--dry-run` counts missing placeholders;
    - backfill computes from the `thumbnail` or poster version when present (assert the original is not read), falls back to the original otherwise, records `source`, and is resumable and idempotent;
    - `reprocessFile({ placeholdersOnly: true })` and bulk `reprocess` work.
13. **Config:** `enabled: false` computes nothing; `formats: []` with `dominantColor: true` stores only colors; BlurHash appears only when enabled.
14. **Client:**
    - `placeholderToDataURL` returns a valid PNG data URL whose decoded pixels match the reference decoder;
    - `placeholderStyle` returns a correct CSS aspect ratio;
    - `usePlaceholder` memoizes;
    - the upload client bundle does not include the decoders (tree-shaking check), and no Node built-ins appear.
15. **Performance:** placeholder computation for a 100-megapixel synthetic image stays under a documented time and memory bound, through shrink-on-load.
16. **Upgrade:** a 1.8.x database migrates additively, and rerunning migrate is a no-op.
17. The doc-honesty tests pass with every new env var, CLI command, schema field, and capability.

If you ship the color filter, also test: correctness on fixtures, index usage (query plans on PostgreSQL and MySQL), and tenant isolation.

## Ground rules

- Additive only. No renames or removals. No change to existing versions, presets, or payload fields. New fields are optional.
- A placeholder failure never fails a file.
- No new required runtime dependency without an ADR justification. Sharp stays optional, as today. Without Sharp, image placeholders are skipped with a doctor warning.
- Never publish. Never run `pnpm release`. Do not change the package version. The maintainer releases 1.9.0.
- Edit `capabilities.hand.json` and regenerate. Never edit generated files by hand.
- `pnpm run ci`, `pnpm test` (with `REDIS_URL`), `pnpm test:docker`, and `pnpm run recipes` must pass. Add a recipe that uploads an image and a video and prints their placeholders from a `GET /files` list.
- Commit in logical steps, in this order:
  1. the encoders (ThumbHash, BlurHash, dominant color, palette) with reference tests
  2. storage migration and algorithm version
  3. the image and video (and PDF) computation step, with orientation and poster-frame reuse
  4. timing: the first stage, the progress field, the inline threshold
  5. API exposure (record, list, progress, webhooks, event log, MCP, archive manifest)
  6. client helpers and the React hook
  7. backfill, `placeholdersOnly` reprocess, and doctor
  8. telemetry, docs, manifest, and skill
  9. CHANGELOG

## Final report

At the end, report:

- what changed, per commit
- the encoder choice and the reference-test results
- the measured cost per image and per video (time and memory), and the chosen inline threshold
- the storage location chosen (row vs content)
- whether the palette and the color filter shipped
- every deviation from this prompt and why
- open questions for the maintainer, for example: should BlurHash be on by default, and should the color filter come in a later minor?
