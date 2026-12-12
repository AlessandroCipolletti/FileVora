import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FileSdkError } from '../dist/errors/error.js';
import { openMysql } from '../dist/metadata/mysql-sql.js';
import { openPostgres } from '../dist/metadata/postgres-sql.js';
import type { Files } from '../dist/server/index.js';
import { startLocalStack } from './local-stack.ts';
import { uploadPng } from './trash-helpers.ts';

const principal = { id: 'user-a', tenantId: 'tenant-a' };

/**
 * Race restore against emptyTrash (purgeFile with onlyIfTrashed).
 * Public purge() also deletes live files, so restore-then-purge can both
 * succeed; emptyTrash is the trash-scoped purge path the ADR concurrency
 * rule protects.
 *
 * SQLite uses one DatabaseSync connection: overlapping transactions throw
 * "cannot start a transaction within a transaction". Cover both orderings
 * sequentially there; use a true parallel race on Postgres/MySQL.
 */
async function sequentialRestoreThenEmpty(files: Files): Promise<void> {
  const record = await uploadPng(files, principal, {
    filename: `seq-restore-${Date.now()}.png`,
  });
  await files.trash(record.id, { principal });
  const restored = await files.restore(record.id, { principal });
  assert.equal(restored.trashedAt, null);
  const emptied = await files.emptyTrash({ principal });
  assert.equal(emptied.filesPurged, 0);
  const live = await files.get(record.id, { principal });
  assert.equal(live.trashedAt, null);
  assert.equal(live.bytes, record.bytes);
}

async function sequentialEmptyThenRestore(files: Files): Promise<void> {
  const record = await uploadPng(files, principal, {
    filename: `seq-empty-${Date.now()}.png`,
  });
  await files.trash(record.id, { principal });
  const emptied = await files.emptyTrash({ principal });
  assert.equal(emptied.filesPurged, 1);
  await assert.rejects(
    files.restore(record.id, { principal }),
    (err: unknown) =>
      err instanceof FileSdkError && err.code === 'FILE_NOT_FOUND',
  );
  await assert.rejects(
    files.get(record.id, { principal }, { includeTrashed: true }),
    (err: unknown) =>
      err instanceof FileSdkError && err.code === 'FILE_NOT_FOUND',
  );
}

async function raceRestoreAndEmptyTrash(files: Files): Promise<void> {
  const record = await uploadPng(files, principal, {
    filename: `race-${Date.now()}.png`,
  });
  await files.trash(record.id, { principal });

  const results = await Promise.allSettled([
    files.restore(record.id, { principal }),
    files.emptyTrash({ principal }),
  ]);

  const restoreResult = results[0]!;
  const emptyResult = results[1]!;

  assert.equal(
    emptyResult.status,
    'fulfilled',
    emptyResult.status === 'rejected' ? String(emptyResult.reason) : undefined,
  );

  if (restoreResult.status === 'fulfilled') {
    const live = await files.get(record.id, { principal });
    assert.equal(live.trashedAt, null);
    assert.equal(live.bytes, record.bytes);
    assert.equal(emptyResult.value.filesPurged, 0);
  } else {
    assert.ok(restoreResult.reason instanceof FileSdkError);
    assert.equal(restoreResult.reason.code, 'FILE_NOT_FOUND');
    assert.equal(emptyResult.value.filesPurged, 1);
    await assert.rejects(
      files.get(record.id, { principal }, { includeTrashed: true }),
      (err: unknown) =>
        err instanceof FileSdkError && err.code === 'FILE_NOT_FOUND',
    );
  }

  // Exactly one of: live restored, or permanently purged — never half-applied.
  let live = false;
  let missing = false;
  try {
    const row = await files.get(record.id, { principal });
    live = row.trashedAt == null;
  } catch (error) {
    if (error instanceof FileSdkError && error.code === 'FILE_NOT_FOUND') {
      missing = true;
    } else {
      throw error;
    }
  }
  assert.equal(live || missing, true);
  assert.equal(live && missing, false);
}

test('concurrent restore vs emptyTrash: both orderings, no partial state (sqlite)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-trash-race-sqlite-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    await sequentialRestoreThenEmpty(stack.files);
    await sequentialEmptyThenRestore(stack.files);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('concurrent restore vs emptyTrash: one winner (postgres)', async (t) => {
  const url = process.env.FILEVORA_POSTGRES_URL;
  if (!url) {
    t.skip('FILEVORA_POSTGRES_URL is not set');
    return;
  }
  const schema = `filevora_trash_race_${Date.now()}_${process.pid}`;
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-trash-race-pg-'));
  const stack = await startLocalStack(dir, {
    database: { url, schema },
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    await raceRestoreAndEmptyTrash(stack.files);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    const cleanup = await openPostgres(url, 'public');
    try {
      await cleanup.exec(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await cleanup.close();
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('concurrent restore vs emptyTrash: one winner (mysql)', async (t) => {
  const baseUrl = process.env.FILEVORA_MYSQL_URL;
  if (!baseUrl) {
    t.skip('FILEVORA_MYSQL_URL is not set');
    return;
  }
  const dbName = `filevora_trash_race_${Date.now()}_${process.pid}`;
  const parsed = new URL(baseUrl);
  parsed.pathname = `/${dbName}`;
  const isolatedUrl = parsed.toString();
  const admin = await openMysql(baseUrl);
  try {
    await admin.exec(`CREATE DATABASE \`${dbName}\``);
  } finally {
    await admin.close();
  }

  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-trash-race-mysql-'));
  const stack = await startLocalStack(dir, {
    database: { url: isolatedUrl },
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    await raceRestoreAndEmptyTrash(stack.files);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    const cleanup = await openMysql(baseUrl);
    try {
      await cleanup.exec(`DROP DATABASE IF EXISTS \`${dbName}\``);
    } finally {
      await cleanup.close();
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
