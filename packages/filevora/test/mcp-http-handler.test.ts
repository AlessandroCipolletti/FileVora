import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createFilesHandler } from '../dist/http/index.js';
import { expressMiddleware } from '../dist/frameworks/express.js';
import { fastifyPlugin } from '../dist/frameworks/fastify.js';
import { honoHandler } from '../dist/frameworks/hono.js';
import { createNextMcpHandlers } from '../dist/frameworks/next.js';
import { MCP_TOOL_SPECS, toolSpecs } from '../dist/mcp/catalog.js';
import {
  createFilesMcpHandler,
  MCP_TOOL_NAMES,
  type McpHandlerOptions,
  type McpHttpHandler,
} from '../dist/mcp/index.js';
import { PACKAGE_ROOT } from './mcp-helpers.ts';
import { uploadPng } from './usage-helpers.ts';
import {
  authenticate,
  baseOptions,
  BEARER_A,
  BEARER_B,
  connect,
  httpNames,
  listedNames,
  listFileIds,
  MODERN,
  PRINCIPALS,
  rpc,
  RPC_HEADERS,
  seed,
  serve,
  T,
  TENANT_A,
  TENANT_B,
  type ToolResult,
  toolsListBody,
  withStack,
} from './mcp-http-helpers.ts';

const STDIO_ONLY = [
  'upload_local_file',
  'validate_config',
  'doctor',
  'validate_list_query',
  'descriptions_status',
];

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
