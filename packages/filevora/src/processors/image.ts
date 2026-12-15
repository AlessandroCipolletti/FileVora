import { fail } from '../errors/error.js';
import { nowIso } from '../ids.js';
import { writeContentAwareVariant } from '../server/content-variant.js';
import { claimVariantWrite } from './variant-slot.js';
import type { Sql } from '../metadata/sqlite.js';
import type { ExifMode } from '../safety/exif.js';
import { materialize } from '../storage/stage.js';
import { traceStep } from '../telemetry/index.js';
import type { ResolvedConfig } from '../config/load.js';
import { ensureContentPlaceholder } from '../placeholders/step.js';
import { loadSharp, pngFromHeic } from './sharp-shared.js';
import type { StorageDriver } from '../types/index.js';

export { loadSharp, pngFromHeic } from './sharp-shared.js';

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
  content_id?: string | null;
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
  placeholder?: Pick<ResolvedConfig, 'placeholders' | 'processing'>,
): Promise<string[]> {
  if (!file.original_object_key) throw fail('NOT_FOUND');
  const sharp = await loadSharp();
  const local = await materialize(storage, file.original_object_key);
  const prepared = await pngFromHeic(sharp, local.path);
  const input = prepared.path;
  try {
    if (placeholder) {
      await ensureContentPlaceholder({
        sql,
        storage,
        config: placeholder,
        file,
        localPath: input,
      }).catch(() => undefined);
    }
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
    await writeContentAwareVariant(sql, storage, {
      file,
      presetName: 'web-optimized',
      version: target.name,
      body,
      mime: 'image/webp',
      extension: 'webp',
      width: info.width,
      height: info.height,
    });
    names.push(target.name);
    if (target.name === 'optimized') await afterVariant?.('optimized');
  }
  await sql.run(
    `UPDATE files SET processing_state = 'ready', updated_at = ? WHERE id = ?`,
    [nowIso(), file.id],
  );
  return names;
}
