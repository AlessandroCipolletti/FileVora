import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fail } from '../dist/errors/error.js';
import { createFilesMcpHandler } from '../dist/mcp/index.js';
import {
  createMemoryLimiter,
  limitKeyHash,
  type McpLimitKey,
  resolveMcpLimits,
} from '../dist/mcp/limits.js';
import { allowAll, callMcpTool } from '../dist/mcp/registry.js';
import { handleMcpMessage } from '../dist/mcp/stdio.js';
import type { McpRuntime } from '../dist/mcp/types.js';
import type { Files } from '../dist/server/index.js';
import { startLocalStack } from './local-stack.ts';
import {
  connectHttpHandler,
  firstText,
  serverEnv,
  spawnMcpStdio,
} from './mcp-helpers.ts';

/**
 * 1.6.0 step 06 (D16): in-process limits (stdio), the registry wiring
 * (budget before `authorize`, concurrency slots for long operations, release
 * on every path), the stdio end-to-end budget, and `maxResults` clamping on
 * every list path over HTTP. The Redis-shared HTTP limiter is covered by
 * `mcp-limits-redis.test.ts`.
 */

const T = { timeout: 120_000 };
const hasRedis = Boolean(process.env.REDIS_URL);

function key(): McpLimitKey {
  return { tenantId: `t-${randomUUID()}`, principalId: `p-${randomUUID()}` };
}

type ToolResult = {
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

function errorOf(result: ToolResult) {
  return (
    result.structuredContent as
      | {
          error?: {
            code: string;
            retryable: boolean;
            details?: { limit: string; retryAfterSeconds: number };
          };
        }
      | undefined
  )?.error;
}

test('memory limiter: sliding minute, concurrency slots, idempotent release, isolated keys', async () => {
  let now = 1_000_000;
  const limiter = createMemoryLimiter(
    resolveMcpLimits({ rateLimitPerMinute: 3, maxConcurrentOperations: 1 }),
    () => now,
  );
  try {
    const a = key();
    const b = key();
    for (let i = 0; i < 3; i += 1) {
      assert.deepEqual(await limiter.take(a), { allowed: true });
      now += 1_000;
    }
    const denied = await limiter.take(a);
    assert.equal(denied.allowed, false);
    assert.ok(!denied.allowed && denied.limit === 'rate');
    // The oldest call (3 s ago) leaves the window in 57 s.
    assert.ok(!denied.allowed && denied.retryAfterSeconds === 57);
    // Another key has its own budget.
    assert.equal((await limiter.take(b)).allowed, true);
    // Denied calls do not use budget: one minute after the first call, one fits again.
    now += 57_000;
    assert.equal((await limiter.take(a)).allowed, true);
    assert.equal((await limiter.take(a)).allowed, false);
    now += 60_000;
    assert.equal((await limiter.take(a)).allowed, true);

    const first = await limiter.acquire(a);
    assert.equal(first.allowed, true);
    const second = await limiter.acquire(a);
    assert.deepEqual(second, {
      allowed: false,
      limit: 'concurrency',
      retryAfterSeconds: 1,
    });
    assert.equal((await limiter.acquire(b)).allowed, true);
    await first.lease!.release();
    await first.lease!.release();
    const third = await limiter.acquire(a);
    assert.equal(third.allowed, true);
    // A double release never frees a slot it does not hold.
    const fourth = await limiter.acquire(a);
    assert.equal(fourth.allowed, false);
    await third.lease!.release();
  } finally {
    await limiter.close();
  }
});

test('limit keys and resolution: hashed identity, validated overrides', () => {
  const hash = limitKeyHash({ tenantId: 'acme', principalId: 'alice' });
  assert.match(hash, /^[0-9a-f]{32}$/);
  assert.notEqual(
    hash,
    limitKeyHash({ tenantId: 'acm', principalId: 'ealice' }),
    'the separator keeps tenant and principal apart',
  );
  assert.deepEqual(resolveMcpLimits(null), {
    rateLimitPerMinute: 120,
    maxConcurrentOperations: 2,
    maxResults: 50,
    onRedisError: 'allow',
  });
  assert.deepEqual(
    resolveMcpLimits(
      {
        rateLimitPerMinute: 10,
        maxConcurrentOperations: 3,
        maxResults: 7,
        limitsOnRedisError: 'deny',
      } as never,
      { maxResults: 4 },
    ),
    {
      rateLimitPerMinute: 10,
      maxConcurrentOperations: 3,
      maxResults: 4,
      onRedisError: 'deny',
    },
  );
  for (const bad of [
    { rateLimitPerMinute: 0 },
    { rateLimitPerMinute: 1.5 },
    { maxConcurrentOperations: 21 },
    { maxResults: 101 },
    { onRedisError: 'maybe' },
  ]) {
    assert.throws(
      () =>
        resolveMcpLimits(null, bad as never, 'createFilesMcpHandler limits'),
      (error: Error & { code?: string }) =>
        error.code === 'INVALID_CONFIG' &&
        error.message.startsWith('createFilesMcpHandler limits.') &&
        !error.message.includes('maybe'),
    );
  }
});

/** A stdio-like runtime around a fake service whose `reprocessFile` waits for `gate`. */
function fakeRuntime(limits: Parameters<typeof resolveMcpLimits>[1]) {
  let open: () => void = () => {};
  const gate = new Promise<void>((resolve) => (open = resolve));
  const seen = { reprocess: 0, authorize: 0, list: 0 };
  const files = {
    config: undefined,
    async reprocessFile() {
      seen.reprocess += 1;
      await gate;
      throw fail('FILE_NOT_FOUND');
    },
    async list() {
      seen.list += 1;
      return { items: [], nextCursor: null };
    },
  };
  const resolved = resolveMcpLimits(null, limits);
  const runtime: McpRuntime = {
    transport: 'stdio',
    config: null,
    options: {},
    env: {},
    identity: {
      principal: { id: 'p', tenantId: `t-${randomUUID()}` },
      source: 'stdio-config',
    },
    scopes: ['read', 'write'],
    authorize: () => {
      seen.authorize += 1;
      return allowAll();
    },
    files: files as unknown as Files,
    limits: resolved,
    limiter: createMemoryLimiter(resolved),
    stderr: () => {},
  };
  return { runtime, open: () => open(), seen };
}

async function call(
  runtime: McpRuntime,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const reply = await handleMcpMessage(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    },
    { runtime },
  );
  return (reply as { result: ToolResult }).result;
}

