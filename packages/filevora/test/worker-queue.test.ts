import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli } from '../dist/cli/main.js';
import type { Files } from '../dist/server/index.js';
import { runWorker } from '../dist/worker/index.js';
import { workerConfigOptions } from '../dist/worker/supervisor.js';
import { startLocalStack, TEST_REDIS_URL } from './local-stack.ts';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const principal = { id: 'user-a', tenantId: 'tenant-a' };

async function filesFor(dir: string, spawn: 'on-demand' | 'never') {
  return startLocalStack(dir, {
    upload: { chunkBytes: 64 * 1024 },
    queue: { leaseSeconds: 2, maxAttempts: 5 },
    processing: { mode: 'worker', spawn },
    defaults: { allowedMimeTypes: ['image/png'] },
  });
}

async function uploaded(files: Files) {
  const session = await files.createUpload(
    { filename: 'dot.png', mimeType: 'image/png', bytes: PNG.byteLength },
    { principal },
  );
  await files.writePart(session.id, 1, PNG, { principal });
  return files.completeUpload(session.id, {}, { principal });
}

async function waitFor(
  check: () => Promise<boolean>,
  timeoutMs = 8_000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('timed out waiting for the worker');
}

test(
  'a second supervisor call does not spawn another worker, and a killed job finishes once',
  {
    timeout: 30_000,
  },
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-m3-'));
    const stack = await filesFor(dir, 'on-demand');
    const files = stack.files;
    try {
      const record = await uploaded(files);
      const job = await files.process(
        record.id,
        { delayMs: 4_000 },
        { principal },
      );
      const firstPid = files.ensureWorker();
      const secondPid = files.ensureWorker();
      assert.equal(firstPid, secondPid);
      assert.ok(firstPid > 0);
      assert.notEqual(firstPid, process.pid);
      await waitFor(async () => {
        const current = await files.getJob(job.id, { principal });
        return current.state === 'processing' && current.attempts >= 1;
      });
      process.kill(firstPid, 'SIGKILL');
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      const recoveredPid = files.ensureWorker();
      assert.notEqual(recoveredPid, firstPid);
      await waitFor(
        async () =>
          (await files.getJob(job.id, { principal })).state === 'succeeded',
        15_000,
      );
      const finished = await files.getJob(job.id, { principal });
      // Stall + retry after SIGKILL; public getJob never returns job payloads
      // (result is always null from 1.3.0 — webhook secrets).
      assert.equal(finished.attempts >= 2, true);
      assert.equal(finished.result, null);
      const again = await files.getJob(job.id, { principal });
      assert.equal(again.state, 'succeeded');
    } finally {
      await stack.files.close();
      await stack.closeEmulator();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test('an image preset publishes variants, and doctor reports json', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-m3-doctor-'));
  const stack = await filesFor(dir, 'never');
  const files = stack.files;
  try {
    const record = await uploaded(files);
    const job = await files.process(record.id, {}, { principal });
    await runWorker({ once: true, options: workerConfigOptions(files.config) });
    const finished = await files.getJob(job.id, { principal });
    assert.equal(finished.state, 'succeeded');
    const ready = await files.get(record.id, { principal });
    assert.equal(ready.processingState, 'ready');
    assert.equal(ready.variants.length, 3);
    const lines: string[] = [];
    const code = await runCli(
      ['doctor', '--json'],
      {
        FILEVORA_ENV: 'test',
        FILEVORA_RUNTIME: 'long-running',
        FILEVORA_DATABASE_URL: `sqlite://${path.join(dir, 'meta.sqlite')}`,
        FILEVORA_S3_BUCKET: 'filevora-test',
        FILEVORA_S3_ENDPOINT: stack.emulatorUrl,
        FILEVORA_S3_ACCESS_KEY_ID: 'test',
        FILEVORA_S3_SECRET_ACCESS_KEY: 'test-secret-value',
        FILEVORA_S3_FORCE_PATH_STYLE: 'true',
        REDIS_URL: TEST_REDIS_URL,
      },
      { stdout: (line) => lines.push(line), stderr: () => undefined },
    );
    assert.equal(code, 0);
    const report = JSON.parse(lines.join('')) as {
      ok: boolean;
      checks: Array<{ id: string; status: string }>;
    };
    assert.equal(report.ok, true);
    assert.equal(
      report.checks.some(
        (check) => check.id === 'ffmpeg' && check.status === 'pass',
      ),
      true,
    );
    const bad: string[] = [];
    const failed = await runCli(
      ['doctor', '--json'],
      { FILEVORA_ENV: 'production' },
      {
        stdout: (line) => bad.push(line),
        stderr: () => undefined,
      },
    );
    assert.equal(failed, 1);
    const failure = JSON.parse(bad.join('')) as {
      ok: boolean;
      checks: Array<{ id: string; status: string }>;
    };
    assert.equal(failure.ok, false);
    assert.equal(
      failure.checks.find((check) => check.id === 'config')?.status,
      'fail',
    );
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('process() joins the live upload preset job and re-runs a finished one', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-m3-process-'));
  const stack = await filesFor(dir, 'never');
  const files = stack.files;
  const options = workerConfigOptions(files.config);
  try {
    const record = await uploaded(files);
    // The upload queued `preset_<id>`; nothing has run it yet, so join it.
    const joined = await files.process(record.id, {}, { principal });
    assert.equal(joined.id, `preset_${record.id}`);
    await runWorker({ once: true, options });
    assert.equal(
      (await files.getJob(joined.id, { principal })).state,
      'succeeded',
    );
    assert.equal(
      (await files.get(record.id, { principal })).processingState,
      'ready',
    );

    // BullMQ still holds the finished job id. An explicit call must queue a
    // new run instead of reporting `queued` for a job that never comes.
    const rerun = await files.process(record.id, {}, { principal });
    assert.notEqual(rerun.id, joined.id);
    assert.equal(rerun.type, 'preset');
    assert.equal(rerun.state, 'queued');
    assert.equal(
      (await files.get(record.id, { principal })).processingState,
      'queued',
    );
    await runWorker({ once: true, options });
    assert.equal(
      (await files.getJob(rerun.id, { principal })).state,
      'succeeded',
    );
    const ready = await files.get(record.id, { principal });
    assert.equal(ready.processingState, 'ready');
    assert.equal(ready.variants.length, 3);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test(
  'the embedded worker child stops when its parent dies without close()',
  { timeout: 30_000 },
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-m3-orphan-'));
    const configPath = path.join(dir, 'worker-config.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        env: 'test',
        database: { url: `sqlite://${path.join(dir, 'meta.sqlite')}` },
        storage: { s3: { bucket: 'filevora-test' } },
        queue: { redisUrl: TEST_REDIS_URL },
      }),
    );
    const childPath = fileURLToPath(
      new URL('../dist/worker/child.js', import.meta.url),
    );
    // The parent spawns the child the way ensureEmbeddedWorker does (IPC
    // channel, no detach), prints its pid, and then waits to be killed.
    const parentScript = `
      const { spawn } = require('node:child_process');
      const child = spawn(process.execPath, [${JSON.stringify(childPath)}], {
        env: { ...process.env, FILEVORA_CONFIG_PATH: ${JSON.stringify(configPath)} },
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
      child.channel?.unref();
      process.stdout.write(String(child.pid) + '\\n');
      setInterval(() => undefined, 1000);
    `;
    const parent = spawn(process.execPath, ['-e', parentScript], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let childPid = 0;
    try {
      childPid = await new Promise<number>((resolve, reject) => {
        let out = '';
        parent.stdout.on('data', (chunk: Buffer) => {
          out += chunk.toString('utf8');
          const line = out.split('\n')[0];
          if (out.includes('\n') && line) resolve(Number(line));
        });
        parent.once('exit', () => reject(new Error('parent exited early')));
      });
      assert.ok(childPid > 0);
      // Let the child connect to Redis and the database first.
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      assert.equal(alive(childPid), true);
      parent.kill('SIGKILL');
      await waitFor(async () => !alive(childPid), 20_000);
    } finally {
      if (parent.exitCode === null) parent.kill('SIGKILL');
      if (childPid > 0 && alive(childPid)) process.kill(childPid, 'SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
