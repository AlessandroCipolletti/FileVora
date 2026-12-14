import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createFilesHandler, handleNodeRequest } from '../dist/http/index.js';
import { expressMiddleware } from '../dist/frameworks/express.js';
import { fastifyPlugin } from '../dist/frameworks/fastify.js';
import { honoHandler } from '../dist/frameworks/hono.js';
import { createNextMcpHandlers } from '../dist/frameworks/next.js';
import { MCP_TOOL_SPECS, toolSpecs } from '../dist/mcp/catalog.js';
import {
  createFilesMcpHandler,
  MCP_TOOL_NAMES,
  type McpHandlerOptions,
  type McpHttpAuthorizeInput,
  type McpHttpHandler,
} from '../dist/mcp/index.js';
import type { Files } from '../dist/server/index.js';
import { startLocalStack } from './local-stack.ts';
import { PACKAGE_ROOT } from './mcp-helpers.ts';
import { uploadPng } from './usage-helpers.ts';

/**
 * 1.6.0 step 05: `createFilesMcpHandler` (`filevora/mcp`) — Streamable HTTP
 * in both protocol eras with the official client, identity only from the
 * host `authenticate` callback, Host/Origin checks, the body cap, the RFC
 * 9728 document, scopes, `authorize`/`policy`, the stdio-only tools, the
 * SDK-absent path, and the framework adapters. Needs `REDIS_URL`.
 */

const T = { timeout: 120_000 };
const TENANT_A = 'tenant-http-a-05';
const TENANT_B = 'tenant-http-b-05';
const MODERN = '2026-07-28';
const BEARER_A = 'token-alice';
const BEARER_B = 'token-bob';
const PRINCIPALS: Record<string, { id: string; tenantId: string }> = {
  [BEARER_A]: { id: 'alice', tenantId: TENANT_A },
  [BEARER_B]: { id: 'bob', tenantId: TENANT_B },
};
const STDIO_ONLY = [
  'upload_local_file',
  'validate_config',
  'doctor',
  'validate_list_query',
  'descriptions_status',
];

type ToolResult = {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

async function authenticate(request: Request) {
  const header = request.headers.get('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  return PRINCIPALS[token] ?? null;
}

function baseOptions(
  files: Files,
  overrides: Partial<McpHandlerOptions> = {},
): McpHandlerOptions {
  return {
    files,
    authenticate,
    authorize: async () => true,
    policy: async () => ({}),
    ...overrides,
  };
}

interface Running {
  url: string;
  origin: string;
  close(): Promise<void>;
}

/** Serves `handler` on 127.0.0.1:0 through `handleNodeRequest` (or the given Node listener). */
async function serve(
  handler: (request: Request) => Promise<Response>,
  listener?: Parameters<typeof createServer>[1],
): Promise<Running> {
  const server: Server = createServer(
    listener ??
      ((req, res) => {
        handleNodeRequest(handler, req, res).catch(() => {
          if (!res.headersSent) res.statusCode = 500;
          res.end();
        });
      }),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;
  return {
    url: `${origin}/mcp`,
    origin,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function connect(
  url: string,
  token: string | null,
  era: 'legacy' | 'modern',
): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    },
  });
  const client = new Client(
    { name: 'filevora-http-test', version: '0' },
    era === 'modern' ? { versionNegotiation: { mode: { pin: MODERN } } } : {},
  );
  await client.connect(transport);
  return client;
}

const RPC_HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
};

/** A raw legacy JSON-RPC POST; parses a JSON or SSE answer. */
async function rpc(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
  init: { method?: string; rawBody?: string } = {},
): Promise<{
  status: number;
  headers: Headers;
  text: string;
  messages: Array<Record<string, unknown>>;
}> {
  const response = await fetch(url, {
    method: init.method ?? 'POST',
    headers: { ...RPC_HEADERS, ...headers },
    ...(init.method === 'GET' || init.method === 'DELETE'
      ? {}
      : { body: init.rawBody ?? JSON.stringify(body) }),
  });
  const text = await response.text();
  const messages: Array<Record<string, unknown>> = [];
  if ((response.headers.get('content-type') ?? '').includes('event-stream')) {
    for (const line of text.split('\n'))
      if (line.startsWith('data: ') && line.length > 6)
        messages.push(JSON.parse(line.slice(6)) as Record<string, unknown>);
  } else if (text.length > 0) {
    try {
      messages.push(JSON.parse(text) as Record<string, unknown>);
    } catch {
      // Not JSON.
    }
  }
  return { status: response.status, headers: response.headers, text, messages };
}

function toolsListBody(id = 1) {
  return { jsonrpc: '2.0', id, method: 'tools/list', params: {} };
}

function listedNames(messages: Array<Record<string, unknown>>): string[] {
  const result = messages.find((message) => 'result' in message)?.result as
    { tools: Array<{ name: string }> } | undefined;
  assert.ok(result, JSON.stringify(messages));
  return result.tools.map((tool) => tool.name);
}

const httpNames = (scopes: Array<'read' | 'write' | 'delivery'>) =>
  toolSpecs({ scopes, transport: 'http' }).map((spec) => spec.name);

