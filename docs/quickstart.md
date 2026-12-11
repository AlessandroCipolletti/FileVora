# Quick start

This guide wires Filevora into a Node application with PostgreSQL (or MySQL/SQLite), Redis, and S3 or MinIO. For existing applications with authentication and tenants, read [docs/agents/host-integration.md](agents/host-integration.md) and [skills/filevora/SKILL.md](../skills/filevora/SKILL.md).

## Try it in 60 seconds (no Docker)

To evaluate uploads, image presets, and signed delivery URLs without starting Docker, Redis, or MinIO, use `filevora/testing` (temporary SQLite, in-process S3 emulator, synchronous `env: "test"` processing):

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

**This path is for local evaluation and automated tests only, never for production.** `processing.mode: "sync"` is rejected unless `env` is `"test"`, and `filevora doctor --json` reports `ok: false` without a reachable Redis server.

## 1. Install

```bash
npm install filevora
```

Node `>=22.13`. Install `pg` for PostgreSQL or `mysql2` for MySQL/MariaDB if your project does not already include them.

## 2. Configure environment variables

Copy the required variables from `.env.example`:

```bash
FILEVORA_DATABASE_URL=postgres://filevora:filevora@127.0.0.1:5432/filevora
REDIS_URL=redis://127.0.0.1:6379
FILEVORA_S3_ENDPOINT=http://127.0.0.1:9000
FILEVORA_S3_REGION=us-east-1
FILEVORA_S3_BUCKET=filevora
FILEVORA_S3_ACCESS_KEY_ID=minio
FILEVORA_S3_SECRET_ACCESS_KEY=minio-secret
FILEVORA_S3_FORCE_PATH_STYLE=true
FILEVORA_SIGNING_SECRET=replace-with-a-random-32-byte-secret
```

Filevora does not load `.env` files automatically. Export variables in your host environment.

## 3. Migrate the database

```bash
npx filevora migrate
```

This creates `filevora_assets`, `filevora_asset_versions`, `filevora_asset_tags`, `filevora_asset_favorites`, and `filevora_asset_embeddings`.

## 4. Create the server and mount the HTTP handler

```ts
import { createFiles } from 'filevora/server';
import { createFilesHandler } from 'filevora/http';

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

const handler = createFilesHandler({
  files,
  health: true,
  basePath: '/api/files',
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

Mount `handler` with `handleNodeRequest` (`filevora/http`), `expressMiddleware` (`filevora/express`), `fastifyPlugin` (`filevora/fastify`), `honoHandler` (`filevora/hono`), or `createNextHandlers` (`filevora/next`).

## 5. Start the worker and verify with `doctor`

Run the BullMQ worker in a separate process:

```bash
REDIS_URL=redis://127.0.0.1:6379 npx filevora worker
```

Verify configuration, database, Redis, S3 bucket probe, and optional binaries:

```bash
npx filevora doctor --json
```

## 6. Upload from the browser

```ts
import { createUploadClient } from 'filevora/client';

const client = createUploadClient({ endpoint: '/api/files' });
const record = await client.upload(file).complete();
await client.waitForProcessing(record.id);
```
