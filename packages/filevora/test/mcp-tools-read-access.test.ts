import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { MCP_REMOVED_ARGUMENT_HINT } from '../dist/mcp/catalog.js';
import { callMcpTool } from '../dist/mcp/registry.js';
import { validateMcpArguments } from '../dist/mcp/validate.js';
import type { Files } from '../dist/server/index.js';
import { startLocalStack } from './local-stack.ts';
import {
  connectInProcess,
  firstText,
  spawnMcpStdio,
  stackEnv,
} from './mcp-helpers.ts';
import {
  assertMatchesOutputSchema,
  PRINCIPAL,
  READ_CALLS,
  READ_TOOLS,
  runtimeFor,
  spec,
  T,
  TENANT_ONE,
  TENANT_TWO,
  type ToolResult,
} from './mcp-tools-read-helpers.ts';

/** A `files` stand-in whose every method fails the test when called. */
function untouchableFiles(): Files {
  return new Proxy(
    {},
    {
      get(_target, key) {
        if (key === 'then') return undefined;
        return () => {
          throw new Error(`service method ${String(key)} was called`);
        };
      },
    },
  ) as Files;
}

test('over the wire: seeded URLs, storage keys, and secrets in jobs and events never reach the client', async () => {
  const storageKey = '0123456789abcdef0123456789abcdef/file_x_original.png';
  const presigned =
    'https://bucket.s3.example/k?X-Amz-Signature=sig-77-leak&X-Amz-Credential=cred-77';
  const leakyJob = {
    id: 'job_leaky',
    fileId: 'file_x',
    tenantId: TENANT_ONE,
    type: 'import',
    state: 'failed',
    attempts: 1,
    maxAttempts: 3,
    errorCode: 'STORAGE_UNAVAILABLE',
    errorMessage: `fetch ${presigned} then put ${storageKey}`,
    retryOf: null,
    requestedBy: 'mcp',
    queuedAt: '2026-01-01T00:00:00.000Z',
    startedAt: null,
    finishedAt: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
    // Fields a service record might carry that the projection never copies.
    payload: {
      webhook: { url: 'https://hook.example/p', secret: 'whsec-77-leak' },
    },
    result: { url: presigned },
    webhookSecret: 'whsec-78-leak',
  };
  const seen: Array<Record<string, unknown>> = [];
  const files = {
    config: undefined,
    listJobs: async () => ({ items: [leakyJob], nextCursor: null }),
    getJob: async () => leakyJob,
    listEvents: async (_ctx: unknown, filter: Record<string, unknown>) => {
      seen.push(filter);
      return {
        events: [
          {
            id: 'evt_leaky',
            tenantId: TENANT_ONE,
            fileId: 'file_x',
            type: 'job.failed',
            schemaVersion: 1,
            actor: 'system',
            createdAt: '2026-01-01T00:00:00.000Z',
            payload: {
              jobId: 'job_leaky',
              errorMessage: `GET ${presigned} for ${storageKey}`,
              downloadURL: 'https://cdn.example/d-77-leak',
              Signed_Url: 'https://cdn.example/s-77-leak',
              AccessToken: 'tok-77-leak',
              versions: { thumb: { url: presigned, URL: presigned, bytes: 1 } },
              list: [{ signedUrl: presigned }, `see ${presigned}`],
            },
          },
        ],
        nextCursor: null,
      };
    },
  } as unknown as Files;
  const mcp = await connectInProcess(runtimeFor(files, { config: null }));
  try {
    const results: ToolResult[] = [];
    for (const [name, args] of [
      ['list_jobs', {}],
      ['get_job', { jobId: 'job_leaky' }],
      ['list_events', { types: 'file.ready, job.failed,,' }],
      ['list_events', { types: ['job.failed'] }],
    ] as const) {
      const result = (await mcp.client.callTool({
        name,
        arguments: args,
      })) as ToolResult;
      // The SDK validated structuredContent against the (closed) output
      // schema server-side; validate again here.
      await assertMatchesOutputSchema(name, result);
      results.push(result);
    }
    const raw = JSON.stringify(results);
    for (const forbidden of [
      'https://',
      'X-Amz',
      'sig-77-leak',
      'cred-77',
      '0123456789abcdef0123456789abcdef',
      '77-leak',
      'whsec',
      'webhookSecret',
      '"payload":{"webhook',
      '"result"',
    ]) {
      assert.ok(!raw.includes(forbidden), `${forbidden}: ${raw}`);
    }
    const job = results[1]!.structuredContent!.job as Record<string, unknown>;
    assert.equal(
      job.errorMessage,
      'fetch [url removed] then put [storage key removed]',
    );
    // The 1.5.0 comma-separated `types` string still works.
    assert.deepEqual(seen[0]!.types, ['file.ready', 'job.failed']);
    assert.deepEqual(seen[1]!.types, ['job.failed']);
    const tooMany = (await mcp.client.callTool({
      name: 'list_events',
      arguments: {
        types: Array.from({ length: 21 }, (_, index) => `t${index}`).join(','),
      },
    })) as ToolResult;
    assert.equal(tooMany.isError, true);
    assert.match(firstText(tooMany), /^LIST_QUERY_INVALID: /);
    assert.equal(seen.length, 2, 'no service call for a refused types string');
  } finally {
    await mcp.close();
  }
});

