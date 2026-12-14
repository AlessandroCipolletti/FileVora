# Feature: Adaptive streaming output (HLS) for video (target release: Filevora 1.4.0)

You are working in the Filevora repository (`https://github.com/AlessandroCipolletti/Filevora`). Filevora is a stable 1.x library: a headless TypeScript SDK for the file lifecycle (resumable upload, S3 storage, BullMQ processing, signed delivery, descriptions, semantic search). It is in production inside Boostrad.

This feature ships in **Filevora 1.4.0**, a minor release. It builds on:

- **1.1.0**: trash and restore
- **1.2.0**: tenant usage and per-tenant quotas
- **1.3.0**: job management and the event log

If any of these is missing from the branch you start from, stop and tell the maintainer.

Everything must be additive and backward compatible under `docs/stability.md`.

## Goal

Let a host turn an uploaded video into an **HLS VOD package**: several renditions (for example 360p, 480p, 720p, 1080p), each split into short segments, with a master playlist (`.m3u8`) that lets the player switch quality based on bandwidth. Long videos start fast, seek instantly, and adapt to the network, instead of downloading one big MP4.

**Scope:**
- **In scope:** HLS **output** for **on-demand** video that was uploaded or imported into Filevora.
- **Out of scope** (state it in the docs and the ADR):
  - HLS or DASH **import** (unchanged; `POST /files/from-url` still rejects stream URLs)
  - live streaming
  - DRM and encryption (AES-128 / SAMPLE-AES / FairPlay / Widevine)
  - DASH output
  - server-side ad insertion
  - a player UI. Filevora still renders no UI.

Leave room in the design for DASH later (CMAF segments make that possible), but do not build it.

## Read first

- `docs/stability.md`, `adr/0030-experimental-features.md`, and the 1.1.0, 1.2.0, and 1.3.0 ADRs.
- `packages/filevora/src/processors/ffmpeg.ts`: `runFfmpeg` (timeouts, progress parsing, no shell, abort), `probeMedia`, `publishVideoPreset`, `publishRecipe`, `assertRecipe`.
- `packages/filevora/src/presets/catalog.ts`, `presets/schema.ts`, `presets/expand.ts`, `presets/publish.ts`: how `video-480p`, `video-720p`, `video-1080p`, `video-preview`, `poster`, `thumbnails`, and `sprites` are declared and published.
- `packages/filevora/src/transform/schema.ts` and `transform/apply.ts`: the operation list (`video.resize`, `video.crop`, `video.trim`, `video.poster`, `video.thumbnails`, `video.sprite`, …).
- `packages/filevora/src/ids.ts`: object keys `{tenantHash}/{fileId}_{version}.{ext}`.
- `packages/filevora/src/security/delivery.ts`, `security/token.ts`, `http/index.ts`: HMAC delivery tokens (`fileId`, `version`, `exp`, `salt`), `/content/:token`, `/public/:fileId/:version`, Range support, proxy vs S3 presigned.
- `packages/filevora/src/server/service.ts`:
  - `getDeliveryUrls()`, `signUrl()`, `signProxyUrl()`, `mintDownloadTicket()`
  - `deleteAssetObjects()`, which lists by the prefix `{tenant}/{fileId}_` and deletes each object with `Promise.all`
  - the variant-writing code
- `packages/filevora/src/storage/s3.ts`: `list`, `put`, `deleteObject`, multipart, and `signDownload`.
- The worker limits: `FILEVORA_JOB_TIMEOUT_SECONDS`, `FILEVORA_VIDEO_MAX_DURATION_SECONDS`, `FILEVORA_VIDEO_MAX_OUTPUT_HEIGHT`, `FILEVORA_WORKER_TEMP_DIR`, `FILEVORA_WORKER_TEMP_MAX_BYTES`, and concurrency.

## The central problem: one version is no longer one object

Today a version is a single S3 object with a single signed URL. An HLS package is a **tree**:

```
master.m3u8
360p/index.m3u8   360p/init.mp4   360p/seg_00001.m4s … seg_N.m4s
720p/index.m3u8   720p/init.mp4   720p/seg_00001.m4s …
…
```

A 1-hour video at 6-second segments is about 600 segments per rendition, so thousands of objects. The player fetches the master playlist, then a media playlist, then segments, all by **URIs written inside the playlists**. Every design decision below follows from this. Record them in an ADR.

### 1. Storage layout and atomic publish

- Store the package under the file's existing prefix, so the 1.0 cleanup already finds it:
  `{tenantHash}/{fileId}_hls/{packageId}/…`
