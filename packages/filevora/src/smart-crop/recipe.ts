/**
 * Recipe identity for a smart version. The integer `recipe_version` column
 * cannot hold the ratio or the detector list, so those live in `recipe_id`.
 */
import type { SmartCropRatioSet } from './ratio.js';

export const SMART_CROP_RECIPE_VERSION = 1;

/**
 * `smart-crop/v1/${ratioSet}/${minTrim}/${detectorChain}`.
 * A manual point appends `/m/${x}/${y}` so it does not reuse the automatic row.
 * `minTrim` is `Number(minTrim.toFixed(4))` so `0.25` stays `0.25`.
 */
export function smartCropRecipeId(
  options: {
    ratioSet: SmartCropRatioSet;
    minTrim: number;
    detectors: readonly string[];
  },
  manualPoint?: { x: number; y: number },
): string {
  const minTrim = Number(options.minTrim.toFixed(4));
  const chain = options.detectors.join(',');
  const base = `smart-crop/v1/${options.ratioSet}/${minTrim}/${chain}`;
  if (!manualPoint) return base;
  return `${base}/m/${manualPoint.x.toFixed(4)}/${manualPoint.y.toFixed(4)}`;
}
