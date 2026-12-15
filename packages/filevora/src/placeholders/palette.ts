import type { PlaceholderPaletteEntry } from './types.js';

function rgbToHex(r: number, g: number, b: number): string {
  const toHex = (v: number) =>
    Math.max(0, Math.min(255, Math.round(v)))
      .toString(16)
      .padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

type Rgb = { r: number; g: number; b: number; weight: number };

/**
 * Median-cut palette (up to `maxColors`, default 5) on a tiny RGBA buffer.
 * Fully transparent pixels are skipped.
 */
export function paletteFromRgba(
  width: number,
  height: number,
  rgba: Uint8Array | Uint8ClampedArray,
  maxColors = 5,
): PlaceholderPaletteEntry[] {
  const pixels: Rgb[] = [];
  let totalWeight = 0;
  for (let i = 0, p = 0; i < width * height; i++, p += 4) {
    const alpha = rgba[p + 3]! / 255;
    if (alpha === 0) continue;
    const w = alpha;
    pixels.push({ r: rgba[p]!, g: rgba[p + 1]!, b: rgba[p + 2]!, weight: w });
    totalWeight += w;
  }
  if (pixels.length === 0 || totalWeight === 0) return [];

  const buckets: Rgb[][] = [pixels];
  while (buckets.length < maxColors) {
    buckets.sort((a, b) => channelRange(b) - channelRange(a));
    const widest = buckets[0];
    if (!widest || widest.length < 2) break;
    const { channel } = findWidestChannel(widest);
    widest.sort((a, b) => a[channel] - b[channel]);
    const mid = Math.max(
      1,
      Math.min(widest.length - 1, Math.floor(widest.length / 2)),
    );
    const left = widest.slice(0, mid);
    const right = widest.slice(mid);
    if (left.length === 0 || right.length === 0) break;
    buckets.shift();
    buckets.push(left, right);
  }

  return buckets
    .filter((bucket) => bucket.length > 0)
    .map((bucket) => {
      let w = 0;
      let r = 0;
      let g = 0;
      let b = 0;
      for (const px of bucket) {
        r += px.weight * px.r;
        g += px.weight * px.g;
        b += px.weight * px.b;
        w += px.weight;
      }
      if (w === 0) return null;
      return {
        color: rgbToHex(r / w, g / w, b / w),
        weight: Math.round((w / totalWeight) * 1000) / 1000,
      };
    })
    .filter((entry): entry is PlaceholderPaletteEntry => entry !== null)
    .sort((a, b) => b.weight - a.weight)
    .slice(0, maxColors);
}

type Channel = 'r' | 'g' | 'b';

function channelRange(bucket: Rgb[]): number {
  let minR = 255;
  let maxR = 0;
  let minG = 255;
  let maxG = 0;
  let minB = 255;
  let maxB = 0;
  for (const px of bucket) {
    minR = Math.min(minR, px.r);
    maxR = Math.max(maxR, px.r);
    minG = Math.min(minG, px.g);
    maxG = Math.max(maxG, px.g);
    minB = Math.min(minB, px.b);
    maxB = Math.max(maxB, px.b);
  }
  return Math.max(maxR - minR, maxG - minG, maxB - minB);
}

function findWidestChannel(bucket: Rgb[]): { channel: Channel; pivot: number } {
  let minR = 255;
  let maxR = 0;
  let minG = 255;
  let maxG = 0;
  let minB = 255;
  let maxB = 0;
  for (const px of bucket) {
    minR = Math.min(minR, px.r);
    maxR = Math.max(maxR, px.r);
    minG = Math.min(minG, px.g);
    maxG = Math.max(maxG, px.g);
    minB = Math.min(minB, px.b);
    maxB = Math.max(maxB, px.b);
  }
  const spanR = maxR - minR;
  const spanG = maxG - minG;
  const spanB = maxB - minB;
  if (spanR >= spanG && spanR >= spanB) {
    return { channel: 'r', pivot: (minR + maxR) / 2 };
  }
  if (spanG >= spanB) {
    return { channel: 'g', pivot: (minG + maxG) / 2 };
  }
  return { channel: 'b', pivot: (minB + maxB) / 2 };
}
