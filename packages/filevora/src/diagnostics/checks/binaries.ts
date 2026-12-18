import { spawnSync } from 'node:child_process';
import type { ResolvedConfig } from '../../config/load.js';
import {
  HLS_MIN_FFMPEG_VERSION,
  probeFfmpegHlsSupport,
} from '../../processors/ffmpeg.js';
import { described, type DoctorCheck } from '../check.js';

export function binaryCheck(
  id: string,
  command: string,
  args: string[],
  code: string,
  fix: string,
): DoctorCheck {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    timeout: 10_000,
  });
  const found = result.status === 0;
  return described({
    id,
    status: found ? 'pass' : 'fail',
    required: false,
    message: found
      ? (result.stdout.split('\n')[0] ?? `${command} found`)
      : `${command} was not found.`,
    code: found ? 'OK' : code,
    explanation: found
      ? `${command} answered ${args.join(' ')}.`
      : `${command} is required for media jobs.`,
    fix: found ? 'No change is required.' : fix,
  });
}

/**
 * Experimental HLS output stores its package details in
 * `filevora_asset_versions.metadata_json` (added in 1.4.0). With
 * `FILEVORA_AUTO_MIGRATE=false` the column is missing until `filevora migrate`
 * runs: everything else works, HLS publishes fail with `INVALID_CONFIG`.
 */
export function hlsSchemaCheck(present: boolean): DoctorCheck {
  return described({
    id: 'hls-schema',
    status: present ? 'pass' : 'warn',
    required: false,
    message: present
      ? 'filevora_asset_versions.metadata_json exists (needed by experimental HLS output).'
      : 'filevora_asset_versions.metadata_json is missing: the 1.4.0 migration has not run.',
    code: present ? 'OK' : 'DOCTOR_HLS_SCHEMA',
    explanation: present
      ? 'The database has the 1.4.0 schema.'
      : 'With FILEVORA_AUTO_MIGRATE=false the 1.4.0 column is added only by `filevora migrate`. Uploads, reads, and delivery keep working; HLS publishes fail with INVALID_CONFIG until the migration runs.',
    fix: present
      ? 'No change is required.'
      : 'Run npx filevora migrate (it migrates even with FILEVORA_AUTO_MIGRATE=false).',
  });
}

export function hlsFfmpegCheck(
  support: Awaited<ReturnType<typeof probeFfmpegHlsSupport>>,
): DoctorCheck {
  const minimum = `${HLS_MIN_FFMPEG_VERSION.major}.${HLS_MIN_FFMPEG_VERSION.minor}`;
  const missing: string[] = [];
  if (!support.hlsMuxer) missing.push('the hls muxer');
  if (!support.fmp4) missing.push('fMP4 HLS segments (hls_segment_type fmp4)');
  if (!support.libx264) missing.push('the libx264 encoder');
  if (!support.aac) missing.push('the native aac encoder');
  if (!support.versionOk) {
    missing.push(
      `FFmpeg ${minimum} or newer (found ${support.version ?? 'an older libavformat'})`,
    );
  }
  const ok = missing.length === 0;
  return described({
    id: 'ffmpeg-hls',
    status: ok ? 'pass' : 'warn',
    required: false,
    message: ok
      ? `FFmpeg${support.version ? ` ${support.version}` : ''} supports HLS output (hls muxer with fMP4, libx264, aac).`
      : `FFmpeg cannot encode HLS output (experimental). Missing: ${missing.join(', ')}.`,
    code: ok ? 'OK' : 'DOCTOR_FFMPEG_HLS',
    explanation:
      'HLS output (experimental) needs the hls muxer with fMP4 segments, libx264, and the native aac encoder. The MP4 video presets need libx264 and aac too; image, PDF, and audio presets need none of them.',
    fix: ok
      ? 'No change is required.'
      : `Install an FFmpeg build with libx264 (for example the distro ffmpeg package or a static GPL build). FFmpeg ${minimum} or newer is required; 6.1 or newer is recommended.`,
  });
}

/**
 * Encode seconds per second of video for an HLS ladder, as a rough planning
 * figure: one second per second of 1080p-equivalent pixels (libx264
 * `veryfast` on a small worker with about two cores), summed over the
 * renditions that survive `processing.videoMaxOutputHeight`, never below 0.5
 * (decoding and scaling the source). Rungs are short sides at 16:9.
 */
function hlsEncodeFactor(
  renditions: readonly number[],
  maxOutputHeight: number,
): number {
  const kept = renditions.filter((short) => short <= maxOutputHeight);
  const rungs = kept.length > 0 ? kept : [maxOutputHeight];
  const pixels = rungs.reduce((sum, short) => sum + short * short, 0);
  return Math.max(0.5, pixels / (1080 * 1080));
}

export function hlsLimitsCheck(config: ResolvedConfig): DoctorCheck {
  const duration = config.processing.videoMaxDurationSeconds;
  const timeout = config.queue.timeoutSeconds;
  const maxHeight = config.processing.videoMaxOutputHeight;
  const kept = config.hls.defaultRenditions.filter(
    (short) => short <= maxHeight,
  );
  const ladder = (kept.length > 0 ? kept : [maxHeight])
    .map((short) => `${short}p`)
    .join('/');
  const factor = hlsEncodeFactor(config.hls.defaultRenditions, maxHeight);
  const estimate = Math.ceil(duration * factor);
  const tooLow = estimate > timeout;
  return described({
    id: 'hls-limits',
    status: tooLow ? 'warn' : 'pass',
    required: false,
    message: tooLow
      ? `An HLS encode of a ${duration}s video (FILEVORA_VIDEO_MAX_DURATION_SECONDS) with the ${ladder} ladder can take about ${estimate}s on a small worker, longer than FILEVORA_JOB_TIMEOUT_SECONDS (${timeout}). Long HLS encodes can time out.`
      : `The job timeout (${timeout}s) covers an estimated ${estimate}s HLS encode of a ${duration}s video with the ${ladder} ladder.`,
    code: tooLow ? 'DOCTOR_HLS_LIMITS' : 'OK',
    explanation: `HLS output (experimental) encodes every rendition in one FFmpeg run under FILEVORA_JOB_TIMEOUT_SECONDS. The estimate assumes about one second of encoding per second of 1080p-equivalent video (libx264 veryfast on a two-core worker), summed over the ladder: ${factor.toFixed(2)}x the duration for ${ladder}. Faster machines finish sooner; busy or slower ones take longer. A video as long as FILEVORA_VIDEO_MAX_DURATION_SECONDS is the worst case. Measured encode times: docs/benchmarks/hls.md.`,
    fix: tooLow
      ? `Raise FILEVORA_JOB_TIMEOUT_SECONDS to at least ${estimate} (more for slow or shared workers), lower FILEVORA_VIDEO_MAX_DURATION_SECONDS, or use fewer or smaller FILEVORA_HLS_RENDITIONS.`
      : 'No change is required.',
  });
}