test('removed arguments are refused on every read tool before any service call', async () => {
  const files = untouchableFiles();
  const runtime = runtimeFor(files, { config: null });
  for (const name of READ_TOOLS) {
    for (const extra of [
      { tenantId: TENANT_ONE },
      { tenantId: TENANT_TWO },
      { env: {} },
      { env: { FILEVORA_DATABASE_URL: 'sqlite://elsewhere.sqlite' } },
      ...(name === 'get_usage' ? [] : [{ ownerId: 'owner-value-7c' }]),
    ]) {
      const result = await callMcpTool(
        name,
        { ...READ_CALLS[name], ...extra },
        { runtime, signal: new AbortController().signal },
      );
      assert.equal(result.isError, true, `${name} ${JSON.stringify(extra)}`);
      const text = firstText(result);
      const property = Object.keys(extra)[0]!;
      assert.ok(text.includes(`${property} is not accepted.`), text);
      assert.ok(text.includes(MCP_REMOVED_ARGUMENT_HINT), text);
      for (const value of [
        TENANT_ONE,
        TENANT_TWO,
        'owner-value-7c',
        'elsewhere',
      ])
        assert.ok(!JSON.stringify(result).includes(value), `${name}: ${text}`);
    }
  }
  // ownerId is the get_usage filter (validated, then authorized).
  assert.equal(
    validateMcpArguments(spec('get_usage').inputSchema, { ownerId: 'o1' }),
    null,
  );
});

test('no identity: every read tool answers MCP_IDENTITY_REQUIRED without a service call', async () => {
  const runtime = runtimeFor(untouchableFiles(), {
    config: null,
    identity: null,
  });
  for (const name of READ_TOOLS) {
    const result = await callMcpTool(name, READ_CALLS[name]!, {
      runtime,
      signal: new AbortController().signal,
    });
    assert.equal(result.isError, true, name);
    assert.match(firstText(result), /^MCP_IDENTITY_REQUIRED: /, name);
    assert.equal(
      (result.structuredContent as { error: { code: string } }).error.code,
      'MCP_IDENTITY_REQUIRED',
    );
  }
});

test('authorize: each read tool asks its HTTP operation; a deny is FORBIDDEN with no service call', async () => {
  const asked: Array<{ tool: string; operation: string }> = [];
  const recording = runtimeFor(untouchableFiles(), {
    config: null,
    authorize: (input) => {
      asked.push({ tool: input.tool, operation: input.operation });
      return true;
    },
  });
  const signal = new AbortController().signal;
  for (const name of READ_TOOLS) {
    asked.length = 0;
    await callMcpTool(name, READ_CALLS[name]!, { runtime: recording, signal });
    assert.deepEqual(asked, [{ tool: name, operation: spec(name).operation }]);
  }
  asked.length = 0;
  await callMcpTool(
    'get_usage',
    { ownerId: 'someone-else' },
    { runtime: recording, signal },
  );
  assert.deepEqual(
    asked.map((item) => item.operation),
    ['usage.read', 'usage.read.owner'],
  );
  const denied = runtimeFor(untouchableFiles(), {
    config: null,
    authorize: () => false,
  });
  for (const name of READ_TOOLS) {
    const result = await callMcpTool(name, READ_CALLS[name]!, {
      runtime: denied,
      signal,
    });
    assert.equal(result.isError, true, name);
    assert.match(firstText(result), /^FORBIDDEN: /, name);
  }
});

test(
  'stdio end to end: --tenant serves the read tools with capped pages',
  T,
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-mcp-read-stdio-'));
    const stack = await startLocalStack(dir);
    let ids: string[];
    try {
      const notes = [];
      for (let index = 0; index < 3; index += 1) {
        notes.push(
          await stack.files.createTextFile(
            { text: `note ${index}`, name: `n${index}.txt` },
            { principal: PRINCIPAL },
          ),
        );
      }
      await stack.files.createTextFile(
        { text: 'hidden', name: 'other.txt' },
        { principal: { id: 'mcp', tenantId: TENANT_TWO } },
      );
      ids = notes.map((note) => note.id);
    } finally {
      await stack.files.close();
    }
    const mcp = await spawnMcpStdio({
      args: ['--tenant', TENANT_ONE],
      env: stackEnv(dir, stack.emulatorUrl, { FILEVORA_MCP_MAX_RESULTS: '2' }),
    });
    try {
      const { tools } = await mcp.client.listTools();
      assert.deepEqual(
        tools
          .filter((tool) => spec(tool.name)?.mode === 'data')
          .map((tool) => tool.name),
        READ_TOOLS,
      );
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = (await mcp.client.callTool({
          name: 'list_files',
          arguments: { limit: 100, ...(cursor ? { cursor } : {}) },
        })) as ToolResult;
        await assertMatchesOutputSchema('list_files', page);
        assert.equal(
          (page.structuredContent!.meta as { limit: number }).limit,
          2,
        );
        seen.push(
          ...(page.structuredContent!.items as Array<{ id: string }>).map(
            (item) => item.id,
          ),
        );
        cursor =
          (page.structuredContent!.nextCursor as string | null) ?? undefined;
      } while (cursor);
      assert.deepEqual(new Set(seen), new Set(ids));
      const got = (await mcp.client.callTool({
        name: 'get_file',
        arguments: { fileId: ids[0] },
      })) as ToolResult;
      await assertMatchesOutputSchema('get_file', got);
      assert.ok(!mcp.stderr().includes(TENANT_ONE), mcp.stderr());
    } finally {
      await mcp.close();
      await stack.closeEmulator();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
