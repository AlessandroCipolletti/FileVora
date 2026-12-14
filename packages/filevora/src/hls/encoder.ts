/**
 * One-pass HLS VOD encoder. Every FFmpeg argument is built here from validated
 * numbers and enums; nothing from a request is interpolated as free text.
 *
 * @experimental HLS output (ADR 0030).
 */
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fail } from '../errors/error.js';
import {
  isAudioOnlyProbe,
  type ProbeInfo,
  runFfmpeg,
} from '../processors/ffmpeg.js';
import {
  type HlsOptions,
  type HlsRenditionPlan,
  type HlsSegmentFormat,
  planLadder,
  targetFrameRate,
} from './ladder.js';
import {
  type HlsMasterAudio,
  parseMasterPlaylist,
  renderMasterPlaylist,
} from './playlist.js';

/** Internal encoder profile. The swap point for hardware encoders later; not public config. */
export interface HlsEncoderProfile {
  videoCodec: 'libx264';
  preset: 'veryfast';
  profile: 'high';
  pixFmt: 'yuv420p';
  audioCodec: 'aac';
  audioBitrate: 128_000;
  audioChannels: 2;
  audioSampleRate: 48_000;
}

export const DEFAULT_HLS_ENCODER: HlsEncoderProfile = {
  videoCodec: 'libx264',
  preset: 'veryfast',
  profile: 'high',
  pixFmt: 'yuv420p',
  audioCodec: 'aac',
  audioBitrate: 128_000,
  audioChannels: 2,
  audioSampleRate: 48_000,
};

export interface HlsEncodePlan {
  /** Full argv after the ffmpeg binary. */
  args: string[];
  renditions: HlsRenditionPlan[];
  hasAudio: boolean;
  audio: HlsOptions['audio'];
  segmentFormat: HlsSegmentFormat;
  frameRate: number;
  outDir: string;
}

/** RFC 6381 codec string of the AAC-LC audio the encoder writes. */
const AAC_LC_CODECS = 'mp4a.40.2';

/** Name of the shared audio rendition directory and of the master playlist FFmpeg writes. */
const HLS_AUDIO_RENDITION = 'audio';
const HLS_MASTER_PLAYLIST = 'master.m3u8';

function assertServerPath(value: string): void {
  // Paths are server-generated temp paths. `-` would read as an option and
  // `%` is a pattern character for the HLS muxer.
  if (!value || value.startsWith('-') || value.includes('%')) {
    throw fail('INVALID_RECIPE', {
      message: 'HLS paths must be server-generated file paths.',
    });
  }
}

function noVideo(): Error {
  return fail('HLS_UNSUPPORTED_SOURCE', {
    message: 'HLS output needs a video stream.',
  });
}

function assertOptions(options: HlsOptions): void {
  const seconds = options.segmentSeconds;
  if (!Number.isInteger(seconds) || seconds < 2 || seconds > 10) {
    throw fail('INVALID_RECIPE', {
      message: 'HLS segment length must be an integer from 2 to 10 seconds.',
    });
  }
  if (options.audio !== 'shared' && options.audio !== 'muxed') {
    throw fail('INVALID_RECIPE', {
      message: 'HLS audio must be shared or muxed.',
    });
  }
  if (options.segmentFormat !== 'fmp4' && options.segmentFormat !== 'ts') {
    throw fail('INVALID_RECIPE', {
      message: 'HLS segment format must be fmp4 or ts.',
    });
  }
}

function kbps(bps: number): string {
  return `${Math.round(bps / 1000)}k`;
}

