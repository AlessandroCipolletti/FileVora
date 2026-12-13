/**
 * HLS rendition ladder. Pure: no I/O, no config imports. Callers pass the
 * resolved values (see `config/load.ts` `hls` and `processing.videoMaxOutputHeight`).
 *
 * @experimental HLS output (ADR 0030).
 */
import { fail } from '../errors/error.js';
import { DEFAULT_HLS_BITRATES, DEFAULT_HLS_RENDITIONS } from './defaults.js';

export { DEFAULT_HLS_BITRATES, DEFAULT_HLS_RENDITIONS };

/** @experimental */
export type HlsAudioMode = 'shared' | 'muxed';
/** @experimental */
export type HlsSegmentFormat = 'fmp4' | 'ts';

/** Validated, resolved options for one encode. @experimental */
export interface HlsOptions {
  /** Short-side targets in pixels. */
  renditions: number[];
  /** Segment length in seconds, 2..10. */
  segmentSeconds: number;
  audio: HlsAudioMode;
  segmentFormat: HlsSegmentFormat;
  /** `"<shortSide>"` → bits per second. Config and operation overrides already merged. */
  bitrates: Record<string, number>;
}

/** One output rendition. @experimental */
export interface HlsRenditionPlan {
  /** `${short}p`, also the directory name in the package. */
  name: string;
  short: number;
  /** Even. */
  width: number;
  /** Even. */
  height: number;
  /** Target video bitrate in bits per second. */
  videoBitrate: number;
  /** 1.1 × videoBitrate. */
  maxrate: number;
  /** 2 × videoBitrate. */
  bufsize: number;
  /** H.264 level passed to `-level`, e.g. `'3.1'`. Never below 3.0. */
  level: string;
  /** RFC 6381 video codec string for High profile at `level`, e.g. `avc1.64001f`. */
  codecs: string;
}

/** @experimental */
export interface HlsLadderInput {
  width: number;
  height: number;
  rotation?: number;
  frameRate?: number;
  /** `processing.videoMaxOutputHeight`, applied to the short side. */
  maxOutputHeight: number;
}

const MIN_SHORT_SIDE = 16;
const FORMULA_MIN_BPS = 200_000;
const FORMULA_MAX_BPS = 20_000_000;
const REFERENCE_PIXELS = 1920 * 1080;
const REFERENCE_BPS = 5_000_000;

/** Display dimensions: width and height swap when the stream is rotated 90 or 270 degrees. */
export function displaySize(input: {
  width: number;
  height: number;
  rotation?: number;
}): { width: number; height: number } {
  const rotation = Math.abs(input.rotation ?? 0) % 360;
  return rotation === 90 || rotation === 270
    ? { width: input.height, height: input.width }
    : { width: input.width, height: input.height };
}

function tooSmall(): Error {
  return fail('HLS_UNSUPPORTED_SOURCE', {
    message: 'The video is too small for HLS.',
  });
}

function evenFloor(value: number): number {
  return Math.floor(value / 2) * 2;
}

/** Bitrate for a rendition: explicit table entry, built-in table, then a pixel-scaled formula. */
function bitrateFor(
  short: number,
  width: number,
  height: number,
  bitrates: Record<string, number>,
): number {
  const key = String(short);
  const configured = bitrates[key] ?? DEFAULT_HLS_BITRATES[key];
  if (configured !== undefined) return configured;
  const scaled = (REFERENCE_BPS * width * height) / REFERENCE_PIXELS;
  const clamped = Math.min(FORMULA_MAX_BPS, Math.max(FORMULA_MIN_BPS, scaled));
  return Math.round(clamped / 1000) * 1000;
}

/**
 * Renditions for a source. Labels are the short side (`720p` on a portrait
 * video is 720x1280). Never upscales, never exceeds `maxOutputHeight` on the
 * short side, and falls back to one rendition at the source size when every
 * requested rendition is too large.
 */
