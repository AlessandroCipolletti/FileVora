# Compatibility

This page lists the runtimes, services, drivers, and optional system binaries Filevora supports. Automated test status for every feature lives in [docs/agents/capabilities.json](agents/capabilities.json).

## Runtime and module format

- **Node:** `>=22.13`.
- **Module format:** ESM (`"type": "module"`). Node 22.13 and newer can also `require('filevora/server')` and the other subpaths.
- **Browser client:** `filevora/client` bundles without Node built-ins, `sharp`, or cloud SDKs. `filevora/react` has an optional peer dependency on `react >=18` and exports hooks only (no UI).
- **Serverless / edge:** `filevora worker` requires a long-running Node process connected to Redis. `processing.mode: "worker"` with `spawn: "on-demand"` is rejected on serverless and edge runtimes (`WORKER_UNSUPPORTED_RUNTIME`). HTTP routes may run on serverless only if `processing.mode: "distributed"` and `spawn: "never"` are set and a separate long-running `filevora worker` process consumes BullMQ jobs.

## Required services

| Service | Configuration | Notes |
| --- | --- | --- |
| Metadata database | `FILEVORA_DATABASE_URL` | `postgres://` / `postgresql://` (optional `pg` driver), `mysql://` / `mariadb://` (optional `mysql2` driver), or `sqlite://` / file path (`node:sqlite`). Production SQLite requires `FILEVORA_SINGLE_HOST_ACK=true`. |
| Queue & delivery cache | `REDIS_URL` | Required for BullMQ processing jobs. Also caches ready delivery URL maps under `filevora:delivery:` unless `FILEVORA_DELIVERY_URL_CACHE_ENABLED=false`. Asset rows are never stored in Redis. |
| Object storage | `FILEVORA_S3_BUCKET`, `FILEVORA_S3_REGION`, `FILEVORA_S3_ENDPOINT`, `FILEVORA_S3_ACCESS_KEY_ID`, `FILEVORA_S3_SECRET_ACCESS_KEY` | S3-compatible object storage via `@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner`. `filesystemStorage` is `unsupported`. |

## S3 provider test status

- **In-process path-style emulator:** used by default in unit tests.
- **MinIO (`pgsty/silo`):** exercised in GitHub Actions (`test-s3`) and `pnpm test:docker`.
- **AWS S3 and Cloudflare R2:** use standard S3 APIs, but are not certified by CI in this repository.

## Optional system binaries

Filevora does not download binaries on install. `npx filevora doctor --json` checks each binary on `PATH` and warns when an optional binary is missing.

| Binary | Used for | Behavior when missing |
| --- | --- | --- |
| `ffmpeg` / `ffprobe` | Video transcoding, audio tools, video posters/thumbnails/sprites, HLS output (experimental) | `doctor` warns. Video and audio jobs fail with `FFMPEG_NOT_FOUND` or `PROCESSOR_UNAVAILABLE`. If FFmpeg lacks `libwebp`, `selectPosterEncoder` falls back to Sharp and `doctor` warns on `ffmpeg-webp`. |
| `pdftoppm` (Poppler) | PDF page thumbnails (`pdf.pages`, `pdf-pages`, `pdf-cover`) and page-1 normalize preview | `doctor` warns. Text extraction (`pdf.text`), merge, and split keep working. Page-image jobs fail with `PROCESSOR_UNAVAILABLE`. |
| `soffice` (LibreOffice) | Office-to-PDF conversion | `doctor` warns. Office conversion jobs fail with `PROCESSOR_UNAVAILABLE`. |
| `clamd` (ClamAV) | Optional malware scan when `FILEVORA_MALWARE_SCAN=clamav` | Disabled by default (`FILEVORA_MALWARE_SCAN=off`). When enabled and unreachable, uploads fail closed. |

## HLS output (experimental)

HLS output ([docs/hls.md](hls.md), [ADR 0036](../adr/0036-hls-output.md)) is **experimental**.

**FFmpeg.** The worker's FFmpeg needs the `hls` muxer with the `fmp4` segment type, the `libx264` encoder, and the native `aac` encoder.

| | Version | Basis |
| --- | --- | --- |
| Minimum | **4.2** | Feature analysis of FFmpeg's release-branch sources: fMP4 HLS segments and `temp_file` arrived in 3.4; `-var_stream_map` with `agroup:`, `-master_pl_name`, `independent_segments`, and `CODECS` in the master in 4.0; the `name:` and `default:yes` keys of `-var_stream_map` that Filevora uses in **4.2**. No older binary was run. |
| Recommended | 6.1 or newer | Current distribution packages; FFmpeg 6.1 also fixed the master playlist `CODECS` for H.264 (Filevora fills `CODECS` itself, so older versions still produce a valid master). |
| Tested | 9.1 (local development) and the `ffmpeg` package of the GitHub Actions Ubuntu runner (CI) | The FFmpeg-dependent HLS tests skip when `ffmpeg`/`ffprobe` are missing. |