/** Build the FFmpeg argument array for a complete HLS VOD package in `outDir`. */
export function buildHlsArgs(input: {
  source: string;
  outDir: string;
  probe: ProbeInfo;
  options: HlsOptions;
  maxOutputHeight: number;
  encoder?: HlsEncoderProfile;
}): HlsEncodePlan {
  const { probe, options } = input;
  const encoder = input.encoder ?? DEFAULT_HLS_ENCODER;
  assertServerPath(input.source);
  assertServerPath(input.outDir);
  assertOptions(options);
  if (isAudioOnlyProbe(probe) || !probe.width || !probe.height) {
    throw noVideo();
  }
  if (!(probe.durationMs > 0)) {
    throw fail('HLS_UNSUPPORTED_SOURCE', {
      message: 'The video has no duration.',
    });
  }

  const renditions = planLadder(
    {
      width: probe.width,
      height: probe.height,
      ...(probe.rotation !== undefined ? { rotation: probe.rotation } : {}),
      ...(probe.frameRate !== undefined ? { frameRate: probe.frameRate } : {}),
      maxOutputHeight: input.maxOutputHeight,
    },
    options,
  );
  const hasAudio = Boolean(probe.audioCodec);
  const rate = targetFrameRate(probe.frameRate);
  const seconds = options.segmentSeconds;
  const gop = String(Math.max(1, Math.round(rate.fps * seconds)));
  const count = renditions.length;

  const head = rate.filter ? `[0:v]${rate.filter}` : '[0:v]';
  const scales = renditions.map(
    (rendition, index) =>
      `scale=w=${rendition.width}:h=${rendition.height}:flags=bicubic,setsar=1[v${index}]`,
  );
  const filterComplex =
    count === 1
      ? `${head}${rate.filter ? ',' : ''}${scales[0]}`
      : [
          `${head}${rate.filter ? ',' : ''}split=${count}${renditions
            .map((_, index) => `[s${index}]`)
            .join('')}`,
          ...scales.map((scale, index) => `[s${index}]${scale}`),
        ].join(';');

  const maps: string[] = [];
  for (let index = 0; index < count; index += 1) {
    maps.push('-map', `[v${index}]`);
  }
  if (hasAudio) {
    const audioMaps = options.audio === 'muxed' ? count : 1;
    for (let index = 0; index < audioMaps; index += 1) {
      maps.push('-map', '0:a:0');
    }
  }

  const videoRates: string[] = [];
  renditions.forEach((rendition, index) => {
    videoRates.push(
      `-level:v:${index}`,
      rendition.level,
      `-b:v:${index}`,
      kbps(rendition.videoBitrate),
      `-maxrate:v:${index}`,
      kbps(rendition.maxrate),
      `-bufsize:v:${index}`,
      kbps(rendition.bufsize),
    );
  });

  const audioArgs = hasAudio
    ? [
        '-c:a',
        encoder.audioCodec,
        '-b:a',
        kbps(encoder.audioBitrate),
        '-ac',
        String(encoder.audioChannels),
        '-ar',
        String(encoder.audioSampleRate),
      ]
    : [];

  const segmentArgs =
    options.segmentFormat === 'fmp4'
      ? [
          '-hls_segment_type',
          'fmp4',
          '-hls_fmp4_init_filename',
          'init.mp4',
          '-hls_segment_filename',
          path.join(input.outDir, '%v', 'seg_%05d.m4s'),
        ]
      : [
          '-hls_segment_type',
          'mpegts',
          '-hls_segment_filename',
          path.join(input.outDir, '%v', 'seg_%05d.ts'),
        ];

  const streamMap = renditions.map((rendition, index) => {
    if (!hasAudio) return `v:${index},name:${rendition.name}`;
    if (options.audio === 'muxed') {
      return `v:${index},a:${index},name:${rendition.name}`;
    }
    return `v:${index},agroup:aud,name:${rendition.name}`;
  });
  if (hasAudio && options.audio === 'shared') {
    streamMap.push(`a:0,agroup:aud,name:${HLS_AUDIO_RENDITION},default:yes`);
  }

  const args = [
    '-hide_banner',
    '-nostdin',
    '-y',
    '-i',
    input.source,
    '-progress',
    'pipe:1',
    '-nostats',
    '-filter_complex',
    filterComplex,
    ...maps,
    // Source tags (title, GPS location, device) must not leak into public segments.
    '-map_metadata',
    '-1',
    '-map_chapters',
    '-1',
    '-c:v',
    encoder.videoCodec,
    '-profile:v',
    encoder.profile,
    '-pix_fmt',
    encoder.pixFmt,
    '-preset',
    encoder.preset,
    ...videoRates,
    ...(rate.filter ? ['-r', String(rate.fps)] : []),
    '-g',
    gop,
    '-keyint_min',
    gop,
    '-sc_threshold',
    '0',
    '-force_key_frames',
    `expr:gte(t,n_forced*${seconds})`,
    ...audioArgs,
    '-f',
    'hls',
    '-hls_time',
    String(seconds),
    '-hls_playlist_type',
    'vod',
    '-hls_flags',
    'independent_segments+temp_file',
    '-master_pl_name',
    HLS_MASTER_PLAYLIST,
    ...segmentArgs,
    '-var_stream_map',
    streamMap.join(' '),
    path.join(input.outDir, '%v', 'index.m3u8'),
  ];

  return {
    args,
    renditions,
    hasAudio,
    audio: options.audio,
    segmentFormat: options.segmentFormat,
    frameRate: rate.fps,
    outDir: input.outDir,
  };
}

