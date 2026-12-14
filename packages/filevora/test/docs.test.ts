import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ERROR_CATALOG } from '../dist/errors/catalog.js';
import { HTTP_ROUTES } from '../dist/http/route-table.js';

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..',
);

function walkMarkdown(dir: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walkMarkdown(full));
    else if (entry.endsWith('.md')) out.push(full);
  }
  return out;
}

function stripFencedCode(markdown: string): string {
  return markdown.replace(/```[\s\S]*?```/g, '');
}

test('all relative markdown links in README, llms, AGENTS, skills, and docs resolve', () => {
  const files = [
    path.join(root, 'README.md'),
    path.join(root, 'llms.txt'),
    path.join(root, 'llms-full.txt'),
    path.join(root, 'AGENTS.md'),
    ...walkMarkdown(path.join(root, 'skills/filevora')),
    ...walkMarkdown(path.join(root, 'docs')),
  ];

  const broken: string[] = [];
  const linkRe = /!?\[[^\]]*\]\(([^)]+)\)/g;

  for (const file of files) {
    const content = stripFencedCode(readFileSync(file, 'utf8'));
    for (const match of content.matchAll(linkRe)) {
      const rawTarget = (match[1] ?? '').trim().split(/\s+/)[0] ?? '';
      if (
        !rawTarget ||
        rawTarget.startsWith('#') ||
        rawTarget.startsWith('http://') ||
        rawTarget.startsWith('https://') ||
        rawTarget.startsWith('mailto:')
      ) {
        continue;
      }
      const targetPath = rawTarget.split('#')[0] ?? '';
      if (!targetPath) continue;
      const resolved = path.resolve(path.dirname(file), targetPath);
      if (!existsSync(resolved)) {
        broken.push(`${path.relative(root, file)} -> ${rawTarget}`);
      }
    }
  }

  assert.deepEqual(
    broken,
    [],
    `Broken relative markdown links:\n${broken.join('\n')}`,
  );
});

test('public exports, CLI commands, HTTP routes, and error codes match reference docs and OpenAPI', () => {
  const pkg = JSON.parse(
    readFileSync(path.join(root, 'packages/filevora/package.json'), 'utf8'),
  ) as { exports: Record<string, unknown> };
  const manifest = JSON.parse(
    readFileSync(path.join(root, 'docs/agents/capabilities.json'), 'utf8'),
  ) as {
    cli: string[];
  };
  const sdkApiDoc = readFileSync(
    path.join(root, 'docs/reference/sdk-api.md'),
    'utf8',
  );
  const cliDoc = readFileSync(path.join(root, 'docs/reference/cli.md'), 'utf8');
  const restApiDoc = readFileSync(
    path.join(root, 'docs/reference/rest-api.md'),
    'utf8',
  );
  const errorsDoc = readFileSync(
    path.join(root, 'docs/reference/errors.md'),
    'utf8',
  );
  const openapi = JSON.parse(
    readFileSync(path.join(root, 'schemas/openapi.json'), 'utf8'),
  ) as { paths: Record<string, Record<string, unknown>> };

  for (const key of Object.keys(pkg.exports)) {
    if (key === '.' || key === './package.json') continue;
    const importPath = `filevora/${key.replace(/^\.\//, '')}`;
    assert.ok(
      sdkApiDoc.includes(importPath),
      `docs/reference/sdk-api.md is missing export ${importPath}`,
    );
  }

  for (const cmd of manifest.cli) {
    const name = cmd.split(/\s+/)[0] ?? '';
    assert.ok(
      cliDoc.includes(`filevora ${name}`),
      `docs/reference/cli.md is missing CLI command filevora ${name}`,
    );
  }

  for (const route of HTTP_ROUTES) {
    const openApiPath = route.path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
    assert.ok(
      openapi.paths[openApiPath]?.[route.method.toLowerCase()],
      `schemas/openapi.json is missing ${route.method} ${openApiPath}`,
    );
    assert.ok(
      restApiDoc.includes(`\`${route.path}\``),
      `docs/reference/rest-api.md is missing route ${route.path}`,
    );
  }

  for (const code of Object.keys(ERROR_CATALOG)) {
    const errorPage = path.join(root, 'docs/errors', `${code}.md`);
    assert.ok(existsSync(errorPage), `Missing error doc ${errorPage}`);
    assert.ok(
      errorsDoc.includes(`[\`${code}\`]`),
      `docs/reference/errors.md is missing link for ${code}`,
    );
  }
});