test('registry: long operations hold a slot until they end, on every path', async () => {
  const { runtime, open, seen } = fakeRuntime({ maxConcurrentOperations: 1 });
  try {
    const running = call(runtime, 'reprocess_file', { fileId: 'f1' });
    // Wait until the first call is inside the service.
    for (let i = 0; i < 100 && seen.reprocess === 0; i += 1)
      await new Promise((resolve) => setImmediate(resolve));
    assert.equal(seen.reprocess, 1);
    const refused = await call(runtime, 'reprocess_file', { fileId: 'f2' });
    assert.equal(refused.isError, true);
    assert.match(firstText(refused), /^RATE_LIMITED: /);
    assert.deepEqual(errorOf(refused)?.details, {
      limit: 'concurrency',
      retryAfterSeconds: 1,
    });
    assert.equal(errorOf(refused)?.retryable, true);
    assert.equal(
      seen.reprocess,
      1,
      'the refused call never reached the service',
    );
    // A short (not long) tool is not limited by the slot.
    const list = await call(runtime, 'list_files', {});
    assert.notEqual(list.isError, true, firstText(list));
    open();
    const ended = await running;
    // The first call failed in the service: its slot is released anyway.
    assert.match(firstText(ended), /^FILE_NOT_FOUND: /);
    const next = await call(runtime, 'reprocess_file', { fileId: 'f3' });
    assert.match(firstText(next), /^FILE_NOT_FOUND: /);
    assert.equal(seen.reprocess, 2);
  } finally {
    open();
    await runtime.limiter?.close();
  }
});

