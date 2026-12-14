# HLS output (experimental)

> **Experimental (1.4.0).** HLS output (`video-hls` preset, `video.hls` transform operation, `hls` version, `/content/hls/…` and `/public/…/hls/…` routes, `hls.*` / `FILEVORA_HLS_*` config, `files.getHlsUrl`, `files.getHlsInfo`, job type `hls`, `filevora hls inspect`, MCP `get_hls_info`) is shipped and tested, but excluded from the 1.x semver stability promise ([ADR 0030](../adr/0030-experimental-features.md)). Option names, defaults, routes, and metadata may change in a minor release. Decision record: [ADR 0036](../adr/0036-hls-output.md). Agent short form: [docs/agents/hls.md](agents/hls.md).

Filevora can turn an uploaded video into an **HLS VOD package**: several H.264 renditions cut into short segments, a shared AAC audio rendition, and a master playlist (`master.m3u8`). The player picks a rendition for the viewer's bandwidth and switches between them. The package is stored in S3 or MinIO next to the original and served through package-scoped URLs. Filevora renders no player; your page uses the browser's native HLS support or `hls.js`.

## When to use it

| Use HLS (`video-hls`) | Keep a single MP4 (`web-optimized`, `video-720p`, `media-library`) |
| --- | --- |
| Long videos (minutes to hours) | Short clips (a few seconds to about a minute) |
| Viewers on mobile or variable networks | Downloads, editing, sharing a file |
| Fast start and instant seek on long content | A `<video src>` that must work without any player library outside Safari |

