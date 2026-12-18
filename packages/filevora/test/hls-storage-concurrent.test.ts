import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sweepStaleHlsPackages } from '../dist/hls/cleanup.js';
import { hlsFilePrefix } from '../dist/hls/keys.js';
import { readHlsMetadata } from '../dist/hls/metadata.js';
import { openBackend } from '../dist/metadata/backend.js';
import { openMysql } from '../dist/metadata/mysql-sql.js';
import { openPostgres } from '../dist/metadata/postgres-sql.js';
import type { Sql } from '../dist/metadata/sqlite.js';
import { createTestFiles } from '../dist/testing/index.js';
import {
  harness,
  type HlsRow,
  hlsRows,
  media,
  packagesOf,
  publish,
  referencedKeys,
  skipWithoutFfmpeg,
  SLOW,
  spyStorage,
  uploadVideo,
} from './hls-storage-helpers.ts';

/**
 * Two publishes of one file through two database connections (two worker
 * processes). The first holds its switch transaction open until the second
 * has started its own, so without the file-row lock both would insert a row.
 * SQLite shares one connection: node:sqlite waits for a busy lock
 * synchronously, which would block the first transaction in this process.
 */
async function raceTwoPublishes(
  overrides: Parameters<typeof createTestFiles>[0],
): Promise<void> {
  const h = await harness(overrides);
  const shared = h.sql.dialect === 'sqlite';
  const other = shared ? h.sql : await openBackend(h.testFiles.files.config);
  try {
    const file = await uploadVideo(h, media.land);
    let secondStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      secondStarted = resolve;
    });
    const isSwitchInsert = (statement: string) =>
      /INSERT INTO variants/.test(statement) &&
      statement.includes('metadata_json');
    const isLiveCheck = (statement: string) =>
      /FROM files WHERE id = \? AND deleted_at IS NULL AND trashed_at IS NULL/.test(
        statement,
      );
    const holding: Sql = {
      ...h.sql,
      dialect: h.sql.dialect,
      get: (statement, params) => h.sql.get(statement, params),
      all: (statement, params) => h.sql.all(statement, params),
      exec: (statement) => h.sql.exec(statement),
      transaction: (fn) => h.sql.transaction(fn),
      close: () => h.sql.close(),
      async run(statement, params) {
        await h.sql.run(statement, params);
        if (isSwitchInsert(statement)) {
          // SQLite serializes writers in BEGIN IMMEDIATE, so do not wait forever.
          await Promise.race([
            started,
            new Promise((resolve) => setTimeout(resolve, 300)),
          ]);
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
      },
    };
    const second: Sql = {
      ...other,
      dialect: other.dialect,
      get(statement, params) {
        if (isLiveCheck(statement)) secondStarted();
        return other.get(statement, params);
      },
      all: (statement, params) => other.all(statement, params),
      run: (statement, params) => other.run(statement, params),
      exec: (statement) => other.exec(statement),
      transaction: (fn) => other.transaction(fn),
      close: () => other.close(),
    };
    // The second switch starts only once the first is inside its transaction.
    let firstInside: () => void = () => undefined;
    const inside = new Promise<void>((resolve) => {
      firstInside = resolve;
    });
    const firstSql: Sql = {
      ...holding,
      get(statement, params) {
        if (isLiveCheck(statement)) firstInside();
        return holding.get(statement, params);
      },
    };
    const gated = spyStorage(h.storage, async (input) => {
      if (input.key.endsWith('/master.m3u8')) await inside;
    });
    const results = await Promise.all([
      publish(h, file, { sql: firstSql, recipeId: 'video-hls' }),
      publish(h, file, {
        sql: second,
        storage: gated.storage,
        recipeId: 'video-hls-alt',
      }),
    ]);
    const rows = await hlsRows(h, file.id);
    assert.equal(rows.length, 1, 'exactly one hls row');
    const live = readHlsMetadata(rows[0]?.metadata_json)?.packageId;
    assert.ok(
      results.some((result) => result.packageId === live),
      'the row points at one of the two packages',
    );
    assert.deepEqual(await packagesOf(h, file), [live]);
    const stored = new Set(
      (await h.storage.list(hlsFilePrefix(file.tenant_id, file.id))).map(
        (item) => item.key,
      ),
    );
    for (const key of await referencedKeys(
      h.storage,
      rows[0]?.storage_key ?? '',
    )) {
      assert.ok(stored.has(key), `${key} exists`);
    }
  } finally {
    if (!shared) await other.close();
    await h.close();
  }
}

test(
  'concurrent publishes of one file leave one row and one package (sqlite)',
  SLOW,
  async (t) => {
    if (skipWithoutFfmpeg(t)) return;
    await raceTwoPublishes({});
  },
);

test(
  'concurrent publishes of one file leave one row and one package (postgres)',
  SLOW,
  async (t) => {
    if (skipWithoutFfmpeg(t)) return;
    const url = process.env.FILEVORA_POSTGRES_URL;
    if (!url) {
      t.skip('FILEVORA_POSTGRES_URL is not set');
      return;
    }
    const schema = `filevora_hls_race_${Date.now()}_${process.pid}`;
    try {
      await raceTwoPublishes({ database: { url, schema } } as Parameters<
        typeof createTestFiles
      >[0]);
    } finally {
      const cleanup = await openPostgres(url, 'public');
      try {
        await cleanup.exec(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      } finally {
        await cleanup.close();
      }
    }
  },
);

test(
  'concurrent publishes of one file leave one row and one package (mysql)',
  SLOW,
  async (t) => {
    if (skipWithoutFfmpeg(t)) return;
    const baseUrl = process.env.FILEVORA_MYSQL_URL;
    if (!baseUrl) {
      t.skip('FILEVORA_MYSQL_URL is not set');
      return;
    }
    const dbName = `filevora_hls_race_${Date.now()}_${process.pid}`;
    const parsed = new URL(baseUrl);
    parsed.pathname = `/${dbName}`;
    const admin = await openMysql(baseUrl);
    try {
      await admin.exec(`CREATE DATABASE \`${dbName}\``);
    } finally {
      await admin.close();
    }
    try {
      await raceTwoPublishes({
        database: { url: parsed.toString() },
      } as Parameters<typeof createTestFiles>[0]);
    } finally {
      const cleanup = await openMysql(baseUrl);
      try {
        await cleanup.exec(`DROP DATABASE IF EXISTS \`${dbName}\``);
      } finally {
        await cleanup.close();
      }
    }
  },
);

test(
  'the sweep never deletes the package the row points at, even with unreadable metadata',
  SLOW,
  async (t) => {
    if (skipWithoutFfmpeg(t)) return;
    const h = await harness();
    try {
      const file = await uploadVideo(h, media.land);
      const current = await publish(h, file);
      await h.sql.run(
        `UPDATE variants SET metadata_json = ? WHERE file_id = ? AND name = 'hls'`,
        ['{not json', file.id],
      );
      const orphan = `${hlsFilePrefix(file.tenant_id, file.id)}hlp_orphan/seg_00000.m4s`;
      await h.storage.putObject({ key: orphan, body: Buffer.from('stale') });
      const swept = await sweepStaleHlsPackages({
        sql: h.sql,
        storage: h.storage,
        graceMs: 0,
      });
      assert.equal(swept.deletedPackages, 1);
      assert.deepEqual(await packagesOf(h, file), [current.packageId]);
      const row = (await hlsRows(h, file.id))[0] as HlsRow;
      await referencedKeys(h.storage, row.storage_key);
    } finally {
      await h.close();
    }
  },
);
