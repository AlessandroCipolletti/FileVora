import type { SmartCropRatioId } from './ratio.js';

/** Where a focus point or box came from. */
export type SmartCropFocusSource =
  | 'smartcrop'
  | 'attention'
  | 'entropy'
  | 'faces'
  | 'descriptions'
  | 'host'
  | 'manual';

/**
 * One oriented RGBA analysis image. `data.length` is `width * height * 4`.
 * `sourceWidth` and `sourceHeight` are the oriented source pixels.
 */
export interface AnalysisImage {
  width: number;
  height: number;
  /** RGBA, length width * height * 4. */
  data: Uint8Array;
  sourceWidth: number;
  sourceHeight: number;
}

/**
 * Focus on the oriented source, origin top-left.
 * `x`, `y`, and `box` are normalized to that source (0..1), not pixels.
 */
export interface FocusDetection {
  x: number;
  y: number;
  confidence?: number;
  box?: { x: number; y: number; width: number; height: number };
  source: SmartCropFocusSource;
}

export type FocusDetector = (
  image: AnalysisImage,
  request: { width: number; height: number },
) => Promise<FocusDetection | null>;

/** Crop rectangle normalized to the oriented source. */
export interface SmartCropBoxNorm {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Public `crop` metadata stored on a smart version. */
export interface SmartCropMetadata {
  v: 1;
  ratio: SmartCropRatioId;
  box: SmartCropBoxNorm;
  focus: { x: number; y: number; source: SmartCropFocusSource };
  trimmedArea: number;
}
