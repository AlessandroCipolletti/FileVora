import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fail } from '../errors/error.js';
import { assetObjectKey, createId, nowIso, sha256 } from '../ids.js';
import { putReplacingSharedKey } from '../server/content-ref.js';
import { claimVariantWrite } from './variant-slot.js';
import type { Sql } from '../metadata/sqlite.js';
import type { ExifMode } from '../safety/exif.js';
import { materialize } from '../storage/stage.js';
import { traceStep } from '../telemetry/index.js';
import type { StorageDriver } from '../types/index.js';

function imageTargets(thumbnailWidth: number) {
  return [
    { name: 'thumbnail', width: thumbnailWidth },
    { name: 'optimized', width: 1280 },
    { name: 'hd', width: 1920 },
  ] as const;
}

interface ImageFile {
  id: string;
  tenant_id: string;
  detected_mime: string | null;
  original_object_key: string | null;
}

/**
 * Build the web-optimized image variants with Sharp.
 * Outputs are WebP, metadata is not copied, and images are not enlarged.
 */
export async function publishImagePreset(
  sql: Sql,
  storage: StorageDriver,
  file: ImageFile,
  maxPixels: number,
  exif: ExifMode = 'gps',
  thumbnailWidth = 480,
  afterVariant?: (name: string) => Promise<void>,
  onlyFailed = true,
): Promise<string[]> {
  if (!file.original_object_key) throw fail('NOT_FOUND');
  const sharp = await loadSharp();
  const local = await materialize(storage, file.original_object_key);
  const prepared = await pngFromHeic(sharp, local.path);
  const input = prepared.path;
  try {
    return await publishImageFromPath(
      sql,
      storage,
      file,
      maxPixels,
      exif,
      sharp,
      input,
      thumbnailWidth,
      afterVariant,
      onlyFailed,
    );
  } finally {
    prepared.cleanup();
    await local.cleanup();
  }
}

/** HEIC/HEIF becomes PNG before the image ladder. Other files are unchanged. */
export async function pngFromHeic(
  sharp: Awaited<ReturnType<typeof loadSharp>>,
  input: string,
): Promise<{ path: string; cleanup: () => void }> {
  let format: string | undefined;
  try {
    format = (await sharp(input).metadata()).format;
  } catch {
    return { path: input, cleanup: () => undefined };
  }
  if (format !== 'heif') return { path: input, cleanup: () => undefined };
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-heic-'));
  const png = path.join(dir, 'source.png');
  try {
    await traceStep('sharp', 'filevora.processing.sharp', {}, () =>
      sharp(input).rotate().png().toFile(png),
    );
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw fail('PROCESSOR_UNAVAILABLE', {
      message:
        error instanceof Error
          ? error.message
          : 'HEIC/HEIF conversion needs Sharp built with HEIF support.',
    });
  }
  return {
    path: png,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

async function publishImageFromPath(
  sql: Sql,
  storage: StorageDriver,
  file: ImageFile,
  maxPixels: number,
  exif: ExifMode,
  sharp: Awaited<ReturnType<typeof loadSharp>>,
  input: string,
  thumbnailWidth: number,
  afterVariant?: (name: string) => Promise<void>,
  onlyFailed = true,
): Promise<string[]> {
  let source: { width?: number; height?: number };
  try {
    source = await sharp(input, { limitInputPixels: maxPixels }).metadata();
  } catch (error) {
    throw fail('INVALID_RECIPE', {
      message:
        error instanceof Error ? error.message : 'The image could not be read.',
    });
  }
  const pixels = (source.width ?? 0) * (source.height ?? 0);
  if (!source.width || !source.height || pixels > maxPixels) {
    throw fail('INVALID_RECIPE', {
      message: 'The image exceeds the pixel limit.',
    });
  }
  const names: string[] = [];
  for (const target of imageTargets(thumbnailWidth)) {
    const write = await claimVariantWrite(sql, {
      fileId: file.id,
      name: target.name,
      recipeId: 'web-optimized',
      onlyFailed,
    });
    if (!write) {
      names.push(target.name);
      continue;
    }
    const { body, info } = await traceStep(
      'sharp',
      'filevora.processing.sharp',
      {},
      async () => {
        let pipeline = sharp(input, { limitInputPixels: maxPixels })
          .rotate()
          .resize({ width: target.width, withoutEnlargement: true });
        if (exif === 'none') pipeline = pipeline.withMetadata();
        const output = await pipeline.webp({ quality: 80 }).toBuffer();
        return { body: output, info: await sharp(output).metadata() };
      },
    );
    const id = createId('variant');
    const key = await putReplacingSharedKey(sql, storage, {
      tenantId: file.tenant_id,
      fileId: file.id,
      key: assetObjectKey(file.tenant_id, file.id, target.name, 'webp'),
      body,
      contentType: 'image/webp',
      extension: 'webp',
    });
    await sql.run(
      `INSERT INTO variants (
        id, file_id, name, recipe_id, recipe_version, storage_key, mime, bytes, width, height,
        duration_ms, checksum, status, created_at
      ) VALUES (?, ?, ?, 'web-optimized', 1, ?, 'image/webp', ?, ?, ?, NULL, ?, 'ready', ?)`,
      [
        id,
        file.id,
        target.name,
        key,
        body.byteLength,
        info.width ?? null,
        info.height ?? null,
        sha256(body),
        nowIso(),
      ],
    );
    names.push(target.name);
    if (target.name === 'optimized') await afterVariant?.('optimized');
  }
  await sql.run(
    `UPDATE files SET processing_state = 'ready', updated_at = ? WHERE id = ?`,
    [nowIso(), file.id],
  );
  return names;
}

export async function loadSharp() {
  try {
    const imported = await import('sharp');
    return imported.default;
  } catch {
    throw fail('PROCESSOR_UNAVAILABLE', {
      message:
        'Image processing needs the optional sharp package. Install it with npm install sharp.',
    });
  }
}
