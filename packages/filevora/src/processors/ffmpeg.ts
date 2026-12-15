import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fail } from '../errors/error.js';
import { assertHlsOptions, type VideoHlsOptions } from '../hls/options.js';
import { putReplacingSharedKey } from '../server/content-ref.js';
import { claimVariantWrite } from './variant-slot.js';
import { assetObjectKey, createId, nowIso, sha256 } from '../ids.js';
import type { Sql } from '../metadata/sqlite.js';
import {
  recordProcessingProgress,
  recordRunnerPid,
} from '../queue/processing-queue.js';
import { redactString } from '../redact.js';
import { materialize } from '../storage/stage.js';
import { traceStep } from '../telemetry/index.js';
import type { StorageDriver } from '../types/index.js';

/** Use FFmpeg libwebp only when that encoder is listed. Otherwise Sharp encodes the poster. */
export function selectPosterEncoder(encoderList: string): 'libwebp' | 'sharp' {
  return /(^|\s)libwebp(\s|$)/m.test(encoderList) ? 'libwebp' : 'sharp';
}

/** stdout and stderr of `ffmpeg -encoders`, or an empty string when the binary is missing. */
export function probeFfmpegEncoders(ffmpeg = 'ffmpeg'): string {
  const result = spawnSync(ffmpeg, ['-hide_banner', '-encoders'], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  if (result.error) return '';
  return `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
}

/** Oldest FFmpeg release whose hls muxer has every option the HLS encoder uses (`name:` in var_stream_map). */
export const HLS_MIN_FFMPEG_VERSION = { major: 4, minor: 2 } as const;

/**
 * libavformat of FFmpeg 4.2 (58.29.100). Used when the release number cannot
 * be read (git snapshots `N-…`, dated or custom `--extra-version` builds).
 */
const HLS_MIN_LIBAVFORMAT = { major: 58, minor: 29 } as const;

function atLeast(
  found: { major: number; minor: number },
  minimum: { major: number; minor: number },
): boolean {
  return (
    found.major > minimum.major ||
    (found.major === minimum.major && found.minor >= minimum.minor)
  );
}

/**
 * Read the FFmpeg release from `ffmpeg -version`. Handles distro and static
 * suffixes (`6.1.1-3ubuntu5`, `7.0.2-static`, `7.1-full_build-www.gyan.dev`),
 * `n7.0` tags, and falls back to the libavformat version for snapshots.
 */
function parseFfmpegVersion(versionText: string): {
  version: string | null;
  versionOk: boolean;
} {
  const release = /ffmpeg version n?(\d+)\.(\d+)/i.exec(versionText);
  if (release) {
    const found = { major: Number(release[1]), minor: Number(release[2]) };
    return {
      version: `${found.major}.${found.minor}`,
      versionOk: atLeast(found, HLS_MIN_FFMPEG_VERSION),
    };
  }
  const lavf = /^\s*libavformat\s+(\d+)\.\s*(\d+)\./m.exec(versionText);
  if (lavf) {
    const found = { major: Number(lavf[1]), minor: Number(lavf[2]) };
    return {
      version: null,
      versionOk: atLeast(found, HLS_MIN_LIBAVFORMAT),
    };
  }
  return { version: null, versionOk: true };
}

/** @experimental What the FFmpeg binary offers for HLS output (ADR 0030). */
export interface FfmpegHlsSupport {
  hlsMuxer: boolean;
  fmp4: boolean;
  libx264: boolean;
  aac: boolean;
  /** Release `major.minor` from `ffmpeg -version`, or null for git snapshots and unknown builds. */
  version: string | null;
  /**
   * False only when the release (or, without one, the libavformat version) is
   * known and older than {@link HLS_MIN_FFMPEG_VERSION}.
   */
  versionOk: boolean;
}

function runQuiet(command: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, {
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      resolve('');
      return;
    }
    let text = '';
    const limit = 1024 * 1024;
    const append = (chunk: Buffer) => {
      if (text.length < limit) text += chunk.toString('utf8');
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
    timer.unref?.();
    child.on('error', () => {
      clearTimeout(timer);
      resolve('');
    });
    child.on('close', () => {
      clearTimeout(timer);
      resolve(text);
    });
  });
}

/**
 * Probe the FFmpeg binary for HLS output: the `hls` muxer, its fMP4 segment
 * type, libx264, and the native aac encoder. Never throws; a missing binary
 * reports everything false. Pass `encoderList` (from {@link probeFfmpegEncoders})
 * to skip a second `-encoders` run.
 */
export async function probeFfmpegHlsSupport(
  ffmpeg = 'ffmpeg',
  encoderList?: string,
): Promise<FfmpegHlsSupport> {
  const [muxers, hlsHelp, versionText, encoders] = await Promise.all([
    runQuiet(ffmpeg, ['-hide_banner', '-muxers']),
    runQuiet(ffmpeg, ['-hide_banner', '-h', 'muxer=hls']),
    runQuiet(ffmpeg, ['-version']),
    encoderList === undefined
      ? runQuiet(ffmpeg, ['-hide_banner', '-encoders'])
      : Promise.resolve(encoderList),
  ]);
  const hlsMuxer = /^\s*[A-Za-z.]*E[A-Za-z.]*\s+(?:\S+,)?hls(?:,\S+)?\s/m.test(
    muxers,
  );
  const fmp4 = /hls_segment_type/.test(hlsHelp) && /^\s*fmp4\b/m.test(hlsHelp);
  const libx264 = /^\s*V\S*\s+libx264\s/m.test(encoders);
  const aac = /^\s*A\S*\s+aac\s/m.test(encoders);
  return { hlsMuxer, fmp4, libx264, aac, ...parseFfmpegVersion(versionText) };
}

interface ProbeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  duration?: string;
  sample_rate?: string;
  channels?: number;
  bit_rate?: string;
  pix_fmt?: string;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  side_data_list?: Array<{ rotation?: number }>;
  tags?: { rotate?: string };
}

export interface ProbeInfo {
  durationMs: number;
  width?: number;
  height?: number;
  videoCodec?: string;
  audioCodec?: string;
  sampleRate?: number;
  channels?: number;
  bitRate?: number;
  hasAlpha?: boolean;
  /** Frames per second of the first video stream, when ffprobe reports one. */
  frameRate?: number;
  /** Display rotation of the first video stream: 90, 180, or 270. Absent when 0. */
  rotation?: number;
}

/** `"30000/1001"` → 29.97. Undefined for `0/0`, empty, or non-positive rates. */
function parseFrameRate(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const [num, den = '1'] = value.split('/');
  const rate = Number(num) / Number(den);
  return Number.isFinite(rate) && rate > 0 ? rate : undefined;
}

/** Display-matrix rotation (side data) or the legacy `rotate` tag, normalised to 0/90/180/270. */
function streamRotation(stream: ProbeStream | undefined): number {
  if (!stream) return 0;
  const side = stream.side_data_list?.find(
    (entry) => typeof entry.rotation === 'number',
  )?.rotation;
  const raw = side ?? Number(stream.tags?.rotate);
  if (!Number.isFinite(raw)) return 0;
  const quarter = Math.round(Math.abs(raw) / 90) * 90;
  const normalised = quarter % 360;
  return normalised === 90 || normalised === 180 || normalised === 270
    ? normalised
    : 0;
}

export interface MediaTransform {
  /**
   * `video.hls` (@experimental) is validated here but not run by the recipe
   * executor: use the `video-hls` preset or the `video.hls` transform.
   */
  kind: 'video.trim' | 'video.transcode' | 'audio.transcode' | 'video.hls';
  startSeconds?: number;
  endSeconds?: number;
  maxHeight?: number;
  codec?: 'aac' | 'mp3' | 'opus';
  /** @experimental Options of a `video.hls` entry. */
  hls?: VideoHlsOptions;
}

interface MediaFile {
  id: string;
  tenant_id: string;
  detected_mime: string | null;
  original_object_key: string | null;
}

/**
 * `out_time_ms` from FFmpeg progress is microseconds. Returns 0..1 when duration is known.
 */
export function progressRatio(
  line: string,
  durationMs: number,
): number | undefined {
  const match = /out_time_(?:us|ms)=(\d+)/.exec(line);
  const raw = match?.[1];
  if (!raw || durationMs <= 0) return undefined;
  return Math.max(0, Math.min(1, Number(raw) / 1000 / durationMs));
}

export function assertRecipe(transforms: MediaTransform[]): void {
  for (const transform of transforms) {
    if (transform.kind === 'video.trim') {
      if (
        !Number.isFinite(transform.startSeconds) ||
        !Number.isFinite(transform.endSeconds)
      ) {
        throw fail('INVALID_RECIPE', {
          message: 'Trim times must be finite numbers.',
        });
      }
      if (
        (transform.startSeconds ?? 0) < 0 ||
        (transform.endSeconds ?? 0) <= (transform.startSeconds ?? 0)
      ) {
        throw fail('INVALID_RECIPE', {
          message: 'Trim end must be after the start.',
        });
      }
    } else if (transform.kind === 'video.transcode') {
      if (
        !Number.isInteger(transform.maxHeight) ||
        (transform.maxHeight ?? 0) < 16 ||
        (transform.maxHeight ?? 0) > 1080
      ) {
        throw fail('INVALID_RECIPE', {
          message: 'Transcode height must be an integer from 16 to 1080.',
        });
      }
    } else if (transform.kind === 'audio.transcode') {
      if (
        transform.codec !== 'aac' &&
        transform.codec !== 'mp3' &&
        transform.codec !== 'opus'
      ) {
        throw fail('INVALID_RECIPE', {
          message: 'Audio codec must be aac, mp3, or opus.',
        });
      }
    } else if (transform.kind === 'video.hls') {
      assertHlsOptions(transform.hls);
    } else {
      throw fail('INVALID_RECIPE', {
        message: 'The processing recipe is not allowed.',
      });
    }
  }
}

export function probeMedia(
  ffprobe: string,
  file: string,
  timeoutMs: number,
): Promise<ProbeInfo> {
  return traceStep('probe', 'filevora.processing.probe', {}, () =>
    probeMediaFile(ffprobe, file, timeoutMs),
  );
}

async function probeMediaFile(
  ffprobe: string,
  file: string,
  timeoutMs: number,
): Promise<ProbeInfo> {
  const stdout = await runCapture(
    ffprobe,
    [
      '-v',
      'error',
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      file,
    ],
    timeoutMs,
  );
  const parsed = JSON.parse(stdout) as {
    format?: { duration?: string; bit_rate?: string };
    streams?: ProbeStream[];
  };
  const streams = parsed.streams ?? [];
  const video = streams.find((stream) => stream.codec_type === 'video');
  const audio = streams.find((stream) => stream.codec_type === 'audio');
  const durationSec = Number(
    parsed.format?.duration ?? video?.duration ?? audio?.duration ?? 0,
  );
  const frameRate =
    parseFrameRate(video?.avg_frame_rate) ??
    parseFrameRate(video?.r_frame_rate);
  const rotation = streamRotation(video);
  return {
    durationMs: Number.isFinite(durationSec)
      ? Math.round(durationSec * 1000)
      : 0,
    ...(video?.width ? { width: video.width } : {}),
    ...(video?.height ? { height: video.height } : {}),
    ...(video?.codec_name ? { videoCodec: video.codec_name } : {}),
    ...(audio?.codec_name ? { audioCodec: audio.codec_name } : {}),
    ...(Number(audio?.sample_rate) > 0
      ? { sampleRate: Number(audio?.sample_rate) }
      : {}),
    ...(audio?.channels ? { channels: audio.channels } : {}),
    ...(Number(audio?.bit_rate ?? parsed.format?.bit_rate) > 0
      ? { bitRate: Number(audio?.bit_rate ?? parsed.format?.bit_rate) }
      : {}),
    ...(video?.pix_fmt?.includes('yuva') || video?.pix_fmt?.includes('rgba')
      ? { hasAlpha: true }
      : {}),
    ...(frameRate !== undefined ? { frameRate } : {}),
    ...(rotation !== 0 ? { rotation } : {}),
  };
}

/**
 * Audio-only container, including a video stream with no picture
 * (Chrome microphone WebM). A real picture is width and height above zero.
 */
export function isAudioOnlyProbe(probe: ProbeInfo): boolean {
  const hasPicture = (probe.width ?? 0) > 0 && (probe.height ?? 0) > 0;
  return !hasPicture && Boolean(probe.audioCodec);
}

/**
 * What an FFmpeg run produces (`filevora.ffmpeg.operation`). Kept as a local
 * literal type so this module's declarations never reference the telemetry
 * module.
 */
export type FfmpegOperation =
  | 'transcode'
  | 'audio'
  | 'poster'
  | 'thumbnails'
  | 'sprite'
  | 'frames'
  | 'waveform'
  | 'hls'
  | 'recipe'
  | 'transform'
  | 'other';

export function runFfmpeg(
  ffmpeg: string,
  args: string[],
  options: {
    timeoutMs: number;
    signal?: AbortSignal;
    durationMs?: number;
    onPid?: (pid: number) => void;
    onProgress?: (ratio: number) => void;
    /** Telemetry only (ADR 0037). Arguments, paths, and stderr are never recorded. */
    operation?: FfmpegOperation;
  },
): Promise<void> {
  return traceStep(
    'ffmpeg',
    'filevora.processing.ffmpeg',
    () => ({ 'filevora.ffmpeg.operation': options.operation ?? 'other' }),
    () => spawnFfmpeg(ffmpeg, args, options),
  );
}

async function spawnFfmpeg(
  ffmpeg: string,
  args: string[],
  options: {
    timeoutMs: number;
    signal?: AbortSignal;
    durationMs?: number;
    onPid?: (pid: number) => void;
    onProgress?: (ratio: number) => void;
  },
): Promise<void> {
  for (const arg of args) {
    if (typeof arg !== 'string' || arg.includes('\0'))
      throw fail('INVALID_RECIPE');
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn(ffmpeg, args, {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (child.pid) options.onPid?.(child.pid);
    let stderr = '';
    let stdout = '';
    let settled = false;
    const stop = (error?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      stop(fail('PROCESSING_TIMEOUT'));
    }, options.timeoutMs);
    options.signal?.addEventListener('abort', () => {
      child.kill('SIGKILL');
    });
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      const lines = stdout.split('\n');
      stdout = lines.pop() ?? '';
      for (const line of lines) {
        const ratio = progressRatio(line, options.durationMs ?? 0);
        if (ratio !== undefined) options.onProgress?.(ratio);
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString()}`.slice(-2000);
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (error.code === 'ENOENT') reject(fail('FFMPEG_NOT_FOUND'));
      else
        reject(fail('FFMPEG_FAILED', { message: redactString(error.message) }));
    });
    child.on('close', (code) => {
      if (options.signal?.aborted) stop(fail('CANCELLED'));
      else if (code === 0) stop();
      else
        stop(
          fail('FFMPEG_FAILED', {
            message: redactString(
              stderr || `FFmpeg exited ${code ?? 'unknown'}.`,
            ),
          }),
        );
    });
  });
}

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
  const id = createId('variant');
  const key = await putReplacingSharedKey(sql, storage, {
    tenantId: file.tenant_id,
    fileId: file.id,
    key: assetObjectKey(file.tenant_id, file.id, input.name, input.extension),
    body: input.body,
    contentType: input.mime,
    extension: input.extension,
  });
  await sql.run(
    `INSERT INTO variants (
      id, file_id, name, recipe_id, recipe_version, storage_key, mime, bytes, width, height, duration_ms, checksum, status, created_at
    ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, 'ready', ?)`,
    [
      id,
      file.id,
      input.name,
      input.recipeId,
      key,
      input.mime,
      input.body.byteLength,
      input.width ?? null,
      input.height ?? null,
      input.durationMs ?? null,
      sha256(input.body),
      nowIso(),
    ],
  );
}

async function runCapture(
  binary: string,
  args: string[],
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(fail('PROCESSING_TIMEOUT'));
    }, timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString()}`.slice(-1000);
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (error.code === 'ENOENT') reject(fail('FFMPEG_NOT_FOUND'));
      else
        reject(fail('FFMPEG_FAILED', { message: redactString(error.message) }));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else
        reject(
          fail('FFMPEG_FAILED', {
            message: redactString(
              stderr || `Probe exited ${code ?? 'unknown'}.`,
            ),
          }),
        );
    });
  });
}