async function withStack<T>(
  fn: (files: Files, dir: string) => Promise<T>,
  overrides: Parameters<typeof startLocalStack>[1] = {},
): Promise<T> {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-mcp-http-'));
  const stack = await startLocalStack(dir, overrides);
  try {
    return await fn(stack.files, dir);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function seed(files: Files): Promise<{ a: string; b: string }> {
  const a = await files.createTextFile(
    { text: 'alpha', name: 'alpha.txt' },
    { principal: PRINCIPALS[BEARER_A]! },
  );
  const b = await files.createTextFile(
    { text: 'bravo', name: 'bravo.txt' },
    { principal: PRINCIPALS[BEARER_B]! },
  );
  return { a: a.id, b: b.id };
}

async function listFileIds(client: Client): Promise<string[]> {
  const result = (await client.callTool({
    name: 'list_files',
    arguments: {},
  })) as ToolResult;
  assert.notEqual(result.isError, true, JSON.stringify(result));
  return (result.structuredContent!.items as Array<{ id: string }>).map(
    (item) => item.id,
  );
}

test(
  'both protocol eras connect, list tools, and call list_files over HTTP',
  T,
  async () => {
    await withStack(async (files) => {
      const ids = await seed(files);
      const handler = createFilesMcpHandler(baseOptions(files));
      const running = await serve(handler);
      try {
        for (const era of ['legacy', 'modern'] as const) {
          const client = await connect(running.url, BEARER_A, era);
          try {
            assert.equal(client.getProtocolEra(), era);
            const tools = await client.listTools();
            assert.deepEqual(
              tools.tools.map((tool) => tool.name),
              httpNames(['read']),
            );
            assert.ok(
              tools.tools.some((tool) => tool.name === 'manifest_lookup'),
            );
            assert.deepEqual(await listFileIds(client), [ids.a]);
          } finally {
            await client.close();
          }
        }
      } finally {
        await running.close();
        await handler.close();
      }
    });
  },
);

test(
  'stateless: principals see their own tenant, no session id, GET/DELETE 405',
  T,
  async () => {
    await withStack(async (files) => {
      const ids = await seed(files);
      const handler = createFilesMcpHandler(baseOptions(files));
      const running = await serve(handler);
      try {
        for (const [token, expected] of [
          [BEARER_A, ids.a],
          [BEARER_B, ids.b],
        ] as const) {
          const client = await connect(running.url, token, 'legacy');
          try {
            assert.deepEqual(await listFileIds(client), [expected]);
          } finally {
            await client.close();
          }
        }
        const init = await rpc(
          running.url,
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-11-25',
              capabilities: {},
              clientInfo: { name: 'raw', version: '0' },
            },
          },
          { authorization: `Bearer ${BEARER_A}` },
        );
        assert.equal(init.status, 200);
        assert.equal(init.headers.get('mcp-session-id'), null);
        assert.ok(init.headers.get('x-request-id')?.startsWith('req_'));
        for (const method of ['GET', 'DELETE']) {
          const response = await rpc(
            running.url,
            null,
            { authorization: `Bearer ${BEARER_A}` },
            { method },
          );
          assert.equal(response.status, 405, method);
          assert.equal(response.headers.get('allow'), 'POST');
        }
      } finally {
        await running.close();
        await handler.close();
      }
    });
  },
);

test('Origin and Host checks (DNS rebinding)', T, async () => {
  await withStack(async (files) => {
    const auth = { authorization: `Bearer ${BEARER_A}` };
    const handler = createFilesMcpHandler(baseOptions(files));
    const allowing = createFilesMcpHandler(
      baseOptions(files, { allowedOrigins: ['https://app.example'] }),
    );
    const hosted = createFilesMcpHandler(
      baseOptions(files, { allowedHosts: ['mcp.example'] }),
    );
    const running = await serve(handler);
    const runningAllowing = await serve(allowing);
    const runningHosted = await serve(hosted);
    try {
      const forbidden = async (
        url: string,
        headers: Record<string, string>,
      ) => {
        const response = await rpc(url, toolsListBody(), {
          ...auth,
          ...headers,
        });
        assert.equal(response.status, 403, JSON.stringify(headers));
        assert.ok(!response.text.includes('evil'), response.text);
      };
      await forbidden(running.url, { origin: 'https://evil.example' });
      await forbidden(running.url, { origin: 'null' });
      await forbidden(running.url, { origin: 'not a url' });
      // Same host, other port or scheme.
      await forbidden(running.url, { origin: 'http://127.0.0.1:1' });
      await forbidden(running.url, {
        origin: running.origin.replace('http:', 'file:'),
      });
      // Same origin passes; no Origin (non-browser) passes.
      for (const headers of [{ origin: running.origin }, {}] as Array<
        Record<string, string>
      >) {
        const ok = await rpc(running.url, toolsListBody(), {
          ...auth,
          ...headers,
        });
        assert.equal(ok.status, 200, JSON.stringify(headers));
        assert.deepEqual(listedNames(ok.messages), httpNames(['read']));
      }
      // An allowed exact origin (case-insensitive), not its look-alikes.
      for (const origin of ['https://app.example', 'HTTPS://APP.EXAMPLE']) {
        const ok = await rpc(runningAllowing.url, toolsListBody(), {
          ...auth,
          origin,
        });
        assert.equal(ok.status, 200, origin);
      }
      await forbidden(runningAllowing.url, { origin: 'http://app.example' });
      await forbidden(runningAllowing.url, {
        origin: 'https://app.example:8443',
      });
      await forbidden(runningAllowing.url, {
        origin: 'https://app.example.evil.example',
      });
      // Host header of a rebinding attack against a loopback bind.
      const rebinding = await new Promise<number>((resolve, reject) => {
        const url = new URL(running.url);
        import('node:http').then(({ request }) => {
          const req = request(
            {
              host: '127.0.0.1',
              port: url.port,
              path: '/mcp',
              method: 'POST',
              headers: {
                ...RPC_HEADERS,
                ...auth,
                host: `evil.example:${url.port}`,
                origin: `http://evil.example:${url.port}`,
              },
            },
            (res) => {
              res.resume();
              resolve(res.statusCode ?? 0);
            },
          );
          req.on('error', reject);
          req.end(JSON.stringify(toolsListBody()));
        }, reject);
      });
      assert.equal(rebinding, 403);
      // Direct Request objects: Host decides, not the URL.
      const direct = await handler(
        new Request('http://127.0.0.1/mcp', {
          method: 'POST',
          headers: { ...RPC_HEADERS, ...auth, host: 'evil.example' },
          body: JSON.stringify(toolsListBody()),
        }),
      );
      assert.equal(direct.status, 403);
      // allowedHosts replaces the default: loopback is no longer accepted.
      await forbidden(runningHosted.url, {});
      const viaName = await hosted(
        new Request('http://mcp.example/mcp', {
          method: 'POST',
          headers: { ...RPC_HEADERS, ...auth, host: 'mcp.example:443' },
          body: JSON.stringify(toolsListBody()),
        }),
      );
      assert.equal(viaName.status, 200);
    } finally {
      await running.close();
      await runningAllowing.close();
      await runningHosted.close();
      await handler.close();
      await allowing.close();
      await hosted.close();
    }
  });
});

