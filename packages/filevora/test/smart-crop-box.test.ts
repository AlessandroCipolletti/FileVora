import assert from 'node:assert/strict';
import test from 'node:test';
import {
  normalizeBox,
  smartCropBox,
  type SmartCropBoxResult,
  type SmartCropPixelBox,
} from '../dist/smart-crop/box.js';

function settled(result: SmartCropBoxResult): SmartCropPixelBox {
  assert.equal('skipped' in result, false);
  return result as SmartCropPixelBox;
}

function assertInside(
  box: SmartCropPixelBox,
  sourceWidth: number,
  sourceHeight: number,
) {
  for (const value of [box.x, box.y, box.width, box.height]) {
    assert.equal(value, Math.trunc(value));
    assert.ok(value >= 0);
  }
  assert.ok(box.x + box.width <= sourceWidth);
  assert.ok(box.y + box.height <= sourceHeight);
}

test('a wide source into 1:1 uses Bmax and does not zoom further', () => {
  const result = settled(smartCropBox(1600, 900, 1, 0.25, { x: 800, y: 450 }));
  assert.equal(result.width, 900);
  assert.equal(result.height, 900);
  assert.equal(result.grewForSd, false);
  assert.ok(result.trimmedArea > 0.25);
  assertInside(result, 1600, 900);
});

test('an exact 16:9 source trims within 0.01 of minTrim 0.25', () => {
  const sourceWidth = 1600;
  const sourceHeight = 900;
  const result = settled(
    smartCropBox(sourceWidth, sourceHeight, '16:9', 0.25, { x: 800, y: 450 }),
  );
  assert.ok(Math.abs(result.trimmedArea - 0.25) <= 0.01);
  assert.equal(
    result.trimmedArea,
    1 - (result.width * result.height) / (sourceWidth * sourceHeight),
  );
  assert.equal(result.grewForSd, false);
  assert.ok(result.width < sourceWidth);
  assertInside(result, sourceWidth, sourceHeight);
});

test('a top-left focus clamps the box to the origin', () => {
  const result = settled(smartCropBox(1600, 900, '16:9', 0.25, { x: 0, y: 0 }));
  assert.equal(result.x, 0);
  assert.equal(result.y, 0);
  assertInside(result, 1600, 900);
});

test('a bottom-right focus clamps the box flush with the far edges', () => {
  const sourceWidth = 1600;
  const sourceHeight = 900;
  const result = settled(
    smartCropBox(sourceWidth, sourceHeight, '16:9', 0.25, {
      x: sourceWidth,
      y: sourceHeight,
    }),
  );
  assert.ok(result.x > 0);
  assert.ok(result.y > 0);
  assert.equal(result.x + result.width, sourceWidth);
  assert.equal(result.y + result.height, sourceHeight);
  assert.equal(
    result.trimmedArea,
    1 - (result.width * result.height) / (sourceWidth * sourceHeight),
  );
  assertInside(result, sourceWidth, sourceHeight);
});

test('HD without sdMaxLong does not grow the box to 5000', () => {
  const result = settled(
    smartCropBox(5500, 5500, '1:1', 0.25, { x: 2750, y: 2750 }),
  );
  assert.equal(result.grewForSd, false);
  assert.ok(result.width < 5000);
  assert.ok(result.height < 5000);
  assert.ok(result.width < 5500);
  assertInside(result, 5500, 5500);
});

test('SD grows toward 640 when Bmax allows it and stops at Bmax when it does not', () => {
  const grown = settled(
    smartCropBox(700, 700, '1:1', 0.25, { x: 350, y: 350 }, 640),
  );
  assert.equal(grown.grewForSd, true);
  assert.equal(grown.width, 640);
  assert.equal(grown.height, 640);
  assertInside(grown, 700, 700);

  const capped = settled(
    smartCropBox(400, 400, '1:1', 0.25, { x: 200, y: 200 }, 640),
  );
  assert.equal(capped.width, 400);
  assert.equal(capped.height, 400);
  assert.equal(capped.grewForSd, true);
  assert.ok(capped.width <= 400);
  assert.ok(capped.height <= 400);
  assertInside(capped, 400, 400);

  const hd = settled(smartCropBox(700, 700, '1:1', 0.25, { x: 350, y: 350 }));
  assert.equal(hd.grewForSd, false);
  assert.ok(hd.width < 640);
  assert.ok(hd.height < 640);
});

test('a short side of 32 returns source-too-small', () => {
  assert.deepEqual(smartCropBox(32, 200, '1:1', 0.25, { x: 16, y: 100 }), {
    skipped: 'source-too-small',
  });
  assert.deepEqual(smartCropBox(200, 32, '16:9'), {
    skipped: 'source-too-small',
  });
  assert.equal('skipped' in smartCropBox(64, 64, '1:1'), false);
});

test('normalizeBox divides by the oriented source', () => {
  assert.deepEqual(
    normalizeBox({ x: 100, y: 50, width: 200, height: 100 }, 1000, 500),
    { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
  );
});
