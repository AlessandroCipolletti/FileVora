/**
 * Prompt test #4: a job that failed because FFmpeg was missing is retried
 * once FFmpeg is available. The retry is a new job with retry_of, it
 * succeeds, the file ends ready, and no version is written twice.
 */
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { Files } from '../dist/server/index.js';
import { isFileSdkError } from '../dist/server/index.js';
import { sampleMp4 } from '../dist/testing/index.js';
import { startLocalStack } from './local-stack.ts';

const principal = { id: 'user-retry-fix', tenantId: 'tenant-retry-fix' };
const ctx = { principal };

type Sql = {
  all: <T>(s: string, p?: unknown[]) => Promise<T[]>;
};

const REAL_FFMPEG = process.env.FILEVORA_FFMPEG_PATH ?? 'ffmpeg';

function setFfmpeg(script: string, body: string): void {
  writeFileSync(script, `#!/bin/sh\n${body}\n`);
  chmodSync(script, 0o755);
}

async function upload(files: Files, bytes: Uint8Array) {
  const session = await files.createUpload(
    { filename: 'clip.mp4', mimeType: 'video/mp4', bytes: bytes.byteLength },
    ctx,
  );
  for (let offset = 0, part = 1; offset < bytes.byteLength; part += 1) {
    const end = Math.min(offset + session.partSize, bytes.byteLength);
    await files.writePart(session.id, part, bytes.subarray(offset, end), ctx);
    offset = end;
  }
  return files.completeUpload(session.id, {}, ctx);
}

test('retryJob after the cause is fixed: new job with retry_of, file ready, no duplicate versions', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-retry-fix-'));
  const ffmpeg = path.join(dir, 'ffmpeg');
  // FFmpeg "is not installed": every call fails.
  setFfmpeg(ffmpeg, 'echo "ffmpeg: not installed" >&2; exit 127');
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never', ffmpegPath: ffmpeg },
    upload: { chunkBytes: 256 * 1024 },
  });
  try {
    const files = stack.files;
    const sql = (await (
      files as unknown as { db: () => Promise<Sql> }
    ).db()) as Sql;
    const file = await upload(files, await sampleMp4());
    assert.equal((await files.get(file.id, ctx)).processingState, 'failed');
    const failed = await files.listJobs(ctx, {
      fileId: file.id,
      state: 'failed',
    });
    assert.equal(failed.items.length, 1);
    const original = failed.items[0]!;
    assert.ok(original.errorCode);
    const failedEvents = await files.listEvents(ctx, {
      fileId: file.id,
      types: ['processing.failed', 'job.failed'],
    });
    assert.deepEqual(failedEvents.events.map((e) => e.type).sort(), [
      'job.failed',
      'processing.failed',
    ]);

    // The operator installs FFmpeg.
    setFfmpeg(ffmpeg, `exec ${REAL_FFMPEG} "$@"`);
    const retried = await files.retryJob(original.id, ctx);
    assert.notEqual(retried.id, original.id);
    assert.equal(retried.retryOf, original.id);
    assert.equal(retried.state, 'succeeded');
    assert.equal(retried.requestedBy, principal.id);

    const record = await files.get(file.id, ctx);
    assert.equal(record.processingState, 'ready');
    const duplicates = await sql.all<{ name: string; n: number }>(
      `SELECT name, COUNT(*) AS n FROM variants
       WHERE file_id = ? AND status = 'ready'
       GROUP BY name HAVING COUNT(*) > 1`,
      [file.id],
    );
    assert.deepEqual(duplicates, []);
    const names = record.variants.map((v) => v.name);
    assert.equal(new Set(names).size, names.length);

    // The old job is untouched, and retrying it again is now stale.
    const old = await files.getJob(original.id, ctx);
    assert.equal(old.state, 'failed');
    await assert.rejects(
      () => files.retryJob(original.id, ctx),
      (error: unknown) =>
        isFileSdkError(error) && error.code === 'JOB_NOT_RETRYABLE',
    );
    const retriedEvents = await files.listEvents(ctx, {
      fileId: file.id,
      types: ['job.retried'],
    });
    assert.equal(retriedEvents.events.length, 1);
    assert.equal(retriedEvents.events[0]!.payload.retryOf, original.id);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});
