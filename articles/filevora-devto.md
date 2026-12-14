---
title: "Filevora: the self-hosted file pipeline I extracted from my production app"
published: false
description: "Resumable uploads, S3 storage, image/video/PDF processing, signed delivery, HLS, trash, usage quotas, OpenTelemetry and an MCP server, as one TypeScript library that runs inside your Node app."
tags: typescript, node, opensource, webdev
cover_image: COVER_IMAGE_URL
---

**TL;DR:** [Filevora](https://github.com/AlessandroCipolletti/Filevora) is an open-source TypeScript SDK (MIT) that handles the whole life of a file inside your own Node app: resumable upload, private S3 storage, background processing for images, video, audio and PDF, short-lived signed delivery, and cleanup. There is no Filevora account, API key or cloud. It runs on your database, your Redis and your bucket. It powers [Boostrad](https://boostrad.ai) in production, and it is now at version 1.6.

```bash
npm install filevora
```

## Why I built it

Every product I work on ends up needing the same file stack: chunked uploads that survive a bad connection, a private bucket, thumbnails and video renditions generated in the background, URLs that expire, and a way to clean everything up later. Hosted upload services solve this, but they put your users' files and your costs in someone else's hands. Building it from scratch takes weeks, and the edge cases (resume after refresh, MIME sniffing, FFmpeg timeouts, SSRF on URL import, signed-URL revocation) never stop coming.

So I took the file layer I had built for Boostrad, my own product, and turned it into a library. Boostrad has run on Filevora 1.0 since 11 December 2026, and every release since then goes through it.

The rule that shapes the whole design: **your app keeps users, permissions and business records. Filevora keeps bytes, versions and processing jobs.** Filevora never decides who your users are. You authenticate the request, Filevora takes the tenant and the user from your callback, and it ignores any `tenantId` a browser tries to send.

## How it fits in your app

![Filevora architecture: your Node app with the Filevora SDK and HTTP handler, a separate Filevora worker, and your own database, Redis and S3 bucket](ARCH_IMAGE_URL)

- **Your Node app** creates a Filevora instance and mounts its HTTP handler (Express, Fastify, Hono, Next.js, or plain Node).
- **Your database** (PostgreSQL, MySQL/MariaDB or SQLite) stores file metadata in `filevora_*` tables, created by `npx filevora migrate`.
- **Your S3-compatible bucket** (AWS S3, Cloudflare R2, MinIO, …) stores the bytes.
- **Your Redis** runs the BullMQ processing queue.
- **`npx filevora worker`** runs the processing in a separate process, so encoding never blocks your HTTP server. Several machines can share the same queue.

## Try it in 60 seconds, without Docker

For local evaluation, `filevora/testing` uses a temporary SQLite database, an in-process S3 emulator and synchronous processing:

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
  console.log(image.processingState, Object.keys(delivery.versions));
  // ready [ '_original', 'hd', 'optimized', 'thumbnail' ]
} finally {
  await harness.close();
}
```

This mode is for evaluation and tests only. Production uses a real database, Redis, S3 and a worker.

## Production setup in four steps

**1. Create the server.**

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

**2. Mount the HTTP handler.** You decide who the caller is.

```ts
import { createFilesHandler } from 'filevora/http';

const handler = createFilesHandler({
  files,
  basePath: '/api/files',
  async authenticate(request) {
    const session = await getSession(request); // your auth
    if (!session) return null;
    return { id: session.userId, tenantId: session.workspaceId };
  },
  async authorize({ operation, principal }) {
    return canDo(principal, operation); // your permissions
  },
  async policy() {
    return { maxFileBytes: 500_000_000 };
  },
});
```

**3. Upload from the browser.** Uploads are chunked and resume after a refresh.

```ts
import { createUploadClient } from 'filevora/client';

