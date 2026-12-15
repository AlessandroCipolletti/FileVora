/**
 * Target-ratio selection for smart crop. Pure: pixels in, a ratio id out.
 * Callers pass dimensions that are already oriented.
 */

export const SMART_CROP_RATIO_SETS = ['16:9', '4:3'] as const;

export type SmartCropRatioSet = (typeof SMART_CROP_RATIO_SETS)[number];

/** `|ln(width/height)|` below this is square, and the only target is `1:1`. */
export const SQUARE_LN_EPS = 1e-3;

/** Two log-space distances within this are a tie. */
export const LOG_TIE_EPS = 1e-4;

export type SmartCropRatioId = '16:9' | '9:16' | '1:1' | '4:3' | '3:4';

type RatioTarget = { id: SmartCropRatioId; value: number };

const RATIO_SET_TARGETS: Record<SmartCropRatioSet, readonly RatioTarget[]> = {
  '16:9': [
    { id: '16:9', value: 16 / 9 },
    { id: '9:16', value: 9 / 16 },
    { id: '1:1', value: 1 },
  ],
  '4:3': [
    { id: '4:3', value: 4 / 3 },
    { id: '3:4', value: 3 / 4 },
    { id: '1:1', value: 1 },
  ],
};

const RATIO_ID_VALUE: Record<SmartCropRatioId, number> = {
  '1:1': 1,
  '16:9': 16 / 9,
  '9:16': 9 / 16,
  '4:3': 4 / 3,
  '3:4': 3 / 4,
};

/** Width / height for a ratio id. */
export function smartCropRatioValue(ratio: SmartCropRatioId): number {
  return RATIO_ID_VALUE[ratio];
}

/**
 * Common camera ratios, landscape and portrait. The doc table is
 * `commonSmartRatioTable`, which calls `chooseSmartRatio`.
 */
export const COMMON_CAMERA_RATIOS = [
  { name: '1:1', width: 1, height: 1 },
  { name: '5:4', width: 5, height: 4 },
  { name: '4:5', width: 4, height: 5 },
  { name: '4:3', width: 4, height: 3 },
  { name: '3:4', width: 3, height: 4 },
  { name: '3:2', width: 3, height: 2 },
  { name: '2:3', width: 2, height: 3 },
  { name: '16:10', width: 16, height: 10 },
  { name: '10:16', width: 10, height: 16 },
  { name: '16:9', width: 16, height: 9 },
  { name: '9:16', width: 9, height: 16 },
  { name: '2:1', width: 2, height: 1 },
  { name: '1:2', width: 1, height: 2 },
  { name: '21:9', width: 21, height: 9 },
  { name: '9:21', width: 9, height: 21 },
] as const;

export type CommonCameraRatioName =
  (typeof COMMON_CAMERA_RATIOS)[number]['name'];

/**
 * Pick the target in `set` closest to `width / height` in log space.
 * A square source only sees `1:1`. Landscape never sees a portrait target,
 * and portrait never sees a landscape target. On a tie within `LOG_TIE_EPS`,
 * the target whose orientation matches the source wins.
 */
export function chooseSmartRatio(
  width: number,
  height: number,
  set: SmartCropRatioSet,
): SmartCropRatioId {
  const source = width / height;
  const logSource = Math.log(source);
  if (Math.abs(logSource) < SQUARE_LN_EPS) return '1:1';

  const landscape = source > 1;
  let best: { id: SmartCropRatioId; distance: number } | undefined;

  for (const target of RATIO_SET_TARGETS[set]) {
    if (!targetVisible(target.value, landscape)) continue;
    const distance = Math.abs(logSource - Math.log(target.value));
    if (!best || distance < best.distance) {
      best = { id: target.id, distance };
    }
  }

  if (!best) return '1:1';

  let matched: SmartCropRatioId | undefined;
  for (const target of RATIO_SET_TARGETS[set]) {
    if (!targetVisible(target.value, landscape)) continue;
    const distance = Math.abs(logSource - Math.log(target.value));
    if (distance - best.distance > LOG_TIE_EPS) continue;
    if (landscape ? target.value > 1 : target.value < 1) {
      matched = target.id;
    }
  }

  return matched ?? best.id;
}

function targetVisible(value: number, landscape: boolean): boolean {
  if (value === 1) return true;
  return landscape ? value > 1 : value < 1;
}

/**
 * Display size after EXIF orientation. Orientations 5, 6, 7, and 8 swap
 * stored width and height. Other values, including a missing one, do not.
 */
export function orientedSize(
  width: number,
  height: number,
  orientation: number | undefined,
): { width: number; height: number } {
  if (
    orientation === 5 ||
    orientation === 6 ||
    orientation === 7 ||
    orientation === 8
  ) {
    return { width: height, height: width };
  }
  return { width, height };
}

/** Source name → chosen ratio id. Produced by `chooseSmartRatio`. */
export function commonSmartRatioTable(
  set: SmartCropRatioSet,
): Record<CommonCameraRatioName, SmartCropRatioId> {
  const table = {} as Record<CommonCameraRatioName, SmartCropRatioId>;
  for (const ratio of COMMON_CAMERA_RATIOS) {
    table[ratio.name] = chooseSmartRatio(ratio.width, ratio.height, set);
  }
  return table;
}
