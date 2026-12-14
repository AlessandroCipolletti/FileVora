# ADR 0036: Experimental HLS output

Status: Accepted  
Date: 2026-12-14  
Related: [ADR 0023](0023-stored-s3-redis.md), [ADR 0030](0030-experimental-features.md), [ADR 0032](0032-stability-policy.md), [ADR 0033](0033-trash-and-restore.md), [ADR 0034](0034-tenant-usage-and-quotas.md), [ADR 0035](0035-jobs-and-event-log.md)

## Context

Filevora 1.3 delivers video as single MP4 versions: one S3 object, one signed URL. Long videos then download as one large file, start slowly, seek poorly on slow networks, and never adapt to bandwidth. Hosts asked for adaptive streaming of uploaded videos.

An HLS VOD package is not one object but a tree: a master playlist, one media playlist per rendition, an init segment per rendition (fMP4), and hundreds of media segments per rendition. A 1-hour video at 6-second segments has about 600 segments per rendition, so a package has thousands of objects. The player fetches the master playlist, then a media playlist, then segments, **by URIs written inside the playlists**. Every decision below follows from that.

Constraints: the release (1.4.0) is an additive minor under [ADR 0032](0032-stability-policy.md); object bytes live in S3 or MinIO and jobs on BullMQ ([ADR 0023](0023-stored-s3-redis.md)); trash ([ADR 0033](0033-trash-and-restore.md)), usage ([ADR 0034](0034-tenant-usage-and-quotas.md)), and jobs/events ([ADR 0035](0035-jobs-and-event-log.md)) must keep working; no raw FFmpeg arguments from requests and no shell; no binary downloads; the tenant comes only from the host's `authenticate`.

Out of scope for this decision: HLS or DASH import (`POST /files/from-url` still rejects stream URLs), live streaming, DRM and encryption (AES-128, SAMPLE-AES, FairPlay, Widevine), DASH output, server-side ad insertion, a player UI, and hardware encoders.

## Decision

### Experimental status

The whole feature ships as **experimental** ([ADR 0030](0030-experimental-features.md)): the `video.hls` transform operation, the `video-hls` preset, the `hls` version and its metadata, the two delivery routes, the `hls.*` configuration and `FILEVORA_HLS_*` variables, `files.getHlsUrl`, `files.getHlsInfo`, the `HlsVersionDetails` / `HlsUrlResult` / `HlsInfo` types, job type `hls`, `filevora hls inspect`, `filevora reprocess --preset`, the MCP tool `get_hls_info`, and the doctor checks `ffmpeg-hls` / `hls-limits`. Every public symbol carries `@experimental`; routes and env vars carry `experimental: true`. The capability flag `hlsOutput: "experimental"` and the labels in the README, `llms*.txt`, the skill, and `filevora.integration.json` land together (release step 08b) because the doc-honesty tests tie them. New URL shapes, a new token type, and encoding defaults that real players and long videos may prove wrong are exactly what ADR 0030 exists for.

Batched prefix deletion (`StorageDriver.deleteObjects`, optional) is **not** experimental: it is a general storage improvement used by purge, permanent delete, retention, and transform replace as well.

### Encoding

