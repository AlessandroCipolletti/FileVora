import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fail } from '../errors/error.js';
import { nowIso } from '../ids.js';
import type { Sql } from '../metadata/sqlite.js';
import {
  recordProcessingProgress,
  recordRunnerPid,
} from '../queue/processing-queue.js';
import { writeContentAwareVariant } from '../server/content-variant.js';
import { materialize } from '../storage/stage.js';
import { traceStep } from '../telemetry/index.js';
import type { StorageDriver } from '../types/index.js';
import { claimVariantWrite } from './variant-slot.js';
import {
  assertRecipe,
  isAudioOnlyProbe,
  type MediaFile,
  type MediaTransform,
  probeFfmpegEncoders,
  probeMedia,
  runFfmpeg,
  selectPosterEncoder,
} from './ffmpeg-process.js';

export async function publishVideoPreset(
  sql: Sql,
  storage: StorageDriver,
  file: MediaFile,
  paths: { ffmpeg: string; ffprobe: string },
  limits: {
    timeoutMs: number;
    maxDurationSeconds: number;
    maxHeight: number;
    thumbnailWidth?: number;
  },
  hooks: { jobId: string; signal?: AbortSignal },
  onlyFailed = true,
): Promise<string[]> {
  return publishMedia(
    sql,
    storage,
    file,
    paths,
    limits,
    hooks,
    'video',
    onlyFailed,
  );
}

export async function publishAudioPreset(
  sql: Sql,
  storage: StorageDriver,
  file: MediaFile,
  paths: { ffmpeg: string; ffprobe: string },
  limits: { timeoutMs: number; maxDurationSeconds: number },
  hooks: { jobId: string; signal?: AbortSignal },
  onlyFailed = true,
): Promise<string[]> {
  return publishMedia(
    sql,
    storage,
    file,
    paths,
    { ...limits, maxHeight: 0 },
    hooks,
    'audio',
    onlyFailed,
  );
}

export async function publishRecipe(
  sql: Sql,
  storage: StorageDriver,
  file: MediaFile,
  transforms: MediaTransform[],
  paths: { ffmpeg: string; ffprobe: string },
  limits: { timeoutMs: number; maxDurationSeconds: number },
  hooks: { jobId: string; signal?: AbortSignal },
  onlyFailed = true,
): Promise<string[]> {
  assertRecipe(transforms);
  if (transforms.some((transform) => transform.kind === 'video.hls')) {
    throw fail('INVALID_RECIPE', {
      message: 'Use the video-hls preset or the video.hls transform.',
    });
  }
  if (!file.original_object_key) throw fail('NOT_FOUND');
  const local = await materialize(storage, file.original_object_key);
  const input = local.path;
  try {
    const probe = await probeMedia(paths.ffprobe, input, limits.timeoutMs);
    if (probe.durationMs > limits.maxDurationSeconds * 1000) {
      throw fail('INVALID_RECIPE', {
        message: 'The media is longer than the configured maximum.',
      });
    }
    const work = mkdtempSync(path.join(tmpdir(), 'filevora-recipe-'));
    try {
      let current = input;
      let index = 0;
      for (const transform of transforms) {
        const next = path.join(work, `step-${index}`);
        index += 1;
        if (transform.kind === 'video.trim') {
          await runFfmpeg(
            paths.ffmpeg,
            [
              '-y',
              '-i',
              current,
              '-ss',
              String(transform.startSeconds),
              '-to',
              String(transform.endSeconds),
              '-c:v',
              'libx264',
              '-preset',
              'veryfast',
              '-crf',
              '28',
              '-c:a',
              'aac',
              '-movflags',
              '+faststart',
              '-progress',
              'pipe:1',
              '-nostats',
              `${next}.mp4`,
            ],
            {
              timeoutMs: limits.timeoutMs,
              signal: hooks.signal,
              durationMs: probe.durationMs,
              onPid: (pid) => setRunner(hooks.jobId, pid),
              operation: 'recipe',
            },
          );
          current = `${next}.mp4`;
        } else if (transform.kind === 'video.transcode') {
          const height = transform.maxHeight ?? 720;
          await runFfmpeg(
            paths.ffmpeg,
            [
              '-y',
              '-i',
              current,
              '-vf',
              `scale=-2:'min(${height},ih)'`,
              '-c:v',
              'libx264',
              '-preset',
              'veryfast',
              '-crf',
              '28',
              '-c:a',
              'aac',
              '-movflags',
              '+faststart',
              '-progress',
              'pipe:1',
              '-nostats',
              `${next}.mp4`,
            ],
            {
              timeoutMs: limits.timeoutMs,
              signal: hooks.signal,
              durationMs: probe.durationMs,
              onPid: (pid) => setRunner(hooks.jobId, pid),
              operation: 'recipe',
            },
          );
          current = `${next}.mp4`;
        } else {
          const encoded = await encodeAudio(
            paths.ffmpeg,
            current,
            next,
            transform.codec ?? 'aac',
            limits.timeoutMs,
            hooks,
            probe.durationMs,
            sql,
            file.id,
          );
          current = encoded;
        }
      }
      const body = readFileSync(current);
      const probed = await probeMedia(paths.ffprobe, current, limits.timeoutMs);
      const name = 'custom';
      await storeVariant(sql, storage, file, {
        name,
        recipeId: 'recipe',
        onlyFailed,
        body,
        mime: current.endsWith('.mp3')
          ? 'audio/mpeg'
          : current.endsWith('.ogg')
            ? 'audio/ogg'
            : current.endsWith('.m4a')
              ? 'audio/mp4'
              : 'video/mp4',
        extension: path.extname(current).slice(1) || 'bin',
        width: probed.width,
        height: probed.height,
        durationMs: probed.durationMs,
      });
      await sql.run(
        `UPDATE files SET processing_state = 'ready', updated_at = ? WHERE id = ?`,
        [nowIso(), file.id],
      );
      return [name];
    } finally {
      setRunner(hooks.jobId, null);
      rmSync(work, { recursive: true, force: true });
    }
  } finally {
    await local.cleanup();
  }
}

