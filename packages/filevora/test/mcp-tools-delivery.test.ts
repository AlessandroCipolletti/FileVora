import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createFilesHandler } from '../dist/http/index.js';
import {
  MCP_NEVER_EXPOSED,
  MCP_TOOL_SPECS,
  type McpScope,
  type McpToolSpec,
  toolSpecs,
} from '../dist/mcp/catalog.js';
import { deliverySummaryText } from '../dist/mcp/project.js';
import { allowAll } from '../dist/mcp/registry.js';
import type { McpAuthorizeInput, McpRuntime } from '../dist/mcp/types.js';
import { validateMcpArguments } from '../dist/mcp/validate.js';
import type { Files } from '../dist/server/index.js';
import { startLocalStack } from './local-stack.ts';
import { connectInProcess, firstText, schemaIssues } from './mcp-helpers.ts';
import { PNG, uploadPng } from './usage-helpers.ts';

/**
 * 1.6.0 step 04b: the `delivery` scope (`get_delivery_url`, `get_hls_url`)
 * and the catalog of the long write tools (`import_from_url`,
 * `reprocess_file`; their behaviour is in `mcp-tools-import.test.ts`): TTL
 * cap, links that work and expire, trash invalidation, the delivery base URL
 * rule, `authorize`, tenant isolation, and scope gating. Needs `REDIS_URL`.
 */

const T = { timeout: 150_000 };
const TENANT = 'tenant-delivery-one-4b';
const FOREIGN_TENANT = 'tenant-delivery-two-4b';
const PRINCIPAL = { id: 'mcp-courier', tenantId: TENANT };
const FOREIGN = { id: 'other-courier', tenantId: FOREIGN_TENANT };
const BASE = 'http://files.app.test/api';

const DELIVERY_TOOLS = [
  'create_archive_url',
  'get_delivery_url',
  'get_hls_url',
] as const;
const LONG_TOOLS = ['import_from_url', 'reprocess_file'] as const;

/** RO/D/I/OW of the four 04b tools. */
const ANNOTATIONS: Record<string, [boolean, boolean, boolean, boolean]> = {
  // Mints a credential; a new link per call; usable by anyone holding it.
  create_archive_url: [false, false, false, true],
  get_delivery_url: [false, false, false, true],
  get_hls_url: [false, false, false, true],
  // A new file per call; fetches a URL on the internet.
  import_from_url: [false, false, false, true],
  // preset/describe overwrite stored values; may queue a job; describe calls Gemini.
  reprocess_file: [false, true, false, true],
};

const OPERATIONS: Record<string, string> = {
  create_archive_url: 'archive.create',
  get_delivery_url: 'delivery.sign',
  get_hls_url: 'delivery.sign',
  import_from_url: 'file.import',
  reprocess_file: 'files.reprocess',
};

const spec = (name: string): McpToolSpec =>
  MCP_TOOL_SPECS.find((item) => item.name === name)!;

function deliveryToolArgs(
  name: (typeof DELIVERY_TOOLS)[number],
  fileId: string,
): Record<string, unknown> {
  if (name === 'create_archive_url') return { fileIds: [fileId] };
  return { fileId };
}

