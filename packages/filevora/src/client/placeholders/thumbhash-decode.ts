/**
 * ThumbHash decoder (ported from https://github.com/evanw/thumbhash, MIT).
 */

export function thumbHashBase64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function thumbHashToApproximateAspectRatio(hash: Uint8Array): number {
  const header = hash[3]!;
  const hasAlpha = hash[2]! & 0x80;
  const isLandscape = hash[4]! & 0x80;
  const lx = isLandscape ? (hasAlpha ? 5 : 7) : header & 7;
  const ly = isLandscape ? header & 7 : hasAlpha ? 5 : 7;
  return lx / ly;
}

/** Decodes ThumbHash bytes to RGBA (not premultiplied). */
export function thumbHashToRGBA(hash: Uint8Array): {
  width: number;
  height: number;
  rgba: Uint8Array;
} {
  const { PI, min, max, cos, round } = Math;

  const header24 = hash[0]! | (hash[1]! << 8) | (hash[2]! << 16);
  const header16 = hash[3]! | (hash[4]! << 8);
  const lDc = (header24 & 63) / 63;
  const pDc = ((header24 >> 6) & 63) / 31.5 - 1;
  const qDc = ((header24 >> 12) & 63) / 31.5 - 1;
  const lScale = ((header24 >> 18) & 31) / 31;
  const hasAlpha = header24 >> 23;
  const pScale = ((header16 >> 3) & 63) / 63;
  const qScale = ((header16 >> 9) & 63) / 63;
  const isLandscape = header16 >> 15;
  const lx = max(3, isLandscape ? (hasAlpha ? 5 : 7) : header16 & 7);
  const ly = max(3, isLandscape ? header16 & 7 : hasAlpha ? 5 : 7);
  const aDc = hasAlpha ? (hash[5]! & 15) / 15 : 1;
  const aScale = (hash[5]! >> 4) / 15;

  const acStart = hasAlpha ? 6 : 5;
  let acIndex = 0;
  const decodeChannel = (nx: number, ny: number, scale: number): number[] => {
    const ac: number[] = [];
    for (let cy = 0; cy < ny; cy++) {
      for (let cx = cy ? 0 : 1; cx * ny < nx * (ny - cy); cx++) {
        ac.push(
          (((hash[acStart + (acIndex >> 1)]! >> ((acIndex++ & 1) << 2)) & 15) /
            7.5 -
            1) *
            scale,
        );
      }
    }
    return ac;
  };
  const lAc = decodeChannel(lx, ly, lScale);
  const pAc = decodeChannel(3, 3, pScale * 1.25);
  const qAc = decodeChannel(3, 3, qScale * 1.25);
  const aAc = hasAlpha ? decodeChannel(5, 5, aScale) : [];

  const ratio = thumbHashToApproximateAspectRatio(hash);
  const width = round(ratio > 1 ? 32 : 32 * ratio);
  const height = round(ratio > 1 ? 32 / ratio : 32);
  const rgba = new Uint8Array(width * height * 4);
  const fx: number[] = [];
  const fy: number[] = [];
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i += 4) {
      let l = lDc;
      let p = pDc;
      let q = qDc;
      let alpha = aDc;

      for (let cx = 0, n = max(lx, hasAlpha ? 5 : 3); cx < n; cx++) {
        fx[cx] = cos((PI / width) * (x + 0.5) * cx);
      }
      for (let cy = 0, n = max(ly, hasAlpha ? 5 : 3); cy < n; cy++) {
        fy[cy] = cos((PI / height) * (y + 0.5) * cy);
      }

      for (let cy = 0, j = 0; cy < ly; cy++) {
        for (
          let cx = cy ? 0 : 1, fy2 = fy[cy]! * 2;
          cx * ly < lx * (ly - cy);
          cx++, j++
        ) {
          l += lAc[j]! * fx[cx]! * fy2;
        }
      }

      for (let cy = 0, j = 0; cy < 3; cy++) {
        for (let cx = cy ? 0 : 1, fy2 = fy[cy]! * 2; cx < 3 - cy; cx++, j++) {
          const f = fx[cx]! * fy2;
          p += pAc[j]! * f;
          q += qAc[j]! * f;
        }
      }

      if (hasAlpha) {
        for (let cy = 0, j = 0; cy < 5; cy++) {
          for (let cx = cy ? 0 : 1, fy2 = fy[cy]! * 2; cx < 5 - cy; cx++, j++) {
            alpha += aAc[j]! * fx[cx]! * fy2;
          }
        }
      }

      const blue = l - (2 / 3) * p;
      const r = (3 * l - blue + q) / 2;
      const g = r - q;
      rgba[i] = max(0, 255 * min(1, r));
      rgba[i + 1] = max(0, 255 * min(1, g));
      rgba[i + 2] = max(0, 255 * min(1, blue));
      rgba[i + 3] = max(0, 255 * min(1, alpha));
    }
  }
  return { width, height, rgba };
}

/** Nearest-neighbor upscale for optional output `width`. */
export function scaleRgba(
  srcW: number,
  srcH: number,
  rgba: Uint8Array | Uint8ClampedArray,
  outW: number,
): { width: number; height: number; rgba: Uint8Array } {
  const outH = Math.max(1, Math.round((outW * srcH) / srcW));
  const out = new Uint8Array(outW * outH * 4);
  for (let y = 0; y < outH; y++) {
    const sy = Math.min(srcH - 1, Math.floor((y * srcH) / outH));
    for (let x = 0; x < outW; x++) {
      const sx = Math.min(srcW - 1, Math.floor((x * srcW) / outW));
      const si = (sy * srcW + sx) * 4;
      const oi = (y * outW + x) * 4;
      out[oi] = rgba[si]!;
      out[oi + 1] = rgba[si + 1]!;
      out[oi + 2] = rgba[si + 2]!;
      out[oi + 3] = rgba[si + 3]!;
    }
  }
  return { width: outW, height: outH, rgba: out };
}
