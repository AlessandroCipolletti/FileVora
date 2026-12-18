import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { contentObjectKey, createId, sha256 } from '../dist/ids.js';
import { migrate } from '../dist/metadata/migrate.js';
import { openMysql } from '../dist/metadata/mysql-sql.js';
import { openPostgres } from '../dist/metadata/postgres-sql.js';
import { openSqlite, type Sql } from '../dist/metadata/sqlite.js';
import {
  attachContent,
  detachContent,
  finalizeContentRelease,
} from '../dist/server/content-ref.js';
import { createS3Storage } from '../dist/storage/s3.js';
import { startS3Emulator } from '../dist/storage/s3-emulator.js';
import type { StorageDriver } from '../dist/types/index.js';
import { readObject, TENANT } from './dedup-refcount-helpers.ts';

async function seedRaceContent(
  sql: Sql,
  storage: StorageDriver,
  label: string,
): Promise<{ contentId: string; key: string; body: Buffer }> {
  const contentId = createId('cnt');
  const body = Buffer.from(`race-${label}-${contentId}`);
  const key = contentObjectKey(TENANT, contentId, 'original', 'bin');
  await storage.putObject({
    key,
    body,
    contentType: 'application/octet-stream',
  });
  const now = new Date().toISOString();
  await sql.run(
    `INSERT INTO filevora_contents (
      id, tenant_id, checksum, bytes, detected_mime, storage_key,
      ref_count, purge_state, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 'application/octet-stream', ?, 1, 'active', ?, ?)`,
    [contentId, TENANT, sha256(body), body.byteLength, key, now, now],
  );
  return { contentId, key, body };
}

async function assertStillReferenced(
  sql: Sql,
  storage: StorageDriver,
  seeded: { contentId: string; key: string; body: Buffer },
): Promise<void> {
  const finalized = await finalizeContentRelease(
    sql,
    storage,
    seeded.contentId,
  );
  assert.equal(finalized.released, false);
  assert.equal(finalized.bytesFreed, 0);
  assert.deepEqual(await readObject(storage, seeded.key), seeded.body);
  const row = await sql.get<{ ref_count: number; purge_state: string }>(
    'SELECT ref_count, purge_state FROM filevora_contents WHERE id = ?',
    [seeded.contentId],
  );
  assert.ok(row);
  assert.equal(Number(row.ref_count), 1);
  assert.equal(row.purge_state, 'active');
}

function emulatorStorage(endpoint: string): StorageDriver {
  return createS3Storage({
    endpoint,
    bucket: 'filevora-test',
    region: 'us-east-1',
    accessKeyId: 'test',
    secretAccessKey: 'test-secret-value',
    forcePathStyle: true,
  } as Parameters<typeof createS3Storage>[0]);
}

interface WorkerNote {
  ok?: boolean;
  message?: string;
  phase?: 'locked' | 'starting';
}

function spawnRefcountWorker(
  database: string,
  op: 'attach' | 'detach',
  contentId: string,
  hold: boolean,
): Worker {
  return new Worker(new URL('./dedup-refcount-worker.ts', import.meta.url), {
    execArgv: [
      '--experimental-strip-types',
      '--disable-warning=ExperimentalWarning',
    ],
    workerData: { database, op, contentId, hold },
  });
}

/** True when another connection already holds the SQLite write lock. */
function sqliteWriteLockHeld(database: string): boolean {
  const db = new DatabaseSync(database);
  db.exec('PRAGMA busy_timeout = 150');
  try {
    db.exec('BEGIN IMMEDIATE');
    db.exec('ROLLBACK');
    return false;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/locked|busy/i.test(message)) return true;
    throw error;
  } finally {
    db.close();
  }
}

/**
 * Detach holds the write lock after reading the content row. Attach then
 * blocks on `BEGIN IMMEDIATE`. The probe must fail to take that lock before
 * detach is released, so a fast sequential run cannot pass this test.
 */
