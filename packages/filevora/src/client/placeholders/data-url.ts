import type { Placeholder } from '../../placeholders/types.js';
import type { PlaceholderFormat } from '../../placeholders/types.js';
import { blurHashToRGBA } from './blurhash-decode.js';
import { rgbaToPngDataURL } from './png.js';
import {
  scaleRgba,
  thumbHashBase64ToBytes,
  thumbHashToRGBA,
} from './thumbhash-decode.js';

export type PlaceholderToDataURLOptions = {
  format?: PlaceholderFormat;
  /** Decode width in pixels (height follows `placeholder.aspectRatio`). */
  width?: number;
};

function decodeDimensions(
  placeholder: Placeholder,
  width?: number,
): { width: number; height: number } {
  const w = width ?? Math.max(32, Math.min(placeholder.width, 100));
  const h = Math.max(1, Math.round(w / placeholder.aspectRatio));
  return { width: w, height: h };
}

function pickFormat(
  placeholder: Placeholder,
  format?: PlaceholderFormat,
): PlaceholderFormat {
  if (format) {
    if (format === 'thumbhash' && !placeholder.thumbhash) {
      throw new Error('placeholder has no thumbhash');
    }
    if (format === 'blurhash' && !placeholder.blurhash) {
      throw new Error('placeholder has no blurhash');
    }
    return format;
  }
  if (placeholder.thumbhash) return 'thumbhash';
  if (placeholder.blurhash) return 'blurhash';
  throw new Error('placeholder has no thumbhash or blurhash');
}

/** Decodes a stored placeholder hash to a PNG `data:` URL (browser-safe). */
export function placeholderToDataURL(
  placeholder: Placeholder,
  options: PlaceholderToDataURLOptions = {},
): string {
  const format = pickFormat(placeholder, options.format);
  if (format === 'thumbhash') {
    const hash = thumbHashBase64ToBytes(placeholder.thumbhash!);
    let { width, height, rgba } = thumbHashToRGBA(hash);
    if (options.width !== undefined && options.width !== width) {
      const scaled = scaleRgba(width, height, rgba, options.width);
      width = scaled.width;
      height = scaled.height;
      rgba = scaled.rgba;
    }
    return rgbaToPngDataURL(width, height, rgba);
  }

  const { width, height } = decodeDimensions(placeholder, options.width);
  const rgba = blurHashToRGBA(placeholder.blurhash!, width, height, 1);
  return rgbaToPngDataURL(width, height, rgba);
}
