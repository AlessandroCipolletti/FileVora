import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import test from 'node:test';
import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import Fastify, { type FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import { createFilesHandler } from '../dist/http/index.js';
import { fastifyPlugin } from '../dist/frameworks/fastify.js';
import { toolSpecs } from '../dist/mcp/catalog.js';
import { createFilesMcpHandler } from '../dist/mcp/index.js';
import {
  createTestFiles,
  samplePng,
  type TestFiles,
} from '../dist/testing/index.js';

/**
 * `fastifyPlugin` against a real Fastify 5 server (not the `FastifyLike`
 * fake): raw bodies reach the fetch-style handler (JSON, binary parts with
 * and without a content type, MCP JSON-RPC), a thrown handler error is a 500
 * and the server keeps serving, and the app's own parsers stay in place
 * outside the plugin's encapsulated context. Needs `REDIS_URL`.
 */

const T = { timeout: 120_000 };

const principalOptions = {
  async authenticate(request: Request) {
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
};
const PRINCIPAL_HEADERS = { 'x-user': 'user-a', 'x-tenant': 'tenant-a' };

async function listen(app: FastifyInstance): Promise<string> {
  await app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = app.server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

/** A sibling route of the root context that echoes what Fastify parsed. */
function addEchoRoute(app: FastifyInstance) {
  app.post('/echo', async (request) => ({ body: request.body ?? null }));
}

async function echo(origin: string) {
  const response = await fetch(`${origin}/echo`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hello: 'world' }),
  });
  return { status: response.status, json: (await response.json()) as unknown };
}

async function withHarness(fn: (harness: TestFiles) => Promise<void>) {
  const harness = await createTestFiles();
  try {
    await fn(harness);
  } finally {
    await harness.close();
  }
}

test(
  'real Fastify: JSON and binary bodies reach the files handler; sibling routes keep their JSON parser',
  T,
  async () => {
    await withHarness(async (harness) => {
      const handler = createFilesHandler({
        files: harness.files,
        health: true,
        basePath: '/api/files',
        ...principalOptions,
      });
      // The documented wiring: a register prefix equal to the handler basePath
      // (Fastify keeps the full URL on `request.raw`).
      const app = Fastify();
      addEchoRoute(app);
      await app.register(fastifyPlugin(handler), { prefix: '/api/files' });
      try {
        const origin = await listen(app);
        const base = `${origin}/api/files`;
        const json = (value: unknown) => ({
          headers: {
            ...PRINCIPAL_HEADERS,
            'content-type': 'application/json',
          },
          body: JSON.stringify(value),
        });

        const health = await fetch(`${base}/health`);
        assert.ok([200, 503].includes(health.status), String(health.status));
        await health.arrayBuffer();

        // JSON POST: the body is read by the handler, not by Fastify.
        const text = await fetch(`${base}/files/text`, {
          method: 'POST',
          ...json({ text: 'hello fastify', name: 'note.txt' }),
        });
        const textBody = await text.text();
        assert.equal(text.status, 201, textBody);
        const record = JSON.parse(textBody) as { id: string; bytes: number };
        assert.equal(record.bytes, Buffer.byteLength('hello fastify'));

        // Resumable upload: JSON create, a raw binary part, JSON complete.
        // Once with an explicit binary content type on the part, once with none.
        const png = samplePng();
        for (const partType of ['application/octet-stream', undefined]) {
          const created = await fetch(`${base}/uploads`, {
            method: 'POST',
            ...json({
              filename: 'dot.png',
              mimeType: 'image/png',
              bytes: png.byteLength,
            }),
          });
          const createdBody = await created.text();
          assert.equal(created.status, 201, createdBody);
          const upload = JSON.parse(createdBody) as { id: string };
          const part = await fetch(`${base}/uploads/${upload.id}/parts/1`, {
            method: 'PUT',
            headers: partType
              ? { ...PRINCIPAL_HEADERS, 'content-type': partType }
              : PRINCIPAL_HEADERS,
            body: png,
          });
          assert.equal(part.status, 200, await part.text());
          const completed = await fetch(
            `${base}/uploads/${upload.id}/complete`,
            { method: 'POST', ...json({}) },
          );
          const completedBody = await completed.text();
          assert.equal(completed.status, 200, completedBody);
          const { file } = JSON.parse(completedBody) as {
            file: { bytes: number; detectedMime: string };
          };
          assert.equal(file.bytes, png.byteLength);
          assert.equal(file.detectedMime, 'image/png');
        }

        // Encapsulation: the root context still parses JSON for its own route.
        assert.deepEqual(await echo(origin), {
          status: 200,
          json: { body: { hello: 'world' } },
        });
      } finally {
        await app.close();
      }
    });
  },
);

