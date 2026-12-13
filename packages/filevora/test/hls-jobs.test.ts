/**
 * Step 06 of HLS output (experimental, ADR 0030): HLS work is job type `hls`
 * with progress, cancel, retry, reprocess, trash/restore, events without
 * URLs, webhook detail, and usage (`versionBytes`, quota on originals only).
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { FilesOptions } from '../dist/config/schema.js';
import { stripUrlsFromPayload } from '../dist/events/outbox.js';
import { hlsPackagePrefix } from '../dist/hls/keys.js';
import { hlsJobOptions, hlsJobPayload } from '../dist/hls/job.js';
import {
  processingJobLive,
  queueScope,
  readProcessingProgress,
  readRunnerPid,
} from '../dist/queue/processing-queue.js';
import type { Files } from '../dist/server/index.js';
import { openStorage } from '../dist/storage/stage.js';
import type { FileRecord, JobSummary } from '../dist/types/index.js';
import { buildWebhookBody, webhookProgress } from '../dist/webhooks/payload.js';
import { runWorker } from '../dist/worker/index.js';
import { workerConfigOptions } from '../dist/worker/supervisor.js';
import { reopenLocalFiles, startLocalStack } from './local-stack.ts';

const SLOW = { timeout: 300_000 };
const principal = { id: 'user-hls-jobs', tenantId: 'tenant-hls-jobs' };
const ctx = { principal };

let root = '';
let available = false;
const media = { land: '', long: '', fakeFfmpeg: '' };

function ffmpeg(args: string[]): void {
  const result = spawnSync(
    'ffmpeg',
    ['-hide_banner', '-loglevel', 'error', '-y', ...args],
    { encoding: 'utf8' },
  );
  if (result.status !== 0) throw new Error(`ffmpeg failed: ${result.stderr}`);
}

function source(file: string, size: string, seconds: number): void {
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    `testsrc2=size=${size}:rate=30:duration=${seconds}`,
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=440:duration=${seconds}`,
    '-shortest',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    file,
  ]);
}

before(() => {
  root = mkdtempSync(path.join(tmpdir(), 'filevora-hls-jobs-'));
  media.fakeFfmpeg = path.join(root, 'ffmpeg-fails.sh');
  writeFileSync(media.fakeFfmpeg, '#!/bin/sh\nexit 1\n');
  chmodSync(media.fakeFfmpeg, 0o755);
  if (spawnSync('ffmpeg', ['-version']).status !== 0) return;
  if (spawnSync('ffprobe', ['-version']).status !== 0) return;
  media.land = path.join(root, 'land.mp4');
  source(media.land, '1280x720', 10);
  // Long enough that progress, cancel, and trash land mid-encode.
  media.long = path.join(root, 'long.mp4');
  source(media.long, '1280x720', 60);
  available = true;
});

after(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

function skipWithoutFfmpeg(t: { skip: (message?: string) => void }): boolean {
  if (available) return false;
  t.skip('ffmpeg and ffprobe are not available');
  return true;
}

type Sql = {
  get: <T>(s: string, p?: unknown[]) => Promise<T | undefined>;
  all: <T>(s: string, p?: unknown[]) => Promise<T[]>;
};

async function dbOf(files: Files): Promise<Sql> {
  return (files as unknown as { db: () => Promise<Sql> }).db();
}

async function upload(
  files: Files,
  file: string,
  preset: string,
): Promise<FileRecord> {
  const body = new Uint8Array(readFileSync(file));
  const session = await files.createUpload(
    {
      filename: path.basename(file),
      mimeType: 'video/mp4',
      bytes: body.byteLength,
      preset,
    },
    ctx,
  );
  for (let part = 1; part <= session.partCount; part += 1) {
    const start = (part - 1) * session.partSize;
    await files.writePart(
      session.id,
      part,
      body.subarray(start, start + session.partSize),
      ctx,
    );
  }
  return files.completeUpload(session.id, {}, ctx);
}

async function keysUnder(files: Files, prefix: string): Promise<string[]> {
  const storage = await openStorage(files.config.storage);
  try {
    return (await storage.list(prefix)).map((item) => item.key);
  } finally {
    await storage.close?.();
  }
}

/** `{tenant}/{fileId}_hls/` — every package of the file. */
function filePackagesPrefix(fileId: string): string {
  return hlsPackagePrefix(principal.tenantId, fileId, 'x').replace(/x\/$/, '');
}