- `packageId` is a new id for each encode. A re-encode (reprocess, retry, preset change) writes a **new** package, then switches the file's DB pointer to it in one update, then deletes the old package in the background. A player never sees a half-written or mixed package. A failed encode leaves the previous package live and untouched.
- Segments are uploaded **as they are produced**, not at the end, so worker temp disk stays bounded on long videos. Respect `FILEVORA_WORKER_TEMP_MAX_BYTES`, deleting local segments once uploaded. A failed job cleans up its partial package.
- **Deletion at scale.** `deleteAssetObjects` deletes objects one by one with `Promise.all`, which does not scale to thousands of segments. Add a batched prefix delete to the storage driver: S3 `DeleteObjects` in batches of 1000, with bounded concurrency, also implemented in the in-process emulator. Use it for:
  - purge (1.1.0)
  - permanent delete
  - retention
  - old-package cleanup

  Test it with a few thousand keys.

### 2. Encoding

- **Format.** HLS with **fMP4 / CMAF segments** (`-hls_segment_type fmp4`): H.264 video (High profile, broadly compatible level) and AAC-LC audio. fMP4 works in Safari, iOS, Android, and `hls.js`, and keeps DASH possible later. Document why not MPEG-TS. If you find a compatibility reason to offer TS as an option, add it as `segmentFormat: 'ts'`, not as the default.
- **Ladder.** The default renditions are 360p, 480p, 720p, and 1080p. **Never upscale**: drop renditions above the source height, and always keep at least one rendition at or below the source. Respect `FILEVORA_VIDEO_MAX_OUTPUT_HEIGHT`.
  - Bitrates come from a documented table (for example 360p ≈ 0.8 Mbps, 480p ≈ 1.4, 720p ≈ 2.8, 1080p ≈ 5), capped with `maxrate`/`bufsize`. Choose sensible values and document them.
  - Keep the aspect ratio, including portrait and vertical video, where the "height" naming must still make sense. Decide whether the ladder is defined on the short side, and document it.
- **Keyframe alignment.** Use a fixed GOP equal to the segment duration (`-g`, `-keyint_min`, `-sc_threshold 0`, or `force_key_frames`), so every rendition cuts at the same timestamps. Without alignment, quality switches stutter. Add a test that checks segment boundaries match across renditions.
- **Segment duration.** Default 6 s, configurable 2–10 s.
- **One pass when possible.** Encode all renditions from one decode with `filter_complex` + `split` + `scale`, or document why separate passes are needed. Report progress through the existing ffmpeg progress parsing, so progress events and the 1.3.0 job records show a real percentage.
- **Audio:**
  - one AAC rendition shared by all video renditions (a separate audio group), or muxed per rendition; choose and document;
  - a video without an audio track must work;
  - an audio-only source is not an HLS candidate in this release, and fails with a clear error.
- **Master playlist.** Correct `BANDWIDTH`, `AVERAGE-BANDWIDTH`, `RESOLUTION`, `CODECS`, `FRAME-RATE`. Add `#EXT-X-INDEPENDENT-SEGMENTS`, `#EXT-X-ENDLIST`, and `#EXT-X-PLAYLIST-TYPE:VOD`. Validate the output with a parser in tests, for example `m3u8-parser` as a dev dependency, plus `ffprobe` on segments.
- **Optional extras** (do them only if they are cheap and correct):
  - an I-frame playlist for trick play
  - linking the existing `sprites` WebVTT thumbnails in the docs for scrubbing previews
- **Long videos.** A 2-hour video must finish within the configured job timeout, or the docs must state exactly which limits to raise (`FILEVORA_JOB_TIMEOUT_SECONDS`, `FILEVORA_VIDEO_MAX_DURATION_SECONDS`, temp bytes). Add an HLS-specific timeout multiplier, or compute the timeout from the duration, if the existing timeout cannot fit both short and long jobs. Document the expected encode speed on a reference machine (see "Benchmark").
- **Hardware encoders** (VideoToolbox, NVENC, VAAPI) are out of scope. Keep the encoder configurable internally, so they can be added later.

### 3. Exposing HLS as a version, a preset, and a transform

