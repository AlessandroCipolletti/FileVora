/**
 * Encode configured `-smart` twins and leave the counterparts alone.
 * A host detector function is not available in the JSON worker child;
 * the string chain in `smartCrop.detector` runs there.
 */
import type { ResolvedConfig } from '../config/load.js';
import type { Sql } from '../metadata/sqlite.js';
import {
  encodeWebOptimizedImage,
  loadSharp,
  pngFromHeic,
} from '../processors/image.js';
import { encodeMediaLibraryImage } from '../processors/media-library.js';
import type { StorageDriver } from '../types/index.js';
import { materialize } from '../storage/stage.js';
import { smartCropRunOptions } from './config.js';
import { runSmartCropVersions, type SmartCropTarget } from './run.js';

/** Long-side caps shared with the image encoders. */
const COUNTERPART_MAX: Record<string, number> = {
  HD: 5000,
  STD: 2500,
  SD: 640,
  hd: 1920,
  optimized: 1280,
};

const MEDIA_TARGETS = [
  { name: 'HD', max: 5000, format: 'png' as const },
  { name: 'STD', max: 2500, format: 'webp' as const },
  { name: 'SD', max: 640, format: 'webp' as const },
];

export interface SmartCropOnlyFile {
  id: string;
  tenant_id: string;
  detected_mime: string | null;
  original_object_key: string | null;
  content_id?: string | null;
  preset: string | null;
}

/**
 * Largest configured counterpart long side. Thumbnail uses the host width.
 * A name this module cannot encode does not raise the threshold.
 */
export function largestCounterpartMax(
  names: readonly string[],
  thumbnailWidth: number,
): number {
  let max = 0;
  for (const name of names) {
    const value = name === 'thumbnail' ? thumbnailWidth : COUNTERPART_MAX[name];
    if (value !== undefined && value > max) max = value;
  }
  return max;
}

/**
 * Write missing or failed smart rows for the file's preset.
 * `inputPath`, when set, is the image backfill already chose. Otherwise the
 * original is read, and an empty object key is not passed to storage.
 */
export async function publishSmartCropOnly(input: {
  sql: Sql;
  storage: StorageDriver;
  config: ResolvedConfig;
  file: SmartCropOnlyFile;
  onlyFailed?: boolean;
  inputPath?: string;
}): Promise<string[]> {
  const mime = input.file.detected_mime ?? '';
  if (!mime.startsWith('image/')) return [];
  const preset =
    input.file.preset || input.config.defaults.preset || 'web-optimized';
  const options = smartCropRunOptions(
    input.config.smartCrop,
    preset,
    input.config.descriptions.enabled,
  );
  if (!options?.enabled || options.versions.length === 0) return [];

  const owned =
    input.inputPath || !input.file.original_object_key
      ? null
      : await materialize(input.storage, input.file.original_object_key);
  if (!input.inputPath && !owned) return [];
  const sharp = await loadSharp();
  const source = input.inputPath ?? owned!.path;
  let prepared: { path: string; cleanup: () => void } | undefined;
  try {
    prepared = await pngFromHeic(sharp, source);
    const image = prepared;
    if (preset === 'media-library') {
      const meta = await sharp(image.path, {
        limitInputPixels: input.config.processing.imageMaxPixels,
      }).metadata();
      const frame = { width: meta.width ?? 0, height: meta.height ?? 0 };
      const selected = MEDIA_TARGETS.filter((target) =>
        options.versions.includes(target.name),
      );
      const result = await runSmartCropVersions({
        sql: input.sql,
        storage: input.storage,
        file: input.file,
        presetName: 'media-library',
        inputPath: image.path,
        sharp,
        options,
        onlyFailed: input.onlyFailed,
        eventConfig: input.config,
        targets: selected.map((target): SmartCropTarget => ({
          name: target.name,
          mime: target.format === 'png' ? 'image/png' : 'image/webp',
          extension: target.format,
          ...(target.name === 'SD' ? { sdMaxLong: target.max } : {}),
        })),
        encode: (name, extract) => {
          const target = MEDIA_TARGETS.find((item) => item.name === name);
          if (!target) return Promise.resolve(null);
          return encodeMediaLibraryImage(
            sharp,
            image.path,
            input.config.processing.imageMaxPixels,
            target,
            frame,
            extract,
          );
        },
      });
      return 'names' in result ? result.names : [];
    }

    const thumbnailWidth = input.config.defaults.thumbnailWidth;
    const webTargets = [
      { name: 'thumbnail', width: thumbnailWidth },
      { name: 'optimized', width: 1280 },
      { name: 'hd', width: 1920 },
    ].filter((target) => options.versions.includes(target.name));
    const result = await runSmartCropVersions({
      sql: input.sql,
      storage: input.storage,
      file: input.file,
      presetName: preset,
      inputPath: image.path,
      sharp,
      options,
      onlyFailed: input.onlyFailed,
      eventConfig: input.config,
      targets: webTargets.map((target): SmartCropTarget => ({
        name: target.name,
        mime: 'image/webp',
        extension: 'webp',
        ...(target.name === 'thumbnail' ? { sdMaxLong: target.width } : {}),
      })),
      encode: (name, extract) => {
        const target = webTargets.find((item) => item.name === name);
        if (!target) return Promise.resolve(null);
        return encodeWebOptimizedImage(
          sharp,
          image.path,
          input.config.processing.imageMaxPixels,
          target,
          input.config.safety.exif,
          extract,
        );
      },
    });
    return 'names' in result ? result.names : [];
  } finally {
    prepared?.cleanup();
    await owned?.cleanup();
  }
}