test(
  '401 without a principal, with and without resource metadata',
  T,
  async () => {
    await withStack(async (files) => {
      const metadataUrl =
        'https://api.example/.well-known/oauth-protected-resource/mcp';
      let authorized = 0;
      const plain = createFilesMcpHandler(
        baseOptions(files, {
          authorize: async () => {
            authorized += 1;
            return true;
          },
        }),
      );
      const withMetadata = createFilesMcpHandler(
        baseOptions(files, { resourceMetadataUrl: metadataUrl }),
      );
      const throwing = createFilesMcpHandler(
        baseOptions(files, {
          authenticate: async () => {
            throw new Error('identity provider down: secret-detail');
          },
        }),
      );
      const partial = createFilesMcpHandler(
        baseOptions(files, {
          authenticate: async () =>
            ({ id: 'x', tenantId: '' }) as { id: string; tenantId: string },
        }),
      );
      const runs = await Promise.all(
        [plain, withMetadata, throwing, partial].map((h) => serve(h)),
      );
      try {
        const [runPlain, runMeta, runThrow, runPartial] = runs as [
          Running,
          Running,
          Running,
          Running,
        ];
        const noAuth = await rpc(runPlain.url, toolsListBody());
        assert.equal(noAuth.status, 401);
        assert.equal(noAuth.headers.get('www-authenticate'), 'Bearer');
        const wrong = await rpc(runPlain.url, toolsListBody(), {
          authorization: 'Bearer nope',
        });
        assert.equal(wrong.status, 401);
        const meta = await rpc(runMeta.url, toolsListBody());
        assert.equal(meta.status, 401);
        assert.equal(
          meta.headers.get('www-authenticate'),
          `Bearer resource_metadata="${metadataUrl}"`,
        );
        const thrown = await rpc(runThrow.url, toolsListBody(), {
          authorization: `Bearer ${BEARER_A}`,
        });
        assert.equal(thrown.status, 401);
        assert.ok(!thrown.text.includes('secret-detail'));
        const missingTenant = await rpc(runPartial.url, toolsListBody(), {
          authorization: `Bearer ${BEARER_A}`,
        });
        assert.equal(missingTenant.status, 401);
        // The official client surfaces the 401 (no MCP_IDENTITY_REQUIRED over HTTP).
        for (const era of ['legacy', 'modern'] as const) {
          await assert.rejects(() => connect(runPlain.url, null, era));
        }
        // A tool call never reaches authorize without a principal.
        const call = await rpc(runPlain.url, {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'list_files', arguments: {} },
        });
        assert.equal(call.status, 401);
        assert.ok(!call.text.includes('MCP_IDENTITY_REQUIRED'));
        assert.equal(authorized, 0);
      } finally {
        for (const run of runs) await run.close();
        for (const h of [plain, withMetadata, throwing, partial])
          await h.close();
      }
    });
  },
);

test(
  'protected-resource metadata is served without authentication',
  T,
  async () => {
    await withStack(async (files) => {
      const handler = createFilesMcpHandler(
        baseOptions(files, {
          basePath: '/mcp',
          protectedResource: {
            resource: 'https://api.example/mcp',
            authorizationServers: ['https://auth.example'],
            scopesSupported: ['files:read'],
            resourceDocumentation: 'https://docs.example/mcp',
          },
        }),
      );
      try {
        for (const pathname of [
          '/.well-known/oauth-protected-resource',
          '/.well-known/oauth-protected-resource/mcp',
        ]) {
          const response = await handler(
            new Request(`http://127.0.0.1${pathname}`),
          );
          assert.equal(response.status, 200, pathname);
          assert.equal(response.headers.get('cache-control'), 'max-age=300');
          assert.deepEqual(await response.json(), {
            resource: 'https://api.example/mcp',
            authorization_servers: ['https://auth.example/'],
            scopes_supported: ['files:read'],
            resource_documentation: 'https://docs.example/mcp',
          });
        }
        // Other paths are not the document; without the option nothing is served.
        const other = await handler(
          new Request('http://127.0.0.1/.well-known/oauth-protected-resourcex'),
        );
        assert.equal(other.status, 405);
        assert.throws(
          () =>
            createFilesMcpHandler(
              baseOptions(files, {
                protectedResource: {
                  resource: 'not a url',
                  authorizationServers: ['https://auth.example'],
                },
              }),
            ),
          { code: 'INVALID_CONFIG' },
        );
        assert.throws(
          () =>
            createFilesMcpHandler(
              baseOptions(files, {
                protectedResource: {
                  resource: 'https://api.example/mcp',
                  authorizationServers: [],
                },
              }),
            ),
          { code: 'INVALID_CONFIG' },
        );
        assert.throws(
          () =>
            createFilesMcpHandler(
              baseOptions(files, {
                resourceMetadataUrl: 'https://user:pw@api.example/x',
              }),
            ),
          { code: 'INVALID_CONFIG' },
        );
      } finally {
        await handler.close();
      }
    });
  },
);

test('request bodies over maxBodyBytes are refused with 413', T, async () => {
  await withStack(async (files) => {
    let authenticated = 0;
    const handler = createFilesMcpHandler(
      baseOptions(files, {
        maxBodyBytes: 512,
        authenticate: async (request) => {
          authenticated += 1;
          return authenticate(request);
        },
      }),
    );
    const running = await serve(handler);
    try {
      const auth = { authorization: `Bearer ${BEARER_A}` };
      const big = JSON.stringify({
        ...toolsListBody(),
        params: { _pad: 'x'.repeat(2000) },
      });
      const withLength = await rpc(running.url, null, auth, { rawBody: big });
      assert.equal(withLength.status, 413);
      // Chunked (no Content-Length): the running cap stops the read.
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < 8; i += 1)
            controller.enqueue(new TextEncoder().encode('x'.repeat(200)));
          controller.close();
        },
      });
      const chunked = await fetch(running.url, {
        method: 'POST',
        headers: { ...RPC_HEADERS, ...auth },
        body: stream,
        duplex: 'half',
      } as RequestInit);
      assert.equal(chunked.status, 413);
      await chunked.text();
      assert.equal(authenticated, 0, 'no authenticate for a refused body');
      const small = await rpc(running.url, toolsListBody(), auth);
      assert.equal(small.status, 200);
      assert.throws(
        () => createFilesMcpHandler(baseOptions(files, { maxBodyBytes: 0 })),
        { code: 'INVALID_CONFIG' },
      );
    } finally {
      await running.close();
      await handler.close();
    }
  });
});

