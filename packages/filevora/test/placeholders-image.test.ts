import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import {
  computePlaceholder,
  displayAspectRatio,
} from '../dist/placeholders/compute.js';
import { getContentPlaceholder } from '../dist/placeholders/store.js';
import { openSqlite } from '../dist/metadata/sqlite.js';
import { runWorker } from '../dist/worker/index.js';
import { workerConfigOptions } from '../dist/worker/supervisor.js';
import { startLocalStack } from './local-stack.ts';

const principal = { id: 'user-a', tenantId: 'tenant-a' };

const placeholderConfig = {
  enabled: true,
  formats: ['thumbhash'] as Array<'thumbhash' | 'blurhash'>,
  dominantColor: true,
  palette: false,
  pdf: 'existing' as const,
  inlineMaxBytes: 5_242_880,
};

test('EXIF orientation 6 records portrait display dimensions', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-ph-img-'));
  const sourcePath = path.join(dir, 'oriented.jpg');
  try {
    await sharp({
      create: {
        width: 200,
        height: 100,
        channels: 3,
        background: { r: 40, g: 120, b: 200 },
      },
    })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toFile(sourcePath);
    const placeholder = await computePlaceholder({
      placeholders: placeholderConfig,
      maxPixels: 40_000_000,
      mime: 'image/jpeg',
      sourcePath,
    });
    assert.ok(placeholder);
    assert.equal(placeholder!.width, 100);
    assert.equal(placeholder!.height, 200);
    assert.equal(placeholder!.source, 'original');
    assert.equal(placeholder!.aspectRatio, displayAspectRatio(100, 200));
    assert.ok(placeholder!.thumbhash);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('image preset job stores placeholder_json on the content row', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-ph-worker-'));
  const stack = await startLocalStack(dir, {
    dedup: { mode: 'share' },
    upload: { chunkBytes: 64 * 1024 },
    processing: { mode: 'worker', spawn: 'never' },
    defaults: {
      allowedMimeTypes: ['image/png'],
      maxFileBytes: 20 * 1024 * 1024,
    },
  });
  const files = stack.files;
  try {
    const body = await sharp({
      create: {
        width: 320,
        height: 240,
        channels: 3,
        background: { r: 200, g: 80, b: 40 },
      },
    })
      .png()
      .toBuffer();
    const session = await files.createUpload(
      {
        filename: 'grid.png',
        mimeType: 'image/png',
        bytes: body.byteLength,
      },
      { principal },
    );
    await files.writePart(session.id, 1, body, { principal });
    const record = await files.completeUpload(session.id, {}, { principal });
    await files.process(record.id, {}, { principal });
    await runWorker({ once: true, options: workerConfigOptions(files.config) });
    const sql = openSqlite(path.join(dir, 'meta.sqlite'));
    try {
      const row = await sql.get<{ content_id: string | null }>(
        'SELECT content_id FROM filevora_assets WHERE id = ?',
        [record.id],
      );
      assert.ok(row?.content_id);
      const placeholder = await getContentPlaceholder(sql, row.content_id);
      assert.ok(placeholder);
      assert.equal(placeholder!.width, 320);
      assert.equal(placeholder!.height, 240);
      assert.equal(placeholder!.source, 'original');
      assert.ok(placeholder!.thumbhash);
    } finally {
      await sql.close();
    }
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});
