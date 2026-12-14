# HLS output (experimental)

**Experimental** since 1.4.0: excluded from the 1.x semver promise ([ADR 0030](../../adr/0030-experimental-features.md)); names, defaults, and routes may change in a minor. Tell the user it is experimental before you wire it in. Full guide: [docs/hls.md](../hls.md). ADR: [0036](../../adr/0036-hls-output.md).

## When to use it

| Host need | Do |
| --- | --- |
| Long videos, mobile networks, adaptive quality, "m3u8", "streaming" of uploaded VOD | `video-hls` preset or `video.hls` transform |
| Short clips (< ~1 min), downloads, one playable MP4 | Keep `web-optimized` / `video-720p` / `media-library`; HLS adds cost for nothing |
| Poster or scrubbing thumbnails too | Custom preset combining `video.hls` with `video.poster` / `video.sprite`, or a second transform; scrubbing = `sprites` (`sprite-vtt`) |

Needs FFmpeg ≥ 4.2 (6.1+ recommended) with `hls` muxer + fMP4, `libx264`, `aac` on the worker. Check `npx filevora doctor --json` (`ffmpeg-hls`, `hls-limits`, `hls-schema`). With `FILEVORA_AUTO_MIGRATE=false`, run `npx filevora migrate` first: HLS needs the 1.4.0 column `filevora_asset_versions.metadata_json`.

## Exact calls

| Need | Call |
| --- | --- |
| HLS at upload | `createUpload({ …, preset: 'video-hls' }, ctx)` · client `upload(file, { preset: 'video-hls' })` (video only) |
| Add HLS to an existing file, keep its versions | `files.reprocessFile(id, { preset: 'video-hls' }, ctx)` · `POST /files/:fileId/reprocess` `{ "preset": "video-hls" }` · `filevora reprocess <id> --tenant <t> --preset video-hls` |
| Force a new package | add `onlyFailed: false` (CLI `--all-versions`) |
| Custom ladder | `POST /files/:fileId/transform` `{ "operations": [{ "op": "video.hls", "renditions": [360, 720], "segmentSeconds": 4 }] }` |
| Player URL (server) | `files.getHlsUrl(id, { baseUrl }, ctx)` → `{ url, expiresAt, packageId }`, or `getDeliveryUrls(...).versions.hls.url` |
| Player URL (browser) | Host calls its `POST /files/:fileId/delivery` and reads `versions.hls.url` (no client/React helper) |
| Metadata | `files.getHlsInfo(id, ctx)` · `filevora hls inspect <id> --tenant <t> --json` · MCP `get_hls_info` |
| Job | type `hls` in `listJobs`; cancel/retry as any job |

