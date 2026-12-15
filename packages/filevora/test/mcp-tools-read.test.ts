import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  MCP_NEVER_EXPOSED,
  MCP_REMOVED_ARGUMENT_HINT,
  MCP_TOOL_SPECS,
  type McpToolSpec,
  UNTRUSTED_NOTE,
} from '../dist/mcp/catalog.js';
import { allowAll, callMcpTool } from '../dist/mcp/registry.js';
import type { McpRuntime } from '../dist/mcp/types.js';
import {
  assertSupportedSchema,
  validateMcpArguments,
} from '../dist/mcp/validate.js';
import {
  ASSET_TYPES,
  DESCRIPTION_STATUSES,
  PROCESSING_STATUSES,
  SORT_FIELDS,
  SORT_ORDERS,
} from '../dist/server/list-query.js';
import { JOB_RECORD_STATES } from '../dist/jobs/store.js';
import type { Files } from '../dist/server/index.js';
import { startLocalStack } from './local-stack.ts';
import {
  connectInProcess,
  firstText,
  schemaIssues,
  spawnMcpStdio,
  stackEnv,
} from './mcp-helpers.ts';
import { uploadPng } from './usage-helpers.ts';

/**
 * 1.6.0 step 03a: the `data` read tools (scope `read`) with
 * `outputSchema`, `structuredContent` projections, a fixed text summary,
 * pagination capped by `mcp.maxResults`, `authorize` with the HTTP operation,
 * and tenant isolation. Needs `REDIS_URL` (in-process `startLocalStack`).
 */

const T = { timeout: 120_000 };
// Tenant names that cannot appear by accident in any fixed message.
const TENANT_ONE = 'tenant-one-7c';
const TENANT_TWO = 'tenant-two-7c';
const PRINCIPAL = { id: 'mcp', tenantId: TENANT_ONE };

const READ_TOOLS = [
  'list_files',
  'get_file',
  'find_duplicates',
  'semantic_search_files',
  'get_usage',
  'list_jobs',
  'get_job',
  'list_events',
  'get_hls_info',
];

/** Valid arguments for every read tool (they pass input validation). */
const READ_CALLS: Record<string, Record<string, unknown>> = {
  list_files: {},
  get_file: { fileId: 'file_missing' },
  find_duplicates: { fileId: 'file_missing' },
  semantic_search_files: { query: 'dogs' },
  get_usage: {},
  list_jobs: {},
  get_job: { jobId: 'job_missing' },
  list_events: {},
  get_hls_info: { fileId: 'file_missing' },
};

const spec = (name: string): McpToolSpec =>
  MCP_TOOL_SPECS.find((item) => item.name === name)!;

type ToolResult = {
  content: unknown;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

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
    scopes: ['read'],
    authorize: allowAll,
    stderr: () => undefined,
    files,
    ...overrides,
  };
}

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

async function assertMatchesOutputSchema(
  name: string,
  result: ToolResult,
): Promise<void> {
  assert.notEqual(result.isError, true, `${name}: ${firstText(result)}`);
  assert.ok(result.structuredContent, `${name}: structuredContent`);
  const issues = await schemaIssues(
    spec(name).outputSchema!,
    result.structuredContent,
  );
  assert.deepEqual(issues, [], `${name}: ${issues.join('; ')}`);
  // The text is the fixed summary, never JSON of the result.
  assert.ok(!firstText(result).startsWith('{'), name);
}

