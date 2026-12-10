import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildManifest,
  type MaintenancePolicy,
  type ManifestHand,
  type ProductionUsageEntry,
} from '../packages/filevora/dist/manifest/build.js';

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
    `Status is ${maintenance.status}. Scope is ${joinList(maintenance.scope)}. ${count}, and the response is ${maintenance.response}. Filevora is maintained because it powers ${powers} in production. Node support is \`${maintenance.supportedNode}\`.`,
  ].join('\n');
}

function replaceMarked(source: string, name: string, body: string): string {
  const start = `<!-- ${name}:start -->`;
  const end = `<!-- ${name}:end -->`;
  const pattern = new RegExp(`${start}[\\s\\S]*?${end}`);
  if (!pattern.test(source)) {
    throw new Error(`README.md is missing ${start} ... ${end} markers.`);
  }
  return source.replace(pattern, `${start}\n${body}\n${end}`);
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

const check = process.argv.includes('--check');
if (check) {
  const stale = targets.filter((file) => readFileSync(file, 'utf8') !== text);
  if (currentReadme !== nextReadme) stale.push(readmePath);
  if (stale.length > 0) {
    process.stderr.write(
      `Capability manifest or README regions are out of date: ${stale.join(', ')}. Run pnpm manifest.\n`,
    );
    process.exit(1);
  }
} else {
  for (const file of targets) writeFileSync(file, text);
  if (currentReadme !== nextReadme) writeFileSync(readmePath, nextReadme);
}