/**
 * @experimental
 * The published master playlist for a finished encode: FFmpeg's measured
 * BANDWIDTH and AVERAGE-BANDWIDTH are kept; CODECS and RESOLUTION come from
 * the plan whenever FFmpeg left them out, so CODECS is always present.
 */
export function masterPlaylistFor(
  plan: HlsEncodePlan,
  ffmpegMaster: string,
): string {
  const parsed = parseMasterPlaylist(ffmpegMaster);
  const byUri = new Map(
    plan.renditions.map((rendition) => [
      `${rendition.name}/index.m3u8`,
      rendition,
    ]),
  );
  if (
    parsed.variants.length !== plan.renditions.length ||
    parsed.variants.some((variant) => !byUri.has(variant.uri))
  ) {
    throw fail('FFMPEG_FAILED', {
      message: 'FFmpeg did not write every HLS rendition.',
    });
  }
  const variants = parsed.variants.map((variant) => {
    const rendition = byUri.get(variant.uri) as HlsRenditionPlan;
    const codecs =
      variant.codecs ??
      (plan.hasAudio
        ? `${rendition.codecs},${AAC_LC_CODECS}`
        : rendition.codecs);
    const resolution =
      variant.resolution.width > 0 && variant.resolution.height > 0
        ? variant.resolution
        : { width: rendition.width, height: rendition.height };
    return { ...variant, codecs, resolution };
  });
  let audio: HlsMasterAudio | undefined;
  if (plan.hasAudio && plan.audio === 'shared') {
    audio = parsed.audio ?? {
      groupId: 'aud',
      uri: `${HLS_AUDIO_RENDITION}/index.m3u8`,
      channels: String(DEFAULT_HLS_ENCODER.audioChannels),
    };
  }
  return renderMasterPlaylist({
    variants,
    ...(audio ? { audio } : {}),
    frameRate: plan.frameRate,
    segmentFormat: plan.segmentFormat,
  });
}

/** Create `outDir` and run FFmpeg once. Resolves with the plan that produced the package. */
export async function encodeHls(input: {
  ffmpeg: string;
  source: string;
  outDir: string;
  probe: ProbeInfo;
  options: HlsOptions;
  maxOutputHeight: number;
  timeoutMs: number;
  signal?: AbortSignal;
  onPid?: (pid: number) => void;
  onProgress?: (ratio: number) => void;
}): Promise<HlsEncodePlan> {
  const plan = buildHlsArgs(input);
  if (input.signal?.aborted) throw fail('CANCELLED');
  await mkdir(input.outDir, { recursive: true });
  await runFfmpeg(input.ffmpeg, plan.args, {
    timeoutMs: input.timeoutMs,
    durationMs: input.probe.durationMs,
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.onPid ? { onPid: input.onPid } : {}),
    ...(input.onProgress ? { onProgress: input.onProgress } : {}),
    operation: 'hls',
  });
  return plan;
}
