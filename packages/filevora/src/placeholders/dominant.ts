const IS_DARK_LUMINANCE_THRESHOLD = 0.179;

function srgbChannelToLinear(channel: number): number {
  const v = channel / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

/** WCAG relative luminance for an sRGB `#rrggbb` or channel triplet. */
export function relativeLuminance(rgb: {
  r: number;
  g: number;
  b: number;
}): number {
  const r = srgbChannelToLinear(rgb.r);
  const g = srgbChannelToLinear(rgb.g);
  const b = srgbChannelToLinear(rgb.b);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(l1: number, l2: number): number {
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function rgbToHex(r: number, g: number, b: number): string {
  const toHex = (v: number) =>
    Math.max(0, Math.min(255, Math.round(v)))
      .toString(16)
      .padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

export type DominantColorResult = {
  dominantColor: string;
  isDark: boolean;
  textColor: '#000000' | '#ffffff';
};

/**
 * Dominant color from an RGBA buffer (≤100×100). Ignores fully transparent pixels.
 */
export function dominantColorFromRgba(
  width: number,
  height: number,
  rgba: Uint8Array | Uint8ClampedArray,
): DominantColorResult | null {
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let weight = 0;
  for (let i = 0, p = 0; i < width * height; i++, p += 4) {
    const alpha = rgba[p + 3]! / 255;
    if (alpha === 0) continue;
    const w = alpha;
    sumR += w * rgba[p]!;
    sumG += w * rgba[p + 1]!;
    sumB += w * rgba[p + 2]!;
    weight += w;
  }
  if (weight === 0) return null;

  const r = sumR / weight;
  const g = sumG / weight;
  const b = sumB / weight;
  const dominantColor = rgbToHex(r, g, b);
  const lum = relativeLuminance({ r, g, b });
  const isDark = lum < IS_DARK_LUMINANCE_THRESHOLD;
  const fgBlack = contrastRatio(lum, relativeLuminance({ r: 0, g: 0, b: 0 }));
  const fgWhite = contrastRatio(
    lum,
    relativeLuminance({ r: 255, g: 255, b: 255 }),
  );
  const textColor = fgBlack >= fgWhite ? '#000000' : '#ffffff';
  return { dominantColor, isDark, textColor };
}

export { IS_DARK_LUMINANCE_THRESHOLD };
