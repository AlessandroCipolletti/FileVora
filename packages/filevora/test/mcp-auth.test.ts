import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  MCP_NEVER_EXPOSED,
  MCP_TOOL_SPECS,
  type McpScope,
  type McpTransportKind,
  toolSpecs,
} from '../dist/mcp/catalog.js';
import { parseMcpArgs, resolveMcpSetup } from '../dist/mcp/cli.js';
import { parseScopes, resolveStdioIdentity } from '../dist/mcp/identity.js';
import { FILEVORA_BIN, PACKAGE_ROOT, spawnMcpStdio } from './mcp-helpers.ts';

/**
 * 1.6.0 step 02a: stdio identity (`--tenant`, `--principal`, `--owner`, env),
 * scopes, and `filevora mcp --list-tools`. No services needed. Interim state:
 * the step-01 `legacy` tools are listed only without an identity (02b turns
 * them into `data` tools and rewrites these listing assertions).
 */

const T = { timeout: 30_000 };
const BLOCK = pathToFileURL(
  path.join(PACKAGE_ROOT, 'test/fixtures/block-mcp-sdk.mjs'),
).href;
const DIAG_NAMES = MCP_TOOL_SPECS.filter((spec) => spec.mode === 'diag').map(
  (spec) => spec.name,
);
const ALL_SCOPES: McpScope[] = ['read', 'write', 'delivery'];
const VALID_FLAGS =
  '--tenant, --principal, --owner, --scopes, --authorize, --upload-root, --list-tools, --json, --help';
const unknownFlag = (name: string): string =>
  `filevora mcp got unknown flag ${name}. Valid flags: ${VALID_FLAGS}.`;
const UNEXPECTED_ARGUMENT = `filevora mcp got an unexpected argument. Valid flags: ${VALID_FLAGS}.`;

