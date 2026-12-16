import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  COMMON_CAMERA_RATIOS,
  LOG_TIE_EPS,
  SMART_CROP_RATIO_SETS,
  SQUARE_LN_EPS,
  chooseSmartRatio,
  commonSmartRatioTable,
  orientedSize,
  type SmartCropRatioId,
  type SmartCropRatioSet,
} from '../dist/smart-crop/ratio.js';
import type {
  AnalysisImage,
  FocusDetection,
  FocusDetector,
  SmartCropMetadata,
} from '../dist/smart-crop/types.js';

const SIXTEEN_NINE = {
  '1:1': '1:1',
  '5:4': '1:1',
  '4:5': '1:1',
  '4:3': '16:9',
  '3:4': '9:16',
  '3:2': '16:9',
  '2:3': '9:16',
  '16:10': '16:9',
  '10:16': '9:16',
  '16:9': '16:9',
  '9:16': '9:16',
  '2:1': '16:9',
  '1:2': '9:16',
  '21:9': '16:9',
  '9:21': '9:16',
} as const;

const FOUR_THREE = {
  '1:1': '1:1',
  '5:4': '4:3',
  '4:5': '3:4',
  '4:3': '4:3',
  '3:4': '3:4',
  '3:2': '4:3',
  '2:3': '3:4',
  '16:10': '4:3',
  '10:16': '3:4',
  '16:9': '4:3',
  '9:16': '3:4',
  '2:1': '4:3',
  '1:2': '3:4',
  '21:9': '4:3',
  '9:21': '3:4',
} as const;

const PORTRAIT_IDS = new Set<SmartCropRatioId>(['9:16', '3:4']);
const LANDSCAPE_IDS = new Set<SmartCropRatioId>(['16:9', '4:3']);

test('ratio constants and sets', () => {
  assert.equal(SQUARE_LN_EPS, 1e-3);
  assert.equal(LOG_TIE_EPS, 1e-4);
  assert.deepEqual(SMART_CROP_RATIO_SETS, ['16:9', '4:3']);
});

test('common camera ratios in the 16:9 set', () => {
  assert.deepEqual(commonSmartRatioTable('16:9'), SIXTEEN_NINE);
});

test('common camera ratios in the 4:3 set', () => {
  assert.deepEqual(commonSmartRatioTable('4:3'), FOUR_THREE);
});

test('4:3 and 3:4 tie toward the source orientation in the 16:9 set', () => {
  assert.equal(chooseSmartRatio(4, 3, '16:9'), '16:9');
  assert.equal(chooseSmartRatio(3, 4, '16:9'), '9:16');
  assert.equal(chooseSmartRatio(4000, 3000, '16:9'), '16:9');
  assert.equal(chooseSmartRatio(3000, 4000, '16:9'), '9:16');
});

test('the 4:3 set keeps 4:3 and maps 16:9 onto 4:3', () => {
  assert.equal(chooseSmartRatio(4, 3, '4:3'), '4:3');
  assert.equal(chooseSmartRatio(3, 4, '4:3'), '3:4');
  assert.equal(chooseSmartRatio(16, 9, '4:3'), '4:3');
  assert.equal(chooseSmartRatio(9, 16, '4:3'), '3:4');
});

test('the 4:3 set halfway point follows the source orientation', () => {
  const halfway = Math.sqrt(4 / 3);
  assert.equal(chooseSmartRatio(halfway, 1, '4:3'), '4:3');
  assert.equal(chooseSmartRatio(1, halfway, '4:3'), '3:4');
});

test('landscape never receives a portrait id, and portrait never a landscape id', () => {
  for (const set of SMART_CROP_RATIO_SETS) {
    for (const ratio of COMMON_CAMERA_RATIOS) {
      const chosen = chooseSmartRatio(ratio.width, ratio.height, set);
      if (ratio.width === ratio.height) {
        assert.equal(chosen, '1:1', `${set} ${ratio.name}`);
      } else if (ratio.width > ratio.height) {
        assert.equal(PORTRAIT_IDS.has(chosen), false, `${set} ${ratio.name}`);
      } else {
        assert.equal(LANDSCAPE_IDS.has(chosen), false, `${set} ${ratio.name}`);
      }
    }
  }
});

test('a square source only receives 1:1', () => {
  const sets: SmartCropRatioSet[] = ['16:9', '4:3'];
  for (const set of sets) {
    assert.equal(chooseSmartRatio(1000, 1000, set), '1:1');
    const near = 1000 * Math.exp(SQUARE_LN_EPS * 0.5);
    assert.equal(chooseSmartRatio(near, 1000, set), '1:1');
    assert.equal(chooseSmartRatio(1000, near, set), '1:1');
  }
});