test(
  'identity comes only from authenticate: tenant arguments are refused',
  T,
  async () => {
    await withStack(async (files) => {
      const ids = await seed(files);
      const handler = createFilesMcpHandler(baseOptions(files));
      const running = await serve(handler);
      try {
        for (const era of ['legacy', 'modern'] as const) {
          const client = await connect(running.url, BEARER_A, era);
          try {
            for (const args of [
              { tenantId: TENANT_B },
              { env: { FILEVORA_DATABASE_URL: 'sqlite://elsewhere' } },
              { ownerId: 'bob' },
            ]) {
              const result = (await client.callTool({
                name: 'list_files',
                arguments: args,
              })) as ToolResult;
              assert.equal(result.isError, true);
              const text = result.content?.[0]?.text ?? '';
              assert.match(text, /not tool arguments since Filevora 1\.6\.0/);
              assert.ok(!text.includes(ids.b));
              assert.ok(!text.includes(TENANT_B));
            }
            // Query parameters and headers naming a tenant change nothing.
            assert.deepEqual(await listFileIds(client), [ids.a]);
          } finally {
            await client.close();
          }
        }
        const spoofed = await rpc(
          `${running.url}?tenantId=${TENANT_B}`,
          {
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: { name: 'list_files', arguments: {} },
          },
          {
            authorization: `Bearer ${BEARER_A}`,
            'x-tenant-id': TENANT_B,
            'x-filevora-tenant': TENANT_B,
          },
        );
        assert.equal(spoofed.status, 200);
        const result = spoofed.messages.find((m) => 'result' in m)!
          .result as ToolResult;
        assert.deepEqual(
          (result.structuredContent!.items as Array<{ id: string }>).map(
            (item) => item.id,
          ),
          [ids.a],
        );
        assert.ok(!spoofed.text.includes('MCP_IDENTITY_REQUIRED'));
      } finally {
        await running.close();
        await handler.close();
      }
    });
  },
);

test(
  'scopes per principal decide the tool list; authorize and policy see the request',
  T,
  async () => {
    await withStack(async (files) => {
      const ids = await seed(files);
      const authorizeCalls: McpHttpAuthorizeInput[] = [];
      const policyCalls: Array<{
        principal: { id: string };
        request: Request;
      }> = [];
      let deny = false;
      const handler = createFilesMcpHandler(
        baseOptions(files, {
          scopes: async ({ principal }) =>
            principal.id === 'alice' ? ['read'] : ['read', 'write', 'delivery'],
          authorize: async (input) => {
            authorizeCalls.push(input);
            return !deny;
          },
          policy: async (input) => {
            policyCalls.push(input);
            return {};
          },
        }),
      );
      const running = await serve(handler);
      try {
        const alice = await connect(running.url, BEARER_A, 'modern');
        const bob = await connect(running.url, BEARER_B, 'legacy');
        try {
          const aliceTools = (await alice.listTools()).tools.map((t) => t.name);
          const bobTools = (await bob.listTools()).tools.map((t) => t.name);
          assert.deepEqual(aliceTools, httpNames(['read']));
          assert.deepEqual(bobTools, httpNames(['read', 'write', 'delivery']));
          assert.ok(!aliceTools.includes('trash_file'));
          assert.ok(bobTools.includes('trash_file'));
          await assert.rejects(() =>
            alice.callTool({
              name: 'trash_file',
              arguments: { fileId: ids.a },
            }),
          );
          assert.equal(authorizeCalls.length, 0);

          const trashed = (await bob.callTool({
            name: 'trash_file',
            arguments: { fileId: ids.b },
          })) as ToolResult;
          assert.notEqual(trashed.isError, true, JSON.stringify(trashed));
          const call = authorizeCalls.at(-1)!;
          assert.equal(call.operation, 'file.trash');
          assert.equal(call.tool, 'trash_file');
          assert.equal(call.via, 'mcp');
          assert.equal(call.file, null);
          assert.deepEqual(
            { ...call.principal },
            { id: 'bob', tenantId: TENANT_B },
          );
          assert.ok(call.request instanceof Request);
          assert.ok(new URL(call.request.url).pathname.endsWith('/mcp'));
          assert.equal(
            call.request.headers.get('authorization'),
            `Bearer ${BEARER_B}`,
          );
          assert.ok(policyCalls.length > 0);
          assert.equal(policyCalls.at(-1)!.principal.id, 'bob');
          assert.ok(policyCalls.at(-1)!.request instanceof Request);

          deny = true;
          const denied = (await bob.callTool({
            name: 'restore_file',
            arguments: { fileId: ids.b },
          })) as ToolResult;
          assert.equal(denied.isError, true);
          assert.equal(
            (denied.structuredContent?.error as { code: string }).code,
            'FORBIDDEN',
          );
          assert.equal(authorizeCalls.at(-1)!.operation, 'file.restore');
          assert.ok(
            (await files
              .get(ids.b, { principal: PRINCIPALS[BEARER_B]! })
              .catch(() => null)) === null,
          );
        } finally {
          await alice.close();
          await bob.close();
        }
        // A throwing or invalid scopes function fails closed with a generic 500.
        for (const scopes of [
          async () => {
            throw new Error('scope backend secret-detail');
          },
          async () => ['read', 'admin'] as never,
        ]) {
          const bad = createFilesMcpHandler(baseOptions(files, { scopes }));
          try {
            const response = await bad(
              new Request('http://127.0.0.1/mcp', {
                method: 'POST',
                headers: {
                  ...RPC_HEADERS,
                  authorization: `Bearer ${BEARER_A}`,
                },
                body: JSON.stringify(toolsListBody()),
              }),
            );
            assert.equal(response.status, 500);
            assert.ok(!(await response.text()).includes('secret-detail'));
          } finally {
            await bad.close();
          }
        }
        assert.throws(
          () =>
            createFilesMcpHandler(
              baseOptions(files, { scopes: ['read', 'root'] as never }),
            ),
          { code: 'INVALID_CONFIG' },
        );
      } finally {
        await running.close();
        await handler.close();
      }
    });
  },
);

