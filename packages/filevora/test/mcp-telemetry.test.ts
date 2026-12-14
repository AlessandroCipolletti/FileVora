import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import * as realServer from '@modelcontextprotocol/server';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import type { FilesOptions } from '../dist/config/schema.js';
import { MCP_TOOL_SPECS } from '../dist/mcp/catalog.js';
import {
  createFilesMcpHandler,
  type McpHandlerOptions,
} from '../dist/mcp/index.js';
import { allowAll } from '../dist/mcp/registry.js';
import { buildMcpServer } from '../dist/mcp/server.js';
import { handleMcpMessage } from '../dist/mcp/stdio.js';
import type { McpRuntime } from '../dist/mcp/types.js';
import {
  MCP_TELEMETRY_RESOURCE_KINDS,
  TELEMETRY_ATTRIBUTES,
  TELEMETRY_METRICS,
  TELEMETRY_SPANS,
} from '../dist/telemetry/catalog.js';
import { startLocalStack } from './local-stack.ts';
import { connectHttpHandler, firstText } from './mcp-helpers.ts';
import { leakForms } from './telemetry-flows.ts';
import {
  installContextManager,
  type MemoryMetrics,
  type MemoryTracing,
  memoryMetrics,
  memoryTracing,
  metricPoints,
} from './telemetry-helpers.ts';
import { PNG, uploadPng } from './usage-helpers.ts';

/**
 * 1.6.0 step 06 (D12): the `filevora.mcp.tool` span and the
 * `filevora.mcp.tool.calls` counter, with per-test in-memory providers passed
 * through the `files` config (no global tracer or meter provider). Service
 * spans nest under the MCP span; nothing a model sent or received (arguments,
 * URLs, text, names, signed links) reaches a span, event, or metric.
 */

const hasRedis = Boolean(process.env.REDIS_URL);
const T = { timeout: 120_000, skip: !hasRedis && 'needs REDIS_URL' };

let restoreContext: () => void;
before(() => {
  restoreContext = installContextManager();
});
after(() => restoreContext());

