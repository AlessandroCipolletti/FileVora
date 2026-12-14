/**
 * 1.4.0 on a 1.3 schema: `FILEVORA_AUTO_MIGRATE=false` and `filevora migrate`
 * not run yet, so `filevora_asset_versions.metadata_json` is missing. Reads of
 * file versions keep working; only HLS publishing fails, with INVALID_CONFIG,
 * until the migration runs.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { runCli } from '../dist/cli/main.js';
import { isFileSdkError } from '../dist/errors/error.js';
import { migrate } from '../dist/metadata/migrate.js';
import { openMysql } from '../dist/metadata/mysql-sql.js';
import { openPostgres } from '../dist/metadata/postgres-sql.js';
import { openSqlite, type Sql } from '../dist/metadata/sqlite.js';
import {
  hasVersionMetadataColumn,
  versionMetadataSelect,
} from '../dist/metadata/version-columns.js';
import { createTestFiles, type TestFiles } from '../dist/testing/index.js';
import type { FileRecord } from '../dist/types/index.js';

let root = '';
let clip = '';
let available = false;

before(() => {
  root = mkdtempSync(path.join(tmpdir(), 'filevora-hls-schema-'));
  if (spawnSync('ffmpeg', ['-version']).status !== 0) return;
  if (spawnSync('ffprobe', ['-version']).status !== 0) return;
  clip = path.join(root, 'clip.mp4');
  const result = spawnSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x240:rate=25:duration=4',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=4',
      '-shortest',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      clip,
    ],
    { encoding: 'utf8' },
  );
  available = result.status === 0;
});

after(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

async function upload(
  h: TestFiles,
  file: string,
  preset: string,
): Promise<FileRecord> {
  const body = new Uint8Array(readFileSync(file));
  const ctx = { principal: h.principal };
  const session = await h.files.createUpload(
    {
      filename: path.basename(file),
      mimeType: 'video/mp4',
      bytes: body.byteLength,
      preset,
    },
    ctx,
  );
  for (let part = 1; part <= session.partCount; part += 1) {
    const start = (part - 1) * session.partSize;
    await h.files.writePart(
      session.id,
      part,
      body.subarray(start, start + session.partSize),
      ctx,
    );
  }
  return h.files.completeUpload(session.id, {}, ctx);
}

/** A database migrated by 1.4.0 minus the 1.4.0 column, i.e. a 1.3 schema. */
async function schemaWithoutVersionMetadata(file: string): Promise<void> {
  const sql = openSqlite(file);
  try {
    await migrate(sql, 'sqlite');
    await sql.exec(
      'ALTER TABLE filevora_asset_versions DROP COLUMN metadata_json',
    );
    assert.equal(await hasVersionMetadataColumn(sql), false);
  } finally {
    await sql.close();
  }
}

test(
  '1.4.0 reads files on a 1.3 schema without auto-migrate; HLS needs filevora migrate',
  {
    timeout: 120_000,
  },
  async (t) => {
    if (!available) {
      t.skip('ffmpeg and ffprobe are not available');
      return;
    }
    const database = path.join(root, 'old-schema.sqlite');
    await schemaWithoutVersionMetadata(database);
    const h = await createTestFiles({
      database: { url: `sqlite://${database}`, autoMigrate: false },
      hls: { defaultRenditions: [240], segmentSeconds: 2 },
    });
    const ctx = { principal: h.principal };
    try {
      // Upload, processing, get, list, delivery, and stored events all read versions.
      const uploaded = await upload(h, clip, 'poster');
      assert.equal(uploaded.processingState, 'ready');
      const record = await h.files.get(uploaded.id, ctx);
      assert.ok(record.variants.some((item) => item.name === 'poster'));
      assert.ok(record.info?.versions.poster);
      const delivery = await h.files.getDeliveryUrls(
        uploaded.id,
        { baseUrl: 'https://files.example.test' },
        ctx,
      );
      assert.ok(delivery.versions.poster?.url);
      const listed = await h.files.list({}, ctx);
      assert.ok(listed.items.some((item) => item.id === uploaded.id));
      const events = await h.files.listEvents(ctx, { fileId: uploaded.id });
      assert.ok(
        events.events.some((event) => event.type === 'processing.completed'),
      );
      await assert.rejects(
        h.files.getHlsInfo(uploaded.id, ctx),
        (error: unknown) => isFileSdkError(error) && error.code === 'NOT_FOUND',
      );

      // HLS cannot be written until the migration runs; the poster stays.
      const failed = await h.files.reprocessFile(
        uploaded.id,
        { preset: 'video-hls' },
        ctx,
      );
      assert.equal(failed.type, 'hls');
      assert.equal(failed.state, 'failed');
      assert.equal(failed.errorCode, 'INVALID_CONFIG');
      const partial = await h.files.get(uploaded.id, ctx);
      assert.equal(partial.processingState, 'partially_ready');
      assert.ok(partial.info?.versions.poster);

      // `filevora migrate` (here files.migrate()) adds the column; HLS works.
      await h.files.migrate();
      const job = await h.files.reprocessFile(
        uploaded.id,
        { preset: 'video-hls' },
        ctx,
      );
      assert.equal(job.state, 'succeeded', JSON.stringify(job));
      const info = await h.files.getHlsInfo(uploaded.id, ctx);
      assert.deepEqual(
        info.renditions.map((item) => item.name),
        ['240p'],
      );
      const ready = await h.files.get(uploaded.id, ctx);
      assert.equal(ready.processingState, 'ready');
      assert.equal(ready.info?.versions.hls?.hls?.packageId, info.packageId);
    } finally {
      await h.close();
    }
  },
);

