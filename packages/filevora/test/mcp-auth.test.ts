import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { runDoctor } from '../dist/diagnostics/doctor.js';
import {
  MCP_IDENTITY_REQUIRED_PREFIX,
  MCP_NEVER_EXPOSED,
  MCP_REMOVED_ARGUMENT_HINT,
  MCP_TOOL_SPECS,
  type McpScope,
  type McpTransportKind,
  toolSpecs,
} from '../dist/mcp/catalog.js';
import { parseMcpArgs, resolveMcpSetup } from '../dist/mcp/cli.js';
import { parseScopes, resolveStdioIdentity } from '../dist/mcp/identity.js';
import { startLocalStack } from './local-stack.ts';
import {
  FILEVORA_BIN,
  firstText,
  PACKAGE_ROOT,
  serverEnv,
  spawnMcpStdio,
  stackEnv,
} from './mcp-helpers.ts';

/**
 * 1.6.0 steps 02a/02b: stdio identity (`--tenant`, `--principal`, `--owner`,
 * env), scopes, `filevora mcp --list-tools`, the identity rule (data tools
 * without a tenant answer `MCP_IDENTITY_REQUIRED`; `tenantId`/`ownerId`/`env`
 * arguments are refused), and the `--authorize` hook. The stack tests need
 * `REDIS_URL`.
 */

const T = { timeout: 30_000 };
const BLOCK = pathToFileURL(
  path.join(PACKAGE_ROOT, 'test/fixtures/block-mcp-sdk.mjs'),
).href;
const ALL_SCOPES: McpScope[] = ['read', 'write', 'delivery'];
const stdioNames = (scopes: McpScope[]): string[] =>
  toolSpecs({ scopes, transport: 'stdio' }).map((spec) => spec.name);
const fixture = (name: string): string =>
  path.join(PACKAGE_ROOT, 'test/fixtures', name);

/** Valid arguments for every data tool (they pass input validation). */
const DATA_CALLS: Record<string, Record<string, unknown>> = {
  list_files: {},
  get_file: { fileId: 'file_missing' },
  find_duplicates: { fileId: 'file_missing' },
  semantic_search_files: { query: 'dogs' },
  describe_file: { fileId: 'file_missing' },
  get_usage: {},
  list_jobs: {},
  get_job: { jobId: 'job_missing' },
  list_events: {},
  retry_job: { jobId: 'job_missing' },
  get_hls_info: { fileId: 'file_missing' },
  create_text_file: { text: 'authorize-check' },
  set_tags: { fileId: 'file_missing', tags: [{ tag: 'a' }] },
  set_attrs: { fileId: 'file_missing', attrs: { a: 'b' } },
  set_visibility: { fileId: 'file_missing', visibility: 'private' },
  set_focus: { fileId: 'file_missing', x: 0.5, y: 0.5 },
  trash_file: { fileId: 'file_missing' },
  restore_file: { fileId: 'file_missing' },
  import_from_url: { url: 'http://127.0.0.1/authorize-check.png' },
  reprocess_file: { fileId: 'file_missing' },
  bulk_update_files: {
    fileIds: ['file_missing'],
    tags: [{ tag: 'mcp-check' }],
  },
  create_archive_url: { fileIds: ['file_missing'] },
  get_delivery_url: { fileId: 'file_missing' },
  get_hls_url: { fileId: 'file_missing' },
};
/** The seven tools that took `tenantId` in 1.5.0. */
const FORMER_TENANT_TOOLS = [
  'semantic_search_files',
  'get_usage',
  'list_jobs',
  'get_job',
  'list_events',
  'retry_job',
  'get_hls_info',
];
/** The authorize operation of each converted data tool (master plan section 5). */
const DATA_OPERATIONS: Record<string, string> = {
  list_files: 'file.list',
  get_file: 'file.read',
  find_duplicates: 'file.read',
  semantic_search_files: 'file.list',
  describe_file: 'process.request',
  get_usage: 'usage.read',
  list_jobs: 'jobs.read',
  get_job: 'jobs.read',
  list_events: 'events.read',
  retry_job: 'jobs.retry',
  get_hls_info: 'file.read',
  create_text_file: 'file.import',
  set_tags: 'file.visibility',
  set_attrs: 'file.visibility',
  set_visibility: 'file.visibility',
  set_focus: 'file.focus',
  trash_file: 'file.trash',
  restore_file: 'file.restore',
  import_from_url: 'file.import',
  reprocess_file: 'files.reprocess',
  bulk_update_files: 'bulk.tags',
  create_archive_url: 'archive.create',
  get_delivery_url: 'delivery.sign',
  get_hls_url: 'delivery.sign',
};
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
  '--list-tools --json without a tenant lists the diagnostics and the read data tools',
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
      stdioNames(['read']),
    );
    // Data tools stay listed without a tenant (they answer MCP_IDENTITY_REQUIRED).
    assert.ok(json.tools.some((tool) => tool.mode === 'data'));
    assert.ok(!json.tools.some((tool) => tool.name === 'retry_job'));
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
    assert.equal(lines.length, stdioNames(['read']).length);
    assert.match(
      lines[0]!,
      /^manifest_lookup {2}- {2}\[read-only, idempotent\]$/,
    );
  },
);

