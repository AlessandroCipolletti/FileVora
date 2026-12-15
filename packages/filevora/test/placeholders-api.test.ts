/**
 * 1.9.0 placeholder exposure on list/get/batch, delivery privacy, MCP (ADR 0041 step 05).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { projectFileDetail, projectFileSummary } from '../dist/mcp/project.js';
import { runWorker } from '../dist/worker/index.js';
import { workerConfigOptions } from '../dist/worker/supervisor.js';
import type { FileRecord } from '../dist/types/index.js';
import { isFileSdkError } from '../dist/errors/error.js';
import { startLocalStack } from './local-stack.ts';

const principal = { id: 'user-a', tenantId: 'tenant-a' };
const ctx = { principal };

const placeholderOpts = {
  placeholders: {
    enabled: true,
    formats: ['thumbhash'] as Array<'thumbhash' | 'blurhash'>,
    dominantColor: true,
    palette: false,
    pdf: 'existing' as const,
    inlineMaxBytes: 5_242_880,
  },
};

async function uploadPng(
  files: Awaited<ReturnType<typeof startLocalStack>>['files'],
  body: Buffer,
  name: string,
) {
  const session = await files.createUpload(
    {
      filename: name,
      mimeType: 'image/png',
      bytes: body.byteLength,
    },
    { principal },
  );
  await files.writePart(session.id, 1, body, { principal });
  return files.completeUpload(session.id, {}, { principal });
}

async function readyImage(
  files: Awaited<ReturnType<typeof startLocalStack>>['files'],
) {
  const body = await sharp({
    create: {
      width: 400,
      height: 300,
      channels: 3,
      background: { r: 20, g: 160, b: 90 },
    },
  })
    .png()
    .toBuffer();
  const record = await uploadPng(files, body, 'api.png');
  await files.process(record.id, {}, { principal });
  await runWorker({ once: true, options: workerConfigOptions(files.config) });
  const ready = await files.get(record.id, ctx);
  assert.equal(ready.processingState, 'ready');
  assert.ok(ready.placeholder?.thumbhash);
  assert.ok(ready.placeholder?.dominantColor);
  return ready;
}

test('list, get, and getMany expose placeholder from one content row', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-ph-api-'));
  const stack = await startLocalStack(dir, {
    dedup: { mode: 'share' },
    upload: { chunkBytes: 64 * 1024 },
    processing: { mode: 'worker', spawn: 'never' },
    defaults: {
      allowedMimeTypes: ['image/png'],
      maxFileBytes: 20 * 1024 * 1024,
    },
    publicBaseUrl: 'http://127.0.0.1:9',
    ...placeholderOpts,
  });
  try {
    const record = await readyImage(stack.files);
    const listed = await stack.files.list({ limit: 20 }, ctx);
    const hit = listed.items.find((item) => item.id === record.id);
    assert.ok(hit?.placeholder?.thumbhash);
    assert.equal(hit?.placeholder?.width, record.placeholder?.width);

    const batch = await stack.files.getMany([record.id], ctx);
    assert.equal(batch.length, 1);
    assert.ok(batch[0]!.placeholder?.dominantColor);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('private file placeholder is not exposed on delivery surfaces', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-ph-delivery-'));
  const stack = await startLocalStack(dir, {
    dedup: { mode: 'share' },
    processing: { mode: 'worker', spawn: 'never' },
    defaults: {
      allowedMimeTypes: ['image/png'],
      maxFileBytes: 20 * 1024 * 1024,
    },
    publicBaseUrl: 'http://127.0.0.1:9',
    ...placeholderOpts,
  });
  try {
    const record = await readyImage(stack.files);
    assert.ok(record.placeholder?.thumbhash);
    const delivery = await stack.files.getDeliveryUrls(
      record.id,
      { baseUrl: 'http://127.0.0.1:9' },
      ctx,
    );
    assert.ok(delivery.original?.url);
    assert.ok(!('placeholder' in delivery));
    assert.ok(!delivery.original || !('placeholder' in delivery.original));
    try {
      await stack.files.openPublic(record.id, '_original');
      assert.fail('expected DELIVERY_PRIVATE');
    } catch (error) {
      assert.ok(isFileSdkError(error));
      assert.equal(error.code, 'DELIVERY_PRIVATE');
    }
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP projection keeps colors and dimensions, not hash strings', () => {
  const record = {
    id: 'file_mcp',
    tenantId: 'tenant-a',
    ownerId: 'user-a',
    originalName: 'shot.png',
    parentId: null,
    displayName: 'file_mcp',
    declaredMime: 'image/png',
    detectedMime: 'image/png',
    bytes: 1,
    checksum: 'abc',
    visibility: 'private',
    uploadState: 'verified',
    processingState: 'ready',
    preset: null,
    metadata: {},
    attrs: {},
    tags: [],
    libraryHidden: false,
    textContent: null,
    pinned: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    deletedAt: null,
    variants: [],
    placeholder: {
      v: 1 as const,
      thumbhash: 'secret-thumb-bytes',
      blurhash: 'LEHV6nWB2yk8pyo0adR*.7kCMdnj',
      dominantColor: '#14a05a',
      isDark: false,
      textColor: '#000000',
      width: 400,
      height: 300,
      aspectRatio: 400 / 300,
      source: 'original' as const,
    },
  } as FileRecord;

  for (const project of [
    projectFileSummary(record),
    projectFileDetail(record),
  ]) {
    const raw = JSON.stringify(project);
    assert.ok(project.placeholder);
    assert.equal(project.placeholder!.dominantColor, '#14a05a');
    assert.equal(project.placeholder!.width, 400);
    assert.ok(!raw.includes('secret-thumb'));
    assert.ok(!raw.includes('LEHV6nWB'));
    assert.ok(!raw.includes('thumbhash'));
    assert.ok(!raw.includes('blurhash'));
  }
});
