/**
 * Smart versions written through the media-library and web-optimized encoders.
 * The worker forwards ResolvedConfig.smartCrop. Flag off omits the argument.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runDoctor } from '../dist/diagnostics/doctor.js';
import { sha256 } from '../dist/ids.js';
import { hostSql } from '../dist/metadata/host-sql.js';
import { openSqlite, type Sql } from '../dist/metadata/sqlite.js';
import {
  encodeWebOptimizedImage,
  loadSharp,
  publishImagePreset,
} from '../dist/processors/image.js';
import {
  encodeMediaLibraryImage,
  publishMediaLibrary,
} from '../dist/processors/media-library.js';
import { smartCropBox } from '../dist/smart-crop/box.js';
import { withDetectorOverrides } from '../dist/smart-crop/detectors/chain.js';
import {
  SMART_CROP_RECIPE_VERSION,
  smartCropRecipeId,
} from '../dist/smart-crop/recipe.js';
import { runSmartCropVersions } from '../dist/smart-crop/run.js';
import type { FocusDetector } from '../dist/smart-crop/types.js';
import { materialize, openStorage, readAll } from '../dist/storage/stage.js';
import type { Files } from '../dist/server/index.js';
import type { StorageDriver } from '../dist/types/index.js';
import { filesOptionsFromResolved } from '../dist/worker/supervisor.js';
import { reopenLocalFiles, startLocalStack } from './local-stack.ts';

const principal = { id: 'user-a', tenantId: 'tenant-a' };

type VariantRow = {
  name: string;
  recipe_id: string;
  recipe_version: number;
  mime: string;
  bytes: number;
  width: number | null;
  height: number | null;
  checksum: string;
  status: string;
  storage_key: string;
  metadata_json: string | null;
};

type FileRow = {
  id: string;
  tenant_id: string;
  detected_mime: string | null;
  original_object_key: string | null;
  content_id: string | null;
  processing_state: string;
};

type CropPayload = {
  crop?: {
    v: number;
    ratio: string;
    box: { x: number; y: number; width: number; height: number };
    focus: { x: number; y: number; source: string };
    trimmedArea: number;
  };
  cropError?: { code: string; message: string };
};

function cropOf(row: VariantRow | undefined): CropPayload {
  assert.ok(row?.metadata_json);
  return JSON.parse(row.metadata_json) as CropPayload;
}

async function picture(
  width: number,
  height: number,
): Promise<{ body: Uint8Array; width: number; height: number }> {
  const sharp = await loadSharp();
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 3;
      raw[offset] = Math.round((x / Math.max(1, width - 1)) * 255);
      raw[offset + 1] = Math.round((y / Math.max(1, height - 1)) * 180);
      raw[offset + 2] = 48;
    }
  }
  const body = await sharp(raw, { raw: { width, height, channels: 3 } })
    .png()
    .toBuffer();
  return { body: new Uint8Array(body), width, height };
}

/** Flat mid-gray with one white disk, so the attention centroid has a point. */
async function brightDisk(): Promise<{ body: Uint8Array }> {
  const width = 320;
  const height = 180;
  const sharp = await loadSharp();
  const raw = Buffer.alloc(width * height * 3, 80);
  const cx = Math.round(width * 0.3);
  const cy = Math.round(height * 0.65);
  const radius = 28;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if ((x - cx) ** 2 + (y - cy) ** 2 > radius ** 2) continue;
      const offset = (y * width + x) * 3;
      raw[offset] = 250;
      raw[offset + 1] = 250;
      raw[offset + 2] = 250;
    }
  }
  const body = await sharp(raw, { raw: { width, height, channels: 3 } })
    .png()
    .toBuffer();
  return { body: new Uint8Array(body) };
}

function detectorAt(x: number, y: number, calls: { n: number }): FocusDetector {
  return async () => {
    calls.n += 1;
    return { x, y, source: 'entropy' };
  };
}

