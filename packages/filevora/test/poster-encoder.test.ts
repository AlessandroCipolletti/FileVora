import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runDoctor } from '../dist/diagnostics/doctor.js';
import { startS3Emulator } from '../dist/storage/s3-emulator.js';
import {
  probeFfmpegEncoders,
  selectPosterEncoder,
} from '../dist/processors/ffmpeg.js';

test('selectPosterEncoder uses libwebp only when the encoder list contains it', () => {
  assert.equal(
    selectPosterEncoder(' V..... libwebp               libwebp WebP\n'),
    'libwebp',
  );
  assert.equal(
    selectPosterEncoder(' V..... libx264              H.264\n A..... aac\n'),
    'sharp',
  );
  const live = probeFfmpegEncoders();
  assert.equal(
    selectPosterEncoder(live),
    live.includes('libwebp') ? 'libwebp' : 'sharp',
  );
});

test('doctor reports Sharp posters when FFmpeg has no libwebp encoder', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-poster-'));
  const emulator = await startS3Emulator({
    bucket: 'filevora-test',
    secret: 'test-secret-value',
  });
  try {
    const report = await runDoctor({
      env: 'test',
      metadata: { filename: path.join(dir, 'meta.sqlite') },
      storage: {
        driver: 's3',
        s3: {
          endpoint: emulator.url,
          region: 'us-east-1',
          bucket: 'filevora-test',
          accessKeyId: 'test',
          secretAccessKey: 'test-secret-value',
          forcePathStyle: true,
        },
      },
      queue: {
        redisUrl: process.env.REDIS_URL || 'redis://127.0.0.1:6379',
      },
    });
    const check = report.checks.find((item) => item.id === 'ffmpeg-webp');
    assert.ok(check);
    assert.equal(check?.required, false);
    const encoder = selectPosterEncoder(probeFfmpegEncoders());
    if (encoder === 'libwebp') {
      assert.equal(check?.status, 'pass');
      assert.equal(report.ok, true);
      return;
    }
    assert.equal(encoder, 'sharp');
    assert.equal(check?.status, 'warn');
    assert.match(check?.message ?? '', /Sharp/);
    assert.equal(report.ok, true);
  } finally {
    await emulator.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