- **Format.** fMP4/CMAF segments by default (`-hls_segment_type fmp4`), MPEG-TS optional (`segmentFormat: 'ts'`). H.264 High profile (`libx264`, `yuv420p`, `-preset veryfast`, bitrate-targeted, no CRF) and AAC-LC 128 kb/s stereo 48 kHz. Each rendition gets the lowest H.264 level ≥ 3.0 that fits its frame size, macroblock rate, `maxrate`, and `bufsize` (ITU-T H.264 Table A-1, High-profile factor); `-level` and the `CODECS` string agree. A frame no level up to 5.2 can carry is dropped; if none remain, `HLS_UNSUPPORTED_SOURCE`.
- **Ladder on the short side.** Default 360/480/720/1080. A label is the short side in pixels, so `720p` is 1280×720 landscape and 720×1280 portrait: the same pixel budget per label whatever the orientation, and the label players show stays meaningful for vertical video. Display size accounts for rotation metadata. **Never upscale**: drop renditions above the source's short side or `processing.videoMaxOutputHeight`; if none remain, write one rendition at the (capped, even) source size. Short side under 16 px is `HLS_UNSUPPORTED_SOURCE`.
- **Bitrates.** Table by short side (360: 0.8, 480: 1.4, 720: 2.8, 1080: 5, 1440: 9, 2160: 16 Mb/s), `maxrate` 1.1×, `bufsize` 2×. Other short sides scale 5 Mb/s at 1080p by pixel count, clamped to 0.2–20 Mb/s. Overridable in config and per operation (bounded 0.1–50 Mb/s).
- **One FFmpeg pass.** One decode, `filter_complex` `split` + `scale` per rendition, one `hls` muxer with `-var_stream_map`. Progress comes from the existing `-progress pipe:1` parsing. The argument array is built from validated numbers and enums only; server paths are refused if they start with `-` or contain `%`.
- **Keyframe alignment.** Fixed GOP of `round(fps × segmentSeconds)` frames, `-keyint_min` equal, `-sc_threshold 0`, and `-force_key_frames expr:gte(t,n_forced*S)`. Every rendition cuts at the same timestamps, so switching never stutters. Segment length 6 s default, 2–10 s. Frame rate kept up to 60 fps (higher → 60, unknown → 30).
- **Audio.** Default `shared`: one AAC rendition in audio group `aud`, referenced by every video rendition (no duplicated audio bytes; supported by Safari, hls.js, and video.js). `muxed` is offered for legacy players. Sources without audio work (no audio group). Audio-only sources fail with `HLS_UNSUPPORTED_SOURCE`. Only the first audio track is packaged.
- **Metadata.** Source tags and chapters are dropped (`-map_metadata -1 -map_chapters -1`) so location and device data never reach public segments.
- **Master playlist rewritten once at publish time.** FFmpeg does not write `FRAME-RATE` or `#EXT-X-INDEPENDENT-SEGMENTS` in the master, writes `CODECS` only in some versions, and names the audio group `group_aud`. After FFmpeg exits, the SDK parses FFmpeg's master and writes the published one: `#EXT-X-INDEPENDENT-SEGMENTS`, measured `BANDWIDTH`/`AVERAGE-BANDWIDTH`, `RESOLUTION`, `FRAME-RATE`, `CODECS` (from the plan when FFmpeg left it out), the audio group, variants in ascending bandwidth, `#EXT-X-VERSION:7` (fMP4) or `6` (TS). Media playlists are uploaded as FFmpeg wrote them. Nothing is rewritten per request.
- **Encoder profile internal.** The encoder choice lives in one internal profile (`HlsEncoderProfile`), not in public config, so hardware encoders can be added later without a config break.
- **FFmpeg version.** 4.2 is the oldest release with every muxer feature used (`name:` and `default:yes` in `-var_stream_map`), established by reading FFmpeg's release-branch sources; 6.1+ is recommended; development used 9.1. `filevora doctor` checks the muxer, fMP4, `libx264`, `aac`, and the version.

### Storage layout and atomic publish

- Package prefix `{tenantHash}/{fileId}_hls/{packageId}/` under the file's existing `{fileId}_` prefix, so purge finds it with the same prefix listing as every other object of the file. Objects: `master.m3u8`, and per rendition (`{short}p` or `audio`) `index.m3u8`, `init_N.mp4` (FFmpeg names init files by variant index), `seg_NNNNN.m4s` or `.ts`.
- **A new `packageId` per encode.** Segments are uploaded while FFmpeg runs (a segment is complete once a later one exists, or at exit), deleted locally after upload; media playlists and the master go last. Before switching, the package is checked complete: every playlist and segment the playlists name was uploaded and every media playlist ends with `#EXT-X-ENDLIST`.
- **Atomic DB pointer.** The `hls` version row (`name = 'hls'`, `recipe_id` = preset name, `storage_key` = the master, `bytes` = whole package, `metadata_json` with package id, renditions, segment format, audio mode, and segment count) is replaced in one SQL transaction that first locks the file row (`SELECT … FOR UPDATE` on PostgreSQL/MySQL; SQLite serializes writers). Concurrent publishes leave exactly one row and one package. The nullable `metadata_json` column is added to `filevora_asset_versions` additively. Readers detect the column from the database catalog and select `NULL` while it is missing, so a host with `FILEVORA_AUTO_MIGRATE=false` can deploy 1.4.0 before `filevora migrate` (rolling upgrade, `docs/stability.md`); only publishing a package requires it (`INVALID_CONFIG`).
- **Old package deleted after commit.** Failures are swallowed and reconciled by a **stale-package sweep** inside every cleanup run: packages other than the current one are deleted once their newest object is older than one hour, unless an `hls`, `preset`, or `transform` job of the file is active. Candidates are live files with an `hls` row, an `hls` job, or a `files.preset` naming a custom preset that combines stills with `video.hls` (a `preset` job, so a crash during its first publish leaves neither row nor `hls` job). The sweep reads the current package from both `metadata_json` and `storage_key`, so unreadable metadata never exposes the live package.
- **Failure or cancel** deletes the new prefix; the previous package and row stay intact. Readers always see the old package or the new one.
- **Batched deletes.** `DeleteObjects` in batches of 1000 keys with bounded concurrency and per-key error reporting; drivers without it, and gateways answering `NotImplemented`, fall back to bounded single deletes. Prefix guards refuse bucket-wide and tenant-wide prefixes.