test('catalog: the read tools mirror the service enums and are closed, annotated, and schema-complete', () => {
  const list = spec('list_files').inputSchema.properties as Record<
    string,
    { enum?: unknown[]; items?: { enum?: unknown[] } }
  >;
  assert.deepEqual(list.type?.items?.enum, [...ASSET_TYPES]);
  assert.deepEqual(list.sort?.enum, [...SORT_FIELDS]);
  assert.deepEqual(list.order?.enum, [...SORT_ORDERS]);
  assert.deepEqual(list.descriptionStatus?.enum, [...DESCRIPTION_STATUSES]);
  assert.deepEqual(
    new Set(list.status?.enum),
    new Set([...PROCESSING_STATUSES, 'completed']),
  );
  const jobState = (
    spec('list_jobs').inputSchema.properties as Record<
      string,
      { anyOf: Array<{ enum?: unknown[]; items?: { enum?: unknown[] } }> }
    >
  ).state!;
  assert.deepEqual(jobState.anyOf[0]!.enum, [...JOB_RECORD_STATES]);
  assert.deepEqual(jobState.anyOf[1]!.items!.enum, [...JOB_RECORD_STATES]);
  for (const name of READ_TOOLS) {
    const item = spec(name);
    assert.equal(item.mode, 'data', name);
    assert.equal(item.scope, 'read', name);
    assert.deepEqual(item.transports, ['stdio', 'http'], name);
    assert.ok(item.outputSchema, `${name}: outputSchema`);
    assert.deepEqual(
      item.annotations,
      {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: name === 'semantic_search_files',
      },
      name,
    );
    assert.match(item.description, /never returns file bodies, signed URLs/i);
    assert.equal(
      item.description.includes(UNTRUSTED_NOTE),
      !['get_usage', 'get_hls_info'].includes(name),
      name,
    );
    assert.equal(
      validateMcpArguments(item.inputSchema, READ_CALLS[name]),
      null,
    );
  }
  assert.ok(
    spec('semantic_search_files').description.startsWith('[Experimental]'),
  );
  assert.ok(spec('get_hls_info').description.startsWith('[Experimental]'));
  // Input caps (validator keywords maxItems / maxLength / integer bounds).
  const listSchema = spec('list_files').inputSchema;
  assert.match(
    validateMcpArguments(listSchema, {
      tags: Array.from({ length: 21 }, () => 'a'),
    })!,
    /tags must have at most 20 items/,
  );
  assert.match(
    validateMcpArguments(listSchema, { tags: ['x'.repeat(129)] })!,
    /tags\[0\] must have at most 128 characters/,
  );
  assert.match(
    validateMcpArguments(listSchema, { q: 'x'.repeat(201) })!,
    /q must have at most 200/,
  );
  assert.match(validateMcpArguments(listSchema, { limit: 1.5 })!, /integer/);
  assert.match(
    validateMcpArguments(listSchema, { limit: 101 })!,
    /at most 100/,
  );
  const jobs = spec('list_jobs').inputSchema;
  assert.equal(validateMcpArguments(jobs, { state: 'failed' }), null);
  assert.equal(validateMcpArguments(jobs, { state: ['failed', 'lost'] }), null);
  assert.match(
    validateMcpArguments(jobs, { state: 'bogus' })!,
    /state does not match any accepted form/,
  );
  assert.match(
    validateMcpArguments(jobs, { state: ['failed', 'bogus'] })!,
    /state does not match/,
  );
  // list_events.types: an array, or the 1.5.0 comma-separated string.
  const eventsSchema = spec('list_events').inputSchema;
  assert.equal(validateMcpArguments(eventsSchema, { types: 'a,b' }), null);
  assert.equal(validateMcpArguments(eventsSchema, { types: ['a', 'b'] }), null);
  assert.match(
    validateMcpArguments(eventsSchema, {
      types: Array.from({ length: 21 }, () => 'a'),
    })!,
    /types does not match any accepted form/,
  );
  assert.match(
    validateMcpArguments(eventsSchema, { types: 'x'.repeat(1301) })!,
    /types does not match any accepted form/,
  );
  assert.match(
    validateMcpArguments(eventsSchema, { types: 7 })!,
    /types does not match any accepted form/,
  );
  // maxItems / anyOf nested, at the boundary, and without echoing values.
  const nested = {
    type: 'object',
    properties: {
      outer: {
        type: 'object',
        properties: {
          list: {
            type: 'array',
            maxItems: 2,
            items: {
              anyOf: [
                { type: 'integer', minimum: 0 },
                { type: 'string', maxLength: 3 },
              ],
            },
          },
        },
        additionalProperties: false,
      },
    },
    additionalProperties: false,
  } as const;
  assert.equal(
    validateMcpArguments(nested, { outer: { list: [1, 'abc'] } }),
    null,
  );
  assert.equal(
    validateMcpArguments(nested, { outer: { list: [1, 2, 3] } }),
    'outer.list must have at most 2 items.',
  );
  const anyOfMessage = validateMcpArguments(nested, {
    outer: { list: ['secret-value-x'] },
  })!;
  assert.equal(anyOfMessage, 'outer.list[0] does not match any accepted form.');
  assert.ok(!anyOfMessage.includes('secret-value-x'));
  assert.match(
    validateMcpArguments(nested, { outer: { list: [-1] } })!,
    /outer\.list\[0\] does not match any accepted form/,
  );
  // The new validator keywords refuse malformed schemas at registration.
  assert.throws(
    () => assertSupportedSchema({ type: 'array', maxItems: -1 }),
    /maxItems must be a non-negative integer/,
  );
  assert.throws(
    () => assertSupportedSchema({ anyOf: [] }),
    /anyOf must be a non-empty array/,
  );
  assert.throws(
    () => assertSupportedSchema({ anyOf: [{ type: 'string', pattern: 'x' }] }),
    /anyOf\[0\] uses the unsupported keyword pattern/,
  );
  // An identity name nested in an anyOf branch is still refused.
  assert.match(
    validateMcpArguments(
      {
        type: 'object',
        properties: { a: { anyOf: [{ type: 'object' }, { type: 'string' }] } },
        additionalProperties: false,
      },
      { a: { tenantId: 'x' } },
    )!,
    /does not match any accepted form/,
  );
  // Never-exposed names and operations stay out of the read set.
  for (const name of READ_TOOLS) {
    assert.ok(!MCP_NEVER_EXPOSED.tools.includes(name), name);
    assert.ok(
      !MCP_NEVER_EXPOSED.operations.includes(spec(name).operation!),
      name,
    );
  }
});

