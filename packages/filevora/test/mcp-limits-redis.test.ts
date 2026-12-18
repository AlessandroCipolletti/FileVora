import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Redis } from 'ioredis';
import { createFilesMcpHandler } from '../dist/mcp/index.js';
import {
  concurrencyKey,
  createRedisLimiter,
  MCP_LIMITER_CONNECTION_NAME,
  type McpLimitKey,
  type RedisLimiterOptions,
  rateKey,
  resolveMcpLimits,
} from '../dist/mcp/limits.js';
import type { Files } from '../dist/server/index.js';
import { startLocalStack } from './local-stack.ts';
import { connectHttpHandler, firstText } from './mcp-helpers.ts';
import { memoryMetrics, metricPoints } from './telemetry-helpers.ts';
import { PNG } from './usage-helpers.ts';

/**
 * 1.6.0 step 06 (D16): HTTP limits shared across handler instances through
 * Redis, against the services Redis. Every test uses fresh random identities
 * (so its keys are unique) and reads keys only by their computed names; no
 * SCAN, KEYS, FLUSHDB, or FLUSHALL. Every limiter, handler, client, and
 * server is closed in `finally`.
 */

const REDIS_URL = process.env.REDIS_URL;
const T = { timeout: 120_000, skip: !REDIS_URL && 'needs REDIS_URL' };

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

function key(): McpLimitKey {
  return { tenantId: `t-${randomUUID()}`, principalId: `p-${randomUUID()}` };
}

function limiter(
  limits: Parameters<typeof resolveMcpLimits>[1],
  extra: Partial<RedisLimiterOptions> = {},
) {
  return createRedisLimiter({
    url: REDIS_URL!,
    limits: resolveMcpLimits(null, limits),
    // Same reason as the handler: a busy event loop must not look like Redis loss.
    timeoutMs: 5_000,
    connectTimeoutMs: 5_000,
    ...extra,
  });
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
            details?: { limit: string; retryAfterSeconds: number };
          };
        }
      | undefined
  )?.error;
}