### Delivery

- **Token in the path, package-scoped.** Private: `GET /content/hls/{token}/{subPath}`. Public: `GET /public/{fileId}/hls/{subPath}`. One token authorizes every object of one package, so the playlists keep **relative** URIs and the player resolves them under the same token. The token is `base64url(payload).HMAC-SHA256` over `{ v: 1, f: fileId, p: packageId, exp, s: url_salt, vis: visibility }`, with MAC input `"filevora.hls.v1." + payload` (domain separation: an HLS token never verifies at `/content/:token` and vice versa; the existing tokens sign a base64url body, which cannot contain `.`). Verified against every signing secret (rotation), MAC before JSON parse, constant-time compare, length and charset bounds. The tenant comes from the file row.
- **Strict sub-path allowlist** (`master.m3u8`, `{NNNp|audio}/index.m3u8`, `init[_N].mp4`, `seg_NNNNN.m4s|ts`), checked raw before any crypto, database, or storage access. Any other path, encoded separator, or **query string** is `DELIVERY_NOT_FOUND`.
- **Per-request checks, no per-request writes.** Each request reads the file row and current package in one query: salt or visibility changed → `DELIVERY_REVOKED`; package replaced → `DELIVERY_REVOKED`; file trashed, deleted, or without a package → `DELIVERY_NOT_FOUND`; public route on a non-public file → `DELIVERY_PRIVATE`. `last_accessed_at` is written only on `master.m3u8`.
- **Segment delivery** `hls.segmentDelivery`: `redirect` (default) answers `302` to an S3 presigned GET valid `hls.segmentUrlTtlSeconds` (default 300 s); `proxy` streams with Range support. Redirect is the default because it keeps video bytes off the app server; playlists are always served by Filevora (small, and serving them keeps the relative scheme working).
- **Caching.** Playlists `private, max-age=5` / `public, max-age=60`. Redirects `{scope}, max-age=min(ttl − 30, 240 private | 60 public)` so no client reuses an expired `Location`. Proxied objects `private, max-age=31536000, immutable` (the token pins the package, so the bytes behind a private path never change) and `public, max-age=60` (public paths carry no package id; a reprocess and a visibility change must reach shared caches quickly). Content types `application/vnd.apple.mpegurl`, `video/iso.segment`, `video/mp4`, `video/mp2t`; `nosniff`.
- **Token lifetime.** `hls.urlTtlSeconds`, default 4 hours, max 24 hours, separate from the 15-minute default delivery TTL. A viewer watches for longer than a download takes, and an expired token stops playback at the next segment. Longer tokens are acceptable here because the token is read-only and scoped to one package of one file, and because revocation still works server-side for every request: `revokeUrls`, trash, visibility changes, and a new package invalidate it immediately. What revocation cannot reach is an S3 presigned segment URL already handed to a player (≤ 300 s by default; `proxy` closes that gap) and bytes already in a viewer's own browser cache. Players that need longer sessions fetch a fresh master URL.
- **Existing surfaces.** `getDeliveryUrls().versions.hls.url` (and `variants.hls`) is the master URL, with an additive `hls` detail. `GET /public/{fileId}/hls` redirects to `hls/master.m3u8` for a public file. `/content/{token}` for a version-`hls` package answers `DELIVERY_NOT_FOUND` pointing to `getHlsUrl`. A pre-1.4 custom version literally named `hls` (not an HLS mime) keeps its old behaviour on every route.