test(
  'in process: listing, happy paths against outputSchema, error paths',
  T,
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-mcp-read-'));
    const stack = await startLocalStack(dir, {
      webhooks: {
        url: 'http://127.0.0.1:9/hooks',
        secret: 'whsec_read_tools_test',
        allowLoopback: true,
      },
    });
    const ctx = { principal: PRINCIPAL };
    const mcp = await connectInProcess(runtimeFor(stack.files));
    try {
      const note = await stack.files.createTextFile(
        {
          text: 'A plain note body.',
          name: 'note.txt',
          attrs: { team: 'docs' },
        },
        ctx,
      );
      const png = await uploadPng(stack.files, PRINCIPAL, {
        filename: 'a.png',
      });

      // 1. Listing: the read tools (catalog order), no write or delivery tool.
      const { tools } = await mcp.client.listTools();
      const data = tools.filter((tool) => spec(tool.name)?.mode === 'data');
      assert.deepEqual(
        data.map((tool) => tool.name),
        READ_TOOLS,
      );
      for (const tool of data) {
        const item = spec(tool.name);
        assert.deepEqual(
          tool.annotations,
          { title: item.title, ...item.annotations },
          tool.name,
        );
        assert.deepEqual(tool.outputSchema, item.outputSchema, tool.name);
        assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
      }

      const call = async (
        name: string,
        args: Record<string, unknown>,
      ): Promise<ToolResult> =>
        (await mcp.client.callTool({ name, arguments: args })) as ToolResult;

      // 2. Happy paths: the SDK validated structuredContent server-side; the
      // test validates it again with the same validator.
      const listed = await call('list_files', {
        sort: 'created',
        order: 'asc',
      });
      await assertMatchesOutputSchema('list_files', listed);
      const items = listed.structuredContent!.items as Array<{
        id: string;
        name: string;
        kind: string;
        isText: boolean;
      }>;
      assert.deepEqual(
        items.map((item) => [item.id, item.name, item.kind, item.isText]),
        [
          [note.id, 'note.txt', 'text', true],
          [png.id, 'a.png', 'image', false],
        ],
      );
      assert.deepEqual(listed.structuredContent!.meta, {
        limit: 20,
        untrustedContent: true,
      });
      assert.equal(listed.structuredContent!.nextCursor, null);
      assert.equal(
        (listed.structuredContent!.query as { sort: string }).sort,
        'created',
      );
      assert.equal(
        firstText(listed),
        `Listed 2 files. The results are in structuredContent. ${UNTRUSTED_NOTE}`,
      );
      // Never the body, metadata, info, or URLs.
      const listedJson = JSON.stringify(listed);
      for (const forbidden of [
        'A plain note body',
        'textContent',
        'metadata',
        '"info"',
        'http',
        'objectKey',
      ]) {
        assert.ok(!listedJson.includes(forbidden), forbidden);
      }

      const got = await call('get_file', { fileId: note.id });
      await assertMatchesOutputSchema('get_file', got);
      const file = got.structuredContent!.file as Record<string, unknown>;
      assert.equal(file.id, note.id);
      assert.deepEqual(file.attrs, { team: 'docs' });
      assert.equal(file.textBytes, Buffer.byteLength('A plain note body.'));
      assert.equal(file.ownerId, PRINCIPAL.id);
      assert.ok(!JSON.stringify(got).includes('A plain note body'));
      assert.equal(
        firstText(got),
        `Returned 1 file. The results are in structuredContent. ${UNTRUSTED_NOTE}`,
      );
      const image = await call('get_file', { fileId: png.id });
      await assertMatchesOutputSchema('get_file', image);
      const versions = (
        image.structuredContent!.file as { versions: unknown[] }
      ).versions;
      assert.ok(Array.isArray(versions));
      assert.ok(!JSON.stringify(image).includes('http'));

      const usage = await call('get_usage', { fresh: true });
      await assertMatchesOutputSchema('get_usage', usage);
      assert.equal(usage.structuredContent!.tenantId, TENANT_ONE);
      assert.equal(
        firstText(usage),
        'Returned 1 usage report. The results are in structuredContent.',
      );

      const jobs = await call('list_jobs', {});
      await assertMatchesOutputSchema('list_jobs', jobs);
      const jobList = jobs.structuredContent!.items as Array<
        Record<string, unknown>
      >;
      assert.ok(jobList.length >= 1);
      for (const job of jobList) {
        assert.ok(!('result' in job) && !('payload' in job), 'no payloads');
      }
      const filtered = await call('list_jobs', {
        fileId: png.id,
        state: ['succeeded', 'failed', 'queued', 'running'],
      });
      await assertMatchesOutputSchema('list_jobs', filtered);
      const jobId = jobList[0]!.id as string;
      const job = await call('get_job', { jobId });
      await assertMatchesOutputSchema('get_job', job);
      assert.equal((job.structuredContent!.job as { id: string }).id, jobId);

      const events = await call('list_events', { fileId: png.id });
      await assertMatchesOutputSchema('list_events', events);
      const eventList = events.structuredContent!.events as Array<{
        type: string;
        fileId: string;
        payload: Record<string, unknown>;
      }>;
      assert.ok(eventList.length >= 1);
      assert.ok(eventList.every((event) => event.fileId === png.id));
      assert.ok(!JSON.stringify(events).includes('http'));
      const types = await call('list_events', { types: [eventList[0]!.type] });
      await assertMatchesOutputSchema('list_events', types);

      // 3. One error path per tool (codes unchanged from the service).
      const expectError = async (
        name: string,
        args: Record<string, unknown>,
        pattern: RegExp,
      ) => {
        const result = await call(name, args);
        assert.equal(result.isError, true, `${name}: ${firstText(result)}`);
        assert.match(firstText(result), pattern, name);
      };
      await expectError(
        'get_file',
        { fileId: 'file_missing' },
        /^FILE_NOT_FOUND:/,
      );
      await expectError(
        'list_files',
        { sort: 'bogus' },
        /^Input validation error: .*sort must be one of/,
      );
      await expectError(
        'list_files',
        { q: 'x' },
        /^DESCRIPTION_NOT_CONFIGURED:/,
      );
      await expectError(
        'list_files',
        { cursor: 'garbage' },
        /^LIST_QUERY_INVALID:/,
      );
      await expectError('get_job', { jobId: 'job_missing' }, /NOT_FOUND:/);
      await expectError(
        'list_jobs',
        { state: 'bogus' },
        /^Input validation error: .*state does not match/,
      );
      await expectError(
        'list_events',
        { after: 'garbage' },
        /^(LIST_QUERY_INVALID|EVENTS_CURSOR_EXPIRED):/,
      );
      await expectError('get_hls_info', { fileId: png.id }, /^NOT_FOUND:/);
      await expectError(
        'semantic_search_files',
        { query: 'dogs' },
        /^DESCRIPTION_NOT_CONFIGURED:/,
      );
      await expectError(
        'get_usage',
        { ownerId: '' },
        /^Input validation error: .*ownerId must have at least 1/,
      );
    } finally {
      await mcp.close();
      await stack.files.close();
      await stack.closeEmulator();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'pagination: every page is capped at mcp.maxResults and the cursors walk the whole set',
  T,
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-mcp-pages-'));
    const stack = await startLocalStack(dir, {
      mcp: { maxResults: 3 },
      webhooks: {
        url: 'http://127.0.0.1:9/hooks',
        secret: 'whsec_read_pages_test',
        allowLoopback: true,
      },
    });
    const ctx = { principal: PRINCIPAL };
    const mcp = await connectInProcess(runtimeFor(stack.files));
    try {
      for (let index = 0; index < 7; index += 1) {
        await uploadPng(stack.files, PRINCIPAL, { filename: `p${index}.png` });
      }
      const walk = async (
        name: string,
        key: 'items' | 'events',
        cursorArg: 'cursor' | 'after',
      ): Promise<string[]> => {
        const ids: string[] = [];
        let cursor: string | null = null;
        for (let page = 0; page < 40; page += 1) {
          const result = (await mcp.client.callTool({
            name,
            arguments: {
              limit: 50,
              ...(cursor ? { [cursorArg]: cursor } : {}),
            },
          })) as ToolResult;
          await assertMatchesOutputSchema(name, result);
          const content = result.structuredContent!;
          assert.equal((content.meta as { limit: number }).limit, 3, name);
          const entries = content[key] as Array<{ id: string }>;
          assert.ok(entries.length <= 3, `${name}: ${entries.length}`);
          ids.push(...entries.map((entry) => entry.id));
          cursor = content.nextCursor as string | null;
          assert.equal(
            firstText(result).includes('More are available'),
            cursor !== null,
            name,
          );
          if (cursor === null) return ids;
          assert.equal(
            entries.length,
            3,
            `${name}: a full page before a cursor`,
          );
        }
        throw new Error(`${name}: the cursors never ended`);
      };
      const fileIds = await walk('list_files', 'items', 'cursor');
      assert.equal(fileIds.length, 7);
      assert.equal(new Set(fileIds).size, 7);
      const firstPage = (await mcp.client.callTool({
        name: 'list_files',
        arguments: { limit: 50 },
      })) as ToolResult;
      assert.equal((firstPage.structuredContent!.items as unknown[]).length, 3);
      assert.equal(typeof firstPage.structuredContent!.nextCursor, 'string');

      const jobIds = await walk('list_jobs', 'items', 'cursor');
      const serviceJobs = await stack.files.listJobs(ctx, { limit: 200 });
      assert.ok(jobIds.length >= 7);
      assert.equal(new Set(jobIds).size, jobIds.length);
      assert.deepEqual(
        new Set(jobIds),
        new Set(serviceJobs.items.map((item) => item.id)),
      );

      const eventIds = await walk('list_events', 'events', 'after');
      const serviceEvents = await stack.files.listEvents(ctx, { limit: 200 });
      assert.ok(eventIds.length >= 7);
      assert.equal(new Set(eventIds).size, eventIds.length);
      assert.deepEqual(
        eventIds,
        serviceEvents.events.map((event) => event.id),
      );

      // A smaller requested limit is kept.
      const one = (await mcp.client.callTool({
        name: 'list_jobs',
        arguments: { limit: 1 },
      })) as ToolResult;
      assert.equal((one.structuredContent!.meta as { limit: number }).limit, 1);
      assert.equal((one.structuredContent!.items as unknown[]).length, 1);
    } finally {
      await mcp.close();
      await stack.files.close();
      await stack.closeEmulator();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'tenant isolation: a tenant-one server never sees tenant-two files, jobs, or events',
  T,
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-mcp-isolation-'));
    const stack = await startLocalStack(dir, {
      webhooks: {
        url: 'http://127.0.0.1:9/hooks',
        secret: 'whsec_read_isolation_test',
        allowLoopback: true,
      },
    });
    const other = { id: 'mcp', tenantId: TENANT_TWO };
    const mcp = await connectInProcess(runtimeFor(stack.files));
    try {
      const mine = await uploadPng(stack.files, PRINCIPAL, {
        filename: 'mine.png',
      });
      const theirs = await uploadPng(stack.files, other, {
        filename: 'theirs.png',
      });
      const theirNote = await stack.files.createTextFile(
        { text: 'other tenant', name: 'theirs.txt' },
        { principal: other },
      );
      const theirJobs = await stack.files.listJobs({ principal: other }, {});
      assert.ok(theirJobs.items.length >= 1);
      const call = async (name: string, args: Record<string, unknown>) =>
        (await mcp.client.callTool({ name, arguments: args })) as ToolResult;

      const listed = await call('list_files', { trashed: 'include' });
      const ids = (
        listed.structuredContent!.items as Array<{ id: string }>
      ).map((item) => item.id);
      assert.deepEqual(ids, [mine.id]);
      for (const fileId of [theirs.id, theirNote.id]) {
        const got = await call('get_file', { fileId, includeTrashed: true });
        assert.equal(got.isError, true);
        assert.match(firstText(got), /^FILE_NOT_FOUND:/);
        const hls = await call('get_hls_info', { fileId });
        assert.match(firstText(hls), /^FILE_NOT_FOUND:/);
      }
      const job = await call('get_job', { jobId: theirJobs.items[0]!.id });
      assert.equal(job.isError, true);
      assert.match(firstText(job), /NOT_FOUND:/);
      const jobs = await call('list_jobs', {});
      for (const item of jobs.structuredContent!.items as Array<{
        fileId: string;
        tenantId: string;
      }>) {
        assert.equal(item.fileId, mine.id);
        assert.equal(item.tenantId, TENANT_ONE);
      }
      assert.deepEqual(
        (await call('list_jobs', { fileId: theirs.id })).structuredContent!
          .items,
        [],
      );
      const events = await call('list_events', {});
      const eventList = events.structuredContent!.events as Array<{
        fileId: string;
        tenantId: string;
      }>;
      assert.ok(eventList.length >= 1);
      for (const item of eventList) {
        assert.equal(item.fileId, mine.id);
        assert.equal(item.tenantId, TENANT_ONE);
      }
      assert.deepEqual(
        (await call('list_events', { fileId: theirs.id })).structuredContent!
          .events,
        [],
      );
      const usage = await call('get_usage', {});
      assert.equal(usage.structuredContent!.tenantId, TENANT_ONE);
      assert.ok(
        !JSON.stringify([listed, jobs, events, usage]).includes(TENANT_TWO),
      );

      // Cursors are positions, not grants: a tenant-one cursor replayed on a
      // tenant-two server only ever pages through tenant-two rows.
      const second = await uploadPng(stack.files, PRINCIPAL, {
        filename: 'mine-2.png',
      });
      const oneFiles = await call('list_files', { limit: 1 });
      const oneEvents = await call('list_events', { limit: 1 });
      const oneJobs = await call('list_jobs', { limit: 1 });
      const fileCursor = oneFiles.structuredContent!.nextCursor as string;
      const eventCursor = oneEvents.structuredContent!.nextCursor as string;
      const jobCursor = oneJobs.structuredContent!.nextCursor as string;
      assert.equal(typeof fileCursor, 'string');
      assert.equal(typeof eventCursor, 'string');
      assert.equal(typeof jobCursor, 'string');
      const twoServer = await connectInProcess(
        runtimeFor(stack.files, {
          identity: { principal: other, source: 'stdio-config' },
        }),
      );
      try {
        const callTwo = async (name: string, args: Record<string, unknown>) =>
          (await twoServer.client.callTool({
            name,
            arguments: args,
          })) as ToolResult;
        const replayed = [
          await callTwo('list_files', { cursor: fileCursor }),
          await callTwo('list_files', {
            cursor: fileCursor,
            trashed: 'include',
          }),
          await callTwo('list_events', { after: eventCursor }),
          await callTwo('list_jobs', { cursor: jobCursor }),
        ];
        const raw = JSON.stringify(replayed);
        for (const id of [mine.id, second.id]) {
          assert.ok(!raw.includes(id), `tenant-one id ${id} leaked`);
        }
        assert.ok(!raw.includes(TENANT_ONE));
        for (const result of replayed) {
          if (result.isError) continue; // a position the other tenant cannot use
          const content = result.structuredContent!;
          const rows = (content.items ?? content.events) as Array<{
            id: string;
            tenantId?: string;
          }>;
          for (const row of rows) {
            if (row.tenantId !== undefined)
              assert.equal(row.tenantId, TENANT_TWO);
          }
        }
      } finally {
        await twoServer.close();
      }
    } finally {
      await mcp.close();
      await stack.files.close();
      await stack.closeEmulator();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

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
