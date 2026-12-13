/**
 * Prompt test #1 / ADR 0035: every tenant job type writes a durable row on
 * enqueue and updates it on start, retry-scheduled, success, final failure,
 * and cancel, as far as the type supports each transition. Types whose public
 * enqueue fixes `maxAttempts: 1` (pdf.merge, pdf.split, transform) still run
 * the worker's retry-scheduled branch here with a crafted attempt budget;
 * describe retries inside the provider call and test.hold cannot fail by
 * design, so those rows are noted per type below.
 */
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { FilesOptions } from '../dist/config/schema.js';
import { insertJobRow } from '../dist/jobs/store.js';
import type { Files } from '../dist/server/index.js';
import { sampleMp4, samplePdf } from '../dist/testing/index.js';
import { runWorker } from '../dist/worker/index.js';
import { executeProcessingJob } from '../dist/worker/run.js';
import { workerConfigOptions } from '../dist/worker/supervisor.js';
import { startLocalStack, type LocalStack } from './local-stack.ts';
import { createMockGemini } from './search-helpers.ts';
import { uploadPng } from './usage-helpers.ts';

const principal = { id: 'user-matrix', tenantId: 'tenant-job-matrix' };
const ctx = { principal };

type Sql = {
  get: <T>(s: string, p?: unknown[]) => Promise<T | undefined>;
  all: <T>(s: string, p?: unknown[]) => Promise<T[]>;
  run: (s: string, p?: unknown[]) => Promise<unknown>;
};

interface JobRowView {
  id: string;
  type: string;
  state: string;
  attempts: number;
  max_attempts: number;
  error_code: string | null;
  started_at: string | null;
  finished_at: string | null;
  requested_by: string;
}

type Config = Files['config'];

async function dbOf(files: Files): Promise<Sql> {
  return (files as unknown as { db: () => Promise<Sql> }).db();
}

async function row(sql: Sql, id: string): Promise<JobRowView> {
  const found = await sql.get<JobRowView>(
    'SELECT * FROM filevora_jobs WHERE id = ?',
    [id],
  );
  assert.ok(found, `job row ${id} missing`);
  return found;
}

async function onlyJob(
  files: Files,
  filter: { type: string; fileId?: string; state?: string },
): Promise<string> {
  const page = await files.listJobs(ctx, {
    type: filter.type,
    ...(filter.fileId ? { fileId: filter.fileId } : {}),
    ...(filter.state ? { state: filter.state as 'queued' } : {}),
  });
  assert.ok(page.items.length >= 1, `no ${filter.type} job listed`);
  return page.items[0]!.id;
}

function assertQueued(job: JobRowView, type: string): void {
  assert.equal(job.type, type);
  assert.equal(job.state, 'queued');
  assert.equal(job.started_at, null);
  assert.equal(job.finished_at, null);
  assert.equal(
    job.requested_by === 'system' || job.requested_by === principal.id,
    true,
  );
}

function assertSucceeded(job: JobRowView): void {
  assert.equal(job.state, 'succeeded', `${job.id}: ${job.error_code}`);
  // The start transition ran: started_at is written when state -> running.
  assert.ok(job.started_at, 'started_at missing');
  assert.ok(job.finished_at, 'finished_at missing');
  assert.ok(job.attempts >= 1);
}

/** Drain the test queue through the real BullMQ worker loop. */
async function drain(files: Files, extra: Partial<FilesOptions> = {}) {
  const options = workerConfigOptions(files.config);
  await runWorker({
    options: {
      ...options,
      ...extra,
      processing: {
        ...options.processing,
        ...extra.processing,
        mode: 'worker',
        spawn: 'never',
        concurrency: 1,
      },
    },
    maxIdleMs: 800,
  });
}

/** Run one attempt of a job on the worker code path, against a stored row. */
async function attempt(
  sql: Sql,
  config: Config,
  input: {
    id: string;
    type: string;
    fileId: string;
    payload: Record<string, unknown>;
    attempts: number;
    attemptsMade?: number;
    insert?: boolean;
  },
): Promise<unknown> {
  if (input.insert !== false) {
    await insertJobRow(sql as never, {
      id: input.id,
      tenantId: principal.tenantId,
      fileId: input.fileId,
      type: input.type,
      maxAttempts: input.attempts,
      requestedBy: principal.id,
    });
  }
  try {
    await executeProcessingJob(
      sql as never,
      {
        id: input.id,
        data: {
          fileId: input.fileId,
          tenantId: principal.tenantId,
          type: input.type,
          payload: { schemaVersion: 1, ...input.payload },
          schemaVersion: 1,
        },
        opts: { attempts: input.attempts },
        attemptsMade: input.attemptsMade ?? 0,
      },
      config as never,
    );
    return undefined;
  } catch (error) {
    return error;
  }
}

