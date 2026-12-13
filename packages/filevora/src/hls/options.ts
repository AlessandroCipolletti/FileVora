/**
 * Options of the `video.hls` operation: validation without Zod (the worker
 * re-checks job payloads read from the database right before building FFmpeg
 * arguments) and resolution against the `hls` config section.
 *
 * The bounds match `videoHls` in `transform/schema.ts` and the `hls` config
 * schema. Keep the three in step.
 *
 * @experimental HLS output (ADR 0030).
 */
import { fail } from '../errors/error.js';
import {
  DEFAULT_HLS_BITRATES,
  DEFAULT_HLS_RENDITIONS,
  DEFAULT_HLS_SEGMENT_SECONDS,
} from './defaults.js';
import type { HlsOptions } from './ladder.js';

/** Per-operation HLS options. Every field is optional. @experimental */
export interface VideoHlsOptions {
  renditions?: number[];
  segmentSeconds?: number;
  audio?: 'shared' | 'muxed';
  segmentFormat?: 'fmp4' | 'ts';
  bitrates?: Record<string, number>;
}

/** The parts of `ResolvedConfig['hls']` that shape an encode. */
export interface HlsConfigDefaults {
  defaultRenditions: readonly number[];
  segmentSeconds: number;
  bitrates: Readonly<Record<string, number>>;
}

export const HLS_RENDITION_MIN = 144;
export const HLS_RENDITION_MAX = 2160;
export const HLS_MAX_RENDITIONS = 6;
export const HLS_SEGMENT_SECONDS_MIN = 2;
export const HLS_SEGMENT_SECONDS_MAX = 10;
export const HLS_BITRATE_MIN = 100_000;
export const HLS_BITRATE_MAX = 50_000_000;
export const HLS_BITRATE_KEY_RE = /^\d{3,4}$/;

const KEYS = new Set([
  'op',
  'renditions',
  'segmentSeconds',
  'audio',
  'segmentFormat',
  'bitrates',
]);

function invalid(message: string): Error {
  return fail('INVALID_RECIPE', { message });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function integerIn(value: unknown, min: number, max: number): boolean {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= min &&
    value <= max
  );
}

/**
 * Validate a `video.hls` operation (or its options without `op`). Unknown keys
 * are refused. Throws `INVALID_RECIPE`; the public transform surface rejects
 * the same values earlier with `TRANSFORM_REJECTED`.
 */
export function assertHlsOptions(input: unknown): VideoHlsOptions {
  if (input === undefined) return {};
  if (!isRecord(input)) throw invalid('HLS options must be an object.');
  for (const key of Object.keys(input)) {
    if (!KEYS.has(key)) throw invalid(`HLS option ${key} is not allowed.`);
  }
  if (input.op !== undefined && input.op !== 'video.hls') {
    throw invalid('HLS options belong to the video.hls operation.');
  }
  const out: VideoHlsOptions = {};
  if (input.renditions !== undefined) {
    const renditions = input.renditions;
    if (
      !Array.isArray(renditions) ||
      renditions.length < 1 ||
      renditions.length > HLS_MAX_RENDITIONS ||
      !renditions.every(
        (value) =>
          integerIn(value, HLS_RENDITION_MIN, HLS_RENDITION_MAX) &&
          (value as number) % 2 === 0,
      )
    ) {
      throw invalid(
        `HLS renditions must be 1 to ${HLS_MAX_RENDITIONS} even integers from ${HLS_RENDITION_MIN} to ${HLS_RENDITION_MAX}.`,
      );
    }
    out.renditions = [...(renditions as number[])];
  }
  if (input.segmentSeconds !== undefined) {
    if (
      !integerIn(
        input.segmentSeconds,
        HLS_SEGMENT_SECONDS_MIN,
        HLS_SEGMENT_SECONDS_MAX,
      )
    ) {
      throw invalid(
        'HLS segment length must be an integer from 2 to 10 seconds.',
      );
    }
    out.segmentSeconds = input.segmentSeconds as number;
  }
  if (input.audio !== undefined) {
    if (input.audio !== 'shared' && input.audio !== 'muxed') {
      throw invalid('HLS audio must be shared or muxed.');
    }
    out.audio = input.audio;
  }
  if (input.segmentFormat !== undefined) {
    if (input.segmentFormat !== 'fmp4' && input.segmentFormat !== 'ts') {
      throw invalid('HLS segment format must be fmp4 or ts.');
    }
    out.segmentFormat = input.segmentFormat;
  }
  if (input.bitrates !== undefined) {
    if (!isRecord(input.bitrates)) {
      throw invalid('HLS bitrates must be an object of height to bps.');
    }
    const bitrates: Record<string, number> = {};
    for (const [key, value] of Object.entries(input.bitrates)) {
      if (
        !HLS_BITRATE_KEY_RE.test(key) ||
        !integerIn(value, HLS_BITRATE_MIN, HLS_BITRATE_MAX)
      ) {
        throw invalid(
          `HLS bitrates must map a height to an integer from ${HLS_BITRATE_MIN} to ${HLS_BITRATE_MAX} bps.`,
        );
      }
      bitrates[key] = value as number;
    }
    out.bitrates = bitrates;
  }
  return out;
}

/**
 * Resolve one encode: operation values over config over built-in defaults.
 * `bitrates` merge (operation keys win); `audio` defaults to `shared`,
 * `segmentFormat` to `fmp4`. Renditions are sorted ascending and deduplicated.
 */
export function resolveHlsOptions(
  op: VideoHlsOptions | undefined,
  config?: HlsConfigDefaults,
): HlsOptions {
  const checked = assertHlsOptions(op);
  const renditions = [
    ...new Set(
      checked.renditions ?? config?.defaultRenditions ?? DEFAULT_HLS_RENDITIONS,
    ),
  ].sort((left, right) => left - right);
  return {
    renditions,
    segmentSeconds:
      checked.segmentSeconds ??
      config?.segmentSeconds ??
      DEFAULT_HLS_SEGMENT_SECONDS,
    audio: checked.audio ?? 'shared',
    segmentFormat: checked.segmentFormat ?? 'fmp4',
    bitrates: {
      ...(config?.bitrates ?? DEFAULT_HLS_BITRATES),
      ...(checked.bitrates ?? {}),
    },
  };
}
