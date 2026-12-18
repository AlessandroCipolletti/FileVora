import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createFilesMcpHandler,
  type McpHttpAuthorizeInput,
} from '../dist/mcp/index.js';
import {
  authenticate,
  baseOptions,
  BEARER_A,
  BEARER_B,
  connect,
  httpNames,
  listedNames,
  listFileIds,
  PRINCIPALS,
  rpc,
  RPC_HEADERS,
  type Running,
  seed,
  serve,
  T,
  TENANT_B,
  type ToolResult,
  toolsListBody,
  withStack,
} from './mcp-http-helpers.ts';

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
