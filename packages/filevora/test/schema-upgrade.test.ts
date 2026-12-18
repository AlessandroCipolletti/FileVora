import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openMysql } from '../dist/metadata/mysql-sql.js';
import { openPostgres } from '../dist/metadata/postgres-sql.js';
import { migrate } from '../dist/metadata/migrate.js';
import { openSqlite } from '../dist/metadata/sqlite.js';
import { verifyUpgrade } from './schema-upgrade-checks.ts';
import { FIXTURE, insertRow } from './schema-upgrade-fixture.ts';

test('0.5.x schema upgrades cleanly on SQLite without data loss and migrate is idempotent', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-upgrade-sqlite-db-'));
  const dbPath = path.join(dir, 'legacy-05x.sqlite');
  try {
    await verifyUpgrade({
      dialect: 'sqlite',
      databaseUrl: `sqlite://${dbPath}`,
      openRawSql: async () => openSqlite(dbPath),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('0.5.x schema upgrades cleanly on PostgreSQL without data loss and migrate is idempotent', async (t) => {
  const url = process.env.FILEVORA_POSTGRES_URL;
  if (!url) {
    t.skip('FILEVORA_POSTGRES_URL is not set');
    return;
  }
  const schema = `filevora_upgrade_${Date.now()}_${process.pid}`;
  try {
    await verifyUpgrade({
      dialect: 'postgres',
      databaseUrl: url,
      schema,
      openRawSql: () => openPostgres(url, schema),
    });
  } finally {
    const cleanup = await openPostgres(url, 'public');
    try {
      await cleanup.exec(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await cleanup.close();
    }
  }
});

test('0.5.x schema upgrades cleanly on MySQL without data loss and migrate is idempotent', async (t) => {
  const baseUrl = process.env.FILEVORA_MYSQL_URL;
  if (!baseUrl) {
    t.skip('FILEVORA_MYSQL_URL is not set');
    return;
  }
  const dbName = `filevora_upgrade_${Date.now()}_${process.pid}`;
  const parsed = new URL(baseUrl);
  parsed.pathname = `/${dbName}`;
  const isolatedUrl = parsed.toString();

  const admin = await openMysql(baseUrl);
  try {
    await admin.exec(`CREATE DATABASE \`${dbName}\``);
  } finally {
    await admin.close();
  }

  try {
    await verifyUpgrade({
      dialect: 'mysql',
      databaseUrl: isolatedUrl,
      openRawSql: () => openMysql(isolatedUrl),
    });
  } finally {
    const cleanup = await openMysql(baseUrl);
    try {
      await cleanup.exec(`DROP DATABASE IF EXISTS \`${dbName}\``);
    } finally {
      await cleanup.close();
    }
  }
});

test('migrate adds nullable focus_json and a second migrate is a no-op', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-focus-json-'));
  const dbPath = path.join(dir, 'focus.sqlite');
  const sql = openSqlite(dbPath);
  try {
    for (const statement of FIXTURE.ddl.sqlite) await sql.exec(statement);
    const asset = FIXTURE.seed.assets[0]!;
    await insertRow(
      sql,
      'filevora_assets',
      asset as unknown as Record<string, unknown>,
    );
    const before = await sql.get<Record<string, unknown>>(
      'SELECT * FROM filevora_assets WHERE id = ?',
      [asset.id],
    );
    assert.ok(before);
    assert.equal(Object.hasOwn(before, 'focus_json'), false);
    assert.equal(Object.hasOwn(before, 'description_subject_json'), false);
    await migrate(sql, 'sqlite');
    const after = await sql.get<{
      focus_json: string | null;
      description_subject_json: string | null;
      original_name: string;
      bytes: number | string;
      checksum: string | null;
      original_object_key: string | null;
      metadata_json: string;
    }>(
      `SELECT focus_json, description_subject_json, original_name, bytes, checksum,
              original_object_key, metadata_json
       FROM filevora_assets WHERE id = ?`,
      [asset.id],
    );
    assert.ok(after);
    assert.equal(after.focus_json, null);
    assert.equal(after.description_subject_json, null);
    assert.equal(after.original_name, asset.original_name);
    assert.equal(Number(after.bytes), asset.bytes);
    assert.equal(after.checksum, asset.checksum);
    assert.equal(after.original_object_key, asset.original_object_key);
    assert.equal(after.metadata_json, asset.metadata_json);
    const snap = await sql.get<Record<string, unknown>>(
      'SELECT * FROM filevora_assets WHERE id = ?',
      [asset.id],
    );
    await migrate(sql, 'sqlite');
    const again = await sql.get<Record<string, unknown>>(
      'SELECT * FROM filevora_assets WHERE id = ?',
      [asset.id],
    );
    assert.deepEqual(again, snap);
    assert.equal(again?.focus_json, null);
    assert.equal(again?.description_subject_json, null);
  } finally {
    await sql.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
