# ADR 0041: Image and video placeholders (ThumbHash, BlurHash, dominant color)

Status: Accepted  
Date: 2026-12-15  
Related: [ADR 0029](0029-safe-defaults-1.0.md), [ADR 0032](0032-stability-policy.md), [ADR 0037](0037-observability-opentelemetry.md), [ADR 0039](0039-content-dedup.md), [ADR 0040](0040-bulk-operations-and-zip-archives.md)

## Context

Grids of images and videos need a low-cost preview (blurred hash, dominant color, aspect ratio) before full bytes load. Without it, layouts jump and UIs flash neutral placeholders. Hosts expect these fields on list responses so a grid never needs one request per item.

1.9.0 adds placeholders as an additive minor under [ADR 0032](0032-stability-policy.md). This ADR records formats, encoders, sources, storage, timing, exposure, privacy, and backfill. Implementation lands in ordered steps; step 01 ships encoders, types, configuration, and reference tests only.

## Decision

### Formats and defaults

| Option | Env | Default |
| --- | --- | --- |
| `placeholders.enabled` | `FILEVORA_PLACEHOLDERS_ENABLED` | `true` |
| `placeholders.formats` | `FILEVORA_PLACEHOLDER_FORMATS` | `thumbhash` (comma list: `thumbhash`, `blurhash`, or empty) |
| `placeholders.dominantColor` | `FILEVORA_PLACEHOLDER_DOMINANT_COLOR` | `true` (includes `isDark` and `textColor`) |
| `placeholders.palette` | `FILEVORA_PLACEHOLDER_PALETTE` | `false` (up to 5 colors) |
| `placeholders.pdf` | `FILEVORA_PLACEHOLDER_PDF` | `existing` (`off` \| `existing` \| `render`) |
| `placeholders.inlineMaxBytes` | `FILEVORA_PLACEHOLDER_INLINE_MAX_BYTES` | `5242880` (`5` MiB; `0` = always worker) |

**ThumbHash** is the default hash: ~25 bytes base64, encodes a blurred preview, aspect ratio, and alpha. **BlurHash** is opt-in (`formats` includes `blurhash`) for hosts whose UI already consumes BlurHash. BlurHash component counts default to a **4×3** basis: `x = 4`, `y = clamp(round(4 / aspectRatio), 1, 9)`, with `x` also clamped to 1–9.

**Dominant color** uses the downscaled RGBA buffer (see below): opaque pixels weighted by alpha; fully transparent pixels (`alpha = 0`) are ignored. Output is `#rrggbb`. **isDark** uses WCAG relative luminance with threshold **0.179** (same as contrast guidance for normal text). **textColor** is `#000000` or `#ffffff`, whichever yields higher contrast against the dominant color.

**Palette** (when `placeholders.palette` is true) runs a deterministic median-cut on the tiny buffer (up to five colors with weights). It ships in step 01; hosts keep it off by default.

`placeholders.enabled: true` is justified in [docs/stability.md](../docs/stability.md): computation is cheap, payloads are small, values appear only where file metadata already does, and hosts can disable hashes or the whole feature.

### Encoder implementation

ThumbHash and BlurHash **encoders are ported in-repo** from the reference MIT implementations (Evan Wallace ThumbHash, Wolt BlurHash TypeScript). License notices live in [docs/licenses.md](../docs/licenses.md). Runtime has **no new required dependency**; `thumbhash` and `blurhash` npm packages are **devDependencies** for reference decode in tests.

**Correctness (step 01 tests):**

- **ThumbHash:** encoder output bytes must match `thumbhash` `rgbaToThumbHash` byte-for-byte on the fixture set.
- **BlurHash:** decode the in-repo hash and the reference hash with `blurhash` `decode`; compared RGBA must agree within **±1** per channel on every pixel at decode size `max(width, 32)`.

Fixtures cover opaque, alpha, panorama, tall, 1×1, grayscale, CMYK JPEG, 16-bit PNG, HEIC (when Sharp supports it), and animated GIF first frame.

### Source image rules (processing steps, later)

Placeholders must match what the user sees first:

- **Images:** Sharp decode, EXIF `rotate()`, downscale to ≤100×100 preserving aspect (shrink-on-load), first frame for animated GIF/WebP; HEIC uses the existing conversion path.
- **Video:** the **same frame as the poster** (`selectPosterEncoder` / `thumbnailWidth` rules), honoring display rotation so portrait phone video is upright.
- **PDF:** page 1 only when `placeholders.pdf` is `existing` and normalize or a preset already rendered page 1; `render` may render for placeholder only when configured; `off` skips.

Recorded **width**, **height**, and **aspectRatio** (four decimal places) are display dimensions after orientation. Video uses display aspect including SAR.

Kinds without a cheap raster (audio, plain text, tabular, Office without a page) get `placeholder: null`.

### Timing (later steps)

Compute as the **first fast processing step** before heavy encodes; emit on progress SSE/JSON when stored. Optional **inline** compute at upload verification when `bytes ≤ inlineMaxBytes` (default 5 MiB until measured in a later step). Encoder failure **never** fails the file; `placeholder` stays `null`.

Respect `processing.imageMaxPixels` and Sharp `limitInputPixels`; use a per-step timeout.

### Storage

Placeholders depend on **content + orientation**, not per-file identity. Store compact JSON on the **1.7.0 content row** as `placeholder_json` with algorithm version `v: 1` (thumbhash, blurhash, colors, palette, dimensions, `source`). Deduplicated files reuse one payload. Well under 200 bytes typical; **database only**, not S3.

Rejected: tiny JPEG LQIPs in S3, per-item placeholder HTTP endpoints, backfill always reading originals when a thumbnail or poster exists.

### Exposure and privacy (later steps)

`FileRecord.placeholder?: Placeholder | null` on get, list, batch, search, progress, webhooks, and events (additive). MCP projections may include colors and dimensions; hashes optional per projection policy.

A ThumbHash is a recognizable low-res thumbnail. It appears only in **authorized** metadata surfaces (API, host webhooks, event log)—never in public delivery for private files, logs, or telemetry ([docs/security.md](../docs/security.md) in step 08). Hosts may set `FILEVORA_PLACEHOLDERS_ENABLED=false` or `formats: []` with `dominantColor: true` only.

### Client decoding (later step)

`filevora/client` helpers decode hashes in the browser without Node built-ins; tree-shaken apart from the upload client.

### Backfill (later step)

CLI `filevora placeholders backfill` and `reprocessFile({ placeholdersOnly: true })` compute from the **smallest sufficient existing version** (thumbnail WebP or poster), not the original when possible, recording `source`.

### Color filter (deferred)

`GET /files?color=#rrggbb` with CIELAB ΔE and `isDark` needs index-friendly columns on PG/MySQL/SQLite. **Not shipped in 1.9.0**; record as future work unless a later step proves cheap indexed queries on all three backends.

## Consequences

- Step 01: encoders, types, config, ADR, reference tests; no worker hook, DB column, or HTTP fields yet.
- Later steps add migration, compute, progress, API, client, backfill, telemetry, and docs per the 1.9.0 plan.