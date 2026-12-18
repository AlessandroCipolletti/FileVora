import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCli } from '../dist/cli/main.js';
import type { HostDialect } from '../dist/metadata/host-schema.js';
import type { Sql } from '../dist/metadata/sqlite.js';
import { TEST_REDIS_URL } from './local-stack.ts';

/**
 * 0.5.x / 1.0.x -> current schema upgrade tests.
 *
 * Fixture provenance (`packages/filevora/test/fixtures/schema-0.5.x.json`):
 * - Never installs an old package at test time.
 * - The `ddl` arrays for `sqlite`, `postgres`, and `mysql` were extracted verbatim
 *   from `hostStatements(dialect)` and `postMigrateStatements(dialect)` at git tag
 *   `v0.5.5` (`packages/filevora/src/metadata/host-schema.ts` and `migrate.ts`).
 * - The `seed` object provides representative rows across all five tables:
 *   `filevora_assets`, `filevora_asset_versions`, `filevora_asset_tags`,
 *   `filevora_asset_favorites`, and `filevora_asset_embeddings`.
 * - Includes a 1.0 retention-grace asset (`deleted_at` + `grace_until`, bytes present)
 *   that migrate must convert into a restorable trash row, and a purged tombstone
 *   that must stay permanently deleted.
 * - `scripts/check-schema-drift.ts` (wired into `pnpm run ci`) fails if
 *   `host-schema.ts` or `migrate.ts` changes without updating `currentSchemaSha256`
 *   in the fixture and verifying these upgrade tests.
 */

interface SeedAssetRow {
  id: string;
  tenant_id: string;
  owner_id: string;
  original_name: string;
  declared_mime: string;
  detected_mime: string | null;
  bytes: number;
  checksum: string | null;
  original_object_key: string | null;
  visibility: string;
  upload_state: string;
  processing_state: string;
  preset: string | null;
  metadata_json: string;
  pinned: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  grace_until: string | null;
  last_touch_at: string | null;
  last_accessed_at: string | null;
  url_salt: string | null;
  session_id: string | null;
  session_status: string | null;
  transport: string | null;
  part_size: number | null;
  declared_bytes: number | null;
  part_count: number | null;
  expires_at: string | null;
  idempotency_key: string | null;
  session_owner_id: string | null;
  storage_upload_id: string | null;
  session_object_key: string | null;
  session_checksum: string | null;
  session_metadata_json: string | null;
  session_created_at: string | null;
  parts_json: string | null;
  description_long: string | null;
  description_short: string | null;
  description_status: string | null;
  description_error: string | null;
  described_at: string | null;
  description_model: string | null;
  describe_requested: number;
  library_hidden: number;
  text_content: string | null;
}

interface SeedVersionRow {
  id: string;
  file_id: string;
  name: string;
  recipe_id: string;
  recipe_version: number;
  storage_key: string;
  mime: string;
  bytes: number;
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  checksum: string;
  status: string;
  created_at: string;
}

interface SeedTagRow {
  asset_id: string;
  tag: string;
  category: string;
  origin: string;
}

interface SeedFavoriteRow {
  tenant_id: string;
  principal_id: string;
  asset_id: string;
  created_at: string;
}

interface SeedEmbeddingRow {
  asset_id: string;
  tenant_id: string;
  model: string;
  dimensions: number;
  embeddingBase64: string;
  source: string;
  content_hash: string;
  embedded_at: string;
}

interface Schema05xFixture {
  sourceVersion: string;
  sourceTag: string;
  generatedFrom: string;
  currentSchemaSha256: string;
  ddl: Record<HostDialect, string[]>;
  seed: {
    tenantId: string;
    principalId: string;
    assets: SeedAssetRow[];
    versions: SeedVersionRow[];
    tags: SeedTagRow[];
    favorites: SeedFavoriteRow[];
    embeddings: SeedEmbeddingRow[];
  };
}

const fixturePath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures/schema-0.5.x.json',
);
const FIXTURE = JSON.parse(
  readFileSync(fixturePath, 'utf8'),
) as Schema05xFixture;

async function insertRow(
  sql: Sql,
  table: string,
  row: Record<string, unknown>,
): Promise<void> {
  const columns = Object.keys(row);
  const placeholders = columns.map(() => '?').join(', ');
  const values = columns.map((column) => row[column]);
  await sql.run(
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})`,
    values,
  );
}

async function seed05xDatabase(sql: Sql, dialect: HostDialect): Promise<void> {
  for (const statement of FIXTURE.ddl[dialect]) {
    await sql.exec(statement);
  }
  for (const asset of FIXTURE.seed.assets) {
    await insertRow(
      sql,
      'filevora_assets',
      asset as unknown as Record<string, unknown>,
    );
  }
  for (const version of FIXTURE.seed.versions) {
    await insertRow(
      sql,
      'filevora_asset_versions',
      version as unknown as Record<string, unknown>,
    );
  }
  for (const tag of FIXTURE.seed.tags) {
    await insertRow(
      sql,
      'filevora_asset_tags',
      tag as unknown as Record<string, unknown>,
    );
  }
  for (const favorite of FIXTURE.seed.favorites) {
    await insertRow(
      sql,
      'filevora_asset_favorites',
      favorite as unknown as Record<string, unknown>,
    );
  }
  for (const embedding of FIXTURE.seed.embeddings) {
    await insertRow(sql, 'filevora_asset_embeddings', {
      asset_id: embedding.asset_id,
      tenant_id: embedding.tenant_id,
      model: embedding.model,
      dimensions: embedding.dimensions,
      embedding: Buffer.from(embedding.embeddingBase64, 'base64'),
      source: embedding.source,
      content_hash: embedding.content_hash,
      embedded_at: embedding.embedded_at,
    });
  }
}

async function runMigrateCli(
  databaseUrl: string,
  expectedDriver: HostDialect,
  schema?: string,
): Promise<void> {
  let stdout = '';
  let stderr = '';
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    FILEVORA_DATABASE_URL: databaseUrl,
    ...(schema ? { FILEVORA_DATABASE_SCHEMA: schema } : {}),
    FILEVORA_S3_BUCKET: 'filevora-upgrade-test',
    FILEVORA_S3_REGION: 'us-east-1',
    FILEVORA_S3_ACCESS_KEY_ID: 'test',
    FILEVORA_S3_SECRET_ACCESS_KEY: 'test-secret',
    REDIS_URL: TEST_REDIS_URL,
  };
  const code = await runCli(['migrate'], env, {
    stdout: (line) => {
      stdout += line;
    },
    stderr: (line) => {
      stderr += line;
    },
  });
  assert.equal(code, 0, `filevora migrate failed: ${stderr || stdout}`);
  const parsed = JSON.parse(stdout.trim()) as { ok: boolean; driver: string };
  assert.deepEqual(parsed, { ok: true, driver: expectedDriver });
}

async function countTableRows(sql: Sql): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of [
    'filevora_assets',
    'filevora_asset_versions',
    'filevora_asset_tags',
    'filevora_asset_favorites',
    'filevora_asset_embeddings',
  ]) {
    const row = await sql.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM ${table}`,
    );
    counts[table] = Number(row?.count ?? 0);
  }
  return counts;
}

