import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { webcrypto } from 'node:crypto';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import esbuild from 'esbuild';
import { sha256HexFromBlob } from '../dist/client/sha256.js';

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

test('chunked client sha256 matches Web Crypto for multi-chunk input', async () => {
  const size = 600_000;
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i += 1) bytes[i] = i % 251;
  const blob = new Blob([bytes]);
  const expected = createHash('sha256').update(bytes).digest('hex');
  const subtle = webcrypto.subtle;
  const subtleDigest = await subtle.digest('SHA-256', bytes);
  const subtleHex = [...new Uint8Array(subtleDigest)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  assert.equal(subtleHex, expected);
  const chunked = await sha256HexFromBlob(blob, { chunkSize: 64 * 1024 });
  assert.equal(chunked, expected);
});

test('client entry bundle does not import node built-ins', async () => {
  const forbidden = /from ["']node:|require\(["']node:/;
  const result = await esbuild.build({
    absWorkingDir: packageRoot,
    entryPoints: ['src/client/index.ts'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    logLevel: 'silent',
  });
  const text = result.outputFiles[0]?.text ?? '';
  assert.ok(text.length > 0);
  assert.doesNotMatch(text, forbidden);
});