type ToolResult = {
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

interface Setup {
  dir: string;
  stack: Awaited<ReturnType<typeof startLocalStack>>;
  tracing: MemoryTracing;
  meters: MemoryMetrics;
  principal: { id: string; tenantId: string };
  handler(
    overrides?: Partial<McpHandlerOptions>,
  ): ReturnType<typeof createFilesMcpHandler>;
  close(): Promise<void>;
}

async function setup(overrides: FilesOptions = {}): Promise<Setup> {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-mcp-telemetry-'));
  const tracing = memoryTracing();
  const meters = memoryMetrics();
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
    telemetry: {
      tracerProvider: tracing.provider,
      meterProvider: meters.provider,
    },
    ...overrides,
  });
  const principal = { id: `p-${randomUUID()}`, tenantId: `t-${randomUUID()}` };
  const handlers: Array<{ close(): Promise<void> }> = [];
  return {
    dir,
    stack,
    tracing,
    meters,
    principal,
    handler(extra = {}) {
      const handler = createFilesMcpHandler({
        files: stack.files,
        authenticate: async () => principal,
        authorize: async () => true,
        policy: async () => ({}),
        ...extra,
      });
      handlers.push(handler);
      return handler;
    },
    async close() {
      for (const handler of handlers) await handler.close();
      await stack.files.close();
      await stack.closeEmulator();
      await tracing.shutdown();
      await meters.shutdown();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function mcpSpans(spans: readonly ReadableSpan[]): ReadableSpan[] {
  return spans.filter((span) => span.name === 'filevora.mcp.tool');
}

test('catalog: MCP span, metrics, and attributes with closed value lists', () => {
  const span = TELEMETRY_SPANS.find(
    (item) => item.name === 'filevora.mcp.tool',
  );
  assert.deepEqual(span?.attributes, [
    'filevora.mcp.tool',
    'filevora.mcp.scope',
    'filevora.mcp.transport',
    'filevora.outcome',
    'filevora.tenant.id',
    'filevora.error.code',
    'error.type',
  ]);
  const metric = (name: string) =>
    TELEMETRY_METRICS.find((item) => item.name === name);
  assert.deepEqual(metric('filevora.mcp.tool.calls')?.attributes, [
    'filevora.mcp.tool',
    'filevora.mcp.transport',
    'filevora.outcome',
    'filevora.error.code',
  ]);
  assert.equal(metric('filevora.mcp.tool.calls')?.unit, '{call}');
  assert.deepEqual(metric('filevora.mcp.limit.unavailable')?.attributes, [
    'filevora.mcp.limit',
    'filevora.mcp.limit.decision',
    'filevora.mcp.transport',
  ]);
  const values = (key: string) =>
    (
      TELEMETRY_ATTRIBUTES.find((item) => item.key === key) as
        { values?: readonly string[] } | undefined
    )?.values;
  assert.deepEqual(values('filevora.mcp.tool'), [
    ...MCP_TOOL_SPECS.map((spec) => spec.name),
    ...MCP_TELEMETRY_RESOURCE_KINDS,
  ]);
  assert.deepEqual(values('filevora.mcp.scope'), [
    'read',
    'write',
    'delivery',
    'none',
  ]);
  assert.deepEqual(values('filevora.mcp.transport'), ['stdio', 'http']);
  assert.deepEqual(values('filevora.mcp.limit'), ['rate', 'concurrency']);
  assert.deepEqual(values('filevora.mcp.limit.decision'), ['allow', 'deny']);
  // No MCP attribute is an id, a URL, a path, or free text.
  for (const item of TELEMETRY_ATTRIBUTES.filter((spec) =>
    spec.key.startsWith('filevora.mcp.'),
  )) {
    assert.ok('values' in item && item.values, `${item.key} is enumerated`);
  }
});

test('the MCP SDK is built without its own OpenTelemetry instrumentation', () => {
  const constructed: unknown[] = [];
  class FakeMcpServer {
    server = { setRequestHandler() {} };
    constructor(_info: unknown, options: unknown) {
      constructed.push(options);
    }
    registerTool() {}
    registerResource() {}
  }
  // The real schema wrappers: buildMcpServer caches them per schema object.
  const sdk = {
    server: {
      McpServer: FakeMcpServer,
      ResourceTemplate: realServer.ResourceTemplate,
      fromJsonSchema: realServer.fromJsonSchema,
    },
  };
  const runtime: McpRuntime = {
    transport: 'http',
    config: null,
    options: {},
    env: {},
    identity: null,
    scopes: ['read', 'write', 'delivery'],
    authorize: allowAll,
    stderr: () => {},
  };
  buildMcpServer(sdk as never, runtime);
  assert.equal(constructed.length, 1);
  const options = constructed[0] as Record<string, unknown>;
  assert.equal('openTelemetry' in options, false);
  assert.equal('instrumentation' in options, false);
});

test(
  'a tool call is one span with its service spans as children, and one metric point',
  T,
  async () => {
    const s = await setup();
    try {
      await uploadPng(s.stack.files, s.principal);
      s.tracing.reset();
      const handler = s.handler();
      const { client, close } = await connectHttpHandler(handler, 'x');
      try {
        const listed = (await client.callTool({
          name: 'list_files',
          arguments: {},
        })) as ToolResult;
        assert.notEqual(listed.isError, true, firstText(listed));
        const file = (
          listed.structuredContent?.items as Array<{ id: string }>
        )[0]!;
        await client.readResource({ uri: `filevora://files/${file.id}` });
      } finally {
        await close();
      }
      const spans = s.tracing.spans();
      const [tool, resource] = mcpSpans(spans);
      assert.equal(mcpSpans(spans).length, 2);
      assert.deepEqual(tool!.attributes, {
        'filevora.mcp.tool': 'list_files',
        'filevora.mcp.scope': 'read',
        'filevora.mcp.transport': 'http',
        'filevora.outcome': 'success',
      });
      assert.equal(tool!.instrumentationScope.name, 'filevora');
      const children = spans.filter(
        (span) => span.parentSpanContext?.spanId === tool!.spanContext().spanId,
      );
      assert.deepEqual(
        children.map((span) => span.name),
        ['filevora.file.list'],
      );
      assert.deepEqual(resource!.attributes, {
        'filevora.mcp.tool': 'resource.file',
        'filevora.mcp.scope': 'read',
        'filevora.mcp.transport': 'http',
        'filevora.outcome': 'success',
      });
      assert.ok(
        spans.every(
          (span) =>
            !span.instrumentationScope.name.startsWith('@modelcontextprotocol'),
        ),
      );
      const points = metricPoints(await s.meters.collect()).filter(
        (point) => point.name === 'filevora.mcp.tool.calls',
      );
      assert.deepEqual(
        points.map((point) => point.attributes),
        [
          {
            'filevora.mcp.tool': 'list_files',
            'filevora.mcp.transport': 'http',
            'filevora.outcome': 'success',
          },
          {
            'filevora.mcp.tool': 'resource.file',
            'filevora.mcp.transport': 'http',
            'filevora.outcome': 'success',
          },
        ],
      );

      // The same span on stdio (in-process runtime on the same config).
      s.tracing.reset();
      const runtime: Partial<McpRuntime> = {
        transport: 'stdio',
        config: s.stack.files.config,
        files: s.stack.files,
        identity: { principal: s.principal, source: 'stdio-config' },
        scopes: ['read'],
      };
      await handleMcpMessage(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'manifest_lookup',
            arguments: { section: 'version' },
          },
        },
        { runtime },
      );
      assert.deepEqual(mcpSpans(s.tracing.spans())[0]?.attributes, {
        'filevora.mcp.tool': 'manifest_lookup',
        'filevora.mcp.scope': 'none',
        'filevora.mcp.transport': 'stdio',
        'filevora.outcome': 'success',
      });
    } finally {
      await s.close();
    }
  },
);