interface TrashMigrationRow {
  id: string;
  deleted_at: string | null;
  grace_until: string | null;
  original_object_key: string | null;
  trashed_at: string | null;
  purge_after: string | null;
  trash_reason: string | null;
  trashed_by: string | null;
}

const USAGE_INDEXES = [
  'filevora_assets_usage_tenant',
  'filevora_assets_usage_owner',
  'filevora_assets_usage_mime',
] as const;

/** 1.2.0 usage aggregate indexes from postMigrateStatements (ADR 0034). */
async function assertUsageIndexes(
  sql: Sql,
  dialect: HostDialect,
): Promise<void> {
  for (const name of USAGE_INDEXES) {
    if (dialect === 'sqlite') {
      const row = await sql.get<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?`,
        [name],
      );
      assert.ok(row, `missing SQLite index ${name}`);
    } else if (dialect === 'postgres') {
      const row = await sql.get<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes
         WHERE schemaname = current_schema() AND indexname = ?`,
        [name],
      );
      assert.ok(row, `missing PostgreSQL index ${name}`);
    } else {
      const row = await sql.get<{ index_name: string }>(
        `SELECT index_name FROM information_schema.statistics
         WHERE table_schema = DATABASE() AND table_name = 'filevora_assets' AND index_name = ?
         LIMIT 1`,
        [name],
      );
      assert.ok(row, `missing MySQL index ${name}`);
    }
  }
}

/** 1.3.0 additive tables from ADR 0035. */
async function assertJobsEventsTables(
  sql: Sql,
  dialect: HostDialect,
): Promise<void> {
  for (const table of ['filevora_jobs', 'filevora_events'] as const) {
    if (dialect === 'sqlite') {
      const row = await sql.get<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
        [table],
      );
      assert.ok(row, `missing SQLite table ${table}`);
    } else if (dialect === 'postgres') {
      const row = await sql.get<{ tablename: string }>(
        `SELECT tablename FROM pg_tables
         WHERE schemaname = current_schema() AND tablename = ?`,
        [table],
      );
      assert.ok(row, `missing PostgreSQL table ${table}`);
    } else {
      const row = await sql.get<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = DATABASE() AND table_name = ?
         LIMIT 1`,
        [table],
      );
      assert.ok(row, `missing MySQL table ${table}`);
    }
  }
  // Empty after upgrade; insert/select prove columns exist.
  await sql.run(
    `INSERT INTO filevora_jobs
      (id, tenant_id, file_id, type, state, attempts, max_attempts, queued_at, updated_at, requested_by, descriptor_json)
     VALUES (?, ?, ?, ?, ?, 0, 1, ?, ?, 'system', '{}')`,
    [
      'job_upgrade_probe',
      'tenant_05x',
      'file_05x_photo_01',
      'preset',
      'queued',
      '2026-12-01T00:00:00.000Z',
      '2026-12-01T00:00:00.000Z',
    ],
  );
  await sql.run(
    `INSERT INTO filevora_events
      (id, tenant_id, file_id, type, schema_version, payload_json, actor, created_at)
     VALUES (?, ?, ?, ?, 1, '{}', 'system', ?)`,
    [
      'evt_upgrade_probe',
      'tenant_05x',
      'file_05x_photo_01',
      'upload.completed',
      '2026-12-01T00:00:00.000Z',
    ],
  );
  const job = await sql.get<{ id: string }>(
    'SELECT id FROM filevora_jobs WHERE id = ?',
    ['job_upgrade_probe'],
  );
  const event = await sql.get<{ id: string }>(
    'SELECT id FROM filevora_events WHERE id = ?',
    ['evt_upgrade_probe'],
  );
  assert.equal(job?.id, 'job_upgrade_probe');
  assert.equal(event?.id, 'evt_upgrade_probe');
  await sql.run('DELETE FROM filevora_jobs WHERE id = ?', [
    'job_upgrade_probe',
  ]);
  await sql.run('DELETE FROM filevora_events WHERE id = ?', [
    'evt_upgrade_probe',
  ]);
}

export {
  FIXTURE,
  assertJobsEventsTables,
  assertUsageIndexes,
  countTableRows,
  insertRow,
  runMigrateCli,
  seed05xDatabase,
};
export type { TrashMigrationRow };