test('stdio-only tools are never served over HTTP', T, async () => {
  await withStack(async (files, dir) => {
    const handler = createFilesMcpHandler(
      baseOptions(files, { scopes: ['read', 'write', 'delivery'] }),
    );
    const running = await serve(handler);
    try {
      void dir;
      for (const era of ['legacy', 'modern'] as const) {
        const client = await connect(running.url, BEARER_A, era);
        try {
          const names = (await client.listTools()).tools.map((t) => t.name);
          for (const name of STDIO_ONLY) {
            assert.ok(!names.includes(name), name);
            await assert.rejects(
              () => client.callTool({ name, arguments: {} }),
              name,
            );
          }
          assert.ok(names.includes('manifest_lookup'));
        } finally {
          await client.close();
        }
      }
      // Every scope subset.
      for (const scopes of [
        [],
        ['read'],
        ['write'],
        ['delivery'],
        ['read', 'write', 'delivery'],
      ] as Array<Array<'read' | 'write' | 'delivery'>>) {
        const names = toolSpecs({ scopes, transport: 'http' }).map(
          (s) => s.name,
        );
        for (const name of STDIO_ONLY) assert.ok(!names.includes(name));
      }
      // Batches only under revisions that define them.
      const auth = { authorization: `Bearer ${BEARER_A}` };
      const batch = [toolsListBody(1), toolsListBody(2)];
      const refused = await rpc(running.url, batch, {
        ...auth,
        'mcp-protocol-version': '2025-06-18',
      });
      assert.equal(refused.status, 400);
      const modernBatch = await rpc(running.url, batch, {
        ...auth,
        'mcp-protocol-version': MODERN,
      });
      assert.equal(modernBatch.status, 400);
      // `subscriptions/listen` is refused in-band (no idle streams, D11).
      const listen = await rpc(
        running.url,
        {
          jsonrpc: '2.0',
          id: 9,
          method: 'subscriptions/listen',
          params: {
            filter: { toolsListChanged: true },
            _meta: {
              'io.modelcontextprotocol/protocolVersion': MODERN,
              'io.modelcontextprotocol/clientCapabilities': {},
              'io.modelcontextprotocol/clientInfo': { name: 'r', version: '0' },
            },
          },
        },
        {
          ...auth,
          'mcp-protocol-version': MODERN,
          'mcp-method': 'subscriptions/listen',
        },
      );
      assert.ok(
        listen.messages.some((m) => 'error' in m),
        listen.text,
      );
    } finally {
      await running.close();
      await handler.close();
    }
  });
});

test(
  'delivery links use the deliveryBaseUrl function with the request',
  T,
  async () => {
    await withStack(async (files) => {
      const principal = PRINCIPALS[BEARER_A]!;
      const record = await uploadPng(files, principal);
      const seen: Request[] = [];
      const filesHandler = createFilesHandler({
        files,
        authenticate: async () => principal,
        authorize: async () => true,
        policy: async () => ({}),
        basePath: '/api/files',
      });
      let filesBase = '';
      const handler = createFilesMcpHandler(
        baseOptions(files, {
          scopes: ['read', 'delivery'],
          deliveryBaseUrl: (request) => {
            seen.push(request);
            return filesBase;
          },
        }),
      );
      const routed = async (request: Request): Promise<Response> =>
        new URL(request.url).pathname.startsWith('/api/files')
          ? filesHandler(request)
          : handler(request);
      const running = await serve(routed);
      filesBase = `${running.origin}/api/files`;
      try {
        const client = await connect(running.url, BEARER_A, 'modern');
        try {
          const result = (await client.callTool({
            name: 'get_delivery_url',
            arguments: { fileId: record.id },
          })) as ToolResult;
          assert.notEqual(result.isError, true, JSON.stringify(result));
          const link = String(result.structuredContent!.url);
          assert.ok(link.startsWith(`${filesBase}/content/`), link);
          assert.equal(seen.length, 1);
          assert.ok(new URL(seen[0]!.url).pathname.endsWith('/mcp'));
          const fetched = await fetch(link);
          assert.equal(fetched.status, 200);
          assert.ok((await fetched.arrayBuffer()).byteLength > 0);
        } finally {
          await client.close();
        }
      } finally {
        await running.close();
        await handler.close();
      }
    });
  },
);

