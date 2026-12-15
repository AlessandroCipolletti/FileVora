/**
 * Crop-box math for smart crop. Pure: no Sharp, no detector.
 * Focus coordinates are source pixels, origin at the top-left.
 */
import { smartCropRatioValue, type SmartCropRatioId } from './ratio.js';
import type { SmartCropBoxNorm } from './types.js';

const MIN_SHORT_SIDE = 64;

/** Point the box is centered on, in source pixels, origin top-left. */
export type SmartCropFocusPoint = {
  x: number;
  y: number;
};

export type SmartCropPixelBox = {
  x: number;
  y: number;
  width: number;
  height: number;
  trimmedArea: number;
  grewForSd: boolean;
};

export type SmartCropBoxSkipped = {
  skipped: 'source-too-small';
};

export type SmartCropBoxResult = SmartCropPixelBox | SmartCropBoxSkipped;

/**
 * Integer crop of `ratio` inside the oriented source.
 *
 * `focus` is a point in source pixels (top-left origin). The box is centered
 * on it, then clamped inside the image. Omit it to center on the source.
 *
 * `sdMaxLong`, when passed, may grow the box up to `Bmax` so the long side
 * reaches that many pixels. HD omits it and never grows.
 *
 * A short side under 64 returns `{ skipped: 'source-too-small' }`.
 */
export function smartCropBox(
  sourceWidth: number,
  sourceHeight: number,
  ratio: SmartCropRatioId | number,
  minTrim = 0.25,
  focus?: SmartCropFocusPoint,
  sdMaxLong?: number,
): SmartCropBoxResult {
  if (
    !Number.isFinite(sourceWidth) ||
    !Number.isFinite(sourceHeight) ||
    sourceWidth <= 0 ||
    sourceHeight <= 0 ||
    Math.min(sourceWidth, sourceHeight) < MIN_SHORT_SIDE
  ) {
    return { skipped: 'source-too-small' };
  }

  const ratioValue =
    typeof ratio === 'number' ? ratio : smartCropRatioValue(ratio);
  const fitted = maxBox(sourceWidth, sourceHeight, ratioValue);
  const shared = trimBox(
    sourceWidth,
    sourceHeight,
    ratioValue,
    minTrim,
    fitted,
  );
  const grown = growForSd(shared, fitted, ratioValue, sdMaxLong);
  const pixels = integerBox(
    grown.box,
    fitted,
    sourceWidth,
    sourceHeight,
    focus?.x ?? sourceWidth / 2,
    focus?.y ?? sourceHeight / 2,
  );
  const sourceArea = sourceWidth * sourceHeight;
  return {
    ...pixels,
    trimmedArea: 1 - (pixels.width * pixels.height) / sourceArea,
    grewForSd: grown.grewForSd,
  };
}

/** Public metadata rectangle: fractions of the oriented source. */
export function normalizeBox(
  box: { x: number; y: number; width: number; height: number },
  sourceWidth: number,
  sourceHeight: number,
): SmartCropBoxNorm {
  return {
    x: box.x / sourceWidth,
    y: box.y / sourceHeight,
    width: box.width / sourceWidth,
    height: box.height / sourceHeight,
  };
}

function maxBox(
  sourceWidth: number,
  sourceHeight: number,
  ratio: number,
): { width: number; height: number } {
  if (sourceWidth / sourceHeight > ratio) {
    const height = sourceHeight;
    return { width: height * ratio, height };
  }
  const width = sourceWidth;
  return { width, height: width / ratio };
}

function trimBox(
  sourceWidth: number,
  sourceHeight: number,
  ratio: number,
  minTrim: number,
  fitted: { width: number; height: number },
): { width: number; height: number } {
  const sourceArea = sourceWidth * sourceHeight;
  const removed = 1 - (fitted.width * fitted.height) / sourceArea;
  if (removed >= minTrim) return fitted;
  const area = (1 - minTrim) * sourceArea;
  const width = Math.sqrt(area * ratio);
  return { width, height: width / ratio };
}

function growForSd(
  shared: { width: number; height: number },
  fitted: { width: number; height: number },
  ratio: number,
  sdMaxLong: number | undefined,
): { box: { width: number; height: number }; grewForSd: boolean } {
  if (
    sdMaxLong === undefined ||
    !Number.isFinite(sdMaxLong) ||
    sdMaxLong <= 0
  ) {
    return { box: shared, grewForSd: false };
  }
  const sharedLong = Math.max(shared.width, shared.height);
  const fittedLong = Math.max(fitted.width, fitted.height);
  if (!(sharedLong < sdMaxLong) || !(fittedLong > sharedLong)) {
    return { box: shared, grewForSd: false };
  }
  return {
    box: boxOfLongSide(Math.min(sdMaxLong, fittedLong), ratio),
    grewForSd: true,
  };
}

function boxOfLongSide(
  longSide: number,
  ratio: number,
): { width: number; height: number } {
  if (ratio >= 1) return { width: longSide, height: longSide / ratio };
  return { width: longSide * ratio, height: longSide };
}

function integerBox(
  box: { width: number; height: number },
  fitted: { width: number; height: number },
  sourceWidth: number,
  sourceHeight: number,
  focusX: number,
  focusY: number,
): { x: number; y: number; width: number; height: number } {
  const maxWidth = Math.min(sourceWidth, Math.floor(fitted.width + 1e-9));
  const maxHeight = Math.min(sourceHeight, Math.floor(fitted.height + 1e-9));
  let width = Math.min(Math.round(box.width), maxWidth);
  let height = Math.min(Math.round(box.height), maxHeight);
  if (width < 1) width = 1;
  if (height < 1) height = 1;

  let x = Math.round(focusX - width / 2);
  let y = Math.round(focusY - height / 2);
  if (x < 0) x = 0;
  if (y < 0) y = 0;
  if (x + width > sourceWidth) x = sourceWidth - width;
  if (y + height > sourceHeight) y = sourceHeight - height;
  return { x, y, width, height };
}
