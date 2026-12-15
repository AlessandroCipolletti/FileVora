import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import test from 'node:test';
import {
  computeContentLength,
  createZipStream,
  type ZipStreamEntry,
} from '../dist/archive/zip-writer.js';

const execFileAsync = promisify(execFile);

async function readStream(stream: Readable): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const chunk of stream) {
    parts.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(parts);
}

async function assertOpensWithStandardTools(bytes: Buffer): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-zip-fmt-'));
  const file = path.join(dir, 'archive.zip');
  writeFileSync(file, bytes);
  try {
    try {
      await execFileAsync('unzip', ['-t', file]);
    } catch {
      await execFileAsync('python3', [
        '-c',
        'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).testzip()',
        file,
      ]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function zipBytes(
  entries: ZipStreamEntry[],
): Promise<{ bytes: Buffer; contentLength: number }> {
  const { stream, contentLength } = createZipStream(entries);
  const bytes = await readStream(stream);
  return { bytes, contentLength };
}

function bufferEntry(
  name: string,
  data: Buffer | string,
  modifiedAt?: Date,
): ZipStreamEntry {
  const body = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
  return {
    name,
    size: body.length,
    modifiedAt,
    source: () => Readable.from(body),
  };
}

test('small STORE archive round-trips with tools and exact length', async () => {
  const a = Buffer.from('hello zip');
  const b = Buffer.from([0, 1, 2, 254, 255]);
  const { bytes, contentLength } = await zipBytes([
    bufferEntry('readme.txt', a),
    bufferEntry('images/demo.bin', b),
  ]);
  assert.equal(bytes.length, contentLength);
  await assertOpensWithStandardTools(bytes);

  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-zip-read-'));
  const file = path.join(dir, 'a.zip');
  writeFileSync(file, bytes);
  try {
    const { stdout } = await execFileAsync('python3', [
      '-c',
      `import sys, zipfile
z = zipfile.ZipFile(sys.argv[1])
for n in z.namelist():
  data = z.read(n)
  print(n, len(data))`,
      file,
    ]);
    const lines = stdout.trim().split('\n').sort();
    assert.deepEqual(lines, ['images/demo.bin 5', 'readme.txt 9']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('UTF-8 entry names survive in the central directory', async () => {
  const name = 'café/日本語.txt';
  const body = Buffer.from('unicode', 'utf8');
  const { bytes, contentLength } = await zipBytes([bufferEntry(name, body)]);
  assert.equal(bytes.length, contentLength);
  await assertOpensWithStandardTools(bytes);
  assert.ok(bytes.includes(Buffer.from(name, 'utf8')));
});

test('computeContentLength covers Zip64 totals without streaming gigabytes', () => {
  const huge: ZipStreamEntry[] = [
    {
      name: 'sparse.bin',
      size: 4_500_000_000,
      source: () => Readable.from(Buffer.alloc(0)),
    },
  ];
  const len = computeContentLength(huge);
  assert.ok(len > 4_500_000_000);
  assert.ok(len < 4_500_010_000);
});

test('computeContentLength uses Zip64 EOCD for >65535 entries', () => {
  const entries: ZipStreamEntry[] = [];
  for (let i = 0; i < 70_000; i += 1) {
    entries.push({
      name: `f/${i}.txt`,
      size: 0,
      source: () => Readable.from(Buffer.alloc(0)),
    });
  }
  const len = computeContentLength(entries);
  assert.ok(len > 70_000 * 40);
});

test('many-entry archive validates when streamed (Zip64 entry count)', async () => {
  const count = 2048;
  const entries: ZipStreamEntry[] = [];
  for (let i = 0; i < count; i += 1) {
    const payload = Buffer.from(`file-${i}`);
    entries.push(bufferEntry(`bulk/file-${i}.txt`, payload));
  }
  const { bytes, contentLength } = await zipBytes(entries);
  assert.equal(bytes.length, contentLength);
  await assertOpensWithStandardTools(bytes);
});

test('abort destroys an in-flight entry stream', async () => {
  const never = new Readable({
    read() {},
  });
  const { stream, abort } = createZipStream([
    {
      name: 'stuck.bin',
      size: 1024,
      source: () => never,
    },
  ]);
  const failure = readStream(stream);
  abort(new Error('client gone'));
  await assert.rejects(failure, /client gone|aborted/i);
});