test('4002×3000 stays 16:9, and a true log-distance tie does too', () => {
  assert.equal(chooseSmartRatio(4002, 3000, '16:9'), '16:9');

  // Shift toward square by LOG_TIE_EPS/4 in log space. 1:1 is strictly
  // closer, and the gap stays within LOG_TIE_EPS, so the orientation tie
  // still selects 16:9.
  assertOrientationTie(4000 * Math.exp(-LOG_TIE_EPS / 4), 3000, '16:9');

  // Integer pixels. Three pixels under exact 4:3 (80000×60000) and two
  // pixels over exact 3:4 (60000×80000) stay inside the tie. 3998×3000 does
  // not: that gap is about 1e-3 and choosing 1:1 is correct.
  assertOrientationTie(79997, 60000, '16:9');
  assertOrientationTie(60002, 80000, '9:16');
});

test('docs/smart-crop.md ratio table matches commonSmartRatioTable', () => {
  const markdown = readFileSync(
    path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../../docs/smart-crop.md',
    ),
    'utf8',
  );
  const lines = markdown.split('\n');
  const header = lines.findIndex((line) =>
    line.startsWith('| Source | 16:9 set | 4:3 set |'),
  );
  assert.ok(
    header >= 0,
    'docs/smart-crop.md is missing the common ratio table',
  );
  const table = new Map<string, { '16:9': string; '4:3': string }>();
  for (const line of lines.slice(header + 2)) {
    if (!line.startsWith('|')) break;
    const cells = line
      .split('|')
      .map((cell) => cell.trim())
      .filter((cell) => cell.length > 0);
    assert.equal(cells.length, 3, line);
    const source = cells[0];
    const sixteen = cells[1];
    const four = cells[2];
    assert.ok(source && sixteen && four, line);
    table.set(source, { '16:9': sixteen, '4:3': four });
  }
  assert.equal(table.size, COMMON_CAMERA_RATIOS.length);
  const sixteen = commonSmartRatioTable('16:9');
  const four = commonSmartRatioTable('4:3');
  for (const ratio of COMMON_CAMERA_RATIOS) {
    const row = table.get(ratio.name);
    assert.ok(row, ratio.name);
    assert.equal(row['16:9'], sixteen[ratio.name], `${ratio.name} 16:9`);
    assert.equal(row['4:3'], four[ratio.name], `${ratio.name} 4:3`);
  }
});

test('3998×3000 is outside LOG_TIE_EPS and chooses 1:1 in the 16:9 set', () => {
  const logSource = Math.log(3998 / 3000);
  const gap = Math.abs(
    Math.abs(logSource) - Math.abs(logSource - Math.log(16 / 9)),
  );
  assert.ok(gap > LOG_TIE_EPS);
  assert.equal(chooseSmartRatio(3998, 3000, '16:9'), '1:1');
});

test('orientedSize swaps orientation 6 before ratio selection', () => {
  const oriented = orientedSize(3000, 4000, 6);
  assert.deepEqual(oriented, { width: 4000, height: 3000 });
  assert.equal(
    chooseSmartRatio(oriented.width, oriented.height, '16:9'),
    '16:9',
  );
  assert.equal(chooseSmartRatio(3000, 4000, '16:9'), '9:16');
});

test('orientedSize swaps 5, 7, and 8, and leaves the others', () => {
  for (const orientation of [5, 7, 8]) {
    assert.deepEqual(orientedSize(3000, 4000, orientation), {
      width: 4000,
      height: 3000,
    });
  }
  for (const orientation of [undefined, 1, 2, 3, 4, 9]) {
    assert.deepEqual(orientedSize(3000, 4000, orientation), {
      width: 3000,
      height: 4000,
    });
  }
});

function assertOrientationTie(
  width: number,
  height: number,
  expected: '16:9' | '9:16',
) {
  const logSource = Math.log(width / height);
  const square = Math.abs(logSource);
  const oriented = Math.abs(
    logSource - Math.log(expected === '16:9' ? 16 / 9 : 9 / 16),
  );
  assert.ok(
    square < oriented,
    `${width}×${height} should be strictly closer to 1:1`,
  );
  assert.ok(
    oriented - square > 0 && oriented - square <= LOG_TIE_EPS,
    `${width}×${height} should stay inside the tie`,
  );
  assert.equal(chooseSmartRatio(width, height, '16:9'), expected);
}

test('metadata types match the smart-crop shape', () => {
  const focus: FocusDetection = {
    x: 0.5,
    y: 0.4,
    confidence: 0.8,
    source: 'smartcrop',
    box: { x: 0.1, y: 0.1, width: 0.8, height: 0.7 },
  };
  const metadata: SmartCropMetadata = {
    v: 1,
    ratio: '16:9',
    box: { x: 0.1, y: 0.1, width: 0.8, height: 0.7 },
    focus: { x: focus.x, y: focus.y, source: focus.source },
    trimmedArea: 0.25,
  };
  const image: AnalysisImage = {
    width: 8,
    height: 8,
    data: new Uint8Array(8 * 8 * 4),
    sourceWidth: 1600,
    sourceHeight: 900,
  };
  const detector: FocusDetector = async () => focus;
  assert.equal(metadata.ratio, '16:9');
  assert.equal(image.data.length, image.width * image.height * 4);
  assert.equal(typeof detector, 'function');
});
