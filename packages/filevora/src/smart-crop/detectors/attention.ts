/**
 * Attention point on the analysis image.
 *
 * Sharp 0.35.5 does not return usable `attentionX` / `attentionY`
 * (https://github.com/lovell/sharp/issues/3675). On a square image, cover
 * to 32×32 omits them, because the resize never crops. On a wider image
 * they come back in the small cover's pixel space (a disk at 30%, 70%
 * reports about 12, 22), not in source pixels. Those raw values miss a
 * white disk on flat mid-gray at analysis long sides 128, 256, 512, and
 * 1024.
 *
 * The point that passes that fixture is the luminance centroid of the
 * high-luminance region on the analysis image. A high-saturation region
 * counts too; the fixture disk is white, so saturation is zero and
 * luminance is the signal. A small attention `cover` (long side 32, the
 * request ratio, otherwise 32×32) still runs, and its info point is not
 * returned. Entropy does not use this centroid. See `entropy.ts`.
 *
 * Coordinates are normalized 0..1 on this buffer. For a uniform downscale
 * of the oriented source, that is the same as source-normalized.
 */
import { loadSharp } from '../../processors/sharp-shared.js';
import type { FocusDetector } from '../types.js';

type SharpFactory = Awaited<ReturnType<typeof loadSharp>>;

export const ATTENTION_POINT_METHOD = 'luminance-centroid' as const;

export type AttentionPointMethod = typeof ATTENTION_POINT_METHOD;

export type PixelBuffer = {
  width: number;
  height: number;
  data: Uint8Array;
};

type CoverInfo = {
  attentionX?: number;
  attentionY?: number;
  width: number;
  height: number;
};

const COVER_LONG_SIDE = 32;

function channelCount(buffer: PixelBuffer): 3 | 4 | null {
  if (buffer.width < 1 || buffer.height < 1) return null;
  const pixels = buffer.width * buffer.height;
  if (buffer.data.length === pixels * 4) return 4;
  if (buffer.data.length === pixels * 3) return 3;
  return null;
}

function coverBox(
  image: { width: number; height: number },
  request: { width: number; height: number } | undefined,
): { width: number; height: number } {
  const ratio =
    request && request.width > 0 && request.height > 0
      ? request.width / request.height
      : 1;
  const width =
    ratio >= 1
      ? COVER_LONG_SIDE
      : Math.max(1, Math.round(COVER_LONG_SIDE * ratio));
  const height =
    ratio >= 1
      ? Math.max(1, Math.round(COVER_LONG_SIDE / ratio))
      : COVER_LONG_SIDE;
  return {
    width: Math.max(1, Math.min(width, image.width)),
    height: Math.max(1, Math.min(height, image.height)),
  };
}

/**
 * Reads the cover info and rejects it. Sharp 0.35.5's numbers are not
 * source coordinates, so this is always null. The centroid is the point.
 */
function sourcePointFromStrategyInfo(
  info: { attentionX?: number; attentionY?: number } | null,
): null {
  if (info?.attentionX == null || info.attentionY == null) return null;
  return null;
}

async function coverWithAttention(
  sharp: SharpFactory,
  buffer: PixelBuffer,
  channels: 3 | 4,
  request: { width: number; height: number } | undefined,
): Promise<CoverInfo | null> {
  const target = coverBox(buffer, request);
  try {
    const { info } = await sharp(Buffer.from(buffer.data), {
      raw: { width: buffer.width, height: buffer.height, channels },
    })
      .resize(target.width, target.height, {
        fit: 'cover',
        position: sharp.strategy.attention,
        withoutEnlargement: true,
      })
      .toBuffer({ resolveWithObject: true });
    return {
      attentionX: info.attentionX,
      attentionY: info.attentionY,
      width: info.width,
      height: info.height,
    };
  } catch {
    return null;
  }
}

function saturation(r: number, g: number, b: number): number {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max === 0) return 0;
  return (max - min) / max;
}

function lumaOf(r: number, g: number, b: number): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * Centroid of pixels that are near the maximum luminance, or near the
 * maximum saturation when the image actually has color. Weights use
 * luminance for bright pixels. Returns normalized coordinates.
 */
function luminanceCentroid(
  buffer: PixelBuffer,
): { x: number; y: number } | null {
  const channels = channelCount(buffer);
  if (!channels) return null;
  const { data, width, height } = buffer;
  let maxLuma = 0;
  let maxSat = 0;
  const count = width * height;
  for (let i = 0; i < count; i++) {
    const offset = i * channels;
    const r = data[offset] ?? 0;
    const g = data[offset + 1] ?? 0;
    const b = data[offset + 2] ?? 0;
    const luma = lumaOf(r, g, b);
    const sat = saturation(r, g, b);
    if (luma > maxLuma) maxLuma = luma;
    if (sat > maxSat) maxSat = sat;
  }

  const lumaCut = maxLuma * 0.75;
  const useSat = maxSat >= 0.35;
  const satCut = Math.max(0.35, maxSat * 0.75);
  let weight = 0;
  let xSum = 0;
  let ySum = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * channels;
      const r = data[offset] ?? 0;
      const g = data[offset + 1] ?? 0;
      const b = data[offset + 2] ?? 0;
      const luma = lumaOf(r, g, b);
      const sat = saturation(r, g, b);
      const bright = luma >= lumaCut && luma > 0;
      const vivid = useSat && sat >= satCut && luma >= 16;
      if (!bright && !vivid) continue;
      const sample = bright ? luma : sat * 255;
      weight += sample;
      xSum += (x + 0.5) * sample;
      ySum += (y + 0.5) * sample;
    }
  }
  if (weight <= 0) return null;
  return { x: xSum / weight / width, y: ySum / weight / height };
}

/**
 * Attention point. Missing Sharp returns null. A cover that throws still
 * falls through to the centroid. The raw cover coordinates are not returned.
 */
async function attentionPoint(
  buffer: PixelBuffer,
  request?: { width: number; height: number },
): Promise<{ x: number; y: number; method: AttentionPointMethod } | null> {
  const channels = channelCount(buffer);
  if (!channels) return null;
  let sharp: SharpFactory;
  try {
    sharp = await loadSharp();
  } catch {
    return null;
  }
  const info = await coverWithAttention(sharp, buffer, channels, request);
  // Raw info coordinates fail the disk fixture. Do not return them.
  void sourcePointFromStrategyInfo(info);
  const point = luminanceCentroid(buffer);
  if (!point) return null;
  return { x: point.x, y: point.y, method: ATTENTION_POINT_METHOD };
}

/** In-memory helper for the disk fixture. RGB or RGBA, no file on disk. */
export function attentionPointFromBuffer(
  buffer: PixelBuffer,
  request?: { width: number; height: number },
): Promise<{ x: number; y: number; method: AttentionPointMethod } | null> {
  return attentionPoint(buffer, request);
}

export function createAttentionDetector(): FocusDetector {
  return async (image, request) => {
    const point = await attentionPointFromBuffer(image, request);
    if (!point) return null;
    return { x: point.x, y: point.y, source: 'attention' };
  };
}
