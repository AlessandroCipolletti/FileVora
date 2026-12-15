import assert from 'node:assert/strict';
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { type AddressInfo, createServer, type Socket } from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/server';
import {
  MCP_NEVER_EXPOSED,
  MCP_PROTOCOL_VERSIONS,
  MCP_TOOL_SPECS,
  toolSpecs,
} from '../dist/mcp/catalog.js';
import { readManifest } from '../dist/manifest/index.js';
import { FILEVORA_VERSION } from '../dist/version.js';
import { FILEVORA_BIN, PACKAGE_ROOT, spawnMcpStdio } from './mcp-helpers.ts';

/**
 * 1.6.0 step 01: `filevora mcp` on the official SDK, driven by the official
 * client (prompt tests 1 and 2). No services needed.
 */

const T = { timeout: 30_000 };
const MODERN = MCP_PROTOCOL_VERSIONS.modern[0];
const SLOW_SERVER = path.join(
  PACKAGE_ROOT,
  'test/fixtures/mcp-slow-server.mjs',
);

function firstText(result: { content: unknown }): string {
  return (result.content as Array<{ text?: string }>)[0]?.text ?? '';
}

/** Drop SGR color sequences so marker checks do not depend on FORCE_COLOR. */
function visible(text: string): string {
  const csi = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*m`, 'g');
  return text.replace(csi, '');
}

function manifestSection(section: string): unknown {
  return section
    .split('.')
    .reduce<unknown>(
      (current, key) =>
        current && typeof current === 'object'
          ? (current as Record<string, unknown>)[key]
          : undefined,
      readManifest(),
    );
}

test('catalog: unique names, no never-exposed tool or operation', () => {
  const names = MCP_TOOL_SPECS.map((spec) => spec.name);
  assert.equal(new Set(names).size, names.length);
  for (const spec of MCP_TOOL_SPECS) {
    assert.ok(!MCP_NEVER_EXPOSED.tools.includes(spec.name), spec.name);
    if (spec.operation)
      assert.ok(!MCP_NEVER_EXPOSED.operations.includes(spec.operation));
    assert.equal(spec.inputSchema.type, 'object');
    assert.equal(
      spec.description.startsWith('[Experimental]'),
      spec.experimental,
      spec.name,
    );
  }
});

test('legacy client initializes while stdin stays open', T, async () => {
  const mcp = await spawnMcpStdio();
  try {
    assert.equal(mcp.client.getProtocolEra(), 'legacy');
    const { tools } = await mcp.client.listTools();
    // Default scope `read`: the diagnostics plus the read data tools.
    assert.deepEqual(
      tools.map((tool) => tool.name),
      toolSpecs({ scopes: ['read'], transport: 'stdio' }).map(
        (spec) => spec.name,
      ),
    );
    const doctor = tools.find((tool) => tool.name === 'doctor');
    assert.equal(doctor?.annotations?.readOnlyHint, false);
    assert.equal(doctor?.title, 'Run filevora doctor');
    const result = await mcp.client.callTool({
      name: 'manifest_lookup',
      arguments: { section: 'catalog.progress' },
    });
    assert.notEqual(result.isError, true);
    assert.deepEqual(
      JSON.parse(firstText(result)),
      manifestSection('catalog.progress'),
    );
  } finally {
    await mcp.close();
  }
});

test(
  'tool schemas are validated over the wire (diagnostics take no arguments)',
  T,
  async () => {
    const env = { ...process.env };
    delete env.FILEVORA_GEMINI_API_KEY;
    const mcp = await spawnMcpStdio({ env });
    try {
      const status = await mcp.client.callTool({
        name: 'descriptions_status',
        arguments: {},
      });
      assert.notEqual(status.isError, true, firstText(status));
      assert.equal(
        (JSON.parse(firstText(status)) as { ready: boolean }).ready,
        false,
      );
      assert.equal(
        (status.structuredContent as { ready: boolean }).ready,
        false,
      );
      // A missing required property fails input validation (an error result).
      const missing = await mcp.client.callTool({
        name: 'get_job',
        arguments: {},
      });
      assert.equal(missing.isError, true);
      assert.match(firstText(missing), /jobId is required\./);
    } finally {
      await mcp.close();
    }
  },
);

test('legacy negotiation: protocol version and serverInfo', T, async () => {
  const mcp = await spawnMcpStdio();
  try {
    const negotiated = mcp.client.getNegotiatedProtocolVersion();
    assert.ok(
      (MCP_PROTOCOL_VERSIONS.legacy as readonly string[]).includes(
        negotiated ?? '',
      ),
      String(negotiated),
    );
    assert.equal(negotiated, MCP_PROTOCOL_VERSIONS.legacy[0]);
    const pkg = JSON.parse(
      readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'),
    ) as { version: string };
    const info = mcp.client.getServerVersion();
    assert.equal(info?.name, 'filevora');
    assert.equal(info?.version, FILEVORA_VERSION);
    assert.equal(info?.version, pkg.version);
    // The SDK adds `listChanged: true` to the tools capability.
    assert.ok(mcp.client.getServerCapabilities()?.tools);
  } finally {
    await mcp.close();
  }
});

test(
  'modern client (pinned 2026-07-28) lists, calls, and discovers',
  T,
  async () => {
    const mcp = await spawnMcpStdio({
      clientOptions: { versionNegotiation: { mode: { pin: MODERN } } },
    });
    try {
      assert.equal(mcp.client.getProtocolEra(), 'modern');
      assert.equal(mcp.client.getNegotiatedProtocolVersion(), MODERN);
      assert.equal(mcp.client.getServerVersion()?.version, FILEVORA_VERSION);
      const { tools } = await mcp.client.listTools();
      assert.equal(
        tools.length,
        toolSpecs({ scopes: ['read'], transport: 'stdio' }).length,
      );
      const result = await mcp.client.callTool({
        name: 'manifest_lookup',
        arguments: { section: 'version' },
      });
      assert.equal(JSON.parse(firstText(result)), FILEVORA_VERSION);
      // `server/discover` lists the modern revisions only; the legacy ones are
      // negotiated through `initialize` (the SDK's SUPPORTED_PROTOCOL_VERSIONS).
      const discovered = await mcp.client.discover();
      assert.deepEqual(
        new Set(discovered.supportedVersions),
        new Set(MCP_PROTOCOL_VERSIONS.modern),
      );
      assert.deepEqual(
        [...MCP_PROTOCOL_VERSIONS.legacy],
        [...SUPPORTED_PROTOCOL_VERSIONS],
      );
    } finally {
      await mcp.close();
    }
  },
);

test('ten concurrent calls resolve with their own sections', T, async () => {
  const sections = [
    'catalog.schema',
    'catalog.exports',
    'catalog.endpoints',
    'catalog.config',
    'catalog.env',
    'catalog.errors',
    'catalog.progress',
    'catalog.telemetry',
    'features',
    'version',
  ];
  const mcp = await spawnMcpStdio();
  try {
    const started = Date.now();
    const results = await Promise.all(
      sections.map((section) =>
        mcp.client.callTool({
          name: 'manifest_lookup',
          arguments: { section },
        }),
      ),
    );
    assert.ok(Date.now() - started < 10_000);
    results.forEach((result, index) => {
      const section = sections[index] ?? '';
      assert.deepEqual(
        JSON.parse(firstText(result)),
        manifestSection(section),
        section,
      );
    });
  } finally {
    await mcp.close();
  }
});

test('ping answers in the legacy era', T, async () => {
  const mcp = await spawnMcpStdio();
  try {
    assert.deepEqual(await mcp.client.ping(), {});
  } finally {
    await mcp.close();
  }
});

for (const era of ['legacy', 'modern'] as const) {
  test(
    `${era} era: cancellation reaches the handler; progress is strictly increasing`,
    T,
    async () => {
      const mcp = await spawnMcpStdio({
        script: SLOW_SERVER,
        ...(era === 'modern'
          ? { clientOptions: { versionNegotiation: { mode: { pin: MODERN } } } }
          : {}),
      });
      try {
        assert.equal(mcp.client.getProtocolEra(), era);
        const controller = new AbortController();
        const progress: number[] = [];
        const call = mcp.client.callTool(
          { name: 'slow', arguments: {} },
          {
            signal: controller.signal,
            onprogress: (update) => {
              progress.push(update.progress);
              // Cancel once the handler is demonstrably running (a modern
              // pinned client sends the call before the server has started).
              if (progress.length === 3) controller.abort();
            },
          },
        );
        const fallback = setTimeout(() => controller.abort(), 5_000);
        await assert.rejects(call);
        clearTimeout(fallback);
        const deadline = Date.now() + 2_000;
        while (!mcp.stderr().includes('aborted') && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        assert.match(mcp.stderr(), /aborted/);
        assert.ok(progress.length >= 3, `progress arrived: ${progress}`);
        for (let i = 1; i < progress.length; i += 1)
          assert.ok(
            (progress[i] ?? 0) > (progress[i - 1] ?? 0),
            String(progress),
          );
      } finally {
        await mcp.close();
      }
    },
  );
}

/** Raw child (no client): stdout lines collected, killed by `stop()`. */
function spawnRaw(
  env: NodeJS.ProcessEnv = process.env,
  nodeArgs: string[] = [],
) {
  const child: ChildProcessWithoutNullStreams = spawn(
    process.execPath,
    [...nodeArgs, FILEVORA_BIN, 'mcp'],
    { cwd: PACKAGE_ROOT, env, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const lines: string[] = [];
  let pending = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    pending += chunk.toString('utf8');
    let index = pending.indexOf('\n');
    while (index !== -1) {
      lines.push(pending.slice(0, index));
      pending = pending.slice(index + 1);
      index = pending.indexOf('\n');
    }
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  const exited = new Promise<number | null>((resolve) => {
    child.once('exit', (code) => resolve(code));
  });
  const send = (message: unknown): void => {
    child.stdin.write(`${JSON.stringify(message)}\n`);
  };
  const responses = () =>
    lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((message) => 'id' in message);
  const waitForResponses = async (count: number, ms: number) => {
    const deadline = Date.now() + ms;
    while (responses().length < count && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return responses();
  };
  const stop = (): void => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL');
  };
  return {
    child,
    lines,
    send,
    waitForResponses,
    exited,
    stop,
    stderr: () => stderr,
    rawTail: () => pending,
  };
}

const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'raw', version: '0' },
  },
};

test('stdout carries only JSON-RPC lines; stdin EOF exits 0', T, async () => {
  const raw = spawnRaw();
  try {
    raw.send(INITIALIZE);
    raw.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    raw.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    raw.send({ jsonrpc: '2.0', id: 3, method: 'ping' });
    const responses = await raw.waitForResponses(3, 10_000);
    assert.equal(responses.length, 3, raw.stderr());
    const init = responses.find((message) => message.id === 1) as {
      result: { protocolVersion: string; serverInfo: { version: string } };
    };
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.equal(init.result.serverInfo.version, FILEVORA_VERSION);
    for (const line of raw.lines) {
      const parsed = JSON.parse(line) as { jsonrpc?: string };
      assert.equal(parsed.jsonrpc, '2.0');
    }
    assert.equal(raw.rawTail(), '');
    raw.child.stdin.end();
    const code = await Promise.race([
      raw.exited,
      new Promise<'timeout'>((resolve) =>
        setTimeout(() => resolve('timeout'), 5_000),
      ),
    ]);
    assert.equal(code, 0);
  } finally {
    raw.stop();
  }
});

test(
  'doctor with a broken config writes diagnostics to stderr only',
  T,
  async () => {
    const raw = spawnRaw({
      ...process.env,
      FILEVORA_DATABASE_URL: 'nope://broken',
      FILEVORA_S3_BUCKET: '',
    });
    try {
      raw.send(INITIALIZE);
      raw.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      raw.send({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'doctor', arguments: {} },
      });
      const responses = await raw.waitForResponses(2, 20_000);
      assert.equal(responses.length, 2, raw.stderr());
      const doctor = responses.find((message) => message.id === 2) as {
        result: { content: Array<{ text: string }> };
      };
      assert.ok(doctor.result.content[0]?.text);
      for (const line of raw.lines) {
        assert.equal((JSON.parse(line) as { jsonrpc?: string }).jsonrpc, '2.0');
      }
      assert.equal(raw.rawTail(), '');
      raw.child.stdin.end();
      const code = await Promise.race([
        raw.exited,
        new Promise<'timeout'>((resolve) =>
          setTimeout(() => resolve('timeout'), 5_000),
        ),
      ]);
      assert.equal(code, 0);
    } finally {
      raw.stop();
    }
  },
);

test(
  'Content-Length framing is not accepted and does not crash the server',
  T,
  async () => {
    const raw = spawnRaw();
    try {
      raw.child.stdin.write('Content-Length: 120\r\n\r\n');
      raw.send(INITIALIZE);
      raw.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      raw.send({ jsonrpc: '2.0', id: 2, method: 'ping' });
      const responses = await raw.waitForResponses(2, 10_000);
      assert.deepEqual(
        responses.map((message) => message.id).sort(),
        [1, 2],
        raw.stderr(),
      );
      assert.equal(raw.child.exitCode, null);
      for (const line of raw.lines) {
        assert.equal((JSON.parse(line) as { jsonrpc?: string }).jsonrpc, '2.0');
      }
    } finally {
      raw.stop();
    }
  },
);

/** Resolves with the exit code, or `'timeout'` after `ms`. */
function exitWithin(
  exited: Promise<number | null>,
  ms: number,
): Promise<number | null | 'timeout'> {
  return Promise.race([
    exited,
    new Promise<'timeout'>((resolve) =>
      setTimeout(() => resolve('timeout'), ms),
    ),
  ]);
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  test(`${signal} closes the server with exit code 0`, T, async () => {
    const raw = spawnRaw();
    try {
      raw.send(INITIALIZE);
      const responses = await raw.waitForResponses(1, 10_000);
      assert.equal(responses.length, 1, raw.stderr());
      raw.child.kill(signal);
      assert.equal(await exitWithin(raw.exited, 5_000), 0, raw.stderr());
      for (const line of raw.lines) {
        assert.equal((JSON.parse(line) as { jsonrpc?: string }).jsonrpc, '2.0');
      }
    } finally {
      raw.stop();
    }
  });
}

test(
  'console output from dependencies goes to stderr, never stdout',
  T,
  async () => {
    const raw = spawnRaw(process.env, [
      '--import',
      path.join(PACKAGE_ROOT, 'test/fixtures/console-noise.mjs'),
    ]);
    try {
      raw.send(INITIALIZE);
      raw.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      const deadline = Date.now() + 10_000;
      const stderr = () => visible(raw.stderr());
      while (!stderr().includes('noise: count') && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      raw.send({ jsonrpc: '2.0', id: 2, method: 'ping' });
      const responses = await raw.waitForResponses(2, 10_000);
      assert.equal(responses.length, 2, raw.stderr());
      for (const marker of [
        'noise: log',
        'noise: info',
        'noise: debug',
        "noise: 'dir'",
        "'table'",
        'noise: count',
      ])
        assert.ok(stderr().includes(marker), `${marker}\n${raw.stderr()}`);
      for (const line of raw.lines) {
        assert.equal((JSON.parse(line) as { jsonrpc?: string }).jsonrpc, '2.0');
      }
      assert.equal(raw.rawTail(), '');
    } finally {
      raw.stop();
    }
  },
);

test(
  'a tool call still running when stdin closes does not keep the process alive',
  { timeout: 40_000 },
  async () => {
    // A database and Redis that accept connections and never answer: the
    // `get_usage` call (server-configured tenant) hangs inside the driver.
    const sockets = new Set<Socket>();
    const silent = createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => undefined);
    });
    await new Promise<void>((resolve) =>
      silent.listen(0, '127.0.0.1', resolve),
    );
    const { port } = silent.address() as AddressInfo;
    const raw = spawnRaw({
      ...process.env,
      FILEVORA_MCP_TENANT: 'tenant_hang',
      FILEVORA_DATABASE_URL: `postgres://u:p@127.0.0.1:${port}/db`,
      REDIS_URL: `redis://127.0.0.1:${port}`,
      FILEVORA_S3_ENDPOINT: `http://127.0.0.1:${port}`,
      FILEVORA_S3_BUCKET: 'hang',
      FILEVORA_S3_REGION: 'us-east-1',
      FILEVORA_S3_ACCESS_KEY_ID: 'hang',
      FILEVORA_S3_SECRET_ACCESS_KEY: 'hang',
    });
    try {
      raw.send(INITIALIZE);
      raw.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      raw.send({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'get_usage', arguments: {} },
      });
      const responses = await raw.waitForResponses(1, 10_000);
      assert.equal(responses.length, 1, JSON.stringify(raw.lines));
      // Let the call reach the silent server.
      const deadline = Date.now() + 10_000;
      while (sockets.size === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.ok(sockets.size > 0, `the call never connected: ${raw.stderr()}`);
      raw.child.stdin.end();
      assert.equal(await exitWithin(raw.exited, 10_000), 0, raw.stderr());
    } finally {
      raw.stop();
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => silent.close(resolve));
    }
  },
);

