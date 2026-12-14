import { z } from 'zod';
import { fail } from '../errors/error.js';
import {
  fileTransformOperationSchema,
  assertFrameOptions,
  isFrameOperation,
  isAudioToolOperation,
  isHlsOperation,
  isOfficeMimeFamily,
  isPdfStillOperation,
  mediaFamily,
  parseAssetTransform,
  validOperations,
  videoHlsSchema,
  type FileTransformOperation,
} from '../transform/schema.js';
import type { CustomPresetMap } from './schema.js';
import {
  findPreset,
  frameOutputs,
  presetNamesFor,
  type NamedPreset,
  type PresetFamily,
} from './catalog.js';

const requestSchema = z
  .object({
    preset: z.string().min(1).optional(),
    replace: z.boolean().optional(),
    operations: z.array(fileTransformOperationSchema).max(8).optional(),
  })
  .strict();

export type ExpandedTransform =
  | {
      mode: 'operations';
      operations: FileTransformOperation[];
      replace: boolean;
    }
  | {
      mode: 'versions';
      preset: NamedPreset;
    };

export function assertConfiguredPreset(
  name: string,
  custom: CustomPresetMap = {},
): void {
  if (findPreset(name, custom)) return;
  const names = [
    ...new Set([
      ...presetNamesFor('image', custom),
      ...presetNamesFor('video', custom),
    ]),
  ];
  throw fail('INVALID_CONFIG', {
    message: `Preset "${name}" is not built in or custom. Valid presets: ${names.join(', ')}.`,
  });
}

export function assertKnownPreset(
  name: string,
  custom: CustomPresetMap = {},
  thumbnailWidth = 480,
): NamedPreset {
  const preset = findPreset(name, custom, thumbnailWidth);
  if (preset) return preset;
  const names = [
    ...presetNamesFor('image', custom),
    ...presetNamesFor('video', custom),
  ];
  const unique = [...new Set(names)];
  throw fail('TRANSFORM_REJECTED', {
    message: `Unknown preset "${name}". Valid presets: ${unique.join(', ')}.`,
    context: {
      field: 'preset',
      reason: `Unknown preset "${name}".`,
      detectedType: null,
      validOperations: [],
      validPresets: unique,
    },
  });
}

/** `skip` leaves non-media on the legacy web-optimized preset unprocessed. */
export function presetQueueAction(
  name: string,
  mime: string,
  custom: CustomPresetMap = {},
): 'queue' | 'skip' {
  const preset = assertKnownPreset(name, custom);
  if (preset.delivery === 'legacy') {
    return /^(image|video|audio)\//.test(mime) ? 'queue' : 'skip';
  }
  const family = familyOf(mime);
  if (preset.families.includes(family as PresetFamily)) {
    return 'queue';
  }
  const names = presetNamesFor(
    family === 'audio' ? 'audio' : family === 'image' ? 'image' : 'video',
    custom,
  );
  const applicable =
    family === 'image' || family === 'video' || family === 'audio' ? names : [];
  throw fail('TRANSFORM_REJECTED', {
    message: `Preset "${name}" does not apply to ${mime}. Valid presets: ${applicable.join(', ') || 'none'}.`,
    context: {
      field: 'preset',
      reason: `Preset "${name}" is for ${preset.families.join(', ')}, not ${mime}.`,
      detectedType: mime,
      validOperations: validOperations(mime),
      validPresets: applicable,
    },
  });
}

