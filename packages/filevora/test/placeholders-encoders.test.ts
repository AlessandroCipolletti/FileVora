import assert from 'node:assert/strict';
import test from 'node:test';
import { decode as refBlurDecode, encode as refBlurEncode } from 'blurhash';
import { rgbaToThumbHash as refRgbaToThumbHash } from 'thumbhash';
import {
  blurHashComponentCounts,
  rgbaToBlurHash,
} from '../dist/placeholders/blurhash.js';
import { dominantColorFromRgba } from '../dist/placeholders/dominant.js';
import { paletteFromRgba } from '../dist/placeholders/palette.js';
import {
  rgbaToThumbHash,
  thumbHashBytesToBase64,
} from '../dist/placeholders/thumbhash.js';

const BLURHASH_MAX_CHANNEL_DELTA = 1;

type RgbaFixture = {
  name: string;
  width: number;
  height: number;
  rgba: Uint8Array;
};

function assertThumbHashMatchesReference(fixture: RgbaFixture) {
  const ours = rgbaToThumbHash(fixture.width, fixture.height, fixture.rgba);
  const ref = refRgbaToThumbHash(fixture.width, fixture.height, fixture.rgba);
  assert.equal(ours.length, ref.length, `${fixture.name}: ThumbHash length`);
  for (let i = 0; i < ours.length; i++) {
    assert.equal(ours[i], ref[i], `${fixture.name}: byte ${i}`);
  }
  const base64 = thumbHashBytesToBase64(ours);
  assert.match(base64, /^[A-Za-z0-9+/]+=*$/);
}

function assertBlurHashMatchesReference(fixture: RgbaFixture) {
  const { numX, numY } = blurHashComponentCounts(fixture.width, fixture.height);
  const ours = rgbaToBlurHash(
    fixture.width,
    fixture.height,
    fixture.rgba,
    numX,
    numY,
  );
  const ref = refBlurEncode(
    new Uint8ClampedArray(fixture.rgba),
    fixture.width,
    fixture.height,
    numX,
    numY,
  );
  const decodeW = Math.max(32, fixture.width);
  const decodeH = Math.max(32, fixture.height);
  const oursPx = refBlurDecode(ours, decodeW, decodeH, 1);
  const refPx = refBlurDecode(ref, decodeW, decodeH, 1);
  assert.equal(oursPx.length, refPx.length, `${fixture.name}: decode length`);
  for (let i = 0; i < oursPx.length; i++) {
    assert.ok(
      Math.abs(oursPx[i]! - refPx[i]!) <= BLURHASH_MAX_CHANNEL_DELTA,
      `${fixture.name}: channel delta at ${i}`,
    );
  }
}

function solidRgba(
  width: number,
  height: number,
  r: number,
  g: number,
  b: number,
  a = 255,
): Uint8Array {
  const out = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const p = i * 4;
    out[p] = r;
    out[p + 1] = g;
    out[p + 2] = b;
    out[p + 3] = a;
  }
  return out;
}