for (const era of ['legacy', 'modern'] as const) {
  test(
    `${era} era: a FileSdkError is an isError result with structuredContent.error; an unknown tool is a protocol error`,
    T,
    async () => {
      const mcp = await spawnMcpStdio(
        era === 'modern'
          ? { clientOptions: { versionNegotiation: { mode: { pin: MODERN } } } }
          : {},
      );
      try {
        assert.equal(mcp.client.getProtocolEra(), era);
        // No tenant configured: a data tool answers MCP_IDENTITY_REQUIRED.
        const result = await mcp.client.callTool({
          name: 'list_files',
          arguments: {},
        });
        assert.equal(result.isError, true);
        assert.match(firstText(result), /^MCP_IDENTITY_REQUIRED: /);
        const error = (
          result.structuredContent as {
            error?: {
              code: string;
              retryable: boolean;
              documentationPath: string;
            };
          }
        ).error;
        assert.equal(error?.code, 'MCP_IDENTITY_REQUIRED');
        assert.equal(error?.retryable, false);
        assert.equal(
          error?.documentationPath,
          'docs/errors/MCP_IDENTITY_REQUIRED.md',
        );
        await assert.rejects(
          mcp.client.callTool({ name: 'no_such_tool', arguments: {} }),
          /no_such_tool/,
        );
      } finally {
        await mcp.close();
      }
    },
  );
}