async function publishMedia(
  sql: Sql,
  storage: StorageDriver,
  file: MediaFile,
  paths: { ffmpeg: string; ffprobe: string },
  limits: {
    timeoutMs: number;
    maxDurationSeconds: number;
    maxHeight: number;
    thumbnailWidth?: number;
  },
  hooks: {
    jobId: string;
    signal?: AbortSignal;
    onVariant?: (name: string) => Promise<void>;
  },
  kind: 'video' | 'audio',
  onlyFailed = true,
): Promise<string[]> {
  if (!file.original_object_key) throw fail('NOT_FOUND');
  const local = await materialize(storage, file.original_object_key);
  const input = local.path;
  try {
    const probe = await probeMedia(paths.ffprobe, input, limits.timeoutMs);
    if (probe.durationMs > limits.maxDurationSeconds * 1000) {
      throw fail('INVALID_RECIPE', {
        message: 'The media is longer than the configured maximum.',
      });
    }
    if (kind === 'video' && isAudioOnlyProbe(probe)) {
      await sql.run(
        'UPDATE files SET detected_mime = ?, updated_at = ? WHERE id = ?',
        ['audio/webm', nowIso(), file.id],
      );
      return publishMedia(
        sql,
        storage,
        { ...file, detected_mime: 'audio/webm' },
        paths,
        limits,
        hooks,
        'audio',
      );
    }
    const work = mkdtempSync(path.join(tmpdir(), 'filevora-media-'));
    const names: string[] = [];
    try {
      if (kind === 'audio') {
        const output = await encodeAudio(
          paths.ffmpeg,
          input,
          path.join(work, 'optimized'),
          'aac',
          limits.timeoutMs,
          hooks,
          probe.durationMs,
          sql,
          file.id,
        );
        const body = readFileSync(output);
        const probed = await probeMedia(
          paths.ffprobe,
          output,
          limits.timeoutMs,
        );
        await storeVariant(sql, storage, file, {
          name: 'optimized',
          recipeId: 'web-optimized',
          onlyFailed,
          body,
          mime: 'audio/mp4',
          extension: 'm4a',
          durationMs: probed.durationMs,
        });
        names.push('optimized');
        await hooks.onVariant?.('optimized');
      } else {
        const posterEncoder = selectPosterEncoder(
          probeFfmpegEncoders(paths.ffmpeg),
        );
        const sharp = (await import('sharp')).default;
        const thumbnailWidth = limits.thumbnailWidth ?? 480;
        const resizePoster = (source: string) =>
          traceStep('sharp', 'filevora.processing.sharp', {}, () =>
            sharp(source)
              .rotate()
              .resize({ width: thumbnailWidth, withoutEnlargement: true })
              .webp({ quality: 80 })
              .toBuffer(),
          );
        let poster: Buffer;
        if (posterEncoder === 'libwebp') {
          const posterWebp = path.join(work, 'poster.webp');
          await runFfmpeg(
            paths.ffmpeg,
            [
              '-y',
              '-ss',
              '0',
              '-i',
              input,
              '-frames:v',
              '1',
              '-c:v',
              'libwebp',
              posterWebp,
            ],
            {
              timeoutMs: limits.timeoutMs,
              signal: hooks.signal,
              onPid: (pid) => setRunner(hooks.jobId, pid),
              operation: 'poster',
            },
          );
          poster = await resizePoster(posterWebp);
        } else {
          const posterPng = path.join(work, 'poster.png');
          await runFfmpeg(
            paths.ffmpeg,
            ['-y', '-ss', '0', '-i', input, '-frames:v', '1', posterPng],
            {
              timeoutMs: limits.timeoutMs,
              signal: hooks.signal,
              onPid: (pid) => setRunner(hooks.jobId, pid),
              operation: 'poster',
            },
          );
          poster = await resizePoster(posterPng);
        }
        const posterInfo = await sharp(poster).metadata();
        await storeVariant(sql, storage, file, {
          name: 'thumbnail',
          recipeId: 'web-optimized',
          onlyFailed,
          body: poster,
          mime: 'image/webp',
          extension: 'webp',
          width: posterInfo.width,
          height: posterInfo.height,
        });
        names.push('thumbnail');
        const optimized = path.join(work, 'optimized.mp4');
        await runFfmpeg(
          paths.ffmpeg,
          [
            '-y',
            '-i',
            input,
            '-vf',
            "scale=-2:'min(720,ih)'",
            '-c:v',
            'libx264',
            '-preset',
            'veryfast',
            '-crf',
            '28',
            '-c:a',
            'aac',
            '-movflags',
            '+faststart',
            '-progress',
            'pipe:1',
            '-nostats',
            optimized,
          ],
          {
            timeoutMs: limits.timeoutMs,
            signal: hooks.signal,
            durationMs: probe.durationMs,
            onPid: (pid) => setRunner(hooks.jobId, pid),
            onProgress: jobProgress(file.id),
            operation: 'transcode',
          },
        );
        const optimizedProbe = await probeMedia(
          paths.ffprobe,
          optimized,
          limits.timeoutMs,
        );
        await storeVariant(sql, storage, file, {
          name: 'optimized',
          recipeId: 'web-optimized',
          onlyFailed,
          body: readFileSync(optimized),
          mime: 'video/mp4',
          extension: 'mp4',
          width: optimizedProbe.width,
          height: optimizedProbe.height,
          durationMs: optimizedProbe.durationMs,
        });
        names.push('optimized');
        await hooks.onVariant?.('optimized');
        if ((probe.height ?? 0) > 720 && limits.maxHeight >= 1080) {
          const hd = path.join(work, 'hd.mp4');
          await runFfmpeg(
            paths.ffmpeg,
            [
              '-y',
              '-i',
              input,
              '-vf',
              "scale=-2:'min(1080,ih)'",
              '-c:v',
              'libx264',
              '-preset',
              'veryfast',
              '-crf',
              '28',
              '-c:a',
              'aac',
              '-movflags',
              '+faststart',
              '-progress',
              'pipe:1',
              '-nostats',
              hd,
            ],
            {
              timeoutMs: limits.timeoutMs,
              signal: hooks.signal,
              durationMs: probe.durationMs,
              onPid: (pid) => setRunner(hooks.jobId, pid),
              onProgress: jobProgress(file.id),
              operation: 'transcode',
            },
          );
          const hdProbe = await probeMedia(paths.ffprobe, hd, limits.timeoutMs);
          await storeVariant(sql, storage, file, {
            name: 'hd',
            recipeId: 'web-optimized',
            onlyFailed,
            body: readFileSync(hd),
            mime: 'video/mp4',
            extension: 'mp4',
            width: hdProbe.width,
            height: hdProbe.height,
            durationMs: hdProbe.durationMs,
          });
          names.push('hd');
        }
      }
      await sql.run(
        `UPDATE files SET processing_state = 'ready', updated_at = ? WHERE id = ?`,
        [nowIso(), file.id],
      );
      return names;
    } finally {
      setRunner(hooks.jobId, null);
      rmSync(work, { recursive: true, force: true });
    }
  } finally {
    await local.cleanup();
  }
}

