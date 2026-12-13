/**
 * Prompt test #9: failed jobs leave BullMQ after jobs.failedRetentionDays
 * while their filevora_jobs row stays; finished rows are pruned after
 * jobs.historyDays (job-reconcile.test.ts covers the history prune too).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { reconcileJobsAndEvents } from '../dist/jobs/reconcile.js';
import { insertJobRow } from '../dist/jobs/store.js';
import {
  enqueueProcessingJob,
  processingQueue,
  processingQueueName,
  queueScope,
} from '../dist/queue/processing-queue.js';
import type { Files } from '../dist/server/index.js';
import { runWorker } from '../dist/worker/index.js';
import { workerConfigOptions } from '../dist/worker/supervisor.js';
import { startLocalStack } from './local-stack.ts';
import { uploadPng } from './usage-helpers.ts';

const principal = { id: 'user-fr', tenantId: 'tenant-failed-retention' };

type Sql = {
  get: <T>(s: string, p?: unknown[]) => Promise<T | undefined>;
  run: (s: string, p?: unknown[]) => Promise<unknown>;
};

async function dbOf(files: Files): Promise<Sql> {
  return (files as unknown as { db: () => Promise<Sql> }).db();
}

async function queueOf(files: Files) {
  const config = files.config;
  return processingQueue(
    config.queue.redisUrl!,
    processingQueueName(config.env, queueScope(config)),
  );
}

/** Enqueue a preset job that fails at once (unknown preset, not retryable). */
async function enqueueFailing(
  files: Files,
  sql: Sql,
  fileId: string,
  id: string,
  failedRetentionDays?: number,
): Promise<void> {
  const config = files.config;
  await insertJobRow(sql as never, {
    id,
    tenantId: principal.tenantId,
    fileId,
    type: 'preset',
    maxAttempts: 1,
  });
  await enqueueProcessingJob({
    env: config.env,
    redisUrl: config.queue.redisUrl,
    id,
    fileId,
    tenantId: principal.tenantId,
    type: 'preset',
    payload: { schemaVersion: 1, preset: 'no-such-preset' },
    maxAttempts: 1,
    backoffMs: 10,
    scope: queueScope(config),
    failedRetentionDays: failedRetentionDays ?? config.jobs.failedRetentionDays,
  });
}

async function drain(files: Files): Promise<void> {
  const options = workerConfigOptions(files.config);
  await runWorker({
    options: {
      ...options,
      processing: { ...options.processing, mode: 'worker', spawn: 'never' },
    },
    maxIdleMs: 600,
  });
}

test('failed BullMQ jobs carry removeOnFail.age from jobs.failedRetentionDays', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-failed-opts-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'worker', spawn: 'never' },
    jobs: { failedRetentionDays: 3 },
  });
  try {
    const sql = await dbOf(stack.files);
    const file = await uploadPng(stack.files, principal);
    await drain(stack.files);
    await enqueueFailing(stack.files, sql, file.id, 'job_fail_opts');
    const queue = await queueOf(stack.files);
    const job = await queue.getJob('job_fail_opts');
    assert.ok(job);
    assert.deepEqual(job.opts.removeOnFail, { age: 3 * 86_400 });
    await drain(stack.files);
    assert.equal(await job.getState(), 'failed');
    const row = await sql.get<{ state: string }>(
      'SELECT state FROM filevora_jobs WHERE id = ?',
      ['job_fail_opts'],
    );
    assert.equal(row?.state, 'failed');
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reconciliation removes failed BullMQ jobs past failedRetentionDays; the DB row remains', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-failed-prune-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'worker', spawn: 'never' },
  });
  try {
    const sql = await dbOf(stack.files);
    const file = await uploadPng(stack.files, principal);
    await drain(stack.files);
    // A pre-1.3 style job (no removeOnFail age) must be swept too: give it a
    // retention far beyond the test so only the reconcile sweep can remove it.
    await enqueueFailing(stack.files, sql, file.id, 'job_fail_old', 3650);
    await drain(stack.files);
    const queue = await queueOf(stack.files);
    assert.equal(
      await (await queue.getJob('job_fail_old'))?.getState(),
      'failed',
    );

    // Inside the retention window: nothing is removed.
    const kept = await reconcileJobsAndEvents({
      sql: sql as never,
      config: stack.files.config,
    });
    assert.equal(kept.prunedFailedQueueJobs, 0);
    assert.ok(await queue.getJob('job_fail_old'));

    await new Promise((resolve) => setTimeout(resolve, 1_200));
    const config = {
      ...stack.files.config,
      // One second, so the test does not wait days.
      jobs: { ...stack.files.config.jobs, failedRetentionDays: 1 / 86_400 },
    };
    const report = await reconcileJobsAndEvents({ sql: sql as never, config });
    assert.ok(report.prunedFailedQueueJobs >= 1);
    assert.equal(await queue.getJob('job_fail_old'), undefined);
    const row = await sql.get<{ state: string; error_code: string | null }>(
      'SELECT state, error_code FROM filevora_jobs WHERE id = ?',
      ['job_fail_old'],
    );
    assert.equal(row?.state, 'failed');
    assert.equal(row?.error_code, 'TRANSFORM_REJECTED');
    const listed = await stack.files.getJob('job_fail_old', { principal });
    assert.equal(listed.state, 'failed');
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BullMQ drops an aged failed job on the next failure (removeOnFail.age)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-failed-age-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'worker', spawn: 'never' },
  });
  try {
    const sql = await dbOf(stack.files);
    const file = await uploadPng(stack.files, principal);
    await drain(stack.files);
    const oneSecond = 1 / 86_400;
    await enqueueFailing(stack.files, sql, file.id, 'job_age_a', oneSecond);
    await drain(stack.files);
    const queue = await queueOf(stack.files);
    assert.ok(await queue.getJob('job_age_a'));
    await new Promise((resolve) => setTimeout(resolve, 2_100));
    await enqueueFailing(stack.files, sql, file.id, 'job_age_b', oneSecond);
    await drain(stack.files);
    assert.equal(await queue.getJob('job_age_a'), undefined);
    const row = await sql.get<{ state: string }>(
      'SELECT state FROM filevora_jobs WHERE id = ?',
      ['job_age_a'],
    );
    assert.equal(row?.state, 'failed');
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});