function sqliteOverlap(database: string, contentId: string): Promise<void> {
  const detach = spawnRefcountWorker(database, 'detach', contentId, true);
  let attach: Worker | undefined;
  return new Promise<void>((resolve, reject) => {
    let detachDone = false;
    let attachDone = false;
    let failed = false;
    const fail = (error: Error) => {
      if (failed) return;
      failed = true;
      clearTimeout(timer);
      detach.postMessage('release');
      const stop = Promise.all([detach.terminate(), attach?.terminate()]);
      void stop.finally(() => reject(error));
    };
    const timer = setTimeout(() => {
      fail(new Error('SQLite refcount overlap timed out'));
    }, 10_000);
    const finish = () => {
      if (failed || !detachDone || !attachDone) return;
      clearTimeout(timer);
      resolve();
    };
    const watch = (worker: Worker, which: 'detach' | 'attach') => {
      worker.on('message', (message: WorkerNote) => {
        if (message.phase === 'locked' && which === 'detach') {
          attach = spawnRefcountWorker(database, 'attach', contentId, false);
          watch(attach, 'attach');
          return;
        }
        if (message.phase === 'starting' && which === 'attach') {
          try {
            if (!sqliteWriteLockHeld(database)) {
              fail(
                new Error(
                  'attach did not overlap the detach transaction on SQLite',
                ),
              );
              return;
            }
          } catch (error) {
            fail(error instanceof Error ? error : new Error(String(error)));
            return;
          }
          detach.postMessage('release');
          return;
        }
        if (message.ok === false) {
          fail(new Error(message.message ?? `${which} refcount worker failed`));
          return;
        }
        if (message.ok === true) {
          if (which === 'detach') detachDone = true;
          else attachDone = true;
          finish();
        }
      });
      worker.on('error', (error) => fail(error));
      worker.on('exit', (code) => {
        if (code !== 0) {
          fail(new Error(`${which} refcount worker exited ${code}`));
        }
      });
    };
    watch(detach, 'detach');
  });
}

/**
 * Detach locks the content row and waits. Attach must block on that lock
 * before detach commits. `waitingLocks` counts sessions waiting on it.
 */
