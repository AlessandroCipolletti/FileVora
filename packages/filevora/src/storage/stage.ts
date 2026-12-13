import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ResolvedConfig } from '../config/load.js';
import type { StorageDriver } from '../types/index.js';

/** S3 driver for this config. Callers close it when they own it. */
export async function openStorage(
  storage: ResolvedConfig['storage'],
): Promise<StorageDriver> {
  const { createS3Storage } = await import('./s3.js');
  return createS3Storage(storage.s3);
}

export async function readAll(
  stream: ReadableStream<Uint8Array>,
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const step = await reader.read();
    if (step.done) break;
    chunks.push(step.value);
    total += step.value.byteLength;
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

/**
 * Local path for Sharp, FFmpeg, or PDFium.
 * S3 objects are copied into a temp file under `options.dir` (default `os.tmpdir()`).
 */
export async function materialize(
  storage: StorageDriver,
  key: string,
  options: { dir?: string } = {},
): Promise<{ path: string; cleanup: () => Promise<void> }> {
  if (storage.localPath) {
    return { path: storage.localPath(key), cleanup: async () => undefined };
  }
  const bytes = await readAll(await storage.getObject(key));
  const dir = mkdtempSync(
    path.join(options.dir ?? tmpdir(), 'filevora-object-'),
  );
  const file = path.join(dir, 'object');
  writeFileSync(file, bytes);
  return {
    path: file,
    cleanup: async () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Join part objects into one key. */
export async function concatStored(
  storage: StorageDriver,
  keys: string[],
  destinationKey: string,
): Promise<{ bytes: number; checksum: string }> {
  const hash = createHash('sha256');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (const key of keys) {
    const part = await readAll(await storage.getObject(key));
    hash.update(part);
    chunks.push(part);
    bytes += part.byteLength;
  }
  const body = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  await storage.putObject({ key: destinationKey, body });
  return { bytes, checksum: hash.digest('hex') };
}