test('README In production and Maintenance sections match capabilities.json', () => {
  const readme = readFileSync(path.join(root, 'README.md'), 'utf8');
  const manifest = JSON.parse(
    readFileSync(path.join(root, 'docs/agents/capabilities.json'), 'utf8'),
  ) as {
    productionUsage: Array<{
      project: string;
      filevoraVersion: string;
      since: string;
    }>;
    maintenance: {
      status: string;
      supportedNode: string;
    };
  };

  for (const entry of manifest.productionUsage) {
    assert.ok(
      readme.includes(entry.project),
      `README.md missing production project ${entry.project}`,
    );
    assert.ok(
      readme.includes(entry.filevoraVersion),
      `README.md missing Filevora version ${entry.filevoraVersion}`,
    );
    assert.ok(
      readme.includes(entry.since),
      `README.md missing production since date ${entry.since}`,
    );
  }

  assert.ok(
    readme.includes(manifest.maintenance.status),
    `README.md missing maintenance status ${manifest.maintenance.status}`,
  );
  assert.ok(
    readme.includes(manifest.maintenance.supportedNode),
    `README.md missing supportedNode ${manifest.maintenance.supportedNode}`,
  );
});

test('no doc or example contains placeholder strings', () => {
  const files = [
    path.join(root, 'README.md'),
    path.join(root, 'llms.txt'),
    path.join(root, 'llms-full.txt'),
    path.join(root, 'AGENTS.md'),
    ...walkMarkdown(path.join(root, 'docs')),
    ...walkMarkdown(path.join(root, 'examples')),
  ];

  const forbidden = [/not executable yet/i, /placeholder example/i];
  const hits: string[] = [];

  for (const file of files) {
    const content = readFileSync(file, 'utf8');
    for (const pattern of forbidden) {
      if (pattern.test(content)) {
        hits.push(`${path.relative(root, file)} matched ${pattern}`);
      }
    }
  }

  assert.deepEqual(
    hits,
    [],
    `Forbidden placeholder strings found:\n${hits.join('\n')}`,
  );
});

test('AGENTS.md publishing claims match README.md', () => {
  const agents = readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
  const readme = readFileSync(path.join(root, 'README.md'), 'utf8');

  assert.match(agents, /published on npm as `filevora`/i);
  assert.doesNotMatch(agents, /not published yet/i);
  assert.match(readme, /npm/i);
});

test('env vars mentioned in top-level agent docs exist in capabilities.json or source', () => {
  const manifest = JSON.parse(
    readFileSync(path.join(root, 'docs/agents/capabilities.json'), 'utf8'),
  ) as { catalog: { env: Array<{ key: string }> } };
  const known = new Set<string>(manifest.catalog.env.map((item) => item.key));

  function collectSourceText(dir: string): string {
    let acc = '';
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) acc += collectSourceText(full);
      else if (entry.endsWith('.ts')) acc += `\n${readFileSync(full, 'utf8')}`;
    }
    return acc;
  }
  const srcText = collectSourceText(path.join(root, 'packages/filevora/src'));

  const docFiles = [
    path.join(root, 'README.md'),
    path.join(root, 'llms.txt'),
    path.join(root, 'llms-full.txt'),
    ...walkMarkdown(path.join(root, 'skills/filevora')),
  ];
  const envRe = /\b(FILEVORA_[A-Z0-9_]+|REDIS_URL)\b/g;
  const unknown: string[] = [];

  for (const file of docFiles) {
    const content = readFileSync(file, 'utf8');
    for (const match of content.matchAll(envRe)) {
      const name = match[1] ?? '';
      if (!name || name.endsWith('_') || name === 'FILEVORA_S3_') continue;
      if (!known.has(name) && !srcText.includes(name)) {
        unknown.push(`${path.relative(root, file)}: ${name}`);
      }
    }
  }

  assert.deepEqual(
    unknown,
    [],
    `Unknown env vars referenced in agent docs:\n${unknown.join('\n')}`,
  );
});

