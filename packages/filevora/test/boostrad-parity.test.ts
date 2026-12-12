import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FileSdkError } from '../dist/errors/error.js';
import { createFilesHandler } from '../dist/http/index.js';
import { isAudioOnlyProbe } from '../dist/processors/ffmpeg.js';
import { pngFromHeic } from '../dist/processors/image.js';
import { readDeliveryCache } from '../dist/security/delivery-cache.js';
import { type Files } from '../dist/server/index.js';
import { samplePng } from '../dist/testing/index.js';
import { startLocalStack } from './local-stack.ts';
import type { FileRecord } from '../dist/types/index.js';
import sharp from 'sharp';

async function upload(
  files: Files,
  body: Uint8Array,
  filename: string,
  mimeType: string,
  extra: { metadata?: Record<string, string>; preset?: string } = {},
): Promise<FileRecord> {
  const session = await files.createUpload(
    {
      filename,
      mimeType,
      bytes: body.byteLength,
      ...(extra.metadata ? { metadata: extra.metadata } : {}),
      ...(extra.preset ? { preset: extra.preset } : {}),
    },
    { principal },
  );
  await files.writePart(session.id, 1, body, { principal });
  return files.completeUpload(session.id, {}, { principal });
}

const principal = { id: 'user-a', tenantId: 'workspace-a' };
const other = { id: 'user-b', tenantId: 'workspace-a' };

function codeOf(error: unknown): string {
  assert.ok(error instanceof FileSdkError);
  return error.code;
}

async function openStored(dir: string) {
  return startLocalStack(dir, {
    upload: { chunkBytes: 64 * 1024 },
    signingSecrets: ['test-signing-secret-value'],
  });
}

