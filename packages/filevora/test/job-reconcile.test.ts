import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { reconcileJobsAndEvents } from '../dist/jobs/reconcile.js';
import { startLocalStack } from './local-stack.ts';
import { uploadPng } from './usage-helpers.ts';

const principal = { id: 'user-a', tenantId: 'tenant-reconcile' };

type Sql = {
  get: <T>(s: string, p?: unknown[]) => Promise<T | undefined>;
  run: (s: string, p?: unknown[]) => Promise<void>;
};

async function dbOf(files: unknown): Promise<Sql> {
  return (files as { db: () => Promise<Sql> }).db();
}

test('reconcile marks missing BullMQ jobs lost and prunes old history', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-reconcile-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
    jobs: { historyDays: 30, failedRetentionDays: 7 },
    events: { retentionDays: 7 },
  });
  try {
    const file = await uploadPng(stack.files, principal, {
      filename: 'pic.png',
      preset: 'thumbnail',
    });
    const sql = await dbOf(stack.files);
    const now = Date.now();
    const missingId = 'job_missing_bullmq';
    await sql.run(
      `INSERT INTO filevora_jobs
        (id, tenant_id, file_id, type, state, attempts, max_attempts,
         queued_at, updated_at, requested_by, descriptor_json)
       VALUES (?, ?, ?, 'preset', 'queued', 0, 3, ?, ?, 'system', ?)`,
      [
        missingId,
        principal.tenantId,
        file.id,
        new Date(now).toISOString(),
        new Date(now).toISOString(),
        JSON.stringify({ type: 'preset', schemaVersion: 1 }),
      ],
    );

    const oldFinished = 'job_old_finished';
    const oldAt = new Date(now - 40 * 86_400_000).toISOString();
    await sql.run(
      `INSERT INTO filevora_jobs
        (id, tenant_id, file_id, type, state, attempts, max_attempts,
         queued_at, finished_at, updated_at, requested_by, descriptor_json)
       VALUES (?, ?, ?, 'preset', 'succeeded', 1, 3, ?, ?, ?, 'system', ?)`,
      [
        oldFinished,
        principal.tenantId,
        file.id,
        oldAt,
        oldAt,
        oldAt,
        JSON.stringify({ type: 'preset', schemaVersion: 1 }),
      ],
    );

    const oldEvent = 'evt_old_retention';
    await sql.run(
      `INSERT INTO filevora_events
        (id, tenant_id, file_id, type, schema_version, payload_json, actor, created_at)
       VALUES (?, ?, ?, 'upload.completed', 1, ?, 'system', ?)`,
      [
        oldEvent,
        principal.tenantId,
        file.id,
        JSON.stringify({ schemaVersion: 1, event: 'upload.completed' }),
        new Date(now - 10 * 86_400_000).toISOString(),
      ],
    );

    const report = await reconcileJobsAndEvents({
      sql: sql as never,
      config: stack.files.config,
      nowMs: now,
    });
    assert.ok(report.markedLost >= 1);
    assert.ok(report.prunedHistory >= 1);
    assert.ok(report.prunedEvents >= 1);

    const lost = await sql.get<{ state: string; error_code: string | null }>(
      `SELECT state, error_code FROM filevora_jobs WHERE id = ?`,
      [missingId],
    );
    assert.equal(lost?.state, 'lost');
    assert.equal(lost?.error_code, 'NOT_FOUND');

    const prunedJob = await sql.get<{ id: string }>(
      `SELECT id FROM filevora_jobs WHERE id = ?`,
      [oldFinished],
    );
    assert.equal(prunedJob, undefined);

    const prunedEvent = await sql.get<{ id: string }>(
      `SELECT id FROM filevora_events WHERE id = ?`,
      [oldEvent],
    );
    assert.equal(prunedEvent, undefined);

    const retried = await stack.files.retryJob(missingId, { principal });
    assert.equal(retried.retryOf, missingId);
    assert.equal(retried.state, 'succeeded');
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('running job past timeout is marked lost', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-reconcile-timeout-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
    queue: { timeoutSeconds: 1 },
  });
  try {
    const file = await uploadPng(stack.files, principal, {
      filename: 'pic.png',
      preset: 'thumbnail',
    });
    const sql = await dbOf(stack.files);
    const now = Date.now();
    const stuckId = 'job_stuck_running';
    const started = new Date(now - 10 * 60_000).toISOString();
    await sql.run(
      `INSERT INTO filevora_jobs
        (id, tenant_id, file_id, type, state, attempts, max_attempts,
         queued_at, started_at, updated_at, requested_by, descriptor_json)
       VALUES (?, ?, ?, 'preset', 'running', 1, 3, ?, ?, ?, 'system', ?)`,
      [
        stuckId,
        principal.tenantId,
        file.id,
        started,
        started,
        started,
        JSON.stringify({ type: 'preset', schemaVersion: 1 }),
      ],
    );
    const report = await reconcileJobsAndEvents({
      sql: sql as never,
      config: stack.files.config,
      nowMs: now,
    });
    assert.ok(report.markedLost >= 1);
    const row = await sql.get<{ state: string; error_code: string | null }>(
      `SELECT state, error_code FROM filevora_jobs WHERE id = ?`,
      [stuckId],
    );
    assert.equal(row?.state, 'lost');
    assert.equal(row?.error_code, 'TIMEOUT');
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});
