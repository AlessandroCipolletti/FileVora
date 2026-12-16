import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ENV_OPTION_MAP, MCP_SCOPES } from '../dist/config/schema.js';
import { ERROR_CATALOG } from '../dist/errors/catalog.js';
import { readManifest } from '../dist/manifest/index.js';
import {
  MCP_ERROR_CODES,
  MCP_LIMITS_SPEC,
  MCP_NEVER_EXPOSED,
  MCP_PROTOCOL_VERSIONS,
  MCP_REMOVED_ARGUMENTS,
  MCP_RESOURCE_SPECS,
  MCP_SHARED_OUTPUT_SCHEMAS,
  MCP_TOOL_SPECS,
  MCP_TRANSPORTS,
  toolSpecs,
} from '../dist/mcp/catalog.js';
import { parseMcpArgs } from '../dist/mcp/cli.js';
import { concurrencyKey, rateKey } from '../dist/mcp/limits.js';
import { MCP_SDK_PACKAGE, MCP_SDK_PEER_RANGE } from '../dist/mcp/sdk.js';

/**
 * 1.6.0 step 07a, prompt test 17 (part): the manifest's `catalog.mcp` is
 * generated from `src/mcp/catalog.ts` and agrees with it, the generated
 * `docs/mcp.md` region is current, and the stability exception is recorded.
 * No services needed.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = path.resolve(here, '..');
const REPO = path.resolve(PACKAGE_DIR, '..', '..');
const REF_PREFIX = '#/catalog/mcp/schemas/';

type Json = Record<string, unknown>;

interface McpCatalogJson {
  experimental: boolean;
  features: { stable: string; experimental: string };
  serverName: string;
  protocolVersions: { modern: string[]; legacy: string[] };
  sdk: { package: string; peerRange: string; optional: boolean };
  transports: Json;
  identity: {
    stdio: { flags: string[]; env: string[]; defaultPrincipal: string };
    http: { callback: string };
    missingErrorCode: string;
    removedArguments: string[];
  };
  scopes: Array<{
    name: string;
    default: boolean;
    tools: string[];
    resources: string[];
  }>;
  limits: Json & {
    env: string[];
    errorCode: string;
    http: { shared: boolean; keyPrefix: string; keys: Record<string, string> };
  };
  errorCodes: Array<{ code: string; when: string }>;
  schemas: Record<string, Json>;
  tools: Array<{
    name: string;
    title: string;
    description: string;
    mode: string;
    stability: string;
    scope: string | null;
    operation: string | null;
    transports: string[];
    experimental: boolean;
    long?: boolean;
    requiresUploadRoot?: boolean;
    annotations: Record<string, unknown>;
    inputSchema: Json;
    outputSchema?: Json;
  }>;
  resources: Array<Json & { uri: string; stability: string }>;
  neverExposed: { tools: string[]; operations: string[] };
}

function mcpCatalog(): McpCatalogJson {
  return (readManifest().catalog as { mcp: McpCatalogJson }).mcp;
}

/** Replaces every `$ref` into `catalog.mcp.schemas` with the referenced schema. */
function resolveRefs(value: unknown, schemas: Record<string, Json>): unknown {
  if (Array.isArray(value)) return value.map((v) => resolveRefs(v, schemas));
  if (value === null || typeof value !== 'object') return value;
  const ref = (value as Json).$ref;
  if (typeof ref === 'string') {
    assert.ok(ref.startsWith(REF_PREFIX), ref);
    const target = schemas[ref.slice(REF_PREFIX.length)];
    assert.ok(target, `unresolved ${ref}`);
    assert.equal(Object.keys(value).length, 1, `${ref} has siblings`);
    return target;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      resolveRefs(item, schemas),
    ]),
  );
}

/** Every property name declared anywhere in a schema. */
function propertyNames(schema: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(schema)) {
    for (const item of schema) propertyNames(item, out);
  } else if (schema !== null && typeof schema === 'object') {
    const properties = (schema as Json).properties;
    if (properties && typeof properties === 'object') {
      for (const name of Object.keys(properties)) out.add(name);
    }
    for (const value of Object.values(schema)) propertyNames(value, out);
  }
  return out;
}

