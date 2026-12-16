/**
 * One oriented RGBA preview per file. Detectors read this buffer.
 * Source dimensions stay the full oriented image, not the preview.
 */
import { loadSharp } from '../processors/sharp-shared.js';
import { orientedSize } from './ratio.js';
import type { AnalysisImage } from './types.js';

type SharpFactory = Awaited<ReturnType<typeof loadSharp>>;

/**
 * Rotate, then fit the long side inside `maxPixels` without enlarging.
 * `data` is RGBA. `sourceWidth` and `sourceHeight` are the oriented original.
 */
export async function analyzeImage(
  sharp: SharpFactory,
  inputPath: string,
  maxPixels: number,
): Promise<AnalysisImage> {
  if (!Number.isFinite(maxPixels) || maxPixels < 1) {
    throw new Error('analyzeImage maxPixels must be at least 1');
  }
  const longSide = Math.max(1, Math.round(maxPixels));
  const meta = await sharp(inputPath).metadata();
  const source = orientedSize(
    meta.width ?? 0,
    meta.height ?? 0,
    meta.orientation,
  );
  if (source.width <= 0 || source.height <= 0) {
    throw new Error('analyzeImage could not read the oriented image size');
  }

  const { data, info } = await sharp(inputPath)
    .rotate()
    .resize(longSide, longSide, {
      fit: 'inside',
      withoutEnlargement: true,
    })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const width = info.width ?? 0;
  const height = info.height ?? 0;
  if (
    width <= 0 ||
    height <= 0 ||
    info.channels !== 4 ||
    data.length !== width * height * 4
  ) {
    throw new Error('analyzeImage expected an RGBA buffer');
  }

  const pixels = new Uint8Array(data.byteLength);
  pixels.set(data);
  return {
    width,
    height,
    data: pixels,
    sourceWidth: source.width,
    sourceHeight: source.height,
  };
}
