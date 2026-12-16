import { fail } from '../errors/error.js';
import { nowIso } from '../ids.js';
import { writeContentAwareVariant } from '../server/content-variant.js';
import {
  resolvedEventConfig,
  runSmartCropVersions,
} from '../smart-crop/run.js';
import type { SmartCropRunOptions } from '../smart-crop/run.js';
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

/**
 * One WebP still for thumbnail, optimized, or hd, and for that target's
 * `-smart` twin. Width is the spec width, not the long side. Animated GIF
 * and WebP encode the first frame Sharp decodes. The twin calls this same
 * function, so it crops that frame and takes the same EXIF branch.
 * `extract` is applied after rotate, in oriented pixels.
 */
export async function encodeWebOptimizedImage(
  sharp: Awaited<ReturnType<typeof loadSharp>>,
  input: string,
  maxPixels: number,
  target: { name: string; width: number },
  exif: ExifMode,
  extract?: { left: number; top: number; width: number; height: number },
): Promise<{ body: Buffer; width?: number; height?: number }> {
  const { body, info } = await traceStep(
    'sharp',
    'filevora.processing.sharp',
    {},
    async () => {
      let pipeline = sharp(input, { limitInputPixels: maxPixels }).rotate();
      if (extract) pipeline = pipeline.extract(extract);
      pipeline = pipeline.resize({
        width: target.width,
        withoutEnlargement: true,
      });
      if (exif === 'none') pipeline = pipeline.withMetadata();
      const output = await pipeline.webp({ quality: 80 }).toBuffer();
      return { body: output, info: await sharp(output).metadata() };
    },
  );
  return { body, width: info.width, height: info.height };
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
  smartCrop?: SmartCropRunOptions,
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
      smartCrop,
      resolvedEventConfig(placeholder),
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
  smartCrop?: SmartCropRunOptions,
  eventConfig?: ResolvedConfig,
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
    const encoded = await encodeWebOptimizedImage(
      sharp,
      input,
      maxPixels,
      target,
      exif,
    );
    await writeContentAwareVariant(sql, storage, {
      file,
      presetName: 'web-optimized',
      version: target.name,
      body: encoded.body,
      mime: 'image/webp',
      extension: 'webp',
      width: encoded.width,
      height: encoded.height,
    });
    names.push(target.name);
    if (target.name === 'optimized') await afterVariant?.('optimized');
  }
  await sql.run(
    `UPDATE files SET processing_state = 'ready', updated_at = ? WHERE id = ?`,
    [nowIso(), file.id],
  );
  if (smartCrop?.enabled) {
    try {
      const targets = imageTargets(thumbnailWidth);
      const selected = targets.filter((target) =>
        smartCrop.versions.includes(target.name),
      );
      const result = await runSmartCropVersions({
        sql,
        storage,
        file,
        presetName: 'web-optimized',
        inputPath: input,
        sharp,
        options: smartCrop,
        onlyFailed,
        ...(eventConfig ? { eventConfig } : {}),
        targets: selected.map((target) => ({
          name: target.name,
          mime: 'image/webp',
          extension: 'webp',
          ...(target.name === 'thumbnail' ? { sdMaxLong: target.width } : {}),
        })),
        encode: (name, extract) => {
          const target = targets.find((item) => item.name === name);
          if (!target) return Promise.resolve(null);
          return encodeWebOptimizedImage(
            sharp,
            input,
            maxPixels,
            target,
            exif,
            extract,
          );
        },
      });
      if ('names' in result) names.push(...result.names);
    } catch {
      // A smart-crop failure must not fail the file or its counterparts.
    }
  }
  return names;
}