test(
  '--tenant with every scope lists every stdio tool; --scopes is parsed',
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
      stdioNames(ALL_SCOPES),
    );
    const retry = json.tools.find((tool) => tool.name === 'retry_job');
    assert.equal(retry?.mode, 'data');
    assert.equal(retry?.scope, 'write');
    assert.equal(retry?.operation, 'jobs.retry');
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
        args: ['--authorize', './test/fixtures/mcp-authorize-bad.mjs'],
        message: '--authorize module must export an authorize(input) function.',
      },
      {
        args: ['--authorize', './test/fixtures/acme-no-such-module.mjs'],
        message: '--authorize module could not be loaded.',
      },
      // Only a path or a file: URL: never a package, builtin, or data: URL.
      ...[
        'node:fs',
        '@modelcontextprotocol/server',
        'data:text/javascript,export const authorize = () => true',
        'https://example.invalid/authorize.mjs',
      ].map((specifier) => ({
        args: ['--authorize', specifier],
        message: '--authorize module could not be loaded.',
      })),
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
  'official client with --tenant: every granted tool, plain descriptions, never a never-exposed tool',
  T,
  async () => {
    const mcp = await spawnMcpStdio({
      args: ['--tenant', 't1', '--scopes', 'read,write,delivery'],
      env: cleanEnv(),
    });
    try {
      const { tools } = await mcp.client.listTools();
      const names = tools.map((tool) => tool.name);
      assert.deepEqual(names, stdioNames(ALL_SCOPES));
      for (const name of MCP_NEVER_EXPOSED.tools) {
        assert.ok(!names.includes(name), name);
      }
      for (const tool of tools) {
        const spec = MCP_TOOL_SPECS.find((item) => item.name === tool.name);
        assert.equal(tool.description, spec?.description, tool.name);
        assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
        assert.ok(!('tenantId' in (tool.inputSchema.properties ?? {})));
      }
    } finally {
      await mcp.close();
    }
  },
);

