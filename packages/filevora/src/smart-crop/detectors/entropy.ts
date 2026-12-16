/**
 * Entropy point on the analysis image.
 *
 * Sharp's entropy crop is not used. Libvips entropy leaves `attention_x`
 * and `attention_y` at 0. The crop origin shows up as `cropOffsetLeft` /
 * `cropOffsetTop` only after `fit: 'cover'`, which resizes first and then
 * slides along the one axis that still overflows. On a raw buffer Sharp
 * does not scale that offset back to the source (sharp#3675). A square
 * cover does not crop, so the fields are omitted. That position cannot be
 * mapped into source coordinates. Ignoring it and reusing the attention
 * centroid would make the two detectors identical.
 *
 * The point is the center of the highest-entropy window on this buffer.
 * Each window scores the average Shannon entropy of the red, green, and
 * blue histograms (256 bins, alpha ignored). The window side is one eighth
 * of the short side, at least 8 pixels, and never larger than the image.
 * Windows step by a quarter of that side, and the last step sits flush
 * with the far edge. Equal scores keep the earlier window, top to bottom
 * then left to right. Every window at zero entropy returns null.
 *
 * Coordinates are normalized 0..1 on this buffer. For a uniform downscale
 * of the oriented source, that is the same as source-normalized. The
 * requested box size is not part of the score.
 *
 * Missing Sharp returns null, same as attention. This path does not call
 * `sharp.strategy.entropy`.
 */
import { loadSharp } from '../../processors/sharp-shared.js';
import type { FocusDetector } from '../types.js';

export const ENTROPY_POINT_METHOD = 'windowed-histogram' as const;

type EntropyPointMethod = typeof ENTROPY_POINT_METHOD;

type PixelBuffer = {
  width: number;
  height: number;
  data: Uint8Array;
};

function channelCount(buffer: PixelBuffer): 3 | 4 | null {
  if (buffer.width < 1 || buffer.height < 1) return null;
  const pixels = buffer.width * buffer.height;
  if (buffer.data.length === pixels * 4) return 4;
  if (buffer.data.length === pixels * 3) return 3;
  return null;
}

/** One eighth of the short side, at least 8, and never larger than the image. */
function windowSide(width: number, height: number): number {
  const eighth = Math.round(Math.min(width, height) / 8);
  return Math.min(width, height, Math.max(8, eighth));
}

function axisStarts(length: number, win: number, stride: number): number[] {
  const starts: number[] = [];
  for (let start = 0; start + win <= length; start += stride) {
    starts.push(start);
  }
  const tail = length - win;
  if (starts[starts.length - 1] !== tail) starts.push(tail);
  return starts;
}

function shannonEntropy(hist: Uint32Array, total: number): number {
  let entropy = 0;
  for (let bin = 0; bin < hist.length; bin++) {
    const count = hist[bin] ?? 0;
    if (count === 0) continue;
    const p = count / total;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

/**
 * Center of the window with the highest average channel entropy.
 * A flat buffer returns null.
 */
function windowedEntropyPoint(
  buffer: PixelBuffer,
): { x: number; y: number } | null {
  const channels = channelCount(buffer);
  if (!channels) return null;
  const { data, width, height } = buffer;
  const win = windowSide(width, height);
  if (win < 1) return null;
  const stride = Math.max(1, Math.floor(win / 4));
  const xs = axisStarts(width, win, stride);
  const ys = axisStarts(height, win, stride);
  const histR = new Uint32Array(256);
  const histG = new Uint32Array(256);
  const histB = new Uint32Array(256);
  const total = win * win;
  let best = 0;
  let bestX = 0;
  let bestY = 0;
  for (const top of ys) {
    for (const left of xs) {
      histR.fill(0);
      histG.fill(0);
      histB.fill(0);
      for (let y = top; y < top + win; y++) {
        let offset = (y * width + left) * channels;
        for (let x = 0; x < win; x++) {
          const r = data[offset] ?? 0;
          const g = data[offset + 1] ?? 0;
          const b = data[offset + 2] ?? 0;
          histR[r] = (histR[r] ?? 0) + 1;
          histG[g] = (histG[g] ?? 0) + 1;
          histB[b] = (histB[b] ?? 0) + 1;
          offset += channels;
        }
      }
      const score =
        (shannonEntropy(histR, total) +
          shannonEntropy(histG, total) +
          shannonEntropy(histB, total)) /
        3;
      if (score > best) {
        best = score;
        bestX = left + win / 2;
        bestY = top + win / 2;
      }
    }
  }
  if (!(best > 0)) return null;
  return { x: bestX / width, y: bestY / height };
}

/** In-memory helper. RGB or RGBA. Missing Sharp returns null. */
export async function entropyPointFromBuffer(
  buffer: PixelBuffer,
): Promise<{ x: number; y: number; method: EntropyPointMethod } | null> {
  if (!channelCount(buffer)) return null;
  try {
    await loadSharp();
  } catch {
    return null;
  }
  const point = windowedEntropyPoint(buffer);
  if (!point) return null;
  return { x: point.x, y: point.y, method: ENTROPY_POINT_METHOD };
}

export function createEntropyDetector(): FocusDetector {
  return async (image) => {
    const point = await entropyPointFromBuffer(image);
    if (!point) return null;
    return { x: point.x, y: point.y, source: 'entropy' };
  };
}
