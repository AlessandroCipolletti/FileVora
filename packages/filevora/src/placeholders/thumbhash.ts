/**
 * ThumbHash encoder (ported from https://github.com/evanw/thumbhash, MIT).
 * RGBA must not be premultiplied by alpha.
 */

const MAX_THUMBHASH_DIMENSION = 100;

/** Base64 encoding for ThumbHash bytes (standard alphabet, with padding). */
export function thumbHashBytesToBase64(hash: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < hash.length; i++) {
    binary += String.fromCharCode(hash[i]!);
  }
  return btoa(binary);
}

/**
 * Encodes RGBA pixels to ThumbHash bytes. `w` and `h` must be ≤100.
 */
export function rgbaToThumbHash(
  w: number,
  h: number,
  rgba: Uint8Array | Uint8ClampedArray,
): Uint8Array {
  if (w > MAX_THUMBHASH_DIMENSION || h > MAX_THUMBHASH_DIMENSION) {
    throw new Error(
      `${w}x${h} exceeds ${MAX_THUMBHASH_DIMENSION}px ThumbHash limit`,
    );
  }
  if (rgba.length !== w * h * 4) {
    throw new Error(`rgba length ${rgba.length} does not match ${w}x${h}`);
  }

  const { PI, round, max, cos, abs } = Math;

  let avgR = 0;
  let avgG = 0;
  let avgB = 0;
  let avgA = 0;
  for (let i = 0, j = 0; i < w * h; i++, j += 4) {
    const alpha = rgba[j + 3]! / 255;
    avgR += (alpha / 255) * rgba[j]!;
    avgG += (alpha / 255) * rgba[j + 1]!;
    avgB += (alpha / 255) * rgba[j + 2]!;
    avgA += alpha;
  }
  if (avgA) {
    avgR /= avgA;
    avgG /= avgA;
    avgB /= avgA;
  }

  const hasAlpha = avgA < w * h;
  const lLimit = hasAlpha ? 5 : 7;
  const lx = max(1, round((lLimit * w) / max(w, h)));
  const ly = max(1, round((lLimit * h) / max(w, h)));
  const l: number[] = [];
  const p: number[] = [];
  const q: number[] = [];
  const a: number[] = [];

  for (let i = 0, j = 0; i < w * h; i++, j += 4) {
    const alpha = rgba[j + 3]! / 255;
    const r = avgR * (1 - alpha) + (alpha / 255) * rgba[j]!;
    const g = avgG * (1 - alpha) + (alpha / 255) * rgba[j + 1]!;
    const b = avgB * (1 - alpha) + (alpha / 255) * rgba[j + 2]!;
    l[i] = (r + g + b) / 3;
    p[i] = (r + g) / 2 - b;
    q[i] = r - g;
    a[i] = alpha;
  }

  const encodeChannel = (
    channel: number[],
    nx: number,
    ny: number,
  ): [number, number[], number] => {
    let dc = 0;
    const ac: number[] = [];
    let scale = 0;
    const fx: number[] = [];
    for (let cy = 0; cy < ny; cy++) {
      for (let cx = 0; cx * ny < nx * (ny - cy); cx++) {
        let f = 0;
        for (let x = 0; x < w; x++) {
          fx[x] = cos((PI / w) * cx * (x + 0.5));
        }
        for (let y = 0; y < h; y++) {
          for (let x = 0, fy = cos((PI / h) * cy * (y + 0.5)); x < w; x++) {
            f += channel[x + y * w]! * fx[x]! * fy;
          }
        }
        f /= w * h;
        if (cx || cy) {
          ac.push(f);
          scale = max(scale, abs(f));
        } else {
          dc = f;
        }
      }
    }
    if (scale) {
      for (let i = 0; i < ac.length; i++) {
        ac[i] = 0.5 + (0.5 / scale) * ac[i]!;
      }
    }
    return [dc, ac, scale];
  };

  const [lDc, lAc, lScale] = encodeChannel(l, max(3, lx), max(3, ly));
  const [pDc, pAc, pScale] = encodeChannel(p, 3, 3);
  const [qDc, qAc, qScale] = encodeChannel(q, 3, 3);
  const [aDc, aAc, aScale] = hasAlpha ? encodeChannel(a, 5, 5) : [1, [], 0];

  const isLandscape = w > h;
  const header24 =
    round(63 * lDc) |
    (round(31.5 + 31.5 * pDc) << 6) |
    (round(31.5 + 31.5 * qDc) << 12) |
    (round(31 * lScale) << 18) |
    (hasAlpha ? 1 << 23 : 0);
  const header16 =
    (isLandscape ? ly : lx) |
    (round(63 * pScale) << 3) |
    (round(63 * qScale) << 9) |
    (isLandscape ? 1 << 15 : 0);

  const hash: number[] = [
    header24 & 255,
    (header24 >> 8) & 255,
    header24 >> 16,
    header16 & 255,
    header16 >> 8,
  ];
  const acStart = hasAlpha ? 6 : 5;
  let acIndex = 0;
  if (hasAlpha) {
    hash.push(round(15 * aDc) | (round(15 * aScale) << 4));
  }

  const acChannels = hasAlpha ? [lAc, pAc, qAc, aAc] : [lAc, pAc, qAc];
  for (const ac of acChannels) {
    for (const f of ac) {
      const slot = acStart + (acIndex >> 1);
      if (hash[slot] === undefined) hash[slot] = 0;
      hash[slot]! |= round(15 * f) << ((acIndex++ & 1) << 2);
    }
  }
  return new Uint8Array(hash);
}

/** Encodes RGBA to a ThumbHash base64 string. */
export function rgbaToThumbHashBase64(
  w: number,
  h: number,
  rgba: Uint8Array | Uint8ClampedArray,
): string {
  return thumbHashBytesToBase64(rgbaToThumbHash(w, h, rgba));
}