export function expandTransform(
  input: unknown,
  mime: string,
  custom: CustomPresetMap = {},
  thumbnailWidth = 480,
): ExpandedTransform {
  const record =
    input && typeof input === 'object' && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {};
  if (typeof record.preset !== 'string') {
    const parsed = parseAssetTransform(input);
    const frames =
      hlsPreset(parsed.operations, mime) ??
      framePreset(parsed.operations) ??
      pdfStillPreset(parsed.operations) ??
      audioToolPreset(parsed.operations);
    if (frames) return { mode: 'versions', preset: frames };
    return {
      mode: 'operations',
      operations: parsed.operations,
      replace: parsed.replace === true,
    };
  }
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw fail('TRANSFORM_REJECTED', {
      message: issue?.message ?? 'The transform config is invalid.',
      context: {
        field: issue?.path.join('.') || 'preset',
        reason: issue?.message ?? 'Invalid value.',
        detectedType: mime,
        validOperations: validOperations(mime),
        validPresets: presetNamesFor(familyOf(mime) as 'image', custom),
      },
    });
  }
  const preset = assertKnownPreset(
    parsed.data.preset ?? '',
    custom,
    thumbnailWidth,
  );
  const family = familyOf(mime);
  if (!preset.families.includes(family as PresetFamily)) {
    const action = presetQueueAction(preset.name, mime, custom);
    if (action === 'skip') {
      throw fail('TRANSFORM_REJECTED', {
        message: `Preset "${preset.name}" does not apply to ${mime}.`,
        context: {
          field: 'preset',
          reason: `Preset "${preset.name}" does not apply to ${mime}.`,
          detectedType: mime,
          validOperations: validOperations(mime),
          validPresets: [],
        },
      });
    }
  }
  const extra = parsed.data.operations ?? [];
  if (preset.delivery === 'legacy' || preset.delivery === 'versions') {
    if (extra.length > 0) {
      throw fail('TRANSFORM_REJECTED', {
        message: `Preset "${preset.name}" publishes versions. Pass operations without that preset to transform the original.`,
        context: {
          field: 'operations',
          reason: `Preset "${preset.name}" publishes ${preset.outputs.map((output) => output.version).join(', ')}.`,
          detectedType: mime,
          validOperations: validOperations(mime),
          validPresets: presetNamesFor(family as 'image', custom),
        },
      });
    }
    return { mode: 'versions', preset };
  }
  const base = preset.outputs[0]?.operations ?? [];
  return {
    mode: 'operations',
    operations: [...base, ...extra],
    replace: parsed.data.replace === true,
  };
}

/** A transform that is only stills is stored on the job, not in the preset catalog. */
export function framePresetFromPayload(
  name: string,
  outputs: unknown,
): NamedPreset | undefined {
  if (name !== 'frames' || !Array.isArray(outputs)) return undefined;
  const parsed = z
    .array(
      z
        .object({
          version: z.string().min(1),
          operations: z.array(fileTransformOperationSchema).min(1).max(4),
        })
        .strict(),
    )
    .max(8)
    .safeParse(outputs);
  if (!parsed.success) return undefined;
  const normalized = parsed.data.map((output) => {
    output.operations.forEach((operation, index) =>
      assertFrameOptions(operation, `outputs.operations[${index}]`),
    );
    return output;
  });
  if (
    normalized.some((output) =>
      output.operations.some((operation) => !isFrameOperation(operation.op)),
    )
  ) {
    return undefined;
  }
  return {
    name: 'frames',
    families: ['video'],
    source: 'custom',
    delivery: 'versions',
    outputs: normalized,
  };
}

export function pdfStillPresetFromPayload(
  name: string,
  outputs: unknown,
): NamedPreset | undefined {
  if (name !== 'pdf-stills' || !Array.isArray(outputs)) return undefined;
  const parsed = z
    .array(
      z
        .object({
          version: z.string().min(1),
          operations: z.array(fileTransformOperationSchema).min(1).max(1),
        })
        .strict(),
    )
    .max(1)
    .safeParse(outputs);
  if (!parsed.success) return undefined;
  const output = parsed.data[0];
  if (
    !output ||
    !output.operations.every((operation) => isPdfStillOperation(operation.op))
  ) {
    return undefined;
  }
  output.operations.forEach((operation, index) =>
    assertFrameOptions(operation, `outputs.operations[${index}]`),
  );
  return {
    name: 'pdf-stills',
    families: ['pdf'],
    source: 'custom',
    delivery: 'versions',
    outputs: [output],
  };
}

export function audioToolPresetFromPayload(
  name: string,
  outputs: unknown,
): NamedPreset | undefined {
  if (name !== 'audio-tools' || !Array.isArray(outputs)) return undefined;
  const parsed = z
    .array(
      z
        .object({
          version: z.string().min(1),
          operations: z.array(fileTransformOperationSchema).min(1).max(1),
        })
        .strict(),
    )
    .max(8)
    .safeParse(outputs);
  if (!parsed.success) return undefined;
  if (
    parsed.data.some((output) =>
      output.operations.some(
        (operation) => !isAudioToolOperation(operation.op),
      ),
    )
  ) {
    return undefined;
  }
  return {
    name: 'audio-tools',
    families: ['audio'],
    source: 'custom',
    delivery: 'versions',
    outputs: parsed.data,
  };
}

/** Name of the synthesized preset of a lone `video.hls` transform. @experimental */
export const HLS_TRANSFORM_PRESET = 'hls';

/**
 * Names of the presets `expandTransform` synthesizes (`frames`, `pdf-stills`,
 * `audio-tools`, `hls`). They are not in the catalog, but job payloads carry
 * them as the preset name.
 */