test('registry: a cancelled long operation releases its slot', async () => {
  const resolved = resolveMcpLimits(null, { maxConcurrentOperations: 1 });
  const limiter = createMemoryLimiter(resolved);
  let watching = 0;
  const files = {
    config: undefined,
    async reprocessFile() {
      return { id: 'job_1' };
    },
    // Follows progress until the call's signal aborts (a client cancel or an
    // HTTP disconnect).
    async *watchProgress(
      _id: string,
      _request: unknown,
      options: { signal: AbortSignal },
    ) {
      watching += 1;
      await new Promise((resolve) =>
        options.signal.addEventListener('abort', resolve, { once: true }),
      );
      yield* [];
    },
  };
  const principal = { id: 'p', tenantId: `t-${randomUUID()}` };
  const runtime: McpRuntime = {
    transport: 'http',
    config: null,
    options: {},
    env: {},
    identity: { principal, source: 'http-authenticate' } as never,
    scopes: ['read', 'write'],
    authorize: allowAll,
    files: files as unknown as Files,
    limits: resolved,
    limiter,
    stderr: () => {},
  };
  const controller = new AbortController();
  try {
    const running = callMcpTool(
      'reprocess_file',
      { fileId: 'f1', wait: true },
      { runtime, signal: controller.signal },
    );
    for (let i = 0; i < 100 && watching === 0; i += 1)
      await new Promise((resolve) => setImmediate(resolve));
    assert.equal(watching, 1);
    const key = { tenantId: principal.tenantId, principalId: principal.id };
    assert.equal((await limiter.acquire(key)).allowed, false, 'slot held');
    controller.abort();
    const ended = await running;
    assert.match(firstText(ended as ToolResult), /^CANCELLED: /);
    const after = await limiter.acquire(key);
    assert.equal(after.allowed, true, 'the cancelled call released its slot');
    await after.lease!.release();
  } finally {
    controller.abort();
    await limiter.close();
  }
});

test('registry: the per-minute budget is checked before authorize and counts diagnostics and resources', async () => {
  const { runtime, seen } = fakeRuntime({ rateLimitPerMinute: 3 });
  try {
    assert.notEqual((await call(runtime, 'list_files', {})).isError, true);
    assert.notEqual(
      (await call(runtime, 'manifest_lookup', { section: 'version' })).isError,
      true,
    );
    const read = await handleMcpMessage(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'resources/read',
        params: { uri: 'filevora://manifest' },
      },
      { runtime },
    );
    assert.ok(read && 'result' in read);
    assert.equal(seen.authorize, 1);
    const over = await call(runtime, 'list_files', {});
    assert.match(firstText(over), /^RATE_LIMITED: /);
    assert.equal(errorOf(over)?.details?.limit, 'rate');
    assert.ok((errorOf(over)?.details?.retryAfterSeconds ?? 0) >= 1);
    assert.equal(seen.authorize, 1, 'authorize is not called over the budget');
    assert.equal(seen.list, 1);
    const resource = (await handleMcpMessage(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'resources/read',
        params: { uri: 'filevora://manifest' },
      },
      { runtime },
    )) as { error: { code: number; message: string; data: unknown } };
    assert.match(resource.error.message, /^RATE_LIMITED: /);
    assert.deepEqual(Object.keys(resource.error.data as object).sort(), [
      'code',
      'limit',
      'retryAfterSeconds',
      'retryable',
    ]);
    assert.equal(
      (resource.error.data as { code: string }).code,
      'RATE_LIMITED',
    );
  } finally {
    await runtime.limiter?.close();
  }
});

