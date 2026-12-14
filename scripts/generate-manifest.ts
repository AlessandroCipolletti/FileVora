import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildManifest,
  type MaintenancePolicy,
  type ManifestHand,
  type ProductionUsageEntry,
} from '../packages/filevora/dist/manifest/build.js';
import {
  buildCliOutputSchema,
  buildConfigSchema,
  buildDiagnosticsSchema,
  buildEventLogEntrySchema,
  buildJobSummarySchema,
  buildOpenApi,
  buildProgressEventSchema,
  buildUsageReportSchema,
  buildWebhookBodySchema,
  renderEnvTable,
  renderErrorsTable,
  renderMcpTables,
  renderRestApiTable,
  renderTelemetryTables,
} from './build-schemas.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hand = JSON.parse(
  readFileSync(path.join(root, 'docs/agents/capabilities.hand.json'), 'utf8'),
) as ManifestHand;
const manifest = buildManifest(hand);
const text = `${JSON.stringify(manifest, null, 2)}\n`;
const targets = [
  path.join(root, 'docs/agents/capabilities.json'),
  path.join(root, 'packages/filevora/capabilities.json'),
];

function joinList(items: string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;
}

function relationshipPhrase(
  relationship: ProductionUsageEntry['relationship'],
) {
  return relationship === 'maintainer'
    ? 'maintained by the same author'
    : 'a third-party project';
}

function renderProductionUsage(usage: ProductionUsageEntry[]): string {
  const entries = usage.map((entry) => {
    const featureClause =
      entry.features.length > 0
        ? `with ${joinList(entry.features)}`
        : 'with confirmed features pending update in `capabilities.hand.json`';
    const verified =
      entry.verification.lastVerified === null
        ? ''
        : ` Verified on ${entry.verification.lastVerified}.`;
    return `[${entry.project}](${entry.url}) is ${relationshipPhrase(entry.relationship)}, running Filevora ${entry.filevoraVersion} since ${entry.since}, ${featureClause}.${verified}`;
  });
  return [
    '## In production',
    '',
    entries.join('\n\n'),
    '',
    "Filevora was extracted from Boostrad's file code ([ADR 0022](adr/0022-boostrad-file-parity.md)). Policy: [ADR 0024](adr/0024-production-usage-evidence.md).",
    '',
    'Features not listed in `productionVerified` have automated test coverage only and no production evidence ([capabilities](docs/agents/capabilities.json)).',
  ].join('\n');
}

function renderMaintenance(
  maintenance: MaintenancePolicy,
  usage: ProductionUsageEntry[],
): string {
  const count =
    maintenance.maintainers === 1
      ? 'There is one maintainer'
      : `There are ${maintenance.maintainers} maintainers`;
  const powered = usage
    .filter((entry) => entry.relationship === 'maintainer')
    .map((entry) => `[${entry.project}](${entry.url})`);
  const powers =
    powered.length === 0 ? 'the listed production projects' : joinList(powered);
  return [
    '## Maintenance',
    '',
    `Status is ${maintenance.status}. Scope is ${joinList(maintenance.scope)}. ${count}, and the response is ${maintenance.response}. Filevora is maintained because it powers ${powers} in production. Node support is \`${maintenance.supportedNode}\`. See the [stability policy](docs/stability.md) for semver guarantees, deprecations, migrations, and safe defaults.`,
  ].join('\n');
}

function replaceMarked(source: string, name: string, body: string): string {
  const start = `<!-- ${name}:start -->`;
  const end = `<!-- ${name}:end -->`;
  const pattern = new RegExp(`${start}[\\s\\S]*?${end}`);
  if (!pattern.test(source)) {
    throw new Error(`README.md is missing ${start} ... ${end} markers.`);
  }
  // A replacer function: a string replacement would expand `$'`, `` $` ``, and `$&` inside the body
  // (attribute patterns end in `$`).
  return source.replace(pattern, () => `${start}\n${body}\n${end}`);
}

const readmePath = path.join(root, 'README.md');
const currentReadme = readFileSync(readmePath, 'utf8');
const nextReadme = replaceMarked(
  replaceMarked(
    currentReadme,
    'production-usage',
    renderProductionUsage(hand.productionUsage),
  ),
  'maintenance',
  renderMaintenance(hand.maintenance, hand.productionUsage),
);