test('ADR file numbers are unique and contiguous from 0000', () => {
  const numbers = readdirSync(path.join(root, 'adr'))
    .filter((file) => file.endsWith('.md'))
    .map((file) => {
      const match = /^(\d{4})-[a-z0-9.-]+\.md$/.exec(file);
      assert.ok(match, `ADR file name must be NNNN-slug.md: ${file}`);
      return Number(match[1]);
    })
    .sort((a, b) => a - b);
  assert.equal(
    new Set(numbers).size,
    numbers.length,
    'ADR numbers must be unique',
  );
  numbers.forEach((number, index) => {
    assert.equal(
      number,
      index,
      `ADR numbering has a gap or does not start at 0000 (expected ${String(index).padStart(4, '0')})`,
    );
  });
});

test('every experimental feature in capabilities.json is explicitly labeled experimental across docs', () => {
  const manifest = JSON.parse(
    readFileSync(path.join(root, 'docs/agents/capabilities.json'), 'utf8'),
  ) as {
    features: Record<string, string>;
  };
  const integration = JSON.parse(
    readFileSync(path.join(root, 'filevora.integration.json'), 'utf8'),
  ) as {
    experimental_features?: string[];
  };

  const experimentalFeatures = Object.entries(manifest.features)
    .filter(([, status]) => status === 'experimental')
    .map(([feature]) => feature)
    .sort();

  assert.ok(
    experimentalFeatures.length > 0,
    'Expected at least one experimental feature in capabilities.json',
  );
  assert.deepEqual(
    [...(integration.experimental_features ?? [])].sort(),
    experimentalFeatures,
    'filevora.integration.json experimental_features must match capabilities.json',
  );

  const featureMatchers: Record<
    string,
    {
      labelRe: RegExp;
      extraDocs: Array<{ file: string; re: RegExp }>;
    }
  > = {
    semanticSearch: {
      labelRe:
        /(?:semantic[\s_-]?search|semanticSearch)[^\n]{0,160}experimental|experimental[^\n]{0,160}(?:semantic[\s_-]?search|semanticSearch)/i,
      extraDocs: [
        {
          file: 'docs/reference/rest-api.md',
          re: /\/files\/semantic-search[^\n]*experimental/i,
        },
        {
          file: 'docs/configuration.md',
          re: /FILEVORA_EMBEDDING_MODEL[^\n]*experimental/i,
        },
        {
          file: 'docs/search.md',
          re: /experimental/i,
        },
        {
          file: 'docs/agents/search.md',
          re: /experimental/i,
        },
      ],
    },
    aiDiagnostics: {
      labelRe:
        /(?:ai[\s_-]?diagnostics|aiDiagnostics|explainError)[^\n]{0,160}experimental|experimental[^\n]{0,160}(?:ai[\s_-]?diagnostics|aiDiagnostics|explainError)/i,
      extraDocs: [
        {
          file: 'docs/configuration.md',
          re: /FILEVORA_DIAGNOSTICS_AI_ENABLED[^\n]*experimental/i,
        },
      ],
    },
    hlsOutput: {
      labelRe:
        /(?:\bHLS\b|video-hls|hlsOutput)[^\n]{0,160}experimental|experimental[^\n]{0,160}(?:\bHLS\b|video-hls|hlsOutput)/i,
      extraDocs: [
        {
          file: 'docs/reference/rest-api.md',
          re: /\/content\/hls\/[^\n]*experimental/i,
        },
        {
          file: 'docs/reference/rest-api.md',
          re: /\/public\/:fileId\/hls\/[^\n]*experimental/i,
        },
        {
          file: 'docs/configuration.md',
          re: /FILEVORA_HLS_SEGMENT_DELIVERY[^\n]*experimental/i,
        },
        { file: 'docs/hls.md', re: /^# HLS output \(experimental\)/m },
        { file: 'docs/agents/hls.md', re: /^# HLS output \(experimental\)/m },
        {
          file: 'docs/benchmarks/hls.md',
          re: /HLS[^\n]{0,160}experimental/i,
        },
        { file: '.env.example', re: /^# HLS output \(experimental\)/m },
        {
          file: 'docs/agents/capabilities.json',
          re: /"hlsOutput": "experimental"/,
        },
      ],
    },
    observability: {
      labelRe:
        /(?:OpenTelemetry|observability|telemetry)[^\n]{0,160}experimental|experimental[^\n]{0,160}(?:OpenTelemetry|observability|telemetry)/i,
      extraDocs: [
        {
          file: 'docs/configuration.md',
          re: /FILEVORA_OTEL_ENABLED[^\n]*experimental/i,
        },
        {
          file: 'docs/configuration.md',
          re: /FILEVORA_TELEMETRY_SETUP[^\n]*experimental/i,
        },
        {
          file: 'docs/observability.md',
          re: /^# Observability with OpenTelemetry \(experimental\)/m,
        },
        {
          file: 'docs/agents/observability.md',
          re: /^# Observability \(experimental\)/m,
        },
        {
          file: 'docs/reference/telemetry.md',
          re: /^# Telemetry Reference \(experimental\)/m,
        },
        {
          file: 'docs/agents/capabilities.json',
          re: /"observability": "experimental"/,
        },
        { file: '.env.example', re: /^# Observability \(experimental\)/m },
        {
          file: 'docs/reference/cli.md',
          re: /--telemetry-setup[^\n]*experimental/i,
        },
        {
          file: 'adr/0037-observability-opentelemetry.md',
          re: /^# ADR 0037: Experimental OpenTelemetry observability/m,
        },
        {
          file: 'docs/benchmarks/observability.md',
          re: /^# Observability overhead benchmark \(experimental\)/m,
        },
      ],
    },
    mcpDataTools: {
      labelRe:
        /(?:MCP|mcpDataTools)[^\n]{0,160}experimental|experimental[^\n]{0,160}(?:MCP|mcpDataTools)/i,
      extraDocs: [
        {
          file: 'docs/mcp.md',
          re: /^# MCP server \(experimental data tools\)/m,
        },
        {
          file: 'docs/agents/mcp.md',
          re: /^# MCP server \(experimental data tools\)/m,
        },
        {
          file: 'docs/configuration.md',
          re: /FILEVORA_MCP_SCOPES[^\n]*experimental/i,
        },
        { file: '.env.example', re: /^# MCP server \(experimental\)/m },
        {
          file: 'docs/reference/cli.md',
          re: /--scopes[^\n]*experimental/i,
        },
        { file: 'adr/0038-mcp-server.md', re: /^# ADR 0038: MCP server/m },
        {
          file: 'docs/agents/capabilities.json',
          re: /"mcpDataTools": "experimental"/,
        },
      ],
    },
  };

  const requiredDocs = [
    'README.md',
    'llms.txt',
    'llms-full.txt',
    'skills/filevora/SKILL.md',
    'docs/reference/sdk-api.md',
  ];

  for (const feature of experimentalFeatures) {
    const spec = featureMatchers[feature];
    assert.ok(
      spec,
      `Experimental feature "${feature}" is missing a doc matcher in docs.test.ts`,
    );
    for (const rel of requiredDocs) {
      const text = readFileSync(path.join(root, rel), 'utf8');
      assert.match(
        text,
        spec.labelRe,
        `${rel} must explicitly label experimental feature "${feature}" as experimental`,
      );
    }
    for (const { file, re } of spec.extraDocs) {
      const text = readFileSync(path.join(root, file), 'utf8');
      assert.match(
        text,
        re,
        `${file} must explicitly label experimental feature "${feature}" as experimental`,
      );
    }
  }
});
