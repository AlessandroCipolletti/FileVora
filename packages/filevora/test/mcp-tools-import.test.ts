import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import dns from 'node:dns';
import dnsPromises from 'node:dns/promises';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createFilesHandler } from '../dist/http/index.js';
import { MCP_TOOL_SPECS, type McpToolSpec } from '../dist/mcp/catalog.js';
import { longSummaryText } from '../dist/mcp/project.js';
import { allowAll } from '../dist/mcp/registry.js';
import type { McpRuntime } from '../dist/mcp/types.js';
import type { FilesOptions } from '../dist/config/schema.js';
import type { Files } from '../dist/server/index.js';
import { startLocalStack } from './local-stack.ts';
import {
  connectInProcess,
  firstText,
  schemaIssues,
  spawnMcpStdio,
  stackEnv,
} from './mcp-helpers.ts';
import { PNG, uploadPng } from './usage-helpers.ts';

/**
 * 1.6.0 step 04b: `import_from_url` and `reprocess_file` (scope `write`,
 * long operations): SSRF parity with `POST /files/from-url` (the MCP tool
 * cannot bypass the scheme, credential, port, private-address, metadata,
 * DNS, or redirect checks), URLs and credentials never echoed, progress
 * notifications, bounded waits (timeout is not an error), cancellation over
 * spawned stdio, and reprocessing of failed versions only. Needs `REDIS_URL`.
 */

const T = { timeout: 150_000 };
const TENANT = 'tenant-import-one-4b';
const PRINCIPAL = { id: 'mcp-importer', tenantId: TENANT };
const FOREIGN = { id: 'other-importer', tenantId: 'tenant-import-two-4b' };

const spec = (name: string): McpToolSpec =>
  MCP_TOOL_SPECS.find((item) => item.name === name)!;

type ToolResult = {
  content: unknown;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

type LongResult = {
  state: string;
  progress: number | null;
  errorCode: string | null;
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
    scopes: ['read', 'write'],
    authorize: allowAll,
    stderr: () => undefined,
    files,
    ...overrides,
  };
}

async function assertLongResult(
  name: 'import_from_url' | 'reprocess_file',
  result: ToolResult,
): Promise<LongResult> {
  assert.notEqual(result.isError, true, `${name}: ${firstText(result)}`);
  const issues = await schemaIssues(
    spec(name).outputSchema!,
    result.structuredContent,
  );
  assert.deepEqual(issues, [], `${name}: ${issues.join('; ')}`);
  const value = result.structuredContent as unknown as LongResult;
  assert.equal(firstText(result), longSummaryText(name, value.state as never));
  return value;
}

interface Origin {
  port: number;
  base: string;
  /** Paths requested so far. */
  requests: string[];
  close(): Promise<void>;
}

/**
 * A local origin: `/dot.png` (a PNG), `/redirect` (302 to a private
 * address), `/to-loopback` (302 to this server), `/to-file` (301 to a
 * `file:` URL), `/to-creds` (307 to a URL with credentials), `/to-nat64`
 * (302 to a NAT64 metadata address), `/hang` (headers, no body),
 * `/drip` (a 100 KB body starting with a PNG signature, 1 KB every 50 ms).
 */
