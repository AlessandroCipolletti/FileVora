// Feature set: stored. Express 5 app that mounts the Filevora middleware.
import express from 'express';
import { expressMiddleware } from 'filevora/express';
import { createFilesHandler } from 'filevora/http';
import { createFilesMcpHandler } from 'filevora/mcp';
import { createTestFiles } from 'filevora/testing';
import { createServer } from 'node:http';
import { filesFromEnv } from '../shared/env.ts';
import {
  exampleHandlerOptions,
  FILEVORA_BASE_PATH,
} from '../shared/handler.ts';
import { runHttpExample } from '../shared/serve.ts';
import { SMOKE_IDENTITY } from '../shared/smoke.ts';

const check = process.argv.includes('--check');
const harness = check ? await createTestFiles() : undefined;
const files = harness?.files ?? filesFromEnv();
const options = exampleHandlerOptions(files);
const handler = createFilesHandler(options);
// Experimental MCP endpoint (ADR 0038): the same authenticate, authorize, and
// policy callbacks; the tenant comes only from `authenticate`. Read scope only.
const mcp = createFilesMcpHandler({
  files,
  authenticate: options.authenticate,
  authorize: options.authorize,
  policy: options.policy,
});

const app = express();
// Match the full path. `app.use('/api/files', ...)` would strip the prefix that the handler routes on.
app.all(
  new RegExp(`^${FILEVORA_BASE_PATH}(/.*)?$`),
  expressMiddleware(handler),
);
// Mount before any body parser: the MCP handler reads the raw body. `all`, not
// `post`: the handler answers GET and DELETE with the 405 stateless MCP requires.
app.all('/mcp', expressMiddleware(mcp));

await runHttpExample({
  recipe: 'express-minimal',
  server: createServer(app),
  check,
  extraCheck: async (origin) => {
    // Imported only in --check: the official client is a dev dependency.
    const { Client, StreamableHTTPClientTransport } =
      await import('@modelcontextprotocol/client');
    const client = new Client({ name: 'express-minimal-check', version: '0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
        requestInit: {
          headers: SMOKE_IDENTITY,
        },
      }),
    );
    try {
      const { tools } = await client.listTools();
      if (!tools.some((tool) => tool.name === 'list_files'))
        throw new Error('MCP tools/list did not list list_files.');
      // Stateless Streamable HTTP: GET (no SSE stream) is the handler's 405.
      const get = await fetch(`${origin}/mcp`, { headers: SMOKE_IDENTITY });
      if (get.status !== 405)
        throw new Error(`GET /mcp answered ${get.status}, expected 405.`);
    } finally {
      await client.close();
    }
  },
  close: async () => {
    await mcp.close();
    await (harness ? harness.close() : files.close());
  },
});