- **New transform operation** `video.hls`, with `renditions?: number[]`, `segmentSeconds?: number`, `audio?: 'shared' | 'muxed'`, and `bitrates?: Record<number, number>` (validated, bounded). It joins the transform schema and the `assertRecipe` rules (no raw FFmpeg arguments, as today).
- **New built-in preset** `video-hls`, the default ladder. Hosts can combine it with `poster` and `sprites` in custom presets.
- **The result appears as one version** named `hls`, with mime `application/vnd.apple.mpegurl`, `bytes` = the total package size, `duration`, and an additive `hls` metadata object: renditions (height, width, bitrate, codecs), `segmentSeconds`, and `packageId`. Existing versions (`_original`, MP4 renditions, poster, …) are unaffected.
- **`media-library`** (Boostrad's ladder) does not change in this release. Note in the ADR whether HLS should join it in a future minor, as an opt-in option.

### 4. Delivery: signed, relative, and without rewriting playlists

Signed per-object URLs do not work for HLS: the playlists reference segments by relative URIs, and you cannot pre-sign thousands of URLs and keep the playlists static. Use a **package-scoped token carried in the path**:

```
/content/hls/{token}/master.m3u8
/content/hls/{token}/720p/index.m3u8
/content/hls/{token}/720p/seg_00042.m4s
```

- The token is an HMAC over `fileId`, `packageId`, `exp`, and the file's URL `salt`, with the same key rotation as today, and it authorizes **every path under that package**. Playlists are written with **relative** URIs, so the player resolves segments under the same token path, and **no playlist is rewritten per request**. Validate the sub-path strictly: an allowlist of file names and extensions, no `..`, nothing outside the package.
- **Public files:** `/public/{fileId}/hls/master.m3u8` and the relative paths below it.
- **Segment bytes.** Choose between streaming them through Filevora (proxy) or answering with a 302 to a short-lived S3 presigned URL (redirect). Make it configurable as `hls.segmentDelivery: 'redirect' | 'proxy'`.
  - Recommend `redirect` as the default for bandwidth, and document that bucket CORS must allow the player's origin.
  - Playlists are always served by Filevora: they are small, and serving them keeps the relative-path scheme working.
  - Test that `hls.js` and native players follow the redirect. At minimum, test the HTTP semantics, and document browser behavior.
- **Token lifetime.** A viewer can watch for longer than the normal delivery TTL, and every segment request after `exp` would fail mid-playback. Add `hls.urlTtlSeconds` (`FILEVORA_HLS_URL_TTL_SECONDS`, default e.g. 4 hours, maximum 24 hours) separate from the normal TTL. Document that a player must request a fresh master URL to keep watching beyond it. Explain in the ADR why longer tokens are acceptable here, and what revocation still does.
- **Revocation and trash.** HLS tokens include the URL salt, so `revoke-urls`, trash (1.1.0), and visibility changes invalidate them like any other delivery URL. A redirected segment URL already handed to a player stays valid until its short S3 TTL ends. Keep that TTL short (for example 5 minutes), and document it.
- **Caching headers:**
  - segments and init files: `Cache-Control: private, max-age=…, immutable` (`public` for public files);
  - playlists: a shorter max-age;
  - `Content-Type`: `application/vnd.apple.mpegurl` for playlists and `video/mp4` / `video/iso.segment` for segments, whichever players accept best;
  - support `Range` on segments, as the existing content route does.
- **`getDeliveryUrls()`** returns the HLS master URL for the `hls` version. The URL is additive, and its shape is documented.
- **Access logging and `last_accessed_at`** must not be updated on every segment request. That would turn a 1-hour view into thousands of database writes. Update them at most on the master playlist request, or with a short debounce. Document it.

### 5. Interplay with 1.1.0, 1.2.0, and 1.3.0

- **Trash (1.1.0):**
  - a trashed file's HLS stops playing (the token salt rotates);
  - restore keeps the package;
  - purge removes the whole package prefix with the batched delete.
- **Usage (1.2.0):** HLS bytes count as version bytes (`storage.versionBytes`), not toward the quota (the quota counts originals). Document that HLS roughly doubles a video's stored size, as an operator cost note.
- **Jobs and events (1.3.0):**
  - HLS encoding is its own job type (`hls`), with progress, cancel, retry, and `reprocessFile` support;
  - retry and reprocess write a new package and switch atomically;
  - events: `processing.completed` / `processing.failed` as today, plus, if useful, a version-level detail in the payload saying the `hls` version is ready (additive);
  - stored event payloads still carry no URLs.

## Configuration (additive, `FILEVORA_*` naming)

| Option | Env var | Default | Notes |
| --- | --- | --- | --- |
| `hls.defaultRenditions` | `FILEVORA_HLS_RENDITIONS` | `360,480,720,1080` | Never upscaled |
| `hls.segmentSeconds` | `FILEVORA_HLS_SEGMENT_SECONDS` | `6` | 2–10 |
| `hls.segmentDelivery` | `FILEVORA_HLS_SEGMENT_DELIVERY` | `redirect` | `redirect` or `proxy` |
| `hls.urlTtlSeconds` | `FILEVORA_HLS_URL_TTL_SECONDS` | `14400` | Maximum 86400 |
| `hls.segmentUrlTtlSeconds` | `FILEVORA_HLS_SEGMENT_URL_TTL_SECONDS` | `300` | The S3 presign TTL for redirected segments |
| `hls.bitrates` | `FILEVORA_HLS_BITRATES` (JSON) | documented table | Validated and bounded |

Update the Zod schema, the env mapping, `schemas/config.schema.json`, `docs/configuration.md`, `.env.example`, the init templates, and the safe-defaults table in `docs/stability.md`.

## Stability status: ship as `experimental`

HLS adds new URL shapes, a new token type, new config, and encoding defaults that real players and real long videos may prove wrong. Ship `hlsOutput` with status **`experimental`** in 1.4.0 (ADR 0030 mechanism): the routes, the `video.hls` operation, the `video-hls` preset, the config, and the `hls` version metadata. Label it in the README, `llms*.txt`, the skill, the reference docs, and JSDoc (`@experimental`). Promote it to `tested`/stable in a later minor once it has run in production. Record the promotion criteria in the ADR.

## Public API summary (all additive, all experimental)

- **Transform operation:** `video.hls`.
- **Preset:** `video-hls`.
- **Version:** `hls` (mime `application/vnd.apple.mpegurl`, with `hls` metadata).
- **HTTP:**
  - `GET /content/hls/:token/*` (playlists, init, segments)
  - `GET /public/:fileId/hls/*`
  - add them to the route table with strict sub-path patterns, extend the route-ordering test, and make sure they cannot collide with `/content/:token` or `/public/:fileId/:version`.
- **SDK:**
  - `getDeliveryUrls()` includes the HLS master URL;
  - add `files.getHlsUrl(fileId, { expiresIn?, baseUrl? }, ctx)` as a convenience, if it is clearer than reading the versions map.
- **Authorization:** minting the URL uses the existing delivery operation. The segment and playlist routes are token-authorized, like `/content/:token` today.
- **Client and React:** no player. Optionally, a tiny `filevora/react` helper `useHlsSource(client, fileId)` that returns `{ src, type, refresh }` and refreshes the master URL before `exp`. Implement it only if the client already fetches delivery URLs. Otherwise, document the pattern.
- **CLI:** `filevora hls inspect <fileId> --json` (renditions, segment count, bytes, package id), and `filevora reprocess <fileId> --preset video-hls` through the 1.3.0 command.
- **MCP:** read-only. Include HLS rendition metadata in file lookups, and do not add encode tools.

## Documentation

- **`docs/hls.md`**, covering:
  - what HLS gives you, and when to use it vs a single MP4 (long videos, mobile networks; not 5-second clips)
  - the ladder and bitrates, and no upscaling
  - fMP4 vs TS
  - keyframe alignment
  - storage cost
  - limits to raise for long videos
  - delivery (token-in-path, relative playlists, redirect vs proxy, bucket CORS for redirect, token TTL and refresh, revocation behavior and its limits)
  - caching and CDNs (what a CDN can cache and what it cannot, given the tokens)
  - player examples: native `<video>` on Safari/iOS, `hls.js` elsewhere, with a short snippet that renders no UI of its own
  - interplay with trash, usage, and jobs
  - out of scope
- **`docs/agents/hls.md`**: the short agent version.
- **Skill:** add a need → feature row: "long videos / adaptive streaming / m3u8" → `video-hls`, experimental, needs FFmpeg. Add stop conditions:
  - a request for HLS **import**, live streaming, or DRM
  - promising HLS as stable while it is experimental
- **Other docs:**
  - README feature list (marked experimental)
  - `llms.txt` and `llms-full.txt`
  - `docs/presets.md` and `docs/agents/presets.md`
  - `docs/agents/transform.md`
  - `docs/access-control.md` (the new token type)
  - `docs/compatibility.md` (FFmpeg version requirements for fMP4 HLS: verify the minimum and document it; doctor checks it)
  - `docs/limitations.md`
  - `docs/agents/production-checklist.md` (CORS, TTLs, worker sizing, timeouts)
  - OpenAPI and the reference pages
  - doc pages for any new error code, for example `HLS_UNSUPPORTED_SOURCE`
- **Manifest:**
  - add `hlsOutput` with status `experimental` and a note
  - add `hls_output` to `filevora.integration.json` and to the integration ↔ capabilities mapping
  - regenerate with `pnpm manifest`
- **Doctor:**
  - check that FFmpeg supports the needed muxer, codec, and options (`hls` muxer with fmp4, `libx264`, `aac`)
  - warn when the job timeout or the maximum duration is too low for the configured segment and ladder settings to finish a typical long video
- **ADR** (next free number): every decision above, the rejected alternatives (per-request playlist rewriting, presigning every segment in the playlist, MPEG-TS default, query-string tokens, DASH now), and the promotion criteria out of `experimental`.
- **`CHANGELOG.md`, `Unreleased` (to be released as 1.4.0):**
  - Added (experimental): HLS output
  - Added: batched prefix deletion in the storage driver
  - Changed: none

## Benchmark

Add to `docs/benchmarks/` the encode time and the output size for a 10-minute 1080p sample, and an extrapolation for 1 and 2 hours, on the CI runner and on the maintainer's reference machine if available. Do not commit large media. Generate the sample with FFmpeg (`testsrc2` + `sine`) at test time.

## Tests

Name files by topic (`hls-encode.test.ts`, `hls-delivery.test.ts`, `hls-storage.test.ts`, …). Generate the inputs with FFmpeg at test time (short clips, e.g. 20–30 s, with varied resolution, portrait, no audio, and odd frame rates). Cover at least:

1. `video-hls` produces a valid master playlist and media playlists that parse, with correct `BANDWIDTH`, `RESOLUTION`, and `CODECS`, plus `#EXT-X-ENDLIST`. The segments and init files are probed by `ffprobe`.
2. No upscaling: a 480p source yields only renditions ≤ 480p. A portrait source follows the documented rule.
3. Keyframe alignment: segment boundaries are identical across renditions, within tolerance.
4. A source without audio works. An audio-only source fails with the documented error.
5. Atomic publish: a re-encode writes a new package and switches the pointer. During the re-encode the old package still plays. A failed re-encode leaves the old package intact. The old package is deleted afterwards.
6. Temp disk stays bounded while encoding: segments are uploaded and removed incrementally.
7. Delivery:
   - the token authorizes every path inside its package and nothing else (path traversal, other packages, other files, and expired tokens are all rejected)
   - `revoke-urls`, trash, and visibility change invalidate the token
   - public files work without a token
   - redirect mode returns 302 to a presigned URL with the short TTL
   - proxy mode streams with `Range` support
8. Headers: content types and cache headers are correct for playlists, init files, and segments.
9. `last_accessed_at` is not written per segment.
10. The batched prefix delete removes a few thousand keys correctly on the emulator and on MinIO (service job). Purge and permanent delete remove the whole package.
11. Jobs and events: the `hls` job reports progress and can be cancelled, retried, and reprocessed. Event payloads contain no URLs.
12. Usage: HLS bytes appear in `storage.versionBytes` and not in `quota.usedBytes`.
13. Doctor detects a missing fmp4 HLS capability using a fake FFmpeg, and warns about the timeout and duration limits.
14. The doc-honesty tests pass, including the experimental labels everywhere.
15. Optional: a headless-browser check (Playwright, already used in the repo if available) that plays a few seconds with `hls.js` and observes a quality switch. Skip it with a reason if no browser is available.

## Ground rules

- Additive only. No renames or removals. No change to existing versions, presets (including `media-library`), defaults, routes, error codes, or payload schemas.
- No raw FFmpeg arguments from requests. No shell. Use the existing `runFfmpeg` conventions.
- Never publish. Never run `pnpm release`. Do not change the package version. The maintainer releases 1.4.0.
- Edit `capabilities.hand.json` and regenerate. Never edit generated files by hand.
- `pnpm run ci`, `pnpm test` (with `REDIS_URL`), `pnpm test:docker`, and `pnpm run recipes` must pass.
- Commit in logical steps, in this order:
  1. batched prefix delete in the storage driver
  2. the HLS encoder and the ladder
  3. package storage and atomic publish
  4. the transform op, the preset, and the version metadata
  5. delivery routes and tokens
  6. jobs, events, and usage integration
  7. doctor and CLI
  8. docs, manifest, skill, and benchmark
  9. CHANGELOG

## Final report

At the end, report:

- what changed, per commit
- the final ladder, bitrates, and FFmpeg arguments, as generated
- the benchmark numbers
- the minimum FFmpeg version required
- every deviation from this prompt and why
- open questions for the maintainer, for example: should `media-library` gain an HLS option, and what criteria will promote HLS out of `experimental`?