test(
  'no identity: data tools are listed with the prefix and every call is MCP_IDENTITY_REQUIRED without touching the database',
  T,
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-mcp-noid-'));
    const dbPath = path.join(dir, 'never.sqlite');
    const mcp = await spawnMcpStdio({
      args: ['--scopes', 'read,write,delivery'],
      env: serverEnv({
        FILEVORA_ENV: 'test',
        FILEVORA_DATABASE_URL: `sqlite://${dbPath}`,
        REDIS_URL: 'redis://127.0.0.1:6379',
        FILEVORA_S3_BUCKET: 'filevora-test',
      }),
    });
    try {
      const { tools } = await mcp.client.listTools();
      const data = tools.filter(
        (tool) =>
          MCP_TOOL_SPECS.find((spec) => spec.name === tool.name)?.mode ===
          'data',
      );
      assert.deepEqual(
        data.map((tool) => tool.name),
        Object.keys(DATA_CALLS),
      );
      for (const tool of tools) {
        const spec = MCP_TOOL_SPECS.find((item) => item.name === tool.name)!;
        assert.equal(
          tool.description,
          spec.mode === 'data'
            ? `${MCP_IDENTITY_REQUIRED_PREFIX}${spec.description}`
            : spec.description,
          tool.name,
        );
      }
      for (const [name, args] of Object.entries(DATA_CALLS)) {
        const result = await mcp.client.callTool({ name, arguments: args });
        assert.equal(result.isError, true, name);
        assert.match(firstText(result), /^MCP_IDENTITY_REQUIRED: /, name);
        const error = (result.structuredContent as { error?: { code: string } })
          .error;
        assert.equal(error?.code, 'MCP_IDENTITY_REQUIRED', name);
      }
      // Diagnostics still work.
      const lookup = await mcp.client.callTool({
        name: 'manifest_lookup',
        arguments: { section: 'catalog.progress' },
      });
      assert.notEqual(lookup.isError, true);
      assert.equal(existsSync(dbPath), false, 'no service was opened');
      assert.ok(!/deprecat/i.test(mcp.stderr()), mcp.stderr());
    } finally {
      await mcp.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'tenantId is refused on every former tenant tool, with and without identity, in development and production',
  { timeout: 120_000 },
  async () => {
    const tenantValue = 'acme-tenant-5e9b';
    const variants = [
      { env: 'development', identity: true },
      { env: 'development', identity: false },
      { env: 'production', identity: true },
      { env: 'production', identity: false },
    ];
    await Promise.all(
      variants.map(async (variant) => {
        const mcp = await spawnMcpStdio({
          args: [
            ...(variant.identity ? ['--tenant', 'server-tenant-77a1'] : []),
            '--scopes',
            'read,write',
          ],
          env: serverEnv({ FILEVORA_ENV: variant.env }),
        });
        try {
          for (const name of FORMER_TENANT_TOOLS) {
            const label = `${name} ${JSON.stringify(variant)}`;
            const result = await mcp.client.callTool({
              name,
              arguments: { ...DATA_CALLS[name], tenantId: tenantValue },
            });
            assert.equal(result.isError, true, label);
            const text = firstText(result);
            assert.ok(text.includes('tenantId is not accepted.'), text);
            assert.ok(text.includes(MCP_REMOVED_ARGUMENT_HINT), text);
            assert.ok(!text.includes(tenantValue), label);
          }
          // ownerId is only the get_usage filter; anywhere else it is refused.
          const owner = await mcp.client.callTool({
            name: 'list_jobs',
            arguments: { ownerId: 'owner-value-1f' },
          });
          assert.equal(owner.isError, true);
          assert.ok(firstText(owner).includes('ownerId is not accepted.'));
          assert.ok(!firstText(owner).includes('owner-value-1f'));
          const stderr = mcp.stderr();
          assert.ok(!/deprecat/i.test(stderr), stderr);
          assert.ok(!stderr.includes(tenantValue), stderr);
          assert.ok(!stderr.includes('server-tenant-77a1'), stderr);
        } finally {
          await mcp.close();
        }
      }),
    );
  },
);

test(
  '--owner sets the get_usage owner; a foreign ownerId needs usage.read.owner; --authorize records every operation',
  { timeout: 90_000 },
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-mcp-owner-'));
    const stack = await startLocalStack(dir);
    // Release the SQLite file for the child server.
    await stack.files.close();
    const log = path.join(dir, 'authorize.log');
    const loads = path.join(dir, 'authorize-loads.log');
    const env = stackEnv(dir, stack.emulatorUrl, {
      FILEVORA_TEST_AUTHORIZE_LOG: log,
      FILEVORA_TEST_AUTHORIZE_LOADS: loads,
      FILEVORA_TEST_AUTHORIZE_DENY: 'usage.read.owner',
    });
    const mcp = await spawnMcpStdio({
      args: [
        '--tenant',
        'tenant-owner',
        '--principal',
        'ops-bot',
        '--owner',
        'o1',
        '--scopes',
        'read,write,delivery',
        '--authorize',
        fixture('mcp-authorize-record.mjs'),
      ],
      env,
    });
    try {
      const own = await mcp.client.callTool({
        name: 'get_usage',
        arguments: {},
      });
      assert.notEqual(own.isError, true, firstText(own));
      const report = own.structuredContent as {
        tenantId: string;
        ownerId: string | null;
      };
      assert.equal(report.tenantId, 'tenant-owner');
      assert.equal(report.ownerId, 'o1');
      const sameOwner = await mcp.client.callTool({
        name: 'get_usage',
        arguments: { ownerId: 'o1' },
      });
      assert.notEqual(sameOwner.isError, true, firstText(sameOwner));
      const foreign = await mcp.client.callTool({
        name: 'get_usage',
        arguments: { ownerId: 'x' },
      });
      assert.equal(foreign.isError, true);
      assert.match(firstText(foreign), /^FORBIDDEN: /);
      assert.ok(!firstText(foreign).includes('tenant-owner'));

      // Every converted data tool asks authorize with its HTTP operation name.
      rmSync(log, { force: true });
      for (const [name, args] of Object.entries(DATA_CALLS)) {
        await mcp.client.callTool({ name, arguments: args });
      }
      const recorded = readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map(
          (line) =>
            JSON.parse(line) as {
              operation: string;
              tool: string;
              via: string;
              file: null;
              principal: { id: string; tenantId: string };
            },
        );
      assert.deepEqual(
        Object.fromEntries(recorded.map((item) => [item.tool, item.operation])),
        DATA_OPERATIONS,
      );
      // One module evaluation for the whole server, whatever the call count.
      assert.equal(readFileSync(loads, 'utf8'), 'loaded\n');
      for (const item of recorded) {
        assert.equal(item.via, 'mcp');
        assert.equal(item.file, null);
        assert.deepEqual(item.principal, {
          id: 'ops-bot',
          tenantId: 'tenant-owner',
        });
      }
    } finally {
      await mcp.close();
      await stack.closeEmulator();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  '--authorize denying everything: every data tool is FORBIDDEN, diagnostics unaffected',
  T,
  async () => {
    const mcp = await spawnMcpStdio({
      args: [
        '--tenant',
        't1',
        '--scopes',
        'read,write,delivery',
        '--authorize',
        './test/fixtures/mcp-authorize-deny.mjs',
      ],
      env: cleanEnv(),
    });
    try {
      for (const [name, args] of Object.entries(DATA_CALLS)) {
        const result = await mcp.client.callTool({ name, arguments: args });
        assert.equal(result.isError, true, name);
        assert.match(firstText(result), /^FORBIDDEN: /, name);
      }
      const lookup = await mcp.client.callTool({
        name: 'manifest_lookup',
        arguments: {},
      });
      assert.notEqual(lookup.isError, true);
    } finally {
      await mcp.close();
    }
  },
);

test('doctor reports the five mcp-* checks without printing identity values', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-mcp-doctor-'));
  try {
    const byId = (report: Awaited<ReturnType<typeof runDoctor>>) =>
      Object.fromEntries(
        report.checks
          .filter((check) => check.id.startsWith('mcp-'))
          .map((check) => [check.id, check]),
      );
    const configured = await runDoctor(
      {},
      {
        FILEVORA_MCP_TENANT: 'doctor-tenant-3c',
        FILEVORA_MCP_OWNER: 'doctor-owner-9d',
        FILEVORA_MCP_SCOPES: 'read,write',
        FILEVORA_MCP_UPLOAD_ROOT: path.join(dir, 'missing'),
      },
    );
    const checks = byId(configured);
    assert.deepEqual(Object.keys(checks), [
      'mcp-sdk',
      'mcp-identity',
      'mcp-scopes',
      'mcp-delivery',
      'mcp-upload-root',
    ]);
    assert.equal(checks['mcp-delivery']?.status, 'pass');
    assert.equal(
      checks['mcp-delivery']?.message,
      'delivery scope not granted: no delivery tools',
    );
    assert.equal(checks['mcp-sdk']?.status, 'pass');
    assert.equal(checks['mcp-identity']?.status, 'pass');
    assert.equal(
      checks['mcp-identity']?.message,
      'filevora mcp data tools use the configured tenant',
    );
    assert.equal(checks['mcp-scopes']?.status, 'warn');
    assert.equal(checks['mcp-scopes']?.code, 'DOCTOR_MCP_SCOPES');
    assert.equal(checks['mcp-upload-root']?.status, 'fail');
    assert.equal(checks['mcp-upload-root']?.code, 'DOCTOR_MCP_UPLOAD_ROOT');
    for (const check of Object.values(checks)) {
      assert.equal(check.required, false);
      const text = JSON.stringify(check);
      assert.ok(!text.includes('doctor-tenant-3c'), check.id);
      assert.ok(!text.includes('doctor-owner-9d'), check.id);
      assert.ok(!text.includes(dir), check.id);
    }
    const bare = byId(await runDoctor({}, {}));
    assert.equal(bare['mcp-identity']?.status, 'pass');
    assert.match(bare['mcp-identity']?.message ?? '', /MCP_IDENTITY_REQUIRED/);
    assert.equal(bare['mcp-scopes']?.status, 'pass');
    assert.equal(bare['mcp-upload-root']?.status, 'pass');
    assert.equal(
      bare['mcp-upload-root']?.message,
      'upload_local_file disabled',
    );
    const production = byId(
      await runDoctor(
        {},
        { FILEVORA_ENV: 'production', FILEVORA_MCP_UPLOAD_ROOT: dir },
      ),
    );
    assert.equal(production['mcp-upload-root']?.status, 'warn');
    assert.equal(production['mcp-upload-root']?.code, 'DOCTOR_MCP_UPLOAD_ROOT');
    const development = byId(
      await runDoctor({}, { FILEVORA_MCP_UPLOAD_ROOT: dir }),
    );
    assert.equal(development['mcp-upload-root']?.status, 'pass');
    assert.equal(development['mcp-upload-root']?.code, 'OK');
    // delivery scope: a usable FILEVORA_PUBLIC_BASE_URL is required on stdio.
    const secretBase = 'https://links.example.com/doctor-base-7e';
    for (const [base, status] of [
      [undefined, 'warn'],
      ['not a url', 'warn'],
      ['ftp://files.example.com/x', 'warn'],
      ['https://user:pw@links.example.com/x', 'warn'],
      [`${secretBase}?token=1`, 'warn'],
      [secretBase, 'pass'],
    ] as const) {
      const report = byId(
        await runDoctor(
          {},
          {
            FILEVORA_MCP_SCOPES: 'read,delivery',
            FILEVORA_SIGNING_SECRET: 'doctor-signing-secret-5f2a',
            ...(base !== undefined ? { FILEVORA_PUBLIC_BASE_URL: base } : {}),
          },
        ),
      );
      const check = report['mcp-delivery'];
      assert.equal(check?.status, status, String(base));
      assert.equal(check?.required, false);
      assert.equal(
        check?.code,
        status === 'warn' ? 'DOCTOR_MCP_DELIVERY_BASE_URL' : 'OK',
      );
      assert.ok(!JSON.stringify(check).includes('doctor-base-7e'));
      assert.ok(!JSON.stringify(check).includes('pw@'));
      assert.ok(!JSON.stringify(check).includes('doctor-signing-secret'));
    }
    // A usable base without the app's signing secret: links would not
    // validate at the files handler (outside test).
    for (const [extra, status, code] of [
      {},
      { FILEVORA_ENV: 'production' },
      { FILEVORA_ENV: 'test' },
    ].map(
      (extra) =>
        [
          extra,
          extra.FILEVORA_ENV === 'test' ? 'pass' : 'warn',
          extra.FILEVORA_ENV === 'test' ? 'OK' : 'DOCTOR_MCP_SIGNING_SECRET',
        ] as const,
    )) {
      const check = byId(
        await runDoctor(
          {},
          {
            ...extra,
            FILEVORA_MCP_SCOPES: 'read,delivery',
            FILEVORA_PUBLIC_BASE_URL: secretBase,
          },
        ),
      )['mcp-delivery'];
      assert.equal(check?.status, status, JSON.stringify(extra));
      assert.equal(check?.code, code, JSON.stringify(extra));
      assert.equal(check?.required, false);
      assert.ok(!JSON.stringify(check).includes('doctor-base-7e'));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function subsets<T>(items: readonly T[]): T[][] {
  return items.reduce<T[][]>(
    (all, item) => [...all, ...all.map((set) => [...set, item])],
    [[]],
  );
}

test('never-exposed tools and operations are absent in every scope and transport', () => {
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
  for (const scopes of subsets(ALL_SCOPES)) {
    for (const transport of transports) {
      const specs = toolSpecs({ scopes, ...(transport ? { transport } : {}) });
      for (const spec of specs) {
        assert.ok(!never.has(spec.name), spec.name);
        if (spec.operation) assert.ok(!neverOps.has(spec.operation), spec.name);
      }
    }
  }
});

test('toolSpecs: scopes filter data tools; diagnostics are always listed', () => {
  for (const scopes of subsets(ALL_SCOPES)) {
    for (const transport of ['stdio', 'http'] as const) {
      const specs = toolSpecs({ scopes, transport });
      for (const spec of specs) {
        assert.ok(spec.transports.includes(transport), spec.name);
        assert.ok(['diag', 'data'].includes(spec.mode), spec.name);
        if (spec.mode === 'data') {
          assert.ok(
            spec.scope !== null && scopes.includes(spec.scope),
            spec.name,
          );
          assert.ok(spec.operation, spec.name);
        }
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
  // Over HTTP only manifest_lookup among the diagnostics (D21).
  assert.deepEqual(
    toolSpecs({ scopes: ALL_SCOPES, transport: 'http' })
      .filter((spec) => spec.mode === 'diag')
      .map((spec) => spec.name),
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