function generatedRegion(): string {
  const doc = readFileSync(path.join(REPO, 'docs/mcp.md'), 'utf8');
  const start = doc.indexOf('<!-- mcp-tools:start -->');
  const end = doc.indexOf('<!-- mcp-tools:end -->');
  assert.ok(start >= 0 && end > start, 'docs/mcp.md has the mcp-tools region');
  return doc.slice(start + '<!-- mcp-tools:start -->'.length, end).trim();
}

test('catalog.mcp tools agree with MCP_TOOL_SPECS', () => {
  const mcp = mcpCatalog();
  assert.equal(mcp.experimental, true);
  assert.deepEqual(mcp.features, {
    stable: 'mcpServer',
    experimental: 'mcpDataTools',
  });
  assert.deepEqual(
    mcp.tools.map((tool) => tool.name),
    MCP_TOOL_SPECS.map((spec) => spec.name),
  );
  assert.deepEqual(
    Object.keys(mcp.schemas),
    Object.keys(MCP_SHARED_OUTPUT_SCHEMAS),
  );
  for (const [index, spec] of MCP_TOOL_SPECS.entries()) {
    const tool = mcp.tools[index]!;
    assert.ok(['diag', 'data'].includes(tool.mode), tool.name);
    assert.equal(tool.mode, spec.mode, tool.name);
    assert.equal(tool.title, spec.title, tool.name);
    assert.equal(tool.description, spec.description, tool.name);
    assert.equal(tool.scope, spec.scope, tool.name);
    assert.equal(tool.operation, spec.operation, tool.name);
    assert.deepEqual(tool.transports, [...spec.transports], tool.name);
    assert.equal(tool.experimental, spec.experimental, tool.name);
    assert.equal(tool.long === true, spec.long === true, tool.name);
    assert.equal(
      tool.requiresUploadRoot === true,
      spec.requiresUploadRoot === true,
      tool.name,
    );
    assert.equal(
      tool.stability,
      spec.mode === 'diag' ? 'stable' : 'experimental',
      tool.name,
    );
    assert.deepEqual(tool.annotations, spec.annotations, tool.name);
    for (const hint of [
      'readOnlyHint',
      'destructiveHint',
      'idempotentHint',
      'openWorldHint',
    ])
      assert.equal(
        typeof tool.annotations[hint],
        'boolean',
        `${tool.name} ${hint}`,
      );
    assert.deepEqual(tool.inputSchema, spec.inputSchema, tool.name);
    // Output schemas: shared fragments become `$ref`s; resolved, they are the catalog's.
    assert.deepEqual(
      resolveRefs(tool.outputSchema, mcp.schemas),
      spec.outputSchema === undefined
        ? undefined
        : JSON.parse(JSON.stringify(spec.outputSchema)),
      tool.name,
    );
    if (spec.mode === 'data') assert.ok(tool.outputSchema, tool.name);
    // Identity never comes from arguments (D5–D7): only get_usage keeps an ownerId filter.
    const names = propertyNames(spec.inputSchema);
    assert.ok(!names.has('tenantId'), `${tool.name} declares tenantId`);
    assert.ok(!names.has('env'), `${tool.name} declares env`);
    assert.equal(names.has('ownerId'), tool.name === 'get_usage', tool.name);
  }
  // The refs actually deduplicate something.
  const text = JSON.stringify(mcp.tools);
  for (const name of Object.keys(MCP_SHARED_OUTPUT_SCHEMAS))
    assert.ok(text.includes(`"${REF_PREFIX}${name}"`), name);
});