/** `process.env` without any `FILEVORA_MCP_*` variable, plus `extra`. */
function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('FILEVORA_MCP_')) env[key] = value;
  }
  return { ...env, ...extra };
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Runs `filevora mcp ...args`; stdin stays open (a server would block), killed after `ms`. */
function runMcp(
  args: string[],
  options: { env?: NodeJS.ProcessEnv; ms?: number; blockSdk?: boolean } = {},
): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        ...(options.blockSdk ? ['--import', BLOCK] : []),
        FILEVORA_BIN,
        'mcp',
        ...args,
      ],
      {
        cwd: PACKAGE_ROOT,
        env: options.env ?? cleanEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    const timer = setTimeout(() => child.kill('SIGKILL'), options.ms ?? 10_000);
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

interface ListToolsJson {
  ok: boolean;
  identity: {
    tenantConfigured: boolean;
    principal: string | null;
    ownerConfigured: boolean;
  };
  scopes: string[];
  transport: string;
  tools: Array<{
    name: string;
    title: string;
    mode: string;
    scope: string | null;
    operation: string | null;
    experimental: boolean;
    annotations: Record<string, boolean>;
    inputSchema: Record<string, unknown>;
  }>;
}

async function listToolsJson(
  args: string[],
  env?: NodeJS.ProcessEnv,
): Promise<{ result: RunResult; json: ListToolsJson }> {
  const result = await runMcp(['--list-tools', '--json', ...args], {
    ...(env ? { env } : {}),
  });
  assert.equal(result.code, 0, result.stderr);
  return { result, json: JSON.parse(result.stdout) as ListToolsJson };
}

test(
  '--list-tools --json without a tenant lists the interim 12 tools',
  T,
  async () => {
    const { json } = await listToolsJson([]);
    // The documented shape (docs/reference/cli.md) is a stable contract.
    assert.deepEqual(Object.keys(json), [
      'ok',
      'identity',
      'scopes',
      'transport',
      'tools',
    ]);
    for (const tool of json.tools) {
      assert.deepEqual(
        Object.keys(tool).filter((key) => key !== 'outputSchema'),
        [
          'name',
          'title',
          'mode',
          'scope',
          'operation',
          'experimental',
          'annotations',
          'inputSchema',
        ],
        tool.name,
      );
    }
    assert.equal(json.ok, true);
    assert.equal(json.transport, 'stdio');
    assert.deepEqual(json.identity, {
      tenantConfigured: false,
      principal: null,
      ownerConfigured: false,
    });
    assert.deepEqual(json.scopes, ['read']);
    assert.deepEqual(
      json.tools.map((tool) => tool.name),
      MCP_TOOL_SPECS.map((spec) => spec.name),
    );
    assert.equal(json.tools.length, 12);
    const lookup = json.tools.find((tool) => tool.name === 'manifest_lookup');
    assert.equal(lookup?.mode, 'diag');
    assert.equal(lookup?.scope, null);
    assert.equal(lookup?.annotations.readOnlyHint, true);
    assert.equal(lookup?.inputSchema.type, 'object');
  },
);

test(
  '--list-tools works without the MCP SDK and prints a text table',
  T,
  async () => {
    const json = await runMcp(['--list-tools', '--json', '--tenant', 't1'], {
      blockSdk: true,
    });
    assert.equal(json.code, 0, json.stderr);
    const parsed = JSON.parse(json.stdout) as ListToolsJson;
    assert.equal(parsed.identity.tenantConfigured, true);
    const plain = await runMcp(['--list-tools'], { blockSdk: true });
    assert.equal(plain.code, 0, plain.stderr);
    const lines = plain.stdout.trim().split('\n');
    assert.equal(lines.length, MCP_TOOL_SPECS.length);
    assert.match(
      lines[0]!,
      /^manifest_lookup {2}- {2}\[read-only, idempotent\]$/,
    );
  },
);

test(
  '--tenant lists only diagnostic tools in this step; --scopes is parsed',
  T,
  async () => {
    const { result, json } = await listToolsJson([
      '--tenant',
      'tenant-value-7f3a',
      '--scopes',
      'delivery,read,write,read',
    ]);
    assert.equal(json.identity.tenantConfigured, true);
    assert.equal(json.identity.principal, 'mcp');
    assert.deepEqual(json.scopes, ['read', 'write', 'delivery']);
    assert.deepEqual(
      json.tools.map((tool) => tool.name),
      DIAG_NAMES,
    );
    // The tenant value is configuration data: never printed.
    assert.ok(!result.stdout.includes('tenant-value-7f3a'));
    assert.ok(!result.stderr.includes('tenant-value-7f3a'));
  },
);

test(
  'flags win over FILEVORA_MCP_* and the tenant is never printed',
  T,
  async () => {
    const env = cleanEnv({
      FILEVORA_MCP_TENANT: 'env-tenant-91c2',
      FILEVORA_MCP_PRINCIPAL: 'env-principal',
      FILEVORA_MCP_OWNER: 'env-owner-55d1',
      FILEVORA_MCP_SCOPES: 'read,write',
    });
    const fromEnv = await listToolsJson([], env);
    assert.equal(fromEnv.json.identity.tenantConfigured, true);
    assert.equal(fromEnv.json.identity.principal, 'env-principal');
    assert.equal(fromEnv.json.identity.ownerConfigured, true);
    assert.deepEqual(fromEnv.json.scopes, ['read', 'write']);
    const flagged = await listToolsJson(
      [
        '--tenant',
        'flag-tenant-0b7e',
        '--principal',
        'flag-principal',
        '--scopes',
        'read',
      ],
      env,
    );
    assert.equal(flagged.json.identity.principal, 'flag-principal');
    assert.deepEqual(flagged.json.scopes, ['read']);
    for (const output of [fromEnv.result, flagged.result]) {
      for (const secret of [
        'env-tenant-91c2',
        'flag-tenant-0b7e',
        'env-owner-55d1',
      ]) {
        assert.ok(!output.stdout.includes(secret), secret);
        assert.ok(!output.stderr.includes(secret), secret);
      }
    }
  },
);

test(
  'invalid identity or scope flags exit 1 with INVALID_CONFIG',
  { timeout: 120_000 },
  async () => {
    const cases: Array<{
      args: string[];
      message: string;
      env?: NodeJS.ProcessEnv;
    }> = [
      {
        args: ['--scopes', 'admin'],
        message: '--scopes accepts read, write, delivery.',
      },
      {
        args: ['--scopes', 'read,admin'],
        message: '--scopes accepts read, write, delivery.',
      },
      {
        args: ['--owner', 'o1'],
        message: '--owner and --principal need --tenant.',
      },
      {
        args: ['--principal', 'p1'],
        message: '--owner and --principal need --tenant.',
      },
      { args: ['--tenant'], message: '--tenant needs a value.' },
      {
        args: ['--tenant', '--scopes', 'read'],
        message: '--tenant needs a value.',
      },
      {
        args: ['--tenant', 'a', '--tenant', 'b'],
        message: '--tenant is given twice.',
      },
      {
        args: ['--tenant', 'x'.repeat(257)],
        message:
          '--tenant must be 1 to 256 characters without control characters.',
      },
      {
        args: ['--tenant', 't1', '--owner', 'o\u0007'],
        message:
          '--owner must be 1 to 256 characters without control characters.',
      },
      {
        args: ['--authorize', './policy.mjs'],
        message: '--authorize is not supported yet',
      },
      // A typo never starts a server without the intended identity.
      { args: ['--tenat', 'acme'], message: unknownFlag('--tenat') },
      { args: ['--tenat=acme-7c1d'], message: unknownFlag('--tenat') },
      { args: ['--config', 'x.json'], message: unknownFlag('--config') },
      { args: ['--list-tools=yes'], message: unknownFlag('--list-tools') },
      { args: ['-t', 'acme'], message: unknownFlag('-t') },
      { args: ['acme-7c1d'], message: UNEXPECTED_ARGUMENT },
      { args: ['--tenant', 'a', 'b'], message: UNEXPECTED_ARGUMENT },
      {
        args: [],
        env: cleanEnv({ FILEVORA_MCP_OWNER: 'o1' }),
        message:
          'FILEVORA_MCP_OWNER and FILEVORA_MCP_PRINCIPAL need FILEVORA_MCP_TENANT.',
      },
      {
        args: [],
        env: cleanEnv({ FILEVORA_MCP_SCOPES: 'admin' }),
        message: 'FILEVORA_MCP_SCOPES accepts read, write, delivery.',
      },
    ];
    // Serving and listing both refuse: never a server with a dropped setting.
    const runs = cases.flatMap((item) =>
      [[], ['--list-tools']].map((extra) => ({ item, extra })),
    );
    // Bounded concurrency keeps this test fast under full-suite load.
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < runs.length) {
        const { item, extra } = runs[next++]!;
        const result = await runMcp([...item.args, ...extra], {
          ...(item.env ? { env: item.env } : {}),
          ms: 20_000,
        });
        const label = `${item.args.join(' ')} ${extra.join(' ')}`;
        assert.equal(result.code, 1, label);
        assert.equal(result.stdout, '', label);
        assert.equal(result.stderr, `INVALID_CONFIG: ${item.message}\n`, label);
        assert.ok(!result.stderr.includes('acme'), label);
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));
    const json = await runMcp(['--list-tools', '--json', '--scopes', 'admin']);
    assert.equal(json.code, 1);
    const body = JSON.parse(json.stdout) as {
      ok: boolean;
      error: { code: string };
    };
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'INVALID_CONFIG');
  },
);