### Jobs, events, usage, trash

- **Job type `hls`** for HLS-only work: upload with `video-hls` (or a custom preset whose only operation is `video.hls`), `process()`, a lone `video.hls` transform, `reprocessFile({ preset: 'video-hls' })`, restore. Payload `{ schemaVersion: 1, preset, hls: <validated options>, onlyFailed }`, re-validated by the worker. Progress follows the encode; cancel stops FFmpeg (recorded pid) and is checked again inside the switch transaction; retry re-runs the same options; a failed or cancelled `hls` job leaves `partially_ready` when other versions remain. Custom presets that combine stills with `video.hls` stay `preset` jobs.
- **Events.** `processing.completed` / `processing.failed` as for any job; webhook bodies carry `versions.hls.url` (master URL) and `versions.hls.hls`; stored events keep the detail without URLs.
- **Usage.** Package bytes count in `storage.versionBytes`; quotas count originals only (Option A of ADR 0034) and are unchanged.
- **Trash.** Trash rotates the salt (private HLS URLs die), cancels `hls` jobs; restore keeps the package and re-queues an interrupted job; purge deletes the whole `{fileId}_` prefix with the batched delete.

### Transform operation and presets

- `video.hls` `{ renditions?, segmentSeconds?, audio?, segmentFormat?, bitrates? }`, validated by Zod at the API and again without Zod in the worker. In `files.transform` it must be the only operation. It adds the `hls` version to the same file.
- Built-in preset `video-hls` (family `video`, one output `hls`). Custom presets may hold one `video.hls` alone or with frame stills (`video.poster`, `video.thumbnails`, `video.sprite`), never with video edits; the version is always `hls`.
- `media-library`, `web-optimized`, and every other preset are unchanged.

### Deferred

- **I-frame playlists** (`EXT-X-I-FRAME-STREAM-INF`). Not cheap with the one-pass encoder: FFmpeg's `hls` muxer only offers the `iframes_only` flag, which turns a media playlist itself into an I-frame playlist, so I-frame playlists next to the normal ones would need another muxer output or hand-written byte-range playlists per rendition, and nothing here could test trick play in a player. The docs recommend the existing `sprites` WebVTT thumbnails for scrubbing previews.
- **`useHlsSource` React hook.** The prompt allowed it only if the client already fetches delivery URLs. The browser client has no public delivery method (`client.history()` refetches URLs only for uploads of the current page session), so the hook would need a new client API; the docs show the host fetching `versions.hls.url` from its own `POST /files/:fileId/delivery` handler and refreshing before `expiresAt` instead.
- **Headless-browser playback test** (Playwright + hls.js, quality switch). The repository has no browser test runner or browser binaries, and adding one means downloading browsers at install or CI time. 1.4.0 tests the HTTP semantics players rely on (relative URIs under the token path, 302 redirects, Range, content types, CORS-relevant headers) and parses every playlist; browser playback is a promotion criterion below.
- **Temp-disk cap.** Segments are deleted locally after upload, but there is no backpressure on FFmpeg and `FILEVORA_WORKER_TEMP_MAX_BYTES` is not enforced (as for every other processor); the original is downloaded whole. Documented, not solved.

## Rejected alternatives

**Per-request playlist rewriting.** Serve playlists by reading them from storage and rewriting every URI into its own signed URL on each request. It costs CPU and a storage read on every playlist request, makes playlists uncachable (the bytes differ per viewer and per minute), and puts a credential into every line. With a token in the path and relative URIs the stored playlists are already correct for every viewer.

**Presigning every segment inside the playlist.** Write S3 presigned URLs for every segment into the media playlists (at publish time or per request). A 2-hour video means thousands of signatures per playlist request; presigned URLs expire, so a long viewing session breaks mid-playback unless the playlist is re-fetched and re-signed; and a playlist full of short-lived credentials cannot be cached or stored. The redirect mode presigns lazily, one segment at a time, only when the player asks for it.

