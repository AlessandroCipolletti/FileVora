import { z } from 'zod';
import { fail } from '../errors/error.js';
import {
  assertFrameOptions,
  fileTransformOperationSchema,
  isFrameOperation,
  isHlsOperation,
  type FileTransformOperation,
} from '../transform/schema.js';

const presetName = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,40}$/, 'Use a lowercase preset name.');

const versionName = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9_-]{0,40}$/,
    'Use a version name of letters, numbers, "_" or "-".',
  );

/**
 * A custom preset: one family, an optional version name (default: the preset
 * name) and up to 8 transform operations. `video.hls` (@experimental) may
 * appear once, alone or with frame stills; it always publishes the `hls`
 * version and the stills publish `poster`, `thumb`, `sprite` (`-2`... on repeats).
 */
export const customPresetSchema = z
  .object({
    family: z.enum(['image', 'video', 'pdf', 'audio']),
    version: versionName.optional(),
    operations: z.array(fileTransformOperationSchema).min(1).max(8),
  })
  .strict();

export const customPresetsSchema = z.record(presetName, customPresetSchema);

export interface CustomPreset {
  family: 'image' | 'video' | 'pdf' | 'audio';
  version: string;
  operations: FileTransformOperation[];
}

export type CustomPresetMap = Record<string, CustomPreset>;

/** Parse `FILEVORA_PRESETS` or the `presets` config object. */
export function parseCustomPresets(
  value: unknown,
  builtinNames: ReadonlySet<string>,
): CustomPresetMap {
  if (value === undefined || value === null || value === '') return {};
  const parsed = customPresetsSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw fail('INVALID_CONFIG', {
      message: `Custom presets are invalid: ${issue?.message ?? 'bad value'} (${issue?.path.join('.') || 'presets'}).`,
    });
  }
  const map: CustomPresetMap = {};
  for (const [name, preset] of Object.entries(parsed.data)) {
    if (builtinNames.has(name)) {
      throw fail('INVALID_CONFIG', {
        message: `Custom preset "${name}" uses a built-in name.`,
      });
    }
    // @experimental video.hls: one per preset, alone or with frame stills
    // (video.poster, video.thumbnails, video.sprite), which then publish as
    // `poster`, `thumb`, `sprite` like the built-in presets.
    const hlsCount = preset.operations.filter((operation) =>
      isHlsOperation(operation.op),
    ).length;
    const hls = hlsCount > 0;
    if (hlsCount > 1) {
      throw fail('INVALID_CONFIG', {
        message: `Custom preset "${name}" has more than one video.hls operation. Use one.`,
      });
    }
    if (
      hls &&
      preset.operations.some(
        (operation) =>
          !isHlsOperation(operation.op) && !isFrameOperation(operation.op),
      )
    ) {
      throw fail('INVALID_CONFIG', {
        message: `Custom preset "${name}" mixes video.hls with a video edit. Only video.poster, video.thumbnails, and video.sprite can join video.hls.`,
      });
    }
    if (hls && preset.version !== undefined && preset.version !== 'hls') {
      throw fail('INVALID_CONFIG', {
        message: `Custom preset "${name}" stores video.hls as version "hls". Remove version or set it to "hls".`,
      });
    }
    const frame = preset.operations.some((operation) =>
      isFrameOperation(operation.op),
    );
    const other = preset.operations.some(
      (operation) =>
        !isFrameOperation(operation.op) && !isHlsOperation(operation.op),
    );
    if (frame && other) {
      throw fail('INVALID_CONFIG', {
        message: `Custom preset "${name}" mixes frame stills with a video edit. Use one or the other.`,
      });
    }
    const pdfPages = preset.operations.some(
      (operation) => operation.op === 'pdf.pages',
    );
    const pdfEdit = preset.operations.some(
      (operation) => operation.op === 'pdf.removePages',
    );
    if (pdfPages && pdfEdit) {
      throw fail('INVALID_CONFIG', {
        message: `Custom preset "${name}" mixes page images with page removal. Use one or the other.`,
      });
    }
    preset.operations.forEach((operation, index) =>
      assertFrameOptions(operation, `${name}.operations[${index}]`),
    );
    for (const operation of preset.operations) {
      const kind = operation.op.split('.')[0];
      if (kind !== preset.family) {
        throw fail('INVALID_CONFIG', {
          message: `${operation.op} does not belong in a ${preset.family} preset.`,
        });
      }
    }
    // HLS delivery keys on the version name, so an HLS preset always writes `hls`.
    const version = hls ? 'hls' : (preset.version ?? name);
    if (version === 'original') {
      throw fail('INVALID_CONFIG', {
        message: 'A preset version cannot be named original.',
      });
    }
    // Smart-crop twins append `-smart`. A custom version with that suffix
    // would collide with `hd-smart` (the name regex is lowercase).
    if (version.endsWith('-smart')) {
      throw fail('INVALID_CONFIG', {
        message: `Custom preset "${name}" version "${version}" must not end with -smart.`,
      });
    }
    map[name] = {
      family: preset.family,
      version,
      operations: preset.operations,
    };
  }
  return map;
}

export function parsePresetJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw fail('INVALID_CONFIG', {
      message: 'FILEVORA_PRESETS must be a JSON object of custom presets.',
    });
  }
}