async function holdLockOverlap(
  input: {
    primary: Sql;
    secondary: Sql;
    contentId: string;
    open: () => Promise<Sql>;
  },
  waitingLocks: (sql: Sql) => Promise<number>,
): Promise<void> {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let holding!: () => void;
  const held = new Promise<void>((resolve) => {
    holding = resolve;
  });
  let paused = false;
  const gated: Sql = {
    dialect: input.primary.dialect,
    exec: (statement) => input.primary.exec(statement),
    all: (statement, params) => input.primary.all(statement, params),
    run: (statement, params) => input.primary.run(statement, params),
    transaction: (fn) => input.primary.transaction(fn),
    close: () => input.primary.close(),
    async get<T>(
      statement: string,
      params?: unknown[],
    ): Promise<T | undefined> {
      const row = await input.primary.get<T>(statement, params);
      if (
        !paused &&
        statement.includes('filevora_contents') &&
        statement.includes('FOR UPDATE')
      ) {
        paused = true;
        holding();
        await released;
      }
      return row;
    },
  };
  const detached = detachContent(gated, input.contentId);
  let attached: Promise<unknown> | undefined;
  try {
    await held;
    attached = attachContent(input.secondary, input.contentId);
    const watcher = await input.open();
    try {
      const deadline = Date.now() + 5_000;
      let waiting = 0;
      while (Date.now() < deadline) {
        waiting = await waitingLocks(watcher);
        if (waiting > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      if (waiting < 1) {
        throw new Error('attach did not block on the content row lock');
      }
    } finally {
      await watcher.close();
    }
    release();
    await Promise.all([detached, attached]);
  } finally {
    release();
    await Promise.allSettled([detached, ...(attached ? [attached] : [])]);
  }
}

async function exerciseRefcountRace(
  open: () => Promise<Sql>,
  storage: StorageDriver,
  overlap: (input: {
    primary: Sql;
    secondary: Sql;
    contentId: string;
  }) => Promise<void>,
): Promise<void> {
  const primary = await open();
  const secondary = await open();
  try {
    const parallel = await seedRaceContent(primary, storage, 'parallel');
    await overlap({
      primary,
      secondary,
      contentId: parallel.contentId,
    });
    await assertStillReferenced(primary, storage, parallel);

    const detachedFirst = await seedRaceContent(primary, storage, 'detach');
    const detached = await detachContent(primary, detachedFirst.contentId);
    assert.equal(detached.release, true);
    assert.deepEqual(
      await readObject(storage, detachedFirst.key),
      detachedFirst.body,
    );
    await attachContent(secondary, detachedFirst.contentId);
    await assertStillReferenced(primary, storage, detachedFirst);

    const attachedFirst = await seedRaceContent(primary, storage, 'attach');
    await attachContent(secondary, attachedFirst.contentId);
    const afterAttach = await detachContent(primary, attachedFirst.contentId);
    assert.equal(afterAttach.release, false);
    await assertStillReferenced(primary, storage, attachedFirst);

    const released = await seedRaceContent(primary, storage, 'release');
    const gone = await detachContent(primary, released.contentId);
    assert.equal(gone.release, true);
    const finalized = await finalizeContentRelease(
      primary,
      storage,
      released.contentId,
    );
    assert.equal(finalized.released, true);
    assert.equal(finalized.bytesFreed, released.body.byteLength);
    assert.equal(await readObject(storage, released.key), null);
    const missing = await primary.get<{ id: string }>(
      'SELECT id FROM filevora_contents WHERE id = ?',
      [released.contentId],
    );
    assert.equal(missing, undefined);
  } finally {
    await primary.close();
    await secondary.close();
  }
}

test('attach during detach keeps the object (sqlite)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-dedup-race-sqlite-'));
  const database = path.join(dir, 'meta.sqlite');
  const emulator = await startS3Emulator({
    bucket: 'filevora-test',
    secret: 'test-secret-value',
  });
  const storage = emulatorStorage(emulator.url);
  const setup = openSqlite(database);
  try {
    await migrate(setup, 'sqlite');
  } finally {
    await setup.close();
  }
  try {
    await exerciseRefcountRace(
      () => Promise.resolve(openSqlite(database)),
      storage,
      ({ contentId }) => sqliteOverlap(database, contentId),
    );
  } finally {
    await storage.close?.();
    await emulator.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('attach during detach keeps the object (postgres)', async (t) => {
  const url = process.env.FILEVORA_POSTGRES_URL;
  if (!url) {
    t.skip('FILEVORA_POSTGRES_URL is not set');
    return;
  }
  const schema = `filevora_dedup_race_${Date.now()}_${process.pid}`;
  const emulator = await startS3Emulator({
    bucket: 'filevora-test',
    secret: 'test-secret-value',
  });
  const storage = emulatorStorage(emulator.url);
  const setup = await openPostgres(url, schema);
  try {
    await migrate(setup, 'postgres');
  } finally {
    await setup.close();
  }
  try {
    await exerciseRefcountRace(
      () => openPostgres(url, schema),
      storage,
      ({ primary, secondary, contentId }) =>
        holdLockOverlap(
          {
            primary,
            secondary,
            contentId,
            open: () => openPostgres(url, schema),
          },
          async (watcher) => {
            // A row-lock waiter shows up as locktype transactionid (relation
            // is null), with the blocked statement still in pg_stat_activity.
            const row = await watcher.get<{ n: number }>(
              `SELECT COUNT(*)::int AS n FROM pg_stat_activity
               WHERE datname = current_database()
                 AND wait_event_type = 'Lock'
                 AND query LIKE '%filevora_contents%'
                 AND pid <> pg_backend_pid()`,
            );
            return Number(row?.n ?? 0);
          },
        ),
    );
  } finally {
    await storage.close?.();
    await emulator.close();
    const cleanup = await openPostgres(url, 'public');
    try {
      await cleanup.exec(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await cleanup.close();
    }
  }
});

test('attach during detach keeps the object (mysql)', async (t) => {
  const baseUrl = process.env.FILEVORA_MYSQL_URL;
  if (!baseUrl) {
    t.skip('FILEVORA_MYSQL_URL is not set');
    return;
  }
  const dbName = `filevora_dedup_race_${Date.now()}_${process.pid}`;
  const parsed = new URL(baseUrl);
  parsed.pathname = `/${dbName}`;
  const isolatedUrl = parsed.toString();
  const admin = await openMysql(baseUrl);
  try {
    await admin.exec(`CREATE DATABASE \`${dbName}\``);
  } finally {
    await admin.close();
  }
  const emulator = await startS3Emulator({
    bucket: 'filevora-test',
    secret: 'test-secret-value',
  });
  const storage = emulatorStorage(emulator.url);
  const setup = await openMysql(isolatedUrl);
  try {
    await migrate(setup, 'mysql');
  } finally {
    await setup.close();
  }
  try {
    await exerciseRefcountRace(
      () => openMysql(isolatedUrl),
      storage,
      ({ primary, secondary, contentId }) =>
        holdLockOverlap(
          {
            primary,
            secondary,
            contentId,
            open: () => openMysql(isolatedUrl),
          },
          async (watcher) => {
            const row = await watcher.get<{ n: number }>(
              `SELECT COUNT(*) AS n
               FROM performance_schema.data_lock_waits AS w
               INNER JOIN performance_schema.data_locks AS l
                 ON l.engine_lock_id = w.requesting_engine_lock_id
               WHERE l.object_schema = ? AND l.object_name = 'filevora_contents'`,
              [dbName],
            );
            return Number(row?.n ?? 0);
          },
        ),
    );
  } finally {
    await storage.close?.();
    await emulator.close();
    const cleanup = await openMysql(baseUrl);
    try {
      await cleanup.exec(`DROP DATABASE IF EXISTS \`${dbName}\``);
    } finally {
      await cleanup.close();
    }
  }
});