**MPEG-TS as the default.** TS adds per-packet overhead (larger segments), cannot be referenced by a future DASH manifest (CMAF fMP4 can), and modern players (Safari, hls.js, video.js 8) handle fMP4. TS stays available as `segmentFormat: 'ts'` for legacy players.

**Query-string tokens** (`master.m3u8?token=…`). Relative URIs in a playlist do not inherit the query string: `seg_00042.m4s` resolved against `…/index.m3u8?token=x` drops the token. Playlists would then have to be rewritten per request, which brings back the first rejected alternative. Query strings also reach access logs, analytics, and `Referer` headers more often than paths. HLS routes therefore refuse any query string.

**DASH now.** A second manifest format doubles the packaging, delivery, and test surface for players that already play HLS (hls.js covers browsers without native HLS). CMAF fMP4 segments keep the door open: a later DASH manifest can reference the same segments.

## Consequences

- Storage per video roughly doubles (the full default ladder targets about 10.1 Mb/s including audio, about 4.6 GB per hour); bytes appear in `storage.versionBytes`, not in quotas.
- A long video is thousands of objects (about 6 000 for 2 hours at 6 s with the default ladder), with matching PUT, LIST, and DELETE costs; batched deletes keep purge and replacement bounded.
- Browser players in redirect mode need bucket CORS for `GET`/`HEAD`; a player page on a different origin than the API sees `Origin: null` after the cross-origin redirect.
- Each HLS request costs one indexed database read (no write); a busy viewer issues one request per segment.
- Reprocessing, revoking, trashing, or changing visibility ends every outstanding private HLS URL; players must fetch a new master URL. Public HLS URLs are stable but can serve a mix of old cached playlists and new segments for up to about 60 seconds during a reprocess.
- Encode time grows with duration and ladder; long videos need `FILEVORA_VIDEO_MAX_DURATION_SECONDS` and `FILEVORA_JOB_TIMEOUT_SECONDS` raised together (doctor `hls-limits` estimates the timeout).
- HDR/10-bit sources are converted to 8-bit without tone mapping.
- Browser playback is not part of the automated tests; HTTP semantics, playlist structure (`m3u8-parser`), and segment validity (`ffprobe`) are.

## Open question: HLS in `media-library`

`media-library` (Boostrad's ladder: `HD`/`STD`/`SD` MP4) does not change in 1.4.0. A future minor could add an opt-in option (for example a `media-library` variant or a flag) that also writes the `hls` version, so a product can stream long videos without a second job. That should wait until HLS is promoted out of experimental, because `media-library` is covered by the stability promise and must not depend on experimental behaviour. It must stay opt-in: HLS roughly doubles storage per video, and the existing MP4 versions remain the download and editing format. Until then, hosts add HLS per file with `reprocessFile(fileId, { preset: 'video-hls' })` next to `media-library`.

## Promotion criteria (experimental → tested)

`hlsOutput` moves to `tested` in a later minor when all of these hold:

1. At least one minor release in production with no breaking change to option names, routes, the token format, or the `hls` metadata shape.
2. Browser playback verified in CI (Playwright with hls.js on Chromium, quality switch and seek), plus a recorded manual check on Safari / iOS native playback, in redirect and proxy mode.
3. A decision on I-frame playlists (ship them, or record that WebVTT sprites are the supported scrubbing aid).
4. CDN guidance validated against at least one real CDN in front of public and private HLS.
5. Encode benchmark on two hardware classes (for example a small x86 cloud worker and an ARM machine), and the doctor's `hls-limits` estimate checked against it.
6. No open data-loss or orphaned-object bug in publish, the stale-package sweep, purge, or concurrent publishes.
7. The `hls.segmentDelivery` default (`redirect`) confirmed by production use, including bucket CORS behaviour.
8. The FFmpeg minimum (4.2) confirmed by running the HLS tests on at least the oldest supported distribution package, or the minimum raised.
9. The temp-disk behaviour (no backpressure, `FILEVORA_WORKER_TEMP_MAX_BYTES` not enforced) either fixed or accepted and documented as permanent.

Promotion follows ADR 0030: update `capabilities.hand.json`, drop the experimental markers and allowlist entry, run `pnpm manifest`, and record it in the CHANGELOG.
