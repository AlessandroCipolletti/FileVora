/**
 * BlurHash decoder (ported from https://github.com/woltapp/blurhash TypeScript, MIT).
 */

const CHARS =
  '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~';

function decode83(input: string): number {
  let value = 0;
  for (let i = 0; i < input.length; i++) {
    const index = CHARS.indexOf(input[i]!);
    value = value * 83 + index;
  }
  return value;
}

function srgbToLinear(value: number): number {
  const v = value / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

function linearTosRgb(value: number): number {
  const v = Math.max(0, Math.min(1, value));
  return v <= 0.0031308
    ? Math.trunc(v * 12.92 * 255 + 0.5)
    : Math.trunc((1.055 * v ** (1 / 2.4) - 0.055) * 255 + 0.5);
}

function signPow(value: number, exp: number): number {
  return Math.sign(value) * Math.abs(value) ** exp;
}

function decodeDc(value: number): [number, number, number] {
  const r = value >> 16;
  const g = (value >> 8) & 255;
  const b = value & 255;
  return [srgbToLinear(r), srgbToLinear(g), srgbToLinear(b)];
}

function decodeAc(
  value: number,
  maximumValue: number,
): [number, number, number] {
  const quantR = Math.floor(value / (19 * 19));
  const quantG = Math.floor(value / 19) % 19;
  const quantB = value % 19;
  return [
    signPow((quantR - 9) / 9, 2) * maximumValue,
    signPow((quantG - 9) / 9, 2) * maximumValue,
    signPow((quantB - 9) / 9, 2) * maximumValue,
  ];
}

function validateBlurHash(hash: string): void {
  if (!hash || hash.length < 6) {
    throw new Error('The blurhash string must be at least 6 characters');
  }
  const sizeFlag = decode83(hash[0]!);
  const numY = Math.floor(sizeFlag / 9) + 1;
  const numX = (sizeFlag % 9) + 1;
  const expected = 4 + 2 * numX * numY;
  if (hash.length !== expected) {
    throw new Error(
      `blurhash length mismatch: length is ${hash.length} but it should be ${expected}`,
    );
  }
}

/** Decodes a BlurHash string to RGBA rows (not premultiplied; alpha 255). */
export function blurHashToRGBA(
  blurhash: string,
  width: number,
  height: number,
  punch = 1,
): Uint8Array {
  validateBlurHash(blurhash);
  const sizeFlag = decode83(blurhash[0]!);
  const numY = Math.floor(sizeFlag / 9) + 1;
  const numX = (sizeFlag % 9) + 1;
  const maximumValue = (decode83(blurhash[1]!) + 1) / 166;
  const factors: Array<[number, number, number]> = [];
  for (let i = 0; i < numX * numY; i++) {
    if (i === 0) {
      const value = decode83(blurhash.substring(2, 6));
      factors.push(decodeDc(value));
    } else {
      const value = decode83(blurhash.substring(4 + i * 2, 6 + i * 2));
      factors.push(decodeAc(value, maximumValue * punch));
    }
  }

  const bytesPerRow = width * 4;
  const pixels = new Uint8Array(bytesPerRow * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let j = 0; j < numY; j++) {
        for (let i = 0; i < numX; i++) {
          const basis =
            Math.cos((Math.PI * x * i) / width) *
            Math.cos((Math.PI * y * j) / height);
          const factor = factors[i + j * numX]!;
          r += factor[0] * basis;
          g += factor[1] * basis;
          b += factor[2] * basis;
        }
      }
      const offset = 4 * x + y * bytesPerRow;
      pixels[offset] = linearTosRgb(r);
      pixels[offset + 1] = linearTosRgb(g);
      pixels[offset + 2] = linearTosRgb(b);
      pixels[offset + 3] = 255;
    }
  }
  return pixels;
}
