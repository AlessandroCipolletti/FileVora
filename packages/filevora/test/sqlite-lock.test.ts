import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { openSqlite } from '../dist/metadata/sqlite.js';

test('a second handle writes while the first transaction is awaiting', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-sqlite-lock-'));
  const file = path.join(dir, 'meta.sqlite');
  const holder = openSqlite(file);
  const other = openSqlite(file);
  try {
    await holder.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, n INTEGER)');
    await holder.run('INSERT INTO t (id, n) VALUES (1, 0)');
    let release: () => void = () => undefined;
    const holding = new Promise<void>((resolve) => {
      release = resolve;
    });
    const transaction = holder.transaction(async () => {
      await holder.run('UPDATE t SET n = 1 WHERE id = 1');
      release();
      await new Promise((resolve) => setTimeout(resolve, 100));
      await holder.run('UPDATE t SET n = n + 1 WHERE id = 1');
    });
    await holding;
    const started = Date.now();
    await other.run('UPDATE t SET n = n + 10 WHERE id = 1');
    const waited = Date.now() - started;
    await transaction;
    assert.ok(
      waited < 2_000,
      `the other handle waited ${waited}ms on the lock`,
    );
    const row = await holder.get<{ n: number }>('SELECT n FROM t WHERE id = 1');
    assert.equal(row?.n, 12);
  } finally {
    await holder.close();
    await other.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
