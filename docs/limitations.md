# Limitations and out-of-scope features

Everything unsupported or out of scope in `filevora` is listed here. Trust [docs/agents/capabilities.json](agents/capabilities.json) as the machine-readable source of truth.

## Infrastructure requirements

- **No filesystem object storage:** `filesystemStorage` is `unsupported`. Object bytes require S3 or MinIO. See [ADR 0023](../adr/0023-stored-s3-redis.md).
- **No Redis-free queue:** `filevora worker` requires BullMQ on `REDIS_URL`. There is no embedded filesystem queue.
- **No serverless-only worker:** Auto-spawning a worker on serverless or edge runtimes fails with `WORKER_UNSUPPORTED_RUNTIME`. A separate long-running `filevora worker` process is required.
- **AWS S3 and Cloudflare R2 are not CI-certified:** Automated networked S3 tests run against MinIO (`pgsty/silo`) and the in-process S3 emulator.

## Product boundaries

- **No hosted account, cloud, or control plane:** `managedProvider`, `billing`, `accounts`, and `hostedControlPlane` are `unsupported`. Filevora is a self-hosted library.
- **No UI components:** `filevora/react` ships `useUpload`, `useFileProgress`, `useUsage`, `useBulkOperation`, and `usePlaceholder` hooks only. The host app renders all controls.
- **No auth or RBAC:** Filevora does not store users, memberships, or roles. The host supplies `authenticate`, `authorize`, and `policy`, and maps workspaces to `tenantId`.
- **No CDN:** Filevora signs S3 presigned URLs and HMAC `/content/:token` delivery URLs; it does not provision or configure a CDN.

## Processing and import limits

- **No OCR:** `ocr` is `unsupported` and returns `OCR_NOT_CONFIGURED`.
- **No YouTube, HLS, or DASH import:** `POST /files/from-url` imports progressive `http(s)` file URLs only. Resolve streaming manifests to a progressive file URL in the host first.
- **No video editing graphs:** Concatenation, speed changes, and timeline renders are out of scope.
- **No raw shell or FFmpeg arguments:** Requests may only select built-in presets or allowlisted catalog transform operations.
- **No bulk semantic reindex command:** Changing `FILEVORA_EMBEDDING_MODEL` requires re-running describe (`POST /files/:fileId/describe`) on existing assets.
- **No binary downloads on install:** `ffmpeg`, `pdftoppm`, and `soffice` must be installed on the host when those features are used.

## HLS output (experimental)

HLS output ([docs/hls.md](hls.md), [ADR 0036](../adr/0036-hls-output.md)) is **experimental**: excluded from the 1.x semver promise; options, defaults, routes, and metadata may change in a minor release.

- **VOD output only:** no HLS or DASH import, no live streaming or LL-HLS, no DASH output, no server-side ad insertion.
- **No encryption or DRM:** no AES-128, SAMPLE-AES, FairPlay, or Widevine. Access control is the package-scoped URL token only.
- **No I-frame playlists:** use the `sprites` preset (`sprite-vtt`) for scrubbing previews.
- **No player:** no UI component and no React player hook; the host uses native HLS or hls.js.
- **First audio track only;** subtitle and data tracks are not packaged. Audio-only sources fail with `HLS_UNSUPPORTED_SOURCE`.
- **Ladder bounds:** at most 6 renditions, short side 144–2160, frame rate at most 60 fps. HDR and 10-bit sources become 8-bit `yuv420p` without tone mapping.
- **Software encoding only** (`libx264 -preset veryfast`); no hardware encoders.
- **Object count:** about `duration ÷ segmentSeconds` objects per rendition plus audio; a 2-hour video at 6 s with the default ladder is about 6 000 objects. Storage per video roughly doubles.
- **Temp disk:** the worker downloads the whole original and keeps segments until they are uploaded; there is no backpressure on FFmpeg and `FILEVORA_WORKER_TEMP_MAX_BYTES` is not enforced for HLS.
- **Encode time vs timeout:** the whole encode must fit in `FILEVORA_JOB_TIMEOUT_SECONDS`, and sources longer than `FILEVORA_VIDEO_MAX_DURATION_SECONDS` (default 600) are rejected. `filevora doctor` (`hls-limits`) estimates the timeout to set.
- **No query strings on HLS URLs:** any query string is `DELIVERY_NOT_FOUND`.
- **Stale-package sweep scope:** cleanup visits files with an `hls` version, an `hls` job, or a combined custom HLS preset as `files.preset`. A partial package from a crashed first publish of a combined preset whose file was then switched to another preset (and never got an `hls` version) stays in storage until the file is purged.
- **Unsatisfiable `Range` in proxy mode** is `INVALID_CONFIG` (HTTP 500), as on `/content/:token`; there is no 416.
- **Browser playback is not CI-tested:** HTTP semantics, playlist structure, and segment validity are.

## Observability (experimental)

OpenTelemetry traces and metrics ([docs/observability.md](observability.md), [ADR 0037](../adr/0037-observability-opentelemetry.md)) are **experimental**: span names, metric names, units, attributes, and the `telemetry.*` options may change in a minor release.

- **No logs:** no logger and no OpenTelemetry Logs bridge; exceptions are recorded on spans with the catalog message only.
- **No SDK, exporter, or auto-instrumentation:** the host installs and registers them; Filevora uses only the optional peer `@opentelemetry/api`.
- **No database query spans:** use the host's `pg` / `mysql2` instrumentation.
- **No trace id on stored events:** the event log is correlated through `filevora.event.written` span events.
- **Built-in S3 driver only:** custom `StorageDriver` implementations get no storage spans or metrics.
- **Worker setup is separate:** worker processes need their own setup module, or traces stop at the queue.
- **Retry links need sampling and Redis:** a retried job links to the failed attempt only when that attempt was sampled and its Redis key (TTL `FILEVORA_JOB_FAILED_RETENTION_DAYS`) still exists.
- **Delivery metrics are HTTP-only:** direct SDK `open*` calls are not counted.
- **Host instrumentation is not redacted by Filevora:** generic HTTP, fetch, AWS SDK, and Redis instrumentations can record tokens, object keys, and URLs unless the host redacts them.
