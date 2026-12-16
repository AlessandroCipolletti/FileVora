/**
 * Default box detector. `smartcrop` searches the analysis RGBA.
 * The npm package opens images with a browser canvas, so this adapter
 * supplies RGBA operations and does not use `document`.
 *
 * The request passed to `crop` is `{ width, height, minScale: 1 }`.
 * `width` and `height` are the pixel box on the analysis image.
 * The library may still return a different size (it scales the request up
 * to the largest box of that ratio). This detector returns that box and
 * its center anyway. `run.ts` (step 04) is what keeps our size when the
 * two differ by more than 2 analysis pixels.
 */
import type { AnalysisImage, FocusDetector } from '../types.js';

/** `topCrop` from `smartcrop`. `score.total` is the confidence when present. */
export type SmartcropTopCrop = {
  x: number;
  y: number;
  width: number;
  height: number;
  score?: number | { total?: number };
};

export type SmartcropImage = {
  width: number;
  height: number;
  data: Uint8Array;
};

/** Options the detector passes in. Tests inject a fake to read these. */
export type SmartcropRequest = {
  width: number;
  height: number;
  minScale: number;
};

export type SmartcropCrop = (
  image: SmartcropImage,
  options: SmartcropRequest,
) => Promise<{ topCrop: SmartcropTopCrop }>;

type RgbaImageOperations = {
  open: (image: SmartcropImage) => Promise<SmartcropImage>;
  resample: (
    image: SmartcropImage,
    width: number,
    height: number,
  ) => Promise<SmartcropImage>;
  getData: (image: SmartcropImage) => Promise<SmartcropImage>;
};

type SmartcropLibraryCrop = (
  image: SmartcropImage,
  options: SmartcropRequest & { imageOperations: RgbaImageOperations },
) => Promise<{ topCrop: SmartcropTopCrop }>;

const rgbaImageOperations: RgbaImageOperations = {
  open(image) {
    return Promise.resolve(image);
  },
  resample(image, width, height) {
    return Promise.resolve(resampleRgba(image, width, height));
  },
  getData(image) {
    return Promise.resolve(image);
  },
};

function resampleRgba(
  image: SmartcropImage,
  width: number,
  height: number,
): SmartcropImage {
  const w = Math.max(1, Math.floor(width));
  const h = Math.max(1, Math.floor(height));
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const sy = Math.min(image.height - 1, Math.floor((y * image.height) / h));
    for (let x = 0; x < w; x++) {
      const sx = Math.min(image.width - 1, Math.floor((x * image.width) / w));
      const from = (sy * image.width + sx) * 4;
      const to = (y * w + x) * 4;
      data[to] = image.data[from] ?? 0;
      data[to + 1] = image.data[from + 1] ?? 0;
      data[to + 2] = image.data[from + 2] ?? 0;
      data[to + 3] = image.data[from + 3] ?? 0;
    }
  }
  return { width: w, height: h, data };
}

function isCrop(value: unknown): value is SmartcropLibraryCrop {
  return typeof value === 'function';
}

function cropFunction(mod: unknown): SmartcropLibraryCrop {
  if (typeof mod !== 'object' || mod === null) {
    throw new Error('smartcrop did not load');
  }
  const record = mod as { default?: unknown; crop?: unknown };
  if (isCrop(record.crop)) return record.crop;
  if (typeof record.default === 'object' && record.default !== null) {
    const nested = record.default as { crop?: unknown };
    if (isCrop(nested.crop)) return nested.crop;
  }
  throw new Error('smartcrop did not export crop');
}

/** Real `smartcrop` call. RGBA in, no canvas. */
export async function cropWithLibrary(
  image: SmartcropImage,
  options: SmartcropRequest,
): Promise<{ topCrop: SmartcropTopCrop }> {
  const mod: unknown = await import('smartcrop');
  const crop = cropFunction(mod);
  return crop(image, {
    width: options.width,
    height: options.height,
    minScale: options.minScale,
    imageOperations: rgbaImageOperations,
  });
}

function confidenceOf(score: SmartcropTopCrop['score']): number | undefined {
  if (typeof score === 'number' && Number.isFinite(score)) return score;
  if (score && typeof score === 'object') {
    const total = score.total;
    if (typeof total === 'number' && Number.isFinite(total)) return total;
  }
  return undefined;
}

function normalizedCrop(
  top: SmartcropTopCrop,
  image: AnalysisImage,
): { x: number; y: number; box: NonNullable<FocusDetectionBox> } | null {
  const { width, height, sourceWidth, sourceHeight } = image;
  if (width <= 0 || height <= 0 || sourceWidth <= 0 || sourceHeight <= 0) {
    return null;
  }
  const scaleX = sourceWidth / width;
  const scaleY = sourceHeight / height;
  const box = {
    x: (top.x * scaleX) / sourceWidth,
    y: (top.y * scaleY) / sourceHeight,
    width: (top.width * scaleX) / sourceWidth,
    height: (top.height * scaleY) / sourceHeight,
  };
  return { x: box.x + box.width / 2, y: box.y + box.height / 2, box };
}

type FocusDetectionBox = {
  x: number;
  y: number;
  width: number;
  height: number;
};

function finiteBox(top: SmartcropTopCrop): boolean {
  return (
    Number.isFinite(top.x) &&
    Number.isFinite(top.y) &&
    Number.isFinite(top.width) &&
    Number.isFinite(top.height) &&
    top.width > 0 &&
    top.height > 0
  );
}

export function createSmartcropDetector(
  crop: SmartcropCrop = cropWithLibrary,
): FocusDetector {
  return async (image, request) => {
    if (!(request.width > 0) || !(request.height > 0)) return null;
    const result = await crop(
      { width: image.width, height: image.height, data: image.data },
      { width: request.width, height: request.height, minScale: 1 },
    );
    const top = result?.topCrop;
    if (!top || !finiteBox(top)) return null;
    const mapped = normalizedCrop(top, image);
    if (!mapped) return null;
    const confidence = confidenceOf(top.score);
    return {
      x: mapped.x,
      y: mapped.y,
      ...(confidence === undefined ? {} : { confidence }),
      box: mapped.box,
      source: 'smartcrop',
    };
  };
}