export function planLadder(
  input: HlsLadderInput,
  options: HlsOptions,
): HlsRenditionPlan[] {
  const display = displaySize(input);
  if (
    !Number.isFinite(display.width) ||
    !Number.isFinite(display.height) ||
    display.width <= 0 ||
    display.height <= 0
  ) {
    throw tooSmall();
  }
  const sourceShort = Math.min(display.width, display.height);
  const sourceLong = Math.max(display.width, display.height);
  if (sourceShort < MIN_SHORT_SIDE) throw tooSmall();
  const portrait = display.height > display.width;
  const cap = Math.min(sourceShort, input.maxOutputHeight);

  let shorts = [...new Set(options.renditions)]
    .filter((value) => Number.isInteger(value) && value > 0)
    .sort((a, b) => a - b)
    .filter((value) => value <= cap);
  if (shorts.length === 0) {
    const single = evenFloor(cap);
    if (single < MIN_SHORT_SIDE) throw tooSmall();
    shorts = [single];
  }

  const fps = targetFrameRate(input.frameRate).fps;
  const plans: HlsRenditionPlan[] = [];
  for (const short of shorts) {
    // libx264 with yuv420p needs even dimensions; labels keep the requested value.
    const shortSide = evenFloor(short);
    const long = Math.max(
      shortSide,
      Math.round((shortSide * sourceLong) / sourceShort / 2) * 2,
    );
    const width = portrait ? shortSide : long;
    const height = portrait ? long : shortSide;
    const videoBitrate = bitrateFor(short, width, height, options.bitrates);
    const maxrate = Math.round(videoBitrate * 1.1);
    const bufsize = videoBitrate * 2;
    const level = h264Level({ width, height, fps, maxrate, bufsize });
    // A frame no H.264 level can carry (extreme panoramas) is dropped like a
    // rendition above maxOutputHeight.
    if (!level) continue;
    plans.push({
      name: `${short}p`,
      short,
      width,
      height,
      videoBitrate,
      maxrate,
      bufsize,
      level: level.name,
      codecs: `avc1.6400${level.idc.toString(16).padStart(2, '0')}`,
    });
  }
  if (plans.length === 0) {
    throw fail('HLS_UNSUPPORTED_SOURCE', {
      message: 'The video frame is too large for H.264 HLS.',
    });
  }
  return plans;
}

/**
 * H.264 levels from 3.0 (the broadly compatible floor) to 5.2. `mbps` is
 * macroblocks per second, `fs` macroblocks per frame, `br` and `cpb` in
 * 1000 bit units before the High-profile factor of 1.25 (ITU-T H.264 Table A-1).
 */
const H264_LEVELS = [
  { name: '3.0', idc: 30, mbps: 40_500, fs: 1_620, br: 10_000, cpb: 10_000 },
  { name: '3.1', idc: 31, mbps: 108_000, fs: 3_600, br: 14_000, cpb: 14_000 },
  { name: '3.2', idc: 32, mbps: 216_000, fs: 5_120, br: 20_000, cpb: 20_000 },
  { name: '4.0', idc: 40, mbps: 245_760, fs: 8_192, br: 20_000, cpb: 25_000 },
  { name: '4.1', idc: 41, mbps: 245_760, fs: 8_192, br: 50_000, cpb: 62_500 },
  { name: '4.2', idc: 42, mbps: 522_240, fs: 8_704, br: 50_000, cpb: 62_500 },
  {
    name: '5.0',
    idc: 50,
    mbps: 589_824,
    fs: 22_080,
    br: 135_000,
    cpb: 135_000,
  },
  {
    name: '5.1',
    idc: 51,
    mbps: 983_040,
    fs: 36_864,
    br: 240_000,
    cpb: 240_000,
  },
  {
    name: '5.2',
    idc: 52,
    mbps: 2_073_600,
    fs: 36_864,
    br: 240_000,
    cpb: 240_000,
  },
] as const;

const HIGH_PROFILE_BIT_FACTOR = 1250;

/**
 * @experimental
 * Lowest H.264 High-profile level (at least 3.0) whose frame size, macroblock
 * rate, max bitrate and CPB size hold the rendition. Undefined above 5.2.
 */
export function h264Level(input: {
  width: number;
  height: number;
  fps: number;
  maxrate: number;
  bufsize: number;
}): { name: string; idc: number } | undefined {
  const widthMbs = Math.ceil(input.width / 16);
  const heightMbs = Math.ceil(input.height / 16);
  const frameMbs = widthMbs * heightMbs;
  const mbRate = frameMbs * Math.ceil(input.fps);
  for (const level of H264_LEVELS) {
    const maxSideMbs = Math.sqrt(level.fs * 8);
    if (
      frameMbs <= level.fs &&
      widthMbs <= maxSideMbs &&
      heightMbs <= maxSideMbs &&
      mbRate <= level.mbps &&
      input.maxrate <= level.br * HIGH_PROFILE_BIT_FACTOR &&
      input.bufsize <= level.cpb * HIGH_PROFILE_BIT_FACTOR
    ) {
      return { name: level.name, idc: level.idc };
    }
  }
  return undefined;
}

/**
 * Output frame rate. Keeps the source rate up to 60 fps. An unknown rate is
 * forced to 30 and a rate above 60 to 60 with an `fps` filter.
 */
export function targetFrameRate(fps?: number): {
  fps: number;
  filter?: string;
} {
  if (fps === undefined || !Number.isFinite(fps) || fps <= 0) {
    return { fps: 30, filter: 'fps=30' };
  }
  if (fps > 60) return { fps: 60, filter: 'fps=60' };
  return { fps };
}