test('host attrs merge, replace, and reject reserved keys', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-attrs-'));
  const stack = await openStored(dir);
  const files = stack.files;
  try {
    const uploaded = await upload(files, samplePng(), 'dot.png', 'image/png', {
      metadata: { source: 'uploaded', campaign: 'spring' },
    });
    assert.equal(uploaded.attrs.source, 'uploaded');
    assert.equal(uploaded.metadata.source, 'uploaded');
    const merged = await files.patchAttrs(
      uploaded.id,
      { campaign: 'summer', owner: 'ada' },
      { principal },
    );
    assert.equal(merged.attrs.campaign, 'summer');
    assert.equal(merged.attrs.source, 'uploaded');
    assert.equal(merged.attrs.owner, 'ada');
    const replaced = await files.patchAttrs(
      uploaded.id,
      { source: 'generated' },
      { principal },
      'replace',
    );
    assert.deepEqual(replaced.attrs, { source: 'generated' });
    await assert.rejects(
      files.patchAttrs(uploaded.id, { filevoraSource: 'nope' }, { principal }),
      (error: unknown) => codeOf(error) === 'INVALID_CONFIG',
    );
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('manual tags do not need a Gemini key and survive a merge policy', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-tags-'));
  const stack = await openStored(dir);
  const files = stack.files;
  try {
    const uploaded = await upload(files, samplePng(), 'dot.png', 'image/png');
    const tagged = await files.replaceTags(
      uploaded.id,
      [{ tag: 'hero' }, { tag: 'spring', category: 'subject' }],
      { principal },
    );
    assert.deepEqual(
      tagged.tags.map((tag) => `${tag.category}:${tag.tag}`).sort(),
      ['custom:hero', 'subject:spring'],
    );
    const listed = await files.list({ tags: 'hero' }, { principal });
    assert.equal(listed.items[0]?.id, uploaded.id);
    const added = await files.addTags(uploaded.id, [{ tag: 'cover' }], {
      principal,
    });
    assert.equal(
      added.tags.some((tag) => tag.tag === 'cover'),
      true,
    );
    const removed = await files.removeTags(uploaded.id, [{ tag: 'hero' }], {
      principal,
    });
    assert.equal(
      removed.tags.some((tag) => tag.tag === 'hero'),
      false,
    );
    assert.equal(
      removed.tags.some((tag) => tag.tag === 'spring'),
      true,
    );
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('favorites and library hide are per principal and list-aware', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-fav-'));
  const stack = await openStored(dir);
  const files = stack.files;
  try {
    const uploaded = await upload(files, samplePng(), 'dot.png', 'image/png');
    const saved = await files.setFavorite(uploaded.id, true, { principal });
    assert.equal(saved.favorited, true);
    const mine = await files.list({ favorited: true }, { principal });
    assert.equal(mine.items[0]?.id, uploaded.id);
    const theirs = await files.list({ favorited: true }, { principal: other });
    assert.equal(theirs.items.length, 0);
    await files.setLibraryHidden(uploaded.id, true, { principal });
    const hidden = await files.list({}, { principal });
    assert.equal(
      hidden.items.some((item) => item.id === uploaded.id),
      false,
    );
    const included = await files.list({ includeHidden: true }, { principal });
    assert.equal(
      included.items.some((item) => item.id === uploaded.id),
      true,
    );
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('text assets have no encode job and are listed as text', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-text-'));
  const stack = await openStored(dir);
  const files = stack.files;
  try {
    const note = await files.createTextFile(
      { text: 'hello library', name: 'note.txt', attrs: { source: 'note' } },
      { principal },
    );
    assert.equal(note.textContent, 'hello library');
    assert.equal(note.bytes, Buffer.byteLength('hello library', 'utf8'));
    assert.equal(note.processingState, 'ready');
    assert.equal(note.attrs.source, 'note');
    const listed = await files.list({ type: 'text' }, { principal });
    assert.equal(listed.items[0]?.id, note.id);
    const ticket = await files.mintDownloadTicket(note.id, {}, { principal });
    const handler = createFilesHandler({
      files,
      authenticate: async () => principal,
      authorize: async () => true,
      policy: async () => ({}),
    });
    const response = await handler(new Request(ticket.url));
    assert.equal(response.status, 200);
    assert.match(
      response.headers.get('content-disposition') ?? '',
      /attachment/,
    );
    assert.equal(await response.text(), 'hello library');
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('media-library publishes HD PNG plus STD and SD WebP', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-ladder-'));
  const stack = await openStored(dir);
  const files = stack.files;
  try {
    const wide = await sharp({
      create: {
        width: 800,
        height: 400,
        channels: 3,
        background: { r: 20, g: 80, b: 40 },
      },
    })
      .png()
      .toBuffer();
    const uploaded = await upload(
      files,
      new Uint8Array(wide),
      'wide.png',
      'image/png',
      { preset: 'media-library' },
    );
    const names = uploaded.variants.map((variant) => variant.name).sort();
    assert.deepEqual(names, ['HD', 'SD', 'STD']);
    const hd = uploaded.variants.find((variant) => variant.name === 'HD');
    assert.equal(hd?.mimeType, 'image/png');
    const sd = uploaded.variants.find((variant) => variant.name === 'SD');
    assert.equal(sd?.mimeType, 'image/webp');
    assert.ok((sd?.width ?? 0) <= 640);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('proxy URLs are inline and download tickets are attachments', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-delivery-'));
  const stack = await openStored(dir);
  const files = stack.files;
  try {
    const uploaded = await upload(files, samplePng(), 'dot.png', 'image/png');
    const proxy = await files.signProxyUrl(
      uploaded.id,
      { baseUrl: 'http://files.test' },
      { principal },
    );
    assert.match(proxy.url, /\/content\//);
    const handler = createFilesHandler({
      files,
      authenticate: async () => principal,
      authorize: async () => true,
      policy: async () => ({}),
    });
    const inline = await handler(new Request(proxy.url));
    assert.match(inline.headers.get('content-disposition') ?? '', /^inline/);
    const ticket = await files.mintDownloadTicket(
      uploaded.id,
      { filename: 'dot.png', baseUrl: 'http://files.test' },
      { principal },
    );
    const download = await handler(new Request(ticket.url));
    assert.match(
      download.headers.get('content-disposition') ?? '',
      /attachment/,
    );
    assert.match(download.headers.get('content-disposition') ?? '', /dot\.png/);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('remote import stores host attrs and stays off YouTube', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-remote-attrs-'));
  const png = Buffer.from(samplePng());
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'image/png' });
    response.end(png);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const stack = await startLocalStack(dir, {
    upload: { chunkBytes: 64 * 1024 },
    remote: { allowPrivate: true, allowedPorts: [port] },
  });
  const files = stack.files;
  try {
    const created = await files.createFromUrl(
      {
        url: `http://127.0.0.1:${port}/dot.png`,
        attrs: { source: 'imported' },
      },
      { principal },
    );
    assert.equal(created.attrs.source, 'imported');
    assert.equal(created.metadata.filevoraSource, 'remote-url');
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('audio-only probes and non-HEIC images are recognised', async () => {
  assert.equal(
    isAudioOnlyProbe({ durationMs: 1000, audioCodec: 'opus' }),
    true,
  );
  assert.equal(
    isAudioOnlyProbe({
      durationMs: 1000,
      videoCodec: 'vp9',
      audioCodec: 'opus',
    }),
    true,
  );
  assert.equal(
    isAudioOnlyProbe({
      durationMs: 1000,
      videoCodec: 'h264',
      width: 64,
      height: 64,
      audioCodec: 'aac',
    }),
    false,
  );
  const png = path.join(tmpdir(), `filevora-not-heic-${Date.now()}.png`);
  await sharp({
    create: {
      width: 2,
      height: 2,
      channels: 3,
      background: { r: 1, g: 2, b: 3 },
    },
  })
    .png()
    .toFile(png);
  const loaded = (await import('sharp')).default;
  const prepared = await pngFromHeic(loaded, png);
  assert.equal(prepared.path, png);
  prepared.cleanup();
  rmSync(png, { force: true });
  const previous = process.env.FILEVORA_DELIVERY_URL_CACHE_ENABLED;
  process.env.FILEVORA_DELIVERY_URL_CACHE_ENABLED = 'false';
  assert.equal(await readDeliveryCache('filevora:delivery:unused'), null);
  if (previous === undefined)
    delete process.env.FILEVORA_DELIVERY_URL_CACHE_ENABLED;
  else process.env.FILEVORA_DELIVERY_URL_CACHE_ENABLED = previous;
});
