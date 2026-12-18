# Framework helpers

These helpers wire Filevora into an app. They do not render UI. The app, or a coding agent in that app, draws the controls.

## Next.js

```ts
// app/api/files/[[...path]]/route.ts
import { createFiles } from 'filevora/server';
import { createNextHandlers } from 'filevora/next';

const files = createFiles();
export const { GET, HEAD, POST, PUT, PATCH, DELETE } = createNextHandlers({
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

`createNextHandlers` also returns `HEAD` (since 1.4.0; the same handler). Exporting it is optional: Next.js answers `HEAD` with the `GET` handler when it is missing.

```ts
// app/actions.ts
'use server';
import { createFiles } from 'filevora/server';
import { uploadFormFile } from 'filevora/next';

const files = createFiles();

export async function uploadAction(form: FormData) {
  return uploadFormFile(
    files,
    form,
    { principal: { id: 'user-a', tenantId: 'tenant-a' } },
    { describe: true },
  );
}
```

## Express, Fastify, Hono

```ts
import { createFiles } from 'filevora/server';
import { createFilesHandler } from 'filevora/http';
import { expressMiddleware } from 'filevora/express';
import { fastifyPlugin } from 'filevora/fastify';
import { honoHandler } from 'filevora/hono';

const handler = createFilesHandler({
  files: createFiles(),
  health: true,
  basePath: '/api/files',
  async authenticate() {
    return { id: 'user-a', tenantId: 'tenant-a' };
  },
  async authorize() {
    return true;
  },
  async policy() {
    return {};
  },
});

expressApp.use('/api/files', expressMiddleware(handler));
await fastify.register(fastifyPlugin(handler), { prefix: '/api/files' });
hono.all('/*', honoHandler(handler));
```

The handler reads the raw request body. Mount `expressMiddleware` before `express.json()` or any other body parser on its path; a body a parser already read is refused with `INVALID_CONFIG` (passed to `next`). `fastifyPlugin` replaces Fastify's body parsers inside its own plugin context, so the rest of the app keeps its parsers. Register it with `register`, not through `fastify-plugin`: wrapped, the catch-all parser replaces the parsers of the whole app and its JSON routes get no `request.body`. The plugin routes `/` and `/*` of its context; give it a `prefix` (the handler's `basePath`, or `/mcp` for the MCP handler) so the rest of the app's 404s stay Fastify's. Fastify keeps the full URL on the raw request, so `basePath` still matches under a prefix. A handler that throws gets a 500 and the error is logged by Fastify.

The same adapters mount the experimental MCP endpoint (`createFilesMcpHandler` from `filevora/mcp`): `app.all('/mcp', expressMiddleware(mcp))` before any body parser, `fastify.register(fastifyPlugin(mcp), { prefix: '/mcp' })`, `hono.all('/mcp', honoHandler(mcp))` (`all`, so `GET` and `DELETE` get the handler's 405), and `createNextMcpHandlers` from `filevora/next` for `app/api/mcp/route.ts`. Full examples: [docs/mcp.md#mount-over-http](mcp.md#mount-over-http).

## Browser client

`filevora/client` has no Node builtins and no React.

```ts
import { createUploadClient } from 'filevora/client';

const client = createUploadClient({ endpoint: '/api/files' });
const task = client.upload(file);
task.on('progress', (progress) => console.log(progress.percentage));
const record = await task.complete();
await client.waitForProcessing(record.id);

const direct = await client.uploadDirect(file, {
  mimeType: file.type || 'application/octet-stream',
  onProgress: (progress) => console.log(progress.percentage),
});

const response = await client.fetchSigned(record.variants.thumbnail.url);
```

## React hooks

`filevora/react` is optional and renders nothing. Install `react` in the app.

```tsx
import { createUploadClient } from 'filevora/client';
import { useFileProgress, usePlaceholder, useUpload, useUsage } from 'filevora/react';

const client = createUploadClient({ endpoint: '/api/files' });

export function UploadButton() {
  const upload = useUpload(client);
  const progress = useFileProgress(client, upload.fileId);
  const { usage, loading, refresh } = useUsage(client);
  return (
    <button
      onClick={() => upload.start(fileInput.files[0], { describe: true })}
    >
      {upload.progress?.percentage ?? 0} {progress.update?.state}
      {!loading && usage ? ` · ${usage.quota.usedBytes} used` : ''}
    </button>
  );
}
```

The button in that example is the app's UI, not a component shipped by Filevora. `useUsage` returns `{ usage, loading, error, refresh }` and renders nothing on its own.

For image and video grids, `usePlaceholder(file.placeholder)` returns a memoized blur `src`, `backgroundColor`, `aspectRatio`, and `textColor` from list or progress metadata. Decode hashes without pulling encoders into the upload bundle via `filevora/client/placeholders`. See [placeholders.md](placeholders.md).

`useBulkOperation(client, bulkId, { intervalMs?, enabled? })` polls `GET /bulk/:id` until the run ends and returns `{ result, loading, error }` (see [bulk.md](bulk.md)).

## List

The HTTP adapters serve `GET /files` with the list filters. The browser client sends them:

```ts
const page = await client.list({
  type: 'video',
  tags: 'emotion:joyful',
  createdFrom: '2026-10-01',
  createdTo: '2026-10-31',
});
```

`filevora/react` does not add a list hook. The same query works on the Next, Express, Fastify, and Hono routes. See [docs/list.md](list.md).
