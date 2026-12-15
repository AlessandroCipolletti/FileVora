/**
 * 1.7.0 content schema and key layout (ADR 0039).
 * Migrate is additive: no backfill, and a second run is a no-op.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isFileSdkError } from '../dist/errors/error.js';
import { contentHlsPackagePrefix, hlsPackagePrefix } from '../dist/hls/keys.js';
import {
  assetObjectKey,
  contentObjectKey,
  createId,
  tenantPath,
} from '../dist/ids.js';
import {
  hostStatements,
  postMigrateStatements,
} from '../dist/metadata/host-schema.js';
import { hostSql } from '../dist/metadata/host-sql.js';
import { migrate } from '../dist/metadata/migrate.js';
import { openSqlite, type Sql } from '../dist/metadata/sqlite.js';

const CHECKSUM_A = 'a'.repeat(64);
const CHECKSUM_B = 'b'.repeat(64);
const NOW = '2026-12-15T00:00:00.000Z';

async function withSqlite(fn: (sql: Sql) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-dedup-schema-'));
  const sql = openSqlite(path.join(dir, 'meta.sqlite'));
  try {
    await fn(sql);
  } finally {
    await sql.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('migrate creates content tables and is a no-op the second time', async () => {
  await withSqlite(async (sql) => {
    await migrate(sql, 'sqlite');
    await migrate(sql, 'sqlite');

    const tables = await sql.all<{ name: string }>(
      `SELECT name FROM sqlite_master
       WHERE type = 'table'
         AND name IN ('filevora_contents', 'filevora_content_versions')
       ORDER BY name`,
    );
    assert.deepEqual(
      tables.map((row) => row.name),
      ['filevora_content_versions', 'filevora_contents'],
    );

    const assetColumns = await sql.all<{ name: string }>(
      'PRAGMA table_info(filevora_assets)',
    );
    assert.ok(assetColumns.some((column) => column.name === 'content_id'));
    const versionColumns = await sql.all<{ name: string }>(
      'PRAGMA table_info(filevora_asset_versions)',
    );
    assert.ok(
      versionColumns.some((column) => column.name === 'content_version_id'),
    );
    const contentColumns = await sql.all<{ name: string }>(
      'PRAGMA table_info(filevora_contents)',
    );
    assert.ok(
      contentColumns.some((column) => column.name === 'placeholder_json'),
    );
    const checksumIndex = await sql.get<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?`,
      ['filevora_assets_tenant_checksum'],
    );
    assert.equal(checksumIndex?.name, 'filevora_assets_tenant_checksum');

    for (const name of ['filevora_contents', 'filevora_content_versions']) {
      assert.equal(/\bfiles\b/.test(name), false);
      assert.equal(/\bvariants\b/.test(name), false);
    }
  });
});

test('content identity is unique on tenant, checksum, and bytes', async () => {
  await withSqlite(async (raw) => {
    await migrate(raw, 'sqlite');
    const sql = hostSql(raw);
    const contentId = createId('cnt');
    await sql.run(
      `INSERT INTO filevora_contents
        (id, tenant_id, checksum, bytes, detected_mime, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [contentId, 'tenant-a', CHECKSUM_A, 100, 'image/jpeg', NOW, NOW],
    );
    const stored = await sql.get<{
      id: string;
      ref_count: number;
      purge_state: string;
      storage_key: string | null;
    }>(
      `SELECT id, ref_count, purge_state, storage_key
       FROM filevora_contents WHERE id = ?`,
      [contentId],
    );
    assert.equal(stored?.id, contentId);
    assert.equal(stored?.ref_count, 0);
    assert.equal(stored?.purge_state, 'active');
    assert.equal(stored?.storage_key, null);

    await assert.rejects(
      () =>
        sql.run(
          `INSERT INTO filevora_contents
            (id, tenant_id, checksum, bytes, detected_mime, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [createId('cnt'), 'tenant-a', CHECKSUM_A, 100, 'image/png', NOW, NOW],
        ),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /UNIQUE constraint failed/);
        assert.match(error.message, /tenant_id/);
        assert.match(error.message, /checksum/);
        assert.match(error.message, /bytes/);
        assert.equal(error.message.includes('detected_mime'), false);
        return true;
      },
    );

    await sql.run(
      `INSERT INTO filevora_contents
        (id, tenant_id, checksum, bytes, detected_mime, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [createId('cnt'), 'tenant-a', CHECKSUM_A, 101, 'image/jpeg', NOW, NOW],
    );
    await sql.run(
      `INSERT INTO filevora_contents
        (id, tenant_id, checksum, bytes, detected_mime, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [createId('cnt'), 'tenant-b', CHECKSUM_A, 100, 'image/jpeg', NOW, NOW],
    );

    const versionId = createId('cver');
    await sql.run(
      `INSERT INTO filevora_content_versions
        (id, content_id, tenant_id, name, recipe_id, recipe_version,
         storage_key, mime, bytes, checksum, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        versionId,
        contentId,
        'tenant-a',
        'thumbnail',
        'preset:card',
        1,
        'shared/thumb.webp',
        'image/webp',
        20,
        CHECKSUM_B,
        'ready',
        NOW,
      ],
    );
    const version = await sql.get<{ id: string }>(
      'SELECT id FROM filevora_content_versions WHERE id = ?',
      [versionId],
    );
    assert.equal(version?.id, versionId);
    await assert.rejects(
      () =>
        sql.run(
          `INSERT INTO filevora_content_versions
            (id, content_id, tenant_id, name, recipe_id, recipe_version,
             storage_key, mime, bytes, checksum, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            createId('cver'),
            contentId,
            'tenant-a',
            'thumbnail',
            'preset:card',
            1,
            'shared/other.webp',
            'image/webp',
            21,
            CHECKSUM_A,
            'ready',
            NOW,
          ],
        ),
      /UNIQUE constraint failed/,
    );
    await sql.run(
      `INSERT INTO filevora_content_versions
        (id, content_id, tenant_id, name, recipe_id, recipe_version,
         storage_key, mime, bytes, checksum, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        createId('cver'),
        contentId,
        'tenant-a',
        'thumbnail',
        'preset:card',
        2,
        'shared/thumb-v2.webp',
        'image/webp',
        22,
        CHECKSUM_B,
        'ready',
        NOW,
      ],
    );

    await migrate(raw, 'sqlite');
    const still = await sql.get<{ id: string }>(
      'SELECT id FROM filevora_contents WHERE id = ?',
      [contentId],
    );
    assert.equal(still?.id, contentId);
  });
});

test('the unique key does not include MIME; MySQL prefixes checksum only', () => {
  for (const dialect of ['sqlite', 'postgres'] as const) {
    const sql = hostStatements(dialect).join('\n');
    assert.match(
      sql,
      /CREATE UNIQUE INDEX IF NOT EXISTS filevora_contents_identity ON filevora_contents \(tenant_id, checksum, bytes\)/,
    );
    assert.match(sql, /content_id TEXT/);
    assert.match(sql, /content_version_id TEXT/);
    assert.equal(
      sql.includes(
        'filevora_contents_identity ON filevora_contents (tenant_id, checksum, bytes, detected_mime)',
      ),
      false,
    );
  }
  const mysql = hostStatements('mysql').join('\n');
  assert.match(
    mysql,
    /CREATE UNIQUE INDEX filevora_contents_identity ON filevora_contents \(tenant_id, checksum\(64\), bytes\)/,
  );
  assert.match(mysql, /content_id VARCHAR\(64\)/);
  assert.match(mysql, /content_version_id VARCHAR\(64\)/);
  assert.match(
    postMigrateStatements('mysql').join('\n'),
    /CREATE INDEX filevora_assets_tenant_checksum ON filevora_assets \(tenant_id, checksum\(64\)\)/,
  );
  assert.match(
    postMigrateStatements('sqlite').join('\n'),
    /CREATE INDEX IF NOT EXISTS filevora_assets_tenant_checksum ON filevora_assets \(tenant_id, checksum\)/,
  );
});

test('content object keys sit outside the file deletion prefix', () => {
  const tenantId = 'acme';
  const fileId = 'file_abc';
  const contentId = createId('cnt');
  assert.match(contentId, /^cnt_[A-Za-z0-9_-]+$/);
  const root = tenantPath(tenantId);
  const filePrefix = `${root}/${fileId}_`;
  const key = contentObjectKey(tenantId, contentId, 'original', '.jpg');
  assert.equal(key, `${root}/c/${contentId}/original.jpg`);
  assert.equal(key.startsWith(`${fileId}_`), false);
  assert.equal(key.startsWith(filePrefix), false);
  assert.equal(key.startsWith(`${root}/c_`), false);
  assert.equal(
    contentObjectKey(tenantId, contentId, 'thumbnail', 'webp'),
    `${root}/c/${contentId}/thumbnail.webp`,
  );

  const sharedHls = contentHlsPackagePrefix(tenantId, contentId, 'hlp_pkg');
  assert.equal(sharedHls, `${root}/c/${contentId}/hls/hlp_pkg/`);
  assert.equal(sharedHls.startsWith(filePrefix), false);

  const fileKey = assetObjectKey(tenantId, fileId, 'original', 'jpg');
  assert.equal(fileKey, `${root}/${fileId}_original.jpg`);
  assert.equal(fileKey.startsWith(filePrefix), true);
  assert.equal(
    hlsPackagePrefix(tenantId, fileId, 'hlp_pkg'),
    `${root}/${fileId}_hls/hlp_pkg/`,
  );
  assert.equal(
    hlsPackagePrefix(tenantId, fileId, 'hlp_pkg').startsWith(filePrefix),
    true,
  );

  for (const bad of ['', '.', '..', 'cnt/nested']) {
    assert.throws(
      () => contentObjectKey(tenantId, bad, 'original', 'bin'),
      (error: unknown) => {
        assert.equal(isFileSdkError(error), true);
        if (isFileSdkError(error)) assert.equal(error.code, 'INVALID_RECIPE');
        return true;
      },
    );
    assert.throws(() => contentHlsPackagePrefix(tenantId, bad, 'hlp_pkg'));
  }
  assert.throws(() => contentHlsPackagePrefix(tenantId, contentId, '../x'));
});
