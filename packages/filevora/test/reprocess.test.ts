import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startLocalStack } from './local-stack.ts';
import { uploadPng } from './usage-helpers.ts';

const principal = { id: 'user-a', tenantId: 'tenant-reprocess' };

type Sql = {
  get: <T>(s: string, p?: unknown[]) => Promise<T | undefined>;
  all: <T>(s: string, p?: unknown[]) => Promise<T[]>;
  run: (s: string, p?: unknown[]) => Promise<void>;
};

async function dbOf(files: unknown): Promise<Sql> {
  return (files as { db: () => Promise<Sql> }).db();
}

test('reprocess onlyFailed rewrites failed variants and keeps ready ones', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-reprocess-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const file = await uploadPng(stack.files, principal, {
      filename: 'pic.png',
      preset: 'thumbnail',
    });
    const sql = await dbOf(stack.files);
    const ready = await sql.get<{ id: string; storage_key: string }>(
      `SELECT id, storage_key FROM variants
       WHERE file_id = ? AND name = 'thumbnail' AND recipe_id = 'thumbnail' AND status = 'ready'`,
      [file.id],
    );
    assert.ok(ready);
    const failedId = ready.id;

    // Mark the only preset version failed so onlyFailed must rewrite it.
    await sql.run(`UPDATE variants SET status = 'failed' WHERE id = ?`, [
      failedId,
    ]);
    await sql.run(
      `UPDATE files SET processing_state = 'failed', updated_at = ? WHERE id = ?`,
      [new Date().toISOString(), file.id],
    );

    const job = await stack.files.reprocessFile(
      file.id,
      { onlyFailed: true, preset: 'thumbnail' },
      { principal },
    );
    assert.equal(job.state, 'succeeded');
    assert.equal(job.requestedBy, principal.id);

    const thumbnail = await sql.get<{ id: string; status: string }>(
      `SELECT id, status FROM variants
       WHERE file_id = ? AND name = 'thumbnail' AND recipe_id = 'thumbnail' AND status = 'ready'`,
      [file.id],
    );
    assert.ok(thumbnail);
    assert.notEqual(thumbnail.id, failedId);

    const oldGone = await sql.get<{ id: string }>(
      `SELECT id FROM variants WHERE id = ?`,
      [failedId],
    );
    assert.equal(oldGone, undefined);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reprocess onlyFailed false overwrites a ready variant', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-reprocess-all-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const file = await uploadPng(stack.files, principal, {
      filename: 'pic.png',
      preset: 'thumbnail',
    });
    const sql = await dbOf(stack.files);
    const before = await sql.get<{ id: string }>(
      `SELECT id FROM variants WHERE file_id = ? AND name = 'thumbnail' AND status = 'ready'`,
      [file.id],
    );
    assert.ok(before);

    const job = await stack.files.reprocessFile(
      file.id,
      { onlyFailed: false, preset: 'thumbnail' },
      { principal },
    );
    assert.equal(job.state, 'succeeded');

    const after = await sql.get<{ id: string }>(
      `SELECT id FROM variants WHERE file_id = ? AND name = 'thumbnail' AND status = 'ready'`,
      [file.id],
    );
    assert.ok(after);
    assert.notEqual(after.id, before.id);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reprocess while an active job exists returns that job', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-reprocess-active-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'worker', spawn: 'never' },
  });
  try {
    const file = await uploadPng(stack.files, principal, {
      filename: 'pic.png',
      preset: 'thumbnail',
    });
    const sql = await dbOf(stack.files);
    // File must be reprocessable (ready/failed/partial) while a job stays active.
    await sql.run(
      `UPDATE files SET processing_state = 'ready', updated_at = ? WHERE id = ?`,
      [new Date().toISOString(), file.id],
    );
    const activeId = `job_active_${file.id}`;
    await sql.run(
      `INSERT INTO filevora_jobs
        (id, tenant_id, file_id, type, state, attempts, max_attempts,
         queued_at, updated_at, requested_by, descriptor_json)
       VALUES (?, ?, ?, 'preset', 'queued', 0, 3, ?, ?, ?, ?)`,
      [
        activeId,
        principal.tenantId,
        file.id,
        new Date().toISOString(),
        new Date().toISOString(),
        principal.id,
        JSON.stringify({ type: 'preset', schemaVersion: 1 }),
      ],
    );
    const first = await stack.files.reprocessFile(
      file.id,
      { onlyFailed: true },
      { principal },
    );
    assert.equal(first.id, activeId);
    const second = await stack.files.reprocessFile(
      file.id,
      { onlyFailed: true },
      { principal },
    );
    assert.equal(second.id, activeId);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});