HLS costs more storage and more objects (see [Storage, usage, and cost](#storage-usage-and-cost)) and takes longer to encode than one MP4. For a 5-second clip it gives nothing.

## What you get

- **Version `hls`** on the file: mime `application/vnd.apple.mpegurl`, `bytes` = the whole package, `durationMs`, `width`/`height` of the top rendition, and an `hls` object (`HlsVersionDetails`):

  ```json
  {
    "packageId": "hlp_…",
    "segmentSeconds": 6,
    "segmentFormat": "fmp4",
    "audio": "shared",
    "renditions": [
      { "name": "360p", "width": 640, "height": 360, "bitrate": 1004400, "codecs": "avc1.64001e,mp4a.40.2" },
      { "name": "720p", "width": 1280, "height": 720, "bitrate": 3203600, "codecs": "avc1.64001f,mp4a.40.2" }
    ]
  }
  ```

  Values are illustrative. `audio` is `none` for a source without an audio stream. `bitrate` is the master playlist `BANDWIDTH` (FFmpeg's measured peak, in bits per second). The `hls` object appears on `files.get(...).info.versions.hls` (detailed views), on `getDeliveryUrls().versions.hls`, on terminal progress snapshots, and in webhook bodies.
- **Video:** H.264 High profile (`libx264`, `yuv420p`, `-preset veryfast`), bitrate-targeted. Each rendition gets the lowest H.264 level (3.0 or higher) that fits its frame size, frame rate, `maxrate`, and `bufsize`; `CODECS` in the master playlist matches it.
- **Audio:** AAC-LC, 128 kb/s, stereo, 48 kHz. Default `shared`: one audio rendition (`audio/`) in group `aud`, referenced by every video rendition. `muxed` puts the audio into each video rendition instead.
- **Segments:** fMP4/CMAF (`.m4s` with an `init_N.mp4` per rendition) by default; MPEG-TS (`.ts`, no init file) with `segmentFormat: 'ts'`.
- **Master playlist:** written once at publish time with `#EXT-X-INDEPENDENT-SEGMENTS`, `BANDWIDTH`, `AVERAGE-BANDWIDTH`, `RESOLUTION`, `FRAME-RATE` (three decimals), `CODECS`, and the audio group. `#EXT-X-VERSION:7` for fMP4, `6` for TS. Media playlists are FFmpeg's (`#EXT-X-PLAYLIST-TYPE:VOD`, `#EXT-X-TARGETDURATION`, `#EXT-X-MAP` for fMP4, `#EXT-X-ENDLIST`). Every URI inside the playlists is relative.
- **Privacy:** source metadata (title, GPS location, device tags) and chapters are dropped (`-map_metadata -1 -map_chapters -1`), so they never reach public segments.

What is tested: package structure and tags parsed with `m3u8-parser`, segments probed with `ffprobe`, video segment boundaries identical across renditions, HTTP semantics of every route (status, headers, redirects, Range, tokens) against the in-process S3 emulator and MinIO. **Playback in real browsers and players is not tested automatically.** The player notes below are based on how those players handle standard HLS, not on a test in this repository.

## Requirements

- FFmpeg and ffprobe on the worker's `PATH` (or `FILEVORA_FFMPEG_PATH` / `FILEVORA_FFPROBE_PATH`) with the `hls` muxer and its `fmp4` segment type, `libx264`, and the native `aac` encoder. **FFmpeg 4.2 or newer is required, 6.1 or newer is recommended.** See [docs/compatibility.md](compatibility.md#hls-output-experimental).
- The standard Filevora stack: `FILEVORA_DATABASE_URL` (run `filevora migrate`; 1.4.0 adds the nullable column `filevora_asset_versions.metadata_json`. With `FILEVORA_AUTO_MIGRATE=false`, everything except HLS keeps working before the migration; HLS jobs fail with `INVALID_CONFIG` until it runs), `REDIS_URL` with a worker, and S3 or MinIO.
- `FILEVORA_SIGNING_SECRET` for private files.

Check with:

```bash
npx filevora doctor --json
```

`ffmpeg-hls` warns (`DOCTOR_FFMPEG_HLS`) when the muxer, fMP4, `libx264`, `aac`, or the version is missing. `hls-limits` warns (`DOCTOR_HLS_LIMITS`) when a video as long as `FILEVORA_VIDEO_MAX_DURATION_SECONDS` probably cannot be encoded within `FILEVORA_JOB_TIMEOUT_SECONDS`. `hls-schema` warns (`DOCTOR_HLS_SCHEMA`) when `filevora_asset_versions.metadata_json` is missing because `filevora migrate` has not run with `FILEVORA_AUTO_MIGRATE=false`. Details: [docs/agents/doctor.md](agents/doctor.md).

## Enable it

### At upload

Pass the preset on the upload (or URL import). The file then gets the `hls` version instead of the default preset's versions.

```ts
// Server SDK
await files.createUpload(
  { filename: 'talk.mp4', mimeType: 'video/mp4', bytes, preset: 'video-hls' },
  ctx,
);
```

```ts
// Browser
import { createUploadClient } from 'filevora/client';

const client = createUploadClient({ endpoint: '/api/files' });
const task = client.upload(file, { preset: 'video-hls' });
const record = await task.complete();
```

Pass `preset: 'video-hls'` only for video uploads; the preset accepts the `video` family only. Do not set it as `FILEVORA_DEFAULT_PRESET` on a host that also stores images, audio, or PDFs.

### On an existing file (keep its other versions)

`reprocessFile` with `preset: 'video-hls'` adds an `hls` job and package next to the file's existing versions. The file's own preset does not change.

```ts
await files.reprocessFile(fileId, { preset: 'video-hls' }, ctx);
```

```http
POST /files/:fileId/reprocess
{ "preset": "video-hls" }
```

```bash
npx filevora reprocess file_123 --tenant acme --preset video-hls
```

With the default `onlyFailed: true` (`--only-failed`) a ready package is kept and nothing is encoded. Pass `onlyFailed: false` (`--all-versions`) to encode a new package. The file must be `ready`, `failed`, or `partially_ready`; while one of its processing jobs is queued or running, `reprocessFile` refuses with `JOB_NOT_RETRYABLE` (409).

### With custom options: the `video.hls` transform operation

```http
POST /files/:fileId/transform
{ "operations": [{ "op": "video.hls", "renditions": [360, 720], "segmentSeconds": 4 }] }
```

```ts
await files.transform(
  fileId,
  { operations: [{ op: 'video.hls', renditions: [360, 720], segmentSeconds: 4 }] },
  ctx,
);
```

| Option | Type | Default | Rule |
| --- | --- | --- | --- |
| `renditions` | `number[]` | `hls.defaultRenditions` (`[360, 480, 720, 1080]`) | 1–6 even integers, 144–2160; short side in pixels |
| `segmentSeconds` | `number` | `hls.segmentSeconds` (`6`) | Integer 2–10 |
| `audio` | `'shared' \| 'muxed'` | `'shared'` | |
| `segmentFormat` | `'fmp4' \| 'ts'` | `'fmp4'` | |
| `bitrates` | `Record<string, number>` | `hls.bitrates` | Keys are 3–4 digit short sides (`"720"`), values 100000–50000000 bps; merged over the config table, operation keys win |

Rules:

- `video.hls` must be the **only** operation of a transform. Anything else next to it is `TRANSFORM_REJECTED` ("video.hls must be the only operation."). Send stills in a separate transform, or use a custom preset (below).
- Only video sources accept it; any other sniffed type is `TRANSFORM_REJECTED`.
- It adds the `hls` version to the same file (like `video.poster`): no new `fileId`, the original and other versions stay. Each transform encodes a new package and replaces the previous one.
- Unknown keys and out-of-range values are `TRANSFORM_REJECTED` before a job starts. There is no way to pass FFmpeg arguments.
- After a `video.hls` transform the file's preset is `hls`; a later forced reprocess (`onlyFailed: false`) encodes with that transform's options again.

### Custom presets

A custom preset may contain **one** `video.hls` operation, alone or next to frame stills (`video.poster`, `video.thumbnails`, `video.sprite`). Video edits (`video.resize`, `video.crop`, `video.trim`) cannot join it, and `version` must be absent or `hls`. Violations are `INVALID_CONFIG` at startup.

```ts
createFiles({
  presets: {
    'stream-kit': {
      family: 'video',
      operations: [
        { op: 'video.hls', renditions: [360, 720] },
        { op: 'video.poster', atPercent: 10, width: 640 },
        { op: 'video.sprite', columns: 5, rows: 5, cellWidth: 160 },
      ],
    },
  },
});
```

That preset writes `poster`, `sprite`, `sprite-vtt`, `sprite-json`, and `hls`. Stills are named like the built-in presets (`poster`, `thumb`, `sprite`; repeats get `-2`, …) and run before the encode, so the poster is ready early. `listPresets()` shows HLS presets with `experimental: true`.

A preset whose only operation is `video.hls` runs as job type `hls`. A preset that combines stills with `video.hls` runs as one `preset` job.

### Poster and scrubbing previews with HLS

The `video-hls` preset writes only the package. To also get a poster and scrubbing thumbnails, either:

- use a combined custom preset (above), or
- upload with your usual preset (for example `web-optimized`, which writes a poster) and add HLS with `reprocessFile(fileId, { preset: 'video-hls' })`, or
- upload with `video-hls` and add stills with a second transform: `{ "preset": "sprites" }` or `{ "operations": [{ "op": "video.poster" }] }`.

HLS I-frame playlists (`EXT-X-I-FRAME-STREAM-INF`) are not written. For scrubbing previews, use the `sprites` preset (or `video.sprite`): its `sprite-vtt` version is a WebVTT file whose cues point at regions of the `sprite` sheet (`sprite.webp#xywh=0,0,160,90`). Most players that support thumbnail tracks (for example video.js or Vidstack thumbnail tracks) read that format. See [docs/presets.md](presets.md).

## Ladder, bitrates, and frame rate

- **Labels are the short side.** `720p` on a landscape 1920×1080 source is 1280×720; on a portrait 1080×1920 source it is 720×1280. Every label gets the same pixel budget whatever the orientation. Rotated phone recordings (display-matrix rotation) are encoded upright and laddered by their display size.
- **No upscaling.** Renditions above the source's short side, or above `FILEVORA_VIDEO_MAX_OUTPUT_HEIGHT` (applied to the short side, default 1080), are dropped. If none remain, one rendition at the source size (capped, rounded down to even) is written. A source under 16 px on its short side is `HLS_UNSUPPORTED_SOURCE`.
- **Dimensions** keep the aspect ratio and are always even.
- **Bitrates** (video, bits per second; `maxrate` = 1.1×, `bufsize` = 2×):

  | Short side | 360 | 480 | 720 | 1080 | 1440 | 2160 |
  | --- | --- | --- | --- | --- | --- | --- |
  | Target | 800 000 | 1 400 000 | 2 800 000 | 5 000 000 | 9 000 000 | 16 000 000 |

  Override per short side with `hls.bitrates` / `FILEVORA_HLS_BITRATES` or the operation's `bitrates`. A short side missing from every table scales 5 Mb/s at 1920×1080 by pixel count, clamped to 200 kb/s–20 Mb/s. A low-bitrate source is not special-cased: its renditions are encoded at the table rates.
- **Frame rate:** the source rate is kept up to 60 fps; above 60 it is reduced to 60, and an unknown rate becomes 30.
- **Keyframe alignment:** every rendition has a fixed GOP of `round(fps × segmentSeconds)` frames, scene-cut keyframes off (`-sc_threshold 0`), and forced keyframes every `segmentSeconds`. All renditions are produced by **one** FFmpeg process (one decode, `split` + `scale`), so they cut at the same timestamps and quality switches land on segment boundaries. Audio segments can differ from video by a few milliseconds (AAC frame boundaries).

## fMP4 or MPEG-TS

| | fMP4 / CMAF (default) | MPEG-TS (`segmentFormat: 'ts'`) |
| --- | --- | --- |
| Files per rendition | `init_N.mp4` + `seg_NNNNN.m4s` | `seg_NNNNN.ts` |
| Overhead | Lower (no 188-byte packet framing) | Higher |
| Players | Safari / iOS native, hls.js ≥ 1.4, video.js 8 (VHS) | The same, plus older players that predate fMP4 HLS |
| DASH later | Same segments can be referenced by a DASH manifest | No |

Use TS only for a known legacy player that rejects fMP4. Muxed audio (`audio: 'muxed'`) exists for the same reason.

## Playback

### Get the URL

The master playlist URL is the `hls` version's URL.

```ts
// Server SDK, convenience
const { url, expiresAt, packageId } = await files.getHlsUrl(fileId, { baseUrl: 'https://app.example/api/files' }, ctx);
```

```ts
// Server SDK or HTTP: the delivery map
const delivery = await files.getDeliveryUrls(fileId, { baseUrl: 'https://app.example/api/files' }, ctx);
delivery.versions.hls?.url; // master playlist URL
```

From the browser, call your handler's `POST /files/:fileId/delivery` (or `GET /files/:fileId/versions`) with your normal auth and read `versions.hls.url`. `filevora/client` and `filevora/react` have no delivery helper; this is host code.

URL shapes (relative to the handler's base path, for example `/api/files`):

| File visibility | Master URL | Expires |
| --- | --- | --- |
| `private` | `{base}/content/hls/{token}/master.m3u8` | `expiresAt` (default `hls.urlTtlSeconds` = 4 h) |
| `public` | `{base}/public/{fileId}/hls/master.m3u8` | Never (`expiresAt: null` from `getHlsUrl`) |

`getDeliveryUrls().versions.hls.expiresAt` is always set (it is the token expiry used for private files); for a public file the URL itself does not expire. `GET {base}/public/{fileId}/hls` answers `302 Location: hls/master.m3u8` for a public file. `getHlsUrl` takes `expiresIn` (30–86400 s, else `INVALID_CONFIG`); `getDeliveryUrls` uses its `expiresInSeconds` for the HLS URL when given, else `hls.urlTtlSeconds`. A file without a ready package: `getHlsUrl` / `getHlsInfo` throw `NOT_FOUND`, and `versions.hls` is absent. Never build these URLs yourself; the token is signed.

The snippets below are host code. They assume the Filevora handler is mounted at `/api/files` and that your app authenticates the request (cookie or `Authorization` header) the same way as any other call to that handler. They render nothing but the `<video>` element you pass. **They are not run in any automated browser test in this repository.**

### Safari and iOS (native)

```html
<video id="player" controls playsinline></video>
<script type="module">
  const fileId = 'file_123'; // from your app
  const video = document.getElementById('player');
  const response = await fetch(`/api/files/files/${encodeURIComponent(fileId)}/delivery`, {
    method: 'POST',
    credentials: 'include', // or headers: { authorization: `Bearer ${token}` }
  });
  if (!response.ok) throw new Error(`delivery failed: ${response.status}`);
  const { versions } = await response.json();
  if (!versions.hls) throw new Error('no HLS package yet');
  if (video.canPlayType('application/vnd.apple.mpegurl')) {
    video.src = versions.hls.url;
  }
</script>
```

### Other browsers (hls.js), with token refresh

```ts
import Hls from 'hls.js';

interface MasterUrl {
  url: string;
  expiresAt: string | null;
}

// Host code: ask your own Filevora handler for the current master URL.
async function fetchMasterUrl(fileId: string): Promise<MasterUrl> {
  const response = await fetch(`/api/files/files/${encodeURIComponent(fileId)}/delivery`, {
    method: 'POST',
    credentials: 'include',
  });
  if (!response.ok) throw new Error(`delivery failed: ${response.status}`);
  const { versions } = await response.json();
  if (!versions.hls) throw new Error('no HLS package yet');
  return { url: versions.hls.url, expiresAt: versions.hls.expiresAt ?? null };
}

/** Attach HLS playback to an existing <video>. Returns a cleanup function. */
export async function attachHls(video: HTMLVideoElement, fileId: string): Promise<() => void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const native = video.canPlayType('application/vnd.apple.mpegurl') !== '';
  const hls = native || !Hls.isSupported() ? null : new Hls();

  // Load a URL and keep the playback position (used for the first load and every refresh).
  const load = (url: string) => {
    const position = video.currentTime;
    const playing = !video.paused;
    const resume = () => {
      if (position > 0) video.currentTime = position;
      if (playing) void video.play();
    };
    if (hls) {
      hls.once(Hls.Events.MANIFEST_PARSED, resume);
      hls.loadSource(url);
    } else {
      video.addEventListener('loadedmetadata', resume, { once: true });
      video.src = url;
    }
  };

  const refresh = async () => {
    const next = await fetchMasterUrl(fileId);
    load(next.url);
    schedule(next.expiresAt);
  };

  // Fetch a fresh URL 5 minutes before the token expires.
  const schedule = (expiresAt: string | null) => {
    if (timer) clearTimeout(timer);
    if (!expiresAt) return; // public URL: never expires
    const delay = Math.max(0, Date.parse(expiresAt) - Date.now() - 5 * 60_000);
    timer = setTimeout(() => void refresh(), delay);
  };

  if (hls) {
    hls.attachMedia(video);
    // 403 = expired token, revoked URLs, or a replaced package: get a new URL once.
    hls.on(Hls.Events.ERROR, (_event, data) => {
      if (data.fatal && data.response?.code === 403) void refresh();
    });
  }
  const first = await fetchMasterUrl(fileId);
  load(first.url);
  schedule(first.expiresAt);

  return () => {
    if (timer) clearTimeout(timer);
    hls?.destroy();
    if (!hls) video.removeAttribute('src');
  };
}
```

hls.js ≥ 1.4 and video.js 8 (VHS) play fMP4 HLS; video.js takes the same URL as `src` with `type: 'application/x-mpegURL'`. A thumbnail track for scrubbing previews is a separate `<track>` or player plugin (see [Poster and scrubbing previews](#poster-and-scrubbing-previews-with-hls)).

### Token lifetime and refresh

A private master URL authorizes every playlist and segment of **one package** until `expiresAt`. After that, playlist and segment requests answer `403 DELIVERY_EXPIRED` and playback stops at the next request. Four hours (the default) covers most viewing sessions. For longer content either raise `FILEVORA_HLS_URL_TTL_SECONDS` (max 86400), or refresh as the hls.js snippet does: fetch a new URL a few minutes before `expiresAt`, load it, and seek back to the previous position. The new URL is a different path (new token), so the player reloads the playlists. The same reload recovers from `DELIVERY_REVOKED` after a reprocess (new package) or `revokeUrls`. Public master URLs do not expire. Refresh is host code; it is not tested in this repository.

`getDeliveryUrls` results are cached (`FILEVORA_DELIVERY_URL_CACHE_TTL_SECONDS`, default 300 s) while the file is `ready`, so a refresh can return a URL minted up to that long ago; its `expiresAt` is still exact. Passing `expiresInSeconds` to `POST /files/:fileId/delivery` also sets the HLS token lifetime (30–86400 s); omit it to get `hls.urlTtlSeconds`.

### Redirects

With `hls.segmentDelivery: 'redirect'` (default) every init and media segment request answers `302` to a presigned S3 URL. hls.js uses `fetch`/XHR, which follow redirects transparently, and Safari's native player follows them too. This repository tests the HTTP semantics (status, `Location`, headers, every object reachable on MinIO), not a browser. Redirect mode needs bucket CORS (see below); proxy mode does not.

## Delivery

### Routes

| Route | Auth | Serves |
| --- | --- | --- |
| `GET`/`HEAD /content/hls/:token/:hlsPath` | Token in the path (no `authenticate`) | Private package objects |
| `GET`/`HEAD /public/:fileId/hls/:hlsPath` | None; file must be `public` | Public package objects |

`:hlsPath` must match the package allowlist exactly: `master.m3u8`, or `{rendition}/index.m3u8`, `{rendition}/init_N.mp4` (also `init.mp4`), `{rendition}/seg_NNNNN.m4s`, `{rendition}/seg_NNNNN.ts`, where `{rendition}` is `NNNp` or `audio`. Anything else, any percent-encoded slash or dot, and **any query string** answer `403 DELIVERY_NOT_FOUND` before storage is touched. Do not append cache-busters or analytics parameters to HLS URLs. Other HTTP methods on these paths fall through to the normal routes.

### Token

The private token is `base64url(payload).HMAC-SHA256`, signed with the first `FILEVORA_SIGNING_SECRET` and verified against every configured secret (rotation works as for `/content/:token`). The payload holds the file id, package id, expiry, the file's URL salt, and the visibility at signing time. It is readable, not encrypted. The MAC input is prefixed with `filevora.hls.v1.`, so an HLS token is never accepted at `/content/:token` and a delivery token is never accepted here. The tenant comes from the file row, never from the token or the request. A token is about 200 characters.

Because the token sits **in the path**, the relative URIs inside the playlists (`720p/index.m3u8`, `seg_00042.m4s`) resolve under the same token, and Filevora never rewrites a playlist per request.

### Segment delivery: redirect or proxy

| | `redirect` (default) | `proxy` |
| --- | --- | --- |
| Playlists | Served by Filevora | Served by Filevora |
| Init and media segments | `302` to an S3 presigned GET valid `hls.segmentUrlTtlSeconds` (default 300 s) | Streamed by Filevora, `Accept-Ranges: bytes`, `Range` → `206` |
| App server bandwidth | Playlists only | Every byte |
| Bucket CORS | Required for browser players (below) | Not needed |
| Revocation cut-off | Up to `hls.segmentUrlTtlSeconds` for already-issued redirects | Immediate for new requests |

A driver without `signDownload` falls back to proxy. In redirect mode Filevora does not check that the segment exists; a missing object is S3's 404.

### Response headers

| Object | Private (`/content/hls/…`) | Public (`/public/…/hls/…`) |
| --- | --- | --- |
| Playlists (`*.m3u8`) | `200`, `private, max-age=5` | `200`, `public, max-age=60` |
| Segment / init, redirect mode | `302`, `private, max-age=min(segmentUrlTtlSeconds − 30, 240)` | `302`, `public, max-age=min(segmentUrlTtlSeconds − 30, 60)` |
| Segment / init, proxy mode | `200`/`206`, `private, max-age=31536000, immutable` | `200`/`206`, `public, max-age=60` |

Content types: playlists `application/vnd.apple.mpegurl`, `.m4s` `video/iso.segment`, `init_N.mp4` `video/mp4`, `.ts` `video/mp2t` (the presigned S3 response carries the same type). Every response has `X-Content-Type-Options: nosniff` and no `Content-Disposition`. Filevora sets no CORS headers on these routes; when the player page is on another origin than your API, your CORS middleware must allow `GET` and `HEAD` on them.

Private proxied objects are `immutable` because the token pins one package: the bytes behind a private path never change. Public paths carry no package id, so a reprocess replaces the bytes behind the same path; they get 60 seconds. During a reprocess of a public file, a cache can briefly (up to about 60 s) mix an old playlist with new segments; private URLs never mix.

An unsatisfiable `Range` in proxy mode answers `INVALID_CONFIG` (HTTP 500), the same as `/content/:token` and `/public/:fileId/:version` today (no 416).

### Bucket CORS for redirect mode

hls.js loads segments with XHR/`fetch`, so after the redirect the browser makes a CORS request to the bucket. Allow `GET` and `HEAD` from the player's origin:

```json
[
  {
    "AllowedOrigins": ["https://app.example"],
    "AllowedMethods": ["GET", "HEAD"],
    "AllowedHeaders": ["*"],
    "MaxAgeSeconds": 3600
  }
]
```

When the player page and the Filevora handler are on **different** origins, the Fetch standard sends `Origin: null` on the redirected request to a third origin (the bucket). Then the bucket rule needs `"AllowedOrigins": ["*"]` (every object still requires a valid presigned signature), or serve the player from the API's origin, or use `proxy` mode. Safari's native player does not use CORS for media. These browser behaviours are not tested in this repository.

### Caching and CDNs

- **Private files:** every response is `private`, so a shared cache or CDN must not store it, and each token is a different path anyway. Redirected segments come from S3 presigned URLs whose signature differs per request. A CDN in front of the API therefore saves nothing for private HLS; it only has to pass the path through unchanged (no query string). Putting private HLS behind a CDN with its own signed-URL scheme is out of scope.
- **Public files:** playlists, redirects, and proxied segments are `public` with at most 60 seconds. A CDN can cache them for that long. Do not raise it: public paths are not versioned by package, and a visibility change to `private` must stop shared caches.
- **Never cache a `302` longer than its `max-age`**: its `Location` expires after `hls.segmentUrlTtlSeconds`.
- Do not cache the master URL in your app longer than `expiresAt`.

### Access, revocation, and invalidation

Every playlist and proxied-segment request, and every redirect, re-checks the file row (one indexed query; the only write is `last_accessed_at` on `master.m3u8`, below):

| Event | Private HLS URLs | Public HLS URLs |
| --- | --- | --- |
| `revokeUrls` / `POST /files/:fileId/revoke-urls` | `DELIVERY_REVOKED` (salt changed) | Unchanged (public paths have no token) |
| Trash | `DELIVERY_NOT_FOUND` (same as `/content/:token` for a trashed file) | `DELIVERY_PRIVATE` (not a live public file) |
| Restore | Pre-trash URLs stay dead (`DELIVERY_REVOKED`, fresh salt); mint a new URL. The package itself is kept | Work again |
| `setVisibility` to `public` | `DELIVERY_REVOKED` (visibility is in the token) | Start working |
| `setVisibility` to `private` | Mint new private URLs | `DELIVERY_PRIVATE` |
| Reprocess / transform (new package) | Old URLs `DELIVERY_REVOKED` ("The HLS package was replaced. Request a new URL.") | Same path now serves the new package |
| Purge / permanent delete | `DELIVERY_NOT_FOUND`; every object under `{fileId}_hls/` is deleted | `DELIVERY_PRIVATE` |
| Token past `expiresAt` | `DELIVERY_EXPIRED` | — |

All `DELIVERY_*` codes are HTTP 403. **Limits:** an S3 presigned URL already handed to a player stays valid until its own expiry (`hls.segmentUrlTtlSeconds`, default 5 minutes); use `proxy` mode for an instant cut-off. Bytes already in a viewer's own browser cache stay there. Public responses may stay in shared caches for up to 60 seconds.

`last_accessed_at` (used by unused-file retention) is updated only when `master.m3u8` is requested, once per playback start, never per segment. `getHlsUrl` does not update it.

## Storage, usage, and cost

Objects live under the file's prefix:

```text
{tenantHash}/{fileId}_hls/{packageId}/master.m3u8
{tenantHash}/{fileId}_hls/{packageId}/360p/index.m3u8
{tenantHash}/{fileId}_hls/{packageId}/360p/init_0.mp4
{tenantHash}/{fileId}_hls/{packageId}/360p/seg_00000.m4s
{tenantHash}/{fileId}_hls/{packageId}/audio/index.m3u8
…
```

- **Atomic publish.** Each encode writes a new `packageId`. Segments are uploaded while FFmpeg runs, media playlists and the master last. The package is checked for completeness (every playlist and segment it names was uploaded, every media playlist ends with `#EXT-X-ENDLIST`), then the `hls` version row switches to it in one SQL transaction (with a row lock on PostgreSQL and MySQL, so concurrent publishes leave exactly one package). Only then is the previous package deleted. Readers see the old package or the new one, never a mix. A failed or cancelled encode deletes its partial package and leaves the previous one live.
- **Cleanup sweep.** If deleting an old package fails, or a worker dies mid-publish, the next cleanup run deletes packages other than the current one once their newest object is older than 1 hour, unless an `hls`, `preset`, or `transform` job of the file is queued or running. It visits files that have an `hls` version or an `hls` job, and files whose preset is a custom preset combining stills with `video.hls` (those run as `preset` jobs, so a crash during their first publish leaves neither). A running worker schedules that cleanup for every tenant every `FILEVORA_CLEANUP_INTERVAL_MINUTES` (default 60), even with retention disabled; `filevora cleanup --tenant <id>` and `files.retentionSweep` run it for one tenant (not with `--dry-run`). The report field `hlsPackagesDeleted` counts them.
- **Deletes are batched:** purge, permanent delete, retention, and package replacement use S3 `DeleteObjects` (1000 keys per request), falling back to single deletes on stores without it.
- **Size.** A package is about `(sum of rendition bitrates + 128 kb/s) × duration ÷ 8`. The full default ladder targets about 10.1 Mb/s, roughly 4.6 GB per hour of 1080p source; a 720p source (360/480/720) about 5.1 Mb/s, 2.3 GB per hour. For typical uploads this **roughly doubles** a video's stored bytes. FFmpeg's measured `AVERAGE-BANDWIDTH` in the master playlist and `bytes` on the version are the real numbers.
- **Object count.** About `duration ÷ segmentSeconds` segments per rendition, plus the audio rendition. A 2-hour video at 6 s with the default ladder and shared audio is about 6 000 objects. Expect matching PUT and LIST costs.
- **Usage and quota.** The `hls` row's bytes (the whole package) count in `storage.versionBytes` of `getUsage`. Tenant and owner quotas count originals only, so HLS never makes an upload fail with `QUOTA_EXCEEDED`. See [docs/usage-and-quotas.md](usage-and-quotas.md).

## Jobs, progress, and events

- **Job type `hls`** (experimental): an upload with `video-hls` (or a custom preset whose only operation is `video.hls`), `process()` on such a file, a lone `video.hls` transform, and `reprocessFile({ preset: 'video-hls' })` each queue one `hls` job. List it with `listJobs` / `GET /jobs` / `filevora jobs list --type hls`. The upload's job keeps the id `preset_{fileId}`.
- **Progress** (`GET /files/:fileId/progress`, SSE or polling) follows the FFmpeg encode (0–90 %), then the upload and publish.
- **Cancel** (`cancelJob`, `filevora jobs cancel`) stops FFmpeg, deletes the unfinished package, and keeps the previous one. A package that finishes after the cancel is never switched in.
- **Failure** keeps the file's other versions: a failed or cancelled `hls` job sets the file to `partially_ready` when another version (or the previous package) is still ready, else `failed`. `FFMPEG_FAILED` and `HLS_UNSUPPORTED_SOURCE` are not retried; `PROCESSING_TIMEOUT` and `STORAGE_UNAVAILABLE` are retried up to `FILEVORA_JOB_MAX_ATTEMPTS`, each attempt encoding from the start. `retryJob` runs the same options again.
- **Trash** cancels the file's `hls` jobs; **restore** queues an interrupted one again with the same options.
- **Events:** `processing.completed` / `processing.failed` as for any processing job. Webhook bodies and terminal progress snapshots list `versions.hls` with the master `url` (TTL `hls.urlTtlSeconds`) and the `hls` detail object. Stored events (`listEvents`) keep the `hls` detail but never a URL.

Details: [docs/jobs.md](jobs.md).

## Inspect

```bash
npx filevora hls inspect file_123 --tenant acme --json
```

Prints package id, segment length and format, audio mode, segment count, total bytes, duration, and renditions; no URLs or storage keys. Exit 1 with `NOT_FOUND` when the file has no ready package, `FILE_NOT_FOUND` when the file does not exist in that tenant. The same data comes from `files.getHlsInfo(fileId, ctx)` (`HlsInfo`) and the read-only MCP tool `get_hls_info` (`{ fileId }`, on the tenant the server is started with). There is no MCP tool that encodes.

## Configuration

| Option | Env | Default | Range |
| --- | --- | --- | --- |
| `hls.defaultRenditions` | `FILEVORA_HLS_RENDITIONS` | `360,480,720,1080` | 1–6 unique even integers, 144–2160 |
| `hls.segmentSeconds` | `FILEVORA_HLS_SEGMENT_SECONDS` | `6` | Integer 2–10 |
| `hls.segmentDelivery` | `FILEVORA_HLS_SEGMENT_DELIVERY` | `redirect` | `redirect` or `proxy` |
| `hls.urlTtlSeconds` | `FILEVORA_HLS_URL_TTL_SECONDS` | `14400` | Integer 60–86400 |
| `hls.segmentUrlTtlSeconds` | `FILEVORA_HLS_SEGMENT_URL_TTL_SECONDS` | `300` | Integer 30–3600, at most `hls.urlTtlSeconds` |
| `hls.bitrates` | `FILEVORA_HLS_BITRATES` | Built-in table above | JSON `{ "<short side>": <bps> }`, bps 100000–50000000 |

All six are experimental. Invalid values are `INVALID_CONFIG`, naming the variable without echoing the value. Existing limits that matter for HLS:

| Env | Default | Effect on HLS |
| --- | --- | --- |
| `FILEVORA_VIDEO_MAX_DURATION_SECONDS` | `600` | Longer sources fail with `INVALID_RECIPE` ("The media is longer than the configured maximum.") |
| `FILEVORA_JOB_TIMEOUT_SECONDS` | `3600` | The whole encode must finish within it, else `PROCESSING_TIMEOUT` |
| `FILEVORA_VIDEO_MAX_OUTPUT_HEIGHT` | `1080` | Caps the short side of every rendition |
| `FILEVORA_WORKER_TEMP_DIR` | OS temp dir | Holds the downloaded original and segments not yet uploaded |
| `FILEVORA_WORKER_CONCURRENCY` | `2` | Parallel encodes per worker; each uses several cores |

Full reference: [docs/configuration.md](configuration.md).

## Long videos

Defaults allow 10-minute videos. For longer content raise both limits together:

```bash
FILEVORA_VIDEO_MAX_DURATION_SECONDS=7200   # 2 hours
FILEVORA_JOB_TIMEOUT_SECONDS=14400         # at least the doctor's estimate
```

`filevora doctor` (`hls-limits`) estimates the encode time as about one second per second of 1080p-equivalent video (the default ladder counts as 1.75×), a deliberately conservative planning figure for `libx264 -preset veryfast` on a two-core worker, and names the timeout to set. Measured for comparison ([benchmark](benchmarks/hls.md)): a 10-minute 1080p30 synthetic sample with the default ladder encoded in 70 s on an 18-core Apple M5 Max (8.6x realtime, 820 CPU-seconds) and wrote 720 MiB in 512 objects; linearly that is about 4.2 GiB and 3,000 objects per hour of video. Real footage and smaller cloud workers are slower. Measure on your own hardware; fewer renditions, a lower `FILEVORA_VIDEO_MAX_OUTPUT_HEIGHT`, or more cores per job shorten the encode.

**Temp disk.** The worker downloads the whole original into its HLS temp directory and deletes each segment locally once it is uploaded. Disk use is bounded only as long as uploads keep up with FFmpeg; with very slow storage the backlog can grow toward the package size. `FILEVORA_WORKER_TEMP_MAX_BYTES` is **not** enforced for HLS. Size the temp volume for the largest original plus headroom.

## Portrait and rotated video

Renditions are named by the short side, so a portrait phone video uploaded at 1080×1920 gets `360p` (360×640), `480p` (480×854), `720p` (720×1280), and `1080p` (1080×1920). Display-matrix rotation is applied before scaling; the output carries no rotation flag.

## Limits

- On-demand only: no live HLS, no LL-HLS.
- No encryption or DRM (AES-128, SAMPLE-AES, FairPlay, Widevine), no DASH output, no server-side ad insertion, no I-frame playlists.
- The first audio track only; subtitle and data tracks are not packaged.
- At most 6 renditions, short side 144–2160; frame rate capped at 60 fps.
- HDR and 10-bit sources are converted to 8-bit `yuv420p` without tone mapping (colours can look washed out); no `VIDEO-RANGE` is written.
- Software `libx264` only; no hardware encoders.
- HLS URLs take no query string.
- Audio-only sources and images cannot become HLS.

## Troubleshooting

| Code | Where | Meaning and fix |
| --- | --- | --- |
| [`HLS_UNSUPPORTED_SOURCE`](errors/HLS_UNSUPPORTED_SOURCE.md) (422) | Job | No video stream (audio-only), no duration, short side under 16 px, or a frame no H.264 level carries. Use an audio preset for audio. |
| [`TRANSFORM_REJECTED`](errors/TRANSFORM_REJECTED.md) (400) | Transform / upload | `video.hls` mixed with other operations, a non-video source, or an option out of range. |
| [`INVALID_CONFIG`](errors/INVALID_CONFIG.md) (500) | Startup / `getHlsUrl` | Bad `hls.*` value or custom preset; `expiresIn` outside 30–86400; unsatisfiable `Range` in proxy mode; an `hls` job on a database that has not run `filevora migrate` for 1.4.0 ("Run filevora migrate"). |
| [`INVALID_RECIPE`](errors/INVALID_RECIPE.md) (400) | Job | Source longer than `FILEVORA_VIDEO_MAX_DURATION_SECONDS`. |
| [`FFMPEG_FAILED`](errors/FFMPEG_FAILED.md) (422) | Job | FFmpeg exited non-zero or wrote an incomplete package. Run `filevora doctor` (`ffmpeg-hls`). |
| [`FFMPEG_NOT_FOUND`](errors/FFMPEG_NOT_FOUND.md) (501) | Job | No `ffmpeg` on the worker. |
| [`PROCESSING_TIMEOUT`](errors/PROCESSING_TIMEOUT.md) (504) | Job | Encode exceeded `FILEVORA_JOB_TIMEOUT_SECONDS`. Raise it (see the doctor's `hls-limits`). |
| [`STORAGE_UNAVAILABLE`](errors/STORAGE_UNAVAILABLE.md) (503) | Job | A segment or playlist upload failed; the partial package is deleted. Retried. |
| [`NOT_FOUND`](errors/NOT_FOUND.md) (404) | `getHlsUrl`, `getHlsInfo`, `hls inspect` | The file has no ready `hls` version. Run `reprocessFile(id, { preset: 'video-hls' })`. |
| [`DELIVERY_EXPIRED`](errors/DELIVERY_EXPIRED.md) (403) | Playback | Token past `expiresAt`. Fetch a new master URL. |
| [`DELIVERY_REVOKED`](errors/DELIVERY_REVOKED.md) (403) | Playback | URLs revoked, file restored, visibility changed, or the package was replaced. Fetch a new master URL. |
| [`DELIVERY_NOT_FOUND`](errors/DELIVERY_NOT_FOUND.md) (403) | Playback | Path outside the allowlist, a query string, a trashed or deleted file, no ready package, or a `/content/:token` URL for version `hls` ("Use files.getHlsUrl() or versions.hls.url for HLS."). |
| [`DELIVERY_PRIVATE`](errors/DELIVERY_PRIVATE.md) (403) | Playback | A `/public/…/hls/…` URL for a private, trashed, or missing file. |
| [`DELIVERY_MALFORMED`](errors/DELIVERY_MALFORMED.md) / [`DELIVERY_BAD_SIGNATURE`](errors/DELIVERY_BAD_SIGNATURE.md) (403) | Playback | Token damaged, or signed with a key no longer in `FILEVORA_SIGNING_SECRET`. |
| [`FILE_NOT_FOUND`](errors/FILE_NOT_FOUND.md) (404) | `getHlsUrl`, `getHlsInfo`, `hls inspect` | The file does not exist in the caller's tenant. |
| [`JOB_NOT_RETRYABLE`](errors/JOB_NOT_RETRYABLE.md) (409) | `reprocessFile` | A processing job of the file is still queued or running. |

Segments fail in the browser but playlists load: check bucket CORS (redirect mode) or switch to `proxy`.

## Out of scope

HLS or DASH **import** (`POST /files/from-url` still rejects stream URLs), live streaming, DRM and encryption, DASH output, server-side ad insertion, a player UI or React player hook, and hardware encoders.

Deferred in 1.4.0, with the reasons in [ADR 0036](../adr/0036-hls-output.md#deferred): I-frame playlists (use `sprites` for scrubbing), a `useHlsSource` React hook (the browser client has no delivery-URL API; fetch `versions.hls.url` from your own handler as shown above), and an automated browser playback test (HTTP semantics are tested; playback in browsers is not). Packages use CMAF-compatible fMP4 segments so DASH output stays possible later; it is not built. See [ADR 0036](../adr/0036-hls-output.md).