/** A TCP proxy in front of the services Redis that can be broken and restored. */
async function startProxy() {
  const target = new URL(REDIS_URL!);
  const sockets = new Set<net.Socket>();
  const stats = { accepted: 0, open: 0, sent: '' };
  let broken = false;
  const server = net.createServer((client) => {
    stats.accepted += 1;
    client.on('error', () => undefined);
    if (broken) {
      client.destroy();
      return;
    }
    stats.open += 1;
    const upstream = net.connect(Number(target.port), target.hostname);
    upstream.on('error', () => undefined);
    sockets.add(client);
    sockets.add(upstream);
    client.on('data', (chunk: Buffer) => {
      if (stats.sent.length < 20_000) stats.sent += chunk.toString('latin1');
    });
    client.pipe(upstream);
    upstream.pipe(client);
    let done = false;
    const end = () => {
      if (done) return;
      done = true;
      stats.open -= 1;
      client.destroy();
      upstream.destroy();
      sockets.delete(client);
      sockets.delete(upstream);
    };
    client.on('close', end);
    upstream.on('close', end);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  return {
    url: `redis://127.0.0.1:${port}`,
    stats,
    break() {
      broken = true;
      for (const socket of sockets) socket.destroy();
    },
    restore() {
      broken = false;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** A server that accepts connections and never answers. */
async function startSilentServer() {
  const sockets = new Set<net.Socket>();
  let connections = 0;
  const server = net.createServer((socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  return {
    url: `redis://127.0.0.1:${port}`,
    connections: () => connections,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function timed<T>(work: Promise<T>): Promise<{ value: T; ms: number }> {
  const started = performance.now();
  const value = await work;
  return { value, ms: performance.now() - started };
}

test(
  'TTL on every key, window expiry, empty set after release',
  T,
  async () => {
    const redis = new Redis(REDIS_URL!);
    const limits = limiter(
      { rateLimitPerMinute: 2, maxConcurrentOperations: 1 },
      { windowMs: 1000, leaseMs: 600, renewMs: 200 },
    );
    const k = key();
    try {
      assert.equal((await limits.take(k)).allowed, true);
      const ttl = await redis.pttl(rateKey(k));
      assert.ok(ttl > 0 && ttl <= 2000, `rate key TTL ${ttl}`);
      // The hash holds no raw id: only the window fields.
      assert.deepEqual(Object.keys(await redis.hgetall(rateKey(k))).sort(), [
        'c',
        'p',
        'w',
      ]);
      assert.doesNotMatch(rateKey(k), new RegExp(k.tenantId));
      await limits.take(k);
      const denied = await limits.take(k);
      assert.equal(denied.allowed, false);
      assert.ok(!denied.allowed && denied.limit === 'rate');
      assert.ok(!denied.allowed && denied.retryAfterSeconds >= 1);
      await sleep(2_100);
      assert.equal((await limits.take(k)).allowed, true);

      const held = await limits.acquire(k);
      assert.equal(held.allowed, true);
      const cttl = await redis.pttl(concurrencyKey(k));
      assert.ok(cttl > 0 && cttl <= 600, `concurrency key TTL ${cttl}`);
      await held.lease!.release();
      assert.equal(await redis.zcard(concurrencyKey(k)), 0);
      const after = await redis.pttl(concurrencyKey(k));
      assert.ok(after === -2 || (after > 0 && after <= 600));
    } finally {
      await limits.close();
      await redis.quit();
    }
  },
);

test('a crashed holder does not leak its slot', T, async () => {
  const k = key();
  const a = limiter(
    { maxConcurrentOperations: 1 },
    { leaseMs: 600, renewMs: 60_000 },
  );
  const b = limiter({ maxConcurrentOperations: 1 }, { leaseMs: 600 });
  try {
    const held = await a.acquire(k);
    assert.equal(held.allowed, true);
    // "Crash": the connection goes away without a release.
    await a.close();
    const denied = await b.acquire(k);
    assert.equal(denied.allowed, false);
    assert.ok(!denied.allowed && denied.limit === 'concurrency');
    assert.ok(!denied.allowed && denied.retryAfterSeconds === 1);
    await sleep(750);
    const freed = await b.acquire(k);
    assert.equal(freed.allowed, true);
    await freed.lease!.release();
  } finally {
    await a.close();
    await b.close();
  }
});

test(
  'a renewed lease outlives leaseMs; release frees it at once',
  T,
  async () => {
    const k = key();
    const a = limiter(
      { maxConcurrentOperations: 1 },
      { leaseMs: 600, renewMs: 200 },
    );
    const b = limiter({ maxConcurrentOperations: 1 }, { leaseMs: 600 });
    try {
      const held = await a.acquire(k);
      assert.equal(held.allowed, true);
      const until = Date.now() + 1_500;
      while (Date.now() < until) {
        assert.equal((await b.acquire(k)).allowed, false, 'still held');
        await sleep(100);
      }
      await held.lease!.release();
      const next = await b.acquire(k);
      assert.equal(next.allowed, true);
      await next.lease!.release();
    } finally {
      await a.close();
      await b.close();
    }
  },
);

test(
  'Redis refusing connections: bounded, degraded, policy honoured, one warning per circuit',
  T,
  async () => {
    for (const policy of ['allow', 'deny'] as const) {
      const degraded: Array<[string, string]> = [];
      const warnings: string[] = [];
      const limits = createRedisLimiter({
        url: 'redis://127.0.0.1:1',
        limits: resolveMcpLimits(null, { onRedisError: policy }),
        onDegraded: (kind, decision) => degraded.push([kind, decision]),
        warn: (line) => warnings.push(line),
      });
      try {
        const first = await timed(limits.take(key()));
        assert.ok(first.ms < 350, `first call took ${first.ms} ms`);
        if (policy === 'allow') {
          assert.deepEqual(first.value, { allowed: true, degraded: true });
        } else {
          assert.deepEqual(first.value, {
            allowed: false,
            limit: 'rate',
            retryAfterSeconds: 5,
            degraded: true,
          });
        }
        for (let i = 0; i < 5; i += 1) {
          const next = await timed(limits.take(key()));
          assert.ok(next.ms < 20, `open circuit call took ${next.ms} ms`);
        }
        const slot = await limits.acquire(key());
        assert.equal(slot.allowed, policy === 'allow');
        if (slot.allowed) await slot.lease!.release();
        assert.deepEqual(degraded.slice(0, 6), Array(6).fill(['rate', policy]));
        assert.deepEqual(degraded[6], ['concurrency', policy]);
        assert.equal(warnings.length, 1);
        assert.equal(
          warnings[0],
          `filevora mcp: rate-limit store unavailable; limits are ${policy === 'allow' ? 'not enforced' : 'denying calls'} for up to 5 s.\n`,
        );
        assert.doesNotMatch(warnings[0]!, /127\.0\.0\.1|redis:|:1\b/);
      } finally {
        await limits.close();
      }
    }
  },
);

test(
  'Redis that never answers: every call bounded, no Redis call while the circuit is open',
  T,
  async () => {
    const silent = await startSilentServer();
    const warnings: string[] = [];
    const limits = createRedisLimiter({
      url: silent.url,
      limits: resolveMcpLimits(null),
      timeoutMs: 250,
      circuitMs: 600,
      connectTimeoutMs: 500,
      warn: (line) => warnings.push(line),
    });
    try {
      let windows = 0;
      const started = Date.now();
      while (Date.now() - started < 3_000) {
        const probe = await timed(limits.take(key()));
        assert.ok(probe.ms < 400, `probe took ${probe.ms} ms`);
        assert.deepEqual(probe.value, { allowed: true, degraded: true });
        windows += 1;
        const seen = silent.connections();
        // Inside the open circuit: answered at once, no new connection.
        const until = Date.now() + 400;
        while (Date.now() < until) {
          const inside = await timed(limits.take(key()));
          assert.ok(inside.ms < 20, `open circuit call took ${inside.ms} ms`);
          await sleep(25);
        }
        assert.equal(silent.connections(), seen);
        await sleep(250);
      }
      assert.ok(silent.connections() >= 1);
      assert.ok(
        silent.connections() <= windows,
        `${silent.connections()} connections for ${windows} circuit windows`,
      );
      assert.equal(warnings.length, windows);
    } finally {
      await limits.close();
      await silent.close();
    }
  },
);

test(
  'recovery: enforcement resumes after the circuit when Redis is back',
  T,
  async () => {
    const proxy = await startProxy();
    const k = key();
    const degraded: string[] = [];
    const limits = createRedisLimiter({
      url: proxy.url,
      limits: resolveMcpLimits(null, { rateLimitPerMinute: 2 }),
      circuitMs: 500,
      onDegraded: (kind) => degraded.push(kind),
    });
    try {
      assert.deepEqual(await limits.take(k), { allowed: true });
      proxy.break();
      assert.deepEqual(await limits.take(k), { allowed: true, degraded: true });
      proxy.restore();
      await sleep(600);
      // The count kept in Redis survived: one more call fits, then the limit.
      assert.deepEqual(await limits.take(k), { allowed: true });
      const over = await limits.take(k);
      assert.equal(over.allowed, false);
      assert.ok(!over.allowed && over.limit === 'rate' && !over.degraded);
      assert.deepEqual(degraded, ['rate']);
    } finally {
      await limits.close();
      await proxy.close();
    }
  },
);

test('one named connection, reused for every call', T, async () => {
  const redis = new Redis(REDIS_URL!);
  const name = `${MCP_LIMITER_CONNECTION_NAME}:${randomUUID().slice(0, 8)}`;
  const limits = limiter({}, { connectionName: name });
  const named = async () =>
    String(await redis.call('CLIENT', 'LIST'))
      .split('\n')
      .filter((line: string) => line.includes(` name=${name} `)).length;
  try {
    assert.equal(await named(), 0, 'lazy: no connection before the first call');
    const k = key();
    for (let i = 0; i < 50; i += 1) {
      await limits.take(k);
      assert.ok((await named()) <= 1);
    }
    assert.equal(await named(), 1);
    await limits.close();
    for (let i = 0; i < 40 && (await named()) > 0; i += 1) await sleep(25);
    assert.equal(await named(), 0, 'close() drops the connection');
  } finally {
    await limits.close();
    await redis.quit();
  }
});

test(
  'parallel calls on two instances: exactly the limit is admitted',
  T,
  async () => {
    const redis = new Redis(REDIS_URL!);
    const limits = { rateLimitPerMinute: 7, maxConcurrentOperations: 3 };
    const a = limiter(limits);
    const b = limiter(limits);
    const k = key();
    try {
      // Connect both first (on another key), so the race is on Redis.
      await a.take(key());
      await b.take(key());
      const takes = await Promise.all(
        Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).take(k)),
      );
      assert.equal(takes.filter((d) => d.degraded).length, 0);
      assert.equal(takes.filter((d) => d.allowed).length, 7);
      const slots = await Promise.all(
        Array.from({ length: 10 }, (_, i) => (i % 2 ? a : b).acquire(k)),
      );
      assert.equal(slots.filter((d) => d.degraded).length, 0);
      const held = slots.filter((d) => d.allowed);
      assert.equal(held.length, 3);
      assert.equal(await redis.zcard(concurrencyKey(k)), 3);
      await Promise.all(held.map((d) => d.lease!.release()));
      assert.equal(await redis.zcard(concurrencyKey(k)), 0);
    } finally {
      await a.close();
      await b.close();
      await redis.quit();
    }
  },
);

/**
 * A minimal RESP server standing in for Redis: answers the connection
 * handshake, replies NOSCRIPT to `EVALSHA` while `flushed` is set (as after
 * `SCRIPT FLUSH` or a restart), and "runs" `EVAL` as an allowed decision.
 */
async function startScriptServer() {
  const sockets = new Set<net.Socket>();
  const seen: string[] = [];
  const state = { flushed: false, connections: 0 };
  const server = net.createServer((socket) => {
    state.connections += 1;
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => sockets.delete(socket));
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const parsed = parseCommand(buffer);
        if (!parsed) return;
        buffer = buffer.subarray(parsed.used);
        const [name = '', ...args] = parsed.parts;
        const command = name.toUpperCase();
        seen.push(command);
        if (command === 'INFO') {
          const info = '# Server\r\nredis_version:7.2.0\r\nloading:0\r\n';
          socket.write(`$${Buffer.byteLength(info)}\r\n${info}\r\n`);
        } else if (command === 'EVALSHA' && state.flushed) {
          state.flushed = false;
          socket.write('-NOSCRIPT No matching script. Please use EVAL.\r\n');
        } else if (command === 'EVAL' && !args[0]?.includes("'TIME'")) {
          socket.write('-ERR not the limiter script\r\n');
        } else if (command === 'EVAL' || command === 'EVALSHA') {
          socket.write('*2\r\n:1\r\n:0\r\n');
        } else if (command === 'QUIT') {
          socket.end('+OK\r\n');
        } else {
          socket.write('+OK\r\n');
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  return {
    url: `redis://127.0.0.1:${port}`,
    seen,
    state,
    restart() {
      for (const socket of sockets) socket.destroy();
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** One RESP array of bulk strings from the front of `buffer`, if complete. */
function parseCommand(
  buffer: Buffer,
): { parts: string[]; used: number } | undefined {
  const text = buffer.toString('latin1');
  let at = 0;
  const line = (): string | undefined => {
    const end = text.indexOf('\r\n', at);
    if (end === -1) return undefined;
    const value = text.slice(at, end);
    at = end + 2;
    return value;
  };
  const head = line();
  if (head === undefined || !head.startsWith('*')) return undefined;
  const parts: string[] = [];
  for (let i = 0; i < Number(head.slice(1)); i += 1) {
    const size = line();
    if (size === undefined) return undefined;
    const length = Number(size.slice(1));
    if (text.length < at + length + 2) return undefined;
    parts.push(text.slice(at, at + length));
    at += length + 2;
  }
  return { parts, used: at };
}

test(
  'scripts survive SCRIPT FLUSH and a restart (EVALSHA falls back to EVAL)',
  T,
  async () => {
    const fake = await startScriptServer();
    const degraded: string[] = [];
    const limits = createRedisLimiter({
      url: fake.url,
      limits: resolveMcpLimits(null),
      circuitMs: 200,
      onDegraded: (kind) => degraded.push(kind),
    });
    const evals = () =>
      fake.seen.filter((name) => name === 'EVAL' || name === 'EVALSHA');
    try {
      // First use on a connection: EVAL; then EVALSHA.
      assert.deepEqual(await limits.take(key()), { allowed: true });
      assert.deepEqual(await limits.take(key()), { allowed: true });
      assert.deepEqual(evals(), ['EVAL', 'EVALSHA']);
      // The script cache is flushed: NOSCRIPT, then EVAL on the same call.
      fake.state.flushed = true;
      assert.deepEqual(await limits.take(key()), { allowed: true });
      assert.deepEqual(evals().slice(2), ['EVALSHA', 'EVAL']);
      // A restart drops the connection: the next call reconnects and sends EVAL.
      fake.restart();
      let decision = await limits.take(key());
      if (decision.degraded) {
        await sleep(250);
        decision = await limits.take(key());
      }
      assert.deepEqual(decision, { allowed: true });
      assert.equal(fake.state.connections, 2);
      assert.equal(evals().at(-1), 'EVAL');
      assert.ok(degraded.length <= 1, `degraded ${degraded.length} times`);
    } finally {
      await limits.close();
      await fake.close();
    }
  },
);

test(
  'a limiter that is never closed does not keep the process alive',
  T,
  async () => {
    // A Next.js route handler has no close(): the connection, a held lease,
    // and its renew timer must not hold the event loop open.
    const limitsUrl = new URL('../dist/mcp/limits.js', import.meta.url).href;
    const script = `
      const { createRedisLimiter, resolveMcpLimits } = await import(${JSON.stringify(limitsUrl)});
      const limiter = createRedisLimiter({ url: process.env.REDIS_URL, limits: resolveMcpLimits(null), leaseMs: 5000, renewMs: 100, timeoutMs: 5000, connectTimeoutMs: 5000 });
      const key = { tenantId: 't-' + crypto.randomUUID(), principalId: 'p-' + crypto.randomUUID() };
      const take = await limiter.take(key);
      let slot = await limiter.acquire(key);
      if (slot.degraded) {
        await new Promise((r) => setTimeout(r, 250));
        slot = await limiter.acquire(key);
      }
      process.stdout.write(JSON.stringify([take, slot.allowed, slot.degraded ?? false]));
    `;
    const started = Date.now();
    const child = spawn(
      process.execPath,
      ['--input-type=module', '--eval', script],
      { env: { ...process.env, REDIS_URL: REDIS_URL! }, stdio: 'pipe' },
    );
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => (out += String(chunk)));
    child.stderr.on('data', (chunk) => (err += String(chunk)));
    const killer = setTimeout(() => child.kill('SIGKILL'), 10_000);
    try {
      const [code, signal] = await new Promise<[number | null, string | null]>(
        (resolve) => child.on('close', (c, s) => resolve([c, s])),
      );
      assert.equal(signal, null, `killed: the process stayed alive (${err})`);
      assert.equal(code, 0, err);
      assert.deepEqual(JSON.parse(out), [{ allowed: true }, true, false]);
      assert.ok(Date.now() - started < 10_000);
    } finally {
      clearTimeout(killer);
      child.kill('SIGKILL');
    }
  },
);

const TOKEN_A = 'token-a';
const TOKEN_B = 'token-b';

test('two handler instances share one budget per principal', T, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-mcp-limits-redis-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  const tenantId = `t-${randomUUID()}`;
  const principals: Record<string, { id: string; tenantId: string }> = {
    [TOKEN_A]: { id: `alice-${randomUUID()}`, tenantId },
    [TOKEN_B]: { id: `bob-${randomUUID()}`, tenantId },
  };
  const options = {
    files: stack.files,
    authenticate: async (request: Request) =>
      principals[
        (request.headers.get('authorization') ?? '').replace('Bearer ', '')
      ] ?? null,
    authorize: async () => true,
    policy: async () => ({}),
    limits: { rateLimitPerMinute: 4 },
  };
  const one = createFilesMcpHandler(options);
  const two = createFilesMcpHandler(options);
  const clients: Array<{ close(): Promise<void> }> = [];
  try {
    const a1 = await connectHttpHandler(one, TOKEN_A);
    const a2 = await connectHttpHandler(two, TOKEN_A);
    clients.push(a1, a2);
    const results: ToolResult[] = [];
    for (let i = 0; i < 5; i += 1) {
      const client = i % 2 === 0 ? a1.client : a2.client;
      results.push(
        (await client.callTool({
          name: 'list_files',
          arguments: {},
        })) as ToolResult,
      );
    }
    for (const result of results.slice(0, 4))
      assert.notEqual(result.isError, true, firstText(result));
    assert.match(firstText(results[4]!), /^RATE_LIMITED: /);
    assert.equal(errorOf(results[4]!)?.details?.limit, 'rate');
    // The other instance agrees.
    const again = (await a2.client.callTool({
      name: 'manifest_lookup',
      arguments: { section: 'version' },
    })) as ToolResult;
    assert.match(firstText(again), /^RATE_LIMITED: /);
    // Another principal has its own budget on the same handlers.
    const b1 = await connectHttpHandler(one, TOKEN_B);
    clients.push(b1);
    const bob = (await b1.client.callTool({
      name: 'list_files',
      arguments: {},
    })) as ToolResult;
    assert.notEqual(bob.isError, true, firstText(bob));
  } finally {
    for (const client of clients) await client.close();
    await one.close();
    await two.close();
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  'long operations share the concurrency budget across instances and always release',
  T,
  async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let requests = 0;
    const origin = http.createServer((req, res) => {
      requests += 1;
      void gate.then(() => {
        res.writeHead(200, {
          'content-type': 'image/png',
          'content-length': String(PNG.byteLength),
        });
        res.end(PNG);
      });
    });
    await new Promise<void>((resolve) =>
      origin.listen(0, '127.0.0.1', resolve),
    );
    const port = (origin.address() as net.AddressInfo).port;
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-mcp-limits-redis-'));
    const stack = await startLocalStack(dir, {
      processing: { mode: 'sync', spawn: 'never' },
      remote: { allowPrivate: true, allowedPorts: [port], timeoutMs: 30_000 },
    });
    const principal = {
      id: `p-${randomUUID()}`,
      tenantId: `t-${randomUUID()}`,
    };
    const options = {
      files: stack.files,
      authenticate: async () => principal,
      authorize: async () => true,
      policy: async () => ({}),
      scopes: ['read', 'write'] as const,
      limits: { maxConcurrentOperations: 1 },
    };
    const one = createFilesMcpHandler(options);
    const two = createFilesMcpHandler(options);
    const redis = new Redis(REDIS_URL!);
    const clients: Array<{ close(): Promise<void> }> = [];
    try {
      const a = await connectHttpHandler(one, 'x');
      const b = await connectHttpHandler(two, 'x');
      clients.push(a, b);
      const args = {
        url: `http://127.0.0.1:${port}/dot.png`,
        wait: true,
        waitSeconds: 30,
      };
      const running = a.client.callTool({
        name: 'import_from_url',
        arguments: args,
      }) as Promise<ToolResult>;
      for (let i = 0; i < 200 && requests === 0; i += 1) await sleep(25);
      assert.equal(requests, 1, 'A is downloading');
      const zkey = concurrencyKey({
        tenantId: principal.tenantId,
        principalId: principal.id,
      });
      assert.equal(await redis.zcard(zkey), 1);
      const refused = (await b.client.callTool({
        name: 'import_from_url',
        arguments: args,
      })) as ToolResult;
      assert.match(firstText(refused), /^RATE_LIMITED: /);
      assert.equal(errorOf(refused)?.details?.limit, 'concurrency');
      assert.ok((errorOf(refused)?.details?.retryAfterSeconds ?? 0) >= 1);
      assert.equal(requests, 1, 'the refused call fetched nothing');
      // Short tools are not held back by the slot.
      const list = (await b.client.callTool({
        name: 'list_files',
        arguments: {},
      })) as ToolResult;
      assert.notEqual(list.isError, true, firstText(list));
      release();
      const done = await running;
      assert.notEqual(done.isError, true, firstText(done));
      assert.ok(
        ['ready', 'partially_ready'].includes(
          String(done.structuredContent?.state),
        ),
      );
      const second = (await b.client.callTool({
        name: 'import_from_url',
        arguments: args,
      })) as ToolResult;
      assert.notEqual(second.isError, true, firstText(second));
      assert.equal(await redis.zcard(zkey), 0);
    } finally {
      release();
      for (const client of clients) await client.close();
      await one.close();
      await two.close();
      await redis.quit();
      await stack.files.close();
      await stack.closeEmulator();
      await new Promise<void>((resolve) => origin.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'handler wiring: policy from config and options, metric on degraded decisions, close() drops the connection',
  T,
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-mcp-limits-redis-'));
    const meters = memoryMetrics();
    const stack = await startLocalStack(dir, {
      processing: { mode: 'sync', spawn: 'never' },
      mcp: { limitsOnRedisError: 'deny' },
      telemetry: { meterProvider: meters.provider },
    });
    const proxy = await startProxy();
    /** The stack's files, with its Redis URL pointed at `url` (only the limiter reads it). */
    const filesWithRedis = (url: string): Files => {
      const config = {
        ...stack.files.config,
        queue: { ...stack.files.config.queue, redisUrl: url },
      };
      return new Proxy(stack.files, {
        get(target, prop) {
          if (prop === 'config') return config;
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    };
    const base = {
      authenticate: async () => ({
        id: `p-${randomUUID()}`,
        tenantId: `t-${randomUUID()}`,
      }),
      authorize: async () => true,
      policy: async () => ({}),
    };
    const lookup = {
      name: 'manifest_lookup',
      arguments: { section: 'version' },
    };
    const handlers: Array<{ close(): Promise<void> }> = [];
    try {
      // FILEVORA_MCP_LIMITS_ON_REDIS_ERROR / mcp.limitsOnRedisError = deny.
      const denying = createFilesMcpHandler({
        ...base,
        files: filesWithRedis('redis://127.0.0.1:1'),
      });
      handlers.push(denying);
      const d = await connectHttpHandler(denying, 'x');
      const refused = (await d.client.callTool(lookup)) as ToolResult;
      await d.close();
      assert.match(firstText(refused), /^RATE_LIMITED: /);
      assert.deepEqual(errorOf(refused)?.details, {
        limit: 'rate',
        retryAfterSeconds: 5,
      });
      // limits.onRedisError overrides the config: fail-open.
      const allowing = createFilesMcpHandler({
        ...base,
        files: filesWithRedis('redis://127.0.0.1:1'),
        limits: { onRedisError: 'allow' },
      });
      handlers.push(allowing);
      const c = await connectHttpHandler(allowing, 'x');
      const allowed = (await c.client.callTool(lookup)) as ToolResult;
      await c.close();
      assert.notEqual(allowed.isError, true, firstText(allowed));
      const points = metricPoints(await meters.collect());
      const unavailable = points.filter(
        (point) => point.name === 'filevora.mcp.limit.unavailable',
      );
      assert.deepEqual(
        unavailable
          .map((point) => point.attributes)
          .sort((x, y) =>
            String(x['filevora.mcp.limit.decision']).localeCompare(
              String(y['filevora.mcp.limit.decision']),
            ),
          ),
        [
          {
            'filevora.mcp.limit': 'rate',
            'filevora.mcp.limit.decision': 'allow',
            'filevora.mcp.transport': 'http',
          },
          {
            'filevora.mcp.limit': 'rate',
            'filevora.mcp.limit.decision': 'deny',
            'filevora.mcp.transport': 'http',
          },
        ],
      );
      // A working Redis (through a proxy that sees the connection): lazy, one
      // named connection, closed by handler.close().
      const working = createFilesMcpHandler({
        ...base,
        files: filesWithRedis(proxy.url),
      });
      handlers.push(working);
      assert.equal(proxy.stats.accepted, 0, 'no connection before a call');
      const w = await connectHttpHandler(working, 'x');
      for (let i = 0; i < 5; i += 1) {
        const result = (await w.client.callTool(lookup)) as ToolResult;
        assert.notEqual(result.isError, true, firstText(result));
      }
      await w.close();
      assert.equal(proxy.stats.accepted, 1);
      assert.equal(proxy.stats.open, 1);
      assert.ok(proxy.stats.sent.includes(MCP_LIMITER_CONNECTION_NAME));
      await working.close();
      for (let i = 0; i < 40 && proxy.stats.open > 0; i += 1) await sleep(25);
      assert.equal(proxy.stats.open, 0, 'close() ends the limiter connection');
    } finally {
      for (const handler of handlers) await handler.close();
      await proxy.close();
      await stack.files.close();
      await stack.closeEmulator();
      await meters.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