async function sharpFixtures(): Promise<RgbaFixture[]> {
  const sharp = (await import('sharp')).default;
  const fixtures: RgbaFixture[] = [];

  async function pushFromSharp(
    name: string,
    pipeline: ReturnType<typeof sharp>,
  ) {
    const { data, info } = await pipeline
      .resize(100, 100, { fit: 'inside', withoutEnlargement: true })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    fixtures.push({
      name,
      width: info.width,
      height: info.height,
      rgba: new Uint8Array(data),
    });
  }

  await pushFromSharp(
    'opaque',
    sharp({
      create: {
        width: 64,
        height: 48,
        channels: 4,
        background: { r: 200, g: 120, b: 40, alpha: 1 },
      },
    }),
  );

  await pushFromSharp(
    'alpha',
    sharp({
      create: {
        width: 40,
        height: 40,
        channels: 4,
        background: { r: 20, g: 180, b: 220, alpha: 0.5 },
      },
    }),
  );

  await pushFromSharp(
    'panorama',
    sharp({
      create: {
        width: 200,
        height: 40,
        channels: 4,
        background: { r: 90, g: 110, b: 130, alpha: 1 },
      },
    }),
  );

  await pushFromSharp(
    'tall',
    sharp({
      create: {
        width: 30,
        height: 180,
        channels: 4,
        background: { r: 140, g: 60, b: 200, alpha: 1 },
      },
    }),
  );

  fixtures.push({
    name: '1x1',
    width: 1,
    height: 1,
    rgba: solidRgba(1, 1, 128, 64, 32),
  });

  await pushFromSharp(
    'grayscale',
    sharp({
      create: {
        width: 50,
        height: 50,
        channels: 3,
        background: { r: 100, g: 100, b: 100 },
      },
    }),
  );

  const cmyk = await sharp({
    create: {
      width: 48,
      height: 32,
      channels: 3,
      background: { r: 220, g: 30, b: 80 },
    },
  })
    .jpeg({ quality: 90 })
    .toBuffer();
  await pushFromSharp('cmyk-jpeg', sharp(cmyk));

  await pushFromSharp(
    'png-16bit',
    sharp(
      Buffer.from(
        // 8×8 16-bit RGB PNG (generated offline; Sharp decodes to 8-bit RGBA for encoders).
        'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABPbGupAAAAGXRFWHRTb2Z0d2FyZQBBZG9iZSBJbWFnZVJlYWR5ccllPAAAADhJREFUeNpiYGD4z0AkYGRg+M+ABYwMDAxMjIyMjIwMDAwMjP8ZGP8zMP5nYPzPwPgfoR4DAAEGAE2hB8hqY6dVAAAAAElFTkSuQmCC',
        'base64',
      ),
    ),
  );

  try {
    await pushFromSharp(
      'heic',
      sharp({
        create: {
          width: 36,
          height: 28,
          channels: 3,
          background: { r: 70, g: 130, b: 210 },
        },
      }).heif({ compression: 'av1' }),
    );
  } catch {
    // Sharp HEIC/HEIF support varies by platform build.
  }

  const gif = await sharp({
    create: {
      width: 20,
      height: 20,
      channels: 4,
      background: { r: 255, g: 0, b: 120, alpha: 1 },
    },
  })
    .gif()
    .toBuffer();
  await pushFromSharp(
    'gif-first-frame',
    sharp(gif, { animated: true, page: 0 }),
  );

  return fixtures;
}

test('ThumbHash encoder matches reference bytes on fixtures', async () => {
  const fixtures = await sharpFixtures();
  assert.ok(fixtures.length >= 8, 'expected core fixtures');
  for (const fixture of fixtures) {
    assertThumbHashMatchesReference(fixture);
  }
});

test('BlurHash encoder matches reference decode within tolerance', async () => {
  const fixtures = await sharpFixtures();
  for (const fixture of fixtures) {
    assertBlurHashMatchesReference(fixture);
  }
});

test('blurHashComponentCounts uses 4×3 basis clamped to 1–9', () => {
  assert.deepEqual(blurHashComponentCounts(400, 100), { numX: 4, numY: 1 });
  assert.deepEqual(blurHashComponentCounts(100, 400), { numX: 4, numY: 9 });
  assert.deepEqual(blurHashComponentCounts(80, 80), { numX: 4, numY: 4 });
});

test('dominant color: solid fixtures and transparent pixels', () => {
  const dark = dominantColorFromRgba(2, 2, solidRgba(2, 2, 34, 34, 34));
  assert.ok(dark);
  assert.equal(dark.dominantColor, '#222222');
  assert.equal(dark.isDark, true);
  assert.equal(dark.textColor, '#ffffff');

  const light = dominantColorFromRgba(1, 1, solidRgba(1, 1, 240, 240, 240));
  assert.ok(light);
  assert.equal(light.isDark, false);
  assert.equal(light.textColor, '#000000');

  const transparent = dominantColorFromRgba(
    2,
    2,
    solidRgba(2, 2, 255, 0, 0, 0),
  );
  assert.equal(transparent, null);
});

test('palette returns weighted colors for opaque buffer', () => {
  const rgba = new Uint8Array(4 * 4 * 4);
  for (let i = 0; i < 8; i++) {
    const p = i * 4;
    rgba[p] = 200;
    rgba[p + 1] = 40;
    rgba[p + 2] = 40;
    rgba[p + 3] = 255;
  }
  for (let i = 8; i < 16; i++) {
    const p = i * 4;
    rgba[p] = 40;
    rgba[p + 1] = 100;
    rgba[p + 2] = 200;
    rgba[p + 3] = 255;
  }
  const palette = paletteFromRgba(4, 4, rgba, 2);
  assert.equal(palette.length, 2);
  assert.notEqual(palette[0]!.color, palette[1]!.color);
  const weightSum = palette[0]!.weight + palette[1]!.weight;
  assert.ok(Math.abs(weightSum - 1) < 0.05);
});