test('framework adapters mount the same handler', T, async () => {
  await withStack(async (files) => {
    const handler = createFilesMcpHandler(baseOptions(files));
    const next = createNextMcpHandlers(baseOptions(files));
    const express = expressMiddleware(handler);
    const viaExpress = await serve(handler, (req, res) =>
      express(req, res, () => {
        res.statusCode = 500;
        res.end();
      }),
    );
    // Fastify: the plugin registers one catch-all route on the app it is given.
    let fastifyRoute:
      | ((
          request: { raw: IncomingMessage },
          reply: { raw: ServerResponse; hijack: () => void },
        ) => Promise<void>)
      | undefined;
    await fastifyPlugin(handler)({
      all: (_path, route) => {
        fastifyRoute = route;
      },
    });
    const viaFastify = await serve(handler, (req, res) => {
      void fastifyRoute!({ raw: req }, { raw: res, hijack: () => {} });
    });
    const request = () =>
      new Request('http://127.0.0.1/mcp', {
        method: 'POST',
        headers: { ...RPC_HEADERS, authorization: `Bearer ${BEARER_A}` },
        body: JSON.stringify(toolsListBody()),
      });
    const parse = async (response: Response) => {
      assert.equal(response.status, 200);
      const text = await response.text();
      const messages = text
        .split('\n')
        .filter((line) => line.startsWith('data: ') && line.length > 6)
        .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
      return listedNames(
        messages.length > 0
          ? messages
          : [JSON.parse(text) as Record<string, unknown>],
      );
    };
    try {
      const expected = httpNames(['read']);
      const expressResult = await rpc(viaExpress.url, toolsListBody(), {
        authorization: `Bearer ${BEARER_A}`,
      });
      assert.deepEqual(listedNames(expressResult.messages), expected);
      const fastifyResult = await rpc(viaFastify.url, toolsListBody(), {
        authorization: `Bearer ${BEARER_A}`,
      });
      assert.deepEqual(listedNames(fastifyResult.messages), expected);
      assert.deepEqual(
        await parse(await honoHandler(handler)({ req: { raw: request() } })),
        expected,
      );
      assert.deepEqual(await parse(await next.POST(request())), expected);
      const get = await next.GET(
        new Request('http://127.0.0.1/mcp', {
          headers: { authorization: `Bearer ${BEARER_A}` },
        }),
      );
      assert.equal(get.status, 405);
      assert.equal(MCP_TOOL_NAMES.length, MCP_TOOL_SPECS.length);
      assert.ok(Object.isFrozen(MCP_TOOL_NAMES));
    } finally {
      await viaExpress.close();
      await viaFastify.close();
      await handler.close();
    }
  });
});

test(
  'handler options are validated; a closed handler answers 503',
  T,
  async () => {
    await withStack(async (files) => {
      for (const bad of [
        { authenticate: undefined },
        { authorize: undefined },
        { policy: undefined },
        { allowedOrigins: ['https://app.example/path'] },
        { allowedOrigins: ['app.example'] },
        { allowedHosts: ['app.example:443'] },
        { deliveryBaseUrl: 42 },
      ] as Array<Partial<McpHandlerOptions>>) {
        assert.throws(
          () => createFilesMcpHandler(baseOptions(files, bad)),
          { code: 'INVALID_CONFIG' },
          JSON.stringify(bad),
        );
      }
      const handler: McpHttpHandler = createFilesMcpHandler(baseOptions(files));
      await handler.close();
      await handler.close();
      const response = await handler(
        new Request('http://127.0.0.1/mcp', {
          method: 'POST',
          headers: { ...RPC_HEADERS, authorization: `Bearer ${BEARER_A}` },
          body: JSON.stringify(toolsListBody()),
        }),
      );
      assert.equal(response.status, 503);
    });
  },
);

