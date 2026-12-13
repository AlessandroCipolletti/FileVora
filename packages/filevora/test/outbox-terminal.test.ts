import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { insertJobRow } from '../dist/jobs/store.js';
import { executeProcessingJob } from '../dist/worker/run.js';
import { startLocalStack } from './local-stack.ts';
import { uploadPng } from './usage-helpers.ts';

const principal = { id: 'user-tx', tenantId: 'tenant-outbox-terminal' };

type Sql = {
  get: <T>(s: string, p?: unknown[]) => Promise<T | undefined>;
  all: <T>(s: string, p?: unknown[]) => Promise<T[]>;
  run: (s: string, p?: unknown[]) => Promise<unknown>;
};

async function dbOf(files: unknown): Promise<Sql> {
  return (files as { db: () => Promise<Sql> }).db();
}

async function eventTypes(sql: Sql, fileId: string): Promise<string[]> {
  const rows = await sql.all<{ type: string }>(
    'SELECT type FROM filevora_events WHERE file_id = ? ORDER BY created_at, id',
    [fileId],
  );
  return rows.map((r) => r.type);
}

async function failTrigger(sql: Sql, type: string): Promise<void> {
  await sql.run(
    `CREATE TRIGGER filevora_test_fail_event BEFORE INSERT ON filevora_events
     WHEN NEW.type = '${type}'
     BEGIN SELECT RAISE(ABORT, 'forced outbox failure'); END`,
  );
}

test('worker success: file row, job row, and processing.completed commit together', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-outbox-ok-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const sql = await dbOf(stack.files);
    const file = await uploadPng(stack.files, principal, { filename: 'a.png' });
    const job = await stack.files.process(
      file.id,
      { delayMs: 0 },
      { principal },
    );
    const row = await sql.get<{ state: string; finished_at: string | null }>(
      'SELECT state, finished_at FROM filevora_jobs WHERE id = ?',
      [job.id],
    );
    assert.equal(row?.state, 'succeeded');
    assert.ok(row?.finished_at);
    const fileRow = await sql.get<{ processing_state: string }>(
      'SELECT processing_state FROM files WHERE id = ?',
      [file.id],
    );
    assert.equal(fileRow?.processing_state, 'ready');
    assert.ok(
      (await eventTypes(sql, file.id)).includes('processing.completed'),
    );
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('worker success: a rolled-back terminal transaction leaves neither file nor job terminal state', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-outbox-rb-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const sql = await dbOf(stack.files);
    const file = await uploadPng(stack.files, principal, { filename: 'b.png' });
    const before = (await eventTypes(sql, file.id)).filter(
      (t) => t === 'processing.completed',
    ).length;
    await failTrigger(sql, 'processing.completed');
    // The worker must not crash when its terminal write fails.
    const job = await stack.files.process(
      file.id,
      { delayMs: 0 },
      { principal },
    );
    const row = await sql.get<{ state: string }>(
      'SELECT state FROM filevora_jobs WHERE id = ?',
      [job.id],
    );
    // Still active; reconciliation will mark it lost.
    assert.equal(row?.state, 'running');
    const fileRow = await sql.get<{ processing_state: string }>(
      'SELECT processing_state FROM files WHERE id = ?',
      [file.id],
    );
    assert.equal(fileRow?.processing_state, 'processing');
    const after = (await eventTypes(sql, file.id)).filter(
      (t) => t === 'processing.completed',
    ).length;
    assert.equal(after, before);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('worker final failure: file failed, job failed, processing.failed and job.failed commit together', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-outbox-fail-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const sql = await dbOf(stack.files);
    const file = await uploadPng(stack.files, principal, { filename: 'c.png' });
    await insertJobRow(sql as never, {
      id: 'job_tx_fail',
      tenantId: principal.tenantId,
      fileId: file.id,
      type: 'preset',
      maxAttempts: 1,
    });
    await assert.rejects(
      executeProcessingJob(
        sql as never,
        {
          id: 'job_tx_fail',
          data: {
            fileId: file.id,
            tenantId: principal.tenantId,
            type: 'preset',
            payload: { schemaVersion: 1, preset: 'no-such-preset' },
            schemaVersion: 1,
          },
          opts: { attempts: 1 },
          attemptsMade: 0,
        },
        stack.files.config,
      ),
    );
    const row = await sql.get<{ state: string; error_code: string | null }>(
      'SELECT state, error_code FROM filevora_jobs WHERE id = ?',
      ['job_tx_fail'],
    );
    assert.equal(row?.state, 'failed');
    assert.equal(row?.error_code, 'TRANSFORM_REJECTED');
    const fileRow = await sql.get<{ processing_state: string }>(
      'SELECT processing_state FROM files WHERE id = ?',
      [file.id],
    );
    assert.equal(fileRow?.processing_state, 'failed');
    const types = await eventTypes(sql, file.id);
    assert.ok(types.includes('processing.failed'));
    assert.ok(types.includes('job.failed'));
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('worker final failure: rollback of job.failed also rolls back the file and job rows', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-outbox-fail-rb-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const sql = await dbOf(stack.files);
    const file = await uploadPng(stack.files, principal, { filename: 'd.png' });
    await insertJobRow(sql as never, {
      id: 'job_tx_fail_rb',
      tenantId: principal.tenantId,
      fileId: file.id,
      type: 'preset',
      maxAttempts: 1,
    });
    await failTrigger(sql, 'job.failed');
    await assert.rejects(
      executeProcessingJob(
        sql as never,
        {
          id: 'job_tx_fail_rb',
          data: {
            fileId: file.id,
            tenantId: principal.tenantId,
            type: 'preset',
            payload: { schemaVersion: 1, preset: 'no-such-preset' },
            schemaVersion: 1,
          },
          opts: { attempts: 1 },
          attemptsMade: 0,
        },
        stack.files.config,
      ),
    );
    const row = await sql.get<{ state: string }>(
      'SELECT state FROM filevora_jobs WHERE id = ?',
      ['job_tx_fail_rb'],
    );
    assert.equal(row?.state, 'running');
    const fileRow = await sql.get<{ processing_state: string }>(
      'SELECT processing_state FROM files WHERE id = ?',
      [file.id],
    );
    assert.notEqual(fileRow?.processing_state, 'failed');
    const types = await eventTypes(sql, file.id);
    assert.equal(types.includes('processing.failed'), false);
    assert.equal(types.includes('job.failed'), false);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('trash: file.trashed commits with the mutation; a failed outbox write rolls the trash back', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-outbox-trash-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
    trash: { enabled: true, retentionDays: 30 },
  });
  try {
    const sql = await dbOf(stack.files);
    const kept = await uploadPng(stack.files, principal, { filename: 'e.png' });
    await stack.files.trash(kept.id, { principal });
    assert.deepEqual(
      (await eventTypes(sql, kept.id)).filter((t) => t === 'file.trashed'),
      ['file.trashed'],
    );

    const blocked = await uploadPng(stack.files, principal, {
      filename: 'f.png',
    });
    await failTrigger(sql, 'file.trashed');
    await assert.rejects(stack.files.trash(blocked.id, { principal }));
    const row = await sql.get<{ trashed_at: string | null }>(
      'SELECT trashed_at FROM files WHERE id = ?',
      [blocked.id],
    );
    assert.equal(row?.trashed_at, null);
    const types = await eventTypes(sql, blocked.id);
    assert.equal(types.includes('file.trashed'), false);
    assert.equal(types.includes('audit.file.trash'), false);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});