test('filevora migrate adds the column even with FILEVORA_AUTO_MIGRATE=false', async () => {
  const database = path.join(root, 'cli-migrate.sqlite');
  await schemaWithoutVersionMetadata(database);
  let output = '';
  const code = await runCli(
    ['migrate'],
    {
      NODE_ENV: 'test',
      FILEVORA_DATABASE_URL: `sqlite://${database}`,
      FILEVORA_AUTO_MIGRATE: 'false',
      FILEVORA_S3_BUCKET: 'filevora-schema-test',
      FILEVORA_S3_REGION: 'us-east-1',
      FILEVORA_S3_ACCESS_KEY_ID: 'test',
      FILEVORA_S3_SECRET_ACCESS_KEY: 'test-secret',
      REDIS_URL: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379',
    },
    {
      stdout: (line) => {
        output += line;
      },
      stderr: (line) => {
        output += line;
      },
    },
  );
  assert.equal(code, 0, output);
  const sql = openSqlite(database);
  try {
    assert.equal(await hasVersionMetadataColumn(sql), true);
  } finally {
    await sql.close();
  }
});

/** Detection reads the catalog, so it also works inside a transaction. */
async function checkDetection(open: () => Promise<Sql>): Promise<void> {
  const migrated = await open();
  try {
    await migrate(migrated, migrated.dialect);
    assert.equal(await hasVersionMetadataColumn(migrated), true);
    await migrated.exec(
      'ALTER TABLE filevora_asset_versions DROP COLUMN metadata_json',
    );
  } finally {
    await migrated.close();
  }
  const old = await open();
  try {
    const select = await old.transaction(async () => {
      const expression = await versionMetadataSelect(old, 'v');
      // The transaction is still usable after detection.
      await old.all(
        `SELECT v.id, ${expression} FROM filevora_asset_versions v WHERE v.file_id = ?`,
        ['missing'],
      );
      return expression;
    });
    assert.equal(select, 'NULL AS metadata_json');
  } finally {
    await old.close();
  }
}

test('column detection on PostgreSQL', async (t) => {
  const url = process.env.FILEVORA_POSTGRES_URL;
  if (!url) {
    t.skip('FILEVORA_POSTGRES_URL is not set');
    return;
  }
  const schema = `filevora_hls_compat_${Date.now()}_${process.pid}`;
  try {
    await checkDetection(() => openPostgres(url, schema));
  } finally {
    const cleanup = await openPostgres(url, 'public');
    try {
      await cleanup.exec(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await cleanup.close();
    }
  }
});

test('column detection on MySQL', async (t) => {
  const baseUrl = process.env.FILEVORA_MYSQL_URL;
  if (!baseUrl) {
    t.skip('FILEVORA_MYSQL_URL is not set');
    return;
  }
  const dbName = `filevora_hls_compat_${Date.now()}_${process.pid}`;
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
    await checkDetection(() => openMysql(isolatedUrl));
  } finally {
    const cleanup = await openMysql(baseUrl);
    try {
      await cleanup.exec(`DROP DATABASE IF EXISTS \`${dbName}\``);
    } finally {
      await cleanup.close();
    }
  }
});

test('column detection on SQLite', async () => {
  const file = path.join(root, 'detect.sqlite');
  await checkDetection(async () => openSqlite(file));
});