export const SYNTHESIZED_PRESET_NAMES: ReadonlySet<string> = new Set([
  'frames',
  'pdf-stills',
  'audio-tools',
  HLS_TRANSFORM_PRESET,
]);

/**
 * @experimental A `video.hls` transform carried on the job payload. Re-checks
 * the operation (the payload comes from the database) and accepts exactly one
 * output named `hls` with one `video.hls` operation.
 */
export function hlsPresetFromPayload(
  name: string,
  outputs: unknown,
): NamedPreset | undefined {
  if (name !== HLS_TRANSFORM_PRESET || !Array.isArray(outputs)) {
    return undefined;
  }
  const parsed = z
    .array(
      z
        .object({
          version: z.literal('hls'),
          operations: z.array(videoHlsSchema).length(1),
        })
        .strict(),
    )
    .length(1)
    .safeParse(outputs);
  if (!parsed.success) return undefined;
  return {
    name: HLS_TRANSFORM_PRESET,
    families: ['video'],
    source: 'custom',
    delivery: 'versions',
    outputs: parsed.data,
    experimental: true,
  };
}

/**
 * @experimental The synthesized `hls` preset with config defaults. A lone
 * `video.hls` transform stores `hls` as the file's preset, but its options live
 * only on that transform's job, so a later reprocess without a preset (and
 * without a custom preset named `hls`) re-encodes with the `hls` config
 * defaults. With `onlyFailed` (the default) a ready package is kept.
 */
export function hlsTransformPresetDefaults(
  name: string,
): NamedPreset | undefined {
  if (name !== HLS_TRANSFORM_PRESET) return undefined;
  return hlsTransformPreset({ op: 'video.hls' });
}

function hlsTransformPreset(operation: FileTransformOperation): NamedPreset {
  return {
    name: HLS_TRANSFORM_PRESET,
    families: ['video'],
    source: 'custom',
    delivery: 'versions',
    outputs: [{ version: 'hls', operations: [operation] }],
    experimental: true,
  };
}

function hlsPreset(
  operations: FileTransformOperation[],
  mime: string,
): NamedPreset | undefined {
  const operation = operations[0];
  if (operations.length !== 1 || !operation || !isHlsOperation(operation.op)) {
    return undefined;
  }
  if (mediaFamily(mime) !== 'video') {
    const allowed = validOperations(mime);
    throw fail('TRANSFORM_REJECTED', {
      message: `operations[0].op is invalid: video.hls is not valid for ${mime}.`,
      context: {
        field: 'operations[0].op',
        reason: `video.hls is not valid for ${mime}.`,
        detectedType: mime,
        validOperations: allowed,
      },
    });
  }
  return hlsTransformPreset(operation);
}

function audioToolPreset(
  operations: FileTransformOperation[],
): NamedPreset | undefined {
  if (
    operations.length === 0 ||
    operations.some((operation) => !isAudioToolOperation(operation.op))
  ) {
    return undefined;
  }
  const outputs = operations.map((operation) => ({
    version:
      operation.op === 'audio.transcode'
        ? operation.format
        : operation.op === 'audio.loudnorm'
          ? 'normalized'
          : operation.op === 'audio.waveform'
            ? 'waveform'
            : 'describe',
    operations: [operation],
  }));
  return {
    name: 'audio-tools',
    families: ['audio'],
    source: 'custom',
    delivery: 'versions',
    outputs,
  };
}

function pdfStillPreset(
  operations: FileTransformOperation[],
): NamedPreset | undefined {
  if (
    operations.length !== 1 ||
    !operations.every((operation) => isPdfStillOperation(operation.op))
  ) {
    return undefined;
  }
  return {
    name: 'pdf-stills',
    families: ['pdf'],
    source: 'custom',
    delivery: 'versions',
    outputs: [{ version: 'page', operations }],
  };
}

function framePreset(
  operations: FileTransformOperation[],
): NamedPreset | undefined {
  if (
    operations.length === 0 ||
    operations.some((operation) => !isFrameOperation(operation.op))
  ) {
    return undefined;
  }
  return {
    name: 'frames',
    families: ['video'],
    source: 'custom',
    delivery: 'versions',
    outputs: frameOutputs(operations),
  };
}

function familyOf(mime: string): string {
  if (mime.startsWith('audio/')) return 'audio';
  if (isOfficeMimeFamily(mime)) return 'office';
  return mediaFamily(mime);
}