Distribution packages for reference: Ubuntu 20.04 ships 4.2, Debian 11 4.3, Ubuntu 22.04 4.4, Debian 12 5.1, Ubuntu 24.04 6.1. `npx filevora doctor --json` checks all of this on the actual binary (`ffmpeg-hls`, warn `DOCTOR_FFMPEG_HLS`): muxer, fMP4, `libx264`, `aac`, and version (git snapshots without a release number are judged by their libavformat version, 58.29 or newer). Filevora never downloads FFmpeg.

**Players.** Packages are standard HLS VOD with fMP4 (CMAF) segments, H.264 High profile, and AAC-LC. They are meant for Safari and iOS native playback, hls.js 1.4 or newer, and video.js 8 (VHS). MPEG-TS segments (`segmentFormat: 'ts'`) and muxed audio are available for older players. Playlists are validated with `m3u8-parser` and segments with `ffprobe` in the tests; **playback in browsers and players is not tested automatically.**

**Storage.** Redirect mode (default) needs `signDownload` (the S3 driver has it) and bucket CORS allowing `GET`/`HEAD` from the player's origin. HLS packages were tested on the in-process S3 emulator and MinIO.

## OpenTelemetry (experimental)

Observability ([docs/observability.md](observability.md), [ADR 0037](../adr/0037-observability-opentelemetry.md)) is **experimental**.

| | Version | Notes |
| --- | --- | --- |
| `@opentelemetry/api` | `^1.9.0` (optional peer dependency) | The only OpenTelemetry package Filevora loads. Missing: every telemetry call is a no-op and nothing is imported. The repository tests run on 1.10; the telemetry module and metrics tests were also run by hand against 1.9.0 (not in CI). |
| SDK (traces and metrics) | any SDK that implements API 1.x | Filevora is SDK-agnostic and never imports an SDK at runtime. The repository tests use SDK 3.x (`@opentelemetry/sdk-trace` 3.1, `@opentelemetry/sdk-metrics` 3.1, `@opentelemetry/context-async-hooks` 3.1, `@opentelemetry/core` 3.1). `captureTelemetry()` accepts SDK 3.x `@opentelemetry/sdk-trace` and SDK 2.x `@opentelemetry/sdk-trace-base`; SDK 2.0 and 2.12 were checked by hand (not in CI). The setup modules in the guide were run by hand (not in CI) with `@opentelemetry/sdk-node` 0.302, the OTLP HTTP exporters 0.302, and `@opentelemetry/instrumentation-http` 0.302; `NodeSDK` takes `metricReaders` since `sdk-node` 0.204. |
| Node | same as the package (`>=22.13`) | Worker setup modules load through `node --import`. |

Filevora never registers providers, exporters, propagators, or context managers. Any backend that accepts OpenTelemetry data works; exporters and collectors are the host's choice.

## MCP server

`filevora mcp` serves MCP over stdio through the optional peer dependency `@modelcontextprotocol/server` (`^2.5.0`). MCP protocol revisions: 2026-07-28 and 2024-10-07…2025-11-25 (2024-10-07, 2024-11-05, 2025-03-26, 2025-06-18, 2025-11-25). Without the peer the package still imports; `filevora mcp` prints an install hint and exits 1.

| Item | Supported | Notes |
| --- | --- | --- |
| `@modelcontextprotocol/server` | `^2.5.0` (optional peer dependency) | Loaded only by `filevora mcp` and `createFilesMcpHandler` (`filevora/mcp`, `createNextMcpHandlers`). Never installed by Filevora. The repository tests use the official SDK v2 client (`@modelcontextprotocol/client`) against both transports. |
| Protocol `2026-07-28` | stdio and Streamable HTTP | Per-request negotiation (`server/discover`), no `initialize`, no sessions, no `ping`. |
| Protocols `2024-10-07` to `2025-11-25` | stdio and Streamable HTTP | `initialize` negotiation and `ping`; HTTP is stateless (no protocol sessions; `GET` and `DELETE` answer 405). |
| Node | same as the package (`>=22.13`) | The SDK itself needs Node 20 or later. |
| Next.js | App Router | `createNextMcpHandlers` in a route file with `export const runtime = 'nodejs'`. |
| Redis | 5 or later | HTTP rate and concurrency limits share budgets through `REDIS_URL`. |

The MCP data tools, resources, scopes, limits, and the HTTP handler are experimental (`mcpDataTools`); see [docs/mcp.md](mcp.md#protocol-versions).

## Optional external services

- **Google Gemini (`FILEVORA_GEMINI_API_KEY`):** optional and off by default. Required only for AI descriptions (`FILEVORA_DESCRIBE_FILES=true` or `describe: true`), description list filters (`q`, `descriptionStatus`, `hasDescription`), and semantic search (`POST /files/semantic-search`). Missing key returns `DESCRIPTION_NOT_CONFIGURED`.

## Payvora coexistence

Filevora and Payvora are independent packages with no dependency on each other. See [docs/agents/coexistence-payvora.md](agents/coexistence-payvora.md).