test(
  'denied, rate-limited, and invalid calls are errors with their code',
  T,
  async () => {
    const s = await setup();
    try {
      const denying = s.handler({ authorize: async () => false });
      const d = await connectHttpHandler(denying, 'x');
      try {
        const denied = (await d.client.callTool({
          name: 'list_files',
          arguments: {},
        })) as ToolResult;
        assert.match(firstText(denied), /^FORBIDDEN: /);
      } finally {
        await d.close();
      }
      // Another principal: the budget is per principal and shared by handlers.
      const other = { id: `p-${randomUUID()}`, tenantId: s.principal.tenantId };
      const limited = s.handler({
        authenticate: async () => other,
        limits: { rateLimitPerMinute: 1 },
      });
      const l = await connectHttpHandler(limited, 'x');
      try {
        await l.client.callTool({ name: 'list_files', arguments: {} });
        const over = (await l.client.callTool({
          name: 'list_files',
          arguments: {},
        })) as ToolResult;
        assert.match(firstText(over), /^RATE_LIMITED: /);
      } finally {
        await l.close();
      }
      // Input validation through the shim (the SDK path refuses before the dispatcher).
      await handleMcpMessage(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'list_files', arguments: { tenantId: 'other' } },
        },
        {
          runtime: {
            transport: 'stdio',
            config: s.stack.files.config,
            files: s.stack.files,
            identity: { principal: s.principal, source: 'stdio-config' },
            scopes: ['read'],
          },
        },
      );
      const spans = mcpSpans(s.tracing.spans());
      const errored = spans.filter(
        (span) => span.attributes['filevora.outcome'] === 'error',
      );
      assert.deepEqual(
        errored.map((span) => [
          span.attributes['filevora.error.code'],
          span.attributes['error.type'],
        ]),
        [
          ['FORBIDDEN', 'FORBIDDEN'],
          ['RATE_LIMITED', 'RATE_LIMITED'],
          [undefined, '_OTHER'],
        ],
      );
      const points = metricPoints(await s.meters.collect())
        .filter((point) => point.name === 'filevora.mcp.tool.calls')
        .map((point) => point.attributes)
        .filter((attributes) => attributes['filevora.outcome'] === 'error');
      assert.deepEqual(
        points.map((attributes) => attributes['filevora.error.code']).sort(),
        ['FORBIDDEN', 'RATE_LIMITED', '_OTHER'],
      );
      // No service span runs for a refused call.
      assert.equal(
        s.tracing.spans().filter((span) => span.name === 'filevora.file.list')
          .length,
        1,
        'only the one allowed list_files call reached the service',
      );
    } finally {
      await s.close();
    }
  },
);