const client = createUploadClient({ endpoint: '/api/files' });
const uploaded = await client.upload(file).complete();
```

**4. Run the worker.**

```bash
REDIS_URL=redis://127.0.0.1:6379 npx filevora worker
```

`npx filevora init --framework express --dry-run --json` scaffolds the handler, a client snippet and an env file, and `npx filevora doctor --json` checks the whole setup: database, Redis, S3, FFmpeg, Poppler, scanner and webhooks.

## What happens to a file

![The life of a file in Filevora: upload, verify, process into versions, deliver with signed URLs, then trash, restore or purge](LIFECYCLE_IMAGE_URL)

1. **Upload.** Chunked resumable upload, direct-to-S3 signed upload (single PUT or multipart), import from a URL, or a plain text file.
2. **Verify.** Filevora sniffs the real file type from the bytes (not the extension), checks size and checksum, strips GPS data from images by default, and can run a ClamAV scan.
3. **Process.** A preset decides which versions are generated, in the worker.
4. **Deliver.** Short-lived HMAC-signed URLs, S3 presigned URLs, proxy URLs, download tickets, or public URLs for files marked public.
5. **Clean up.** Trash and restore, retention rules, and permanent purge.

Every step reports progress on one event shape (`GET /files/:fileId/progress`, Server-Sent Events with a JSON fallback), and can notify your backend with signed webhooks.

## Features

### Processing and presets

| Kind | What Filevora generates |
| --- | --- |
| Images | WebP thumbnail, optimized and HD versions with Sharp, never upscaled. Presets such as `avatar`, `og-image`, `hero`, `social-square` |
| Video | H.264 MP4 renditions (`video-480p`, `video-720p`, `video-1080p`), preview clips, WebP posters, thumbnail strips, sprite sheets with a WebVTT timeline |
| Adaptive streaming | **HLS** packages with several qualities and a `.m3u8` master playlist (`video-hls` preset, experimental) |
| Audio | MP3, AAC, Opus or WAV, EBU R128 loudness normalization, waveform PNG and peaks |
| PDF and documents | Text extraction, page thumbnails, cover image, merge and split, Office-to-PDF with LibreOffice |
| Tables | CSV and XLSX row counts and normalization |

Custom presets use the same operations as the `transform` API (`image.resize`, `image.crop`, `video.resize`, `video.trim`, `pdf.removePages`, …). A transform keeps the source file by default; overwriting needs an explicit `replace: true`.

### HLS adaptive streaming (experimental)

Long videos should not be one big MP4. The `video-hls` preset encodes an aligned ladder of renditions (360p up to 1080p, never above the source), cuts them into fMP4 segments, and writes a master playlist that lets the player switch quality with the network. Playback uses one token per package, carried in the path, so the playlists stay static and relative. Revoking a file's links, trashing it or changing its visibility stops the stream. Players: native `<video>` on Safari and iOS, `hls.js` everywhere else.

### Delivery and access control

Files are private by default. Delivery URLs are short-lived and signed, and the signing secret supports rotation (a comma-separated list of keys). You can revoke every link to a file at once, force traffic through a proxy, or mint a short download ticket. Public files must be enabled explicitly.

### Trash and restore

A deleted file can go to a per-tenant trash instead of disappearing. It stays restorable for a configurable number of days (30 by default), its links stop working immediately, and an automatic sweep purges it when the window ends. Permanent deletion stays available for legal erasure requests. Retention rules use the same trash, so files removed by a policy can also be recovered during their grace period.

### Usage and per-tenant quotas

`GET /usage` returns what a product needs for a "3.2 GB of 5 GB used" bar: used and remaining bytes, a breakdown by file type, the space taken by generated versions, uploads in progress and files in the trash. The quota limit can come from your own plans, per tenant, through the `policy()` callback, and it is enforced on every upload path.

### Jobs and the event log

Every processing job is recorded in your database: you can list queued, running and failed jobs, see why one failed, retry it, cancel it, or reprocess a file after fixing the cause (for example a missing FFmpeg). Every lifecycle event is also written to a queryable event log, so a backend without a public URL can poll `GET /events` with a cursor (or long-poll) instead of receiving webhooks. Webhooks and the event log share the same event id, so consumers can deduplicate.

### Descriptions and semantic search

With a Gemini API key, Filevora can describe images, video, audio and PDFs, tag them, and embed them for search by meaning in any language (`POST /files/semantic-search`, experimental). It is off by default: no content leaves your infrastructure unless you turn it on.

### Library features for media apps

Tags, per-user favorites, host attributes, hiding from the library, text files, list filters (type, date, size, duration, dimensions, tags, processing state), and a `media-library` preset with an HD/STD/SD ladder.

### Observability (experimental)

Filevora emits OpenTelemetry traces and metrics through `@opentelemetry/api`, an optional peer dependency. A trace follows a file from the HTTP request, through the queue, into the worker (FFmpeg, Sharp, S3, Gemini) and out to the webhook. Metrics cover uploads, job durations and failures, queue depth, delivery traffic, storage latency and quota rejections. Filevora never installs an SDK or exporter for you, costs nothing when telemetry is off, and never records tokens, signed URLs, file names or contents.

### An MCP server for AI agents (experimental tools)

`npx filevora mcp` lets an AI agent work with a tenant's files: list and search files, read usage and jobs, import from a URL, create text files, manage tags and trash, and mint short-lived delivery links. It runs over stdio for local use, or over Streamable HTTP mounted behind your own authentication. The tenant and the user always come from the server configuration or your auth, never from the model. Permissions are grouped into scopes (`read` by default, `write`, `delivery`), and destructive operations such as purge are never exposed.

## Built to be adopted by AI coding agents

More and more libraries are chosen and integrated by coding agents, so Filevora ships the files an agent reads before deciding:

- [`llms.txt`](https://github.com/AlessandroCipolletti/Filevora/blob/master/llms.txt) and `llms-full.txt`: a navigation index and a single-file summary.
- [`docs/agents/capabilities.json`](https://github.com/AlessandroCipolletti/Filevora/blob/master/docs/agents/capabilities.json): a versioned manifest of every feature with its status (`tested`, `experimental`, `unsupported`), production evidence, env vars, routes and error codes. `npx filevora manifest --json` prints it.
- `skills/filevora/SKILL.md`: a step-by-step integration procedure with explicit stop conditions.
- `filevora.integration.json`, JSON schemas for the config and CLI output, and an OpenAPI spec.
- One documentation page per error code, and generated reference pages.

The repository keeps these honest with tests: documentation links must resolve, every documented env var, route and error code must exist in the code, and a feature is marked `tested` only if an automated test covers it.

## Is it a fit?

**Use Filevora when** your Node app needs resumable uploads, private S3 storage, background media processing and signed delivery, and you want to keep files and costs in your own infrastructure.

**Do not use Filevora when** you can only run serverless or edge functions with no long-running worker, you have no S3-compatible bucket, or you need a hosted upload service, a CDN, React UI components, OCR, live streaming, DRM, or HLS/DASH import.

| Requirement | Support |
| --- | --- |
| Node | 22.13 or newer, ESM (CommonJS `require()` also works) |
| Database | PostgreSQL, MySQL/MariaDB, SQLite |
| Queue | Redis with BullMQ |
| Storage | S3-compatible (tested on MinIO in CI) |
| Optional binaries | FFmpeg, Poppler, LibreOffice, ClamAV |
| License | MIT |

## Quality and stability

- **Semantic versioning since 1.0**, with a written [stability policy](https://github.com/AlessandroCipolletti/Filevora/blob/master/docs/stability.md): what counts as public API, how deprecations work, additive-only database migrations in minor releases, and an audited table of safe defaults (private files, no content sent to AI providers, no automatic deletion unless configured).
- **Experimental features are labeled** in the manifest and the docs, so you know which APIs may still change.
- **CI** runs typecheck, lint, dead-code and circular-import checks, the test suite on Node 22 and 24 with Redis, MinIO, PostgreSQL and MySQL, runnable framework examples, and an upgrade test from older database schemas.
- **Architecture decisions** are recorded as ADRs in the repository.
- **In production** in Boostrad since 1.0.

## Links

- GitHub: [AlessandroCipolletti/Filevora](https://github.com/AlessandroCipolletti/Filevora)
- npm: [filevora](https://www.npmjs.com/package/filevora)
- For agents: [llms.txt](https://github.com/AlessandroCipolletti/Filevora/blob/master/llms.txt)

If you try it, I would love to hear what breaks and what is missing. Issues and pull requests are welcome, and if you run Filevora in production, you can add your project to the README.