Player: the host page gets `versions.hls.url` from its own handler and uses `<video src>` where `video.canPlayType('application/vnd.apple.mpegurl')` is truthy (Safari/iOS), else `hls.js` (`new Hls()`, `loadSource(url)`, `attachMedia(video)`). Refresh the URL a few minutes before `versions.hls.expiresAt` and on a fatal 403 (expired, revoked, or replaced package), then seek back. Copy the complete snippet from [docs/hls.md](../hls.md#other-browsers-hlsjs-with-token-refresh); it is host code, renders no UI, and is not browser-tested here. Do not add a player UI unless the user asks for one.

`video.hls` options: `renditions` (1–6 even ints 144–2160, short side), `segmentSeconds` (2–10), `audio` (`shared` | `muxed`), `segmentFormat` (`fmp4` | `ts`), `bitrates` (`{ "720": 2800000 }`, 100000–50000000). Unknown keys → `TRANSFORM_REJECTED`.

## Rules

- `video.hls` must be the only operation of a transform (`TRANSFORM_REJECTED` otherwise). Custom presets: one `video.hls`, optionally with `video.poster` / `video.thumbnails` / `video.sprite`, never with resize/crop/trim; `version` absent or `hls` (`INVALID_CONFIG` otherwise).
- Version name is always `hls`, mime `application/vnd.apple.mpegurl`, details in `versions.hls.hls` (`packageId`, `segmentSeconds`, `segmentFormat`, `audio`, `renditions[]`).
- Labels are the short side (`720p` portrait = 720×1280). Never upscales; capped by `FILEVORA_VIDEO_MAX_OUTPUT_HEIGHT`.
- Private URL `{base}/content/hls/{token}/master.m3u8`, valid `hls.urlTtlSeconds` (default 14400 s, max 86400). Public URL `{base}/public/{fileId}/hls/master.m3u8`, no expiry.
- Segments: `redirect` (default, 302 to 300 s presigned S3 URL; needs bucket CORS `GET`/`HEAD` for the player origin) or `proxy` (`FILEVORA_HLS_SEGMENT_DELIVERY=proxy`, no bucket CORS, app serves bytes).
- Invalidation: revoke-urls, trash, visibility change, reprocess → old private URLs 403 (`DELIVERY_REVOKED` / `DELIVERY_NOT_FOUND`). Already-issued presigned segment URLs live ≤ `hls.segmentUrlTtlSeconds`.
- Long videos: raise `FILEVORA_VIDEO_MAX_DURATION_SECONDS` (default 600) **and** `FILEVORA_JOB_TIMEOUT_SECONDS` (doctor `hls-limits` names the value). Temp dir holds the whole original; `FILEVORA_WORKER_TEMP_MAX_BYTES` is not enforced for HLS. Measured encode times and sizes: [docs/benchmarks/hls.md](../benchmarks/hls.md) (measured: 10 min synthetic 1080p → 720 MiB, 512 objects, 70 s on an 18-core laptop; extrapolated: ≈ 4.2 GiB and ≈ 3,000 objects per hour). Keep the doctor estimate for timeouts; small cloud workers and real footage are slower.
- Cost: about 2× stored bytes per video (`storage.versionBytes`, not quota); thousands of objects per long video.
- A failed/cancelled `hls` job leaves other versions: file `partially_ready`.

## Never

- Never build HLS URLs or tokens by hand, and never rewrite playlists. Use `getHlsUrl` / `versions.hls.url`.
- Never append a query string to HLS URLs (cache-busters, analytics, tokens): any query → 403 `DELIVERY_NOT_FOUND`.
- Never put the token in a query string or a header; it lives in the path.
- Never pass FFmpeg arguments; only the validated `video.hls` options exist.
- Never sign `/content/:token` for version `hls`: `signUrl({ version: 'hls' })` returns a URL, but opening it answers 403 `DELIVERY_NOT_FOUND` ("Use files.getHlsUrl() or versions.hls.url for HLS.").
- Never cache the master URL past `expiresAt`, or a 302 past its `max-age`.
- Never promise HLS as stable, or claim browser playback is CI-tested (HTTP semantics are; browsers are not).

## Stop and tell the user

- HLS or DASH **import** (`POST /files/from-url` rejects stream URLs), live streaming / LL-HLS, DRM or encryption (AES-128, SAMPLE-AES, FairPlay, Widevine), DASH output, server-side ad insertion, I-frame playlists, hardware encoders, a player UI.
- A request to make HLS part of `media-library` or `web-optimized` (unchanged in 1.4.0; open question in ADR 0036).
- A request to treat HLS as stable, or a production rollout that cannot accept breaking changes in a minor release.
- The worker has no FFmpeg, or `doctor` reports `ffmpeg-hls` as `warn`: report what is missing; never download or bundle FFmpeg.
- Bucket CORS cannot be changed and the player page is on another origin: propose `FILEVORA_HLS_SEGMENT_DELIVERY=proxy` and its bandwidth cost; let the user decide.
- Audio-only sources (`HLS_UNSUPPORTED_SOURCE`): use an audio preset instead.
