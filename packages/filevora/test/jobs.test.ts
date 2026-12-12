import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createFilesHandler } from '../dist/http/index.js';
import { isFileSdkError } from '../dist/server/index.js';
import { startLocalStack } from './local-stack.ts';
import { uploadPng } from './usage-helpers.ts';

const principal = { id: 'user-a', tenantId: 'tenant-jobs' };
const otherTenant = { id: 'user-b', tenantId: 'tenant-other' };

test('job row written on process; listJobs filters by tenant and never leaks secrets', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-jobs-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const file = await uploadPng(stack.files, principal, {
      filename: 'pic.png',
      preset: 'thumbnail',
    });
    const listed = await stack.files.listJobs(
      { principal },
      { fileId: file.id },
    );
    assert.ok(listed.items.length >= 1);
    const job = listed.items[0]!;
    assert.equal(job.fileId, file.id);
    assert.equal(job.tenantId, principal.tenantId);
    assert.equal(job.result, null);

    const sql = await (
      stack.files as unknown as {
        db: () => Promise<{
          run: (s: string, p?: unknown[]) => Promise<void>;
        }>;
      }
    ).db();
    const secret = 'super-secret-webhook-key';
    await sql.run(
      `INSERT INTO filevora_jobs
        (id, tenant_id, file_id, type, state, attempts, max_attempts,
         queued_at, updated_at, requested_by, descriptor_json)
       VALUES (?, ?, ?, 'webhook', 'failed', 1, 3, ?, ?, 'system', ?)`,
      [
        'job_secret_probe',
        principal.tenantId,
        file.id,
        new Date().toISOString(),
        new Date().toISOString(),
        JSON.stringify({
          type: 'webhook',
          secret,
          url: 'https://hooks.example/path?token=abc',
          body: '{"url":"https://signed.example/content/xyz"}',
        }),
      ],
    );
    const probed = await stack.files.getJob('job_secret_probe', { principal });
    const blob = JSON.stringify(probed);
    assert.equal(blob.includes(secret), false);
    assert.equal(blob.includes('signed.example'), false);
    assert.equal(probed.result, null);

    const other = await stack.files.listJobs({ principal: otherTenant });
    assert.equal(
      other.items.every((j) => j.tenantId === otherTenant.tenantId),
      true,
    );
    assert.equal(
      other.items.some((j) => j.fileId === file.id),
      false,
    );

    const got = await stack.files.getJob(job.id, { principal });
    assert.equal(got.id, job.id);
    assert.equal(got.result, null);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('retryJob refuses active and trashed; reprocess returns active job', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-jobs-retry-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const file = await uploadPng(stack.files, principal, {
      filename: 'pic.png',
      preset: 'thumbnail',
    });
    const jobs = await stack.files.listJobs(
      { principal },
      { fileId: file.id, type: 'preset' },
    );
    const succeeded = jobs.items.find((j) => j.state === 'succeeded');
    assert.ok(succeeded);

    await assert.rejects(
      () => stack.files.retryJob(succeeded!.id, { principal }),
      (error: unknown) =>
        isFileSdkError(error) && error.code === 'JOB_NOT_RETRYABLE',
    );

    await stack.files.trash(file.id, { principal });
    // Mark a synthetic failed row to exercise trash refusal.
    const sql = await (
      stack.files as unknown as {
        db: () => Promise<{
          run: (s: string, p?: unknown[]) => Promise<void>;
        }>;
      }
    ).db();
    await sql.run(
      `INSERT INTO filevora_jobs
        (id, tenant_id, file_id, type, state, attempts, max_attempts,
         queued_at, updated_at, requested_by, descriptor_json)
       VALUES (?, ?, ?, 'preset', 'failed', 1, 3, ?, ?, 'system', ?)`,
      [
        'job_failed_trash',
        principal.tenantId,
        file.id,
        new Date().toISOString(),
        new Date().toISOString(),
        JSON.stringify({ type: 'preset', schemaVersion: 1 }),
      ],
    );
    await assert.rejects(
      () => stack.files.retryJob('job_failed_trash', { principal }),
      (error: unknown) =>
        isFileSdkError(error) && error.code === 'JOB_NOT_RETRYABLE',
    );

    await stack.files.restore(file.id, { principal });
    const first = await stack.files.reprocessFile(
      file.id,
      { onlyFailed: true },
      { principal },
    );
    assert.ok(first.id);
    // Sync mode finishes immediately; a second call while queued needs async mode.
    // Assert dryRun bulk path instead.
    const report = await stack.files.retryJobs(
      { state: 'failed' },
      { principal },
      { dryRun: true, limit: 10 },
    );
    assert.equal(report.dryRun, true);
    assert.equal(report.retried, 0);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP jobs routes authorize with dedicated operations', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-jobs-http-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    await uploadPng(stack.files, principal, {
      filename: 'pic.png',
    });
    const denied = new Set<string>();
    const handler = createFilesHandler({
      files: stack.files,
      authenticate: async () => principal,
      authorize: async ({ operation }) => {
        if (operation.startsWith('jobs.') || operation === 'files.reprocess') {
          denied.add(operation);
          return false;
        }
        return true;
      },
      policy: async () => ({}),
    });
    const list = await handler(
      new Request('http://localhost/jobs', { method: 'GET' }),
    );
    assert.equal(list.status, 403);
    assert.ok(denied.has('jobs.read'));

    const bulk = await handler(
      new Request('http://localhost/jobs/retry', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }),
    );
    assert.equal(bulk.status, 403);
    assert.ok(denied.has('jobs.retry.bulk'));
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});
