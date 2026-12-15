import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import test from 'node:test';
import { createFilesHandler } from '../dist/http/index.js';
import { signArchiveToken } from '../dist/security/archive-token.js';
import { TEST_SIGNING_SECRETS } from './local-stack.ts';
import { startLocalStack } from './local-stack.ts';
import { expectRejectsCode, uploadPng } from './trash-helpers.ts';

const execFileAsync = promisify(execFile);

const principal = { id: 'user-a', tenantId: 'tenant-a' };

async function readStream(stream: Readable): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const chunk of stream) {
    parts.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(parts);
}

async function unzipListing(zipPath: string): Promise<string> {
  const { stdout } = await execFileAsync('python3', [
    '-c',
    `import sys, zipfile, zlib
z = zipfile.ZipFile(sys.argv[1])
print("\\n".join(z.namelist()))
for info in z.infolist():
    data = z.read(info.filename)
    print(f"CRC:{info.filename}:{zlib.crc32(data) & 0xffffffff}")`,
    zipPath,
  ]);
  return stdout;
}

test('archive mint + stream: ZIP validates and Content-Length matches', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-archive-stream-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const a = await uploadPng(stack.files, principal, {
      filename: 'alpha.png',
    });
    const b = await uploadPng(stack.files, principal, { filename: 'beta.png' });
    const grant = await stack.files.createArchive(
      {
        fileIds: [a.id, b.id],
        filename: 'export.zip',
        baseUrl: 'http://localhost/api',
      },
      { principal },
    );
    assert.equal(grant.fileCount, 2);
    assert.equal(grant.mode, 'stream');
    assert.ok(grant.totalBytes > 0);
    assert.ok(grant.url.includes('/content/archive/'));

    const status = await stack.files.getArchive(grant.archiveId, { principal });
    assert.equal(status.status, 'active');
    assert.equal(status.fileCount, 2);

    const token = grant.url.split('/content/archive/')[1] ?? '';
    const opened = await stack.files.openArchiveStream(token);
    assert.equal(opened.contentLength > 0, true);
    const bytes = await readStream(opened.stream);
    assert.equal(bytes.length, opened.contentLength);

    const zipPath = path.join(dir, 'out.zip');
    writeFileSync(zipPath, bytes);
    const listing = await unzipListing(zipPath);
    assert.match(listing, /alpha\.png/);
    assert.match(listing, /beta\.png/);
    assert.match(listing, /manifest\.json/);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('archive stream revalidation drops trashed files and recomputes length', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-archive-reval-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const keep = await uploadPng(stack.files, principal, {
      filename: 'keep.png',
    });
    const drop = await uploadPng(stack.files, principal, {
      filename: 'drop.png',
    });
    const grant = await stack.files.createArchive(
      { fileIds: [keep.id, drop.id], baseUrl: 'http://local' },
      { principal },
    );
    await stack.files.trash(drop.id, { principal });
    const token = grant.url.split('/content/archive/')[1] ?? '';
    const opened = await stack.files.openArchiveStream(token);
    const bytes = await readStream(opened.stream);
    assert.equal(bytes.length, opened.contentLength);
    const zipPath = path.join(dir, 'partial.zip');
    writeFileSync(zipPath, bytes);
    const listing = await unzipListing(zipPath);
    assert.match(listing, /keep\.png/);
    assert.doesNotMatch(listing, /drop\.png/);
    assert.match(listing, /manifest\.json/);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('archive tokens: expired and bad signature are refused', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-archive-token-'));
  const stack = await startLocalStack(dir);
  try {
    const file = await uploadPng(stack.files, principal);
    const grant = await stack.files.createArchive(
      { fileIds: [file.id], baseUrl: 'http://local' },
      { principal },
    );
    const token = grant.url.split('/content/archive/')[1] ?? '';
    const parts = token.split('.');
    const body = parts[0] ?? '';
    const tampered = `${body}.${'x'.repeat(43)}`;
    await expectRejectsCode(
      stack.files.openArchiveStream(tampered),
      'DELIVERY_BAD_SIGNATURE',
    );

    const expired = signArchiveToken(TEST_SIGNING_SECRETS[0]!, {
      archiveId: grant.archiveId,
      exp: Math.floor(Date.now() / 1000) - 60,
    });
    await expectRejectsCode(
      stack.files.openArchiveStream(expired),
      'DELIVERY_EXPIRED',
    );
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('archive limits: maxFiles and concurrent streams', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-archive-limits-'));
  const stack = await startLocalStack(dir, {
    archive: { maxFiles: 1, maxConcurrentPerTenant: 1 },
  });
  try {
    const a = await uploadPng(stack.files, principal, { filename: 'a.png' });
    const b = await uploadPng(stack.files, principal, { filename: 'b.png' });
    await expectRejectsCode(
      stack.files.createArchive({ fileIds: [a.id, b.id] }, { principal }),
      'ARCHIVE_TOO_LARGE',
    );

    const grant = await stack.files.createArchive(
      { fileIds: [a.id], baseUrl: 'http://local' },
      { principal },
    );
    const token = grant.url.split('/content/archive/')[1] ?? '';
    const first = await stack.files.openArchiveStream(token);
    const firstRead = (async () => {
      for await (const _chunk of first.stream) {
        // hold the stream open
      }
    })();
    await expectRejectsCode(
      stack.files.openArchiveStream(token),
      'RATE_LIMITED',
    );
    first.abort();
    await firstRead.catch(() => undefined);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP handler serves archive route before delivery token route', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-archive-http-'));
  const stack = await startLocalStack(dir);
  try {
    const file = await uploadPng(stack.files, principal);
    const grant = await stack.files.createArchive(
      { fileIds: [file.id], baseUrl: 'http://localhost' },
      { principal },
    );
    const handler = createFilesHandler({
      files: stack.files,
      authenticate: async () => null,
      authorize: async () => true,
      policy: async () => ({}),
    });
    const path = new URL(grant.url).pathname;
    const response = await handler(new Request(`http://localhost${path}`));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/zip');
    const len = Number(response.headers.get('content-length'));
    assert.ok(len > 0);
    const body = Buffer.from(await response.arrayBuffer());
    assert.equal(body.length, len);
    const hash = createHash('sha256').update(body).digest('hex');
    assert.ok(hash.length === 64);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('archive streaming RSS stays bounded on multi-file archive', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-archive-mem-'));
  const stack = await startLocalStack(dir);
  try {
    const ids: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      const file = await uploadPng(stack.files, principal, {
        filename: `f-${i}.png`,
      });
      ids.push(file.id);
    }
    const grant = await stack.files.createArchive(
      { fileIds: ids, baseUrl: 'http://local' },
      { principal },
    );
    const token = grant.url.split('/content/archive/')[1] ?? '';
    const opened = await stack.files.openArchiveStream(token);
    const start = process.memoryUsage.rss();
    let maxRss = start;
    let total = 0;
    for await (const chunk of opened.stream) {
      total += Buffer.isBuffer(chunk) ? chunk.length : chunk.byteLength;
      const rss = process.memoryUsage.rss();
      if (rss > maxRss) maxRss = rss;
    }
    assert.equal(total, opened.contentLength);
    const growthMb = (maxRss - start) / (1024 * 1024);
    assert.ok(
      growthMb < 48,
      `expected bounded RSS growth, saw ${growthMb.toFixed(1)} MiB`,
    );
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});
