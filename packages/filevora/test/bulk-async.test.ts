import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FileSdkError } from '../dist/errors/error.js';
import type { Files } from '../dist/server/index.js';
import { runWorker } from '../dist/worker/index.js';
import { runBulkJobWithFiles } from '../dist/worker/bulk-runner.js';
import { executeProcessingJob } from '../dist/worker/run.js';
import { workerConfigOptions } from '../dist/worker/supervisor.js';
import { startLocalStack } from './local-stack.ts';
import { expectRejectsCode, uploadPng } from './trash-helpers.ts';

const principal = { id: 'user-async', tenantId: 'tenant-async' };
const ctx = { principal };

type TestSql = {
  run: (sql: string, params?: unknown[]) => Promise<unknown>;
  get: <T>(sql: string, params?: unknown[]) => Promise<T | undefined>;
};

async function testSql(files: Files): Promise<TestSql> {
  return (files as unknown as { db: () => Promise<TestSql> }).db();
}

async function drain(files: Files) {
  await runWorker({
    options: {
      ...workerConfigOptions(files.config),
      processing: { mode: 'worker', spawn: 'never', concurrency: 1 },
    },
    runBulkJob: runBulkJobWithFiles,
    maxIdleMs: 1200,
  });
}

test('auto mode above maxSyncItems enqueues bulk job and completes', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-bulk-async-auto-'));
  const stack = await startLocalStack(dir, {
    bulk: { maxSyncItems: 2, concurrency: 4 },
    processing: { mode: 'worker', spawn: 'never' },
  });
  try {
    const ids = await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        uploadPng(stack.files, principal, { filename: `f-${index}.png` }),
      ),
    );
    const ref = await stack.files.bulk(
      { operation: 'trash', fileIds: ids.map((row) => row.id) },
      ctx,
    );
    assert.equal('jobId' in ref, true);
    if (!('jobId' in ref)) return;
    assert.ok(ref.bulkId);
    assert.ok(ref.jobId);

    const db = new DatabaseSync(path.join(dir, 'meta.sqlite'));
    const pending = db
      .prepare(
        'SELECT mode, state, job_id FROM filevora_bulk_runs WHERE id = ?',
      )
      .get(ref.bulkId) as { mode: string; state: string; job_id: string };
    assert.equal(pending.mode, 'async');
    assert.equal(pending.state, 'pending');
    assert.equal(pending.job_id, ref.jobId);
    db.close();

    await drain(stack.files);

    const final = await stack.files.getBulk(ref.bulkId, ctx);
    assert.equal(final.mode, 'async');
    assert.equal(final.state, 'succeeded');
    assert.equal(final.total, 5);
    assert.equal(final.succeeded, 5);
    assert.equal(final.items.length, 5);
    const job = await stack.files.getJob(ref.jobId, ctx);
    assert.equal(job.state, 'succeeded');
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cancel async bulk stops between chunks with partial report', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-bulk-async-cancel-'));
  const stack = await startLocalStack(dir, {
    bulk: { maxSyncItems: 1, concurrency: 4 },
    processing: { mode: 'worker', spawn: 'never' },
  });
  try {
    const ids = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        uploadPng(stack.files, principal, { filename: `c-${index}.png` }),
      ),
    );
    const ref = await stack.files.bulk(
      {
        operation: 'favorite',
        fileIds: ids.map((row) => row.id),
        params: { favorite: true },
      },
      ctx,
    );
    assert.ok('jobId' in ref);
    if (!('jobId' in ref)) return;
    await stack.files.cancelJob(ref.jobId, ctx);
    const sql = await testSql(stack.files);

    await executeProcessingJob(
      sql as never,
      {
        id: ref.jobId,
        data: {
          fileId: ref.bulkId,
          tenantId: principal.tenantId,
          type: 'bulk',
          payload: {
            schemaVersion: 1,
            bulkId: ref.bulkId,
            principal,
          },
          schemaVersion: 1,
        },
        opts: { attempts: 3 },
        attemptsMade: 0,
        source: 'sync',
      },
      stack.files.config as never,
      { runBulkJob: runBulkJobWithFiles },
    );

    const report = await stack.files.getBulk(ref.bulkId, ctx);
    assert.equal(report.state, 'cancelled');
    assert.equal(report.succeeded, 0);
    assert.equal(report.total, 8);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('async bulk resumes after partial report without redoing ok items', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-bulk-async-resume-'));
  const stack = await startLocalStack(dir, {
    bulk: { maxSyncItems: 1, concurrency: 4 },
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const ids = await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        uploadPng(stack.files, principal, { filename: `r-${index}.png` }),
      ),
    );
    const ref = await stack.files.bulk(
      {
        operation: 'tags',
        fileIds: ids.map((row) => row.id),
        params: { add: [{ tag: 'resume', category: 'custom' }] },
      },
      ctx,
    );
    assert.ok('jobId' in ref);
    if (!('jobId' in ref)) return;

    const sql = await testSql(stack.files);
    const partial = {
      bulkId: ref.bulkId,
      operation: 'tags',
      mode: 'async',
      state: 'running',
      total: 6,
      succeeded: 2,
      failed: 0,
      skipped: 0,
      items: ids.slice(0, 2).map((row) => ({
        fileId: row.id,
        ok: true,
        changed: true,
      })),
      startedAt: new Date().toISOString(),
    };
    await sql.run(
      `UPDATE filevora_bulk_runs SET state = 'running', report_json = ? WHERE id = ?`,
      [JSON.stringify(partial), ref.bulkId],
    );
    await sql.run(`UPDATE filevora_jobs SET state = 'queued' WHERE id = ?`, [
      ref.jobId,
    ]);

    await executeProcessingJob(
      sql as never,
      {
        id: ref.jobId,
        data: {
          fileId: ref.bulkId,
          tenantId: principal.tenantId,
          type: 'bulk',
          payload: {
            schemaVersion: 1,
            bulkId: ref.bulkId,
            principal,
          },
          schemaVersion: 1,
        },
        opts: { attempts: 3 },
        attemptsMade: 0,
        source: 'sync',
      },
      stack.files.config as never,
      { runBulkJob: runBulkJobWithFiles },
    );

    const final = await stack.files.getBulk(ref.bulkId, ctx);
    assert.equal(final.state, 'succeeded');
    assert.equal(final.succeeded, 6);
    for (const row of ids) {
      const tagged = await stack.files.get(row.id, ctx);
      assert.equal(
        tagged.tags.some((tag) => tag.tag === 'resume'),
        true,
      );
    }
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bulk idempotency replays and conflicts', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-bulk-async-idem-'));
  const stack = await startLocalStack(dir, {
    bulk: { maxSyncItems: 1 },
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const ids = await Promise.all([
      uploadPng(stack.files, principal, { filename: 'i1.png' }),
      uploadPng(stack.files, principal, { filename: 'i2.png' }),
    ]);
    const first = await stack.files.bulk(
      {
        operation: 'libraryHidden',
        fileIds: ids.map((row) => row.id),
        params: { hidden: true },
        idempotencyKey: 'bulk-idem-key',
      },
      ctx,
    );
    assert.ok('bulkId' in first);
    const replay = await stack.files.bulk(
      {
        operation: 'libraryHidden',
        fileIds: ids.map((row) => row.id),
        params: { hidden: true },
        idempotencyKey: 'bulk-idem-key',
      },
      ctx,
    );
    if ('jobId' in first && 'jobId' in replay) {
      assert.equal(replay.bulkId, first.bulkId);
      assert.equal(replay.jobId, first.jobId);
    }

    await expectRejectsCode(
      stack.files.bulk(
        {
          operation: 'libraryHidden',
          fileIds: ids.map((row) => row.id),
          params: { hidden: false },
          idempotencyKey: 'bulk-idem-key',
        },
        ctx,
      ),
      'IDEMPOTENCY_CONFLICT',
    );
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('atomic bulk refused for async mode', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-bulk-async-atomic-'));
  const stack = await startLocalStack(dir, {
    bulk: { maxSyncItems: 1 },
    processing: { mode: 'worker', spawn: 'never' },
  });
  try {
    const ids = await Promise.all([
      uploadPng(stack.files, principal, { filename: 'a1.png' }),
      uploadPng(stack.files, principal, { filename: 'a2.png' }),
    ]);
    const error = await stack.files
      .bulk(
        {
          operation: 'tags',
          fileIds: ids.map((row) => row.id),
          params: { add: [{ tag: 'x', category: 'custom' }] },
          mode: 'async',
          atomic: true,
        },
        ctx,
      )
      .catch((e: unknown) => e);
    assert.ok(error instanceof FileSdkError);
    assert.equal(error.code, 'INVALID_CONFIG');
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});