test('catalog.mcp identity, scopes, resources, limits, and errors agree with the code', () => {
  const mcp = mcpCatalog();
  assert.equal(mcp.serverName, 'filevora');
  assert.deepEqual(mcp.protocolVersions, {
    modern: [...MCP_PROTOCOL_VERSIONS.modern],
    legacy: [...MCP_PROTOCOL_VERSIONS.legacy],
  });
  assert.deepEqual(mcp.transports, JSON.parse(JSON.stringify(MCP_TRANSPORTS)));
  // The stdio flags the catalog lists are the ones `filevora mcp` accepts.
  assert.throws(
    () => parseMcpArgs(['--not-a-flag']),
    (error: Error) => {
      const listed = /Valid flags: (.*)\.$/.exec(error.message)?.[1];
      assert.deepEqual(listed?.split(', '), [...MCP_TRANSPORTS.stdio.flags]);
      return true;
    },
  );

  for (const flag of mcp.identity.stdio.flags)
    assert.ok(MCP_TRANSPORTS.stdio.flags.includes(flag as never), flag);
  // Batches are accepted only for legacy revisions that still allowed them.
  for (const revision of MCP_TRANSPORTS.http.batchRevisions)
    assert.ok(
      (MCP_PROTOCOL_VERSIONS.legacy as readonly string[]).includes(revision),
      revision,
    );

  assert.equal(mcp.identity.missingErrorCode, 'MCP_IDENTITY_REQUIRED');
  assert.ok(mcp.identity.missingErrorCode in ERROR_CATALOG);
  assert.deepEqual(mcp.identity.removedArguments, [...MCP_REMOVED_ARGUMENTS]);
  assert.equal(mcp.identity.http.callback, 'authenticate');
  for (const key of mcp.identity.stdio.env)
    assert.ok(key in ENV_OPTION_MAP, key);
  assert.equal(mcp.identity.stdio.defaultPrincipal, 'mcp');

  assert.deepEqual(
    mcp.scopes.map((scope) => scope.name),
    [...MCP_SCOPES],
  );
  assert.deepEqual(
    mcp.scopes.filter((scope) => scope.default).map((scope) => scope.name),
    ['read'],
  );
  for (const scope of mcp.scopes) {
    assert.deepEqual(
      scope.tools,
      toolSpecs({
        mode: 'data',
        scopes: [scope.name as 'read'],
        uploadRoot: true,
      }).map((spec) => spec.name),
    );
  }
  // Every data tool is in exactly one scope.
  const scoped = mcp.scopes.flatMap((scope) => scope.tools).sort();
  assert.deepEqual(
    scoped,
    MCP_TOOL_SPECS.filter((spec) => spec.mode === 'data')
      .map((spec) => spec.name)
      .sort(),
  );

  assert.deepEqual(
    mcp.resources.map(({ stability, ...rest }) => {
      assert.equal(stability, rest.experimental ? 'experimental' : 'stable');
      return rest;
    }),
    JSON.parse(JSON.stringify(MCP_RESOURCE_SPECS)),
  );

  assert.deepEqual(mcp.limits, JSON.parse(JSON.stringify(MCP_LIMITS_SPEC)));
  assert.equal(mcp.limits.http.shared, true);
  assert.ok(mcp.limits.errorCode in ERROR_CATALOG);
  for (const key of mcp.limits.env) assert.ok(key in ENV_OPTION_MAP, key);
  const key = { tenantId: 'tenant-a', principalId: 'p1' };
  for (const [kind, actual] of [
    ['rate', rateKey(key)],
    ['concurrency', concurrencyKey(key)],
  ] as const) {
    const pattern = mcp.limits.http.keys[kind]!;
    assert.ok(pattern.startsWith(mcp.limits.http.keyPrefix), pattern);
    const [before, after] = pattern.split('<key>');
    assert.ok(actual.startsWith(before!) && actual.endsWith(after!), actual);
    assert.match(
      actual.slice(before!.length, actual.length - after!.length),
      /^[0-9a-f]{32}$/,
    );
  }

  assert.deepEqual(mcp.errorCodes, JSON.parse(JSON.stringify(MCP_ERROR_CODES)));
  for (const { code } of mcp.errorCodes) assert.ok(code in ERROR_CATALOG, code);

  assert.deepEqual(mcp.neverExposed, {
    tools: [...MCP_NEVER_EXPOSED.tools],
    operations: [...MCP_NEVER_EXPOSED.operations],
  });
  const names = new Set(MCP_TOOL_SPECS.map((spec) => spec.name));
  const operations = new Set(MCP_TOOL_SPECS.map((spec) => spec.operation));
  for (const tool of mcp.neverExposed.tools) assert.ok(!names.has(tool), tool);
  for (const op of mcp.neverExposed.operations)
    assert.ok(!operations.has(op as never), op);
});