async function startOrigin(): Promise<Origin> {
  const requests: string[] = [];
  const timers = new Set<NodeJS.Timeout>();
  let base = '';
  const server = http.createServer((req, res) => {
    const pathname = req.url ?? '/';
    requests.push(pathname);
    if (pathname.startsWith('/redirect')) {
      res.writeHead(302, { location: 'http://10.0.0.5/secret' });
      res.end();
      return;
    }
    if (pathname.startsWith('/to-loopback')) {
      res.writeHead(302, { location: `${base}/dot.png` });
      res.end();
      return;
    }
    if (pathname.startsWith('/to-file')) {
      res.writeHead(301, { location: 'file:///etc/passwd' });
      res.end();
      return;
    }
    if (pathname.startsWith('/to-creds')) {
      res.writeHead(307, { location: 'http://user:pw@example.com/x.png' });
      res.end();
      return;
    }
    if (pathname.startsWith('/to-nat64')) {
      res.writeHead(302, { location: 'http://[64:ff9b::a9fe:a9fe]/latest' });
      res.end();
      return;
    }
    if (pathname.startsWith('/hang')) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      return;
    }
    if (pathname.startsWith('/drip')) {
      const total = 100 * 1024;
      res.writeHead(200, {
        'content-type': 'image/png',
        'content-length': String(total),
      });
      // A PNG signature first, so the download passes the type sniff.
      res.write(PNG);
      let sent = PNG.length;
      const timer = setInterval(() => {
        if (res.destroyed) {
          clearInterval(timer);
          timers.delete(timer);
          return;
        }
        const size = Math.min(1024, total - sent);
        res.write(Buffer.alloc(size, 7));
        sent += size;
        if (sent >= total) {
          clearInterval(timer);
          timers.delete(timer);
          res.end();
        }
      }, 50);
      timers.add(timer);
      return;
    }
    res.writeHead(200, {
      'content-type': 'image/png',
      'content-length': String(PNG.length),
    });
    res.end(PNG);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  base = `http://127.0.0.1:${port}`;
  return {
    port,
    base,
    requests,
    close: async () => {
      for (const timer of timers) clearInterval(timer);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Number of file rows of `tenant` (trashed included). */
function fileCount(dir: string, tenant: string): number {
  // The database file is created on the first write.
  if (!existsSync(path.join(dir, 'meta.sqlite'))) return 0;
  const db = new DatabaseSync(path.join(dir, 'meta.sqlite'), {
    readOnly: true,
  });
  try {
    const row = db
      .prepare('SELECT COUNT(*) AS n FROM filevora_assets WHERE tenant_id = ?')
      .get(tenant) as { n: number };
    return row.n;
  } finally {
    db.close();
  }
}

/** `POST /files/from-url` through the HTTP handler: the error code. */
async function httpImportCode(files: Files, url: string): Promise<string> {
  const handler = createFilesHandler({
    files,
    authenticate: async () => PRINCIPAL,
    authorize: async () => true,
    policy: async () => ({}),
  });
  const response = await handler(
    new Request('http://app.local/files/from-url', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url }),
    }),
  );
  const body = (await response.json()) as { code?: string };
  return body.code ?? `status ${response.status}`;
}

function stackOptions(remote: FilesOptions['remote']): FilesOptions {
  return {
    processing: { mode: 'sync', spawn: 'never' },
    ...(remote ? { remote } : {}),
  };
}

test(
  'SSRF: import_from_url refuses exactly what POST /files/from-url refuses, stores nothing, echoes nothing',
  T,
  async () => {
    const origin = await startOrigin();
    // Built at runtime: a credential that must never come back.
    const password = `pw-${randomBytes(6).toString('hex')}`;
    const dirs: string[] = [];
    const stacks: Array<Awaited<ReturnType<typeof startLocalStack>>> = [];
    try {
      const cases: Array<{
        label: string;
        remote: FilesOptions['remote'];
        url: string;
        code: string;
      }> = [
        // Default policy: the local port is not allowed.
        {
          label: 'default ports',
          remote: undefined,
          url: `${origin.base}/dot.png`,
          code: 'REMOTE_URL_PORT',
        },
      ];
      // Port allowed, private networks not.
      const strict = { allowedPorts: [origin.port, 80, 443] };
      for (const [label, url, code] of [
        ['loopback', `${origin.base}/dot.png`, 'REMOTE_URL_BLOCKED'],
        [
          'localhost (DNS)',
          `http://localhost:${origin.port}/dot.png`,
          'REMOTE_URL_BLOCKED',
        ],
        [
          'IPv6 loopback',
          `http://[::1]:${origin.port}/dot.png`,
          'REMOTE_URL_BLOCKED',
        ],
        [
          'decimal IPv4',
          `http://2130706433:${origin.port}/dot.png`,
          'REMOTE_URL_BLOCKED',
        ],
        [
          'mapped IPv6',
          `http://[::ffff:127.0.0.1]:${origin.port}/x`,
          'REMOTE_URL_BLOCKED',
        ],
        ['private', 'http://10.0.0.5/x.png', 'REMOTE_URL_BLOCKED'],
        [
          'link-local metadata',
          'http://169.254.169.254/latest/meta-data/',
          'REMOTE_URL_BLOCKED',
        ],
        [
          'metadata name',
          'http://metadata.google.internal/computeMetadata/v1/',
          'REMOTE_URL_BLOCKED',
        ],
        [
          'credentials',
          `http://importer:${password}@example.com/x.png`,
          'REMOTE_URL_CREDENTIALS',
        ],
        // Parser normalizations: every form below reaches the origin's
        // loopback address unless the service refuses it.
        [
          'unspecified',
          `http://0.0.0.0:${origin.port}/x`,
          'REMOTE_URL_BLOCKED',
        ],
        ['short IPv4', `http://127.1:${origin.port}/x`, 'REMOTE_URL_BLOCKED'],
        [
          'octal IPv4',
          `http://0177.0.0.1:${origin.port}/x`,
          'REMOTE_URL_BLOCKED',
        ],
        ['hex IPv4', `http://0x7f.1:${origin.port}/x`, 'REMOTE_URL_BLOCKED'],
        [
          'mapped IPv6 (hex)',
          `http://[::ffff:7f00:1]:${origin.port}/x`,
          'REMOTE_URL_BLOCKED',
        ],
        [
          'uppercase scheme',
          `HTTP://127.0.0.1:${origin.port}/x`,
          'REMOTE_URL_BLOCKED',
        ],
        [
          'tab and newline in the host',
          `http://127.0.\t0.1:${origin.port}/x\n`,
          'REMOTE_URL_BLOCKED',
        ],
        [
          'trailing-dot localhost',
          `http://localhost.:${origin.port}/x`,
          'REMOTE_URL_BLOCKED',
        ],
        [
          'IDN that maps to localhost',
          `http://ⓛⓞⓒⓐⓛⓗⓞⓢⓣ:${origin.port}/x`,
          'REMOTE_URL_BLOCKED',
        ],
        [
          'full-width digits',
          `http://１２７.０.０.１:${origin.port}/x`,
          'REMOTE_URL_BLOCKED',
        ],
        // Ranges added in 1.6.0 (shared service code, HTTP parity below).
        [
          'IPv4-compatible IPv6',
          `http://[::7f00:1]:${origin.port}/x`,
          'REMOTE_URL_BLOCKED',
        ],
        [
          'IPv4-translated IPv6',
          `http://[::ffff:0:7f00:1]:${origin.port}/x`,
          'REMOTE_URL_BLOCKED',
        ],
        [
          'NAT64 metadata',
          'http://[64:ff9b::a9fe:a9fe]/x',
          'REMOTE_URL_BLOCKED',
        ],
        ['6to4 loopback', 'http://[2002:7f00:1::]/x', 'REMOTE_URL_BLOCKED'],
        ['unique-local IPv6', 'http://[fd12:3456::1]/x', 'REMOTE_URL_BLOCKED'],
        ['site-local IPv6', 'http://[fec0::1]/x', 'REMOTE_URL_BLOCKED'],
        ['CGNAT', 'http://100.64.0.1/x', 'REMOTE_URL_BLOCKED'],
        ['benchmarking', 'http://198.18.0.1/x', 'REMOTE_URL_BLOCKED'],
        [
          'Oracle metadata',
          'http://192.0.0.192/opc/v2/instance/',
          'REMOTE_URL_BLOCKED',
        ],
        [
          'empty password',
          'http://importer:@example.com/x.png',
          'REMOTE_URL_CREDENTIALS',
        ],
        ['ftp', 'ftp://example.com/x.png', 'REMOTE_URL_SCHEME'],
        ['file', 'file:///etc/passwd', 'REMOTE_URL_SCHEME'],
        ['other port', 'http://example.com:8080/x.png', 'REMOTE_URL_PORT'],
      ] as const) {
        cases.push({ label, remote: strict, url, code });
      }
      const byRemote = new Map<string, { files: Files; dir: string }>();
      for (const item of cases) {
        const key = JSON.stringify(item.remote ?? null);
        let entry = byRemote.get(key);
        if (!entry) {
          const dir = mkdtempSync(path.join(tmpdir(), 'filevora-mcp-ssrf-'));
          dirs.push(dir);
          const stack = await startLocalStack(dir, stackOptions(item.remote));
          stacks.push(stack);
          entry = { files: stack.files, dir };
          byRemote.set(key, entry);
        }
        const mcp = await connectInProcess(runtimeFor(entry.files));
        try {
          const progress: number[] = [];
          const result = (await mcp.client.callTool(
            {
              name: 'import_from_url',
              arguments: { url: item.url, wait: true, waitSeconds: 5 },
            },
            { onprogress: (update) => progress.push(update.progress) },
          )) as ToolResult;
          assert.equal(result.isError, true, item.label);
          assert.equal(errorOf(result)?.code, item.code, item.label);
          // Parity: the HTTP route answers the same code.
          assert.equal(
            await httpImportCode(entry.files, item.url),
            item.code,
            `${item.label} (HTTP)`,
          );
          const serialized = JSON.stringify(result);
          assert.ok(!serialized.includes(item.url), item.label);
          assert.ok(!serialized.includes(password), item.label);
          assert.ok(!serialized.includes(String(origin.port)), item.label);
          // Only the "checking URL" step was reported.
          assert.deepEqual(progress, [0], item.label);
        } finally {
          await mcp.close();
        }
        assert.equal(fileCount(entry.dir, TENANT), 0, item.label);
      }
      // Input validation refuses a non-URL before any handler; never echoed.
      const [first] = byRemote.values();
      const mcp = await connectInProcess(runtimeFor(first!.files));
      try {
        for (const notUrl of [
          `not a url ${password}`,
          // An IPv6 zone is not valid in a URL (never reaches the service).
          `http://[fe80::1%25en0]:${origin.port}/${password}`,
          ` http://127.0.0.1:${origin.port}/${password}`,
          `//127.0.0.1:${origin.port}/${password}`,
        ]) {
          const result = (await mcp.client.callTool({
            name: 'import_from_url',
            arguments: { url: notUrl },
          })) as ToolResult;
          assert.equal(result.isError, true);
          assert.equal(
            firstText(result),
            'Input validation error: Invalid arguments for tool import_from_url: url must be an absolute URI.',
          );
          assert.ok(!JSON.stringify(result).includes(password));
        }
        const webhook = (await mcp.client.callTool({
          name: 'import_from_url',
          arguments: {
            url: 'https://example.com/x.png',
            webhook: { url: 'https://hooks.example.com/x' },
          },
        })) as ToolResult;
        assert.equal(webhook.isError, true);
        assert.match(firstText(webhook), /webhook is not accepted\./);
      } finally {
        await mcp.close();
      }
      // Nothing ever reached the origin.
      assert.deepEqual(origin.requests, []);
    } finally {
      for (const stack of stacks) {
        await stack.files.close();
        await stack.closeEmulator();
      }
      await origin.close();
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'import_from_url: progress, wait, redirect checks, timeout, no URLs in results or events',
  T,
  async () => {
    const origin = await startOrigin();
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-mcp-import-'));
    // Private addresses allowed for the request (the origin is local); a
    // redirect hop never inherits that (checked below).
    const stack = await startLocalStack(
      dir,
      stackOptions({
        allowPrivate: true,
        allowedPorts: [origin.port, 80, 443],
        timeoutMs: 30_000,
      }),
    );
    const files = stack.files;
    // Observe the server-side wait loop: snapshots polled and when it ends.
    const watch = { polled: 0, ended: 0 };
    const originalWatch = files.watchProgress.bind(files);
    files.watchProgress = async function* (fileId, ctx, opts) {
      try {
        for await (const snapshot of originalWatch(fileId, ctx, opts)) {
          watch.polled += 1;
          yield snapshot;
        }
      } finally {
        watch.ended += 1;
      }
    } as Files['watchProgress'];
    const mcp = await connectInProcess(runtimeFor(files));
    const call = async (
      args: Record<string, unknown>,
      progress?: Array<{ progress: number; total?: number; message?: string }>,
    ): Promise<ToolResult> =>
      (await mcp.client.callTool(
        { name: 'import_from_url', arguments: args },
        progress ? { onprogress: (update) => progress.push(update) } : {},
      )) as ToolResult;
    try {
      // wait: the file is stored and processed (sync mode); progress strictly increases.
      const progress: Array<{
        progress: number;
        total?: number;
        message?: string;
      }> = [];
      const waited = await call(
        {
          url: `${origin.base}/dot.png`,
          wait: true,
          attrs: { source: 'mcp-test' },
        },
        progress,
      );
      const done = await assertLongResult('import_from_url', waited);
      assert.equal(done.state, 'ready');
      assert.equal(done.progress, 1);
      assert.equal(done.errorCode, null);
      const file = waited.structuredContent!.file as {
        id: string;
        name: string;
        mimeType: string;
        uploadState: string;
        attrs: Record<string, string>;
        visibility: string;
      };
      assert.equal(file.mimeType, 'image/png');
      assert.equal(file.uploadState, 'verified');
      assert.equal(file.name, 'dot.png');
      assert.deepEqual(file.attrs, { source: 'mcp-test' });
      assert.equal(file.visibility, 'private');
      const values = progress.map((item) => item.progress);
      assert.ok(values.length >= 3, String(values));
      assert.deepEqual(values.slice(0, 2), [0, 1]);
      assert.equal(values.at(-1), 3);
      for (let i = 1; i < values.length; i += 1)
        assert.ok(values[i]! > values[i - 1]!, String(values));
      for (const item of progress) assert.equal(item.total, 3);
      assert.deepEqual(
        progress.slice(0, 2).map((item) => item.message),
        ['checking URL', 'queued'],
      );
      const jobId = waited.structuredContent!.jobId;
      assert.ok(jobId === null || typeof jobId === 'string');

      // Without wait: queued at once, two progress notifications.
      const quick: Array<{ progress: number }> = [];
      const queued = await call({ url: `${origin.base}/dot.png` }, quick);
      const queuedResult = await assertLongResult('import_from_url', queued);
      assert.equal(queuedResult.state, 'queued');
      assert.equal(queuedResult.progress, null);
      assert.deepEqual(
        quick.map((item) => item.progress),
        [0, 1],
      );

      // A redirect to a private address fails the import (the redirect hop
      // does not inherit allowPrivate), the same way as over HTTP.
      const redirected = await call({
        url: `${origin.base}/redirect`,
        wait: true,
        waitSeconds: 20,
      });
      const failed = await assertLongResult('import_from_url', redirected);
      assert.equal(failed.state, 'failed');
      assert.equal(failed.errorCode, 'REMOTE_URL_BLOCKED');
      // A redirect back to loopback is refused too.
      const looped = await call({
        url: `${origin.base}/to-loopback`,
        wait: true,
        waitSeconds: 20,
      });
      const loopFailed = await assertLongResult('import_from_url', looped);
      assert.equal(loopFailed.state, 'failed');
      assert.equal(loopFailed.errorCode, 'REMOTE_URL_BLOCKED');
      // Every redirect hop runs the full URL check: scheme, credentials,
      // and the address ranges.
      const hops: ToolResult[] = [];
      for (const [pathname, code] of [
        ['/to-file', 'REMOTE_URL_SCHEME'],
        ['/to-creds', 'REMOTE_URL_CREDENTIALS'],
        ['/to-nat64', 'REMOTE_URL_BLOCKED'],
      ] as const) {
        const hop = await call({
          url: `${origin.base}${pathname}`,
          wait: true,
          waitSeconds: 20,
        });
        hops.push(hop);
        const hopFailed = await assertLongResult('import_from_url', hop);
        assert.equal(hopFailed.state, 'failed', pathname);
        assert.equal(hopFailed.errorCode, code, pathname);
      }
      assert.ok(!origin.requests.includes('/secret'));
      // Only one /dot.png request per successful import: the loopback
      // redirect target was never fetched.
      assert.equal(
        origin.requests.filter((item) => item === '/dot.png').length,
        2,
      );

      // Cancelling the call ends the server-side wait at once: the watch
      // loop returns and polls no more, while the download (5 s) goes on.
      const controller = new AbortController();
      const endedBefore = watch.ended;
      let aborted = false;
      const cancelled = mcp.client.callTool(
        {
          name: 'import_from_url',
          arguments: { url: `${origin.base}/drip`, wait: true },
        },
        {
          signal: controller.signal,
          onprogress: (update) => {
            if (update.progress > 1 && !aborted) {
              aborted = true;
              controller.abort();
            }
          },
        },
      );
      const cancelFallback = setTimeout(() => controller.abort(), 20_000);
      await assert.rejects(cancelled);
      clearTimeout(cancelFallback);
      assert.ok(aborted, 'aborted after a download progress update');
      const deadline = Date.now() + 2_000;
      while (watch.ended === endedBefore && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(watch.ended, endedBefore + 1, 'the wait loop ended');
      const polled = watch.polled;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      assert.equal(watch.polled, polled, 'no polling after the cancel');

      // A bounded wait that runs out is a timeout, not an error.
      const started = Date.now();
      const slow = await call({
        url: `${origin.base}/hang`,
        wait: true,
        waitSeconds: 1,
      });
      const timedOut = await assertLongResult('import_from_url', slow);
      assert.equal(timedOut.state, 'timeout');
      assert.ok(Date.now() - started < 10_000);

      // No URL in any structured result; no import URL in the event log.
      for (const result of [
        waited,
        queued,
        redirected,
        looped,
        slow,
        ...hops,
      ]) {
        const serialized = JSON.stringify(result.structuredContent);
        assert.ok(!serialized.includes('http'), serialized);
        assert.ok(!serialized.includes(String(origin.port)), serialized);
      }
      const events = await files.listEvents({ principal: PRINCIPAL }, {});
      assert.ok(events.events.length > 0);
      assert.ok(!JSON.stringify(events).includes(origin.base));
    } finally {
      await mcp.close();
      await origin.close();
      await files.close();
      await stack.closeEmulator();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'import_from_url: DNS rebinding is caught by the pinned connection check; the redirect limit holds',
  T,
  async () => {
    const origin = await startOrigin();
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-mcp-rebind-'));
    const stack = await startLocalStack(
      dir,
      stackOptions({
        allowPrivate: true,
        allowedPorts: [origin.port],
        maxRedirects: 0,
        timeoutMs: 30_000,
      }),
    );
    const files = stack.files;
    const HOST = 'rebind.filevora.test';
    // Answers of the resolver the URL check uses, in order; the last repeats.
    let answers: string[] = [];
    let checks = 0;
    // Any resolution outside the pinned lookup (the socket's own lookup).
    let unpinned = 0;
    const realPromiseLookup = dnsPromises.lookup;
    const realLookup = dns.lookup;
    dnsPromises.lookup = (async (hostname: string, options?: unknown) => {
      if (hostname !== HOST)
        return (realPromiseLookup as (h: string, o?: unknown) => unknown)(
          hostname,
          options,
        );
      const address = answers[Math.min(checks, answers.length - 1)]!;
      checks += 1;
      return [{ address, family: 4 }];
    }) as typeof dnsPromises.lookup;
    dns.lookup = ((hostname: string, ...rest: unknown[]) => {
      if (hostname === HOST) unpinned += 1;
      return (realLookup as (...args: unknown[]) => unknown)(hostname, ...rest);
    }) as typeof dns.lookup;
    syncBuiltinESMExports();
    const mcp = await connectInProcess(runtimeFor(files));
    const call = async (url: string): Promise<LongResult> =>
      assertLongResult(
        'import_from_url',
        (await mcp.client.callTool({
          name: 'import_from_url',
          arguments: { url, wait: true, waitSeconds: 20 },
        })) as ToolResult,
      );
    try {
      // Resolves to the origin at every check: imported, and the socket
      // connected to the checked address (no resolution of its own).
      answers = ['127.0.0.1'];
      const ok = await call(`http://${HOST}:${origin.port}/dot.png`);
      assert.equal(ok.state, 'ready');
      assert.ok(checks >= 1);
      assert.equal(unpinned, 0, 'the socket never resolved the name itself');
      assert.equal(
        origin.requests.filter((item) => item === '/dot.png').length,
        1,
      );

      // Rebinds to the metadata address after the first check: the check
      // that pins the connection refuses it; the origin is not contacted.
      checks = 0;
      answers = ['127.0.0.1', '169.254.169.254'];
      const before = origin.requests.length;
      const rebound = await call(`http://${HOST}:${origin.port}/dot.png`);
      assert.equal(rebound.state, 'failed');
      assert.equal(rebound.errorCode, 'REMOTE_URL_BLOCKED');
      assert.ok(checks >= 2, String(checks));
      assert.equal(origin.requests.length, before);
      assert.equal(unpinned, 0);

      // maxRedirects 0: the first redirect fails the import.
      const limited = await call(`${origin.base}/to-loopback`);
      assert.equal(limited.state, 'failed');
      assert.equal(limited.errorCode, 'REMOTE_URL_REDIRECT');
    } finally {
      dnsPromises.lookup = realPromiseLookup;
      dns.lookup = realLookup;
      syncBuiltinESMExports();
      await mcp.close();
      await origin.close();
      await files.close();
      await stack.closeEmulator();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

type Sql = {
  get: <T>(s: string, p?: unknown[]) => Promise<T | undefined>;
  all: <T>(s: string, p?: unknown[]) => Promise<T[]>;
  run: (s: string, p?: unknown[]) => Promise<void>;
};

async function dbOf(files: unknown): Promise<Sql> {
  return (files as { db: () => Promise<Sql> }).db();
}

test(
  'reprocess_file: failed versions only, ready versions untouched, wait with progress, isolation',
  T,
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-mcp-reprocess-'));
    const stack = await startLocalStack(dir, stackOptions(undefined));
    const files = stack.files;
    const seen: Array<Record<string, unknown>> = [];
    const original = files.reprocessFile.bind(files);
    files.reprocessFile = (async (fileId, options, ctx) => {
      seen.push({ ...options });
      return original(fileId, options, ctx);
    }) as Files['reprocessFile'];
    const mcp = await connectInProcess(runtimeFor(files));
    const call = async (
      args: Record<string, unknown>,
      progress?: number[],
    ): Promise<ToolResult> =>
      (await mcp.client.callTool(
        { name: 'reprocess_file', arguments: args },
        progress
          ? { onprogress: (update) => progress.push(update.progress) }
          : {},
      )) as ToolResult;
    try {
      const file = await uploadPng(files, PRINCIPAL, {
        filename: 'pic.png',
        preset: 'web-optimized',
      });
      const sql = await dbOf(files);
      const variants = async () =>
        sql.all<{ id: string; name: string; status: string }>(
          `SELECT id, name, status FROM variants WHERE file_id = ? ORDER BY name`,
          [file.id],
        );
      const before = await variants();
      assert.ok(before.length >= 2, JSON.stringify(before));
      assert.ok(before.every((item) => item.status === 'ready'));
      const [broken, ...kept] = before;
      await sql.run(`UPDATE variants SET status = 'failed' WHERE id = ?`, [
        broken!.id,
      ]);
      await sql.run(
        `UPDATE files SET processing_state = 'failed', updated_at = ? WHERE id = ?`,
        [new Date().toISOString(), file.id],
      );

      const progress: number[] = [];
      const result = await call({ fileId: file.id, wait: true }, progress);
      const outcome = await assertLongResult('reprocess_file', result);
      assert.equal(outcome.state, 'ready');
      assert.equal(outcome.progress, 1);
      const job = result.structuredContent!.job as {
        id: string;
        fileId: string;
        requestedBy: string;
      };
      assert.equal(job.fileId, file.id);
      assert.equal(job.requestedBy, PRINCIPAL.id);
      assert.deepEqual(progress.slice(0, 2), [0, 1]);
      assert.equal(progress.at(-1), 3);
      for (let i = 1; i < progress.length; i += 1)
        assert.ok(progress[i]! > progress[i - 1]!, String(progress));

      const after = await variants();
      // The failed version was rebuilt; the ready ones are the same rows.
      assert.ok(after.every((item) => item.status === 'ready'));
      const rebuilt = after.find((item) => item.name === broken!.name);
      assert.ok(rebuilt);
      assert.notEqual(rebuilt.id, broken!.id);
      for (const item of kept)
        assert.ok(
          after.some((row) => row.id === item.id),
          `${item.name} untouched`,
        );
      assert.deepEqual(seen, [{ onlyFailed: true }]);

      // Without wait (sync mode): the outcome of one snapshot.
      const again = await assertLongResult(
        'reprocess_file',
        await call({ fileId: file.id }),
      );
      assert.equal(again.state, 'ready');
      assert.deepEqual(seen.at(-1), { onlyFailed: true });
      const ids = (await variants()).map((item) => item.id).sort();
      assert.deepEqual(ids, after.map((item) => item.id).sort());

      // Unknown and foreign files: FILE_NOT_FOUND, no job queued.
      const foreign = await uploadPng(files, FOREIGN);
      const count = seen.length;
      for (const fileId of [foreign.id, 'file_missing']) {
        const missing = await call({ fileId });
        assert.equal(errorOf(missing)?.code, 'FILE_NOT_FOUND', fileId);
      }
      const foreignJobs = await files.listJobs(
        { principal: FOREIGN },
        { fileId: foreign.id },
      );
      assert.ok(
        foreignJobs.items.every((item) => item.requestedBy !== PRINCIPAL.id),
      );
      assert.equal(seen.length, count + 2);
      assert.ok(!JSON.stringify(result.structuredContent).includes('http'));
    } finally {
      await mcp.close();
      await files.close();
      await stack.closeEmulator();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'cancellation over spawned stdio: aborting import_from_url ends the wait; the connection keeps serving',
  T,
  async () => {
    const origin = await startOrigin();
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-mcp-cancel-'));
    const stack = await startLocalStack(dir);
    // Release the SQLite file for the child server.
    await stack.files.close();
    const mcp = await spawnMcpStdio({
      args: ['--tenant', TENANT, '--scopes', 'read,write'],
      env: stackEnv(dir, stack.emulatorUrl, {
        FILEVORA_REMOTE_ALLOW_PRIVATE: 'true',
        FILEVORA_REMOTE_ALLOWED_PORTS: String(origin.port),
        FILEVORA_REMOTE_TIMEOUT_MS: '60000',
      }),
    });
    try {
      const controller = new AbortController();
      const progress: number[] = [];
      let atAbort = -1;
      const call = mcp.client.callTool(
        {
          name: 'import_from_url',
          arguments: {
            url: `${origin.base}/drip`,
            wait: true,
            waitSeconds: 120,
          },
        },
        {
          signal: controller.signal,
          onprogress: (update) => {
            progress.push(update.progress);
            // Abort once the download is being followed (past "queued").
            if (update.progress > 1 && atAbort < 0) {
              setTimeout(() => {
                atAbort = progress.length;
                controller.abort();
              }, 300);
            }
          },
        },
      );
      const fallback = setTimeout(() => controller.abort(), 20_000);
      await assert.rejects(
        call.then((result) => {
          throw new Error(`not cancelled: ${JSON.stringify(result)}`);
        }),
        (error: Error) => !error.message.startsWith('not cancelled'),
      );
      clearTimeout(fallback);
      assert.ok(atAbort >= 2, `progress before abort: ${progress}`);
      for (let i = 1; i < progress.length; i += 1)
        assert.ok(progress[i]! > progress[i - 1]!, String(progress));
      // The same connection answers the next call promptly.
      const started = Date.now();
      const listed = await mcp.client.callTool({
        name: 'list_files',
        arguments: {},
      });
      assert.notEqual(listed.isError, true, firstText(listed));
      assert.ok(Date.now() - started < 5_000);
      // No progress for the cancelled call after the abort (the drip goes
      // on for seconds, so a still-running wait would keep reporting).
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      assert.equal(progress.length, atAbort, String(progress));
      assert.ok(!mcp.stderr().includes(origin.base), mcp.stderr());
    } finally {
      await mcp.close();
      await origin.close();
      await stack.closeEmulator();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