test(
  'filevora mcp --help prints usage and exits without serving',
  T,
  async () => {
    const result = await runMcp(['--help'], { ms: 5_000 });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /filevora mcp --tenant <id>/);
    assert.match(result.stdout, /filevora mcp --list-tools/);
  },
);

test(
  'official client with --tenant: tools/list has diagnostics only, never a never-exposed tool',
  T,
  async () => {
    const mcp = await spawnMcpStdio({
      args: ['--tenant', 't1', '--scopes', 'read,write,delivery'],
      env: cleanEnv(),
    });
    try {
      const { tools } = await mcp.client.listTools();
      const names = tools.map((tool) => tool.name);
      assert.deepEqual(names, DIAG_NAMES);
      for (const name of MCP_NEVER_EXPOSED.tools) {
        assert.ok(!names.includes(name), name);
      }
      // A legacy tool is not registered once a tenant is configured.
      await assert.rejects(
        mcp.client.callTool({
          name: 'list_jobs',
          arguments: { tenantId: 'other' },
        }),
      );
    } finally {
      await mcp.close();
    }
  },
);

test(
  'official client without a tenant keeps the step-01 tools',
  T,
  async () => {
    const mcp = await spawnMcpStdio({ env: cleanEnv() });
    try {
      const { tools } = await mcp.client.listTools();
      assert.deepEqual(
        tools.map((tool) => tool.name),
        MCP_TOOL_SPECS.map((spec) => spec.name),
      );
    } finally {
      await mcp.close();
    }
  },
);

function subsets<T>(items: readonly T[]): T[][] {
  return items.reduce<T[][]>(
    (all, item) => [...all, ...all.map((set) => [...set, item])],
    [[]],
  );
}

test('never-exposed tools and operations are absent in every identity, scope, and transport', () => {
  const never = new Set<string>(MCP_NEVER_EXPOSED.tools);
  const neverOps = new Set<string>(MCP_NEVER_EXPOSED.operations);
  for (const spec of MCP_TOOL_SPECS) {
    assert.ok(!never.has(spec.name), spec.name);
    if (spec.operation) assert.ok(!neverOps.has(spec.operation), spec.name);
  }
  const transports: Array<McpTransportKind | undefined> = [
    'stdio',
    'http',
    undefined,
  ];
  for (const identity of [true, false]) {
    for (const scopes of subsets(ALL_SCOPES)) {
      for (const transport of transports) {
        const specs = toolSpecs({
          identity,
          scopes,
          ...(transport ? { transport } : {}),
        });
        for (const spec of specs) {
          assert.ok(!never.has(spec.name), spec.name);
          if (spec.operation)
            assert.ok(!neverOps.has(spec.operation), spec.name);
        }
      }
    }
  }
});

