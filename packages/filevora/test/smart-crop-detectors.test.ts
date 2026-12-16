import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { analyzeImage } from '../dist/smart-crop/analyze.js';
import {
  ATTENTION_POINT_METHOD,
  attentionPointFromBuffer,
  createAttentionDetector,
} from '../dist/smart-crop/detectors/attention.js';
import {
  appendAttention,
  detectorFor,
  parseDetectorList,
  runFocusChain,
} from '../dist/smart-crop/detectors/chain.js';
import {
  ENTROPY_POINT_METHOD,
  createEntropyDetector,
  entropyPointFromBuffer,
} from '../dist/smart-crop/detectors/entropy.js';
import { createSmartcropDetector } from '../dist/smart-crop/detectors/smartcrop.js';
import type {
  AnalysisImage,
  FocusDetection,
} from '../dist/smart-crop/types.js';
import { isFileSdkError } from '../dist/errors/error.js';

function solid(width = 16, height = 12): AnalysisImage {
  const data = new Uint8Array(width * height * 4);
  for (let i = 3; i < data.length; i += 4) data[i] = 255;
  return {
    width,
    height,
    data,
    sourceWidth: width,
    sourceHeight: height,
  };
}

/** Flat mid-gray with one white disk. Long side is both width and height. */
function diskBuffer(longSide: number): {
  width: number;
  height: number;
  data: Uint8Array;
  cx: number;
  cy: number;
} {
  const width = longSide;
  const height = longSide;
  const cx = width * 0.32;
  const cy = height * 0.68;
  const radius = Math.max(4, longSide * 0.08);
  const data = new Uint8Array(width * height * 3);
  data.fill(128);
  const radiusSquared = radius * radius;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = x + 0.5 - cx;
      const dy = y + 0.5 - cy;
      if (dx * dx + dy * dy > radiusSquared) continue;
      const offset = (y * width + x) * 3;
      data[offset] = 255;
      data[offset + 1] = 255;
      data[offset + 2] = 255;
    }
  }
  return { width, height, data, cx, cy };
}

function rgbaFromRgb(
  rgb: Uint8Array,
  width: number,
  height: number,
): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = rgb[i * 3] ?? 0;
    rgba[i * 4 + 1] = rgb[i * 3 + 1] ?? 0;
    rgba[i * 4 + 2] = rgb[i * 3 + 2] ?? 0;
    rgba[i * 4 + 3] = 255;
  }
  return rgba;
}

/**
 * High-entropy grayscale texture in the top-left, smooth white disk in the
 * bottom-right. Texture luma stays in 0..80, under attention's 75% cut, so
 * the centroid can land on the disk while entropy lands in the texture.
 */
function textureAndDisk(longSide: number): {
  width: number;
  height: number;
  data: Uint8Array;
  cx: number;
  cy: number;
  textureWidth: number;
  textureHeight: number;
} {
  const width = longSide;
  const height = longSide;
  const data = new Uint8Array(width * height * 3);
  data.fill(128);
  const textureWidth = Math.floor(width * 0.4);
  const textureHeight = Math.floor(height * 0.4);
  for (let y = 0; y < textureHeight; y++) {
    for (let x = 0; x < textureWidth; x++) {
      let n = Math.imul(x + 1, 374761393) ^ Math.imul(y + 1, 668265263);
      n = Math.imul(n ^ (n >>> 13), 1274126177);
      const luma = (n >>> 0) % 81;
      const offset = (y * width + x) * 3;
      data[offset] = luma;
      data[offset + 1] = luma;
      data[offset + 2] = luma;
    }
  }
  const cx = width * 0.78;
  const cy = height * 0.78;
  const radius = Math.max(4, longSide * 0.12);
  const radiusSquared = radius * radius;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = x + 0.5 - cx;
      const dy = y + 0.5 - cy;
      if (dx * dx + dy * dy > radiusSquared) continue;
      const offset = (y * width + x) * 3;
      data[offset] = 255;
      data[offset + 1] = 255;
      data[offset + 2] = 255;
    }
  }
  return { width, height, data, cx, cy, textureWidth, textureHeight };
}

function distanceToDisk(
  point: { x: number; y: number },
  fixture: { width: number; height: number; cx: number; cy: number },
): number {
  return Math.hypot(
    point.x * fixture.width - fixture.cx,
    point.y * fixture.height - fixture.cy,
  );
}