async function withStack(
  run: (env: {
    dir: string;
    files: Files;
    storage: StorageDriver;
  }) => Promise<void>,
) {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-smart-'));
  const stack = await startLocalStack(dir, {
    upload: { chunkBytes: 8 * 1024 * 1024 },
  });
  const storage = await openStorage(stack.files.config.storage);
  try {
    await run({ dir, files: stack.files, storage });
  } finally {
    await storage.close?.();
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function upload(files: Files, body: Uint8Array, preset?: string) {
  const session = await files.createUpload(
    {
      filename: 'photo.png',
      mimeType: 'image/png',
      bytes: body.byteLength,
      ...(preset ? { preset } : {}),
    },
    { principal },
  );
  await files.writePart(session.id, 1, body, { principal });
  return files.completeUpload(session.id, {}, { principal });
}

async function openFile(dir: string, fileId: string) {
  const sql = hostSql(openSqlite(path.join(dir, 'meta.sqlite')));
  const row = await sql.get<FileRow>(
    `SELECT id, tenant_id, detected_mime, original_object_key, content_id, processing_state
     FROM files WHERE id = ?`,
    [fileId],
  );
  assert.ok(row?.original_object_key);
  return { sql, row };
}

async function variantsOf(sql: Sql, fileId: string): Promise<VariantRow[]> {
  return sql.all<VariantRow>(
    `SELECT name, recipe_id, recipe_version, mime, bytes, width, height, checksum, status,
            storage_key, metadata_json
     FROM variants WHERE file_id = ? ORDER BY name ASC`,
    [fileId],
  );
}

test('smartCropRecipeId keeps the ratio colon and a stable minTrim', () => {
  assert.equal(SMART_CROP_RECIPE_VERSION, 1);
  assert.equal(
    smartCropRecipeId({
      ratioSet: '16:9',
      minTrim: 0.25,
      detectors: ['smartcrop', 'attention'],
    }),
    'smart-crop/v1/16:9/0.25/smartcrop,attention',
  );
  assert.equal(
    smartCropRecipeId(
      { ratioSet: '4:3', minTrim: 0.2, detectors: ['entropy'] },
      { x: 0.1, y: 0.25 },
    ),
    'smart-crop/v1/4:3/0.2/entropy/m/0.1000/0.2500',
  );
});

test('flag off writes no smart version and does not call the detector', async () => {
  await withStack(async ({ dir, files, storage }) => {
    const image = await picture(200, 120);
    const uploaded = await upload(files, image.body, 'media-library');
    const uploadedNames = uploaded.variants
      .map((variant) => variant.name)
      .sort();
    assert.deepEqual(uploadedNames, ['HD', 'SD', 'STD']);
    const report = await files.doctor();
    const smart = report.checks.find((check) => check.id === 'smart-crop');
    assert.ok(smart);
    assert.equal(smart.status, 'pass');
    assert.equal(smart.required, false);
    assert.match(smart.message, /off/i);
    assert.doesNotMatch(`${smart.message} ${smart.fix ?? ''}`, /backfill/);
    for (const variant of uploaded.variants) {
      assert.equal(variant.recipeId, 'media-library');
      assert.equal(variant.recipeVersion, 1);
    }

    const calls = { n: 0 };
    const { sql, row } = await openFile(dir, uploaded.id);
    try {
      const names = await publishMediaLibrary(
        sql,
        storage,
        row,
        { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' },
        {
          timeoutMs: 30_000,
          maxPixels: files.config.processing.imageMaxPixels,
        },
        true,
        undefined,
        {
          enabled: false,
          ratioSet: '16:9',
          minTrim: 0.25,
          detectors: [detectorAt(0.42, 0.37, calls)],
          versions: ['HD', 'SD'],
        },
      );
      assert.deepEqual(names.sort(), ['HD', 'SD', 'STD']);
      assert.equal(calls.n, 0);
      const rows = await variantsOf(sql, uploaded.id);
      assert.deepEqual(
        rows.map((variant) => variant.name),
        ['HD', 'SD', 'STD'],
      );
      for (const variant of rows) {
        assert.equal(variant.recipe_id, 'media-library');
        assert.equal(variant.recipe_version, 1);
        assert.equal(variant.status, 'ready');
      }
      const file = await sql.get<{ processing_state: string }>(
        'SELECT processing_state FROM files WHERE id = ?',
        [uploaded.id],
      );
      assert.equal(file?.processing_state, 'ready');
    } finally {
      await sql.close();
    }
  });
});

test('media-library HD-smart and SD-smart share the encoder and the crop box', async () => {
  await withStack(async ({ dir, files, storage }) => {
    const image = await picture(960, 540);
    const uploaded = await upload(files, image.body, 'media-library');
    const calls = { n: 0 };
    const focus = { x: 0.42, y: 0.37 };
    const { sql, row } = await openFile(dir, uploaded.id);
    try {
      const names = await publishMediaLibrary(
        sql,
        storage,
        row,
        { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' },
        {
          timeoutMs: 30_000,
          maxPixels: files.config.processing.imageMaxPixels,
        },
        true,
        undefined,
        {
          enabled: true,
          ratioSet: '16:9',
          minTrim: 0.25,
          detectors: [detectorAt(focus.x, focus.y, calls)],
          versions: ['HD', 'SD'],
        },
      );
      assert.equal(calls.n, 1);
      assert.equal(names.includes('HD-smart'), true);
      assert.equal(names.includes('SD-smart'), true);
      assert.equal(names.includes('STD-smart'), false);
      const rows = await variantsOf(sql, uploaded.id);
      assert.equal(
        rows.some((variant) => variant.name === 'STD-smart'),
        false,
      );
      for (const name of ['HD', 'STD', 'SD']) {
        const counterpart = rows.find((variant) => variant.name === name);
        assert.equal(counterpart?.status, 'ready');
        assert.equal(counterpart?.recipe_id, 'media-library');
        assert.equal(counterpart?.recipe_version, 1);
      }
      const recipeId = smartCropRecipeId({
        ratioSet: '16:9',
        minTrim: 0.25,
        detectors: ['host', 'attention'],
      });
      const hd = rows.find((variant) => variant.name === 'HD-smart');
      const sd = rows.find((variant) => variant.name === 'SD-smart');
      assert.equal(hd?.status, 'ready');
      assert.equal(hd?.mime, 'image/png');
      assert.equal(hd?.recipe_id, recipeId);
      assert.equal(hd?.recipe_version, SMART_CROP_RECIPE_VERSION);
      assert.equal(sd?.status, 'ready');
      assert.equal(sd?.mime, 'image/webp');
      assert.equal(sd?.recipe_id, recipeId);
      assert.ok(hd?.storage_key);
      assert.ok(sd?.storage_key);

      const sharp = await loadSharp();
      const local = await materialize(storage, row.original_object_key!);
      try {
        const meta = await sharp(local.path).metadata();
        const sourceWidth = meta.width ?? 0;
        const sourceHeight = meta.height ?? 0;
        const box = smartCropBox(sourceWidth, sourceHeight, '16:9', 0.25, {
          x: focus.x * sourceWidth,
          y: focus.y * sourceHeight,
        });
        assert.equal('skipped' in box, false);
        if ('skipped' in box) return;
        const hdBytes = Buffer.from(
          await readAll(await storage.getObject(hd.storage_key)),
        );
        const encoded = await encodeMediaLibraryImage(
          sharp,
          local.path,
          files.config.processing.imageMaxPixels,
          { name: 'HD', max: 5000, format: 'png' },
          { width: sourceWidth, height: sourceHeight },
          { left: box.x, top: box.y, width: box.width, height: box.height },
        );
        assert.deepEqual(encoded.body, hdBytes);
        const hdMeta = await sharp(hdBytes).metadata();
        const hdLong = Math.max(hdMeta.width ?? 0, hdMeta.height ?? 0);
        const cropLong = Math.max(box.width, box.height);
        assert.ok(hdLong <= 5000);
        assert.ok(hdLong <= cropLong);
        const hdCrop = cropOf(hd).crop;
        const sdCrop = cropOf(sd).crop;
        assert.ok(hdCrop);
        assert.deepEqual(hdCrop.box, sdCrop?.box);
        assert.equal(hdCrop.v, 1);
        assert.equal(hdCrop.ratio, '16:9');
        assert.equal(hdCrop.focus.source, 'entropy');
        assert.equal(hdCrop.focus.x, focus.x);
        assert.equal(hdCrop.focus.y, focus.y);
        const trimmed =
          1 - (box.width * box.height) / (sourceWidth * sourceHeight);
        assert.ok(Math.abs(hdCrop.trimmedArea - trimmed) < 1e-12);
        assert.deepEqual(hdCrop.box, {
          x: box.x / sourceWidth,
          y: box.y / sourceHeight,
          width: box.width / sourceWidth,
          height: box.height / sourceHeight,
        });

        const sdBytes = Buffer.from(
          await readAll(await storage.getObject(sd.storage_key)),
        );
        const sdMeta = await sharp(sdBytes).metadata();
        const sdLong = Math.max(sdMeta.width ?? 0, sdMeta.height ?? 0);
        assert.ok(sdLong <= 640);
        const down = await sharp(hdBytes)
          .resize(640, 640, { fit: 'inside', withoutEnlargement: true })
          .toBuffer();
        const downMeta = await sharp(down).metadata();
        assert.ok(Math.abs((downMeta.width ?? 0) - (sdMeta.width ?? 0)) <= 1);
        assert.ok(Math.abs((downMeta.height ?? 0) - (sdMeta.height ?? 0)) <= 1);
        const left = await sharp(down).ensureAlpha().raw().toBuffer();
        const right = await sharp(sdBytes)
          .resize(downMeta.width, downMeta.height, { fit: 'fill' })
          .ensureAlpha()
          .raw()
          .toBuffer();
        assert.equal(left.length, right.length);
        let sum = 0;
        for (let index = 0; index < left.length; index += 1) {
          sum += Math.abs((left[index] ?? 0) - (right[index] ?? 0));
        }
        const mae = sum / left.length;
        assert.ok(mae < 12, `mean absolute error ${mae}`);
      } finally {
        await local.cleanup();
      }
    } finally {
      await sql.close();
    }
  });
});

test('web-optimized twins follow the width spec and thumbnailWidth', async () => {
  await withStack(async ({ dir, files, storage }) => {
    const image = await picture(960, 540);
    const uploaded = await upload(files, image.body);
    const before = uploaded.variants.find(
      (variant) => variant.name === 'thumbnail',
    );
    assert.equal(before?.width, 480);
    assert.equal(
      uploaded.variants.some((variant) => variant.name.endsWith('-smart')),
      false,
    );

    const calls = { n: 0 };
    const focus = { x: 0.33, y: 0.62 };
    const { sql, row } = await openFile(dir, uploaded.id);
    try {
      await publishImagePreset(
        sql,
        storage,
        row,
        files.config.processing.imageMaxPixels,
        files.config.safety.exif,
        320,
        undefined,
        false,
        undefined,
        {
          enabled: true,
          ratioSet: '16:9',
          minTrim: 0.25,
          detectors: [detectorAt(focus.x, focus.y, calls)],
          versions: ['hd', 'thumbnail'],
        },
      );
      assert.equal(calls.n, 1);
      const rows = await variantsOf(sql, uploaded.id);
      const thumbnail = rows.find((variant) => variant.name === 'thumbnail');
      const thumbSmart = rows.find(
        (variant) => variant.name === 'thumbnail-smart',
      );
      const hdSmart = rows.find((variant) => variant.name === 'hd-smart');
      assert.equal(thumbnail?.width, 320);
      assert.equal(thumbSmart?.width, 320);
      assert.equal(thumbnail?.mime, 'image/webp');
      assert.equal(thumbSmart?.mime, 'image/webp');
      assert.equal(hdSmart?.mime, 'image/webp');
      assert.ok((hdSmart?.width ?? 0) <= 1920);
      assert.equal(
        rows.some((variant) => variant.name === 'optimized-smart'),
        false,
      );
      for (const name of ['thumbnail', 'optimized', 'hd']) {
        const counterpart = rows.find((variant) => variant.name === name);
        assert.equal(counterpart?.recipe_id, 'web-optimized');
        assert.equal(counterpart?.recipe_version, 1);
        assert.equal(counterpart?.status, 'ready');
      }
      const recipeId = smartCropRecipeId({
        ratioSet: '16:9',
        minTrim: 0.25,
        detectors: ['host', 'attention'],
      });
      assert.equal(hdSmart?.recipe_id, recipeId);
      assert.equal(hdSmart?.recipe_version, 1);
      assert.equal(thumbSmart?.recipe_id, recipeId);
      assert.ok(hdSmart?.storage_key);

      const sharp = await loadSharp();
      const local = await materialize(storage, row.original_object_key!);
      try {
        const meta = await sharp(local.path).metadata();
        const sourceWidth = meta.width ?? 0;
        const sourceHeight = meta.height ?? 0;
        const box = smartCropBox(sourceWidth, sourceHeight, '16:9', 0.25, {
          x: focus.x * sourceWidth,
          y: focus.y * sourceHeight,
        });
        assert.equal('skipped' in box, false);
        if ('skipped' in box) return;
        const stored = Buffer.from(
          await readAll(await storage.getObject(hdSmart.storage_key)),
        );
        const encoded = await encodeWebOptimizedImage(
          sharp,
          local.path,
          files.config.processing.imageMaxPixels,
          { name: 'hd', width: 1920 },
          files.config.safety.exif,
          { left: box.x, top: box.y, width: box.width, height: box.height },
        );
        assert.deepEqual(encoded.body, stored);
        const storedMeta = await sharp(stored).metadata();
        assert.ok((storedMeta.width ?? 0) <= 1920);
        assert.ok((storedMeta.width ?? 0) <= box.width);
      } finally {
        await local.cleanup();
      }
    } finally {
      await sql.close();
    }
  });
});

test('every throwing detector leaves HD ready and HD-smart failed', async () => {
  await withStack(async ({ dir, files, storage }) => {
    const image = await picture(200, 120);
    const uploaded = await upload(files, image.body, 'media-library');
    const calls = { host: 0, attention: 0 };
    const throwing: FocusDetector = async () => {
      calls.host += 1;
      throw new Error('crop failed at x=12 y=34');
    };
    const { sql, row } = await openFile(dir, uploaded.id);
    try {
      await withDetectorOverrides(
        {
          attention: async () => {
            calls.attention += 1;
            throw new Error('attention failed at x=3 y=4');
          },
        },
        () =>
          publishMediaLibrary(
            sql,
            storage,
            row,
            { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' },
            {
              timeoutMs: 30_000,
              maxPixels: files.config.processing.imageMaxPixels,
            },
            true,
            undefined,
            {
              enabled: true,
              ratioSet: '16:9',
              minTrim: 0.25,
              detectors: [throwing],
              versions: ['HD'],
            },
          ),
      );
      assert.equal(calls.host, 1);
      assert.equal(calls.attention, 1);
      const rows = await variantsOf(sql, uploaded.id);
      const hd = rows.find((variant) => variant.name === 'HD');
      const smart = rows.find((variant) => variant.name === 'HD-smart');
      assert.equal(hd?.status, 'ready');
      assert.equal(hd?.recipe_id, 'media-library');
      assert.equal(hd?.recipe_version, 1);
      assert.ok((hd?.bytes ?? 0) > 0);
      assert.equal(smart?.status, 'failed');
      assert.equal(smart?.bytes, 0);
      assert.equal(smart?.storage_key, '');
      assert.equal(smart?.checksum, sha256(new Uint8Array()));
      assert.equal(
        smart?.recipe_id,
        smartCropRecipeId({
          ratioSet: '16:9',
          minTrim: 0.25,
          detectors: ['host', 'attention'],
        }),
      );
      assert.equal(smart?.recipe_version, SMART_CROP_RECIPE_VERSION);
      const error = cropOf(smart).cropError;
      assert.equal(error?.code, 'SMART_CROP_FAILED');
      assert.equal(error?.message, 'Smart crop failed.');
      assert.equal(/\d/.test(error?.message ?? ''), false);
      assert.equal(smart?.metadata_json?.includes('x=12'), false);
      const file = await sql.get<{ processing_state: string }>(
        'SELECT processing_state FROM files WHERE id = ?',
        [uploaded.id],
      );
      assert.equal(file?.processing_state, 'ready');
    } finally {
      await sql.close();
    }
  });
});

test('a throwing smartcrop falls through to attention', async () => {
  await withStack(async ({ dir, files, storage }) => {
    const image = await brightDisk();
    const uploaded = await upload(files, image.body, 'media-library');
    const calls = { smartcrop: 0 };
    const { sql, row } = await openFile(dir, uploaded.id);
    try {
      await withDetectorOverrides(
        {
          smartcrop: async () => {
            calls.smartcrop += 1;
            throw new Error('smartcrop failed at x=12 y=34');
          },
        },
        () =>
          publishMediaLibrary(
            sql,
            storage,
            row,
            { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' },
            {
              timeoutMs: 30_000,
              maxPixels: files.config.processing.imageMaxPixels,
            },
            true,
            undefined,
            {
              enabled: true,
              ratioSet: '16:9',
              minTrim: 0.25,
              detectors: ['smartcrop'],
              versions: ['HD'],
            },
          ),
      );
      assert.equal(calls.smartcrop, 1);
      const rows = await variantsOf(sql, uploaded.id);
      const hd = rows.find((variant) => variant.name === 'HD');
      const smart = rows.find((variant) => variant.name === 'HD-smart');
      assert.equal(hd?.status, 'ready');
      assert.equal(hd?.recipe_id, 'media-library');
      assert.equal(smart?.status, 'ready');
      assert.ok(smart?.storage_key);
      assert.ok((smart?.bytes ?? 0) > 0);
      assert.equal(smart?.mime, 'image/png');
      assert.equal(
        smart?.recipe_id,
        smartCropRecipeId({
          ratioSet: '16:9',
          minTrim: 0.25,
          detectors: ['smartcrop', 'attention'],
        }),
      );
      assert.equal(smart?.recipe_version, SMART_CROP_RECIPE_VERSION);
      const crop = cropOf(smart).crop;
      assert.equal(cropOf(smart).cropError, undefined);
      assert.equal(crop?.v, 1);
      assert.equal(crop?.focus.source, 'attention');
      assert.ok(crop && crop.focus.x >= 0 && crop.focus.x <= 1);
      assert.ok(crop && crop.focus.y >= 0 && crop.focus.y <= 1);
      assert.equal(smart?.metadata_json?.includes('x=12'), false);
      const file = await sql.get<{ processing_state: string }>(
        'SELECT processing_state FROM files WHERE id = ?',
        [uploaded.id],
      );
      assert.equal(file?.processing_state, 'ready');
    } finally {
      await sql.close();
    }
  });
});

test('a short side under 64 writes no smart row', async () => {
  await withStack(async ({ dir, files, storage }) => {
    const image = await picture(80, 40);
    const uploaded = await upload(files, image.body, 'media-library');
    const calls = { n: 0 };
    const { sql, row } = await openFile(dir, uploaded.id);
    try {
      await publishMediaLibrary(
        sql,
        storage,
        row,
        { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' },
        {
          timeoutMs: 30_000,
          maxPixels: files.config.processing.imageMaxPixels,
        },
        true,
        undefined,
        {
          enabled: true,
          ratioSet: '16:9',
          minTrim: 0.25,
          detectors: [detectorAt(0.5, 0.5, calls)],
          versions: ['HD', 'SD'],
        },
      );
      assert.equal(calls.n, 0);
      const rows = await variantsOf(sql, uploaded.id);
      assert.equal(
        rows.some((variant) => variant.name.endsWith('-smart')),
        false,
      );
      assert.equal(
        rows.find((variant) => variant.name === 'HD')?.status,
        'ready',
      );
      const sharp = await loadSharp();
      const local = await materialize(storage, row.original_object_key!);
      try {
        const result = await runSmartCropVersions({
          sql,
          storage,
          file: row,
          presetName: 'media-library',
          inputPath: local.path,
          sharp,
          options: {
            enabled: true,
            ratioSet: '16:9',
            minTrim: 0.25,
            detectors: [detectorAt(0.5, 0.5, calls)],
            versions: ['HD'],
          },
          targets: [
            {
              name: 'HD',
              mime: 'image/png',
              extension: 'png',
            },
          ],
          encode: async () => null,
        });
        assert.deepEqual(result, { skipped: 'source-too-small' });
        assert.equal(calls.n, 0);
      } finally {
        await local.cleanup();
      }
    } finally {
      await sql.close();
    }
  });
});

test('a missing version metadata column skips smart versions', async () => {
  await withStack(async ({ dir, files, storage }) => {
    const image = await picture(200, 120);
    const uploaded = await upload(files, image.body, 'media-library');
    const calls = { n: 0 };
    const { sql, row } = await openFile(dir, uploaded.id);
    try {
      await sql.run(
        'ALTER TABLE filevora_asset_versions DROP COLUMN metadata_json',
      );
      const sharp = await loadSharp();
      const result = await runSmartCropVersions({
        sql,
        storage,
        file: row,
        presetName: 'media-library',
        inputPath: 'unused',
        sharp,
        options: {
          enabled: true,
          ratioSet: '16:9',
          minTrim: 0.25,
          detectors: [detectorAt(0.5, 0.5, calls)],
          versions: ['HD', 'SD'],
        },
        targets: [
          { name: 'HD', mime: 'image/png', extension: 'png' },
          { name: 'SD', mime: 'image/webp', extension: 'webp' },
        ],
        encode: async () => {
          throw new Error('encode should not run');
        },
      });
      assert.equal('code' in result && result.code, 'INVALID_CONFIG');
      if ('code' in result) {
        assert.match(result.message, /filevora migrate/);
      }
      assert.equal(calls.n, 0);
      await publishMediaLibrary(
        sql,
        storage,
        row,
        { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' },
        {
          timeoutMs: 30_000,
          maxPixels: files.config.processing.imageMaxPixels,
        },
        true,
        undefined,
        {
          enabled: true,
          ratioSet: '16:9',
          minTrim: 0.25,
          detectors: [detectorAt(0.5, 0.5, calls)],
          versions: ['HD', 'SD'],
        },
      );
      assert.equal(calls.n, 0);
      const rows = await sql.all<{
        name: string;
        status: string;
        recipe_id: string;
        recipe_version: number;
      }>(
        `SELECT name, status, recipe_id, recipe_version FROM variants WHERE file_id = ?`,
        [uploaded.id],
      );
      assert.equal(
        rows.some((variant) => variant.name.endsWith('-smart')),
        false,
      );
      const hd = rows.find((variant) => variant.name === 'HD');
      assert.equal(hd?.status, 'ready');
      assert.equal(hd?.recipe_id, 'media-library');
      assert.equal(hd?.recipe_version, 1);
    } finally {
      await sql.close();
    }
  });
});

test('get projects crop and focus, and a failed smart row keeps errorCode', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-smart-get-'));
  const stack = await startLocalStack(dir, {
    upload: { chunkBytes: 8 * 1024 * 1024 },
  });
  const storage = await openStorage(stack.files.config.storage);
  let filesClosed = false;
  try {
    const image = await picture(960, 540);
    const uploaded = await upload(stack.files, image.body, 'media-library');
    const on = await runDoctor({
      ...filesOptionsFromResolved(stack.files.config),
      smartCrop: {
        enabled: true,
        detector: 'faces,attention',
        ratioSet: '16:9',
        minTrim: 0.25,
      },
    });
    const warned = on.checks.find((check) => check.id === 'smart-crop');
    assert.ok(warned);
    assert.equal(warned.status, 'warn');
    assert.equal(warned.required, false);
    assert.match(warned.message, /16:9/);
    assert.match(warned.message, /0\.25/);
    assert.match(warned.message, /faces/);
    assert.match(warned.message, /face model/i);
    assert.match(warned.fix ?? '', /filevora smart-crop backfill/);

    const calls = { n: 0 };
    const { sql, row } = await openFile(dir, uploaded.id);
    try {
      await publishMediaLibrary(
        sql,
        storage,
        row,
        { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' },
        {
          timeoutMs: 30_000,
          maxPixels: stack.files.config.processing.imageMaxPixels,
        },
        true,
        undefined,
        {
          enabled: true,
          ratioSet: '16:9',
          minTrim: 0.25,
          detectors: [detectorAt(0.42, 0.37, calls)],
          versions: ['HD'],
        },
      );
      const record = await stack.files.get(uploaded.id, { principal });
      const crop = record.info?.versions['HD-smart']?.crop;
      assert.ok(crop);
      assert.equal(crop.v, 1);
      assert.equal(crop.focus.source, 'entropy');
      assert.deepEqual(record.focus, {
        x: crop.focus.x,
        y: crop.focus.y,
        source: crop.focus.source,
      });
      const variant = record.variants.find((item) => item.name === 'HD-smart');
      assert.deepEqual(variant?.crop, crop);

      await sql.run('UPDATE files SET focus_json = ? WHERE id = ?', [
        JSON.stringify({ x: 0.2, y: 0.8 }),
        uploaded.id,
      ]);
      const manual = await stack.files.get(uploaded.id, { principal });
      assert.deepEqual(manual.focus, { x: 0.2, y: 0.8, source: 'manual' });
      assert.ok(manual.info?.versions['HD-smart']?.crop);
    } finally {
      await sql.close();
    }

    const failedUpload = await upload(stack.files, image.body, 'media-library');
    const failedSql = await openFile(dir, failedUpload.id);
    try {
      const throwing: FocusDetector = async () => {
        throw new Error('crop failed');
      };
      await withDetectorOverrides(
        {
          attention: async () => {
            throw new Error('attention failed');
          },
        },
        () =>
          publishMediaLibrary(
            failedSql.sql,
            storage,
            failedSql.row,
            { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' },
            {
              timeoutMs: 30_000,
              maxPixels: stack.files.config.processing.imageMaxPixels,
            },
            true,
            undefined,
            {
              enabled: true,
              ratioSet: '16:9',
              minTrim: 0.25,
              detectors: [throwing],
              versions: ['HD'],
            },
          ),
      );
      const failed = await stack.files.get(failedUpload.id, { principal });
      const version = failed.info?.versions['HD-smart'];
      assert.equal(version?.status, 'failed');
      assert.equal(version?.errorCode, 'SMART_CROP_FAILED');
      assert.equal(version?.url, undefined);
      assert.equal(version?.crop, undefined);
      const variant = failed.variants.find((item) => item.name === 'HD-smart');
      assert.equal(variant?.status, 'failed');
      assert.equal(variant?.errorCode, 'SMART_CROP_FAILED');
      const delivery = await stack.files.getDeliveryUrls(
        failedUpload.id,
        { baseUrl: 'http://127.0.0.1:9' },
        { principal },
      );
      assert.equal(delivery.versions['HD-smart'], undefined);
      assert.equal(delivery.info?.versions['HD-smart'], undefined);
      assert.ok(delivery.versions.HD);
    } finally {
      await failedSql.sql.close();
    }

    await stack.files.close();
    filesClosed = true;
    const raw = openSqlite(path.join(dir, 'meta.sqlite'));
    await raw.exec('ALTER TABLE filevora_assets DROP COLUMN focus_json');
    await raw.close();
    const reopened = reopenLocalFiles(dir, stack.emulatorUrl, {
      database: { autoMigrate: false },
    });
    try {
      const still = await reopened.get(uploaded.id, { principal });
      assert.equal(still.id, uploaded.id);
      assert.ok(still.info?.versions['HD-smart']?.crop);
      assert.ok(still.focus);
    } finally {
      await reopened.close();
    }
  } finally {
    if (!filesClosed) await stack.files.close();
    await storage.close?.();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});
