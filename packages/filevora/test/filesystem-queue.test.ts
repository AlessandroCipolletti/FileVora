import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  enqueueFilesystemJob,
  readFileProgress,
  reserveFilesystemJob,
  writeFileProgress,
} from '../dist/queue/filesystem-queue.js';

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

test('two filesystem workers cannot claim the same job', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'filevora-fsq-'));
  try {
    await enqueueFilesystemJob({
      root,
      id: 'job_once',
      data: {
        fileId: 'file_once',
        tenantId: 'tenant-a',
        type: 'preset',
        payload: {},
        schemaVersion: 1,
      },
      maxAttempts: 2,
      backoffMs: 10,
    });
    const claimed = (
      await Promise.all([
        reserveFilesystemJob(root),
        reserveFilesystemJob(root),
      ])
    ).filter((job) => job !== null);
    assert.equal(claimed.length, 1);
    assert.equal(claimed[0]?.id, 'job_once');
    assert.equal(claimed[0]?.state, 'processing');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('filesystem progress round-trips ratio and byte counts', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'filevora-fsp-'));
  try {
    await writeFileProgress(root, 'file_progress', {
      ratio: 0.4,
      etaMs: 1200,
      received: 40,
      total: 100,
    });
    const progress = await readFileProgress(root, 'file_progress');
    assert.equal(progress.ratio, 0.4);
    assert.equal(progress.etaMs, 1200);
    assert.equal(progress.received, 40);
    assert.equal(progress.total, 100);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a worker without Redis drains a preset and runs retention', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-fsw-'));
  const script = `
    import { DatabaseSync } from 'node:sqlite';
    import path from 'node:path';
    import { createFiles } from './dist/server/index.js';
    import { samplePng } from './dist/testing/index.js';
    import { runWorker } from './dist/worker/index.js';
    import { bindProcessingQueueRoot, stopRunner } from './dist/queue/processing-queue.js';
    import { writeRunnerPidFile } from './dist/queue/filesystem-queue.js';
    import { spawn } from 'node:child_process';

    const dir = process.env.FILEVORA_FS_DIR;
    const root = path.join(dir, 'objects');
    const principal = { id: 'user-a', tenantId: 'tenant-a' };
    const ctx = { principal };
    const options = {
      env: 'test',
      storage: { root },
      metadata: { filename: path.join(dir, 'meta.sqlite') },
      processing: { mode: 'worker', spawn: 'never' },
      signingSecret: 'signing-secret-value',
      retention: { enabled: true, maxAgeDays: 1, gracePeriodDays: 0 },
      upload: { chunkBytes: 64 * 1024 },
    };
    const files = createFiles(options);
    const body = samplePng();
    const session = await files.createUploadSession({
      filename: 'dot.png',
      mimeType: 'image/png',
      bytes: body.byteLength,
    }, ctx);
    await files.writePart(session.id, 1, body, ctx);
    const saved = await files.completeUpload(session.id, {}, ctx);
    await runWorker({ options, once: true });
    const ready = await files.get(saved.id, ctx);
    if (ready.processingState !== 'ready') {
      throw new Error('preset did not finish: ' + ready.processingState);
    }
    const db = new DatabaseSync(path.join(dir, 'meta.sqlite'));
    const past = new Date(Date.now() - 10 * 86_400_000).toISOString();
    db.prepare('UPDATE filevora_assets SET created_at = ? WHERE id = ?').run(past, saved.id);
    db.close();
    await runWorker({ options, maxIdleMs: 400, retentionEveryMs: 30 });
    const after = new DatabaseSync(path.join(dir, 'meta.sqlite'));
    const row = after.prepare('SELECT processing_state, original_object_key FROM filevora_assets WHERE id = ?').get(saved.id);
    after.close();
    if (!row || row.processing_state !== 'deleted' || row.original_object_key) {
      throw new Error('retention did not delete the asset: ' + JSON.stringify(row));
    }
    bindProcessingQueueRoot(root);
    const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    await new Promise((resolve, reject) => {
      sleeper.once('spawn', resolve);
      sleeper.once('error', reject);
    });
    await writeRunnerPidFile(root, 'job_fs_cancel', sleeper.pid);
    const exited = new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 2000);
      sleeper.once('exit', () => { clearTimeout(timer); resolve(true); });
    });
    await stopRunner('job_fs_cancel');
    if (!(await exited)) {
      sleeper.kill('SIGKILL');
      throw new Error('filesystem runner pid was not stopped');
    }
    await files.close();
  `;
  const env: NodeJS.ProcessEnv = { ...process.env, FILEVORA_FS_DIR: dir };
  delete env.REDIS_URL;
  delete env.FILES_REDIS_URL;
  delete env.FILEVORA_DATABASE_URL;
  delete env.FILES_POSTGRES_URL;
  delete env.FILES_SQLITE_PATH;
  delete env.FILEVORA_CONFIG_PATH;
  const child = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', script],
    {
      cwd: packageRoot,
      env,
      encoding: 'utf8',
      timeout: 60_000,
    },
  );
  rmSync(dir, { recursive: true, force: true });
  assert.equal(
    child.status,
    0,
    child.stderr || child.stdout || child.error?.message,
  );
});