async function encodeAudio(
  ffmpeg: string,
  input: string,
  stem: string,
  codec: 'aac' | 'mp3' | 'opus',
  timeoutMs: number,
  hooks: { jobId: string; signal?: AbortSignal },
  durationMs: number,
  sql: Sql,
  assetId: string,
): Promise<string> {
  if (codec === 'mp3') {
    const output = `${stem}.mp3`;
    await runFfmpeg(
      ffmpeg,
      [
        '-y',
        '-i',
        input,
        '-c:a',
        'libmp3lame',
        '-b:a',
        '128k',
        '-progress',
        'pipe:1',
        '-nostats',
        output,
      ],
      {
        timeoutMs,
        signal: hooks.signal,
        durationMs,
        onPid: (pid) => setRunner(hooks.jobId, pid),
        onProgress: jobProgress(assetId),
        operation: 'audio',
      },
    );
    return output;
  }
  if (codec === 'opus') {
    const output = `${stem}.ogg`;
    await runFfmpeg(
      ffmpeg,
      [
        '-y',
        '-i',
        input,
        '-c:a',
        'libopus',
        '-b:a',
        '96k',
        '-progress',
        'pipe:1',
        '-nostats',
        output,
      ],
      {
        timeoutMs,
        signal: hooks.signal,
        durationMs,
        onPid: (pid) => setRunner(hooks.jobId, pid),
        onProgress: jobProgress(assetId),
        operation: 'audio',
      },
    );
    return output;
  }
  const output = `${stem}.m4a`;
  await runFfmpeg(
    ffmpeg,
    [
      '-y',
      '-i',
      input,
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-progress',
      'pipe:1',
      '-nostats',
      output,
    ],
    {
      timeoutMs,
      signal: hooks.signal,
      durationMs,
      onPid: (pid) => setRunner(hooks.jobId, pid),
      onProgress: jobProgress(assetId),
      operation: 'audio',
    },
  );
  return output;
}

function jobProgress(assetId: string): (ratio: number) => void {
  let started = 0;
  let last = -1;
  return (ratio) => {
    if (!started) started = Date.now();
    if (ratio < 0.999 && last >= 0 && ratio - last < 0.05) return;
    last = ratio;
    void recordProcessingProgress(assetId, ratio, started);
  };
}

function setRunner(jobId: string, pid: number | null): void {
  void recordRunnerPid(jobId, pid);
}

async function storeVariant(
  sql: Sql,
  storage: StorageDriver,
  file: MediaFile,
  input: {
    name: string;
    recipeId: string;
    body: Uint8Array;
    mime: string;
    extension: string;
    width?: number;
    height?: number;
    durationMs?: number;
    onlyFailed?: boolean;
  },
): Promise<void> {
  const write = await claimVariantWrite(sql, {
    fileId: file.id,
    name: input.name,
    recipeId: input.recipeId,
    onlyFailed: input.onlyFailed,
  });
  if (!write) return;
  await writeContentAwareVariant(sql, storage, {
    file,
    presetName: input.recipeId,
    version: input.name,
    body: Buffer.from(input.body),
    mime: input.mime,
    extension: input.extension,
    width: input.width,
    height: input.height,
    durationMs: input.durationMs,
  });
}