test(
  'without the SDK: filevora/mcp imports, createFilesMcpHandler throws the hint',
  T,
  async () => {
    const block = pathToFileURL(
      path.join(PACKAGE_ROOT, 'test/fixtures/block-mcp-sdk.mjs'),
    ).href;
    const dist = (file: string) =>
      JSON.stringify(pathToFileURL(path.join(PACKAGE_ROOT, 'dist', file)).href);
    const script = `
    const mcp = await import(${dist('mcp/index.js')});
    await import(${dist('frameworks/next.js')});
    if (!Array.isArray(mcp.MCP_TOOL_NAMES)) throw new Error('names');
    const stub = { config: {} };
    const fn = async () => null;
    try {
      mcp.createFilesMcpHandler({ files: stub, authenticate: fn, authorize: fn, policy: fn });
      throw new Error('did not throw');
    } catch (error) {
      if (error.code !== 'INVALID_CONFIG') throw error;
      if (!error.message.includes('npm i @modelcontextprotocol/server')) throw error;
    }
    process.stdout.write('ok');
  `;
    const child = spawn(
      process.execPath,
      ['--import', block, '--input-type=module', '-e', script],
      { cwd: PACKAGE_ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
    try {
      const code = await new Promise<number | null>((resolve) =>
        child.once('close', resolve),
      );
      assert.equal(code, 0, stderr);
      assert.equal(stdout, 'ok');
    } finally {
      clearTimeout(timer);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  },
);

/** A direct `Request` to the handler (no socket); `host` defaults to loopback. */
function direct(
  headers: Record<string, string>,
  body: string | Uint8Array | null = JSON.stringify(toolsListBody()),
): Request {
  return new Request('http://127.0.0.1/mcp', {
    method: 'POST',
    headers: {
      ...RPC_HEADERS,
      authorization: `Bearer ${BEARER_A}`,
      host: '127.0.0.1',
      ...headers,
    },
    body,
  });
}

/** Status and text of a response; asserts no stack frame or SDK path leaks. */
async function answer(response: Response): Promise<[number, string]> {
  const text = await response.text();
  assert.doesNotMatch(text, /\n\s+at |node_modules|@modelcontextprotocol/);
  return [response.status, text];
}

test(
  'Host, Origin, and Sec-Fetch-Site edge cases; X-Forwarded-Host is ignored',
  T,
  async () => {
    await withStack(async (files) => {
      const handler = createFilesMcpHandler(baseOptions(files));
      const idn = createFilesMcpHandler(
        baseOptions(files, { allowedHosts: ['Bücher.Example.', '[::1]'] }),
      );
      try {
        const status = async (
          h: McpHttpHandler,
          headers: Record<string, string>,
        ) => (await answer(await h(direct(headers))))[0];
        // Allowed: case, port, one trailing dot, IPv6 loopback, IPv4 forms.
        for (const host of [
          'LOCALHOST',
          'localhost:3000',
          'localhost.',
          'localhost.:8080',
          '[::1]:9',
          '127.0.0.1.',
          '0x7f.1',
        ])
          assert.equal(await status(handler, { host }), 200, host);
        // Refused: other names, look-alikes, duplicates, userinfo, mapped IPv6.
        for (const host of [
          'evil.example',
          'localhost..',
          'localhost.evil.example',
          'evil.example:80, localhost',
          'localhost, evil.example',
          'localhost@evil.example',
          'evil.example#@localhost',
          '[::ffff:127.0.0.1]',
          'xn--lcalhost-x0a',
          '',
        ])
          assert.equal(await status(handler, { host }), 403, host);
        // X-Forwarded-Host never widens nor narrows the Host check.
        assert.equal(
          await status(handler, {
            host: 'evil.example',
            'x-forwarded-host': 'localhost',
          }),
          403,
        );
        assert.equal(
          await status(handler, {
            host: 'localhost',
            'x-forwarded-host': 'evil.example',
            forwarded: 'host=evil.example',
          }),
          200,
        );
        // IDN entries compare as punycode; the list replaced loopback names.
        for (const host of ['xn--bcher-kva.example', 'BÜCHER.example:443'])
          assert.equal(await status(idn, { host }), 200, host);
        assert.equal(await status(idn, { host: '[::1]:1' }), 200);
        assert.equal(await status(idn, { host: 'localhost' }), 403);
        for (const allowedHosts of [
          ['api.example:443'],
          ['api.example:'],
          ['[::1]:80'],
          [''],
          ['api.example/path'],
          ['user@api.example'],
          ['a.example, b.example'],
          [42],
        ])
          assert.throws(
            () =>
              createFilesMcpHandler(
                baseOptions(files, { allowedHosts: allowedHosts as string[] }),
              ),
            { code: 'INVALID_CONFIG' },
            JSON.stringify(allowedHosts),
          );
        // Origin: duplicates and paths.
        assert.equal(
          await status(handler, {
            origin: 'http://127.0.0.1, https://evil.example',
          }),
          403,
        );
        assert.equal(
          await status(handler, { origin: 'http://127.0.0.1/some/path' }),
          200,
        );
        // Without Origin, Fetch Metadata from a browser still decides.
        for (const site of ['cross-site', 'same-site', 'bogus'])
          assert.equal(
            await status(handler, { 'sec-fetch-site': site }),
            403,
            site,
          );
        for (const site of ['same-origin', 'none'])
          assert.equal(
            await status(handler, { 'sec-fetch-site': site }),
            200,
            site,
          );
      } finally {
        await handler.close();
        await idn.close();
      }
    });
  },
);

test(
  'bodies: compressed, already read, deep nesting, oversized batches, wrong type',
  T,
  async () => {
    await withStack(async (files) => {
      let authenticated = 0;
      const handler = createFilesMcpHandler(
        baseOptions(files, {
          authenticate: async (request) => {
            authenticated += 1;
            return authenticate(request);
          },
        }),
      );
      try {
        const { gzipSync } = await import('node:zlib');
        const body = JSON.stringify(toolsListBody());
        for (const encoding of ['gzip', 'deflate', 'br', 'gzip, identity'])
          assert.equal(
            (
              await answer(
                await handler(
                  direct({ 'content-encoding': encoding }, gzipSync(body)),
                ),
              )
            )[0],
            415,
            encoding,
          );
        assert.equal(authenticated, 0, 'a compressed body is never inflated');
        assert.equal(
          (
            await answer(
              await handler(direct({ 'content-encoding': 'identity' })),
            )
          )[0],
          200,
        );
        // A framework that already read the body: a wiring error for the host.
        const used = direct({});
        await used.text();
        await assert.rejects(() => handler(used), {
          code: 'INVALID_CONFIG',
          message: /before any body parser/,
        });
        // Non-JSON content type, malformed JSON: protocol errors, no internals.
        const [plain] = await answer(
          await handler(direct({ 'content-type': 'text/plain' })),
        );
        assert.equal(plain, 415);
        const [malformed] = await answer(
          await handler(direct({}, '{"jsonrpc":')),
        );
        assert.equal(malformed, 400);
        // Deep nesting never crashes the handler or leaks a stack.
        const depth = 100_000;
        for (const args of [
          `{"section":${'['.repeat(depth)}${']'.repeat(depth)}}`,
          `${'{"a":'.repeat(depth)}1${'}'.repeat(depth)}`,
        ]) {
          const [code, text] = await answer(
            await handler(
              direct(
                {},
                `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"manifest_lookup","arguments":${args}}}`,
              ),
            ),
          );
          assert.equal(code, 200);
          assert.match(text, /Input validation error/);
        }
        // Batch size: the SDK's 100-message cap (legacy revisions only).
        const pings = (n: number) =>
          JSON.stringify(
            Array.from({ length: n }, (_, id) => ({
              jsonrpc: '2.0',
              id,
              method: 'ping',
            })),
          );
        assert.equal(
          (await answer(await handler(direct({}, pings(101)))))[0],
          400,
        );
        assert.equal(
          (await answer(await handler(direct({}, pings(100)))))[0],
          200,
        );
        // A client-sent session id is ignored; none is issued.
        const withSession = await handler(
          direct({ 'mcp-session-id': 'attacker-chosen' }),
        );
        assert.equal((await answer(withSession))[0], 200);
        assert.equal(withSession.headers.get('mcp-session-id'), null);
      } finally {
        await handler.close();
      }
    });
  },
);

test(
  'principals are validated, read once, frozen, and carry no scopes',
  T,
  async () => {
    await withStack(async (files) => {
      const ids = await seed(files);
      const tenantA = TENANT_A;
      let returned: Record<string, unknown> = {};
      let make: () => unknown = () => null;
      const handler = createFilesMcpHandler(
        baseOptions(files, {
          authenticate: async () => make() as never,
          authorize: async () => {
            // A host callback that mutates the object it returned changes nothing.
            returned.tenantId = TENANT_B;
            returned.id = 'bob';
            return true;
          },
        }),
      );
      try {
        const call = async (): Promise<[number, string]> =>
          answer(
            await handler(
              direct(
                {},
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: 1,
                  method: 'tools/call',
                  params: { name: 'list_files', arguments: {} },
                }),
              ),
            ),
          );
        for (const principal of [
          { id: 'alice', tenantId: `${tenantA}\n` },
          { id: 'al\u0000ice', tenantId: tenantA },
          { id: 'alice', tenantId: 'x'.repeat(257) },
          { id: 42, tenantId: tenantA },
          { id: 'alice', tenantId: ['t'] },
          { id: 'alice' },
          'alice',
        ]) {
          make = () => principal;
          const [code, text] = await call();
          assert.equal(code, 401, JSON.stringify(principal));
          assert.ok(!text.includes(tenantA));
        }
        // A getter is read once: the identity cannot change between checks.
        let reads = 0;
        make = () => ({
          id: 'alice',
          get tenantId() {
            reads += 1;
            return reads === 1 ? tenantA : TENANT_B;
          },
          scopes: ['read', 'write', 'delivery'],
        });
        const [code, text] = await call();
        assert.equal(code, 200);
        assert.ok(text.includes(ids.a) && !text.includes(ids.b), text);
        assert.equal(reads, 1);
        // Mutating the returned object inside authorize changes nothing.
        make = () => (returned = { id: 'alice', tenantId: tenantA });
        const [code2, text2] = await call();
        assert.equal(code2, 200);
        assert.ok(text2.includes(ids.a) && !text2.includes(ids.b), text2);
        // `scopes` on the principal never widens the handler's scopes.
        make = () => ({ id: 'alice', tenantId: tenantA, scopes: ['write'] });
        const listed = await handler(direct({}));
        const messages = (await listed.text())
          .split('\n')
          .filter((line) => line.startsWith('data: '))
          .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
        assert.deepEqual(listedNames(messages), httpNames(['read']));
      } finally {
        await handler.close();
      }
    });
  },
);

test(
  'concurrent requests of two tenants never share a runtime',
  T,
  async () => {
    await withStack(async (files) => {
      const ids = await seed(files);
      // Alice's authorize is held until Bob's whole call has finished, so the
      // two requests interleave inside the SDK and the registry.
      let releaseAlice!: () => void;
      const aliceHeld = new Promise<void>(
        (resolve) => (releaseAlice = resolve),
      );
      let aliceWaiting!: () => void;
      const aliceArrived = new Promise<void>(
        (resolve) => (aliceWaiting = resolve),
      );
      const seen: Array<{ principal: string; tenant: string }> = [];
      const handler = createFilesMcpHandler(
        baseOptions(files, {
          scopes: ({ principal }) =>
            principal.id === 'alice' ? ['read'] : ['read', 'write'],
          authorize: async ({ principal }) => {
            seen.push({ principal: principal.id, tenant: principal.tenantId });
            if (principal.id === 'alice') {
              aliceWaiting();
              await aliceHeld;
            }
            return true;
          },
        }),
      );
      const running = await serve(handler);
      const alice = await connect(running.url, BEARER_A, 'modern');
      const bob = await connect(running.url, BEARER_B, 'legacy');
      try {
        for (let round = 0; round < 3; round += 1) {
          const aliceCall = listFileIds(alice);
          await aliceArrived;
          const bobIds = await listFileIds(bob);
          const bobTools = (await bob.listTools()).tools.map((t) => t.name);
          releaseAlice();
          assert.deepEqual(await aliceCall, [ids.a]);
          assert.deepEqual(bobIds, [ids.b]);
          assert.ok(bobTools.includes('trash_file'));
          assert.ok(
            !(await alice.listTools()).tools.some(
              (t) => t.name === 'trash_file',
            ),
          );
        }
        for (const entry of seen)
          assert.equal(
            entry.tenant,
            entry.principal === 'alice' ? TENANT_A : TENANT_B,
          );
      } finally {
        releaseAlice();
        await alice.close();
        await bob.close();
        await running.close();
        await handler.close();
      }
    });
  },
);

test(
  'Node adapters refuse a body a parser already read; fastifyPlugin keeps it raw',
  T,
  async () => {
    await withStack(async (files) => {
      const handler = createFilesMcpHandler(baseOptions(files));
      const middleware = expressMiddleware(handler);
      const errors: unknown[] = [];
      // What express.json() does: read the whole stream before the route.
      const running = await serve(handler, (req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () =>
          middleware(req, res, (error) => {
            errors.push(error);
            res.statusCode = 500;
            res.end();
          }),
        );
      });
      // Fastify: the plugin swaps the body parsers of its own context.
      const calls: string[] = [];
      let parser:
        | ((
            request: unknown,
            payload: unknown,
            done: (error: Error | null, body?: unknown) => void,
          ) => void)
        | undefined;
      let route:
        | ((
            request: { raw: IncomingMessage },
            reply: { raw: ServerResponse; hijack: () => void },
          ) => Promise<void>)
        | undefined;
      await fastifyPlugin(handler)({
        all: (_path, fn) => {
          calls.push('all');
          route = fn;
        },
        removeAllContentTypeParsers: () => calls.push('remove'),
        addContentTypeParser: (type, fn) => {
          calls.push(`add ${type}`);
          parser = fn;
        },
      });
      try {
        const response = await rpc(running.url, toolsListBody(), {
          authorization: `Bearer ${BEARER_A}`,
        });
        assert.equal(response.status, 500);
        assert.equal(errors.length, 1);
        assert.equal((errors[0] as { code?: string }).code, 'INVALID_CONFIG');
        assert.match(String((errors[0] as Error).message), /body parser/);
        assert.deepEqual(calls, ['remove', 'add *', 'all', 'all']);
        const payload = {
          read: () => assert.fail('the parser must not read the payload'),
          on: () => assert.fail('the parser must not read the payload'),
        };
        let parsed: unknown[] | undefined;
        parser!({}, payload, (...args) => (parsed = args));
        assert.deepEqual(parsed, [null]);
        // A hijacked Fastify reply is still answered when the handler fails
        // (here: a hook that read the body anyway), and the error reaches Fastify.
        const routeErrors: unknown[] = [];
        const viaFastify = await serve(handler, (req, res) => {
          req.on('data', () => {});
          req.on('end', () => {
            route!({ raw: req }, { raw: res, hijack: () => {} }).catch(
              (error: unknown) => routeErrors.push(error),
            );
          });
        });
        try {
          const failed = await rpc(viaFastify.url, toolsListBody(), {
            authorization: `Bearer ${BEARER_A}`,
          });
          assert.equal(failed.status, 500);
          assert.equal(
            (routeErrors[0] as { code?: string }).code,
            'INVALID_CONFIG',
          );
        } finally {
          await viaFastify.close();
        }
      } finally {
        await running.close();
        await handler.close();
      }
    });
  },
);
