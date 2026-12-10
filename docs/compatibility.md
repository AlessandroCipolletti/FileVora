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
| Metadata database | `FILEVORA_DATABASE_URL` | `postgres://` / `postgresql://` (optional `pg` driver), `mysql://` / `mariadb://` (optional `mysql2` driver), or `sqlite://` / file path (`node:sqlite`). Production SQLite requires `FILES_SINGLE_HOST_ACK=true`. |
| Queue & delivery cache | `REDIS_URL` (or `FILES_REDIS_URL`) | Required for BullMQ processing jobs. Also caches ready delivery URL maps under `filevora:delivery:` unless `FILEVORA_DELIVERY_URL_CACHE_ENABLED=false`. Asset rows are never stored in Redis. |
| Object storage | `FILES_S3_BUCKET`, `FILES_S3_REGION`, `FILES_S3_ENDPOINT`, `FILES_S3_ACCESS_KEY_ID`, `FILES_S3_SECRET_ACCESS_KEY` | S3-compatible object storage via `@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner`. `filesystemStorage` is `unsupported`. |

## S3 provider test status

- **In-process path-style emulator:** used by default in unit tests.
- **MinIO (`pgsty/silo`):** exercised in GitHub Actions (`test-s3`) and `pnpm test:docker`.
- **AWS S3 and Cloudflare R2:** use standard S3 APIs, but are not certified by CI in this repository.

## Optional system binaries

Filevora does not download binaries on install. `npx filevora doctor --json` checks each binary on `PATH` and warns when an optional binary is missing.

| Binary | Used for | Behavior when missing |
| --- | --- | --- |
| `ffmpeg` / `ffprobe` | Video transcoding, audio tools, video posters/thumbnails/sprites | `doctor` warns. Video and audio jobs fail with `FFMPEG_NOT_FOUND` or `PROCESSOR_UNAVAILABLE`. If FFmpeg lacks `libwebp`, `selectPosterEncoder` falls back to Sharp and `doctor` warns on `ffmpeg-webp`. |
| `pdftoppm` (Poppler) | PDF page thumbnails (`pdf.pages`, `pdf-pages`, `pdf-cover`) and page-1 normalize preview | `doctor` warns. Text extraction (`pdf.text`), merge, and split keep working. Page-image jobs fail with `PROCESSOR_UNAVAILABLE`. |
| `soffice` (LibreOffice) | Office-to-PDF conversion | `doctor` warns. Office conversion jobs fail with `PROCESSOR_UNAVAILABLE`. |
| `clamd` (ClamAV) | Optional malware scan when `FILEVORA_MALWARE_SCAN=clamav` | Disabled by default (`FILEVORA_MALWARE_SCAN=off`). When enabled and unreachable, uploads fail closed. |

## Optional external services

- **Google Gemini (`FILEVORA_GEMINI_API_KEY`):** optional and off by default. Required only for AI descriptions (`FILEVORA_DESCRIBE_ASSETS=true` or `describe: true`), description list filters (`q`, `descriptionStatus`, `hasDescription`), and semantic search (`POST /files/semantic-search`). Missing key returns `DESCRIPTION_NOT_CONFIGURED`.

## Payvora coexistence

Filevora and Payvora are independent packages with no dependency on each other. See [docs/agents/coexistence-payvora.md](agents/coexistence-payvora.md).