type ToolResult = {
  content: unknown;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

type Link = {
  fileId: string;
  version?: string;
  url: string;
  expiresAt: string | null;
  ttlSeconds: number | null;
  capped: boolean;
};

function errorOf(
  result: ToolResult,
): { code: string; message: string } | undefined {
  return (
    result.structuredContent as
      { error?: { code: string; message: string } } | undefined
  )?.error;
}

function runtimeFor(
  files: Files,
  overrides: Partial<McpRuntime> = {},
): McpRuntime {
  return {
    transport: 'stdio',
    config: files.config,
    options: {},
    env: {},
    identity: { principal: PRINCIPAL, source: 'stdio-config' },
    scopes: ['read', 'write', 'delivery'],
    authorize: allowAll,
    stderr: () => undefined,
    files,
    ...overrides,
  };
}

/** `files.config` with another `mcp.maxUrlTtlSeconds` / `publicBaseUrl`. */
function configWith(
  files: Files,
  change: { maxUrlTtlSeconds?: number; publicBaseUrl?: string | null },
): Files['config'] {
  const config = { ...files.config, mcp: { ...files.config.mcp } };
  if (change.maxUrlTtlSeconds !== undefined)
    config.mcp.maxUrlTtlSeconds = change.maxUrlTtlSeconds;
  if (change.publicBaseUrl === null) delete config.publicBaseUrl;
  else if (change.publicBaseUrl !== undefined)
    config.publicBaseUrl = change.publicBaseUrl;
  return config;
}

async function assertLink(name: string, result: ToolResult): Promise<Link> {
  assert.notEqual(result.isError, true, `${name}: ${firstText(result)}`);
  const issues = await schemaIssues(
    spec(name).outputSchema!,
    result.structuredContent,
  );
  assert.deepEqual(issues, [], `${name}: ${issues.join('; ')}`);
  const link = result.structuredContent as Link;
  assert.equal(
    firstText(result),
    deliverySummaryText(link.url, link.expiresAt),
  );
  return link;
}

test('catalog: delivery and long tools are scoped, annotated, closed, and honest', () => {
  const all = toolSpecs({
    scopes: ['read', 'write', 'delivery'],
    transport: 'stdio',
  });
  assert.deepEqual(
    all.filter((item) => item.scope === 'delivery').map((item) => item.name),
    [...DELIVERY_TOOLS],
  );
  for (const name of [...DELIVERY_TOOLS, ...LONG_TOOLS]) {
    const item = spec(name);
    assert.equal(item.mode, 'data', name);
    assert.equal(item.operation, OPERATIONS[name], name);
    assert.deepEqual(item.transports, ['stdio', 'http'], name);
    assert.ok(item.outputSchema, `${name}: outputSchema`);
    assert.equal(item.inputSchema.additionalProperties, false, name);
    const [readOnlyHint, destructiveHint, idempotentHint, openWorldHint] =
      ANNOTATIONS[name]!;
    assert.deepEqual(
      item.annotations,
      { readOnlyHint, destructiveHint, idempotentHint, openWorldHint },
      name,
    );
    const declared = JSON.stringify(item.inputSchema);
    for (const forbidden of [
      '"tenantId"',
      '"ownerId"',
      '"env"',
      '"metadata"',
      '"webhook"',
      '"baseUrl"',
      '"onlyFailed"',
      '"filename"',
    ]) {
      if (forbidden === '"filename"' && name === 'create_archive_url') continue;
      assert.ok(!declared.includes(forbidden), `${name}: ${forbidden}`);
    }
    assert.ok(!MCP_NEVER_EXPOSED.tools.includes(name), name);
  }
  for (const name of DELIVERY_TOOLS) {
    assert.equal(spec(name).scope, 'delivery');
    assert.ok(
      spec(name).description.includes(
        'Returns a bearer link: anyone holding it can fetch the file until `expiresAt`. Do not paste it anywhere the user did not ask for.',
      ),
    );
    assert.equal(spec(name).long, undefined, name);
  }
  for (const name of LONG_TOOLS) {
    assert.equal(spec(name).scope, 'write');
    assert.equal(spec(name).long, true, name);
  }
  assert.equal(spec('get_hls_url').experimental, true);
  for (const sentence of [
    "Downloads from a public http(s) URL with the server's SSRF rules (private networks, credentials in URLs, and non-allowed ports are refused). Never accepts webhooks.",
    'Returns as soon as the import is queued unless `wait` is true',
  ])
    assert.ok(spec('import_from_url').description.includes(sentence), sentence);
  assert.ok(
    spec('reprocess_file').description.includes(
      'Re-runs processing for failed versions only; never deletes or replaces ready versions.',
    ),
  );
  // Input bounds (validator, values never echoed).
  const url = spec('import_from_url').inputSchema;
  assert.equal(
    validateMcpArguments(url, { url: 'https://example.com/a.png' }),
    null,
  );
  const secretish = 'not a url with pw-value-2c';
  const bad = validateMcpArguments(url, { url: secretish });
  assert.equal(bad, 'url must be an absolute URI.');
  assert.equal(
    validateMcpArguments(url, {
      url: `https://example.com/${'a'.repeat(2048)}`,
    }),
    'url must have at most 2048 characters.',
  );
  assert.equal(
    validateMcpArguments(url, {
      url: 'https://example.com/a.png',
      webhook: { url: 'https://hooks.example.com' },
    }),
    'webhook is not accepted.',
  );
  assert.equal(
    validateMcpArguments(url, {
      url: 'https://example.com/a',
      waitSeconds: 121,
    }),
    'waitSeconds must be at most 120.',
  );
  const reprocess = spec('reprocess_file').inputSchema;
  assert.equal(
    validateMcpArguments(reprocess, { fileId: 'f', onlyFailed: false }),
    'onlyFailed is not accepted.',
  );
  const link = spec('get_delivery_url').inputSchema;
  assert.equal(
    validateMcpArguments(link, { fileId: 'f', expiresInSeconds: 29 }),
    'expiresInSeconds must be at least 30.',
  );
  assert.equal(
    validateMcpArguments(link, { fileId: 'f', expiresInSeconds: 86_401 }),
    'expiresInSeconds must be at most 86400.',
  );
  assert.equal(
    validateMcpArguments(link, { fileId: 'f', expiresInSeconds: 60.5 }),
    'expiresInSeconds must be integer.',
  );
  assert.equal(
    validateMcpArguments(link, { fileId: 'f', baseUrl: 'https://evil.test' }),
    'baseUrl is not accepted.',
  );
  assert.equal(
    validateMcpArguments(spec('get_hls_url').inputSchema, {
      fileId: 'f',
      expiresInSeconds: 600,
    }),
    null,
  );
});

test(
  'scopes: delivery tools need scope delivery; write tools need scope write',
  T,
  async () => {
    const dir = mkdtempSync(
      path.join(tmpdir(), 'filevora-mcp-delivery-scope-'),
    );
    const stack = await startLocalStack(dir, {
      publicBaseUrl: BASE,
      processing: { mode: 'sync', spawn: 'never' },
    });
    const listFor = async (scopes: McpScope[]) => {
      const mcp = await connectInProcess(runtimeFor(stack.files, { scopes }));
      try {
        const { tools } = await mcp.client.listTools();
        const rejected: string[] = [];
        for (const name of [...DELIVERY_TOOLS, ...LONG_TOOLS]) {
          if (tools.some((tool) => tool.name === name)) continue;
          await assert.rejects(
            mcp.client.callTool({ name, arguments: { fileId: 'f' } }),
            name,
          );
          rejected.push(name);
        }
        return {
          names: tools
            .filter((tool) => spec(tool.name).mode === 'data')
            .map((tool) => tool.name),
          tools,
          rejected,
        };
      } finally {
        await mcp.close();
      }
    };
    try {
      const readWrite = await listFor(['read', 'write']);
      for (const name of DELIVERY_TOOLS)
        assert.ok(!readWrite.names.includes(name), name);
      for (const name of LONG_TOOLS)
        assert.ok(readWrite.names.includes(name), name);
      assert.deepEqual(readWrite.rejected, [...DELIVERY_TOOLS]);

      const delivery = await listFor(['delivery']);
      assert.deepEqual(delivery.names, [...DELIVERY_TOOLS]);
      assert.deepEqual(delivery.rejected, [...LONG_TOOLS]);
      for (const tool of delivery.tools) {
        const item = spec(tool.name);
        if (item.mode !== 'data') continue;
        assert.deepEqual(
          tool.annotations,
          { title: item.title, ...item.annotations },
          tool.name,
        );
        assert.deepEqual(tool.outputSchema, item.outputSchema, tool.name);
      }
      const all = await listFor(['read', 'write', 'delivery']);
      for (const name of [...DELIVERY_TOOLS, ...LONG_TOOLS])
        assert.ok(all.names.includes(name), name);
      assert.deepEqual(all.rejected, []);
    } finally {
      await stack.files.close();
      await stack.closeEmulator();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'get_delivery_url: TTL cap, working link, expiry, versions, download, trash invalidation, tenant isolation',
  T,
  async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-mcp-delivery-'));
    const stack = await startLocalStack(dir, {
      publicBaseUrl: BASE,
      processing: { mode: 'sync', spawn: 'never' },
      mcp: { maxUrlTtlSeconds: 60 },
    });
    const files = stack.files;
    const handler = createFilesHandler({
      files,
      authenticate: async () => PRINCIPAL,
      authorize: async () => true,
      policy: async () => ({}),
      basePath: '/api',
    });
    // The server's own secret values: success results are scrubbed of them,
    // which must leave the signed link intact.
    const env = { FILEVORA_SIGNING_SECRET: files.config.signingSecrets[0]! };
    const mcp = await connectInProcess(runtimeFor(files, { env }));
    const call = async (
      name: string,
      args: Record<string, unknown>,
    ): Promise<ToolResult> =>
      (await mcp.client.callTool({ name, arguments: args })) as ToolResult;
    try {
      const uploaded = await uploadPng(files, PRINCIPAL, {
        preset: 'web-optimized',
      });
      const foreign = await uploadPng(files, FOREIGN);

      // TTL cap: 3600 requested, 60 allowed.
      const before = Date.now();
      const capped = await assertLink(
        'get_delivery_url',
        await call('get_delivery_url', {
          fileId: uploaded.id,
          expiresInSeconds: 3600,
        }),
      );
      assert.equal(capped.ttlSeconds, 60);
      assert.equal(capped.capped, true);
      assert.equal(capped.version, 'original');
      assert.equal(capped.fileId, uploaded.id);
      const expiresMs = Date.parse(capped.expiresAt!);
      assert.ok(
        expiresMs >= Math.floor(before / 1000) * 1000 + 59_000 &&
          expiresMs <= Date.now() + 61_000,
        capped.expiresAt!,
      );
      assert.ok(capped.url.startsWith(`${BASE}/`), capped.url);
      // The default is the cap; a smaller TTL is kept.
      const byDefault = await assertLink(
        'get_delivery_url',
        await call('get_delivery_url', { fileId: uploaded.id }),
      );
      assert.equal(byDefault.ttlSeconds, 60);
      assert.equal(byDefault.capped, false);
      const shorter = await assertLink(
        'get_delivery_url',
        await call('get_delivery_url', {
          fileId: uploaded.id,
          expiresInSeconds: 45,
        }),
      );
      assert.equal(shorter.ttlSeconds, 45);
      assert.equal(shorter.capped, false);
      // Boundaries: exactly the cap is not capped, one more is; the schema
      // minimum (30) is kept; below it or above 86400 is refused.
      for (const [requested, ttl, wasCapped] of [
        [60, 60, false],
        [61, 60, true],
        [30, 30, false],
        [86_400, 60, true],
      ] as const) {
        const bound = await assertLink(
          'get_delivery_url',
          await call('get_delivery_url', {
            fileId: uploaded.id,
            expiresInSeconds: requested,
          }),
        );
        assert.equal(bound.ttlSeconds, ttl, String(requested));
        assert.equal(bound.capped, wasCapped, String(requested));
        const lifetime = (Date.parse(bound.expiresAt!) - Date.now()) / 1000;
        assert.ok(lifetime > ttl - 5 && lifetime <= ttl, String(requested));
      }
      for (const requested of [29, 86_401, 0, -1, 60.5]) {
        const refused = await call('get_delivery_url', {
          fileId: uploaded.id,
          expiresInSeconds: requested,
        });
        assert.equal(refused.isError, true, String(requested));
        assert.ok(!JSON.stringify(refused).includes('/content/'));
      }

      // The link works and serves the bytes.
      const response = await handler(new Request(capped.url));
      assert.equal(response.status, 200);
      assert.ok(
        Buffer.from(await response.arrayBuffer()).equals(Buffer.from(PNG)),
      );

      // download=true: attachment.
      const download = await assertLink(
        'get_delivery_url',
        await call('get_delivery_url', { fileId: uploaded.id, download: true }),
      );
      const saved = await handler(new Request(download.url));
      assert.equal(saved.status, 200);
      assert.match(
        saved.headers.get('content-disposition') ?? '',
        /attachment/,
      );
      await saved.arrayBuffer();

      // A named version works; unknown and HLS-less names do not.
      const versions = (
        await files.get(uploaded.id, { principal: PRINCIPAL })
      ).variants
        .filter((item) => item.status === 'ready')
        .map((item) => item.name);
      assert.ok(versions.length >= 1, 'web-optimized produced versions');
      const named = await assertLink(
        'get_delivery_url',
        await call('get_delivery_url', {
          fileId: uploaded.id,
          version: versions[0],
        }),
      );
      assert.equal(named.version, versions[0]);
      const namedResponse = await handler(new Request(named.url));
      assert.equal(namedResponse.status, 200);
      await namedResponse.arrayBuffer();
      for (const version of ['no-such-version', 'hls']) {
        const unknown = await call('get_delivery_url', {
          fileId: uploaded.id,
          version,
        });
        assert.equal(unknown.isError, true);
        assert.equal(errorOf(unknown)?.code, 'DELIVERY_NOT_FOUND', version);
        assert.ok(!JSON.stringify(unknown).includes('http'), version);
      }
      // `original` and `_original` both mean the original.
      for (const version of ['original', '_original']) {
        const link = await assertLink(
          'get_delivery_url',
          await call('get_delivery_url', { fileId: uploaded.id, version }),
        );
        assert.equal(link.version, 'original');
      }

      // Another tenant's file is not found; nothing is minted.
      const crossTenant = await call('get_delivery_url', {
        fileId: foreign.id,
      });
      assert.equal(errorOf(crossTenant)?.code, 'FILE_NOT_FOUND');
      assert.ok(!JSON.stringify(crossTenant).includes('http'));

      // The link expires: the minimum TTL, checked with the clock moved on.
      const short = await connectInProcess(
        runtimeFor(files, {
          config: configWith(files, { maxUrlTtlSeconds: 30 }),
        }),
      );
      let expiring: Link;
      try {
        expiring = await assertLink(
          'get_delivery_url',
          (await short.client.callTool({
            name: 'get_delivery_url',
            arguments: { fileId: uploaded.id, expiresInSeconds: 600 },
          })) as ToolResult,
        );
      } finally {
        await short.close();
      }
      assert.equal(expiring.ttlSeconds, 30);
      assert.equal(expiring.capped, true);
      const fresh = await handler(new Request(expiring.url));
      assert.equal(fresh.status, 200);
      await fresh.arrayBuffer();
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 31_000 });
      try {
        const expired = await handler(new Request(expiring.url));
        const body = (await expired.json()) as { code?: string };
        assert.equal(body.code, 'DELIVERY_EXPIRED');
        assert.equal(expired.status, 403);
      } finally {
        t.mock.timers.reset();
      }

      // No signed link reaches the event log.
      const events = await files.listEvents({ principal: PRINCIPAL }, {});
      const signature = new URL(capped.url).pathname.split('/').pop()!;
      assert.ok(!JSON.stringify(events).includes(signature));

      // Trash invalidates links (parity with trash-delivery.test.ts); restore
      // does not revive them; a link minted after restore works.
      const trashed = await call('trash_file', { fileId: uploaded.id });
      assert.notEqual(trashed.isError, true, firstText(trashed));
      for (const url of [capped.url, named.url]) {
        const dead = await handler(new Request(url));
        assert.notEqual(dead.status, 200, url);
        const body = (await dead.json()) as { code?: string };
        assert.ok(
          [
            'DELIVERY_REVOKED',
            'FILE_NOT_FOUND',
            'DELIVERY_NOT_FOUND',
            'DELIVERY_BAD_SIGNATURE',
          ].includes(body.code ?? ''),
          `unexpected ${body.code}`,
        );
      }
      const whileTrashed = await call('get_delivery_url', {
        fileId: uploaded.id,
      });
      assert.equal(errorOf(whileTrashed)?.code, 'FILE_NOT_FOUND');
      const restored = await call('restore_file', { fileId: uploaded.id });
      assert.notEqual(restored.isError, true, firstText(restored));
      const stillDead = await handler(new Request(capped.url));
      assert.notEqual(stillDead.status, 200);
      await stillDead.arrayBuffer();
      const renewed = await assertLink(
        'get_delivery_url',
        await call('get_delivery_url', { fileId: uploaded.id }),
      );
      const works = await handler(new Request(renewed.url));
      assert.equal(works.status, 200);
      await works.arrayBuffer();
    } finally {
      t.mock.timers.reset();
      await mcp.close();
      await files.close();
      await stack.closeEmulator();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'delivery base URL: never localhost; deliveryBaseUrl wins; INVALID_CONFIG without one; authorize delivery.sign',
  T,
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-mcp-delivery-base-'));
    const stack = await startLocalStack(dir, {
      processing: { mode: 'sync', spawn: 'never' },
    });
    const files = stack.files;
    const message =
      'Delivery links need an absolute base URL for the files handler: set FILEVORA_PUBLIC_BASE_URL (stdio) or deliveryBaseUrl (createFilesMcpHandler).';
    const callWith = async (
      overrides: Partial<McpRuntime>,
      name: string,
      args: Record<string, unknown>,
    ): Promise<ToolResult> => {
      const mcp = await connectInProcess(runtimeFor(files, overrides));
      try {
        return (await mcp.client.callTool({
          name,
          arguments: args,
        })) as ToolResult;
      } finally {
        await mcp.close();
      }
    };
    try {
      assert.equal(files.config.publicBaseUrl, undefined);
      const uploaded = await uploadPng(files, PRINCIPAL);
      for (const [label, overrides] of [
        ['no publicBaseUrl', {}],
        [
          'deliveryBaseUrl returns nothing',
          { deliveryBaseUrl: () => undefined },
        ],
        ['relative base', { deliveryBaseUrl: () => '/api/files' }],
        [
          'non-http base',
          { deliveryBaseUrl: () => 'ftp://files.example.test' },
        ],
        // Credentials would be handed to every link holder; a query or a
        // fragment would swallow the token path.
        [
          'credentials in base',
          { deliveryBaseUrl: () => 'https://ops:hunter-7f@files.example.test' },
        ],
        [
          'query in base',
          { deliveryBaseUrl: () => 'https://files.example.test/api?x=1' },
        ],
        [
          'empty query',
          { deliveryBaseUrl: () => 'https://files.example.test?' },
        ],
        [
          'fragment in base',
          { deliveryBaseUrl: () => 'https://files.example.test/#frag' },
        ],
      ] as Array<[string, Partial<McpRuntime>]>) {
        for (const name of DELIVERY_TOOLS) {
          const result = await callWith(
            overrides,
            name,
            deliveryToolArgs(name, uploaded.id),
          );
          assert.equal(result.isError, true, `${label} ${name}`);
          assert.deepEqual(
            [errorOf(result)?.code, errorOf(result)?.message],
            ['INVALID_CONFIG', message],
            `${label} ${name}`,
          );
          assert.ok(!JSON.stringify(result).includes('localhost'), label);
          assert.ok(!JSON.stringify(result).includes('ftp://'), label);
          assert.ok(!JSON.stringify(result).includes('hunter-7f'), label);
          assert.ok(!JSON.stringify(result).includes('frag'), label);
        }
      }
      // The parsed, normalized base is used (surrounding whitespace dropped).
      const spaced = await assertLink(
        'get_delivery_url',
        await callWith(
          { deliveryBaseUrl: () => '  https://files.example.test/api//  ' },
          'get_delivery_url',
          { fileId: uploaded.id },
        ),
      );
      assert.ok(
        spaced.url.startsWith('https://files.example.test/api/content/'),
        spaced.url,
      );
      // A runtime deliveryBaseUrl wins over publicBaseUrl.
      const custom = await callWith(
        {
          config: configWith(files, {
            publicBaseUrl: 'https://public.example.test',
          }),
          deliveryBaseUrl: () => 'https://files.example.test/api/',
        },
        'get_delivery_url',
        { fileId: uploaded.id },
      );
      const link = await assertLink('get_delivery_url', custom);
      assert.ok(
        link.url.startsWith('https://files.example.test/api/'),
        link.url,
      );
      assert.ok(!link.url.includes('/api//'), link.url);
      const fromConfig = await assertLink(
        'get_delivery_url',
        await callWith(
          {
            config: configWith(files, {
              publicBaseUrl: 'https://public.example.test',
            }),
          },
          'get_delivery_url',
          { fileId: uploaded.id },
        ),
      );
      assert.ok(fromConfig.url.startsWith('https://public.example.test/'));

      // authorize: delivery tools mint only when authorize passes.
      const recorded: McpAuthorizeInput[] = [];
      const withBase = configWith(files, { publicBaseUrl: BASE });
      for (const name of DELIVERY_TOOLS) {
        const args = deliveryToolArgs(name, uploaded.id);
        await callWith(
          {
            config: withBase,
            authorize: (input) => {
              recorded.push(input);
              return true;
            },
          },
          name,
          args,
        );
        const denied = await callWith(
          { config: withBase, authorize: () => false },
          name,
          args,
        );
        assert.equal(errorOf(denied)?.code, 'FORBIDDEN', name);
        assert.equal(denied.structuredContent?.url, undefined);
        assert.ok(!JSON.stringify(denied).includes('http'), name);
      }
      assert.deepEqual(
        recorded.map((item) => [
          item.tool,
          item.operation,
          item.via,
          item.file,
        ]),
        [
          ['create_archive_url', 'archive.create', 'mcp', null],
          ['get_delivery_url', 'delivery.sign', 'mcp', null],
          ['get_hls_url', 'delivery.sign', 'mcp', null],
        ],
      );

      // get_hls_url on a file without an HLS package: NOT_FOUND, no link.
      const noHls = await callWith({ config: withBase }, 'get_hls_url', {
        fileId: uploaded.id,
      });
      assert.equal(errorOf(noHls)?.code, 'NOT_FOUND');
      assert.ok(!JSON.stringify(noHls).includes(BASE));
    } finally {
      await files.close();
      await stack.closeEmulator();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test('get_hls_url: TTL cap and the public (no expiry) shape against outputSchema, with a stubbed HLS package', async () => {
  const seen: Array<{ fileId: string; expiresIn?: number; baseUrl?: string }> =
    [];
  let visibility: 'private' | 'public' = 'private';
  const stub = {
    config: { publicBaseUrl: BASE, mcp: { maxUrlTtlSeconds: 120 } },
    async getHlsUrl(
      fileId: string,
      options: { expiresIn?: number; baseUrl?: string },
    ) {
      seen.push({ fileId, ...options });
      return {
        fileId,
        url: `${options.baseUrl}/hls/${fileId}/pkg_1/master.m3u8?token=t0k3n`,
        expiresAt:
          visibility === 'public'
            ? null
            : new Date(Date.now() + options.expiresIn! * 1000).toISOString(),
        packageId: 'pkg_1',
      };
    },
  } as unknown as Files;
  const mcp = await connectInProcess(
    runtimeFor(stub, { config: null, scopes: ['delivery'] }),
  );
  try {
    const call = async (args: Record<string, unknown>) =>
      assertLink(
        'get_hls_url',
        (await mcp.client.callTool({
          name: 'get_hls_url',
          arguments: args,
        })) as ToolResult,
      );
    const capped = await call({ fileId: 'file_video', expiresInSeconds: 3600 });
    assert.equal(capped.ttlSeconds, 120);
    assert.equal(capped.capped, true);
    assert.ok(capped.expiresAt);
    const byDefault = await call({ fileId: 'file_video' });
    assert.equal(byDefault.ttlSeconds, 120);
    assert.equal(byDefault.capped, false);
    visibility = 'public';
    const open = await call({ fileId: 'file_video', expiresInSeconds: 60 });
    assert.equal(open.expiresAt, null);
    assert.equal(open.ttlSeconds, null);
    assert.equal(open.capped, false);
    assert.ok(open.url.startsWith(`${BASE}/hls/`));
    // Nothing is lowered for a link that does not expire.
    const openCapped = await call({
      fileId: 'file_video',
      expiresInSeconds: 3600,
    });
    assert.equal(openCapped.ttlSeconds, null);
    assert.equal(openCapped.capped, false);
    assert.deepEqual(
      seen.map((item) => [item.expiresIn, item.baseUrl]),
      [
        [120, BASE],
        [120, BASE],
        [60, BASE],
        [120, BASE],
      ],
    );
  } finally {
    await mcp.close();
  }
});