const schemaFiles: Array<{ name: string; content: string }> = [
  {
    name: 'capabilities.schema.json',
    content: readFileSync(
      path.join(root, 'docs/agents/capabilities.schema.json'),
      'utf8',
    ),
  },
  {
    name: 'config.schema.json',
    content: `${JSON.stringify(buildConfigSchema(), null, 2)}\n`,
  },
  {
    name: 'cli-output.schema.json',
    content: `${JSON.stringify(buildCliOutputSchema(), null, 2)}\n`,
  },
  {
    name: 'diagnostics.schema.json',
    content: `${JSON.stringify(buildDiagnosticsSchema(), null, 2)}\n`,
  },
  {
    name: 'integration.schema.json',
    content: readFileSync(
      path.join(root, 'schemas/integration.schema.json'),
      'utf8',
    ),
  },
  {
    name: 'openapi.json',
    content: `${JSON.stringify(buildOpenApi(manifest), null, 2)}\n`,
  },
  {
    name: 'progress-event.schema.json',
    content: `${JSON.stringify(buildProgressEventSchema(), null, 2)}\n`,
  },
  {
    name: 'webhook-body.schema.json',
    content: `${JSON.stringify(buildWebhookBodySchema(), null, 2)}\n`,
  },
  {
    name: 'usage-report.schema.json',
    content: `${JSON.stringify(buildUsageReportSchema(), null, 2)}\n`,
  },
  {
    name: 'job-summary.schema.json',
    content: `${JSON.stringify(buildJobSummarySchema(), null, 2)}\n`,
  },
  {
    name: 'event-log-entry.schema.json',
    content: `${JSON.stringify(buildEventLogEntrySchema(), null, 2)}\n`,
  },
];

const generatedFiles: Array<{ file: string; content: string }> = [
  ...targets.map((file) => ({ file, content: text })),
  ...schemaFiles.flatMap(({ name, content }) => [
    { file: path.join(root, 'schemas', name), content },
    { file: path.join(root, 'packages/filevora/schemas', name), content },
  ]),
];

const restApiPath = path.join(root, 'docs/reference/rest-api.md');
const currentRestApi = readFileSync(restApiPath, 'utf8');
const nextRestApi = replaceMarked(
  currentRestApi,
  'routes',
  renderRestApiTable(),
);

const errorsRefPath = path.join(root, 'docs/reference/errors.md');
const currentErrorsRef = readFileSync(errorsRefPath, 'utf8');
const nextErrorsRef = replaceMarked(
  currentErrorsRef,
  'errors',
  renderErrorsTable(),
);

const configDocPath = path.join(root, 'docs/configuration.md');
const currentConfigDoc = readFileSync(configDocPath, 'utf8');
const nextConfigDoc = replaceMarked(
  currentConfigDoc,
  'env-table',
  renderEnvTable(),
);

const telemetryRefPath = path.join(root, 'docs/reference/telemetry.md');
const currentTelemetryRef = readFileSync(telemetryRefPath, 'utf8');
const nextTelemetryRef = replaceMarked(
  currentTelemetryRef,
  'telemetry-catalog',
  renderTelemetryTables(
    (
      manifest.catalog as {
        telemetry: Parameters<typeof renderTelemetryTables>[0];
      }
    ).telemetry,
  ),
);

const mcpDocPath = path.join(root, 'docs/mcp.md');
const currentMcpDoc = readFileSync(mcpDocPath, 'utf8');
const nextMcpDoc = replaceMarked(
  currentMcpDoc,
  'mcp-tools',
  renderMcpTables(
    (manifest.catalog as { mcp: Parameters<typeof renderMcpTables>[0] }).mcp,
  ),
);

const check = process.argv.includes('--check');
if (check) {
  const stale = generatedFiles
    .filter(
      ({ file, content }) =>
        !existsSync(file) || readFileSync(file, 'utf8') !== content,
    )
    .map(({ file }) => path.relative(root, file));
  if (currentReadme !== nextReadme) stale.push('README.md');
  if (currentRestApi !== nextRestApi) stale.push('docs/reference/rest-api.md');
  if (currentErrorsRef !== nextErrorsRef)
    stale.push('docs/reference/errors.md');
  if (currentConfigDoc !== nextConfigDoc) stale.push('docs/configuration.md');
  if (currentTelemetryRef !== nextTelemetryRef)
    stale.push('docs/reference/telemetry.md');
  if (currentMcpDoc !== nextMcpDoc) stale.push('docs/mcp.md');
  if (stale.length > 0) {
    process.stderr.write(
      `Generated manifest, schemas, reference docs, or README regions are out of date: ${stale.join(', ')}. Run pnpm manifest.\n`,
    );
    process.exit(1);
  }
} else {
  mkdirSync(path.join(root, 'schemas'), { recursive: true });
  mkdirSync(path.join(root, 'packages/filevora/schemas'), { recursive: true });
  for (const { file, content } of generatedFiles) writeFileSync(file, content);
  if (currentReadme !== nextReadme) writeFileSync(readmePath, nextReadme);
  if (currentRestApi !== nextRestApi) writeFileSync(restApiPath, nextRestApi);
  if (currentErrorsRef !== nextErrorsRef)
    writeFileSync(errorsRefPath, nextErrorsRef);
  if (currentConfigDoc !== nextConfigDoc)
    writeFileSync(configDocPath, nextConfigDoc);
  if (currentTelemetryRef !== nextTelemetryRef)
    writeFileSync(telemetryRefPath, nextTelemetryRef);
  if (currentMcpDoc !== nextMcpDoc) writeFileSync(mcpDocPath, nextMcpDoc);
}
