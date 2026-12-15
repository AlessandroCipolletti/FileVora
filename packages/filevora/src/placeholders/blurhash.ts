/**
 * BlurHash encoder (ported from https://github.com/woltapp/blurhash TypeScript, MIT).
 */

const CHARS =
  '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~';

const MAX_BLURHASH_DIMENSION = 100;

const bytesPerPixel = 4;

function srgbToLinear(value: number): number {
  const v = value / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

function signPow(value: number, exp: number): number {
  return Math.sign(value) * Math.abs(value) ** exp;
}

function encode83(value: number, length: number): string {
  let result = '';
  for (let i = 1; i <= length; i++) {
    const digit = Math.floor(value / 83 ** (length - i)) % 83;
    result += CHARS[Math.floor(digit)]!;
  }
  return result;
}

function linearTosRgb(value: number): number {
  const v = Math.max(0, Math.min(1, value));
  return v <= 0.0031308
    ? Math.trunc(v * 12.92 * 255 + 0.5)
    : Math.trunc((1.055 * v ** (1 / 2.4) - 0.055) * 255 + 0.5);
}

function encodeDc(color: [number, number, number]): number {
  const r = linearTosRgb(color[0]);
  const g = linearTosRgb(color[1]);
  const b = linearTosRgb(color[2]);
  return (r << 16) + (g << 8) + b;
}

function encodeAc(
  color: [number, number, number],
  maximumValue: number,
): number {
  const quantR = Math.floor(
    Math.max(
      0,
      Math.min(18, Math.floor(signPow(color[0] / maximumValue, 0.5) * 9 + 9.5)),
    ),
  );
  const quantG = Math.floor(
    Math.max(
      0,
      Math.min(18, Math.floor(signPow(color[1] / maximumValue, 0.5) * 9 + 9.5)),
    ),
  );
  const quantB = Math.floor(
    Math.max(
      0,
      Math.min(18, Math.floor(signPow(color[2] / maximumValue, 0.5) * 9 + 9.5)),
    ),
  );
  return quantR * 19 * 19 + quantG * 19 + quantB;
}

function averageChannel(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  weightAt: (row: number, col: number) => number,
): [number, number, number] {
  let r = 0;
  let g = 0;
  let b = 0;
  const rowStride = width * bytesPerPixel;
  for (let col = 0; col < width; col++) {
    const colBase = bytesPerPixel * col;
    for (let row = 0; row < height; row++) {
      const offset = colBase + row * rowStride;
      const w = weightAt(row, col);
      r += w * srgbToLinear(rgba[offset]!);
      g += w * srgbToLinear(rgba[offset + 1]!);
      b += w * srgbToLinear(rgba[offset + 2]!);
    }
  }
  const scale = 1 / (width * height);
  return [r * scale, g * scale, b * scale];
}

/** Default BlurHash component grid (ADR 0041): 4 wide, height from aspect ratio. */
export function blurHashComponentCounts(
  width: number,
  height: number,
): { numX: number; numY: number } {
  const aspect = width / height;
  let numX = 4;
  let numY = Math.round(4 / aspect);
  numX = Math.max(1, Math.min(9, numX));
  numY = Math.max(1, Math.min(9, numY));
  return { numX, numY };
}

/**
 * Encodes an RGBA image as a BlurHash string. `width` and `height` must be ≤100.
 * Pixels are row-major RGBA; must not be premultiplied.
 */
export function rgbaToBlurHash(
  width: number,
  height: number,
  rgba: Uint8Array | Uint8ClampedArray,
  numX?: number,
  numY?: number,
): string {
  const counts =
    numX !== undefined && numY !== undefined
      ? { numX, numY }
      : blurHashComponentCounts(width, height);
  const componentX = counts.numX;
  const componentY = counts.numY;

  if (width > MAX_BLURHASH_DIMENSION || height > MAX_BLURHASH_DIMENSION) {
    throw new Error(
      `${width}x${height} exceeds ${MAX_BLURHASH_DIMENSION}px BlurHash limit`,
    );
  }
  if (componentX < 1 || componentX > 9 || componentY < 1 || componentY > 9) {
    throw new Error('BlurHash must have between 1 and 9 components per axis');
  }
  if (width * height * 4 !== rgba.length) {
    throw new Error('Width and height must match the pixels array');
  }

  const factors: Array<[number, number, number]> = [];
  for (let y = 0; y < componentY; y++) {
    for (let x = 0; x < componentX; x++) {
      const weight = x === 0 && y === 0 ? 1 : 2;
      factors.push(
        averageChannel(
          rgba,
          width,
          height,
          (row, col) =>
            weight *
            Math.cos((Math.PI * x * col) / width) *
            Math.cos((Math.PI * y * row) / height),
        ),
      );
    }
  }

  const dc = factors[0]!;
  const ac = factors.slice(1);

  let hash = '';
  const sizeFlag = componentX - 1 + (componentY - 1) * 9;
  hash += encode83(sizeFlag, 1);

  let maximumValue: number;
  if (ac.length > 0) {
    const maxAc = Math.max(...ac.map((channel) => Math.max(...channel)));
    const quantMax = Math.floor(
      Math.max(0, Math.min(82, Math.floor(maxAc * 166 - 0.5))),
    );
    maximumValue = (quantMax + 1) / 166;
    hash += encode83(quantMax, 1);
  } else {
    maximumValue = 1;
    hash += encode83(0, 1);
  }

  hash += encode83(encodeDc(dc), 4);
  for (const factor of ac) {
    hash += encode83(encodeAc(factor, maximumValue), 2);
  }
  return hash;
}