function fakeFfmpeg(dir: string, body: string): string {
  const script = path.join(dir, `ffmpeg-fake-${Math.random()}.sh`);
  writeFileSync(script, `#!/bin/sh\n${body}\n`);
  chmodSync(script, 0o755);
  return script;
}

function withFfmpeg(
  config: Config,
  ffmpegPath: string,
  timeoutSeconds?: number,
): Config {
  return {
    ...config,
    processing: { ...config.processing, ffmpegPath },
    queue: {
      ...config.queue,
      ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
    },
  } as Config;
}

async function uploadBytes(
  files: Files,
  bytes: Uint8Array,
  filename: string,
  mimeType: string,
  extra: { preset?: string } = {},
) {
  const session = await files.createUpload(
    { filename, mimeType, bytes: bytes.byteLength, ...extra },
    ctx,
  );
  for (let offset = 0, part = 1; offset < bytes.byteLength; part += 1) {
    const end = Math.min(offset + session.partSize, bytes.byteLength);
    await files.writePart(session.id, part, bytes.subarray(offset, end), ctx);
    offset = end;
  }
  return files.completeUpload(session.id, {}, ctx);
}

async function withStack(
  name: string,
  overrides: FilesOptions,
  run: (stack: LocalStack, sql: Sql, dir: string) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), `filevora-matrix-${name}-`));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'worker', spawn: 'never' },
    upload: { chunkBytes: 256 * 1024 },
    ...overrides,
  });
  try {
    await run(stack, await dbOf(stack.files), dir);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('preset: enqueue, start, success, final failure, retry-scheduled, cancel', async () => {
  await withStack('preset', {}, async ({ files }, sql, dir) => {
    const png = await uploadPng(files, principal, { preset: 'thumbnail' });
    const enqueued = `preset_${png.id}`;
    assertQueued(await row(sql, enqueued), 'preset');
    await drain(files);
    assertSucceeded(await row(sql, enqueued));

    const failed = await attempt(sql, files.config, {
      id: 'job_preset_fail',
      type: 'preset',
      fileId: png.id,
      payload: { preset: 'no-such-preset' },
      attempts: 3,
    });
    assert.ok(failed);
    const failedRow = await row(sql, 'job_preset_fail');
    assert.equal(failedRow.state, 'failed');
    assert.equal(failedRow.error_code, 'TRANSFORM_REJECTED');
    assert.ok(failedRow.finished_at);

    // A retryable error with attempts left goes back to queued.
    const video = await uploadBytes(
      files,
      await sampleMp4(),
      'v.mp4',
      'video/mp4',
    );
    const slow = withFfmpeg(files.config, fakeFfmpeg(dir, 'sleep 5'), 0.3);
    await attempt(sql, slow, {
      id: 'job_preset_retry',
      type: 'preset',
      fileId: video.id,
      payload: { preset: 'web-optimized' },
      attempts: 2,
    });
    let retry = await row(sql, 'job_preset_retry');
    assert.equal(retry.state, 'queued');
    assert.equal(retry.attempts, 1);
    assert.equal(retry.error_code, 'PROCESSING_TIMEOUT');
    assert.equal(retry.finished_at, null);
    await attempt(sql, slow, {
      id: 'job_preset_retry',
      type: 'preset',
      fileId: video.id,
      payload: { preset: 'web-optimized' },
      attempts: 2,
      attemptsMade: 1,
      insert: false,
    });
    retry = await row(sql, 'job_preset_retry');
    assert.equal(retry.state, 'failed');
    assert.equal(retry.attempts, 2);

    const reprocess = await files.reprocessFile(png.id, {}, ctx);
    assertQueued(await row(sql, reprocess.id), 'preset');
    await files.cancelJob(reprocess.id, ctx);
    assert.equal((await row(sql, reprocess.id)).state, 'cancelled');
  });
});

test('recipe: enqueue, start, success, final failure, retry-scheduled, cancel', async () => {
  await withStack('recipe', {}, async ({ files }, sql, dir) => {
    const video = await uploadBytes(
      files,
      await sampleMp4(),
      'r.mp4',
      'video/mp4',
    );
    await drain(files);
    const transforms = [
      { kind: 'video.trim', startSeconds: 0, endSeconds: 0.4 },
    ];
    const job = await files.process(video.id, { transforms } as never, ctx);
    assertQueued(await row(sql, job.id), 'recipe');
    await drain(files);
    assertSucceeded(await row(sql, job.id));

    const broken = withFfmpeg(files.config, fakeFfmpeg(dir, 'exit 1'));
    assert.ok(
      await attempt(sql, broken, {
        id: 'job_recipe_fail',
        type: 'recipe',
        fileId: video.id,
        payload: { transforms, onlyFailed: false },
        attempts: 1,
      }),
    );
    const failed = await row(sql, 'job_recipe_fail');
    assert.equal(failed.state, 'failed');
    assert.ok(failed.error_code);

    const slow = withFfmpeg(files.config, fakeFfmpeg(dir, 'sleep 5'), 0.3);
    await attempt(sql, slow, {
      id: 'job_recipe_retry',
      type: 'recipe',
      fileId: video.id,
      payload: { transforms, onlyFailed: false },
      attempts: 3,
    });
    const retry = await row(sql, 'job_recipe_retry');
    assert.equal(retry.state, 'queued');
    assert.equal(retry.error_code, 'PROCESSING_TIMEOUT');

    const second = await files.process(video.id, { transforms } as never, ctx);
    assertQueued(await row(sql, second.id), 'recipe');
    await files.cancelJob(second.id, ctx);
    assert.equal((await row(sql, second.id)).state, 'cancelled');
  });
});

test('transform: enqueue, start, success, final failure, retry-scheduled, cancel', async () => {
  await withStack('transform', {}, async ({ files }, sql) => {
    const png = await uploadPng(files, principal);
    await drain(files);
    const launched = await files.transform(
      png.id,
      { operations: [{ op: 'image.resize', width: 8, height: 8 }] } as never,
      ctx,
    );
    assertQueued(await row(sql, launched.jobId), 'transform');
    await drain(files);
    assertSucceeded(await row(sql, launched.jobId));

    assert.ok(
      await attempt(sql, files.config, {
        id: 'job_transform_fail',
        type: 'transform',
        fileId: launched.fileId,
        payload: {
          sourceFileId: png.id,
          sourceKey: 'missing/object.png',
          mime: 'image/png',
          operations: [{ op: 'image.resize', width: 4, height: 4 }],
        },
        attempts: 1,
      }),
    );
    assert.equal((await row(sql, 'job_transform_fail')).state, 'failed');

    // A scanner outage is retryable (MALWARE_SCAN_FAILED).
    const scanning = {
      ...files.config,
      safety: {
        ...files.config.safety,
        scanner: {
          scan: async () => {
            throw new Error('scanner offline');
          },
        },
      },
    } as Config;
    const source = await sql.get<{ original_object_key: string }>(
      'SELECT original_object_key FROM files WHERE id = ?',
      [png.id],
    );
    await attempt(sql, scanning, {
      id: 'job_transform_retry',
      type: 'transform',
      fileId: launched.fileId,
      payload: {
        sourceFileId: png.id,
        sourceKey: source?.original_object_key,
        mime: 'image/png',
        operations: [{ op: 'image.resize', width: 4, height: 4 }],
      },
      attempts: 3,
    });
    const retry = await row(sql, 'job_transform_retry');
    assert.equal(retry.state, 'queued', String(retry.error_code));
    assert.equal(retry.error_code, 'MALWARE_SCAN_FAILED');

    const another = await files.transform(
      png.id,
      { operations: [{ op: 'image.resize', width: 6, height: 6 }] } as never,
      ctx,
    );
    assertQueued(await row(sql, another.jobId), 'transform');
    await files.cancelJob(another.jobId, ctx);
    assert.equal((await row(sql, another.jobId)).state, 'cancelled');
  });
});

test('pdf.merge: enqueue, start, success, final failure, cancel (maxAttempts 1)', async () => {
  await withStack('merge', {}, async ({ files }, sql) => {
    const pdf = await samplePdf();
    const left = await uploadBytes(files, pdf, 'l.pdf', 'application/pdf');
    const right = await uploadBytes(files, pdf, 'r.pdf', 'application/pdf');
    await drain(files);
    const merged = await files.mergePdfs([left.id, right.id], ctx);
    const queued = await row(sql, merged.jobId);
    assertQueued(queued, 'pdf.merge');
    assert.equal(queued.max_attempts, 1);
    await drain(files);
    assertSucceeded(await row(sql, merged.jobId));
    assert.equal(
      (await files.get(merged.fileId, ctx)).processingState,
      'ready',
    );

    const target = await files.mergePdfs([left.id, right.id], ctx);
    await files.cancelJob(target.jobId, ctx);
    assert.equal((await row(sql, target.jobId)).state, 'cancelled');

    assert.ok(
      await attempt(sql, files.config, {
        id: 'job_merge_fail',
        type: 'pdf.merge',
        fileId: target.fileId,
        payload: { sourceIds: [left.id, 'file_missing'] },
        attempts: 1,
      }),
    );
    const failed = await row(sql, 'job_merge_fail');
    assert.equal(failed.state, 'failed');
    assert.equal(failed.error_code, 'NOT_FOUND');
    assert.equal(
      (await files.get(target.fileId, ctx)).processingState,
      'failed',
    );
  });
});

test('pdf.split: enqueue, start, success, final failure, cancel (maxAttempts 1)', async () => {
  await withStack('split', {}, async ({ files }, sql) => {
    const pdf = await samplePdf();
    const source = await uploadBytes(files, pdf, 's.pdf', 'application/pdf');
    await drain(files);
    const split = await files.splitPdf(source.id, [[1], [2]], ctx);
    const queued = await row(sql, split.jobId);
    assertQueued(queued, 'pdf.split');
    await drain(files);
    assertSucceeded(await row(sql, split.jobId));

    const again = await files.splitPdf(source.id, [[1]], ctx);
    await files.cancelJob(again.jobId, ctx);
    assert.equal((await row(sql, again.jobId)).state, 'cancelled');

    const png = await uploadPng(files, principal);
    const fresh = await files.splitPdf(source.id, [[1]], ctx);
    await files.cancelJob(fresh.jobId, ctx);
    assert.ok(
      await attempt(sql, files.config, {
        id: 'job_split_fail',
        type: 'pdf.split',
        fileId: png.id,
        payload: { outputs: [{ assetId: fresh.fileIds[0], pages: [1] }] },
        attempts: 1,
      }),
    );
    assert.equal((await row(sql, 'job_split_fail')).state, 'failed');
    // The output that never received bytes fails; the source is not left processing.
    assert.equal(
      (await files.get(fresh.fileIds[0]!, ctx)).processingState,
      'failed',
    );
    assert.notEqual(
      (await files.get(png.id, ctx)).processingState,
      'processing',
    );
  });
});

test('describe: enqueue, start, success, final failure, cancel (provider retries are internal)', async () => {
  const gemini = createMockGemini();
  const control = { fail: false };
  const fetchImpl: typeof fetch = async (input, init) => {
    if (control.fail && String(input).includes(':generateContent')) {
      return new Response('bad request', { status: 400 });
    }
    return gemini.fetchImpl(input, init);
  };
  await withStack(
    'describe',
    { descriptions: { apiKey: 'test-key', fetchImpl, retryDelayMs: 0 } },
    async ({ files }, sql) => {
      const a = await uploadPng(files, principal, { filename: 'a.png' });
      const b = await uploadPng(files, principal, { filename: 'b.png' });
      const c = await uploadPng(files, principal, { filename: 'c.png' });
      await drain(files);

      await files.describeFile(a.id, ctx);
      const ok = await onlyJob(files, { type: 'describe', fileId: a.id });
      assertQueued(await row(sql, ok), 'describe');
      await attempt(sql, files.config, {
        id: ok,
        type: 'describe',
        fileId: a.id,
        payload: { allowOriginal: true },
        attempts: 1,
        insert: false,
      });
      assertSucceeded(await row(sql, ok));
      assert.equal((await files.get(a.id, ctx)).description?.status, 'done');

      control.fail = true;
      await files.describeFile(b.id, ctx);
      const bad = await onlyJob(files, { type: 'describe', fileId: b.id });
      await attempt(sql, files.config, {
        id: bad,
        type: 'describe',
        fileId: b.id,
        payload: { allowOriginal: true },
        attempts: 1,
        insert: false,
      });
      const failed = await row(sql, bad);
      assert.equal(failed.state, 'failed');
      assert.ok(failed.error_code);
      // A failed description never fails the file's processing.
      assert.equal((await files.get(b.id, ctx)).processingState, 'ready');
      const events = await files.listEvents(ctx, {
        fileId: b.id,
        types: ['description.failed'],
      });
      assert.equal(events.events.length, 1);

      await files.describeFile(c.id, ctx);
      const pending = await onlyJob(files, { type: 'describe', fileId: c.id });
      await files.cancelJob(pending, ctx);
      assert.equal((await row(sql, pending)).state, 'cancelled');
      assert.equal((await files.get(c.id, ctx)).processingState, 'ready');
    },
  );
});

async function hookServer(): Promise<{
  url: string;
  status: { code: number };
  hits: { n: number };
  close: () => Promise<void>;
}> {
  const status = { code: 200 };
  const hits = { n: 0 };
  const server: Server = createServer((req, res) => {
    hits.n += 1;
    req.resume();
    req.on('end', () => {
      res.statusCode = status.code;
      res.end('ok');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/hooks`,
    status,
    hits,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

test('webhook: enqueue, start, success, final failure, retry-scheduled, cancel', async () => {
  const hook = await hookServer();
  try {
    await withStack(
      'webhook',
      {
        webhooks: {
          allowLoopback: true,
          url: hook.url,
          secret: 'whsec_matrix',
        },
        publicBaseUrl: 'http://files.test',
      },
      async ({ files }, sql) => {
        const png = await uploadPng(files, principal);
        const delivery = await onlyJob(files, {
          type: 'webhook',
          fileId: png.id,
        });
        assertQueued(await row(sql, delivery), 'webhook');
        await drain(files);
        assertSucceeded(await row(sql, delivery));
        assert.ok(hook.hits.n >= 1);

        const body = JSON.stringify({
          schemaVersion: 1,
          event: 'upload.completed',
        });
        hook.status.code = 503;
        await attempt(sql, files.config, {
          id: 'job_wh_retry',
          type: 'webhook',
          fileId: png.id,
          payload: {
            url: hook.url,
            secret: 'whsec_matrix',
            event: 'upload.completed',
            body,
          },
          attempts: 3,
        });
        const retry = await row(sql, 'job_wh_retry');
        assert.equal(retry.state, 'queued');
        assert.equal(retry.attempts, 1);
        assert.equal(retry.error_code, 'WEBHOOK_DELIVERY_FAILED');
        assert.equal(retry.finished_at, null);

        hook.status.code = 410;
        await attempt(sql, files.config, {
          id: 'job_wh_fail',
          type: 'webhook',
          fileId: png.id,
          payload: {
            url: hook.url,
            secret: 'whsec_matrix',
            event: 'upload.completed',
            body,
          },
          attempts: 3,
        });
        const failed = await row(sql, 'job_wh_fail');
        assert.equal(failed.state, 'failed');
        assert.equal(failed.error_code, 'WEBHOOK_DELIVERY_FAILED');

        hook.status.code = 200;
        await files.trash(png.id, ctx).catch(() => undefined);
        await files.restore(png.id, ctx).catch(() => undefined);
        const listed = await files.listJobs(ctx, {
          fileId: png.id,
          type: 'webhook',
          state: 'queued',
        });
        const pending = listed.items.find((j) => j.id !== 'job_wh_retry');
        assert.ok(pending, 'expected a queued webhook delivery');
        const before = (await files.get(png.id, ctx)).processingState;
        await files.cancelJob(pending.id, ctx);
        assert.equal((await row(sql, pending.id)).state, 'cancelled');
        // Cancelling a delivery never touches the file's processing state.
        assert.equal((await files.get(png.id, ctx)).processingState, before);
      },
    );
  } finally {
    await hook.close();
  }
});

test('test.hold: enqueue, observed running mid-flight, success, cancel', async () => {
  await withStack('hold', {}, async ({ files }, sql) => {
    const png = await uploadPng(files, principal);
    await drain(files);
    const job = await files.process(png.id, { delayMs: 1500 }, ctx);
    assertQueued(await row(sql, job.id), 'test.hold');
    const draining = drain(files);
    let sawRunning = false;
    for (let i = 0; i < 60 && !sawRunning; i += 1) {
      const current = await row(sql, job.id);
      if (current.state === 'running') {
        sawRunning = true;
        assert.ok(current.started_at);
        assert.equal(current.finished_at, null);
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await draining;
    assert.equal(sawRunning, true, 'running state was never observed');
    assertSucceeded(await row(sql, job.id));

    const held = await files.process(png.id, { delayMs: 5000 }, ctx);
    await files.cancelJob(held.id, ctx);
    assert.equal((await row(sql, held.id)).state, 'cancelled');

    // test.hold refuses to run outside env=test: that is its final failure.
    const prod = { ...files.config, env: 'production' } as Config;
    assert.ok(
      await attempt(sql, prod, {
        id: 'job_hold_fail',
        type: 'test.hold',
        fileId: png.id,
        payload: { delayMs: 0 },
        attempts: 3,
      }),
    );
    const failed = await row(sql, 'job_hold_fail');
    assert.equal(failed.state, 'failed');
    assert.equal(failed.error_code, 'INVALID_RECIPE');
  });
});