test('toolSpecs: scopes filter data tools, identity drops interim legacy tools', () => {
  for (const identity of [true, false]) {
    for (const scopes of subsets(ALL_SCOPES)) {
      for (const transport of ['stdio', 'http'] as const) {
        const specs = toolSpecs({ identity, scopes, transport });
        for (const spec of specs) {
          assert.ok(spec.transports.includes(transport), spec.name);
          if (spec.mode === 'data') {
            assert.ok(
              spec.scope !== null && scopes.includes(spec.scope),
              spec.name,
            );
          }
          if (identity) assert.notEqual(spec.mode, 'legacy', spec.name);
        }
        // Every diag tool served on the transport is always listed.
        for (const spec of MCP_TOOL_SPECS) {
          if (spec.mode === 'diag' && spec.transports.includes(transport)) {
            assert.ok(specs.includes(spec), spec.name);
          }
          if (
            spec.mode === 'data' &&
            spec.scope === 'write' &&
            !scopes.includes('write')
          ) {
            assert.ok(!specs.includes(spec), spec.name);
          }
        }
      }
    }
  }
  assert.deepEqual(
    toolSpecs({ identity: true, scopes: ALL_SCOPES, transport: 'http' }).map(
      (spec) => spec.name,
    ),
    ['manifest_lookup'],
  );
});

test('parseScopes and resolveStdioIdentity', () => {
  assert.deepEqual(parseScopes(undefined, ['read']), ['read']);
  assert.deepEqual(parseScopes(' write , read ', []), ['read', 'write']);
  assert.deepEqual(parseScopes(['delivery', 'delivery'], []), ['delivery']);
  assert.throws(() => parseScopes('admin', []), { code: 'INVALID_CONFIG' });
  assert.throws(() => parseScopes(' , ', []), { code: 'INVALID_CONFIG' });

  assert.equal(resolveStdioIdentity({ flags: {}, config: null }), null);
  assert.deepEqual(
    resolveStdioIdentity({ flags: { tenant: 't1' }, config: null }),
    { principal: { id: 'mcp', tenantId: 't1' }, source: 'stdio-config' },
  );
  assert.deepEqual(
    resolveStdioIdentity({
      flags: { tenant: 'flag', owner: 'o-flag' },
      config: { mcp: { tenant: 'cfg', principal: 'p-cfg', owner: 'o-cfg' } },
    }),
    {
      principal: { id: 'p-cfg', tenantId: 'flag' },
      ownerId: 'o-flag',
      source: 'stdio-config',
    },
  );
  assert.throws(
    () => resolveStdioIdentity({ flags: { owner: 'o1' }, config: null }),
    {
      code: 'INVALID_CONFIG',
      message: '--owner and --principal need --tenant.',
    },
  );
  assert.throws(
    () => resolveStdioIdentity({ flags: { tenant: '' }, config: null }),
    { code: 'INVALID_CONFIG' },
  );
});

test('parseMcpArgs and resolveMcpSetup', () => {
  assert.deepEqual(
    parseMcpArgs(['--tenant=t1', '--scopes', 'read', '--list-tools']),
    {
      listTools: true,
      help: false,
      tenant: 't1',
      scopes: 'read',
    },
  );
  assert.throws(() => parseMcpArgs(['--owner=']), { code: 'INVALID_CONFIG' });
  assert.throws(() => parseMcpArgs(['--Tenant', 't1']), {
    code: 'INVALID_CONFIG',
    message: unknownFlag('--Tenant'),
  });
  assert.throws(() => parseMcpArgs(['--tenant', 't1', 'extra']), {
    code: 'INVALID_CONFIG',
    message: UNEXPECTED_ARGUMENT,
  });
  // A long or odd "flag" is not repeated (it might carry a value).
  assert.throws(() => parseMcpArgs([`--${'x'.repeat(60)}`]), {
    message: UNEXPECTED_ARGUMENT,
  });
  const setup = resolveMcpSetup(
    { listTools: false, help: false, tenant: 'flag', uploadRoot: '/srv/in' },
    { FILEVORA_MCP_TENANT: 'env', FILEVORA_MCP_UPLOAD_ROOT: '/srv/env' },
  );
  assert.equal(setup.identity?.principal.tenantId, 'flag');
  assert.equal(setup.mcp.uploadRoot, '/srv/in');
  assert.deepEqual(setup.scopes, ['read']);
  assert.deepEqual(setup.overlay, {
    mcp: { tenant: 'flag', uploadRoot: '/srv/in' },
  });
});