test('the MCP SDK is an optional peer whose range the manifest reports', () => {
  const mcp = mcpCatalog();
  const pkg = JSON.parse(
    readFileSync(path.join(PACKAGE_DIR, 'package.json'), 'utf8'),
  ) as {
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
    peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  };
  assert.deepEqual(mcp.sdk, {
    package: MCP_SDK_PACKAGE,
    peerRange: MCP_SDK_PEER_RANGE,
    optional: true,
  });
  assert.equal(pkg.peerDependencies?.[MCP_SDK_PACKAGE], MCP_SDK_PEER_RANGE);
  assert.equal(pkg.peerDependenciesMeta?.[MCP_SDK_PACKAGE]?.optional, true);
  assert.ok(!(MCP_SDK_PACKAGE in (pkg.dependencies ?? {})));
  assert.ok(!(MCP_SDK_PACKAGE in (pkg.optionalDependencies ?? {})));
});

test('docs/mcp.md carries the generated catalog of every tool', async () => {
  const mcp = mcpCatalog();
  const region = generatedRegion();
  // Same renderer as `pnpm manifest` (whose --check also enforces this).
  const schemasModule = path.join(REPO, 'scripts', 'build-schemas.ts');
  const { renderMcpTables } = (await import(schemasModule)) as {
    renderMcpTables: (catalog: McpCatalogJson) => string;
  };
  assert.equal(
    region,
    renderMcpTables(mcp),
    'docs/mcp.md is stale: run pnpm build && pnpm manifest',
  );
  for (const tool of mcp.tools) {
    assert.ok(region.includes(`| \`${tool.name}\` |`), `${tool.name} row`);
    assert.ok(region.includes(`#### \`${tool.name}\``), `${tool.name} fields`);
  }
  for (const resource of mcp.resources)
    assert.ok(region.includes(`\`${resource.uri}\``), resource.uri);
  for (const version of [
    ...mcp.protocolVersions.modern,
    ...mcp.protocolVersions.legacy,
  ])
    assert.ok(region.includes(`\`${version}\``), version);
  // Never-exposed names appear only in the "Never exposed" list.
  const neverAt = region.indexOf('### Never exposed');
  assert.ok(neverAt > 0);
  const before = region.slice(0, neverAt);
  const list = region.slice(neverAt);
  for (const name of [
    ...mcp.neverExposed.tools,
    ...mcp.neverExposed.operations,
  ]) {
    assert.ok(!before.includes(name), `${name} appears outside Never exposed`);
    assert.ok(list.includes(`\`${name}\``), `${name} listed`);
  }
  const doc = readFileSync(path.join(REPO, 'docs/mcp.md'), 'utf8');
  assert.match(doc, /^# MCP server \(experimental data tools\)/m);
});

test('the security exception is recorded in the stability policy and ADR 0038', () => {
  const stability = readFileSync(path.join(REPO, 'docs/stability.md'), 'utf8');
  const heading = stability.indexOf('## Recorded exceptions');
  assert.ok(heading > 0, 'docs/stability.md has ## Recorded exceptions');
  const section = stability.slice(heading).split(/\n## /)[0]!;
  assert.match(section, /\(\.\.\/adr\/0038-mcp-server\.md(?:#[a-z0-9-]+)?\)/);
  assert.match(section, /1\.6\.0/);
  // The exception sits after the general rules, which stay as they were.
  assert.ok(heading > stability.indexOf('## 1.x deprecation policy'));
  assert.match(
    stability,
    /Deprecated items are removed only in the next \*\*major\*\* release/,
  );
  assert.match(stability, /`mcpDataTools`/);
  assert.match(stability, /`MCP_IDENTITY_REQUIRED`/);

  const adr = readFileSync(path.join(REPO, 'adr/0038-mcp-server.md'), 'utf8');
  assert.match(
    adr,
    /^# ADR 0038: MCP server with explicit identity, scopes, and Streamable HTTP$/m,
  );
  assert.match(adr, /^## Security exception to the stability policy$/m);
  assert.doesNotMatch(adr, /^## Open questions/m);
  for (let n = 1; n <= 23; n += 1)
    assert.match(
      adr,
      new RegExp(`^### D${n}\\. `, 'm'),
      `ADR 0038 records D${n}`,
    );
});

test('the stable diagnostic tool surface (mcpServer) is what docs/stability.md promises', () => {
  // Changing anything pinned here breaks the semver promise of
  // docs/stability.md ("MCP server (`mcpServer`)") and ADR 0038 D20: names,
  // listing on stdio, argument names, and required result fields. Titles,
  // descriptions, annotations, and optional result fields may change.
  const pinned: Record<string, { args: string[]; required: string[] | null }> =
    {
      manifest_lookup: { args: ['section'], required: ['section', 'value'] },
      validate_config: { args: [], required: ['ok'] },
      doctor: { args: [], required: null },
      validate_list_query: {
        args: ['query'],
        required: ['endpoint', 'descriptions', 'query'],
      },
      descriptions_status: { args: [], required: ['ready'] },
    };
  const diag = MCP_TOOL_SPECS.filter((spec) => spec.mode === 'diag');
  assert.deepEqual(
    diag.map((spec) => spec.name),
    Object.keys(pinned),
  );
  for (const spec of diag) {
    const expected = pinned[spec.name]!;
    assert.ok(spec.transports.includes('stdio'), spec.name);
    assert.equal(spec.scope, null, spec.name);
    assert.equal(spec.experimental, false, spec.name);
    assert.deepEqual(
      Object.keys(spec.inputSchema.properties ?? {}),
      expected.args,
      spec.name,
    );
    assert.deepEqual(spec.inputSchema.required ?? [], [], spec.name);
    assert.deepEqual(
      spec.outputSchema?.required ?? null,
      expected.required,
      spec.name,
    );
  }
  // The stdio server lists every diagnostic tool, whatever the scopes.
  assert.deepEqual(
    toolSpecs({ scopes: [], transport: 'stdio' })
      .filter((spec) => spec.mode === 'diag')
      .map((spec) => spec.name),
    Object.keys(pinned),
  );
  const stability = readFileSync(path.join(REPO, 'docs/stability.md'), 'utf8');
  for (const name of Object.keys(pinned))
    assert.ok(stability.includes(`\`${name}\``), `stability.md names ${name}`);
});

test('catalog.mcp stays within its manifest size budget', () => {
  // ADR 0038 (Consequences): the manifest keeps the full MCP catalog, and
  // agents read sections. Growing past the budget is a deliberate decision:
  // deduplicate (MCP_SHARED_OUTPUT_SCHEMAS) first, then raise it here and in
  // the ADR.
  const bytes = Buffer.byteLength(JSON.stringify(mcpCatalog()));
  assert.ok(
    bytes <= 68 * 1024,
    `catalog.mcp is ${bytes} bytes (budget 68 KiB)`,
  );
});

test('docs/stability.md safe-default rows agree with the code defaults', () => {
  const stability = readFileSync(path.join(REPO, 'docs/stability.md'), 'utf8');
  const row = /^\| `([^`]+)`[^|]*\| `([A-Z][A-Z0-9_]+)` \| ([^|]+?) \| /;
  let checked = 0;
  for (const line of stability.split('\n')) {
    const match = row.exec(line);
    if (!match) continue;
    const [, option, envKey, cell] = match as unknown as [
      string,
      string,
      string,
      string,
    ];
    const spec = (
      ENV_OPTION_MAP as Record<string, { option: string; default: unknown }>
    )[envKey];
    assert.ok(spec, `${envKey} is a known variable`);
    assert.equal(option, spec.option, envKey);
    let documented: unknown;
    if (cell === 'unset') documented = null;
    else {
      const value = /^`([^`]+)`$/.exec(cell)?.[1];
      // Conditional defaults ("`false` in production ...") are prose.
      if (value === undefined) continue;
      documented = /^'.*'$/.test(value)
        ? value.slice(1, -1)
        : value === 'true' || value === 'false'
          ? value === 'true'
          : /^\d+(?:\.\d+)?$/.test(value)
            ? Number(value)
            : value;
    }
    assert.deepEqual(documented, spec.default, `${envKey} default`);
    checked += 1;
  }
  assert.ok(checked >= 30, `checked ${checked} rows`);
});

/** Repository Markdown and agent index files an agent may read. */
function agentFacingDocs(): Array<{ file: string; text: string }> {
  const files = [
    'README.md',
    'AGENTS.md',
    'llms.txt',
    'llms-full.txt',
    ...listMarkdown('docs'),
    ...listMarkdown('skills'),
    ...listMarkdown('examples'),
  ];
  return files.map((file) => ({
    file,
    text: readFileSync(path.join(REPO, file), 'utf8'),
  }));
}

function listMarkdown(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(path.join(REPO, dir), {
    withFileTypes: true,
  })) {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      out.push(...listMarkdown(rel));
    } else if (entry.name.endsWith('.md')) out.push(rel);
  }
  return out;
}

/** The `## Migrating from 1.5` section of docs/mcp.md (it may show the old calls). */
function withoutMigrationSection(file: string, text: string): string {
  if (file !== path.join('docs', 'mcp.md')) return text;
  const start = text.indexOf('\n## Migrating from 1.5');
  if (start < 0) return text;
  const next = text.indexOf('\n## ', start + 1);
  return text.slice(0, start) + (next < 0 ? '' : text.slice(next));
}

test('docs/agents/mcp.md names every MCP tool and the identity rule', () => {
  const doc = readFileSync(path.join(REPO, 'docs/agents/mcp.md'), 'utf8');
  assert.match(doc, /^# MCP server \(experimental data tools\)/m);
  for (const spec of MCP_TOOL_SPECS)
    assert.ok(
      doc.includes(`\`${spec.name}\``),
      `docs/agents/mcp.md names ${spec.name}`,
    );
  assert.match(doc, /MCP_IDENTITY_REQUIRED/);
  assert.match(doc, /Never try to pass `tenantId`/);
  assert.match(doc, /--tenant/);
});

test('docs/mcp.md documents the migration, limits, and Redis fallback', () => {
  const doc = readFileSync(path.join(REPO, 'docs/mcp.md'), 'utf8');
  assert.match(doc, /^## Migrating from 1\.5$/m);
  assert.ok(
    doc.includes(
      'There is no compatibility mode: the model can never choose the tenant or the configuration.',
    ),
  );
  for (const needle of [
    'MCP_IDENTITY_REQUIRED',
    'FILEVORA_MCP_LIMITS_ON_REDIS_ERROR',
    'filevora.mcp.limit.unavailable',
    'errors/RATE_LIMITED.md',
    'errors/MCP_IDENTITY_REQUIRED.md',
  ])
    assert.ok(doc.includes(needle), `docs/mcp.md mentions ${needle}`);
  // Every env variable of the limits table is documented.
  for (const key of MCP_LIMITS_SPEC.env)
    assert.ok(doc.includes(`\`${key}\``), `docs/mcp.md documents ${key}`);
  // The exact removed-argument and identity messages agents will see.
  assert.ok(
    doc.includes(ERROR_CATALOG.MCP_IDENTITY_REQUIRED.message),
    'identity message',
  );
  assert.ok(
    doc.includes(
      'tenantId, ownerId and env are not tool arguments since Filevora 1.6.0; configure the server (see docs/errors/MCP_IDENTITY_REQUIRED.md).',
    ),
  );
  // The unknown-flag message is the CLI's.
  assert.throws(
    () => parseMcpArgs(['--tenat', 'acme']),
    (error: Error) => {
      assert.ok(doc.includes(error.message), error.message);
      return true;
    },
  );
});

test('no doc tells agents to pass tenantId or env to MCP tools, or misstates the dependency', () => {
  const hits: string[] = [];
  for (const { file, text } of agentFacingDocs()) {
    if (file === path.join('docs', 'errors', 'MCP_IDENTITY_REQUIRED.md'))
      continue;
    const body = withoutMigrationSection(file, text);
    for (const [index, line] of body.split('\n').entries()) {
      const where = `${file}:${index + 1}`;
      if (
        !/\bMCP\b|filevora mcp|_files\b|\b(?:list_jobs|get_job|retry_job|get_usage|list_events|get_hls_info)\b/i.test(
          line,
        )
      )
        continue;
      // A tool call or argument list that carries tenantId or env.
      if (/"tenantId"\s*:|\{\s*tenantId\b|\btenantId\s*\(required\)/.test(line))
        hits.push(`${where} passes tenantId`);
      if (/"env"\s*:\s*\{/.test(line) && /"arguments"/.test(line))
        hits.push(`${where} passes env`);
      if (
        /deprecated[^\n]{0,80}tenantId|refused in production|removed in 2\.0/i.test(
          line,
        )
      )
        hits.push(
          `${where} describes a deprecation window that does not exist`,
        );
      if (/does not add (?:a|any) dependenc|no extra dependenc/i.test(line))
        hits.push(`${where} says MCP adds no dependency`);
    }
  }
  assert.deepEqual(hits, []);
});

test('docs/mcp.md client configs start a valid filevora mcp with identity flags and env-only configuration', () => {
  const doc = readFileSync(path.join(REPO, 'docs/mcp.md'), 'utf8');
  const start = doc.indexOf('\n## Configure an MCP client (stdio)');
  const end = doc.indexOf('\n## ', start + 1);
  assert.ok(start > 0 && end > start);
  const section = doc.slice(start, end);
  const blocks = [...section.matchAll(/```json\n([\s\S]*?)```/g)].map(
    (match) =>
      JSON.parse(match[1]!) as {
        mcpServers: Record<
          string,
          { command: string; args: string[]; env: Record<string, string> }
        >;
      },
  );
  assert.ok(
    blocks.length >= 3,
    'the .mcp.json, Claude Desktop, and Cursor configs',
  );
  for (const block of blocks) {
    const server = block.mcpServers.filevora!;
    const args =
      server.command === 'npx' ? server.args.slice(1) : server.args.slice();
    if (server.command === 'npx') assert.equal(server.args[0], 'filevora');
    else assert.match(server.command, /node_modules\/\.bin\/filevora$/);
    assert.equal(args[0], 'mcp');
    // The flags parse, and the identity is a flag, never a secret in args.
    const flags = parseMcpArgs(args.slice(1));
    assert.ok(flags.tenant, 'every config sets --tenant');
    assert.ok(!args.some((arg) => /:\/\/|SECRET|PASSWORD/i.test(arg)));
    for (const key of Object.keys(server.env))
      assert.ok(key in ENV_OPTION_MAP, `${key} is a Filevora variable`);
  }
  // The `claude mcp add` command passes the same flags after `--`.
  const add =
    /claude mcp add filevora[\s\S]*?-- npx filevora mcp ([^\n`]+)/.exec(
      section,
    );
  assert.ok(add, 'claude mcp add example');
  assert.ok(parseMcpArgs(add[1]!.trim().split(/\s+/)).tenant);
});

test('docs mount the MCP endpoint for every method, so GET and DELETE reach the 405', () => {
  const hits: string[] = [];
  for (const { file, text } of agentFacingDocs())
    for (const [index, line] of text.split('\n').entries())
      if (/\.post\(\s*['"]\/(?:api\/)?mcp['"]/.test(line))
        hits.push(`${file}:${index + 1}`);
  assert.deepEqual(hits, []);
});
