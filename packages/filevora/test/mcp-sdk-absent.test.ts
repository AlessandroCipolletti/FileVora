import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, globSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  mcpSdkInfo,
  mcpSdkProblem,
  mcpSdkVersionSupported,
} from '../dist/mcp/sdk.js';
import { FILEVORA_BIN, PACKAGE_ROOT } from './mcp-helpers.ts';

/**
 * 1.6.0 step 01, prompt test 16: `@modelcontextprotocol/server` is an
 * optional peer. Without it the package imports cleanly and `filevora mcp`
 * prints the install hint and exits 1.
 */

const BLOCK = pathToFileURL(
  path.join(PACKAGE_ROOT, 'test/fixtures/block-mcp-sdk.mjs'),
).href;
const HINT = 'npm i @modelcontextprotocol/server';
const T = { timeout: 30_000 };

function runNode(
  args: string[],
  ms = 10_000,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', BLOCK, ...args], {
      cwd: PACKAGE_ROOT,
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    const timer = setTimeout(() => child.kill('SIGKILL'), ms);
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

test('the package imports cleanly without the MCP SDK', T, async () => {
  const dist = (file: string) =>
    pathToFileURL(path.join(PACKAGE_ROOT, 'dist', file)).href;
  const script = `
    await import(${JSON.stringify(dist('server/index.js'))});
    await import(${JSON.stringify(dist('http/index.js'))});
    await import(${JSON.stringify(dist('manifest/index.js'))});
    await import(${JSON.stringify(dist('cli/main.js'))});
    await import(${JSON.stringify(dist('mcp/catalog.js'))});
    await import(${JSON.stringify(dist('mcp/stdio.js'))});
    const sdk = await import(${JSON.stringify(dist('mcp/sdk.js'))});
    if (sdk.loadMcpSdk() !== null) throw new Error('SDK loaded');
    if (sdk.mcpSdkInfo().installed) throw new Error('SDK reported installed');
    try {
      sdk.requireMcpSdk();
      throw new Error('requireMcpSdk did not throw');
    } catch (error) {
      if (error.code !== 'INVALID_CONFIG') throw error;
      if (!error.message.includes(${JSON.stringify(HINT)})) throw error;
    }
    process.stdout.write('ok');
  `;
  const result = await runNode(['--input-type=module', '-e', script]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, 'ok');
});

test(
  'filevora mcp without the SDK prints the install hint and exits 1',
  T,
  async () => {
    const started = Date.now();
    const result = await runNode([FILEVORA_BIN, 'mcp'], 5_000);
    assert.ok(Date.now() - started < 5_000);
    assert.equal(result.code, 1, result.stderr);
    assert.ok(result.stderr.includes(HINT), result.stderr);
    assert.equal(result.stdout, '');
  },
);

test(
  'filevora/mcp and the framework adapters import without the SDK; creating a handler fails with the hint',
  T,
  async () => {
    const dist = (file: string) =>
      pathToFileURL(path.join(PACKAGE_ROOT, 'dist', file)).href;
    // ADR 0038 D1/D15: importing `filevora/mcp` (and the adapters that mount
    // it) never loads the peer; `createFilesMcpHandler` and
    // `createNextMcpHandlers` throw INVALID_CONFIG with the install hint.
    const script = `
      const mcp = await import(${JSON.stringify(dist('mcp/index.js'))});
      if (!mcp.MCP_TOOL_NAMES.includes('list_files')) throw new Error('MCP_TOOL_NAMES');
      await import(${JSON.stringify(dist('frameworks/express.js'))});
      await import(${JSON.stringify(dist('frameworks/fastify.js'))});
      await import(${JSON.stringify(dist('frameworks/hono.js'))});
      const next = await import(${JSON.stringify(dist('frameworks/next.js'))});
      const options = {
        files: { config: {} },
        authenticate: async () => null,
        authorize: async () => true,
        policy: async () => true,
      };
      for (const [name, create] of [
        ['createFilesMcpHandler', mcp.createFilesMcpHandler],
        ['createNextMcpHandlers', next.createNextMcpHandlers],
      ]) {
        try {
          create(options);
          throw new Error(name + ' did not throw');
        } catch (error) {
          if (error.code !== 'INVALID_CONFIG') throw error;
          if (!error.message.includes(${JSON.stringify(HINT)})) throw error;
        }
      }
      process.stdout.write('ok');
    `;
    const result = await runNode(['--input-type=module', '-e', script]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, 'ok');
  },
);

test(
  'doctor mcp-sdk: missing SDK passes, warns DOCTOR_MCP_SDK once MCP is configured',
  T,
  async () => {
    const doctor = pathToFileURL(
      path.join(PACKAGE_ROOT, 'dist/diagnostics/doctor.js'),
    ).href;
    const script = `
      const { runDoctor } = await import(${JSON.stringify(doctor)});
      const out = {};
      for (const [name, env] of Object.entries({
        bare: {},
        tenant: { FILEVORA_MCP_TENANT: 'sdk-absent-tenant-4b' },
        write: { FILEVORA_MCP_SCOPES: 'read,write' },
        read: { FILEVORA_MCP_SCOPES: 'read' },
      })) {
        const report = await runDoctor({}, env);
        out[name] = report.checks.find((check) => check.id === 'mcp-sdk');
      }
      process.stdout.write(JSON.stringify(out));
    `;
    const result = await runNode(['--input-type=module', '-e', script], 20_000);
    assert.equal(result.code, 0, result.stderr);
    const checks = JSON.parse(result.stdout) as Record<
      string,
      { status: string; code: string; required: boolean; fix: string }
    >;
    for (const name of ['bare', 'read']) {
      assert.equal(checks[name]?.status, 'pass', name);
      assert.equal(checks[name]?.code, 'OK', name);
    }
    for (const name of ['tenant', 'write']) {
      assert.equal(checks[name]?.status, 'warn', name);
      assert.equal(checks[name]?.code, 'DOCTOR_MCP_SDK', name);
      assert.ok(checks[name]?.fix.includes(HINT), name);
    }
    for (const check of Object.values(checks)) {
      assert.equal(check.required, false);
      assert.ok(!JSON.stringify(check).includes('sdk-absent-tenant-4b'));
    }
  },
);

test('filevora --help works without the SDK', T, async () => {
  const result = await runNode([FILEVORA_BIN, '--help']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /filevora mcp/);
});

test('only dist/mcp/sdk.js references the MCP SDK', () => {
  const files = globSync('**/*.js', { cwd: path.join(PACKAGE_ROOT, 'dist') });
  assert.ok(files.length > 50);
  const referencing = files.filter((file) =>
    readFileSync(path.join(PACKAGE_ROOT, 'dist', file), 'utf8').includes(
      '@modelcontextprotocol/',
    ),
  );
  assert.deepEqual(referencing, [path.join('mcp', 'sdk.js')]);
});

test('mcpSdkInfo reports the installed peer version', () => {
  const pkg = JSON.parse(
    readFileSync(
      path.join(
        PACKAGE_ROOT,
        'node_modules/@modelcontextprotocol/server/package.json',
      ),
      'utf8',
    ),
  ) as { version: string };
  assert.deepEqual(mcpSdkInfo(), { installed: true, version: pkg.version });
});

test('the peer range ^2.5.0 is enforced on the installed version', () => {
  for (const version of ['2.5.0', '2.5.3', '2.6.0', '2.12.1'])
    assert.equal(mcpSdkVersionSupported(version), true, version);
  for (const version of [
    '2.4.0',
    '2.0.0',
    '1.32.2',
    '3.0.0',
    '2.5.0-beta.1',
    '2.6.0-rc.1',
    'garbage',
  ])
    assert.equal(mcpSdkVersionSupported(version), false, version);
  // The devDependency satisfies the range, so nothing blocks `filevora mcp`.
  assert.equal(mcpSdkProblem(), null);
});

test('public type declarations never reach @modelcontextprotocol/*', () => {
  const manifest = JSON.parse(
    readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'),
  ) as { exports: Record<string, { types?: string }> };
  const queue = Object.values(manifest.exports)
    .map((entry) => entry.types)
    .filter((types): types is string => typeof types === 'string')
    .map((types) => path.join(PACKAGE_ROOT, types));
  assert.ok(queue.length > 5);
  const seen = new Set<string>();
  const specifier = /(?:from\s*|import\s*\(\s*)['"]([^'"]+)['"]/g;
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file) || !existsSync(file)) continue;
    seen.add(file);
    for (const [, spec] of readFileSync(file, 'utf8').matchAll(specifier)) {
      assert.ok(
        !spec!.startsWith('@modelcontextprotocol/'),
        `${path.relative(PACKAGE_ROOT, file)} references ${spec}`,
      );
      if (spec!.startsWith('.'))
        queue.push(
          path.resolve(path.dirname(file), spec!.replace(/\.js$/, '.d.ts')),
        );
    }
  }
  assert.ok(seen.size > 10);
  // `filevora/mcp` (step 05) is public; its declarations use Filevora types
  // only and never reach the SDK loader or the SDK-typed server builder.
  const reachedMcp = [...seen]
    .filter((file) => /[\\/]mcp[\\/]/.test(file))
    .map((file) => path.basename(file));
  assert.ok(reachedMcp.includes('index.d.ts'), 'filevora/mcp is public');
  for (const internal of ['sdk.d.ts', 'server.d.ts', 'stdio.d.ts'])
    assert.ok(
      !reachedMcp.includes(internal),
      `a public declaration reaches dist/mcp/${internal}`,
    );
  // Of all declarations, only the internal loader names the SDK.
  const declarations = globSync('**/*.d.ts', {
    cwd: path.join(PACKAGE_ROOT, 'dist'),
  }).filter((file) =>
    readFileSync(path.join(PACKAGE_ROOT, 'dist', file), 'utf8').includes(
      '@modelcontextprotocol/',
    ),
  );
  assert.deepEqual(declarations, [path.join('mcp', 'sdk.d.ts')]);
});
