import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { decode as refBlurDecode } from 'blurhash';
import { rgbaToThumbHash, thumbHashToDataURL } from 'thumbhash';
import {
  blurHashComponentCounts,
  rgbaToBlurHash,
} from '../dist/placeholders/blurhash.js';
import {
  placeholderStyle,
  placeholderToDataURL,
} from '../dist/client/placeholders/index.js';
import { PLACEHOLDER_ALGORITHM_VERSION } from '../dist/placeholders/types.js';
import { rgbaToThumbHashBase64 } from '../dist/placeholders/thumbhash.js';

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

function pngSizeFromDataUrl(dataUrl: string): {
  width: number;
  height: number;
} {
  assert.match(dataUrl, /^data:image\/png;base64,/);
  const buf = Buffer.from(
    dataUrl.slice('data:image/png;base64,'.length),
    'base64',
  );
  assert.equal(buf.readUInt32BE(0), 0x89504e47);
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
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

test('placeholderToDataURL thumbhash matches reference PNG size', () => {
  const width = 48;
  const height = 32;
  const rgba = solidRgba(width, height, 200, 80, 40);
  const thumbhash = rgbaToThumbHashBase64(width, height, rgba);
  const placeholder = {
    v: PLACEHOLDER_ALGORITHM_VERSION,
    thumbhash,
    width,
    height,
    aspectRatio: width / height,
    source: 'original' as const,
    dominantColor: '#c85028',
    textColor: '#ffffff',
  };
  const refUrl = thumbHashToDataURL(rgbaToThumbHash(width, height, rgba));
  const ours = placeholderToDataURL(placeholder);
  assert.match(ours, /^data:image\/png;base64,/);
  assert.equal(
    pngSizeFromDataUrl(ours).width,
    pngSizeFromDataUrl(refUrl).width,
  );
  assert.equal(
    pngSizeFromDataUrl(ours).height,
    pngSizeFromDataUrl(refUrl).height,
  );
});

test('placeholderToDataURL honors width for blurhash', () => {
  const width = 64;
  const height = 48;
  const rgba = solidRgba(width, height, 40, 120, 200);
  const { numX, numY } = blurHashComponentCounts(width, height);
  const blurhash = rgbaToBlurHash(width, height, rgba, numX, numY);
  const placeholder = {
    v: PLACEHOLDER_ALGORITHM_VERSION,
    blurhash,
    width,
    height,
    aspectRatio: width / height,
    source: 'original' as const,
  };
  const decodeW = 40;
  const url = placeholderToDataURL(placeholder, {
    format: 'blurhash',
    width: decodeW,
  });
  const size = pngSizeFromDataUrl(url);
  assert.equal(size.width, decodeW);
  assert.equal(size.height, Math.round(decodeW / placeholder.aspectRatio));
  const px = refBlurDecode(blurhash, size.width, size.height, 1);
  assert.equal(px.length, size.width * size.height * 4);
});

test('placeholderStyle returns dominant color and aspect ratio', () => {
  const placeholder = {
    v: PLACEHOLDER_ALGORITHM_VERSION,
    width: 100,
    height: 50,
    aspectRatio: 2,
    source: 'thumbnail' as const,
    dominantColor: '#112233',
  };
  assert.deepEqual(placeholderStyle(placeholder), {
    backgroundColor: '#112233',
    aspectRatio: 2,
  });
});

test('main client bundle excludes placeholder decoders', async () => {
  const decoderMarker = /blurHashToRGBA|thumbHashToRGBA|rgbaToPngDataURL/;
  for (const entry of ['src/client/index.ts', 'dist/client/index.js']) {
    const full = path.join(packageRoot, entry);
    if (!readFileSync(full, 'utf8').length) {
      assert.fail(`missing ${entry}`);
    }
    const result = await esbuild.build({
      absWorkingDir: packageRoot,
      entryPoints: [entry],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'browser',
      logLevel: 'silent',
    });
    const text = result.outputFiles[0]?.text ?? '';
    assert.doesNotMatch(text, decoderMarker, entry);
  }
  const sub = await esbuild.build({
    absWorkingDir: packageRoot,
    entryPoints: ['src/client/placeholders/index.ts'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    logLevel: 'silent',
  });
  const subText = sub.outputFiles[0]?.text ?? '';
  assert.match(subText, /thumbHashToRGBA/);
  assert.match(subText, /blurHashToRGBA/);
});
