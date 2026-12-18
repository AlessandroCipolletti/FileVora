import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { SpanStatusCode } from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import { startSegmentUploader } from '../dist/hls/uploader.js';
import { probeFfmpegHlsSupport } from '../dist/processors/ffmpeg.js';
import type { StorageDriver } from '../dist/types/index.js';
import {
  assertStoragePrivacy,
  childrenOf,
  dump,
  harness,
  hasFfmpeg,
  hasRedis,
  idOf,
  named,
  one,
  SLOW,
  spans,
  tracing,
  underJob,
} from './telemetry-processing-helpers.ts';

// ---- HLS (needs FFmpeg with the hls muxer, fMP4, libx264, aac) ----

test(
  'HLS: one publish and one upload span; segment PUTs open no storage spans',
  { skip: (!hasRedis || !hasFfmpeg) && 'needs REDIS_URL and ffmpeg', ...SLOW },
  async (t) => {
    const support = await probeFfmpegHlsSupport();
    if (
      !support.hlsMuxer ||
      !support.fmp4 ||
      !support.libx264 ||
      !support.aac ||
      !support.versionOk
    ) {
      t.skip('ffmpeg lacks HLS support');
      return;
    }
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-otel-hls-'));
    const clip = path.join(dir, 'clip.mp4');
    const made = spawnSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=640x360:rate=30:duration=10',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=10',
        '-shortest',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        clip,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(made.status, 0, made.stderr);
    const files = await harness({
      hls: { defaultRenditions: [360], segmentSeconds: 2 },
    });
    try {
      const body = new Uint8Array(readFileSync(clip));
      const ctx = { principal: files.principal };
      const session = await files.files.createUpload(
        {
          filename: 'clip.mp4',
          mimeType: 'video/mp4',
          bytes: body.byteLength,
          preset: 'video-hls',
        },
        ctx,
      );
      for (let part = 1; part <= session.partCount; part += 1) {
        const start = (part - 1) * session.partSize;
        await files.files.writePart(
          session.id,
          part,
          body.subarray(start, start + session.partSize),
          ctx,
        );
      }
      const file = await files.files.completeUpload(session.id, {}, ctx);
      assert.notEqual(file.processingState, 'failed');
      const publish = one('filevora.hls.publish');
      const upload = one('filevora.hls.upload');
      assert.equal(upload.parentSpanContext?.spanId, idOf(publish));
      const segments = Number(upload.attributes['filevora.hls.segments']);
      assert.ok(segments >= 4, `segments: ${segments}`);
      assert.equal(publish.attributes['filevora.hls.segments'], segments);
      assert.ok(Number(publish.attributes['filevora.hls.renditions']) >= 1);
      assert.ok(Number(publish.attributes['filevora.bytes']) > 0);
      assert.ok(Number(upload.attributes['filevora.bytes']) > 0);
      // Only init segments and media playlists are PUT as spans under the
      // uploader; segments are suppressed.
      const puts = childrenOf(upload).filter(
        (span) => span.name === 'filevora.storage.put',
      );
      assert.ok(puts.length < segments, `${puts.length} < ${segments}`);
      const allPuts = named('filevora.storage.put');
      const parentName = (span: ReadableSpan) =>
        spans().find(
          (candidate) => idOf(candidate) === span.parentSpanContext?.spanId,
        )?.name;
      // Other PUTs are the upload's own chunk writes and the master playlist.
      const parents = allPuts.map(parentName);
      assert.ok(
        parents.every(
          (name) =>
            name === 'filevora.upload.write' ||
            name === 'filevora.upload.assemble' ||
            name === 'filevora.hls.upload' ||
            name === 'filevora.hls.publish',
        ),
        JSON.stringify(parents),
      );
      assert.equal(
        parents.filter((name) => name === 'filevora.hls.publish').length,
        1,
        'the master playlist PUT',
      );
      // The HLS encode is the generic FFmpeg span with operation hls.
      assert.equal(
        named('filevora.processing.ffmpeg').filter(
          (span) => span.attributes['filevora.ffmpeg.operation'] === 'hls',
        ).length,
        1,
      );
      assertStoragePrivacy([file.id]);
    } finally {
      await files.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

// ---- HLS segment uploader lifetime (no FFmpeg, in-memory storage) ----

function memoryStorage(failPut = false): {
  storage: StorageDriver;
  keys: string[];
} {
  const keys: string[] = [];
  const storage = {
    async putObject(input: { key: string; body: Uint8Array }) {
      if (failPut) throw new Error('disk full at s3://bucket/secret-key');
      keys.push(input.key);
      return {
        key: input.key,
        bytes: input.body.byteLength,
        etag: 'e',
        checksum: null,
      };
    },
  } as unknown as StorageDriver;
  return { storage, keys };
}

function hlsDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-otel-seg-'));
  mkdirSync(path.join(dir, '360p'));
  for (const name of ['seg_00000.m4s', 'seg_00001.m4s', 'init.mp4']) {
    writeFileSync(path.join(dir, '360p', name), 'x'.repeat(10));
  }
  writeFileSync(path.join(dir, '360p', 'index.m3u8'), '#EXTM3U\n');
  return dir;
}

test('HLS uploader: flush ends one hls.upload span with counts; stop ends it too', async () => {
  const dir = hlsDir();
  try {
    const { storage, keys } = memoryStorage();
    let flushed: { segments: number; bytes: number } | undefined;
    const { job, error } = await underJob(async () => {
      const uploader = startSegmentUploader({
        storage,
        outDir: dir,
        keyFor: (sub) => `tenant-secret/${sub}`,
        pollMs: 10,
      });
      flushed = await uploader.flush();
      // A later stop (the publish `finally`) does not reopen anything.
      await uploader.stop();
    });
    assert.equal(error, undefined);
    assert.equal(flushed?.segments, 2);
    assert.equal(keys.length, 4);
    const upload = one('filevora.hls.upload');
    assert.equal(upload.parentSpanContext?.spanId, idOf(job));
    assert.equal(upload.attributes['filevora.hls.segments'], 2);
    assert.equal(upload.attributes['filevora.bytes'], flushed?.bytes);

    // Cancel path: only `stop()` is called; the span still ends.
    tracing.reset();
    const second = hlsDir();
    const cancelled = await underJob(async () => {
      const uploader = startSegmentUploader({
        storage,
        outDir: second,
        keyFor: (sub) => sub,
        pollMs: 10,
      });
      await uploader.stop();
    }).finally(() => rmSync(second, { recursive: true, force: true }));
    assert.equal(cancelled.error, undefined);
    assert.equal(named('filevora.hls.upload').length, 1);
    assert.ok(!dump(spans()).includes('tenant-secret'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HLS uploader: a failed PUT rejects flush with the same STORAGE_UNAVAILABLE error and fails the span', async () => {
  const dir = hlsDir();
  try {
    const { storage } = memoryStorage(true);
    let caught: unknown;
    let reported: unknown;
    const { error } = await underJob(async () => {
      const uploader = startSegmentUploader({
        storage,
        outDir: dir,
        keyFor: (sub) => sub,
        pollMs: 10,
        onError: (failure) => {
          reported = failure;
        },
      });
      try {
        await uploader.flush();
      } catch (failure) {
        caught = failure;
      }
      assert.equal(uploader.errors()[0], reported);
    });
    assert.equal(error, undefined);
    assert.equal((caught as { code?: string }).code, 'STORAGE_UNAVAILABLE');
    const upload = one('filevora.hls.upload');
    assert.equal(upload.status.code, SpanStatusCode.ERROR);
    assert.equal(upload.attributes['error.type'], 'STORAGE_UNAVAILABLE');
    assert.ok(!dump(spans()).includes('secret-key'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