test(
  'stdio: FILEVORA_MCP_RATE_LIMIT_PER_MINUTE limits the process',
  T,
  async () => {
    const handle = await spawnMcpStdio({
      env: serverEnv({ FILEVORA_MCP_RATE_LIMIT_PER_MINUTE: '5' }),
    });
    try {
      const results: ToolResult[] = [];
      for (let i = 0; i < 6; i += 1) {
        results.push(
          (await handle.client.callTool({
            name: 'manifest_lookup',
            arguments: { section: 'version' },
          })) as ToolResult,
        );
      }
      for (const result of results.slice(0, 5)) {
        assert.notEqual(result.isError, true, firstText(result));
      }
      const sixth = results[5]!;
      assert.equal(sixth.isError, true);
      assert.match(firstText(sixth), /^RATE_LIMITED: /);
      assert.equal(errorOf(sixth)?.code, 'RATE_LIMITED');
      assert.equal(errorOf(sixth)?.details?.limit, 'rate');
      // Resource reads share the budget.
      await assert.rejects(
        handle.client.readResource({ uri: 'filevora://manifest' }),
        /RATE_LIMITED/,
      );
      assert.doesNotMatch(handle.stderr(), /filevora:mcp:/);
    } finally {
      await handle.close();
    }
  },
);

test(
  'HTTP: maxResults (limits override) caps every list path and resources/list',
  { ...T, skip: !hasRedis && 'needs REDIS_URL' },
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-mcp-limits-'));
    const stack = await startLocalStack(dir, {
      processing: { mode: 'sync', spawn: 'never' },
    });
    const principal = {
      id: `p-${randomUUID()}`,
      tenantId: `t-${randomUUID()}`,
    };
    const recorded: Record<string, unknown[]> = {};
    const record = (name: string, value: unknown) => {
      (recorded[name] ??= []).push(value);
    };
    const real = stack.files;
    const overrides: Record<string, unknown> = {
      list: (input: { limit?: number }, ctx: unknown) => {
        record('list', input.limit);
        return real.list(input as never, ctx as never);
      },
      listJobs: (ctx: unknown, filter: { limit?: number }) => {
        record('listJobs', filter.limit);
        return real.listJobs(ctx as never, filter as never);
      },
      listEvents: (ctx: unknown, filter: { limit?: number }) => {
        record('listEvents', filter.limit);
        return real.listEvents(ctx as never, filter as never);
      },
      semanticSearch: async (input: {
        limit?: number;
        maxResults?: number;
      }) => {
        record('semanticSearch', [input.limit, input.maxResults]);
        return {
          items: [],
          nextCursor: null,
          meta: { minScore: 0.5, maxResults: input.maxResults, capped: false },
        };
      },
    };
    const files = new Proxy(real, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && prop in overrides)
          return overrides[prop];
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const handler = createFilesMcpHandler({
      files,
      authenticate: async () => principal,
      authorize: async () => true,
      policy: async () => ({}),
      scopes: ['read'],
      limits: { maxResults: 3 },
    });
    const { client, close } = await connectHttpHandler(handler, 'token');
    try {
      for (const [name, args] of [
        ['list_files', { limit: 100 }],
        ['list_jobs', { limit: 100 }],
        ['list_events', { limit: 100 }],
        [
          'semantic_search_files',
          { query: 'cats', limit: 100, maxResults: 1000 },
        ],
      ] as const) {
        const result = (await client.callTool({
          name,
          arguments: args,
        })) as ToolResult;
        assert.notEqual(result.isError, true, `${name}: ${firstText(result)}`);
        assert.equal(
          (result.structuredContent?.meta as { limit: number }).limit,
          3,
          name,
        );
      }
      await client.request({ method: 'resources/list', params: {} });
      assert.deepEqual(recorded, {
        list: [3, 3],
        listJobs: [3],
        listEvents: [3],
        semanticSearch: [[3, 3]],
      });
    } finally {
      await close();
      await handler.close();
      await stack.files.close();
      await stack.closeEmulator();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'createFilesMcpHandler refuses invalid limits without echoing them',
  T,
  async () => {
    const files = { config: undefined } as unknown as Files;
    assert.throws(
      () =>
        createFilesMcpHandler({
          files,
          authenticate: async () => null,
          authorize: async () => true,
          policy: async () => ({}),
          limits: { rateLimitPerMinute: -7 },
        }),
      (error: Error & { code?: string }) =>
        error.code === 'INVALID_CONFIG' &&
        error.message ===
          'createFilesMcpHandler limits.rateLimitPerMinute must be an integer from 1 to 100000.',
    );
  },
);
