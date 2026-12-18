import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  MCP_NEVER_EXPOSED,
  MCP_TOOL_SPECS,
  type McpTransportKind,
  toolSpecs,
} from '../dist/mcp/catalog.js';
import { parseMcpArgs, resolveMcpSetup } from '../dist/mcp/cli.js';
import { parseScopes, resolveStdioIdentity } from '../dist/mcp/identity.js';
import {
  ALL_SCOPES,
  UNEXPECTED_ARGUMENT,
  unknownFlag,
} from './mcp-auth-helpers.ts';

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
