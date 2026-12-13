import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HostDialect } from '../packages/filevora/dist/metadata/host-schema.js';
import { migrate } from '../packages/filevora/dist/metadata/migrate.js';
import type { Sql } from '../packages/filevora/dist/metadata/sqlite.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixturePath = path.join(
  root,
  'packages/filevora/test/fixtures/schema-0.5.x.json',
);

const DIALECTS: readonly HostDialect[] = ['sqlite', 'postgres', 'mysql'];

interface SchemaFixtureHeader {
  sourceVersion?: string;
  currentSchemaSha256?: string;
}

async function computeCurrentSchemaSha256(): Promise<string> {
  const recorded: Record<string, string[]> = {};
  for (const dialect of DIALECTS) {
    const statements: string[] = [];
    const stub: Sql = {
      dialect,
      async exec(statement: string) {
        statements.push(statement);
      },
      async get<T>() {
        return undefined as T | undefined;
      },
      async all<T>() {
        return [] as T[];
      },
      async run() {},
      async transaction<T>(fn: () => Promise<T>) {
        return fn();
      },
      async close() {},
    };
    await migrate(stub, dialect);
    recorded[dialect] = statements;
  }
  return createHash('sha256').update(JSON.stringify(recorded)).digest('hex');
}

async function main(): Promise<void> {
  const fixture = JSON.parse(
    readFileSync(fixturePath, 'utf8'),
  ) as SchemaFixtureHeader;
  const expected = fixture.currentSchemaSha256;
  if (!expected) {
    process.stderr.write(
      `schema-drift: missing currentSchemaSha256 in ${path.relative(root, fixturePath)}.\n`,
    );
    process.exit(1);
  }
  const actual = await computeCurrentSchemaSha256();
  if (actual !== expected) {
    process.stderr.write(
      [
        'schema-drift: host-schema.ts or migrate.ts changed without updating the upgrade fixture.',
        `  recorded (${path.relative(root, fixturePath)}): ${expected}`,
        `  current  (host-schema.ts + migrate.ts):        ${actual}`,
        '',
        'To resolve:',
        '  1. Verify packages/filevora/test/schema-upgrade.test.ts upgrades cleanly from 0.5.x on SQLite, PostgreSQL, and MySQL.',
        '  2. Add assertions for any new columns, tables, or indexes in schema-upgrade.test.ts.',
        '  3. Update currentSchemaSha256 in packages/filevora/test/fixtures/schema-0.5.x.json.',
      ].join('\n') + '\n',
    );
    process.exit(1);
  }
}

await main();
