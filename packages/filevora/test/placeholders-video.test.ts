import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { displaySize } from '../dist/hls/ladder.js';
import {
  computePlaceholder,
  placeholderFromRgba,
} from '../dist/placeholders/compute.js';
import { sampleMp4 } from '../dist/testing/index.js';
import { frameOffsetMs } from '../dist/processors/frames.js';
import { probeMedia, runFfmpeg } from '../dist/processors/ffmpeg.js';
import { readFileSync } from 'node:fs';

const placeholderConfig = {
  enabled: true,
  formats: ['thumbhash'] as Array<'thumbhash' | 'blurhash'>,
  dominantColor: false,
  palette: false,
  pdf: 'existing' as const,
  inlineMaxBytes: 5_242_880,
};

function ffmpegBin(): string | null {
  const probe = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' });
  return probe.status === 0 ? 'ffmpeg' : null;
}

function ffprobeBin(): string | null {
  const probe = spawnSync('ffprobe', ['-version'], { encoding: 'utf8' });
  return probe.status === 0 ? 'ffprobe' : null;
}

test('video placeholder matches the poster frame raster', async (t) => {
  const ffmpeg = ffmpegBin();
  const ffprobe = ffprobeBin();
  if (!ffmpeg || !ffprobe) {
    t.skip('ffmpeg is not installed');
    return;
  }
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-ph-video-'));
  const sourcePath = path.join(dir, 'clip.mp4');
  try {
    writeFileSync(sourcePath, await sampleMp4());
    const probe = await probeMedia(ffprobe, sourcePath, 30_000);
    const atMs = frameOffsetMs({ durationMs: probe.durationMs, atMs: 0 });
    const framePath = path.join(dir, 'frame.png');
    await runFfmpeg(
      ffmpeg,
      [
        '-y',
        '-ss',
        String(atMs / 1000),
        '-i',
        sourcePath,
        '-frames:v',
        '1',
        framePath,
      ],
      { timeoutMs: 30_000, operation: 'poster' },
    );
    const sharp = (await import('sharp')).default;
    const { data, info } = await sharp(readFileSync(framePath))
      .rotate()
      .resize(100, 100, { fit: 'inside', withoutEnlargement: true })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const display = displaySize({
      width: probe.width ?? 64,
      height: probe.height ?? 64,
      rotation: probe.rotation,
    });
    const expected = placeholderFromRgba({
      displayWidth: display.width,
      displayHeight: display.height,
      rgbaWidth: info.width ?? 0,
      rgbaHeight: info.height ?? 0,
      rgba: new Uint8Array(data),
      source: 'poster',
      placeholders: placeholderConfig,
    });
    const placeholder = await computePlaceholder({
      placeholders: placeholderConfig,
      maxPixels: 40_000_000,
      mime: 'video/mp4',
      sourcePath,
      ffmpeg,
      ffprobe,
      timeoutMs: 30_000,
    });
    assert.ok(expected?.thumbhash);
    assert.deepEqual(placeholder?.thumbhash, expected?.thumbhash);
    assert.equal(placeholder?.source, 'poster');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