test(
  'real Fastify: MCP initialize and tools/list over Streamable HTTP, at the root and under a prefix',
  T,
  async () => {
    await withHarness(async (harness) => {
      const handler = createFilesMcpHandler({
        files: harness.files,
        authenticate: async (request) =>
          request.headers.get('authorization') === 'Bearer token-a'
            ? { id: 'user-a', tenantId: 'tenant-a' }
            : null,
        authorize: async () => true,
        policy: async () => ({}),
      });
      const expected = toolSpecs({ scopes: ['read'], transport: 'http' }).map(
        (spec) => spec.name,
      );
      const listWith = async (url: string) => {
        const client = new Client({ name: 'fastify-real-test', version: '0' });
        await client.connect(
          new StreamableHTTPClientTransport(new URL(url), {
            requestInit: { headers: { authorization: 'Bearer token-a' } },
          }),
        );
        try {
          const { tools } = await client.listTools();
          return tools.map((tool) => tool.name);
        } finally {
          await client.close();
        }
      };
      const root = Fastify();
      addEchoRoute(root);
      await root.register(fastifyPlugin(handler));
      const prefixed = Fastify();
      addEchoRoute(prefixed);
      await prefixed.register(fastifyPlugin(handler), { prefix: '/mcp' });
      try {
        const rootOrigin = await listen(root);
        const prefixedOrigin = await listen(prefixed);
        assert.deepEqual(await listWith(`${rootOrigin}/mcp`), expected);
        // Under a prefix the bare prefix path (what MCP clients POST to) is served.
        assert.deepEqual(await listWith(`${prefixedOrigin}/mcp`), expected);
        assert.deepEqual(await listWith(`${prefixedOrigin}/mcp/`), expected);

        // A raw JSON-RPC POST, as a client without the SDK sends it.
        const raw = await fetch(`${prefixedOrigin}/mcp`, {
          method: 'POST',
          headers: {
            authorization: 'Bearer token-a',
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/list',
            params: {},
          }),
        });
        const rawText = await raw.text();
        assert.equal(raw.status, 200, rawText);
        assert.match(rawText, /"tools"/);

        const unauthenticated = await fetch(`${rootOrigin}/mcp`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/list',
            params: {},
          }),
        });
        await unauthenticated.arrayBuffer();
        assert.equal(unauthenticated.status, 401);

        for (const origin of [rootOrigin, prefixedOrigin]) {
          assert.deepEqual(await echo(origin), {
            status: 200,
            json: { body: { hello: 'world' } },
          });
        }
      } finally {
        await root.close();
        await prefixed.close();
        await handler.close();
      }
    });
  },
);

test(
  'real Fastify: a thrown handler error is a 500, logged, and the server keeps serving',
  T,
  async () => {
    const logged: string[] = [];
    const stream = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        logged.push(chunk.toString());
        callback();
      },
    });
    const app = Fastify({ logger: { level: 'error', stream } });
    await app.register(
      fastifyPlugin(async (request) => {
        if (new URL(request.url).pathname === '/boom') {
          throw new Error('handler exploded');
        }
        return new Response(await request.text(), { status: 200 });
      }),
    );
    try {
      const origin = await listen(app);
      const boom = await fetch(`${origin}/boom`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"a":1}',
      });
      await boom.arrayBuffer();
      assert.equal(boom.status, 500);
      const ok = await fetch(`${origin}/ok`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"a":1}',
      });
      assert.equal(ok.status, 200);
      assert.equal(await ok.text(), '{"a":1}');
      assert.ok(
        logged.some((line) => line.includes('handler exploded')),
        logged.join('\n'),
      );
    } finally {
      await app.close();
    }
  },
);

test(
  'real Fastify: wrapped in fastify-plugin, the catch-all parser leaks into the root context',
  T,
  async () => {
    const app = Fastify();
    addEchoRoute(app);
    // Do not do this: `fastify-plugin` removes encapsulation, so the root
    // context loses its JSON parser. Shown here so the docs stay true.
    await app.register(
      fp(fastifyPlugin(async (request) => new Response(await request.text()))),
    );
    try {
      const origin = await listen(app);
      const passthrough = await fetch(`${origin}/anything`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"raw":true}',
      });
      assert.equal(await passthrough.text(), '{"raw":true}');
      assert.deepEqual(await echo(origin), {
        status: 200,
        json: { body: null },
      });
    } finally {
      await app.close();
    }
  },
);