async function waitFor<T>(
  what: string,
  read: () => Promise<T>,
  ok: (value: T) => boolean,
  timeoutMs = 60_000,
  everyMs = 50,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (ok(value)) return value;
    if (Date.now() > deadline) {
      throw new Error(
        `timed out waiting for ${what}: ${JSON.stringify(value)}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, everyMs));
  }
}

function processGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

function hasKeyDeep(value: unknown, key: string): boolean {
  if (Array.isArray(value)) return value.some((item) => hasKeyDeep(item, key));
  if (value && typeof value === 'object') {
    return Object.entries(value).some(
      ([name, entry]) => name === key || hasKeyDeep(entry, key),
    );
  }
  return false;
}

test('stored events drop the HLS master URL and keep the package detail', () => {
  const detail = {
    packageId: 'pkg_abc',
    segmentSeconds: 4,
    segmentFormat: 'fmp4',
    audio: 'shared',
    renditions: [{ name: '360p', width: 640, height: 360, bitrate: 900_000 }],
  };
  const stored = stripUrlsFromPayload({
    versions: {
      hls: {
        version: 'hls',
        status: 'ready',
        url: 'https://cdn.example/content/hls/token/master.m3u8',
        hls: detail,
      },
    },
  });
  assert.deepEqual(stored, {
    versions: { hls: { version: 'hls', status: 'ready', hls: detail } },
  });
});

test('hls job payloads keep only validated options', () => {
  const payload = hlsJobPayload({
    preset: 'hls',
    hls: { renditions: [360], segmentSeconds: 2 },
    onlyFailed: false,
  });
  assert.deepEqual(payload, {
    schemaVersion: 1,
    preset: 'hls',
    hls: { renditions: [360], segmentSeconds: 2 },
    onlyFailed: false,
  });
  assert.deepEqual(hlsJobOptions(payload, null), {
    recipeId: 'hls',
    options: { renditions: [360], segmentSeconds: 2 },
  });
  // Older payloads without options fall back to the named preset.
  assert.deepEqual(hlsJobOptions({ schemaVersion: 1 }, 'video-hls'), {
    recipeId: 'video-hls',
    options: {},
  });
  // A tampered payload never reaches FFmpeg arguments.
  assert.throws(
    () => hlsJobOptions({ preset: 'hls', hls: { args: '-vf x' } }, null),
    (error: unknown) => (error as { code?: string }).code === 'INVALID_RECIPE',
  );
  assert.throws(
    () => hlsJobOptions({ preset: 'media-library' }, null),
    (error: unknown) => (error as { code?: string }).code === 'INVALID_RECIPE',
  );
});

test(
  'reprocess with video-hls adds an hls job and package next to the main preset',
  SLOW,
  async (t) => {
    if (skipWithoutFfmpeg(t)) return;
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-hls-jobs-sync-'));
    const originalBytes = statSync(media.land).size;
    const stack = await startLocalStack(dir, {
      hls: { defaultRenditions: [360], segmentSeconds: 2 },
      // The quota counts originals only: HLS bytes never hit it.
      defaults: { tenantQuotaBytes: originalBytes + 4096 },
    });
    const files = stack.files;
    try {
      // A preset without a video encode, so the main versions land quickly.
      const uploaded = await upload(files, media.land, 'poster');
      assert.equal(uploaded.processingState, 'ready');
      const before = await files.getUsage(ctx, { fresh: true });

      const job = await files.reprocessFile(
        uploaded.id,
        { preset: 'video-hls' },
        ctx,
      );
      assert.equal(job.type, 'hls');
      assert.equal(job.state, 'succeeded', JSON.stringify(job));
      const listed = await files.listJobs(ctx, {
        type: 'hls',
        fileId: uploaded.id,
      });
      assert.deepEqual(
        listed.items.map((item) => [item.id, item.state]),
        [[job.id, 'succeeded']],
      );

      const record = await files.get(uploaded.id, ctx);
      assert.equal(record.processingState, 'ready');
      // HLS is added, the file's preset stays.
      assert.equal(record.preset, 'poster');
      assert.ok(record.info?.versions.poster);
      const hls = record.info?.versions.hls;
      assert.ok(hls?.hls, 'versions.hls');
      assert.equal(
        record.variants.find((item) => item.name === 'hls')?.recipeId,
        'video-hls',
      );

      // Usage: the package counts as version bytes, not toward the quota.
      const usage = await files.getUsage(ctx, { fresh: true });
      assert.equal(
        usage.storage.versionBytes - before.storage.versionBytes,
        hls.bytes,
      );
      assert.equal(usage.storage.originalBytes, before.storage.originalBytes);
      assert.equal(usage.quota.usedBytes, before.quota.usedBytes);

      // Default onlyFailed keeps the ready package; a plain reprocess runs
      // the file's own preset again.
      const kept = await files.reprocessFile(
        uploaded.id,
        { preset: 'video-hls' },
        ctx,
      );
      assert.equal(kept.type, 'hls');
      assert.equal(kept.state, 'succeeded');
      const plain = await files.reprocessFile(uploaded.id, {}, ctx);
      assert.equal(plain.type, 'preset');
      const afterPlain = await files.get(uploaded.id, ctx);
      assert.equal(afterPlain.preset, 'poster');
      assert.equal(
        afterPlain.info?.versions.hls?.hls?.packageId,
        hls.hls.packageId,
      );

      // Stored events carry the HLS detail but never a URL.
      const events = await files.listEvents(ctx, {
        fileId: uploaded.id,
        types: ['processing.completed'],
      });
      assert.ok(events.events.length >= 2);
      for (const event of events.events) {
        assert.equal(hasKeyDeep(event.payload, 'url'), false);
        assert.equal(JSON.stringify(event.payload).includes('http'), false);
      }
      const storedDetails = events.events.map(
        (event) =>
          (
            event.payload as {
              versions?: Record<string, { hls?: { packageId?: string } }>;
            }
          ).versions?.hls?.hls?.packageId,
      );
      assert.ok(storedDetails.includes(hls.hls.packageId), 'stored detail');

      // The webhook body has the signed master URL and the same detail.
      const body = buildWebhookBody(
        await webhookProgress(
          (await dbOf(files)) as never,
          files.config,
          uploaded.id,
        ),
        'processing.completed',
      );
      const webhookHls = body.versions?.hls;
      assert.match(
        webhookHls?.url ?? '',
        /\/content\/hls\/[^/]+\/master\.m3u8$/,
      );
      assert.deepEqual(webhookHls?.hls, hls.hls);

      // A transform's options survive a later reprocess (sync mode too): the
      // transform has its own `hls` job row, not the shared `inline_` one.
      const transformed = await files.transform(
        uploaded.id,
        {
          operations: [
            { op: 'video.hls', renditions: [240], segmentSeconds: 4 },
          ],
        },
        ctx,
      );
      assert.ok(transformed.jobId && !transformed.jobId.startsWith('inline_'));
      assert.equal((await files.getJob(transformed.jobId, ctx)).type, 'hls');
      const viaTransform = (await files.get(uploaded.id, ctx)).info?.versions
        .hls?.hls;
      assert.ok(viaTransform);
      // `process()` keeps a ready package, like a `preset` job.
      await files.process(uploaded.id, {}, ctx);
      assert.equal(
        (await files.get(uploaded.id, ctx)).info?.versions.hls?.hls?.packageId,
        viaTransform.packageId,
      );
      const forced = await files.reprocessFile(
        uploaded.id,
        { onlyFailed: false },
        ctx,
      );
      assert.equal(forced.type, 'hls');
      assert.equal(forced.state, 'succeeded', JSON.stringify(forced));
      const reencoded = (await files.get(uploaded.id, ctx)).info?.versions.hls
        ?.hls;
      assert.ok(reencoded);
      assert.notEqual(reencoded.packageId, viaTransform.packageId);
      assert.equal(reencoded.segmentSeconds, 4);
      assert.deepEqual(
        reencoded.renditions.map((item) => item.name),
        ['240p'],
      );

      // Purge removes every package and the usage drops.
      await files.purge(uploaded.id, ctx);
      assert.deepEqual(
        await keysUnder(files, filePackagesPrefix(uploaded.id)),
        [],
      );
      const purged = await files.getUsage(ctx, { fresh: true });
      assert.equal(purged.storage.versionBytes, 0);
    } finally {
      await files.close();
      await stack.closeEmulator();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'an upload with video-hls is one hls job; a failed hls job keeps other versions and retries',
  SLOW,
  async (t) => {
    if (skipWithoutFfmpeg(t)) return;
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-hls-jobs-retry-'));
    const options: FilesOptions = {
      hls: { defaultRenditions: [360], segmentSeconds: 2 },
    };
    const stack = await startLocalStack(dir, options);
    const files = stack.files;
    const broken = reopenLocalFiles(dir, stack.emulatorUrl, {
      ...options,
      processing: { ffmpegPath: media.fakeFfmpeg },
    });
    try {
      const direct = await upload(files, media.land, 'video-hls');
      assert.equal(direct.processingState, 'ready');
      const directJobs = await files.listJobs(ctx, { fileId: direct.id });
      assert.deepEqual(
        directJobs.items.map((item) => [item.type, item.state]),
        [['hls', 'succeeded']],
      );

      const uploaded = await upload(files, media.land, 'poster');
      assert.equal(uploaded.processingState, 'ready');
      const failed = await broken.reprocessFile(
        uploaded.id,
        { preset: 'video-hls' },
        ctx,
      );
      assert.equal(failed.type, 'hls');
      assert.equal(failed.state, 'failed');
      assert.equal(failed.errorCode, 'FFMPEG_FAILED');
      // The poster stays: the file is partially ready, not failed.
      const partial = await files.get(uploaded.id, ctx);
      assert.equal(partial.processingState, 'partially_ready');
      assert.ok(partial.info?.versions.poster);
      assert.equal(partial.info?.versions.hls, undefined);
      assert.deepEqual(
        await keysUnder(files, filePackagesPrefix(uploaded.id)),
        [],
      );
      const failures = await files.listEvents(ctx, {
        fileId: uploaded.id,
        types: ['job.failed', 'processing.failed'],
      });
      assert.deepEqual(failures.events.map((event) => event.type).sort(), [
        'job.failed',
        'processing.failed',
      ]);
      const jobFailed = failures.events.find(
        (event) => event.type === 'job.failed',
      );
      assert.equal(jobFailed?.payload.jobType, 'hls');
      assert.equal(jobFailed?.payload.errorCode, 'FFMPEG_FAILED');

      // Retry with a working FFmpeg: same type and options, new package.
      const retried = await files.retryJob(failed.id, ctx);
      assert.equal(retried.type, 'hls');
      assert.equal(retried.retryOf, failed.id);
      assert.equal(retried.state, 'succeeded', JSON.stringify(retried));
      const ready = await files.get(uploaded.id, ctx);
      assert.equal(ready.processingState, 'ready');
      assert.deepEqual(
        ready.info?.versions.hls?.hls?.renditions.map((item) => item.name),
        ['360p'],
      );
      assert.equal(ready.preset, 'poster');
    } finally {
      await broken.close();
      await files.close();
      await stack.closeEmulator();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'queued hls jobs: transform, progress, cancel, trash and restore',
  SLOW,
  async (t) => {
    if (skipWithoutFfmpeg(t)) return;
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-hls-jobs-queue-'));
    const stack = await startLocalStack(dir, {
      processing: { mode: 'worker', spawn: 'never' },
      upload: { chunkBytes: 1024 * 1024 },
      hls: { defaultRenditions: [360, 720], segmentSeconds: 2 },
    });
    const files = stack.files;
    const options = workerConfigOptions(files.config);
    const stopWorker = new AbortController();
    const worker = runWorker({
      options: {
        ...options,
        processing: {
          ...options.processing,
          mode: 'worker',
          spawn: 'never',
          concurrency: 1,
        },
      },
      signal: stopWorker.signal,
    });
    const job = (id: string) => files.getJob(id, ctx);
    const finished = (state: string) =>
      state === 'succeeded' ||
      state === 'failed' ||
      state === 'cancelled' ||
      state === 'lost';
    const hlsJobs = async (fileId: string): Promise<JobSummary[]> =>
      (await files.listJobs(ctx, { type: 'hls', fileId })).items;
    /** True while BullMQ still has the job waiting, delayed, or active. */
    const queued = (id: string) =>
      processingJobLive({
        env: files.config.env,
        redisUrl: files.config.queue.redisUrl,
        id,
        scope: queueScope(files.config),
      });
    /** Wait until FFmpeg runs for the job; returns its pid. */
    const runningPid = (jobId: string) =>
      waitFor(
        `FFmpeg of ${jobId}`,
        () => readRunnerPid(jobId),
        (pid) => pid !== null,
      ) as Promise<number>;
    try {
      const uploaded = await upload(files, media.long, 'poster');
      await waitFor(
        'poster',
        () => files.get(uploaded.id, ctx),
        (record) => record.processingState === 'ready',
      );

      // A lone video.hls transform is an `hls` job.
      const launch = await files.transform(
        uploaded.id,
        { operations: [{ op: 'video.hls', renditions: [360] }] },
        ctx,
      );
      assert.ok(launch.jobId);
      const transformed = await waitFor(
        'transform job',
        () => job(launch.jobId!),
        (value) => finished(value.state),
      );
      assert.equal(transformed.type, 'hls');
      assert.equal(transformed.state, 'succeeded', JSON.stringify(transformed));
      const first = (await files.get(uploaded.id, ctx)).info?.versions.hls?.hls;
      assert.deepEqual(
        first?.renditions.map((item) => item.name),
        ['360p'],
      );

      // Progress: several increasing ratios below 1, then completion.
      const progressed = await files.reprocessFile(
        uploaded.id,
        { preset: 'video-hls', onlyFailed: false },
        ctx,
      );
      assert.equal(progressed.type, 'hls');
      const ratios: number[] = [];
      const done = await waitFor(
        'progress job',
        async () => {
          const ratio = (await readProcessingProgress(uploaded.id)).ratio;
          if (ratio !== null && ratios.at(-1) !== ratio) ratios.push(ratio);
          return job(progressed.id);
        },
        (value) => finished(value.state),
        120_000,
        25,
      );
      assert.equal(done.state, 'succeeded', JSON.stringify(done));
      const middle = ratios.filter((ratio) => ratio > 0 && ratio < 1);
      assert.ok(middle.length >= 3, JSON.stringify(ratios));
      for (let index = 1; index < middle.length; index += 1) {
        assert.ok(middle[index]! > middle[index - 1]!, JSON.stringify(ratios));
      }
      assert.equal((await readProcessingProgress(uploaded.id)).ratio, 1);
      const live = (await files.get(uploaded.id, ctx)).info?.versions.hls?.hls;
      assert.ok(live);
      assert.notEqual(live.packageId, first?.packageId);
      assert.deepEqual(
        live.renditions.map((item) => item.name),
        ['360p', '720p'],
      );
      const livePrefix = hlsPackagePrefix(
        principal.tenantId,
        uploaded.id,
        live.packageId,
      );
      const liveKeys = (await keysUnder(files, livePrefix)).sort();

      // Cancel: FFmpeg stops, the new package is removed, the live one stays.
      const cancelled = await files.reprocessFile(
        uploaded.id,
        { preset: 'video-hls', onlyFailed: false },
        ctx,
      );
      // A second reprocess while one is queued or running is refused.
      await assert.rejects(
        () => files.reprocessFile(uploaded.id, { preset: 'video-hls' }, ctx),
        (error: unknown) =>
          (error as { code?: string }).code === 'JOB_NOT_RETRYABLE',
      );
      const pid = await runningPid(cancelled.id);
      assert.equal(
        (await files.cancelJob(cancelled.id, ctx)).state,
        'cancelled',
      );
      await waitFor('FFmpeg exit', async () => processGone(pid), Boolean);
      const allPackages = filePackagesPrefix(uploaded.id);
      await waitFor(
        'partial package removal',
        async () =>
          (await keysUnder(files, allPackages)).filter(
            (key) => !key.startsWith(livePrefix),
          ),
        (extra) => extra.length === 0,
      );
      // The worker saw the cancel; it never rewrites it as a failure.
      await waitFor(
        'worker settles',
        () => queued(cancelled.id),
        (on) => !on,
      );
      assert.equal((await job(cancelled.id)).state, 'cancelled');
      assert.deepEqual((await keysUnder(files, livePrefix)).sort(), liveKeys);
      const afterCancel = await files.get(uploaded.id, ctx);
      assert.equal(afterCancel.processingState, 'partially_ready');
      assert.equal(
        afterCancel.info?.versions.hls?.hls?.packageId,
        live.packageId,
      );
      const failedEvents = await files.listEvents(ctx, {
        fileId: uploaded.id,
        types: ['processing.failed', 'job.failed'],
      });
      assert.deepEqual(failedEvents.events, []);

      // Trash during an encode cancels it; restore runs HLS again.
      const trashedJob = await files.reprocessFile(
        uploaded.id,
        { preset: 'video-hls', onlyFailed: false },
        ctx,
      );
      const trashedPid = await runningPid(trashedJob.id);
      await files.trash(uploaded.id, ctx);
      await waitFor(
        'trash cancel',
        () => job(trashedJob.id),
        (value) => finished(value.state),
      );
      assert.equal((await job(trashedJob.id)).state, 'cancelled');
      await waitFor(
        'FFmpeg exit after trash',
        async () => processGone(trashedPid),
        Boolean,
      );
      await waitFor(
        'partial package removal after trash',
        async () =>
          (await keysUnder(files, allPackages)).filter(
            (key) => !key.startsWith(livePrefix),
          ),
        (extra) => extra.length === 0,
      );
      const before = (await hlsJobs(uploaded.id)).length;
      await files.restore(uploaded.id, ctx);
      const resumed = await waitFor(
        'resumed hls job',
        () => hlsJobs(uploaded.id),
        (items) => items.length === before + 1,
      );
      const resumedJob = resumed[0]!;
      assert.notEqual(resumedJob.id, trashedJob.id);
      const resumedDone = await waitFor(
        'resumed job',
        () => job(resumedJob.id),
        (value) => finished(value.state),
        120_000,
      );
      assert.equal(resumedDone.state, 'succeeded', JSON.stringify(resumedDone));
      const restored = await files.get(uploaded.id, ctx);
      assert.equal(restored.processingState, 'ready');
      assert.equal(restored.preset, 'hls');
      const replaced = restored.info?.versions.hls?.hls;
      assert.ok(replaced);
      assert.notEqual(replaced.packageId, live.packageId);
      assert.deepEqual(await keysUnder(files, livePrefix), []);

      // Cancel of a running `preset` video job (fixed with this step): the
      // locked BullMQ job no longer makes cancelJob throw, and the worker
      // that sees FFmpeg exit keeps the row cancelled (no failure events).
      const encoding = await files.reprocessFile(
        uploaded.id,
        { preset: 'video-720p', onlyFailed: false },
        ctx,
      );
      assert.equal(encoding.type, 'preset');
      const encodingPid = await runningPid(encoding.id);
      assert.equal(
        (await files.cancelJob(encoding.id, ctx)).state,
        'cancelled',
      );
      await waitFor(
        'FFmpeg exit after preset cancel',
        async () => processGone(encodingPid),
        Boolean,
      );
      await waitFor(
        'preset worker settles',
        () => queued(encoding.id),
        (on) => !on,
      );
      assert.equal((await job(encoding.id)).state, 'cancelled');
      assert.equal(
        (await files.get(uploaded.id, ctx)).processingState,
        'failed',
      );
      const presetFailures = await files.listEvents(ctx, {
        fileId: uploaded.id,
        types: ['processing.failed', 'job.failed'],
      });
      assert.deepEqual(presetFailures.events, []);
    } finally {
      stopWorker.abort();
      await worker.catch(() => undefined);
      await files.close();
      await stack.closeEmulator();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
