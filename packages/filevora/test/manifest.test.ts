import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli } from '../dist/cli/main.js';
import { ERROR_CODES } from '../dist/errors/catalog.js';
import { HTTP_ROUTES } from '../dist/http/route-table.js';
import { buildManifest } from '../dist/manifest/build.js';
import { readManifest } from '../dist/manifest/index.js';
import { resolveConfig } from '../dist/config/load.js';
import { handleMcpMessage } from '../dist/mcp/stdio.js';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..',
);

test('the committed manifest matches the generator', () => {
  const hand = JSON.parse(
    readFileSync(
      path.join(repoRoot, 'docs/agents/capabilities.hand.json'),
      'utf8',
    ),
  );
  const generated = `${JSON.stringify(buildManifest(hand), null, 2)}\n`;
  const committed = readFileSync(
    path.join(repoRoot, 'docs/agents/capabilities.json'),
    'utf8',
  );
  const packaged = readFileSync(
    path.join(repoRoot, 'packages/filevora/capabilities.json'),
    'utf8',
  );
  assert.equal(generated, committed);
  assert.equal(packaged, committed);
  const manifest = readManifest();
  const catalog = manifest.catalog as {
    endpoints: Array<{ method: string; path: string }>;
    errors: Array<{ code: string; cause: string; fix: string }>;
    env: Array<{ key: string; option: string; type: string }>;
    progress: { fileId: string };
  };
  for (const route of HTTP_ROUTES) {
    assert.ok(
      catalog.endpoints.some(
        (endpoint) =>
          endpoint.method === route.method && endpoint.path === route.path,
      ),
      route.path,
    );
  }
  for (const code of ERROR_CODES) {
    const error = catalog.errors.find((item) => item.code === code);
    assert.ok(error, code);
    assert.equal(typeof error?.cause, 'string');
    assert.equal(typeof error?.fix, 'string');
  }
  assert.ok(catalog.env.some((item) => item.key === 'FILEVORA_DATABASE_URL'));
  assert.equal(
    catalog.env.find((item) => item.key === 'FILEVORA_DATABASE_URL')?.option,
    'database.url',
  );
  assert.equal(catalog.progress.fileId, 'string');
  assert.ok(Array.isArray(manifest.productionUsage));
  assert.equal(typeof manifest.productionVerified, 'object');
  assert.equal((manifest.maintenance as { status: string }).status, 'active');
});

test('buildManifest derives productionVerified and rejects unknown feature keys', () => {
  const hand = JSON.parse(
    readFileSync(
      path.join(repoRoot, 'docs/agents/capabilities.hand.json'),
      'utf8',
    ),
  );
  const derived = buildManifest({
    ...hand,
    productionUsage: [
      {
        project: 'Beta App',
        url: 'https://beta.example',
        relationship: 'third_party',
        since: '2026-12-05',
        filevoraVersion: '0.5.4',
        features: ['s3Storage'],
        verification: { method: 'manual', lastVerified: null },
      },
      {
        project: 'Alpha App',
        url: 'https://alpha.example',
        relationship: 'maintainer',
        since: '2026-12-01',
        filevoraVersion: '0.5.4',
        features: ['s3Storage', 'resumableUpload'],
        verification: { method: 'manual', lastVerified: null },
      },
    ],
  }).productionVerified as Record<
    string,
    { since: string; projects: string[] }
  >;
  assert.deepEqual(derived.s3Storage, {
    since: '2026-12-01',
    projects: ['alpha-app', 'beta-app'],
  });
  assert.deepEqual(derived.resumableUpload, {
    since: '2026-12-01',
    projects: ['alpha-app'],
  });
  assert.throws(
    () =>
      buildManifest({
        ...hand,
        productionUsage: [
          {
            project: 'Bad App',
            url: 'https://bad.example',
            relationship: 'third_party',
            since: '2026-12-01',
            filevoraVersion: '0.5.4',
            features: ['nonExistentFeature'],
            verification: { method: 'manual', lastVerified: null },
          },
        ],
      }),
    /unknown feature nonExistentFeature/,
  );
});

test('filevora manifest --json prints the catalog', async () => {
  const lines: string[] = [];
  const code = await runCli(
    ['manifest', '--json'],
    {},
    {
      stdout: (line) => lines.push(line),
      stderr: () => undefined,
    },
  );
  assert.equal(code, 0);
  const body = JSON.parse(lines.join('')) as { schemaVersion: number };
  assert.equal(body.schemaVersion, 2);
});

test('the MCP server lists its tools', async () => {
  const listed = await handleMcpMessage(
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    { runtime: { scopes: ['read', 'write'] } },
  );
  const names = (
    (listed?.result as { tools: Array<{ name: string }> }).tools ?? []
  ).map((tool) => tool.name);
  assert.deepEqual(names, [
    'manifest_lookup',
    'validate_config',
    'doctor',
    'validate_list_query',
    'descriptions_status',
    'list_files',
    'get_file',
    'find_duplicates',
    'semantic_search_files',
    'describe_file',
    'get_usage',
    'list_jobs',
    'get_job',
    'list_events',
    'retry_job',
    'get_hls_info',
    'create_text_file',
    'set_tags',
    'set_attrs',
    'set_visibility',
    'set_focus',
    'trash_file',
    'restore_file',
    'import_from_url',
    'reprocess_file',
    'bulk_update_files',
  ]);
  // The old describe_file meaning (description config status) is descriptions_status.
  const describe = await handleMcpMessage(
    {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'descriptions_status', arguments: {} },
    },
    {
      runtime: {
        config: resolveConfig(
          {},
          {
            FILEVORA_ENV: 'test',
            FILEVORA_DATABASE_URL: 'sqlite://./meta.sqlite',
            REDIS_URL: 'redis://127.0.0.1:6379',
            FILEVORA_S3_BUCKET: 'filevora-test',
          },
        ),
      },
    },
  );
  const describeText = (
    describe?.result as { content: Array<{ text: string }> }
  ).content[0]?.text;
  assert.equal(JSON.parse(describeText ?? '{}').ready, false);
  const lookup = await handleMcpMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'manifest_lookup',
      arguments: { section: 'catalog.progress' },
    },
  });
  const text = (lookup?.result as { content: Array<{ text: string }> })
    .content[0]?.text;
  assert.equal(
    JSON.parse(text ?? '{}').phase,
    'upload | download | processing',
  );
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-mcp-'));
  try {
    // validate_config checks the server's own config (never an env argument).
    const validated = await handleMcpMessage(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'validate_config', arguments: {} },
      },
      {
        runtime: {
          config: resolveConfig(
            {},
            {
              FILEVORA_ENV: 'test',
              FILEVORA_RUNTIME: 'long-running',
              FILEVORA_DATABASE_URL: `sqlite://${path.join(dir, 'meta.sqlite')}`,
              REDIS_URL: 'redis://127.0.0.1:6379',
              FILEVORA_S3_BUCKET: 'filevora-test',
            },
          ),
        },
      },
    );
    const configText = (
      validated?.result as { content: Array<{ text: string }> }
    ).content[0]?.text;
    assert.equal(JSON.parse(configText ?? '{}').ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
