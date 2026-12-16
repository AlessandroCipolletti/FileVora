# Filevora

Filevora is a headless TypeScript SDK for the file lifecycle: resumable upload, private storage, background derivatives, and short-lived delivery. It runs inside your Node app. There is no Filevora account, API key, or hosted control plane.

Your application keeps users, permissions, and business records. Filevora keeps bytes, versions, and processing jobs.

## Install

The package is on npm: [filevora](https://www.npmjs.com/package/filevora). Source code, issues, and pull requests are on GitHub: https://github.com/AlessandroCipolletti/Filevora. Node `>=22.13`.

```bash
npm install filevora
```

`pnpm add filevora` installs the same package. The CLI is `npx filevora` after install. `npx filevora --help` lists the commands.

## Contents

- [Install](#install)
- [Fit / not a fit](#fit--not-a-fit)
- [In production](#in-production)
- [Maintenance](#maintenance)
- [Compatibility](#compatibility)
- [Quick start](#quick-start)
- [Features](#features)
- [Library methods](#library-methods)
- [HTTP API](#http-api)
- [SDK](#sdk)
- [CLI](#cli)
- [Install with an agent](#install-with-an-agent)
- [For coding agents](#for-coding-agents)
- [Develop this repository](#develop-this-repository)

## Fit / not a fit

**Install Filevora when** your Node app needs resumable uploads, S3-compatible private storage, background image/video/audio/PDF derivatives on BullMQ, signed delivery URLs, download tickets, tags, favorites, attributes, or optional Gemini descriptions and semantic search (experimental) without building a file pipeline from scratch.

**Do not install Filevora when** your host cannot run Redis or a separate long-running worker process (serverless or edge only), has no S3-compatible bucket, or needs a hosted upload account, billing, CDN, React UI components, OCR, YouTube/HLS/DASH stream extraction, or video timeline editing.

[docs/agents/capabilities.json](docs/agents/capabilities.json) is the source of truth for what is tested, production-verified, or unsupported. This README is not a capability claim. Decision guide: [docs/agents/decision-guide.md](docs/agents/decision-guide.md). Full limits: [docs/limitations.md](docs/limitations.md).

<!-- production-usage:start -->
## In production

[Boostrad](https://boostrad.ai) is maintained by the same author, running Filevora 1.0.0 since 2026-12-11, with confirmed features pending update in `capabilities.hand.json`. Verified on 2026-12-11.

Filevora was extracted from Boostrad's file code ([ADR 0022](adr/0022-boostrad-file-parity.md)). Policy: [ADR 0024](adr/0024-production-usage-evidence.md).

Features not listed in `productionVerified` have automated test coverage only and no production evidence ([capabilities](docs/agents/capabilities.json)).
<!-- production-usage:end -->

<!-- maintenance:start -->
## Maintenance

Status is active. Scope is security fixes, bug fixes, and runtime and dependency updates. There is one maintainer, and the response is best effort. Filevora is maintained because it powers [Boostrad](https://boostrad.ai) in production. Node support is `>=22.13`. See the [stability policy](docs/stability.md) for semver guarantees, deprecations, migrations, and safe defaults.
<!-- maintenance:end -->

## Compatibility

| Requirement | Support |
| --- | --- |
| Node | `>=22.13`, ESM (`"type": "module"`). Node 22.13+ can also `require()` the same subpaths |
| Metadata DB | `FILEVORA_DATABASE_URL`: `postgres://` / `postgresql://` (optional `pg`), `mysql://` / `mariadb://` (optional `mysql2`), or `sqlite://` / file path (`node:sqlite`). Production SQLite needs `FILEVORA_SINGLE_HOST_ACK=true` |
| Queue & cache | `REDIS_URL` required for BullMQ processing jobs; also caches ready delivery URL maps under `filevora:delivery:` unless disabled |
| S3 storage | Required (`FILEVORA_S3_BUCKET` + credentials). In-process path-style emulator in unit tests; MinIO (`pgsty/silo`) in CI and `pnpm test:docker`. AWS S3 and Cloudflare R2 are not CI-certified |
| Optional binaries | `ffmpeg` / `ffprobe` (video/audio; missing fails with `FFMPEG_NOT_FOUND` or `PROCESSOR_UNAVAILABLE`; missing `libwebp` falls back to Sharp), Poppler `pdftoppm` (PDF page images; missing fails with `PROCESSOR_UNAVAILABLE`, text extraction still works), LibreOffice `soffice` (Office-to-PDF; missing fails with `PROCESSOR_UNAVAILABLE`) |
| Gemini | Optional (`FILEVORA_GEMINI_API_KEY`). Off by default. Required only for descriptions, description list filters, and semantic search (experimental); missing key returns `DESCRIPTION_NOT_CONFIGURED` |
| Serverless / edge | Auto-spawning a worker is rejected (`WORKER_UNSUPPORTED_RUNTIME`). HTTP handlers can run on serverless only with `processing.mode: "distributed"`, `spawn: "never"`, and a separate long-running `filevora worker` |
| Payvora coexistence | Independent packages, no shared dependency, separate table prefixes (`filevora_*` vs `payvora_*`). See [docs/agents/coexistence-payvora.md](docs/agents/coexistence-payvora.md) |

Full compatibility matrix: [docs/compatibility.md](docs/compatibility.md). Configuration rules: [docs/configuration.md](docs/configuration.md). Step-by-step setup: [docs/quickstart.md](docs/quickstart.md).

## Quick start

### Try it in 60 seconds (no Docker)

For local evaluation and automated tests, `filevora/testing` runs with a temporary SQLite database, an in-process S3 emulator, and synchronous processing — no Docker, Redis, or external S3 bucket required:

```ts
import { createTestFiles, samplePng, uploadBytes } from 'filevora/testing';

const harness = await createTestFiles();
try {
  const image = await uploadBytes(harness, samplePng(), 'dot.png', 'image/png');
  const delivery = await harness.files.getDeliveryUrls(
    image.id,
    { baseUrl: 'http://localhost:3000/api/files' },
    { principal: harness.principal },
  );
  console.log({
    id: image.id,
    state: image.processingState,
    urls: Object.fromEntries(
      Object.entries(delivery.versions).map(([name, v]) => [name, v.url]),
    ),
  });
} finally {
  await harness.close();
}
```

**Local evaluation and tests only — never use `filevora/testing` or `processing.mode: "sync"` in production.** Production requires a host database, Redis (`REDIS_URL`), S3 or MinIO, and a separate `filevora worker` process (`doctor` reports `ok: false` without Redis). See [docs/agents/testing.md](docs/agents/testing.md).

### Production setup

**1. Create the server.** Database, Redis, and S3 are required. MinIO is the local S3.

```ts
import { createFiles } from 'filevora/server';

const files = createFiles({
  database: { url: process.env.FILEVORA_DATABASE_URL },
  queue: { redisUrl: process.env.REDIS_URL },
  storage: {
    s3: {
      endpoint: process.env.FILEVORA_S3_ENDPOINT,
      region: process.env.FILEVORA_S3_REGION ?? 'us-east-1',
      bucket: process.env.FILEVORA_S3_BUCKET,
      accessKeyId: process.env.FILEVORA_S3_ACCESS_KEY_ID,
      secretAccessKey: process.env.FILEVORA_S3_SECRET_ACCESS_KEY,
      forcePathStyle: true,
    },
  },
});
```

`createFiles` validates configuration and does not start a worker. Missing database, Redis, or bucket throws `INVALID_CONFIG`.

**2. Mount the HTTP handler.** You authenticate the caller. Filevora ignores `ownerId` and `tenantId` in the request body.

```ts
import { createFilesHandler } from 'filevora/http';

const handler = createFilesHandler({
  files,
  health: true,
  async authenticate(request) {
    const id = request.headers.get('x-user');
    const tenantId = request.headers.get('x-tenant');
    if (!id || !tenantId) return null;
    return { id, tenantId };
  },
  async authorize() {
    return true;
  },
  async policy() {
    return {};
  },
});
```

`handler` is `(request: Request) => Promise<Response>`. In Node, pass it through `handleNodeRequest` from `filevora/http`. `health: true` serves `GET /health` with no principal. A working host is in [examples/node-minimal](examples/node-minimal). Runnable recipes for [Express](examples/express-minimal), [Nest-style controllers](examples/nestjs-minimal), [Next.js App Router](examples/nextjs-minimal), [S3](examples/s3-compatible), [MCP over stdio](examples/mcp-stdio) (experimental data tools), and [Postgres with a worker](examples/distributed-postgres) live in `examples/`. `pnpm run recipes` runs them, and the machine-readable list is [filevora.integration.json](filevora.integration.json).

**3. Upload from the browser.** `complete()` resolves when the original is stored. Encoding may still be running.

```ts
import { createUploadClient } from 'filevora/client';

const client = createUploadClient({ endpoint: '/api/files' });
const uploaded = await client.upload(file).complete();
```

**4. Run a worker** so queued image, video, audio, and webhook jobs finish. Several machines can share one Redis URL.

```bash
REDIS_URL=redis://127.0.0.1:6379 npx filevora worker
```

The package is ESM (`"type": "module"`). Node 22.13 and newer can also `require('filevora/server')` and the other entry points. `filevora --version` and `filevora worker` run the CLI.

To scaffold the handler, a client snippet, and an env file without prompts:

```bash
npx filevora init --framework express --dry-run --json
```

## Required services

| Piece | Required |
| --- | --- |
| Metadata | `FILEVORA_DATABASE_URL`: `postgres://`, `postgresql://`, `mysql://`, `mariadb://`, `sqlite://`, or a SQLite file path |
| Queue | `REDIS_URL`. Jobs are BullMQ. Asset ids are not stored in Redis |
| Objects | S3. `FILEVORA_S3_BUCKET` plus region, endpoint, and keys. Use MinIO locally |
| Worker | `npx filevora worker` in a separate process |

`npx filevora migrate` creates `filevora_assets`, `filevora_asset_versions`, `filevora_asset_tags`, `filevora_asset_favorites`, and `filevora_asset_embeddings`. Object keys are `{tenantHash}/{fileId}_{version}.{ext}`. Gemini descriptions stay off until `FILEVORA_GEMINI_API_KEY` is set. Names are in [.env.example](.env.example). Rules are in [docs/configuration.md](docs/configuration.md).

## Features

Each line is implemented in this package. Status of what an automated test covers is in the [capability manifest](docs/agents/capabilities.json). Deeper notes stay in the linked docs.

- **Upload.** Resumable chunked sessions, pause, retry, and resume after refresh. `complete()` means the original is stored. Pass `preset` to choose the versions. [docs/agents/install.md](docs/agents/install.md)
- **Presets.** Named image, video, and PDF recipes (`thumbnail`, `avatar`, `og-image`, `hero`, `social-square`, `video-480p`, `video-720p`, `video-1080p`, `video-preview`, `poster`, `thumbnails`, `sprites`, `pdf-pages`, `pdf-cover`) plus the default `web-optimized` set. `FILEVORA_THUMBNAIL_WIDTH` is `320` or `480` (default `480`) for the image thumbnail and the legacy video poster. Custom presets use the same operations as transform. [docs/presets.md](docs/presets.md)
- **URL import.** `POST /files/from-url` returns an asset id, then the SDK downloads the URL, sniffs the bytes, and queues the same encoding jobs. Private and metadata addresses are rejected. [docs/configuration.md](docs/configuration.md)
- **Transform.** One config object: `image.resize`, `image.crop`, `video.resize`, `video.crop`, `video.trim`, `pdf.removePages`. `replace` defaults to `false` (pass `replace: true` to overwrite in place). [docs/agents/transform.md](docs/agents/transform.md)
- **Processing.** Image presets write WebP thumbnail, optimized, and HD with Sharp and do not enlarge the source. Video presets write an H.264 MP4, a WebP poster, thumbnail strips, and sprite sheets with a VTT and JSON timeline. Audio presets transcode to MP3, AAC, Opus, or WAV, normalize loudness with EBU R128, and write a waveform plus probe metadata. The default `web-optimized` audio path still writes AAC in an M4A file. PDF text extraction reads literal text, including a per-page JSON description (`pdf-text`). `POST /files/merge-pdf` and `POST /files/:id/split` build new PDFs. LibreOffice (`soffice`) converts Office files when it is installed (`office-pdf`); `filevora doctor` warns when it is missing. `pdftoppm` from Poppler renders page thumbnails (`pdf.pages`, presets `pdf-pages` and `pdf-cover`) and a PNG of page 1 during normalize. A missing binary leaves text extraction working and fails page images with `PROCESSOR_UNAVAILABLE`. CSV and XLSX return row counts. OCR returns `OCR_NOT_CONFIGURED`.
- **Progress.** `GET /files/:fileId/progress` is one event shape for upload, download, and processing: `phase`, `state`, `percentage`, `etaMs`, and a terminal `versions` list. SSE is the default. JSON is the fallback. The browser client sends the host `Authorization` header.
- **Versions and delivery.** `GET /files/:fileId/versions` returns signed URLs. `_original` is available as soon as the upload is verified, including while encoding is queued or after it fails.
- **Webhooks.** Optional `FILEVORA_WEBHOOK_URL` or a per-request `webhook`. Events are `upload.completed`, `processing.completed`, `processing.failed`, `transform.completed`, and, for assets that asked for a description, `description.completed` and `description.failed`. The body is the terminal progress event, HMAC-signed. [docs/agents/webhooks.md](docs/agents/webhooks.md)
- **Retention and cleanup.** `FILEVORA_RETENTION_*` and `FILEVORA_UNUSED_RETENTION_DAYS`. A delivery URL updates `last_accessed_at` on the asset row. Grace > 0 moves candidates to trash. Cleanup also removes old orphans and expired trash (even when retention is off). Pins are kept from retention. [docs/agents/retention.md](docs/agents/retention.md)
- **Trash and restore.** Soft-delete into a per-tenant trash, restore until `purge_after`, then permanent purge. Explicit trash APIs work when the request omits `policy.trashEnabled`. `FILEVORA_TRASH_ENABLED` defaults to `false` so `DELETE` stays permanent (1.0). A request may set `policy.trashEnabled` and `policy.trashRetentionDays`. Legal erasure uses `permanent=true` or purge. [docs/trash.md](docs/trash.md)
- **Folders.** Optional folder tree. `FILEVORA_FOLDERS` defaults to `false`. Existing files stay at the root until moved. [docs/agents/folders.md](docs/agents/folders.md)
- **Content deduplication.** Exact-byte reuse per tenant: `dedup.mode` defaults to `off` (1.6 storage). Opt-in `share` or `return-existing` plus `onDuplicate` on upload/import paths; owner-only instant upload; `findDuplicates` and duplicate report. Quota stays logical; usage reports `dedupSavedBytes`. Covered by `packages/filevora/test/dedup-*.test.ts`. [docs/dedup.md](docs/dedup.md)
- **Usage and quotas.** `files.getUsage` / `GET /usage` reports quota used, storage breakdown, type buckets, and trash. Per-tenant limits via `policy().tenantQuotaBytes` (`null` = unlimited); fallback `FILEVORA_TENANT_QUOTA_BYTES`. Quota counts originals + pending; versions are reported separately. [docs/usage-and-quotas.md](docs/usage-and-quotas.md)
- **Job management.** Durable job history with list/retry/cancel/reprocess (`GET /jobs`, `POST /jobs/:id/retry`, `POST /files/:id/reprocess`). Never returns payloads or secrets. [docs/jobs.md](docs/jobs.md)
- **Event log.** Cursor-polled outbox as a webhook alternative (`GET /events` with long polling, `GET /events/stream` SSE that resumes from `Last-Event-ID`, `files.watchEvents`). Payloads without signed URLs; shared `eventId` with webhooks. [docs/events.md](docs/events.md)
- **Upload safety.** Optional ClamAV scan after the original is stored and before encoding. No scanner means the scan is skipped. `FILEVORA_EXIF_STRIP` defaults to `gps`. `FILEVORA_TYPE_MAX_BYTES` limits size by the sniffed type, not the extension.
- **Test helpers.** `filevora/testing` uses SQLite, an in-process S3 emulator, Redis, and synchronous processing when `env` is `test`. [docs/agents/testing.md](docs/agents/testing.md)
- **Init and doctor.** `filevora init` detects Express, Fastify, Hono, Next.js, or Node and writes files only with `--force` when they already exist. The env template sets `FILEVORA_DEFAULT_PRESET`. `filevora doctor` checks config, database, storage, Redis, ffmpeg, ffprobe, the scanner, webhooks, unknown env vars, and that the default preset exists. `health: true` serves that report. [docs/agents/init.md](docs/agents/init.md) · [docs/agents/doctor.md](docs/agents/doctor.md)
- **Manifest and MCP.** `filevora manifest --json` and `readManifest()` return the versioned capability document. `filevora mcp` is an MCP server over stdio (stable: the transport, protocol negotiation, and the diagnostic tools `manifest_lookup`, `validate_config`, `doctor`, `validate_list_query`, `descriptions_status`). It needs the optional peer `@modelcontextprotocol/server` (`^2.5.0`), which Filevora does not install. [docs/agents/manifest.md](docs/agents/manifest.md)
- **MCP data tools (experimental).** An AI agent can list, search, and inspect files, create text files, import from URLs, manage tags, attrs, visibility, trash, and jobs, read usage and events, and mint short-lived delivery links, through `filevora mcp --tenant <id> --scopes read` (stdio) or `createFilesMcpHandler` from `filevora/mcp` (Streamable HTTP behind your `authenticate`). Scopes `read` (default), `write`, `delivery`; per-principal rate limits shared through Redis. Shipped and tested, but excluded from the 1.x semver stability promise. The tenant comes from the server or your authentication, never from the model: 1.6.0 removed the `tenantId`/`env` tool arguments (security); see [docs/mcp.md#migrating-from-15](docs/mcp.md#migrating-from-15). [docs/mcp.md](docs/mcp.md) · [docs/agents/mcp.md](docs/agents/mcp.md)
- **Storage.** S3-compatible storage via `FILEVORA_S3_BUCKET`, `FILEVORA_S3_REGION`, `FILEVORA_S3_ENDPOINT`, `FILEVORA_S3_ACCESS_KEY_ID`, and `FILEVORA_S3_SECRET_ACCESS_KEY`. Clients can PUT straight to S3 with a signed single or multipart upload; complete verifies the object and starts processing ([docs/direct-upload.md](docs/direct-upload.md)). `filevora init --profile local-s3` writes a MinIO Compose file and does not start Docker. Postgres tables use `FILEVORA_DATABASE_SCHEMA` (default `filevora`).
- **Descriptions.** Optional Gemini descriptions for images, video, audio, and PDFs. `describe` overrides `FILEVORA_DESCRIBE_FILES` (default off). Content is sent to Google only when a description runs. [docs/descriptions.md](docs/descriptions.md)
- **Semantic search (experimental).** Optional natural-language search (`POST /files/semantic-search`, `files.semanticSearch`, MCP `semantic_search_files`) using `gemini-embedding-2` vectors stored in your host database. Shipped and tested, but excluded from the 1.0 semver stability promise (`minScore` default `0.65` is provisional). [docs/search.md](docs/search.md)
- **AI diagnostics (experimental).** Optional in-process `explainError(error, explainer?)` hook (`FILEVORA_DIAGNOSTICS_AI_*`) that redacts secrets before passing an error report to a host-supplied `Explainer`. Shipped and tested, but excluded from the 1.0 semver stability promise; no built-in LLM provider client is included. [adr/0030-experimental-features.md](adr/0030-experimental-features.md)
- **HLS output (experimental).** On-demand adaptive streaming for long videos: the `video-hls` preset or the `video.hls` transform writes an HLS package as version `hls` (fMP4 or MPEG-TS segments, a `360,480,720,1080` ladder that never upscales, shared AAC audio). `files.getHlsUrl` and `versions.hls.url` return the master playlist URL, served by `GET /content/hls/:token/*` (private, token in the path) or `GET /public/:fileId/hls/*`; segments redirect to short-lived presigned S3 URLs or are proxied. Needs FFmpeg 4.2 or newer with the `hls` muxer, `libx264`, and `aac` on the worker (`filevora doctor` checks it). Shipped and tested at the HTTP level, but excluded from the 1.x semver stability promise; playback in browsers is not tested here. [docs/hls.md](docs/hls.md) · [benchmark](docs/benchmarks/hls.md)
- **Observability (experimental).** OpenTelemetry traces and metrics through your own SDK: install the optional peer `@opentelemetry/api` and Filevora emits spans from the HTTP request through the BullMQ queue (the worker's job span links to the enqueue span) into FFmpeg, Sharp, S3, Gemini, and webhooks, plus metrics for uploads, jobs, queue depth, delivery, storage latency, webhooks, quotas, trash, and the event log. Filevora never registers providers or exporters and never records tokens, object keys, filenames, or file contents. Workers load your setup with `filevora worker --telemetry-setup ./otel-setup.mjs` or `FILEVORA_TELEMETRY_SETUP`; `filevora doctor` checks it; `captureTelemetry()` in `filevora/testing` asserts it in tests. Span and metric names may change before promotion. [docs/observability.md](docs/observability.md) · [ADR 0037](adr/0037-observability-opentelemetry.md)
- **Framework helpers.** `filevora/next`, `filevora/express`, `filevora/fastify`, and `filevora/hono` adapt the HTTP handler. `filevora/react` exports `useUpload`, `useFileProgress`, and `useUsage` and renders no UI. `filevora/client` stays free of Node builtins. [docs/frameworks.md](docs/frameworks.md)
- **Metadata databases.** PostgreSQL, MySQL or MariaDB, or SQLite, chosen by the database URL scheme. A URL is required.
- **Access control.** Assets are `private` or `public` (default `private`). Private downloads use HMAC `/content` URLs or S3 presigned URLs. `signProxyUrl` always streams through Filevora. `mintDownloadTicket` returns a short attachment URL. Public downloads use `/public`. `POST /files/:fileId/revoke-urls` invalidates older links. [docs/access-control.md](docs/access-control.md)
- **Host fields.** String `attrs` on create and `PATCH /files/:id/attrs`. Manual tags, per-user favorites, and hide-from-library need the notes in [docs/agents/host-integration.md](docs/agents/host-integration.md). `POST /files/text` stores text with no encode job. Preset `media-library` publishes `HD`, `STD`, and `SD`.
- **Placeholders (1.9).** Optional ThumbHash, BlurHash, dominant color, and aspect ratio on file metadata for grids and skeletons (`FileRecord.placeholder` on list/get/progress). Decode in the browser with `filevora/client/placeholders` or `usePlaceholder` from `filevora/react`. Not on delivery routes. [docs/placeholders.md](docs/placeholders.md)
- **Smart crop.** Optional tighter image twins (`HD-smart`, `SD-smart`, `hd-smart`, `thumbnail-smart`). `FILEVORA_SMART_CROP_ENABLED` defaults to `false`, so counterparts stay unchanged until the host opts in. Images only. [docs/smart-crop.md](docs/smart-crop.md)
- **Bulk operations.** `files.bulk` and `POST /files/bulk/*` run trash, metadata, or reprocess on many files (sync or async). [docs/bulk.md](docs/bulk.md)
- **ZIP archives.** Mint a ZIP download URL; stream or prepared mode. [docs/archives.md](docs/archives.md)

This package does not bill, issue accounts, or render a UI.

## Library methods

Every feature is a typed method you can call in process from `filevora/server`. You do not need the HTTP handler or `filevora/client`. Each HTTP route calls the method listed next to it in the [HTTP API](#http-api) table, so validation, limits, and error codes are the same.

```ts
import { createFiles, isFileSdkError } from 'filevora/server';

const files = createFiles();
const ctx = { principal: { id: 'user-1', tenantId: 'acme' } };
```

Instance methods take a `ctx` (`RequestContext`) as their last argument. `ctx.principal` is the caller your app has already authenticated, and its `tenantId` scopes every read and write. You can also set `ctx.policy` (`UploadPolicy`: `maxFileBytes`, `allowedMimeTypes`, `ownerId`) to narrow upload limits. Filevora does not check permissions here; your app decides what the principal may do before it calls a method.

Failures throw a `FileSdkError` with a stable `code` (see [docs/errors](docs/errors)). `isFileSdkError(error)` narrows it. Description filters without a Gemini key throw `DESCRIPTION_NOT_CONFIGURED`.

```ts
try {
  await files.get('file_missing', ctx);
} catch (error) {
  if (isFileSdkError(error) && error.code === 'FILE_NOT_FOUND') {
    // 404 in your app
  }
}
```

### Upload

**`createUpload(input, ctx): Promise<Upload>`** starts a resumable upload. `input` is `{ filename, mimeType, bytes, checksum?, idempotencyKey?, preset?, metadata?, visibility?, webhook?, describe? }`. Parts are `session.partSize` bytes, and the last part holds the rest. Errors: `INVALID_CONFIG` (missing fields), `FILE_TOO_LARGE`, `UNSUPPORTED_MIME`, `CHECKSUM_MISMATCH` (not a SHA-256 hex digest), `IDEMPOTENCY_CONFLICT`, `QUOTA_EXCEEDED`, `TRANSFORM_REJECTED` (unknown preset), `FORBIDDEN` (public files disabled).

**`writePart(sessionId, partNumber, body, ctx): Promise<{ partNumber, etag, bytes }>`** stores one part. `body` is a `Uint8Array`. Errors: `UPLOAD_PART_MISSING` (part number outside the session), `UPLOAD_SIZE_MISMATCH`, `UPLOAD_EXPIRED`, `NOT_FOUND`.

**`completeUpload(sessionId, { parts?, checksum? }, ctx): Promise<FileRecord>`** assembles and sniffs the original, then queues the preset. Errors: `UPLOAD_PART_MISSING`, `UPLOAD_SIZE_MISMATCH`, `MIME_MISMATCH`, `UNSUPPORTED_MIME`, `CHECKSUM_MISMATCH`, `FILE_TOO_LARGE`.

```ts
const bytes = new Uint8Array(await readFile('photo.png'));
const session = await files.createUpload(
  { filename: 'photo.png', mimeType: 'image/png', bytes: bytes.byteLength, preset: 'avatar' },
  { ...ctx, policy: { maxFileBytes: 5_000_000 } },
);
for (let part = 1; part <= session.partCount; part += 1) {
  const start = (part - 1) * session.partSize;
  await files.writePart(session.id, part, bytes.subarray(start, start + session.partSize), ctx);
}
const file = await files.completeUpload(session.id, {}, ctx);
```

**`getUpload(sessionId, ctx): Promise<Upload>`** reads a session. **`abortUpload(sessionId, ctx): Promise<void>`** aborts it and removes stored parts; a verified session throws `INVALID_CONFIG`. **`partUploadUrls(sessionId, ctx): Promise<Record<string, string>>`** returns presigned part URLs for an S3 multipart session.

```ts
const current = await files.getUpload(session.id, ctx);
if (current.status !== 'verified') await files.abortUpload(session.id, ctx);
```

**`createDirectUpload(input, ctx): Promise<DirectUploadGrant>`** signs a single PUT or multipart part URLs straight to S3. `input` is `{ filename, mimeType, bytes, mode?: 'single' | 'multipart', preset?, describe? }`. Filesystem storage throws `INVALID_CONFIG`. **`completeDirectUpload(sessionId, { parts?, describe? }, ctx): Promise<FileRecord>`** heads the object, checks the size and sniffed type, applies the EXIF policy and the scanner, and queues processing. Errors: `UPLOAD_PART_MISSING`, `UPLOAD_SIZE_MISMATCH`, `MIME_MISMATCH`, `UNSUPPORTED_MIME`. See [docs/direct-upload.md](docs/direct-upload.md).

```ts
const grant = await files.createDirectUpload({ filename: 'clip.mp4', mimeType: 'video/mp4', bytes: size }, ctx);
await fetch(grant.url!, { method: 'PUT', headers: grant.headers, body });
const file = await files.completeDirectUpload(grant.uploadId, {}, ctx);
```

**`createFromUrl({ url, preset?, visibility?, webhook?, describe?, attrs?, metadata? }, ctx): Promise<FileRecord>`** returns the asset before the download finishes, then downloads, sniffs, and queues the preset. Pass one progressive http(s) file. A YouTube page, HLS playlist, or DASH manifest is not a media file. Resolve those in the host first. Errors: `INVALID_CONFIG` (no `url`), `REMOTE_URL_SCHEME`, `REMOTE_URL_CREDENTIALS`, `REMOTE_URL_PORT`, `REMOTE_URL_HOST`, `REMOTE_URL_BLOCKED`.

```ts
const imported = await files.createFromUrl({ url: 'https://example.com/logo.png', preset: 'thumbnail' }, ctx);
```

### Read and list

**`get(fileId, ctx, { detailed?, includeTrashed? }): Promise<FileRecord>`** reads one asset. `detailed` defaults to `true`. Trashed files return `FILE_NOT_FOUND` unless `includeTrashed: true`. Error: `FILE_NOT_FOUND`.

**`getMany(fileIds, ctx, { includeTrashed? }): Promise<FileRecord[]>`** reads many assets in request order and skips missing, deleted, or (by default) trashed ids. More than 20 ids return summary `asset` blocks.

```ts
const one = await files.get(file.id, ctx);
const many = await files.getMany([file.id, imported.id], ctx);
```

**`list(query, ctx): Promise<Page<FileRecord>>`** lists the tenant's assets. `query` (`ListQueryInput`) takes `type`, `createdFrom`/`createdTo`, `updatedFrom`/`updatedTo`, `mime`, `filename`, `sizeMin`/`sizeMax`, `durationMin`/`durationMax`, `widthMin`/`heightMin`, `status`, `visibility`, `preset`, `trashed` (`exclude` | `include` | `only`), `sort` (including `trashedAt`), `order`, `limit`, and `cursor`. `q`, `descriptionStatus`, and `hasDescription` need a Gemini key. Error: `LIST_QUERY_INVALID`. See [docs/list.md](docs/list.md) and [docs/trash.md](docs/trash.md).

**`listFileIds({ limit?, cursor? }, ctx): Promise<{ fileIds, nextCursor }>`** returns ids only.

```ts
const page = await files.list({ type: 'image', sort: 'created', order: 'desc', limit: 20 }, ctx);
const next = page.nextCursor ? await files.list({ type: 'image', cursor: page.nextCursor }, ctx) : null;
const trash = await files.list({ trashed: 'only', sort: 'trashedAt', order: 'desc' }, ctx);
```

**`semanticSearch(input, ctx): Promise<SemanticSearchFilesPage>` (experimental)** runs semantic search over described assets. Excluded from the 1.0 semver stability promise. Each asset is embedded with `gemini-embedding-2` from its description plus a rendition of the file itself where Google accepts one (see the table in [docs/search.md](docs/search.md)), and the text prompt is embedded with the same model at query time. `input` (`SemanticSearchFilesInput`) is `{ query, minScore?, maxResults?, limit?, cursor? }` plus the list filters. Each hit has a `score`. Errors: `DESCRIPTION_NOT_CONFIGURED`, `SEMANTIC_SEARCH_QUERY_INVALID`, `EMBEDDING_UNAVAILABLE`. See [docs/search.md](docs/search.md).

```ts
const hits = await files.semanticSearch({ query: 'a red bicycle at night', type: 'image', limit: 10 }, ctx);
```

**`delete(fileId, ctx, options?: { permanent?: boolean }): Promise<void>`** permanently deletes by default (`trash.enabled` false, 1.0 behavior). With `FILEVORA_TRASH_ENABLED=true`, soft-trashes unless `permanent: true`. Error: `FILE_NOT_FOUND`.

**`trash` / `restore` / `purge` / `trashMany` / `restoreMany` / `emptyTrash`** move files through the trash lifecycle. Explicit trash APIs work when the request omits `policy.trashEnabled`. `policy.trashEnabled: false` returns `TRASH_DISABLED` for trash, restore, and empty-trash. Restore after `purge_after` is `TRASH_EXPIRED`. See [docs/trash.md](docs/trash.md).

```ts
await files.delete(file.id, ctx);
await files.trash(file.id, ctx);
await files.restore(file.id, ctx);
await files.purge(file.id, ctx);
await files.emptyTrash(ctx, { dryRun: true });
```

**`getUsage(ctx, options?: { ownerId?, fresh? }): Promise<UsageReport>`** returns quota used, storage breakdown, by-type originals, and trash for the tenant (optional owner scope). `fresh: true` bypasses the Redis usage cache. Authorize HTTP with `usage.read` / `usage.read.owner`. See [docs/usage-and-quotas.md](docs/usage-and-quotas.md).

```ts
const usage = await files.getUsage(ctx);
// usage.quota.usedBytes vs usage.quota.limitBytes; usage.trash.bytes still count
```

### Processing

**`transform(fileId, request, ctx): Promise<TransformLaunch>`** queues a transform and returns `{ launched, jobId, fileId, sourceFileId, replace }`. `request` (`TransformRequest`) is `{ operations?, preset?, replace?, webhook? }`. `replace` defaults to `false` (creates a new asset id); pass `replace: true` to overwrite the existing asset in place. Errors: `TRANSFORM_REJECTED` (names the field, the detected type, and the valid operations), `FILE_NOT_FOUND`. See [docs/agents/transform.md](docs/agents/transform.md).

```ts
await files.transform(file.id, { operations: [{ op: 'image.resize', width: 640 }] }, ctx);
await files.transform(file.id, { preset: 'og-image', replace: false }, ctx);
```

**`mergePdfs(fileIds, ctx, describe?)`** merges 2 to 20 PDFs into a new asset and returns `{ fileId, jobId, sourceFileIds }`. **`splitPdf(fileId, ranges, ctx, describe?)`** writes one new PDF per page range (1 to 20 ranges) and returns `{ sourceFileId, fileIds, jobId }`. Error: `TRANSFORM_REJECTED` (not a PDF, or a count out of range).

```ts
const merged = await files.mergePdfs([pdfA.id, pdfB.id], ctx);
const split = await files.splitPdf(merged.fileId, [[1, 2], [3]], ctx);
```

**`describeFile(fileId, ctx): Promise<FileRecord>`** queues or refreshes a Gemini description, which also writes the search vector. Error: `DESCRIPTION_NOT_CONFIGURED`. See [docs/descriptions.md](docs/descriptions.md).

```ts
const pending = await files.describeFile(file.id, ctx);
```

**`normalize(fileId, { kind, schema?, invalidRows?, sheet? }, ctx)`** reads a PDF (text, page count, page-1 preview) or a CSV or XLSX table (`kind: 'tabular'`, optional column `schema`), and stores the result as the `normalized` JSON version. Error: `UNSUPPORTED_MIME`.

```ts
const table = await files.normalize(csv.id, { kind: 'tabular', schema: { columns: { email: { type: 'email', required: true } } } }, ctx);
```

**`listPresets(): PresetSummary[]`** lists built-in presets plus the custom presets in this instance's config. The module-level `listPresets(custom?)` does the same without an instance.

```ts
const names = files.listPresets().map((preset) => preset.name);
```

### Progress and jobs

**`processingSnapshot(fileId, ctx, { baseUrl? }): Promise<ProgressEvent>`** returns one progress event (`phase`, `state`, `percentage`, `etaMs`, `terminal`). With `baseUrl`, a terminal success includes `versions` with URLs.

**`watchProgress(fileId, ctx, { baseUrl?, intervalMs?, signal? }): AsyncGenerator<ProgressEvent>`** yields each changed snapshot until the terminal one. This is the stream `GET /files/:fileId/progress` sends as SSE. Image and document jobs yield only the terminal event. Abort `signal` to stop early. Error: `FILE_NOT_FOUND`.

```ts
for await (const event of files.watchProgress(file.id, ctx, { baseUrl: 'https://app.example/api/files' })) {
  console.log(event.phase, event.state, event.percentage);
}
```

**`getJob(jobId, ctx): Promise<ProcessingJob>`** and **`cancelJob(jobId, ctx): Promise<ProcessingJob>`** read or cancel a queued job by the `jobId` that `transform`, `mergePdfs`, and `splitPdf` return. Error: `NOT_FOUND`. **`process(fileId, {}, ctx)`** queues the asset's preset again under a new job id. While the upload's own preset job is still queued or running, it returns that job instead of queuing a second run.

```ts
const job = await files.getJob(launch.jobId, ctx);
if (job.state === 'queued') await files.cancelJob(job.id, ctx);
```

### Delivery and access control

**`getDeliveryUrls(fileId, { baseUrl, expiresInSeconds? }, ctx): Promise<DeliveryResult>`** signs URLs for the original and every ready version. Public assets get `/public` URLs. Private S3 originals get presigned URLs. Errors: `NOT_FOUND` (upload not verified), `INVALID_CONFIG` (TTL outside 30 to 86400 seconds).

**`signUrl(fileId, { version?, expiresIn?, download?, ip?, baseUrl? }, ctx): Promise<{ url, expiresAt }>`** signs one `/content` URL. `ip` binds it to a client address. `download` sets the download file name.

```ts
const delivery = await files.getDeliveryUrls(file.id, { baseUrl: 'https://app.example/api/files' }, ctx);
const link = await files.signUrl(file.id, { version: 'thumbnail', expiresIn: 300 }, ctx);
```

**`setVisibility(fileId, 'public' | 'private', ctx): Promise<FileRecord>`** changes visibility. Errors: `INVALID_CONFIG` (other values), `FORBIDDEN` (public files disabled). **`revokeUrls(fileId, ctx): Promise<{ fileId, revoked: true }>`** rotates the asset salt so every earlier signed URL fails with `DELIVERY_REVOKED`.

```ts
await files.setVisibility(file.id, 'public', ctx);
await files.revokeUrls(file.id, ctx);
```

**`openOriginal(token, range?, ip?): Promise<OpenedContent>`** reads the bytes behind a signed `/content` token. No principal is needed. **`openPublic(fileId, version, range?): Promise<OpenedContent>`** reads a public version. `range` is `{ start, end? }`, and a range read returns a `Uint8Array` body; otherwise `body` is a stream. Errors: `DELIVERY_MALFORMED`, `DELIVERY_BAD_SIGNATURE`, `DELIVERY_EXPIRED`, `DELIVERY_REVOKED`, `DELIVERY_IP_DENIED`, `DELIVERY_NOT_FOUND`, `DELIVERY_PRIVATE`.

```ts
const token = new URL(link.url).pathname.split('/content/')[1]!;
const opened = await files.openOriginal(decodeURIComponent(token));
const head = await files.openPublic(file.id, '_original', { start: 0, end: 1023 });
```

Module functions: `signDeliveryToken(secret, claims)` and `verifyDeliveryToken(token, keys)` sign and check tokens without an instance.

**`getHlsUrl(fileId, { expiresIn?, baseUrl? }, ctx): Promise<HlsUrlResult>` (experimental)** returns `{ fileId, url, expiresAt, packageId }` for the file's HLS master playlist (HLS output is excluded from the 1.x semver stability promise). Private files get `/content/hls/{token}/master.m3u8` (default TTL `FILEVORA_HLS_URL_TTL_SECONDS`, 14400 s); public files get `/public/{fileId}/hls/master.m3u8` and `expiresAt: null`. **`getHlsInfo(fileId, ctx): Promise<HlsInfo>` (experimental)** returns the package metadata (renditions, segment count, bytes) without URLs. Errors: `FILE_NOT_FOUND`, `NOT_FOUND` (no ready `hls` version). See [docs/hls.md](docs/hls.md).

### Retention and operations

**`retentionSweep({ dryRun? }, ctx): Promise<CleanupReport>`** applies `FILEVORA_RETENTION_*` for `ctx.principal.tenantId` and removes old orphans. Pinned assets are kept. **`touch(fileId, ctx): Promise<void>`** records that your app used the asset, which resets its unused-retention clock. See [docs/agents/retention.md](docs/agents/retention.md).

```ts
const plan = await files.retentionSweep({ dryRun: true }, ctx);
await files.touch(file.id, ctx);
```

**`doctor(): Promise<DoctorReport>`** runs the `filevora doctor` checks for this instance's config. `GET /health` serves the same report. **`migrate(): Promise<{ ok: true, mode: 'stored' }>`** creates the Filevora tables in the host database like `filevora migrate`.

```ts
const report = await files.doctor();
if (!report.ok) console.error(report.checks.filter((check) => check.status === 'fail'));
```

**`ensureWorker(): number`** starts the embedded worker child when the config allows it and returns its pid. **`close(): Promise<void>`** stops the child, closes the database and storage, and releases the queue connection.

**`verifyWebhookSignature({ secret, body, timestamp, signature, toleranceSeconds? }): boolean`** checks a received webhook. Pass the raw body and the `X-Filevora-Timestamp` and `X-Filevora-Signature` headers. The default tolerance is 300 seconds.

```ts
import { verifyWebhookSignature } from 'filevora/server';

const ok = verifyWebhookSignature({
  secret: process.env.FILEVORA_WEBHOOK_SECRET!,
  body: rawBody,
  timestamp: request.headers.get('x-filevora-timestamp'),
  signature: request.headers.get('x-filevora-signature'),
});
```

### Host fields and delivery

Full steps for another application are in [docs/agents/host-integration.md](docs/agents/host-integration.md).

**`patchAttrs(fileId, attrs, ctx, mode?): Promise<FileRecord>`** merges string attributes. Pass `'replace'` to drop previous host keys. Keys starting with `filevora` are rejected. `PATCH /files/:id/attrs` merges. `PUT /files/:id/attrs` replaces.

**`replaceTags` / `addTags` / `removeTags`** edit manual tags. A later Gemini description does not delete manual tags.

**`setFavorite(fileId, favorite, ctx)`** is per principal inside the tenant. Stored mode. **`setLibraryHidden(fileId, hidden, ctx)`** hides the asset from the default list.

**`createTextFile({ text, name?, attrs?, visibility? }, ctx)`** stores up to 200000 characters, marks the asset ready, and does not queue an encode. `POST /files/text`.

**`signProxyUrl(fileId, { version?, expiresIn?, baseUrl? }, ctx)`** returns an inline HMAC URL that always streams through Filevora. **`mintDownloadTicket(fileId, { version?, filename?, expiresIn?, baseUrl? }, ctx)`** returns an attachment URL lasting 30–600 seconds (default 120).

**`explainError(error, explainer?)` (experimental)** returns the redacted error report plus an optional `suggestion` from your own in-process explainer (excluded from the 1.0 semver stability promise). **`redactConfig(files.config)`** returns the resolved config with secrets removed, like `filevora config validate`. `readManifest()` from `filevora/manifest` returns the capability manifest.

```ts
console.log(redactConfig(files.config));
```

## HTTP API

Routes come from `HTTP_ROUTES`. The host principal is required on every route except `GET /content/:token` and `GET /public/:fileId/:version`. Paths are relative to `basePath` (for example `/api/files`).

| Method | Path | Description | Library method |
| --- | --- | --- | --- |
| `POST` | `/uploads` | Start a resumable upload. Returns the session and part URLs. | `createUpload`, `partUploadUrls` |
| `GET` | `/uploads/:uploadId` | Read an upload session. | `getUpload` |
| `PUT` | `/uploads/:uploadId/parts/:partNumber` | Write one raw part. | `writePart` |
| `POST` | `/uploads/:uploadId/complete` | Assemble the original and queue processing. Returns the file record. | `completeUpload` |
| `POST` | `/uploads/:uploadId/abort` | Abort the session. | `abortUpload` |
| `POST` | `/retention/cleanup` | Run retention (disabled by default; opt in with `allowRetentionCleanup: true`). Body `{ dryRun?: boolean }`. Also purges expired trash. | `retentionSweep` |
| `POST` | `/files/from-url` | Import a progressive http(s) file URL. Optional `preset` and `attrs`. Returns the file record before the download finishes. | `createFromUrl` |
| `POST` | `/files/text` | Store a text asset. No encode job. Body `{ text, name?, visibility?, attrs? }`. | `createTextFile` |
| `POST` | `/files/batch` | Read many files by id. Body `{ fileIds }`. Returns `{ files }`. | `getMany` |
| `GET` | `/files` | List files for the tenant. Filters include `type=text`, tags, `favorited`, `includeHidden`, and `trashed`. See [docs/list.md](docs/list.md). | `list` |
| `POST` | `/files/trash` | Trash many files. Body `{ fileIds }`. | `trashMany` |
| `POST` | `/files/restore` | Restore many files. Body `{ fileIds }`. | `restoreMany` |
| `POST` | `/trash/empty` | Permanently purge every trashed file in the tenant (optional `ownerId`, `dryRun`). Gate `trash.empty` in `authorize`. | `emptyTrash` |
| `GET` | `/usage` | Tenant (or owner) storage usage and quota. Query `ownerId`, `fresh=true`. Authorize `usage.read` / `usage.read.owner`. | `getUsage` |
| `POST` | `/files/semantic-search` | Semantic search (experimental). Requires `FILEVORA_GEMINI_API_KEY`. See [docs/search.md](docs/search.md). | `semanticSearch` |
| `GET` | `/files/:fileId` | Read one file. | `get` |
| `DELETE` | `/files/:fileId` | Permanent delete by default; soft-trash when `trash.enabled`. Pass `?permanent=true` for legal erasure. | `delete` |
| `POST` | `/files/:fileId/trash` | Move one file to trash. | `trash` |
| `POST` | `/files/:fileId/restore` | Restore one file from trash. | `restore` |
| `POST` | `/files/:fileId/purge` | Permanently delete one file (live or trashed). | `purge` |
| `GET` | `/files/:fileId/versions` | Signed URLs for every ready version of a private asset. Public assets use `/public` URLs. | `getDeliveryUrls` |
| `POST` | `/uploads/direct` | Sign a direct S3 upload. | `createDirectUpload` |
| `POST` | `/uploads/direct/:uploadId/complete` | Verify a direct S3 upload and queue processing. | `completeDirectUpload` |
| `POST` | `/files/merge-pdf` | Merge PDFs into a new asset. | `mergePdfs` |
| `POST` | `/files/:fileId/split` | Split a PDF by page ranges. | `splitPdf` |
| `POST` | `/files/:fileId/describe` | Queue a Gemini description for an existing asset. Stored mode and `FILEVORA_GEMINI_API_KEY` are required. | `describeFile` |
| `POST` | `/files/:fileId/transform` | Queue a transform. Body may be `operations` or `preset` (single-output presets accept extra `operations` after the preset). Returns `{ launched, jobId, fileId, sourceFileId, replace }`. | `transform` |
| `GET` | `/files/:fileId/progress` | Progress event as `text/event-stream` or JSON. | `watchProgress`, `processingSnapshot` |
| `POST` | `/files/:fileId/delivery` | Sign delivery URLs. Optional `expiresInSeconds`. | `getDeliveryUrls` |
| `GET` | `/content/:token` | Download bytes for a signed token. No principal. 403 with a `DELIVERY_*` code when the token is bad. | `openOriginal` |
| `GET` | `/public/:fileId/:version` | Download a public asset with no signature. Private assets return `DELIVERY_PRIVATE`. | `openPublic` |
| `GET` | `/content/hls/:token/*` | HLS output (experimental): master, media playlists, init and media segments of one package. The token is in the path; no query string. | `openHlsPrivate` |
| `GET` | `/public/:fileId/hls/*` | HLS output (experimental) for a public asset, no token. | `openHlsPublic` |
| `PUT` | `/files/:fileId/visibility` | Set `public` or `private`. | `setVisibility` |
| `PATCH` | `/files/:fileId/attrs` | Merge host string attributes. | `patchAttrs` |
| `PUT` | `/files/:fileId/attrs` | Replace host string attributes. | `patchAttrs` with `'replace'` |
| `PUT` | `/files/:fileId/tags` | Replace manual tags. Stored mode. | `replaceTags` |
| `POST` | `/files/:fileId/tags` | Add manual tags. Stored mode. | `addTags` |
| `DELETE` | `/files/:fileId/tags` | Remove manual tags. Stored mode. | `removeTags` |
| `PUT` | `/files/:fileId/favorite` | Set or clear the caller’s favorite. Stored mode. Body `{ favorite }`. | `setFavorite` |
| `PUT` | `/files/:fileId/library-hidden` | Hide or show the asset in the default list. Body `{ hidden }`. | `setLibraryHidden` |
| `POST` | `/files/:fileId/proxy` | Sign an inline URL that always streams through Filevora. | `signProxyUrl` |
| `POST` | `/files/:fileId/download-ticket` | Sign a short-lived attachment URL. | `mintDownloadTicket` |
| `POST` | `/files/:fileId/revoke-urls` | Rotate the asset salt so older signed URLs fail. | `revokeUrls` |

`GET /health` is not in that table. It exists only when the handler is created with `health: true` (or `{ path }`). It returns the doctor report (`files.doctor()`) with no authentication. HTTP 200 when required checks pass, 503 when one fails.

Request and response shapes, which mode each route allows, and every error code are in the manifest (`catalog.endpoints`, `catalog.errors`).

## SDK

Public entry points match `package.json` `exports` and `catalog.exports` in the manifest.

### `filevora/server`

`createFiles(options?)` returns a `Files` instance with one method per feature. Every method is listed in [Library methods](#library-methods). `listPresets()` lists built-in and custom preset names. `verifyDeliveryToken` checks an HMAC token and `verifyWebhookSignature` checks a received webhook. Construction does not spawn a worker.

Also exported: `Files`, `FilesOptions`, `ResolvedConfig`, `CreateUploadInput`, `RequestContext`, `TransformRequest`, `TransformLaunch`, `DirectUploadGrant`, `OpenedContent`, `WatchProgressOptions`, `ListQueryInput`, `ProgressEvent`, `ProgressVersion`, `CleanupReport`, `DoctorReport`, `WebhookRequest`, `WebhookEventName`, `FileSdkError`, `isFileSdkError`, `redactConfig`, `explainError`, `Explainer`, `listPresets`, `PresetSummary`, `signDeliveryToken`, `verifyDeliveryToken`, `DeliveryClaims`, `fileTransformSchema`, `FileTransform`, `FileTransformInput`, `FileTransformOperation`.

### `filevora/client`

Browser-safe. It does not import Node, `sharp`, or a cloud SDK.

`createUploadClient({ endpoint })` returns `upload`, `uploadDirect`, `fetchSigned`, `fromUrl`, `transform`, `waitForProcessing`, `watchProcessing`, `history`, and `pending`. `uploadClientOptionsFromEnv` reads `FILEVORA_RESUME_*` and `FILEVORA_PROGRESS_*` in the host and passes them into the client. Resume stores: `createIndexedDbResumeStore`, `createMemoryResumeStore`.

### Framework entries

`filevora/next` (`createNextHandlers`, `uploadFormFile`), `filevora/express` (`expressMiddleware`), `filevora/fastify` (`fastifyPlugin`), `filevora/hono` (`honoHandler`), and `filevora/react` (`useUpload`, `useFileProgress`). React is an optional peer. None of these render UI. [docs/frameworks.md](docs/frameworks.md)

### `filevora/http`

`createFilesHandler(options)` and `handleNodeRequest(handler, req, res)`. Options include `authenticate`, `authorize`, `policy`, `basePath`, and `health`.

### `filevora/worker`

`startWorker`, `runWorker`, and `ensureEmbeddedWorker`. Importing the module does not start a process.

### `filevora/testing`

`createTestFiles`, `uploadBytes`, `assertProgress`, `samplePng`, `samplePdf`, `sampleMp4`, and `signTestDeliveryUrl`. [docs/agents/testing.md](docs/agents/testing.md)

### `filevora/manifest`

`readManifest()` reads the manifest shipped in the package. `buildManifest` is the generator used by `pnpm manifest`.

### `filevora/types`

Shared types, including `Principal`, `FileRecord`, `Upload`, and `DeliveryResult`. Progress event fields are `catalog.progress` in the manifest. The complete symbol list is `catalog.exports` for this module.

## CLI

The binary is `filevora`. The command list is `CLI_COMMANDS` in the package, which is also `cli` in the manifest.

| Command | What it does |
| --- | --- |
| `capabilities --json` | Print the capability manifest. |
| `manifest --json` | Print the same manifest. |
| `config validate --json` | Resolve config and print it with secrets redacted. |
| `doctor --json` | Run health checks. Exit code 1 when a required check fails. |
| `mcp` | MCP stdio server (needs `@modelcontextprotocol/server`): `manifest_lookup`, `validate_config`, `doctor`, `validate_list_query`, `descriptions_status`. `--tenant`, `--principal`, `--owner` set the server-side identity (stable) and the experimental `--scopes read,write,delivery` the scopes for the experimental MCP data tools (`list_files`, `get_file`, `create_text_file`, `trash_file`, `get_delivery_url`, ...; without a tenant they return `MCP_IDENTITY_REQUIRED`); `--authorize <module>` decides every data tool call; `--upload-root <dir>` enables `upload_local_file`; `--list-tools --json` prints the tools it would list. Tools never take `tenantId` or `env`. Unknown flags exit 1. [docs/mcp.md](docs/mcp.md) |
| `migrate` | Create `filevora_assets` and `filevora_asset_versions`. Stored mode only. |
| `cleanup [--dry-run] [--json]` | Run retention (and purge expired trash). `--tenant` selects the tenant. |
| `trash purge-expired [--dry-run] [--json]` | Permanently delete trashed files whose `purge_after` has elapsed. `--tenant` selects the tenant. |
| `trash stats --json` | Print trash counts and bytes per tenant. |
| `init [--framework express\|fastify\|hono\|next\|node] [--dry-run] [--json]` | Write handler, client snippet, and env template for the database, Redis, and S3. Refuses to overwrite without `--force`. Also accepts `--dir` and `--database-url`. |
| `init --profile local-s3` | Write a MinIO Compose file. Does not start Docker. |
| `worker [--once] [--max-jobs=N] [--max-idle-ms=M] [--config=path]` | Process the BullMQ queue. Run this in a separate process from the HTTP server. |
| `--help` | List commands. |
| `--version` | Print the package version. |

## Install with an agent

1. Read [llms.txt](llms.txt) (navigation index; not a capability claim) and [skills/filevora/SKILL.md](skills/filevora/SKILL.md).
2. Read [docs/agents/capabilities.json](docs/agents/capabilities.json) for `tested`, `productionUsage`, `productionVerified`, `maintenance`, and `unsupported` flags.
3. Confirm the host provides a supported database (`FILEVORA_DATABASE_URL`), Redis (`REDIS_URL`), and S3 or MinIO (`FILEVORA_S3_BUCKET`).
4. Run `npx filevora init --dry-run --json` and show the planned files and tables before writing or migrating.
5. Run `npx filevora migrate`, mount the HTTP handler with `authenticate` and tenant mapping ([docs/agents/host-integration.md](docs/agents/host-integration.md)), and start `npx filevora worker` in a separate process.
6. Run `npx filevora doctor --json` and review [docs/agents/production-checklist.md](docs/agents/production-checklist.md) before cutover.

## For coding agents

Start at [llms.txt](llms.txt). The manifest is the source of truth for routes, exports, environment variables, and error codes.

- [AGENTS.md](AGENTS.md) — repository rules, commands, and layout
- [llms.txt](llms.txt) — index of agent docs
- [Agent skill](skills/filevora/SKILL.md) — step-by-step integration procedure, feature table, and stop conditions
- [docs/agents/capabilities.json](docs/agents/capabilities.json) — versioned manifest (exports, routes, env, errors, progress)
- [docs/agents/capabilities.schema.json](docs/agents/capabilities.schema.json) — schema
- [docs/agents/manifest.md](docs/agents/manifest.md) — how the manifest is generated
- [docs/agents/mcp.md](docs/agents/mcp.md) — MCP server for AI agents (experimental data tools); full guide [docs/mcp.md](docs/mcp.md)
- [docs/quickstart.md](docs/quickstart.md) — step-by-step setup
- [docs/migrating-to-1.0.md](docs/migrating-to-1.0.md) — mechanical upgrade guide from `0.5.x` to `1.0`
- [docs/compatibility.md](docs/compatibility.md) — runtimes, drivers, S3 test status, optional binaries
- [docs/limitations.md](docs/limitations.md) — unsupported and out-of-scope features
- [docs/agents/production-checklist.md](docs/agents/production-checklist.md) — production cutover checklist
- [docs/agents/coexistence-payvora.md](docs/agents/coexistence-payvora.md) — running Filevora alongside Payvora
- [docs/agents/install.md](docs/agents/install.md)
- [docs/agents/decision-guide.md](docs/agents/decision-guide.md)
- [docs/agents/init.md](docs/agents/init.md)
- [docs/agents/doctor.md](docs/agents/doctor.md)
- [docs/agents/testing.md](docs/agents/testing.md)
- [docs/agents/transform.md](docs/agents/transform.md)
- [docs/agents/webhooks.md](docs/agents/webhooks.md)
- [docs/agents/retention.md](docs/agents/retention.md)
- [docs/agents/troubleshooting.md](docs/agents/troubleshooting.md)
- [docs/agents/verification.md](docs/agents/verification.md)
- [docs/agents/feedback-and-contributions.md](https://github.com/AlessandroCipolletti/Filevora/blob/master/docs/agents/feedback-and-contributions.md) — how to report a bug, request a change, or open a pull request
- [Framework helpers](docs/frameworks.md) — Next, Express, Fastify, Hono, and React hooks with no UI
- [Presets](docs/presets.md) — built-in image and video presets and custom recipes
- [docs/agents/presets.md](docs/agents/presets.md)
- [docs/access-control.md](docs/access-control.md)
- [docs/agents/access-control.md](docs/agents/access-control.md)
- [docs/configuration.md](docs/configuration.md)
- [docs/architecture.md](docs/architecture.md)
- [docs/security.md](docs/security.md)

```bash
npx filevora manifest --json
npx filevora doctor --json
npx filevora mcp --tenant <tenant-id> --scopes read
```

```ts
import { readManifest } from 'filevora/manifest';
```

### Reporting problems or proposing changes

If Filevora blocks your task because of a bug or a missing feature, read [feedback-and-contributions](https://github.com/AlessandroCipolletti/Filevora/blob/master/docs/agents/feedback-and-contributions.md) before you open an issue or a pull request. Report security vulnerabilities through a private GitHub security advisory, never a public issue. Do not edit files under `node_modules/filevora`; a fix there is lost on the next install.

## Develop this repository

Repository: https://github.com/AlessandroCipolletti/Filevora

```bash
git clone https://github.com/AlessandroCipolletti/Filevora.git
cd Filevora
pnpm install
pnpm dev          # Vite library build, watch
pnpm dev:client   # browser client only, http://127.0.0.1:5176
pnpm run ci       # typecheck, lint, knip, circular, manifest check
pnpm test:docker  # full tests with Redis, MinIO, Postgres, and MySQL in Docker
pnpm test         # needs REDIS_URL; networked S3, Postgres, and MySQL tests skip without their variables
```

The Docker services are for testing this repository only. An application still needs its own database, Redis, and S3 or MinIO.

Use `pnpm run ci`, not bare `pnpm ci`. Public imports are `filevora/server`, `filevora/client`, `filevora/http`, `filevora/next`, `filevora/express`, `filevora/fastify`, `filevora/hono`, `filevora/react`, `filevora/worker`, `filevora/types`, `filevora/testing`, and `filevora/manifest`. Contributor rules are in [AGENTS.md](AGENTS.md).

License: MIT.