test('analyzeImage caps the long side and keeps the oriented source size', async () => {
  const sharp = (await import('sharp')).default;
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-smart-crop-'));
  try {
    const input = path.join(dir, 'wide.png');
    await sharp({
      create: {
        width: 800,
        height: 200,
        channels: 3,
        background: { r: 10, g: 20, b: 30 },
      },
    })
      .png()
      .toFile(input);
    const image = await analyzeImage(sharp, input, 512);
    assert.equal(image.sourceWidth, 800);
    assert.equal(image.sourceHeight, 200);
    assert.equal(image.width, 512);
    assert.equal(image.height, 128);
    assert.equal(image.data.length, 512 * 128 * 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('smartcrop requests the exact box with minScale 1', async () => {
  const image: AnalysisImage = {
    width: 100,
    height: 50,
    data: new Uint8Array(100 * 50 * 4),
    sourceWidth: 200,
    sourceHeight: 100,
  };
  let seen: { width: number; height: number; minScale: number } | undefined;
  const detector = createSmartcropDetector(async (_image, options) => {
    seen = options;
    return {
      topCrop: { x: 10, y: 4, width: 70, height: 36, score: { total: 1.5 } },
    };
  });
  const found = await detector(image, { width: 40, height: 20 });
  assert.deepEqual(seen, { width: 40, height: 20, minScale: 1 });
  assert.ok(found?.box);
  assert.equal(found.source, 'smartcrop');
  assert.equal(found.confidence, 1.5);
  // 70 and 36 differ from the 40×20 request by more than 2 analysis pixels.
  // The detector still returns the center and the library box.
  assert.equal(found.box.x, (10 * 2) / 200);
  assert.equal(found.box.y, (4 * 2) / 100);
  assert.equal(found.box.width, (70 * 2) / 200);
  assert.equal(found.box.height, (36 * 2) / 100);
  assert.equal(found.x, found.box.x + found.box.width / 2);
  assert.equal(found.y, found.box.y + found.box.height / 2);
});

test('smartcrop is deterministic on the same RGBA buffer', async () => {
  const width = 400;
  const height = 300;
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = 30;
    data[i + 1] = 30;
    data[i + 2] = 30;
    data[i + 3] = 255;
  }
  for (let y = 40; y < 140; y++) {
    for (let x = 220; x < 340; x++) {
      const offset = (y * width + x) * 4;
      data[offset] = 240;
      data[offset + 1] = 200;
      data[offset + 2] = 40;
      data[offset + 3] = 255;
    }
  }
  const image: AnalysisImage = {
    width,
    height,
    data,
    sourceWidth: width,
    sourceHeight: height,
  };
  const detector = createSmartcropDetector();
  const request = { width: 80, height: 60 };
  const first = await detector(image, request);
  const second = await detector(image, request);
  assert.ok(first);
  assert.equal(first.source, 'smartcrop');
  assert.ok(first.box);
  assert.ok(first.x >= 0 && first.x <= 1);
  assert.ok(first.y >= 0 && first.y <= 1);
  assert.deepEqual(second, first);
});

test('a throwing smartcrop falls through to attention', async () => {
  const image = solid();
  const found = await runFocusChain({
    detectors: [
      async () => {
        throw new Error('smartcrop failed');
      },
      async () => ({ x: 0.2, y: 0.4, source: 'attention' }),
    ],
    image,
    request: { width: 8, height: 6 },
  });
  assert.deepEqual(found, { x: 0.2, y: 0.4, source: 'attention' });
});

test('a null detector falls through to the next one', async () => {
  const image = solid();
  const found = await runFocusChain({
    detectors: [
      async () => null,
      async () => ({ x: 0.5, y: 0.25, source: 'entropy' }),
    ],
    image,
    request: { width: 8, height: 6 },
  });
  assert.deepEqual(found, { x: 0.5, y: 0.25, source: 'entropy' });
});

test('attention centroid finds the white disk', async () => {
  // Raw attentionX/attentionY miss this fixture on Sharp 0.35 (issue 3675).
  assert.equal(ATTENTION_POINT_METHOD, 'luminance-centroid');
  const detector = createAttentionDetector();
  for (const longSide of [128, 256, 512, 1024]) {
    const fixture = diskBuffer(longSide);
    const helper = await attentionPointFromBuffer(fixture);
    assert.equal(helper?.method, 'luminance-centroid');
    const image: AnalysisImage = {
      width: fixture.width,
      height: fixture.height,
      data: rgbaFromRgb(fixture.data, fixture.width, fixture.height),
      sourceWidth: fixture.width,
      sourceHeight: fixture.height,
    };
    const found = await detector(image, { width: 32, height: 32 });
    assert.equal(found?.source, 'attention');
    assert.equal(found?.x, helper?.x);
    assert.equal(found?.y, helper?.y);
    assert.ok(found);
    const distance = distanceToDisk(found, fixture);
    const limit = 0.15 * Math.hypot(fixture.width, fixture.height);
    assert.ok(
      distance <= limit,
      `long side ${longSide}: distance ${distance.toFixed(2)} exceeds ${limit.toFixed(2)}`,
    );
  }
});

test('entropy and attention disagree on texture versus a bright disk', async () => {
  assert.equal(ENTROPY_POINT_METHOD, 'windowed-histogram');
  assert.notEqual(ENTROPY_POINT_METHOD, ATTENTION_POINT_METHOD);
  const attention = createAttentionDetector();
  const entropy = createEntropyDetector();
  for (const longSide of [128, 256, 512]) {
    const fixture = textureAndDisk(longSide);
    const image: AnalysisImage = {
      width: fixture.width,
      height: fixture.height,
      data: rgbaFromRgb(fixture.data, fixture.width, fixture.height),
      sourceWidth: fixture.width,
      sourceHeight: fixture.height,
    };
    const request = { width: 32, height: 32 };
    const attentionFound = await attention(image, request);
    const entropyFound = await entropy(image, request);
    const entropyAgain = await entropy(image, request);
    assert.equal(attentionFound?.source, 'attention');
    assert.equal(entropyFound?.source, 'entropy');
    assert.deepEqual(entropyAgain, entropyFound);
    assert.ok(attentionFound);
    assert.ok(entropyFound);
    const attentionPoint = await attentionPointFromBuffer(image, request);
    const entropyPoint = await entropyPointFromBuffer(image);
    assert.equal(attentionPoint?.method, 'luminance-centroid');
    assert.equal(entropyPoint?.method, ENTROPY_POINT_METHOD);
    assert.equal(attentionPoint?.x, attentionFound.x);
    assert.equal(attentionPoint?.y, attentionFound.y);
    assert.equal(entropyPoint?.x, entropyFound.x);
    assert.equal(entropyPoint?.y, entropyFound.y);
    const separation = Math.hypot(
      attentionFound.x - entropyFound.x,
      attentionFound.y - entropyFound.y,
    );
    assert.ok(
      separation > 0.25,
      `long side ${longSide}: separation ${separation.toFixed(3)} is not above 0.25`,
    );
    const distance = distanceToDisk(attentionFound, fixture);
    const limit = 0.15 * Math.hypot(fixture.width, fixture.height);
    assert.ok(
      distance <= limit,
      `long side ${longSide}: attention distance ${distance.toFixed(2)} exceeds ${limit.toFixed(2)}`,
    );
    assert.ok(
      entropyFound.x * fixture.width < fixture.textureWidth &&
        entropyFound.y * fixture.height < fixture.textureHeight,
      `long side ${longSide}: entropy (${entropyFound.x.toFixed(3)}, ${entropyFound.y.toFixed(3)}) is outside the texture`,
    );
  }
});

test('parseDetectorList keeps known tokens and appends attention once', () => {
  assert.deepEqual(parseDetectorList('smartcrop,attention'), [
    'smartcrop',
    'attention',
  ]);
  assert.deepEqual(appendAttention(parseDetectorList('smartcrop,attention')), [
    'smartcrop',
    'attention',
  ]);
  assert.deepEqual(appendAttention(parseDetectorList('entropy')), [
    'entropy',
    'attention',
  ]);
  assert.deepEqual(appendAttention(parseDetectorList('attention,entropy')), [
    'attention',
    'entropy',
  ]);
  assert.deepEqual(parseDetectorList('faces,descriptions'), [
    'faces',
    'descriptions',
  ]);
});

test('parseDetectorList rejects an unknown token', () => {
  for (const value of ['nope', 'smartcrop,nope']) {
    assert.throws(
      () => parseDetectorList(value),
      (error: unknown) =>
        isFileSdkError(error) && error.code === 'INVALID_CONFIG',
    );
  }
});

test('faces and descriptions parse and return null', async () => {
  const image = solid();
  const request = { width: 8, height: 8 };
  assert.equal(await detectorFor('faces')(image, request), null);
  assert.equal(await detectorFor('descriptions')(image, request), null);
  assert.deepEqual(appendAttention(parseDetectorList('faces')), [
    'faces',
    'attention',
  ]);
});

test('smartcrop has no transitive dependencies', () => {
  const require = createRequire(new URL('../package.json', import.meta.url));
  const filevora = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { dependencies?: Record<string, string> };
  assert.equal(typeof filevora.dependencies?.smartcrop, 'string');
  const pkgPath = require.resolve('smartcrop/package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
    license?: string;
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
    files?: string[];
  };
  assert.equal(pkg.license, 'MIT');
  assert.deepEqual(pkg.dependencies ?? {}, {});
  assert.deepEqual(pkg.optionalDependencies ?? {}, {});
  assert.deepEqual(pkg.peerDependencies ?? {}, {});
  const native = (pkg.files ?? []).filter(
    (file) => file.endsWith('.node') || file.includes('binding.gyp'),
  );
  assert.deepEqual(native, []);
});

test('runFocusChain returns null when every detector misses', async () => {
  const found: FocusDetection | null = await runFocusChain({
    detectors: [async () => null, async () => null],
    image: solid(),
    request: { width: 4, height: 4 },
  });
  assert.equal(found, null);
});