test(
  'privacy: arguments, text, names, URLs, and signed links never reach telemetry',
  T,
  async () => {
    const origin = http.createServer((_req, res) => {
      res.writeHead(200, {
        'content-type': 'image/png',
        'content-length': String(PNG.byteLength),
      });
      res.end(PNG);
    });
    await new Promise<void>((resolve) =>
      origin.listen(0, '127.0.0.1', resolve),
    );
    const port = (origin.address() as AddressInfo).port;
    const s = await setup({
      remote: {
        allowPrivate: true,
        allowedPorts: [port, 443],
        timeoutMs: 30_000,
      },
    });
    try {
      const handler = s.handler({
        scopes: ['read', 'write', 'delivery'],
        deliveryBaseUrl: 'http://localhost/files',
      });
      const { client, close } = await connectHttpHandler(handler, 'x');
      let link = '';
      try {
        const blocked = (await client.callTool({
          name: 'import_from_url',
          arguments: { url: 'https://secret-host.example:8443/token=abc123' },
        })) as ToolResult;
        assert.match(firstText(blocked), /^REMOTE_URL_PORT: /);
        const imported = (await client.callTool({
          name: 'import_from_url',
          arguments: {
            url: `http://127.0.0.1:${port}/token=abc123/SECRET-PATH-123.png?sig=SECRET-QUERY-123`,
            wait: true,
          },
        })) as ToolResult;
        assert.notEqual(imported.isError, true, firstText(imported));
        const created = (await client.callTool({
          name: 'create_text_file',
          arguments: { text: 'SECRET-BODY-123', name: 'SECRET-NAME-123.txt' },
        })) as ToolResult;
        assert.notEqual(created.isError, true, firstText(created));
        const fileId = (created.structuredContent?.file as { id: string }).id;
        await client.callTool({
          name: 'set_tags',
          arguments: { fileId, tags: [{ tag: 'secret-tag-123' }] },
        });
        await client.callTool({
          name: 'set_attrs',
          arguments: { fileId, attrs: { secretkey123: 'SECRET-ATTR-123' } },
        });
        await client.readResource({ uri: `filevora://files/${fileId}/text` });
        const signed = (await client.callTool({
          name: 'get_delivery_url',
          arguments: {
            fileId: (imported.structuredContent?.file as { id: string }).id,
          },
        })) as ToolResult;
        assert.notEqual(signed.isError, true, firstText(signed));
        link = String(signed.structuredContent?.url);
        assert.match(link, /^http:\/\/localhost\/files\//);
      } finally {
        await close();
      }
      const spans = s.tracing.spans();
      assert.equal(mcpSpans(spans).length, 7);
      const points = metricPoints(await s.meters.collect());
      const haystack = JSON.stringify([
        spans.map((span) => ({
          name: span.name,
          attributes: span.attributes,
          events: span.events.map((event) => [event.name, event.attributes]),
          links: span.links.map((item) => item.attributes),
          status: span.status,
        })),
        points,
      ]);
      const token = link.slice(link.lastIndexOf('/') + 1);
      for (const secret of [
        'secret-host',
        'abc123',
        'SECRET-PATH',
        'SECRET-QUERY',
        'SECRET-BODY',
        'SECRET-NAME',
        'secret-tag',
        'secretkey123',
        'SECRET-ATTR',
        'http://localhost/files',
        token,
        s.principal.id,
        s.principal.tenantId,
      ]) {
        for (const form of leakForms(secret)) {
          assert.equal(
            haystack.includes(form),
            false,
            `telemetry contains ${secret}`,
          );
        }
      }
    } finally {
      await s.close();
      await new Promise<void>((resolve) => origin.close(() => resolve()));
    }
  },
);
